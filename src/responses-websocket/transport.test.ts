import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { Agent } from "@earendil-works/pi-agent-core";
import { observeContinuation } from "./notifications";
import { clearSendStats, formatSendStats } from "./stats";
import { clearCacheDiagnostics, getCacheDiagnostics } from "./wire-diagnostics";
import {
	getApiProvider,
	normalizeContext,
	type Api,
	type Model,
} from "@earendil-works/pi-ai/compat";
import { isRetryableAssistantError, retryAssistantCall, type FetchFunction, type StreamOptions } from "@earendil-works/pi-ai";
import {
	buildResponsesWebSocketUrl,
	closeResponsesWebSocketSessions,
	setToolWork,
	createResponsesWebSocketFetch,
	createResponsesWebSocketProvider,
	shouldUseResponsesWebSocket,
	RESPONSES_WEBSOCKET_HTTP_THRESHOLD_BYTES,
} from "./transport";

type FakeSocketEvent = { data?: unknown; code?: number; reason?: string; message?: string; error?: unknown };
type FakeSocketInstance = {
	url: string;
	headers?: Record<string, string>;
	sent: string[];
	closeCalls: number;
	emit(type: string, event: FakeSocketEvent): void;
	message(event: Record<string, unknown>): void;
	peerClose(reason?: string): void;
	listenerCount(): number;
};

const originalWebSocket = globalThis.WebSocket;

function model(overrides: Partial<Model<Api>> = {}): Model<Api> {
	return {
		id: "gpt-test",
		name: "GPT test",
		api: "openai-responses",
		provider: "generic-provider",
		baseUrl: "https://example.test/v1",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
		...overrides,
	} as Model<Api>;
}

function context() {
	return normalizeContext({
		messages: [{ role: "user", content: "hello", timestamp: 1 }],
	});
}

function responseEvents(text: string, turn = 1): Array<Record<string, unknown>> {
	const output = {
		type: "message",
		id: `msg_${turn}`,
		role: "assistant",
		status: "completed",
		content: [{ type: "output_text", text, annotations: [] }],
	};
	return [
		{ type: "response.created", response: { id: `resp_${turn}`, status: "in_progress", output: [] } },
		{ type: "response.output_item.added", output_index: 0, item: output },
		{ type: "response.output_text.delta", output_index: 0, content_index: 0, delta: text },
		{ type: "response.output_item.done", output_index: 0, item: output },
		{ type: "response.completed", response: {
			id: `resp_${turn}`, status: "completed", output: [output],
			usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
		} },
	];
}

function textResponse(text: string): Response {
	return new Response(responseEvents(text).map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
		status: 200,
		headers: { "content-type": "text/event-stream" },
	});
}

function emitEvents(socket: FakeSocketInstance, events: Array<Record<string, unknown>>): void {
	for (const event of events) queueMicrotask(() => socket.message(event));
}

function installFakeWebSocket(options: {
	fail?: boolean;
	onOpen?: (socket: FakeSocketInstance) => void;
	onConstruct?: () => void;
	noOpen?: boolean;
	onSend?: (socket: FakeSocketInstance) => void;
} = {}): { instances: FakeSocketInstance[] } {
	const instances: FakeSocketInstance[] = [];
	class FakeWebSocket {
		private readonly listeners = new Map<string, Array<(event: FakeSocketEvent) => void>>();
		private readonly record: FakeSocketInstance;
		readyState = 0;

		constructor(url: string, init?: { headers?: Record<string, string> }) {
			this.record = {
				url, headers: init?.headers, sent: [], closeCalls: 0,
				emit: (type, event) => this.emit(type, event),
				message: (event) => this.emit("message", { data: JSON.stringify(event) }),
				peerClose: (reason) => {
					this.readyState = 3;
					this.emit("close", { code: 1006, reason });
				},
				listenerCount: () => [...this.listeners.values()].reduce((sum, listeners) => sum + listeners.length, 0),
			};
			instances.push(this.record);
			options.onConstruct?.();
			if (options.noOpen) return;
			queueMicrotask(() => {
				if (options.fail) {
					this.emit("error", { message: "handshake failed" });
					return;
				}
				this.readyState = 1;
				this.emit("open", {});
				options.onOpen?.(this.record);
			});
		}

		addEventListener(type: string, listener: (event: FakeSocketEvent) => void): void {
			const listeners = this.listeners.get(type) ?? [];
			listeners.push(listener);
			this.listeners.set(type, listeners);
		}

		removeEventListener(type: string, listener: (event: FakeSocketEvent) => void): void {
			const listeners = this.listeners.get(type) ?? [];
			this.listeners.set(type, listeners.filter((candidate) => candidate !== listener));
		}

		send(data: string): void {
			this.record.sent.push(data);
			const request = JSON.parse(data) as { type?: string };
			if (request.type !== "response.create") throw new Error("unexpected websocket frame");
			if (options.onSend) {
				options.onSend(this.record);
				return;
			}
			const turn = this.record.sent.length;
			emitEvents(this.record, responseEvents(turn === 1 ? "hello" : "second", turn));
		}

		close(): void {
			this.record.closeCalls++;
			this.readyState = 3;
			this.emit("close", { code: 1000, reason: "done" });
		}

		private emit(type: string, event: FakeSocketEvent): void {
			for (const listener of this.listeners.get(type) ?? []) listener(event);
		}
	}
	globalThis.WebSocket = FakeWebSocket as unknown as typeof WebSocket;
	return { instances };
}

function originalResponsesProvider() {
	const provider = getApiProvider("openai-responses");
	if (!provider) throw new Error("Pi openai-responses provider is not registered");
	return provider;
}

const interruption = "stream closed before response.completed";
const upstreamError = { type: "error", code: "stream_error", message: interruption };

async function collect(options: StreamOptions) {
	const events = [];
	const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
	for await (const event of provider.stream(model(), context(), { apiKey: "test-key", maxRetries: 0, ...options })) {
		events.push(event);
	}
	return events;
}

function failureEvent(shape: "error" | "response.failed", code = "stream_error", message = interruption) {
	return shape === "error"
		? { type: "error", code, message }
		: { type: "response.failed", response: { id: "resp_fail", status: "failed", error: { code, message } } };
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => { resolve = done; });
	return { promise, resolve };
}

const directPayload = { model: "gpt-test", input: [{ role: "user", content: "hello" }], stream: true };
function directRequest(payload: Record<string, unknown> = directPayload): RequestInit {
	return { method: "POST", headers: { "X-Custom": "preserve-me" }, body: JSON.stringify(payload) };
}

function directFetch(options: StreamOptions = {}) {
	return createResponsesWebSocketFetch(model(), { apiKey: "test-key", ...options });
}

const responsesUrl = "https://example.test/v1/responses";

afterEach(() => {
	closeResponsesWebSocketSessions();
	globalThis.WebSocket = originalWebSocket;
});

describe("streamed response continuation", () => {
	const reasoning = { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "opaque" };
	const call = { type: "function_call", id: "fc_1", call_id: "call_1", name: "read", arguments: '{"path":"a"}' };
	const second = { ...call, id: "fc_2", call_id: "call_2" };
	const results = [call, second].map(({ call_id }) => ({ type: "function_call_output", call_id, output: "ok" }));
	const done = (output_index: number, item: Record<string, unknown>) => ({ type: "response.output_item.done", output_index, item });
	const added = (output_index: number, item: Record<string, unknown>) => ({ type: "response.output_item.added", output_index, item });
	const complete = (output: unknown, type = "response.completed") => ({
		type, response: { id: "resp_1", status: "completed", output },
	});

	async function followUp(events: Record<string, unknown>[], input: unknown[]) {
		const { instances } = installFakeWebSocket({ onSend: socket => emitEvents(socket, events) });
		const fetch = directFetch({ transport: "websocket-cached", sessionId: randomUUID() });
		const body = await (await fetch(responsesUrl, directRequest())).text();
		const forwarded = body.split("\n").filter(line => line.startsWith("data: ")).map(line => JSON.parse(line.slice(6)));
		expect(forwarded).toEqual(JSON.parse(JSON.stringify(events)));
		await (await fetch(responsesUrl, directRequest({ ...directPayload, input }))).text();
		const sent = instances.flatMap(socket => socket.sent);
		expect(sent).toHaveLength(2);
		return JSON.parse(sent[1]!);
	}

	for (const [label, output] of [["empty", []], ["missing", undefined], ["null", null]] as const) {
		test(`only sends tool results when terminal output is ${label}`, async () => {
			const sent = await followUp([
				{ type: "response.created", response: { id: "resp_1" } },
				added(0, reasoning), added(1, { ...call, arguments: "" }), added(2, second),
				done(1, { ...call, status: "completed" }), done(0, reasoning), done(2, second),
				complete(output),
			], [...directPayload.input, reasoning, call, second, ...results]);
			expect(sent.previous_response_id).toBe("resp_1");
			expect(sent.input).toEqual(results);
		});
	}

	test("response.done with streamed text sends only the next user message", async () => {
		const message = { type: "message", id: "msg_1", role: "assistant", content: [{ type: "output_text", text: "hello" }] };
		const next = { role: "user", content: "next" };
		const sent = await followUp([done(0, message), complete([], "response.done")], [...directPayload.input, message, next]);
		expect(sent.previous_response_id).toBe("resp_1");
		expect(sent.input).toEqual([next]);
	});

	test("a changed streamed call still fails the exact prefix check", async () => {
		const input = [...directPayload.input, { ...call, arguments: "{}" }, results[0]];
		const sent = await followUp([done(0, call), complete([])], input);
		expect(sent.previous_response_id).toBeUndefined();
		expect(sent.input).toEqual(input);
	});

	test("consecutive responses reuse output index zero on the same socket", async () => {
		const custom = { type: "custom_tool_call", id: "ctc_1", call_id: "call_3", name: "patch", input: "text" };
		const result = { type: "custom_tool_call_output", call_id: "call_3", output: "ok" };
		const { instances } = installFakeWebSocket({ onSend(socket) {
			const n = socket.sent.length;
			const item = n === 1 ? call : custom;
			emitEvents(socket, [
				{ type: "response.created", response: { id: `resp_${n}` } },
				done(0, item),
				{ type: "response.completed", response: { id: `resp_${n}`, output: [] } },
			]);
		} });
		const fetch = directFetch({ transport: "websocket-cached", sessionId: randomUUID() });
		const next = [...directPayload.input, call, results[0]];
		for (const input of [directPayload.input, next, [...next, custom, result]]) {
			await (await fetch(responsesUrl, directRequest({ ...directPayload, input }))).text();
		}
		expect(instances).toHaveLength(1);
		const frames = instances[0]!.sent.map(frame => JSON.parse(frame));
		expect(frames.map(frame => frame.previous_response_id)).toEqual([undefined, "resp_1", "resp_2"]);
		expect(frames.map(frame => frame.input)).toEqual([directPayload.input, [results[0]], [result]]);
	});

	for (const conflicting of [{ ...second, id: call.id }, { ...second, call_id: call.call_id }]) {
		test(`does not anchor duplicate identities (${conflicting.id}, ${conflicting.call_id})`, async () => {
			const input = [...directPayload.input, call, conflicting, ...results];
			const sent = await followUp([done(0, call), done(1, conflicting), complete([])], input);
			expect(sent.previous_response_id).toBeUndefined();
			expect(sent.input).toEqual(input);
		});
	}

	const ambiguous = {
		"missing output": [complete([])],
		"malformed terminal output": [done(0, call), complete({})],
		"huge sparse index": [done(Number.MAX_SAFE_INTEGER, call), complete([])],
		"non-contiguous indices": [done(1, call), complete([])],
		"duplicate index": [done(0, call), done(0, call), complete([])],
		"unfinished item": [done(0, call), added(1, second), complete([])],
		"changed item ID": [added(0, second), done(0, call), complete([])],
		"mismatched response ID": [{ type: "response.created", response: { id: "other" } }, done(0, call), complete([])],
		"partial terminal output": [done(0, call), done(1, second), complete([call])],
		"conflicting terminal output": [done(0, second), complete([call])],
	};
	for (const [label, events] of Object.entries(ambiguous)) {
		test(`falls back to full input on ${label}`, async () => {
			const input = [...directPayload.input, call, second, ...results];
			const sent = await followUp(events, input);
			expect(sent.previous_response_id).toBeUndefined();
			expect(sent.input).toEqual(input);
		});
	}
});

describe("response output budget continuation", () => {
	for (const [before, after] of [[4096, 3072], [3072, 4096], [undefined, 2048], [2048, undefined], [null, 2048], [2048, null]]) {
		test(`keeps continuation and sends the current limit (${before} -> ${after})`, async () => {
			const { instances } = installFakeWebSocket();
			const fetch = directFetch({ sessionId: crypto.randomUUID(), transport: "websocket-cached" });
			const first = { ...directPayload, max_output_tokens: before };
			await (await fetch(responsesUrl, directRequest(first))).text();
			const output = (responseEvents("hello").at(-1)!.response as any).output;
			const added = { role: "user", content: "continue" };
			await (await fetch(responsesUrl, directRequest({
				...first, max_output_tokens: after, input: [...first.input, ...output, added],
			}))).text();
			expect(instances).toHaveLength(1);
			const frame = JSON.parse(instances[0]!.sent[1]!);
			expect(frame.previous_response_id).toBe("resp_1");
			expect(frame.input).toEqual([added]);
			expect(frame.max_output_tokens).toBe(after);
		});
	}

	for (const [field, before, after] of [
		["reasoning", { effort: "low" }, { effort: "high" }],
		["tools", [], [{ type: "function", name: "new_tool", parameters: { type: "object" } }]],
		["tool_choice", "auto", "none"],
	] as const) {
		test(`still sends full input when ${field} also changes`, async () => {
			const { instances } = installFakeWebSocket();
			const fetch = directFetch({ sessionId: crypto.randomUUID(), transport: "websocket-cached" });
			const first = { ...directPayload, max_output_tokens: 4096, [field]: before };
			await (await fetch(responsesUrl, directRequest(first))).text();
			const output = (responseEvents("hello").at(-1)!.response as any).output;
			const input = [...first.input, ...output, { role: "user", content: "continue" }];
			await (await fetch(responsesUrl, directRequest({ ...first, max_output_tokens: 3072, [field]: after, input }))).text();
			const frame = JSON.parse(instances[0]!.sent[1]!);
			expect(frame.previous_response_id).toBeUndefined();
			expect(frame.input).toEqual(input);
			expect(frame.max_output_tokens).toBe(3072);
		});
	}

	test("still sends full input when the history prefix changes", async () => {
		const { instances } = installFakeWebSocket();
		const fetch = directFetch({ sessionId: crypto.randomUUID(), transport: "websocket-cached" });
		await (await fetch(responsesUrl, directRequest({ ...directPayload, max_output_tokens: 4096 }))).text();
		const output = (responseEvents("hello").at(-1)!.response as any).output;
		const input = [{ role: "user", content: "edited" }, ...output, { role: "user", content: "continue" }];
		await (await fetch(responsesUrl, directRequest({ ...directPayload, max_output_tokens: 3072, input }))).text();
		const frame = JSON.parse(instances[0]!.sent[1]!);
		expect(frame.previous_response_id).toBeUndefined();
		expect(frame.input).toEqual(input);
	});
});

describe("request-correlated cache diagnostics", () => {
	function metered(text: string, turn: number, input: number, cached?: number, returnedTier?: string) {
		const events = responseEvents(text, turn);
		(events.at(-1)!.response as any).usage = {
			input_tokens: input, output_tokens: 1,
			...(cached !== undefined ? { input_tokens_details: { cached_tokens: cached } } : {}),
		};
		if (returnedTier !== undefined) (events.at(-1)!.response as any).service_tier = returnedTier;
		return events;
	}
	function sse(events: Record<string, unknown>[]) {
		return new Response(events.map(event => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(""), {
			headers: { "content-type": "text/event-stream" },
		});
	}
	test("captures actual finalized tier and raw WS usage without replacing caller callbacks", async () => {
		const id = randomUUID(), raw: unknown[] = [];
		installFakeWebSocket({ onSend: socket => emitEvents(socket, metered("ok", 1, 100_000, 1000, "default")) });
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const result = await provider.stream(model(), context(), {
			apiKey: "test-key", sessionId: id, transport: "websocket-cached", maxRetries: 0,
			onPayload: payload => ({ ...(payload as object), service_tier: "priority" }),
			onProviderStreamEvent: event => { raw.push(event); },
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(raw).toHaveLength(responseEvents("ok").length);
		const diagnostic = getCacheDiagnostics(id).recent[0]!;
		expect(diagnostic).toMatchObject({ requestedTier: "priority", returnedTier: "default", transport: "websocket",
			mode: "full", outcome: "completed", usage: { input: 100_000, cached: 1000, output: 1 }, severeMiss: true });
		expect(getCacheDiagnostics(id).misses).toHaveLength(1);
		clearCacheDiagnostics(id);
	});

	test("a tier change on the same socket correlates full replay with its own cache miss", async () => {
		const id = randomUUID();
		let sends = 0, selected = "default";
		installFakeWebSocket({ onSend: socket => {
			sends++;
			emitEvents(socket, metered("ok", sends, 100_000, sends === 1 ? 99_000 : 0, "default"));
		} });
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const options = { apiKey: "test-key", sessionId: id, transport: "websocket-cached" as const, maxRetries: 0,
			onPayload: (payload: unknown) => ({ ...(payload as object), service_tier: selected }) };
		const first = await provider.stream(model(), context(), options).result();
		selected = "priority";
		const next = normalizeContext({ messages: [
			{ role: "user", content: "hello", timestamp: 1 }, first, { role: "user", content: "continue", timestamp: 3 },
		] });
		await provider.stream(model(), next, options).result();
		const rows = getCacheDiagnostics(id).recent;
		expect(rows).toHaveLength(2);
		expect(rows[0]!.connection).toBe(rows[1]!.connection);
		expect(rows[1]).toMatchObject({ mode: "full", prefix: "preserved", changedSettings: ["service_tier"], severeMiss: true });
		clearCacheDiagnostics(id);
	});

	test("interleaved streams in one session cannot attach usage to the latest unrelated request", async () => {
		const id = randomUUID(), ready = deferred<void>();
		let firstSocket: FakeSocketInstance | undefined;
		installFakeWebSocket({ onSend: socket => {
			if (!firstSocket) {
				firstSocket = socket;
				emitEvents(socket, [metered("first", 1, 100_000, 99_000)[0]!]);
				ready.resolve();
			} else emitEvents(socket, metered("second", 2, 200_000, 1000));
		} });
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const options = { apiKey: "test-key", sessionId: id, transport: "websocket-cached" as const, maxRetries: 0 };
		const first = provider.stream(model(), context(), options).result();
		await ready.promise;
		const next = normalizeContext({ messages: [{ role: "user", content: "different concurrent task", timestamp: 2 }] });
		await provider.stream(model(), next, options).result();
		emitEvents(firstSocket!, metered("first", 1, 100_000, 99_000).slice(1));
		await first;
		const rows = getCacheDiagnostics(id);
		expect(rows.recent.map(r => r.usage?.input)).toEqual([100_000, 200_000]);
		expect(rows.misses.map(r => r.usage?.input)).toEqual([200_000]);
		expect(rows.recent[0]!.connection).not.toBe(rows.recent[1]!.connection);
		clearCacheDiagnostics(id);
	});

	for (const transport of ["sse", "sse-fallback", "http-size"] as const) {
		test(`correlates ${transport} raw usage without consuming or altering the response stream`, async () => {
			const id = randomUUID(), observed: unknown[] = [];
			const { instances } = installFakeWebSocket({ fail: transport === "sse-fallback" });
			let calls = 0;
			const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
			const result = await provider.stream(model(), context(), {
				apiKey: "test-key", sessionId: id, maxRetries: 0, transport: transport === "sse" ? "sse" : "auto",
				onPayload: payload => ({ ...(payload as object), service_tier: "priority",
					...(transport === "http-size" ? { input: [{ role: "user", content: "x".repeat(RESPONSES_WEBSOCKET_HTTP_THRESHOLD_BYTES) }] } : {}) }),
				onProviderStreamEvent: event => { observed.push(event); },
				fetch: async () => { calls++; return sse(metered("http result", 1, 100_000, 1000, "default")); },
			}).result();
			expect(result.stopReason).toBe("stop");
			expect(result.content).toEqual([{ type: "text", text: "http result", textSignature: expect.any(String) }]);
			expect(calls).toBe(1);
			expect(observed).toHaveLength(responseEvents("http result").length);
			expect(instances).toHaveLength(transport === "sse-fallback" ? 1 : 0);
			const rows = getCacheDiagnostics(id);
			expect(rows.recent).toHaveLength(1);
			expect(rows.misses).toHaveLength(1);
			expect(rows.recent[0]).toMatchObject({ transport, requestedTier: "priority", returnedTier: "default",
				outcome: "completed", usage: { input: 100_000, cached: 1000 } });
			clearCacheDiagnostics(id);
		});
	}

	test("missing cached usage stays unknown rather than becoming a false 0% hit", async () => {
		const id = randomUUID();
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		await provider.stream(model(), context(), { apiKey: "test-key", sessionId: id, transport: "sse", maxRetries: 0,
			fetch: async () => sse(metered("unknown cached", 1, 100_000)),
		}).result();
		const rows = getCacheDiagnostics(id);
		expect(rows.recent[0]!.usage?.cached).toBeUndefined();
		expect(rows.recent[0]!.returnedTier).toBeUndefined();
		expect(rows.misses).toHaveLength(0);
		clearCacheDiagnostics(id);
	});

	test("HTTP rejection is a failed request with unknown usage, not a billed-token claim", async () => {
		const id = randomUUID();
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const result = await provider.stream(model(), context(), { apiKey: "test-key", sessionId: id, transport: "sse", maxRetries: 0,
			fetch: async () => new Response(JSON.stringify({ error: { message: "rejected", type: "invalid_request_error" } }),
				{ status: 400, headers: { "content-type": "application/json" } }),
		}).result();
		expect(result.stopReason).toBe("error");
		expect(getCacheDiagnostics(id).recent[0]).toMatchObject({ outcome: "failed", transport: "sse" });
		expect(getCacheDiagnostics(id).recent[0]!.usage).toBeUndefined();
		clearCacheDiagnostics(id);
	});

	test("native HTTP retries get separate receipts and cannot inherit failed-attempt usage", async () => {
		const id = randomUUID(), provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		let calls = 0;
		const result = await provider.stream(model(), context(), { apiKey: "test-key", sessionId: id, transport: "sse", maxRetries: 1,
			fetch: async () => ++calls === 1
				? new Response(JSON.stringify({ error: { message: "busy" } }), { status: 503, headers: { "content-type": "application/json" } })
				: sse(metered("recovered", 1, 100_000, 99_000, "default")),
		}).result();
		expect(result.stopReason).toBe("stop");
		expect(calls).toBe(2);
		const rows = getCacheDiagnostics(id).recent;
		expect(rows).toHaveLength(2);
		expect(rows[0]!.outcome).toBe("failed");
		expect(rows[0]!.usage).toBeUndefined();
		expect(rows[1]!.usage).toEqual({ input: 100_000, cached: 99_000, output: 1 });
		expect(rows[0]!.sequence).not.toBe(rows[1]!.sequence);
		clearCacheDiagnostics(id);
	});

	test("SDK cancellation records an aborted attempt, never a zero-token success", async () => {
		const id = randomUUID(), abort = new AbortController(), ready = deferred<void>();
		installFakeWebSocket({ onSend: socket => {
			emitEvents(socket, [responseEvents("pending")[0]!]);
			ready.resolve();
		} });
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const pending = provider.stream(model(), context(), {
			apiKey: "test-key", sessionId: id, transport: "websocket-cached", maxRetries: 0, signal: abort.signal,
		}).result();
		await ready.promise;
		abort.abort();
		expect((await pending).stopReason).toBe("aborted");
		const receipt = getCacheDiagnostics(id).recent[0]!;
		expect(receipt.outcome).toBe("aborted");
		expect(receipt.usage).toBeUndefined();
		expect(getCacheDiagnostics(id).misses).toHaveLength(0);
		clearCacheDiagnostics(id);
	});
});

describe("size-aware HTTP routing", () => {
	const limit = RESPONSES_WEBSOCKET_HTTP_THRESHOLD_BYTES;
	function payloadAtBytes(bytes: number): typeof directPayload {
		const payload = { ...directPayload, input: [{ role: "user", content: "" }] };
		const overhead = Buffer.byteLength(JSON.stringify({ type: "response.create", ...payload }));
		payload.input[0]!.content = "x".repeat(bytes - overhead);
		expect(Buffer.byteLength(JSON.stringify({ type: "response.create", ...payload }))).toBe(bytes);
		return payload;
	}
	for (const mode of ["auto", "websocket", "websocket-cached"] as const) {
		test(`large first requests go straight to HTTP without a socket (${mode})`, async () => {
			const { instances } = installFakeWebSocket();
			const id = randomUUID(), payload = payloadAtBytes(limit);
			const init = directRequest(payload);
			let calls = 0;
			const fetch = directFetch({ sessionId: id, transport: mode, fetch: async (url, actual) => {
				calls++;
				expect(url).toBe(responsesUrl);
				expect(actual).toBe(init);
				return textResponse("HTTP success");
			} });
			expect(await (await fetch(responsesUrl, init)).text()).toContain("HTTP success");
			expect(calls).toBe(1);
			expect(instances).toHaveLength(0);
			const stats = formatSendStats(id);
			expect(stats).toContain("大请求 HTTP 1 次");
			expect(stats).toContain("SSE 回退 0 次");
			expect(stats).toContain("15 MiB");
			clearSendStats(id);
		});
	}
	test("below-threshold frames still use WebSocket", async () => {
		const { instances } = installFakeWebSocket();
		await (await directFetch({ transport: "websocket" })(responsesUrl, directRequest(payloadAtBytes(limit - 1)))).text();
		expect(instances).toHaveLength(1);
		expect(Buffer.byteLength(instances[0]!.sent[0]!)).toBe(limit - 1);
	});
	test("large full history remains on WebSocket when the actual delta is small", async () => {
		const { instances } = installFakeWebSocket();
		const payload = payloadAtBytes(limit - 1), id = randomUUID();
		const fetch = directFetch({ transport: "websocket-cached", sessionId: id, fetch: async () => { throw new Error("HTTP must not be used"); } });
		await (await fetch(responsesUrl, directRequest(payload))).text();
		const output = (responseEvents("hello").at(-1)! as any).response.output;
		const second = { ...payload, input: [...payload.input, ...output, { role: "user", content: "next" }] };
		expect(Buffer.byteLength(JSON.stringify({ type: "response.create", ...second }))).toBeGreaterThan(limit);
		await (await fetch(responsesUrl, directRequest(second))).text();
		expect(instances).toHaveLength(1);
		const sent = JSON.parse(instances[0]!.sent[1]!);
		expect(sent.previous_response_id).toBe("resp_1");
		expect(sent.input).toEqual([{ role: "user", content: "next" }]);
		expect(formatSendStats(id)).toContain("增量 1 次");
		expect(formatSendStats(id)).toContain("大请求 HTTP 0 次");
		clearSendStats(id);
	});
	for (const changed of ["large-delta", "tools", "history"] as const) {
		test(`${changed} causing an oversized frame uses full HTTP and evicts stale continuation`, async () => {
			const { instances } = installFakeWebSocket();
			const first = payloadAtBytes(limit - 1), id = randomUUID();
			let calls = 0;
			let second: Record<string, unknown>;
			const fetch = directFetch({ transport: "websocket-cached", sessionId: id, fetch: async (_url, init) => {
				calls++;
				expect(JSON.parse(init!.body as string)).toEqual(second);
				return textResponse("http");
			} });
			await (await fetch(responsesUrl, directRequest(first))).text();
			const output = (responseEvents("hello").at(-1)! as any).response.output;
			const input = [...first.input, ...output, { role: "user", content: changed === "large-delta" ? "z".repeat(limit) : "next" }];
			if (changed === "history") input[0] = { role: "user", content: "y" + first.input[0]!.content.slice(1) };
			second = { ...first, input, ...(changed === "tools" ? { tools: [{ type: "web_search" }] } : {}) };
			await (await fetch(responsesUrl, directRequest(second))).text();
			expect(calls).toBe(1);
			expect(instances[0]!.sent).toHaveLength(1);
			expect(instances[0]!.closeCalls).toBe(1);
			await (await fetch(responsesUrl, directRequest())).text();
			expect(instances).toHaveLength(2);
			expect(JSON.parse(instances[1]!.sent[0]!).previous_response_id).toBeUndefined();
			expect(formatSendStats(id)).toContain("大请求 HTTP 1 次");
			clearSendStats(id);
		});
	}
	test("measures UTF-8 bytes, not JavaScript string length", async () => {
		const { instances } = installFakeWebSocket();
		const payload = { ...directPayload, input: [{ role: "user", content: "界".repeat(6 * 1024 * 1024) }] };
		const frame = JSON.stringify({ type: "response.create", ...payload });
		expect(frame.length).toBeLessThan(limit);
		expect(Buffer.byteLength(frame)).toBeGreaterThan(limit);
		let calls = 0;
		await (await directFetch({ fetch: async () => { calls++; return textResponse("http"); } })(responsesUrl, directRequest(payload))).text();
		expect(calls).toBe(1);
		expect(instances).toHaveLength(0);
	});
	test("large Request inputs preserve headers, signal and original body bytes", async () => {
		const { instances } = installFakeWebSocket();
		const abort = new AbortController();
		const request = new Request(responsesUrl, { method: "POST", signal: abort.signal,
			headers: { Authorization: "Bearer private", "X-Probe": "preserved" }, body: JSON.stringify(payloadAtBytes(limit)) });
		await (await directFetch({ fetch: async (input, init) => {
			expect(input).toBe(request);
			expect(init).toBeUndefined();
			expect((input as Request).headers.get("X-Probe")).toBe("preserved");
			expect((input as Request).signal.aborted).toBe(false);
			expect(await (input as Request).text()).toBe(JSON.stringify(payloadAtBytes(limit)));
			return textResponse("http");
		} })(request)).text();
		expect(instances).toHaveLength(0);
	});
	test("HTTP failures propagate without retrying via WebSocket", async () => {
		const { instances } = installFakeWebSocket();
		let calls = 0;
		const fetch = directFetch({ fetch: async () => { calls++; throw new Error("HTTP rejected"); } });
		await expect(fetch(responsesUrl, directRequest(payloadAtBytes(limit)))).rejects.toThrow("HTTP rejected");
		expect(calls).toBe(1);
		expect(instances).toHaveLength(0);
	});
	test("large image and encrypted reasoning data are sent unchanged, not compacted", async () => {
		const { instances } = installFakeWebSocket();
		const payload = {
			...directPayload,
			input: [
				{ role: "user", content: [{ type: "input_image", image_url: "data:image/png;base64," + "A".repeat(limit) }] },
				{ type: "reasoning", id: "rs_test", encrypted_content: "opaque-replay-data", summary: [] },
			],
		};
		let calls = 0;
		await (await directFetch({ fetch: async (_input, init) => {
			calls++;
			expect(JSON.parse(init!.body as string)).toEqual(payload);
			return textResponse("http");
		} })(responsesUrl, directRequest(payload))).text();
		expect(calls).toBe(1);
		expect(instances).toHaveLength(0);
	});
	test("a pre-aborted large request does not start HTTP or WebSocket", async () => {
		const { instances } = installFakeWebSocket();
		const abort = new AbortController();
		abort.abort();
		let calls = 0;
		const fetch = directFetch({ signal: abort.signal, fetch: async () => { calls++; return textResponse("unexpected"); } });
		await expect(fetch(responsesUrl, directRequest(payloadAtBytes(limit)))).rejects.toThrow("aborted");
		expect(calls).toBe(0);
		expect(instances).toHaveLength(0);
	});
	test("a large concurrent request does not close another turn's busy socket", async () => {
		const { instances } = installFakeWebSocket({ onSend: socket => emitEvents(socket, [responseEvents("hello")[0]!]) });
		const id = randomUUID();
		const fetch = directFetch({ transport: "websocket-cached", sessionId: id, fetch: async () => textResponse("http") });
		const response = await fetch(responsesUrl, directRequest());
		await (await fetch(responsesUrl, directRequest(payloadAtBytes(limit)))).text();
		expect(instances).toHaveLength(1);
		expect(instances[0]!.closeCalls).toBe(0);
		emitEvents(instances[0]!, responseEvents("hello").slice(1));
		await response.text();
		clearSendStats(id);
	});
});

describe("missing previous response recovery", () => {
	const message = "Previous response is not available on this websocket; resend the full conversation input without previous_response_id";
	function missingFrame(shape = "nested", overrides: Record<string, unknown> = {}) {
		const error = { code: "previous_response_not_found", type: "invalid_request_error", message, ...overrides };
		return shape === "nested" ? { type: "error", error }
			: shape === "failed" ? { type: "response.failed", response: { status: "failed", error } }
			: { ...error, type: "error" };
	}
	async function rejectedDelta(frame: Record<string, unknown>, prefix: Record<string, unknown>[] = [], tools?: unknown[]) {
		let sends = 0, fallbacks = 0;
		const { instances } = installFakeWebSocket({ onSend: socket => {
			emitEvents(socket, ++sends === 1 ? responseEvents("hello") : [...prefix, frame]);
		} });
		const id = randomUUID();
		const fetch = directFetch({ sessionId: id, transport: "auto", fetch: async () => { fallbacks++; return textResponse("fallback"); } });
		const first = { ...directPayload, ...(tools ? { tools } : {}) };
		await (await fetch(responsesUrl, directRequest(first))).text();
		const output = (responseEvents("hello").at(-1)!.response as any).output;
		const next = { ...first, input: [...first.input, ...output, { role: "user", content: "continue" }] };
		const text = await (await fetch(responsesUrl, directRequest(next))).text();
		expect(JSON.parse(instances[0]!.sent[1]!).previous_response_id).toBe("resp_1");
		expect(instances[0]!.closeCalls).toBe(1);
		expect(fallbacks).toBe(0);
		return text;
	}

	for (const shape of ["nested", "flat", "failed"]) {
		test(`marks only the rejected delta retryable (${shape})`, async () => {
			const text = await rejectedDelta(missingFrame(shape));
			expect(text).toContain("WebSocket error [previous_response_not_found]");
			expect(text).toContain(message);
			expect(text).toContain('"code":"previous_response_not_found"');
		});
	}

	test("native retry sends full history on a new socket, without a private HTTP retry", async () => {
		let sends = 0, fallbacks = 0;
		const { instances } = installFakeWebSocket({ onSend: socket => {
			emitEvents(socket, ++sends === 2 ? [missingFrame()] : responseEvents("hello", sends));
		} });
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const options = {
			apiKey: "test-key", sessionId: randomUUID(), transport: "auto" as const, maxRetries: 0,
			fetch: async () => { fallbacks++; return textResponse("fallback"); },
		};
		const first = await provider.stream(model(), context(), options).result();
		const next = normalizeContext({ messages: [
			{ role: "user", content: "hello", timestamp: 1 }, first,
			{ role: "user", content: "continue", timestamp: 3 },
		] });
		let attempts = 0;
		const result = await retryAssistantCall(async () => {
			attempts++;
			return provider.stream(model(), next, options).result();
		}, { enabled: true, maxRetries: 1, baseDelayMs: 1 });
		expect(result.stopReason).toBe("stop");
		expect(attempts).toBe(2);
		expect(fallbacks).toBe(0);
		expect(instances).toHaveLength(2);
		expect(instances[0]!.closeCalls).toBe(1);
		const delta = JSON.parse(instances[0]!.sent[1]!);
		const full = JSON.parse(instances[1]!.sent[0]!);
		expect(delta.previous_response_id).toBe("resp_1");
		expect(full.previous_response_id).toBeUndefined();
		expect(full.input).toHaveLength(3);
		expect(full.input.at(-1)).toEqual(delta.input.at(-1));
	});

	test("a pre-generation rejection is safe even when hosted tools are available", async () => {
		expect(await rejectedDelta(missingFrame(), [], [{ type: "computer" }]))
			.toContain("WebSocket error [previous_response_not_found]");
	});

	for (const overrides of [
		{ code: undefined }, { code: "unknown" }, { code: "misalignment_policy_violation" },
		{ type: "authentication_error" }, { status: 403 }, { status_code: 429 },
		{ message: "This request was blocked by our safety systems." },
		{ message: "quota exceeded" }, { message: "Request aborted" },
		{ param: "tools" }, { error: { code: "invalid_api_key" } },
	]) {
		test(`does not override fatal or unrelated metadata ${JSON.stringify(overrides)}`, async () => {
			// A policy refusal without the word "policy" must still not be made retryable.
			const text = await rejectedDelta(missingFrame("nested", overrides));
			expect(text).not.toContain("WebSocket error [previous_response_not_found]");
		});
	}

	test("does not override fatal enclosing metadata", async () => {
		expect(await rejectedDelta({ ...missingFrame(), status: 403 }))
			.not.toContain("WebSocket error [previous_response_not_found]");
	});

	for (const prefix of [
		[responseEvents("hello")[0]!],
		[{ type: "response.output_text.delta", delta: "started" }],
		[{ type: "response.output_item.added", item: { type: "mcp_call" } }],
	]) {
		test(`does not retry a turn that already emitted ${prefix[0]!.type}`, async () => {
			expect(await rejectedDelta(missingFrame(), prefix))
				.not.toContain("WebSocket error [previous_response_not_found]");
		});
	}

	test("a full request is not retried merely because the error code matches", async () => {
		installFakeWebSocket({ onSend: socket => emitEvents(socket, [missingFrame()]) });
		const events = await collect({ transport: "websocket" });
		const last = events.at(-1)!;
		expect(last.type).toBe("error");
		if (last.type !== "error") throw new Error("Expected failure");
		expect(last.error.errorMessage).toBe(message);
		expect(isRetryableAssistantError(last.error)).toBe(false);
	});

	test("cancellation stops native retry after an expired delta", async () => {
		let sends = 0;
		const { instances } = installFakeWebSocket({ onSend: socket => {
			emitEvents(socket, ++sends === 1 ? responseEvents("hello") : [missingFrame()]);
		} });
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const options = { apiKey: "test-key", sessionId: randomUUID(), transport: "websocket-cached" as const, maxRetries: 0 };
		const first = await provider.stream(model(), context(), options).result();
		const next = normalizeContext({ messages: [
			{ role: "user", content: "hello", timestamp: 1 }, first,
			{ role: "user", content: "continue", timestamp: 3 },
		] });
		const abort = new AbortController();
		let attempts = 0;
		const result = await retryAssistantCall(async () => {
			attempts++;
			return provider.stream(model(), next, options).result();
		}, { enabled: true, maxRetries: 2, baseDelayMs: 1 }, abort.signal, { onRetryScheduled: () => abort.abort() });
		expect(result.stopReason).toBe("aborted");
		expect(attempts).toBe(1);
		expect(instances).toHaveLength(1);
	});

	test("a repeated rejection of the full retry does not loop through the retry budget", async () => {
		let sends = 0;
		installFakeWebSocket({ onSend: socket => {
			emitEvents(socket, ++sends === 1 ? responseEvents("hello") : [missingFrame()]);
		} });
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const options = { apiKey: "test-key", sessionId: randomUUID(), transport: "websocket-cached" as const, maxRetries: 0 };
		const first = await provider.stream(model(), context(), options).result();
		const next = normalizeContext({ messages: [
			{ role: "user", content: "hello", timestamp: 1 }, first,
			{ role: "user", content: "continue", timestamp: 3 },
		] });
		let attempts = 0;
		const result = await retryAssistantCall(async () => {
			attempts++;
			return provider.stream(model(), next, options).result();
		}, { enabled: true, maxRetries: 5, baseDelayMs: 1 });
		expect(result.stopReason).toBe("error");
		expect(result.errorMessage).toBe(message);
		expect(attempts).toBe(2);
	});

	test("native agent continuation retains an executed tool result without executing it twice", async () => {
		let sends = 0, executions = 0;
		const item = { type: "function_call", id: "fc_done", call_id: "call_done", name: "already_done", arguments: "{}", status: "completed" };
		const { instances } = installFakeWebSocket({ onSend: socket => {
			sends++;
			emitEvents(socket, sends === 1 ? [
				{ type: "response.created", response: { id: "resp_1", status: "in_progress", output: [] } },
				{ type: "response.output_item.added", output_index: 0, item: { ...item, arguments: "" } },
				{ type: "response.function_call_arguments.delta", output_index: 0, delta: "{}" },
				{ type: "response.output_item.done", output_index: 0, item },
				{ type: "response.completed", response: { id: "resp_1", status: "completed", output: [item],
					usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 } } },
			] : sends === 2 ? [missingFrame()] : responseEvents("finished", sends));
		} });
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const options = { apiKey: "test-key", sessionId: randomUUID(), transport: "websocket-cached" as const, maxRetries: 0 };
		const agent = new Agent({
			initialState: { model: model(), tools: [{
				name: "already_done", label: "Test", description: "Synthetic local action",
				parameters: { type: "object", properties: {} } as any,
				execute: async () => { executions++; return { content: [{ type: "text", text: "retained tool result" }], details: undefined }; },
			}] },
			streamFn: (m, ctx, streamOptions) => provider.streamSimple(m, ctx, { ...streamOptions, ...options }),
		});
		let attempts = 0;
		const result = await retryAssistantCall(async () => {
			if (++attempts === 1) await agent.prompt("Run the synthetic action and finish.");
			else {
				// Same failed-message removal and continuation used by native Pi.
				agent.state.messages = agent.state.messages.slice(0, -1);
				await agent.continue();
			}
			return agent.state.messages.at(-1) as any;
		}, { enabled: true, maxRetries: 1, baseDelayMs: 1 });
		expect(result.stopReason).toBe("stop");
		expect(attempts).toBe(2);
		expect(executions).toBe(1);
		expect(instances).toHaveLength(2);
		expect(JSON.parse(instances[0]!.sent[1]!).previous_response_id).toBe("resp_1");
		const full = JSON.parse(instances[1]!.sent[0]!);
		expect(full.previous_response_id).toBeUndefined();
		expect(full.input.some((entry: any) => entry.type === "function_call_output" && entry.output.includes("retained tool result"))).toBe(true);
	});
});

describe("Responses WebSocket transport", () => {
	test("independent adapter instances reuse one session connection and continuation", async () => {
		const { instances } = installFakeWebSocket();
		const a = await import(`./transport.ts?instance=${randomUUID()}`);
		const b = await import(`./transport.ts?instance=${randomUUID()}`);
		const id = randomUUID();
		const options = { apiKey: "test-key", sessionId: id, transport: "websocket-cached" as const };
		await (await a.createResponsesWebSocketFetch(model(), options)(responsesUrl, directRequest())).text();
		const output = (responseEvents("hello").at(-1)! as any).response.output;
		const second = { ...directPayload, input: [...directPayload.input, ...output, { role: "user", content: "next" }] };
		await (await b.createResponsesWebSocketFetch(model(), options)(responsesUrl, directRequest(second))).text();
		expect(instances).toHaveLength(1);
		const sent = JSON.parse(instances[0]!.sent[1]!);
		expect(sent.previous_response_id).toBe("resp_1");
		expect(sent.input).toEqual([{ role: "user", content: "next" }]);
		expect(formatSendStats(id)).toContain("全量 1 次，增量 1 次");
		a.closeResponsesWebSocketSessions(id);
		clearSendStats(id);
	});
	const lostMessage = "Upstream websocket disconnected. The turn was not replayed and its outcome may be unknown. Send a new response.create with full conversation input without previous_response_id.";
	function lostFrame(shape = "nested", overrides: Record<string, unknown> = {}) {
		const error = { code: "upstream_websocket_lost", type: "server_error", message: lostMessage, ...overrides };
		return shape === "nested" ? { type: "error", error }
			: shape === "failed" ? { type: "response.failed", response: { status: "failed", error } }
			: { ...error, type: "error" };
	}

	for (const tools of [
		[{ type: "mcp", server_label: "remote" }],
		[{ type: "namespace", name: "remote", tools: [{ type: "mcp" }] }],
		null,
		[{ type: "unknown_hosted" }],
	]) {
		test(`does not replay loss before output when incremental tools are unsafe: ${JSON.stringify(tools)}`, async () => {
			installFakeWebSocket({ onSend: socket => emitEvents(socket, [lostFrame()]) });
			const response = await directFetch()(responsesUrl, directRequest({
				...directPayload, tools: [],
				input: [{ type: "additional_tools", role: "developer", tools }, ...directPayload.input],
			}));
			expect(await response.text()).not.toContain("WebSocket error [upstream_websocket_lost]");
		});
	}

	for (const tools of [
		[{ type: "function", name: "local_only" }],
		[{ type: "custom", name: "local_custom" }],
		[{ type: "namespace", name: "functions", tools: [{ type: "function", name: "local_only" }] }],
	]) {
		test(`retains safe replay for incremental client tools: ${JSON.stringify(tools)}`, async () => {
			installFakeWebSocket({ onSend: socket => emitEvents(socket, [lostFrame()]) });
			const response = await directFetch()(responsesUrl, directRequest({
				...directPayload, tools: [],
				input: [{ type: "additional_tools", role: "developer", tools }, ...directPayload.input],
			}));
			expect(await response.text()).toContain("WebSocket error [upstream_websocket_lost]");
		});
	}

	for (const shape of ["nested", "flat", "failed"]) {
		for (const enclosing of [false, true]) {
			test(`never marks a safety refusal retryable (${shape}, enclosing=${enclosing})`, async () => {
				const refusal = "This request was blocked by our safety systems.";
				const frame = enclosing
					? { ...lostFrame(shape), message: refusal }
					: lostFrame(shape, { message: refusal });
				installFakeWebSocket({ onSend: socket => emitEvents(socket, [frame]) });
				const response = await directFetch()(responsesUrl, directRequest());
				expect(await response.text()).not.toContain("WebSocket error [upstream_websocket_lost]");
			});
		}
	}

	for (const shape of ["nested", "flat", "failed"]) {
		test(`normalizes the exact lost-turn code (${shape}) without a private fallback retry`, async () => {
			const { instances } = installFakeWebSocket({ onSend: socket => emitEvents(socket, [lostFrame(shape)]) });
			let fallbacks = 0;
			const events = await collect({ transport: "auto", fetch: async () => { fallbacks++; return textResponse("fallback"); } });
			const last = events.at(-1)!;
			expect(last.type).toBe("error");
			if (last.type !== "error") throw new Error("Expected failure");
			expect(last.error.errorMessage).toContain("WebSocket error [upstream_websocket_lost]");
			expect(last.error.errorMessage).toContain(lostMessage);
			expect(isRetryableAssistantError(last.error)).toBe(true);
			expect(fallbacks).toBe(0);
			expect(instances).toHaveLength(1);
			expect(instances[0]!.closeCalls).toBe(1);
		});
	}

	for (const stage of ["before-response", "thinking", "partial-tool"]) {
		test(`native retry replaces the failed delta with full input after ${stage}`, async () => {
			let sends = 0;
			const { instances } = installFakeWebSocket({ onSend: socket => {
				sends++;
				if (sends !== 2) { emitEvents(socket, responseEvents("hello", sends)); return; }
				const prefix: Record<string, unknown>[] = stage === "before-response" ? [] : [
					{ type: "response.created", response: { id: "failed_response", status: "in_progress", output: [] } },
					{ type: "response.output_item.added", output_index: 0, item: stage === "thinking"
						? { type: "reasoning", id: "rs_failed", summary: [] }
						: { type: "function_call", id: "fc_failed", call_id: "call_failed", name: "never_execute", arguments: "" } },
				];
				if (stage === "partial-tool") prefix.push({ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"unfinished":' });
				emitEvents(socket, [...prefix, lostFrame()]);
			} });
			const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
			const options = { apiKey: "test-key", sessionId: randomUUID(), transport: "websocket-cached" as const, maxRetries: 0 };
			const first = await provider.stream(model(), context(), options).result();
			const next = normalizeContext({ messages: [
				{ role: "user", content: "hello", timestamp: 1 }, first,
				{ role: "user", content: "continue", timestamp: 3 },
			] });
			let attempts = 0;
			const result = await retryAssistantCall(async () => {
				attempts++;
				return provider.stream(model(), next, options).result();
			}, { enabled: true, maxRetries: 1, baseDelayMs: 1 });
			expect(result.stopReason).toBe("stop");
			expect(attempts).toBe(2);
			expect(instances).toHaveLength(2);
			expect(instances[0]!.closeCalls).toBe(1);
			const failedDelta = JSON.parse(instances[0]!.sent[1]!);
			const retry = JSON.parse(instances[1]!.sent[0]!);
			expect(failedDelta.previous_response_id).toBe("resp_1");
			expect(retry.previous_response_id).toBeUndefined();
			expect(retry.input.length).toBeGreaterThan(failedDelta.input.length);
			expect(JSON.stringify(retry.input)).toContain("hello");
			expect(JSON.stringify(retry.input)).not.toContain("fc_failed");
		});
	}

	test("native retries stop at their configured budget and respect cancellation", async () => {
		installFakeWebSocket({ onSend: socket => emitEvents(socket, [lostFrame()]) });
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		let attempts = 0;
		const produce = async () => { attempts++; return provider.stream(model(), context(), { apiKey: "test-key", transport: "websocket", maxRetries: 0 }).result(); };
		const result = await retryAssistantCall(produce, { enabled: true, maxRetries: 2, baseDelayMs: 1 });
		expect(result.stopReason).toBe("error");
		expect(attempts).toBe(3);
		const abort = new AbortController();
		attempts = 0;
		const cancelled = await retryAssistantCall(produce, { enabled: true, maxRetries: 2, baseDelayMs: 1 }, abort.signal,
			{ onRetryScheduled: () => abort.abort() });
		expect(cancelled.stopReason).toBe("aborted");
		expect(attempts).toBe(1);
	});

	for (const args of ['{"unfinished":', "{}"]) {
		test(`the actual agent does not execute tools from a failed response (${args})`, async () => {
			installFakeWebSocket({ onSend: socket => emitEvents(socket, [
				{ type: "response.created", response: { id: "failed", status: "in_progress", output: [] } },
				{ type: "response.output_item.added", output_index: 0,
					item: { type: "function_call", id: "fc_failed", call_id: "call_failed", name: "never_execute", arguments: "" } },
				{ type: "response.function_call_arguments.delta", output_index: 0, delta: args },
				lostFrame(),
			]) });
			let executions = 0;
			const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
			const agent = new Agent({
				initialState: { model: model(), tools: [{
					name: "never_execute", label: "Test", description: "Must not run on failed response",
					parameters: { type: "object", properties: {} } as any,
					execute: async () => { executions++; return { content: [{ type: "text", text: "unexpected" }], details: undefined }; },
				}] },
				streamFn: (m, ctx, options) => provider.streamSimple(m, ctx, { ...options, apiKey: "test-key", transport: "websocket", maxRetries: 0 }),
			});
			await agent.prompt("Call never_execute.");
			expect(executions).toBe(0);
			expect((agent.state.messages.at(-1) as any).stopReason).toBe("error");
		});
	}

	for (const type of ["function", "custom", "web_search", "web_search_preview", "file_search"]) {
		test(`allows lost-turn classification with a ${type} tool`, async () => {
			installFakeWebSocket({ onSend: socket => emitEvents(socket, [lostFrame()]) });
			const response = await directFetch()(responsesUrl, directRequest({ ...directPayload, tools: [{ type }] }));
			expect(await response.text()).toContain("WebSocket error [upstream_websocket_lost]");
		});
	}

	for (const overrides of [
		{ code: "upstream_websocket_not_sent" }, { code: "unknown" }, { code: undefined },
		{ type: "authentication_error" }, { status: 403 }, { message: "quota exceeded" }, { message: "Request aborted" },
		{ message: "websocket: close 1009 (message too big)", code: "message_too_big" },
	]) {
		test(`does not reclassify unrelated or fatal errors ${JSON.stringify(overrides)}`, async () => {
			installFakeWebSocket({ onSend: socket => emitEvents(socket, [lostFrame("nested", overrides)]) });
			const response = await directFetch()(responsesUrl, directRequest());
			expect(await response.text()).not.toContain("WebSocket error [upstream_websocket_lost]");
		});
	}

	for (const type of ["mcp", "code_interpreter", "computer", "image_generation", "unknown_hosted"]) {
		test(`does not enable lost-turn replay with a ${type} hosted tool`, async () => {
			installFakeWebSocket({ onSend: socket => emitEvents(socket, [lostFrame()]) });
			const response = await directFetch()(responsesUrl, directRequest({ ...directPayload, tools: [{ type }] }));
			expect(await response.text()).not.toContain("WebSocket error [upstream_websocket_lost]");
		});
	}

	test("an unexpected hosted call also disables lost-turn replay", async () => {
		installFakeWebSocket({ onSend: socket => emitEvents(socket, [
			{ type: "response.output_item.added", output_index: 0, item: { type: "mcp_call" } }, lostFrame(),
		]) });
		expect(await (await directFetch()(responsesUrl, directRequest())).text()).not.toContain("WebSocket error [upstream_websocket_lost]");
	});

	test("requires the Toolkit feature flag and selects only GPT openai-responses models", () => {
		expect(shouldUseResponsesWebSocket(model(), { transport: "auto" })).toBe(false);
		expect(shouldUseResponsesWebSocket(model(), { transport: "auto" }, true)).toBe(true);
		expect(shouldUseResponsesWebSocket(model(), { transport: "websocket" }, true)).toBe(true);
		expect(shouldUseResponsesWebSocket(model(), { transport: "sse" }, true)).toBe(false);
		expect(shouldUseResponsesWebSocket(model({ id: "o3-mini" }), { transport: "auto" }, true)).toBe(false);
		expect(shouldUseResponsesWebSocket(model({ api: "openai-completions" }), { transport: "auto" }, true)).toBe(false);
	});

	test("builds the generic Responses WebSocket URL from the model base URL", () => {
		expect(buildResponsesWebSocketUrl(model())).toBe("wss://example.test/v1/responses?model=gpt-test");
		expect(buildResponsesWebSocketUrl(model({ baseUrl: "http://localhost:8080/v1/" }))).toBe(
			"ws://localhost:8080/v1/responses?model=gpt-test",
		);
	});

	test("sends a standard response.create frame and lets Pi parse the bridged SSE events", async () => {
		const { instances } = installFakeWebSocket();
		let fallbackCalls = 0;
		const fallback: FetchFunction = async () => {
			fallbackCalls++;
			return textResponse("fallback");
		};
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const stream = provider.stream(model(), context(), { transport: "websocket", apiKey: "test-key", fetch: fallback });
		const events = [];
		for await (const event of stream) events.push(event);

		expect(fallbackCalls).toBe(0);
		expect(instances).toHaveLength(1);
		expect(instances[0]!.url).toBe("wss://example.test/v1/responses?model=gpt-test");
		expect(instances[0]!.headers?.authorization).toBe("Bearer test-key");
		const frame = JSON.parse(instances[0]!.sent[0]!) as Record<string, unknown>;
		expect(frame.type).toBe("response.create");
		expect(frame.model).toBe("gpt-test");
		expect(events.some((event) => event.type === "text_delta" && event.delta === "hello")).toBe(true);
		expect(events.at(-1)?.type).toBe("done");
	});

	test("preserves authorization supplied through Pi headers", async () => {
		const { instances } = installFakeWebSocket();
		const fallback: FetchFunction = async () => textResponse("fallback");
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const stream = provider.stream(model(), context(), {
			transport: "websocket",
			headers: { authorization: "Bearer header-key" },
			fetch: fallback,
		});
		for await (const _event of stream) {
			// drain
		}
		expect(instances[0]!.headers?.authorization).toBe("Bearer header-key");
	});

	test("active tool work holds the connection until the age limit, then restores idle expiry", async () => {
		installFakeWebSocket();
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const id = randomUUID(), owner = Symbol();
		for await (const _ of provider.stream(model(), context(), { transport: "auto", apiKey: "test", sessionId: id })) { /* drain */ }
		const entries = Reflect.get(globalThis, Symbol.for("pi-openai-toolkit.responses-websocket.sockets"));
		const entry = [...entries.values()].find(e => e.sessionId === id);
		expect(entry.idleTimer._idleTimeout).toBe(300000);
		try {
			setToolWork(id, owner, true);
			expect(entry.idleTimer._idleTimeout).toBeGreaterThan(3000000);
		} finally { setToolWork(id, owner, false); }
		expect(entry.idleTimer._idleTimeout).toBe(300000);
	});

	test("reuses the session socket and sends only the post-response input delta", async () => {
		const { instances } = installFakeWebSocket();
		let fallbackCalls = 0;
		const fallback: FetchFunction = async () => {
			fallbackCalls++;
			return textResponse("fallback");
		};
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const options = { transport: "auto" as const, apiKey: "test-key", sessionId: "session-1", fetch: fallback };
		const firstEvents = [];
		for await (const event of provider.stream(model(), context(), options)) firstEvents.push(event);
		const done = firstEvents.find((event) => event.type === "done");
		if (!done || done.type !== "done") throw new Error("first response did not complete");

		const secondContext = normalizeContext({
			messages: [
				{ role: "user", content: "hello", timestamp: 1 },
				done.message,
				{ role: "user", content: "second", timestamp: 3 },
			],
		});
		const secondEvents = [];
		for await (const event of provider.stream(model(), secondContext, options)) secondEvents.push(event);

		expect(fallbackCalls).toBe(0);
		expect(instances).toHaveLength(1);
		expect(instances[0]!.sent).toHaveLength(2);
		const firstFrame = JSON.parse(instances[0]!.sent[0]!) as Record<string, unknown>;
		const secondFrame = JSON.parse(instances[0]!.sent[1]!) as Record<string, unknown>;
		expect(firstFrame.previous_response_id).toBeUndefined();
		expect(secondFrame.previous_response_id).toBe("resp_1");
		expect(secondFrame.input).toHaveLength(1);
		expect(JSON.stringify(secondFrame.input)).not.toContain("hello");
		expect(secondEvents.some((event) => event.type === "text_delta" && event.delta === "second")).toBe(true);
	});

	test("auto falls back to the original HTTP/SSE fetch before WS emits a response", async () => {
		installFakeWebSocket({ fail: true });
		let fallbackCalls = 0;
		const fallback: FetchFunction = async () => {
			fallbackCalls++;
			return textResponse("fallback");
		};
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const stream = provider.stream(model(), context(), { transport: "auto", apiKey: "test-key", fetch: fallback });
		const events = [];
		for await (const event of stream) events.push(event);

		expect(fallbackCalls).toBe(1);
		expect(events.some((event) => event.type === "text_delta" && event.delta === "fallback")).toBe(true);
		expect(events.at(-1)?.type).toBe("done");
	});

	for (const failure of ["close", "error", "send", "error-frame", "failed-frame"] as const) {
		test(`auto recovers post-open/pre-event ${failure} once`, async () => {
			const { instances } = installFakeWebSocket({ onSend: (socket) => {
				if (failure === "send") throw new Error("send failed");
				queueMicrotask(() => {
					if (failure === "close") socket.peerClose();
					else if (failure === "error") socket.emit("error", {});
					else socket.message(failureEvent(failure === "failed-frame" ? "response.failed" : "error"));
				});
			} });
			let calls = 0;
			const events = await collect({ transport: "auto", fetch: async () => { calls++; return textResponse("fallback"); } });
			expect(calls).toBe(1);
			expect(events.at(-1)?.type).toBe("done");
			expect(events.filter((e) => e.type === "text_delta").map((e) => e.delta)).toEqual(["fallback"]);
			expect(instances[0]!.listenerCount()).toBe(0);
			expect(instances[0]!.closeCalls).toBeLessThanOrEqual(1);
		});
	}

	for (const transport of ["websocket", "websocket-cached"] as const) {
		for (const shape of ["error", "response.failed"] as const) {
			test(`${transport} makes the precise ${shape} interruption retryable without SSE`, async () => {
				const original = failureEvent(shape);
				installFakeWebSocket({ onSend: (socket) => emitEvents(socket, [original]) });
				let calls = 0;
				const events = await collect({ transport, fetch: async () => { calls++; return textResponse("unexpected"); } });
				const last = events.at(-1);
				expect(calls).toBe(0);
				expect(last?.type).toBe("error");
				if (last?.type !== "error") throw new Error("expected failed attempt");
				expect(last.error.errorMessage).toContain(interruption);
				expect(isRetryableAssistantError(last.error)).toBe(true);
				expect(original).toEqual(failureEvent(shape));
			});
		}
	}

	for (const progress of ["created", "text", "tool"] as const) {
		test(`auto never splices after committed ${progress} events`, async () => {
			const frames = responseEvents("half").slice(0, progress === "created" ? 1 : 3);
			if (progress === "tool") frames.splice(1, 2,
				{ type: "response.output_item.added", output_index: 0, item: { type: "function_call", id: "fc_fail", call_id: "call_fail", name: "write", arguments: "" } },
				{ type: "response.function_call_arguments.delta", output_index: 0, delta: '{"path":' },
			);
			installFakeWebSocket({ onSend: (socket) => emitEvents(socket, [...frames, upstreamError]) });
			let calls = 0;
			const events = await collect({ transport: "auto", fetch: async () => { calls++; return textResponse("unexpected"); } });
			const last = events.at(-1);
			expect(calls).toBe(0);
			expect(last?.type).toBe("error");
			if (last?.type !== "error") throw new Error("expected failed attempt");
			expect(isRetryableAssistantError(last.error)).toBe(true);
			if (progress === "text") expect(events.some((e) => e.type === "text_delta" && e.delta === "half")).toBe(true);
			if (progress === "tool") expect(events.some((e) => e.type === "toolcall_delta")).toBe(true);
		});
	}

	for (const shape of ["error", "response.failed"] as const) {
		for (const code of ["invalid_api_key", "authentication_error", "insufficient_quota", "billing_error", "context_length_exceeded", "invalid_request_error", "content_policy_violation", "unknown_failure"]) {
			test(`does not promote ${shape} ${code} even with the exact interruption text`, async () => {
				installFakeWebSocket({ onSend: (socket) => emitEvents(socket, [failureEvent(shape, code)]) });
				let calls = 0;
				const events = await collect({ transport: "auto", fetch: async () => { calls++; return textResponse("unexpected"); } });
				const last = events.at(-1);
				expect(calls).toBe(0);
				expect(last?.type).toBe("error");
				if (last?.type !== "error") throw new Error("expected failed attempt");
				expect(last.error.errorMessage).not.toContain("WebSocket error:");
				expect(isRetryableAssistantError(last.error)).toBe(false);
			});
		}
	}

	for (const message of ["generic stream error", `insufficient_quota: ${interruption}`, `Invalid API key: ${interruption}`, `context_length_exceeded: ${interruption}`]) {
		test(`does not broaden retry classification for ${message}`, async () => {
			installFakeWebSocket({ onSend: (socket) => emitEvents(socket, [failureEvent("error", "stream_error", message)]) });
			let calls = 0;
			const events = await collect({ transport: "auto", fetch: async () => { calls++; return textResponse("unexpected"); } });
			const last = events.at(-1);
			expect(calls).toBe(0);
			expect(last?.type).toBe("error");
			if (last?.type !== "error") throw new Error("expected failed attempt");
			expect(last.error.errorMessage).not.toContain("WebSocket error:");
		});
	}

	for (const shape of ["error", "response.failed"] as const) {
		for (const metadata of [{ type: "authentication_error" }, { status: 401 }, { status_code: 403 }, { code: 400 }]) {
			test(`rejects incompatible ${shape} error metadata ${JSON.stringify(metadata)}`, async () => {
				const frame = failureEvent(shape);
				if (shape === "error") Object.assign(frame, { error: metadata });
				else Object.assign((frame as { response: { error: unknown } }).response.error!, metadata);
				installFakeWebSocket({ onSend: (socket) => emitEvents(socket, [frame]) });
				let calls = 0;
				const events = await collect({ fetch: async () => { calls++; return textResponse("unexpected"); } });
				const last = events.at(-1);
				expect(calls).toBe(0);
				if (last?.type !== "error") throw new Error("expected failed attempt");
				expect(last.error.errorMessage).not.toContain("WebSocket error:");
			});
		}
	}

	for (const envelope of ["event", "response"] as const) {
		test(`does not ignore fatal metadata on the ${envelope} failure envelope`, async () => {
			const frame = failureEvent("response.failed");
			Object.assign(envelope === "event" ? frame : frame.response!, { status_code: 401, code: "invalid_api_key" });
			installFakeWebSocket({ onSend: (socket) => emitEvents(socket, [frame]) });
			let calls = 0;
			const events = await collect({ fetch: async () => { calls++; return textResponse("unexpected"); } });
			expect(calls).toBe(0);
			const last = events.at(-1);
			if (last?.type !== "error") throw new Error("expected failed attempt");
			expect(last.error.errorMessage).not.toContain("WebSocket error:");
		});
	}

	for (const failure of ["close", "error", "idle"] as const) {
		test(`committed local ${failure} fails retryably without SSE`, async () => {
			const { instances } = installFakeWebSocket({ onSend: (socket) => {
				emitEvents(socket, responseEvents("pending").slice(0, 1));
				if (failure === "close") queueMicrotask(() => socket.peerClose());
				if (failure === "error") queueMicrotask(() => socket.emit("error", { message: "connection lost" }));
			} });
			let calls = 0;
			// Direct body consumption isolates the WS idle budget from the SDK's
			// total request deadline, which is tested separately below.
			const response = await directFetch({ timeoutMs: failure === "idle" ? 10 : 0, fetch: async () => { calls++; return textResponse("unexpected"); } })(responsesUrl, directRequest());
			await expect(response.text()).rejects.toThrow(/WebSocket (?:error|closed|idle timeout)/);
			expect(calls).toBe(0);
			expect(instances[0]!.listenerCount()).toBe(0);
		});
	}

	test("unknown typed events commit conservatively before an interruption", async () => {
		installFakeWebSocket({ onSend: (socket) => emitEvents(socket, [{ type: "response.future_event" }, upstreamError]) });
		let calls = 0;
		const response = await directFetch({ fetch: async () => { calls++; return textResponse("unexpected"); } })(responsesUrl, directRequest());
		const text = await response.text();
		expect(text).toContain("response.future_event");
		expect(text).toContain(`WebSocket error: ${interruption}`);
		expect(calls).toBe(0);
	});

	for (const data of ["", 42, {}, JSON.stringify({ type: "" }), JSON.stringify([])]) {
		test(`invalid uncommitted frame ${JSON.stringify(data)} never authorizes fallback`, async () => {
			installFakeWebSocket({ onSend: (socket) => socket.emit("message", { data }) });
			let calls = 0;
			const response = await directFetch({ timeoutMs: 10, fetch: async () => { calls++; return textResponse("unexpected"); } })(responsesUrl, directRequest());
			await expect(response.text()).rejects.toThrow();
			expect(calls).toBe(0);
		});
	}

	for (const mode of ["sse", "auto"] as const) {
		test(`${mode} preserves original fallback/SSE error classification`, async () => {
			installFakeWebSocket({ fail: true });
			let calls = 0;
			const events = await collect({ transport: mode, fetch: async () => {
				calls++;
				return new Response(`event: error\ndata: ${JSON.stringify(upstreamError)}\n\n`, { headers: { "content-type": "text/event-stream" } });
			} });
			const last = events.at(-1);
			expect(calls).toBe(1);
			if (last?.type !== "error") throw new Error("expected native SSE failure");
			expect(last.error.errorMessage).toBe(interruption);
			expect(isRetryableAssistantError(last.error)).toBe(false);
		});
	}

	for (const error of [new Error("Request was aborted"), new Error("Response stream was cancelled"), Object.assign(new Error("operation stopped"), { name: "AbortError" })]) {
		test(`send cancellation ${error.name}: ${error.message} is not promoted`, async () => {
			installFakeWebSocket({ onSend: () => { throw error; } });
			let calls = 0;
			const response = await directFetch({ fetch: async () => { calls++; return textResponse("unexpected"); } })(responsesUrl, directRequest());
			await expect(response.text()).rejects.toThrow(error.message);
			expect(calls).toBe(0);
		});
	}

	test("abort just before fallback does not issue HTTP", async () => {
		const controller = new AbortController();
		installFakeWebSocket({ onSend: (socket) => {
			socket.emit("error", { message: "connection lost" });
			controller.abort();
		} });
		let calls = 0;
		await expect(directFetch({ signal: controller.signal, fetch: async () => { calls++; return textResponse("unexpected"); } })(responsesUrl, directRequest())).rejects.toThrow(/abort/i);
		expect(calls).toBe(0);
	});

	test("protocol/policy socket rejection never authorizes fallback", async () => {
		installFakeWebSocket({ onSend: (socket) => socket.emit("close", { code: 1008, reason: "request rejected" }) });
		let calls = 0;
		const response = await directFetch({ fetch: async () => { calls++; return textResponse("unexpected"); } })(responsesUrl, directRequest());
		await expect(response.text()).rejects.toThrow("Responses connection rejected (1008): request rejected");
		expect(calls).toBe(0);
	});

	test("constructor-time abort settles even if the socket never opens", async () => {
		const controller = new AbortController();
		const { instances } = installFakeWebSocket({ noOpen: true, onConstruct: () => controller.abort() });
		let calls = 0;
		await expect(directFetch({ signal: controller.signal, websocketConnectTimeoutMs: 20,
			fetch: async () => { calls++; return textResponse("unexpected"); },
		})(responsesUrl, directRequest())).rejects.toThrow(/abort/i);
		expect(calls).toBe(0);
		expect(instances[0]!.listenerCount()).toBe(0);
		expect(instances[0]!.closeCalls).toBe(1);
	});

	test("Request.signal cancels bootstrap with a null init signal", async () => {
		const sent = deferred<void>();
		const controller = new AbortController();
		const { instances } = installFakeWebSocket({ onSend: () => sent.resolve() });
		let calls = 0;
		const request = new Request(responsesUrl, { ...directRequest(), signal: controller.signal });
		const promise = directFetch({ fetch: async () => { calls++; return textResponse("unexpected"); } })(request, { signal: null });
		await sent.promise;
		controller.abort();
		await expect(promise).rejects.toThrow(/abort/i);
		expect(calls).toBe(0);
		expect(instances[0]!.listenerCount()).toBe(0);
	});

	test("malformed frames fail rather than silently replaying", async () => {
		const { instances } = installFakeWebSocket({ onSend: (socket) => queueMicrotask(() => socket.emit("message", { data: "not JSON" })) });
		let calls = 0;
		const events = await collect({ transport: "auto", fetch: async () => { calls++; return textResponse("unexpected"); } });
		expect(calls).toBe(0);
		expect(events.at(-1)?.type).toBe("error");
		expect(instances[0]!.listenerCount()).toBe(0);
	});

	test("cached delta failure falls back with full opaque input and evicts continuation", async () => {
		const { instances } = installFakeWebSocket({ onSend: (socket) => {
			if (socket.sent.length === 2) queueMicrotask(() => socket.peerClose());
			else emitEvents(socket, responseEvents("hello"));
		} });
		let calls = 0;
		let fallbackBody: unknown;
		const fetch = directFetch({ transport: "auto", sessionId: "recovery-session", fetch: async (input, init) => {
			calls++;
			const request = new Request(input, init);
			expect(request.headers.get("X-Custom")).toBe("preserve-me");
			fallbackBody = await request.json();
			return textResponse("fallback");
		} });
		const first = { ...directPayload, input: [{ type: "compaction", encrypted_content: "opaque-active-window" }, ...directPayload.input] };
		await (await fetch(responsesUrl, directRequest(first))).text();
		const terminal = responseEvents("hello").at(-1)! as { response: { output: unknown[] } };
		const full = { ...first, input: [...first.input, ...terminal.response.output, { role: "user", content: "current-tail" }] };
		await (await fetch(responsesUrl, directRequest(full))).text();
		expect(calls).toBe(1);
		expect(fallbackBody).toEqual(full);
		const delta = JSON.parse(instances[0]!.sent[1]!);
		expect(delta.previous_response_id).toBe("resp_1");
		expect(delta.input).toEqual([{ role: "user", content: "current-tail" }]);
		await (await fetch(responsesUrl, directRequest(full))).text();
		expect(instances).toHaveLength(2);
		const next = JSON.parse(instances[1]!.sent[0]!);
		expect(next.previous_response_id).toBeUndefined();
		expect(next.input).toEqual(full.input);
	});

	test("pre-abort and abort between acquire and send never dispatch or fallback", async () => {
		let calls = 0;
		const controller = new AbortController();
		controller.abort();
		const { instances } = installFakeWebSocket();
		const fetch = directFetch({ signal: controller.signal, fetch: async () => { calls++; return textResponse("unexpected"); } });
		await expect(fetch(responsesUrl, directRequest())).rejects.toThrow(/abort/i);
		expect(instances).toHaveLength(0);
		const gapController = new AbortController();
		const gap = installFakeWebSocket({ onOpen: () => gapController.abort() });
		await expect(directFetch({ signal: gapController.signal, fetch: async () => { calls++; return textResponse("unexpected"); } })(responsesUrl, directRequest())).rejects.toThrow(/abort/i);
		expect(calls).toBe(0);
		expect(gap.instances[0]!.sent).toHaveLength(0);
		expect(gap.instances[0]!.listenerCount()).toBe(0);
	});

	test("abort breaks a stuck bootstrap decode and late frames cannot revive it", async () => {
		const started = deferred<void>();
		const bytes = deferred<ArrayBuffer>();
		const controller = new AbortController();
		const { instances } = installFakeWebSocket({ onSend: (socket) => socket.emit("message", { data: { arrayBuffer: () => {
			started.resolve();
			return bytes.promise;
		} } }) });
		let calls = 0;
		const promise = directFetch({ signal: controller.signal, fetch: async () => { calls++; return textResponse("unexpected"); } })(responsesUrl, directRequest());
		await started.promise;
		controller.abort();
		await expect(promise).rejects.toThrow(/abort/i);
		bytes.resolve(new TextEncoder().encode(JSON.stringify(responseEvents("late")[0])).buffer);
		await Promise.resolve();
		await Promise.resolve();
		expect(calls).toBe(0);
		expect(instances[0]!.closeCalls).toBe(1);
		expect(instances[0]!.listenerCount()).toBe(0);
	});

	test("the native SDK deadline cancels bootstrap rather than issuing a fallback", async () => {
		const { instances } = installFakeWebSocket({ onSend: () => {} });
		let calls = 0;
		const events = await collect({ timeoutMs: 10, transport: "auto", fetch: async () => { calls++; return textResponse("unexpected"); } });
		expect(calls).toBe(0);
		expect(events.at(-1)?.type).toBe("error");
		expect(instances[0]!.listenerCount()).toBe(0);
	});

	test("idle timeout can recover while a decoder never resolves", async () => {
		const { instances } = installFakeWebSocket({ onSend: (socket) => socket.emit("message", { data: { arrayBuffer: () => new Promise(() => {}) } }) });
		let calls = 0;
		const response = await directFetch({ timeoutMs: 10, fetch: async () => { calls++; return textResponse("fallback"); } })(responsesUrl, directRequest());
		expect(await response.text()).toContain("fallback");
		expect(calls).toBe(1);
		expect(instances[0]!.listenerCount()).toBe(0);
	});

	test("decoder order preserves completion before a trailing close", async () => {
		const bytes = deferred<ArrayBuffer>();
		installFakeWebSocket({ onSend: (socket) => {
			const frames = responseEvents("ordered");
			socket.emit("message", { data: { arrayBuffer: () => bytes.promise } });
			emitEvents(socket, frames.slice(1));
			queueMicrotask(() => socket.peerClose());
			setTimeout(() => bytes.resolve(new TextEncoder().encode(JSON.stringify(frames[0])).buffer), 5);
		} });
		let calls = 0;
		const response = await directFetch({ fetch: async () => { calls++; return textResponse("unexpected"); } })(responsesUrl, directRequest());
		const text = await response.text();
		expect(calls).toBe(0);
		expect(text.indexOf("response.created")).toBeLessThan(text.indexOf("response.completed"));
		expect(text).toContain("ordered");
	});

	test("consumer body cancellation evicts a committed socket without fallback", async () => {
		const { instances } = installFakeWebSocket({ onSend: (socket) => emitEvents(socket, responseEvents("pending").slice(0, 1)) });
		let calls = 0;
		const response = await directFetch({ sessionId: "cancel-session", fetch: async () => { calls++; return textResponse("unexpected"); } })(responsesUrl, directRequest());
		await response.body!.cancel();
		expect(calls).toBe(0);
		expect(instances[0]!.listenerCount()).toBe(0);
		expect(instances[0]!.closeCalls).toBe(1);
	});

	test("a disabled provider delegates without touching WebSocket", async () => {
		const calls = { stream: 0 };
		const original = {
			api: "openai-responses" as const,
			stream() {
				calls.stream++;
				throw new Error("delegated");
			},
			streamSimple() {
				throw new Error("delegated");
			},
		};
		const provider = createResponsesWebSocketProvider(original, false);
		expect(() => provider.stream(model(), context(), { transport: "websocket", apiKey: "test-key" })).toThrow("delegated");
		expect(calls.stream).toBe(1);
	});

	test("explicit SSE bypasses the WebSocket wrapper", async () => {
		const fallback: FetchFunction = async () => textResponse("sse");
		const provider = createResponsesWebSocketProvider(originalResponsesProvider(), true);
		const stream = provider.stream(model(), context(), { transport: "sse", apiKey: "test-key", fetch: fallback });
		const events = [];
		for await (const event of stream) events.push(event);
		expect(events.some((event) => event.type === "text_delta" && event.delta === "sse")).toBe(true);
	});
});


describe("Responses replay metadata", () => {
 const cases: Array<{name:string; original:Record<string,unknown>; replay:Record<string,unknown>; delta:boolean}> = [
  {name:"completed function status",original:{type:"function_call",id:"fc_1",call_id:"call_1",name:"bash",arguments:'{"command":"pwd"}',status:"completed"},replay:{type:"function_call",id:"fc_1",call_id:"call_1",name:"bash",arguments:'{"command":"pwd"}'},delta:true},
  {name:"completed custom tool status",original:{type:"custom_tool_call",id:"ctc_1",call_id:"call_1",name:"patch",input:"patch text",status:"completed"},replay:{type:"custom_tool_call",id:"ctc_1",call_id:"call_1",name:"patch",input:"patch text"},delta:true},
  {name:"output text logprobs",original:{type:"message",role:"assistant",id:"msg_1",status:"completed",content:[{type:"output_text",text:"hello",annotations:[],logprobs:[]}]},replay:{type:"message",role:"assistant",id:"msg_1",status:"completed",content:[{type:"output_text",text:"hello",annotations:[]}]},delta:true},
  {name:"changed arguments",original:{type:"function_call",id:"fc_1",call_id:"call_1",name:"bash",arguments:'{"command":"pwd"}',status:"completed"},replay:{type:"function_call",id:"fc_1",call_id:"call_1",name:"bash",arguments:'{"command":"ls"}'},delta:false},
  {name:"unfinished tool status",original:{type:"function_call",id:"fc_1",call_id:"call_1",name:"bash",arguments:"{}",status:"in_progress"},replay:{type:"function_call",id:"fc_1",call_id:"call_1",name:"bash",arguments:"{}"},delta:false},
 ];
 for (const c of cases) test(c.name, async () => {
  const events=[{type:"response.completed",response:{id:"resp_metadata",status:"completed",output:[c.original]}}];
  const {instances}=installFakeWebSocket({onSend:socket=>emitEvents(socket,events)});
  const fetch=directFetch({transport:"websocket-cached",sessionId:"metadata"});
  await (await fetch(responsesUrl,directRequest())).text();
  const payload={...directPayload,input:[...directPayload.input,c.replay,{role:"user",content:"next"}]};
  await (await fetch(responsesUrl,directRequest(payload))).text();
  const sent=JSON.parse(instances[0]!.sent[1]!);
  expect(!!sent.previous_response_id).toBe(c.delta);
  expect(sent.input).toEqual(c.delta?[{role:"user",content:"next"}]:payload.input);
  expect(c.original).toEqual(events[0]!.response.output[0]);
 });
});


test("continuation diagnostics distinguish expected rebuilds from prefix changes", async () => {
 const outcomes: string[] = [];
 const dispose = observeContinuation("diagnostics", outcome => outcomes.push(outcome));
 try {
  installFakeWebSocket({onSend: socket => emitEvents(socket, responseEvents("hello"))});
  const fetch = directFetch({transport:"websocket-cached",sessionId:"diagnostics"});
  await (await fetch(responsesUrl,directRequest())).text();
  const output = (responseEvents("hello").at(-1)! as any).response.output;
  const full = {...directPayload,input:[...directPayload.input,...output,{role:"user",content:"next"}]};
  await (await fetch(responsesUrl,directRequest(full))).text();
  const changed = {...full,input:[{role:"user",content:"edited"},...full.input.slice(1),...output,{role:"user",content:"tail"}]};
  await (await fetch(responsesUrl,directRequest(changed))).text();
  await (await fetch(responsesUrl,directRequest())).text();
  await (await fetch(responsesUrl,directRequest({...directPayload,tools:[{type:"web_search"}]}))).text();
  expect(outcomes).toEqual(["expected-full","delta","prefix-mismatch","expected-full","expected-full"]);
  expect(formatSendStats("diagnostics")).toContain("全量 4 次，增量 1 次");
  expect(formatSendStats("diagnostics")).toContain("历史前缀不匹配");
  expect(formatSendStats("diagnostics")).toContain("请求设置发生变化");
  clearSendStats("diagnostics");
 } finally { dispose(); }
});
