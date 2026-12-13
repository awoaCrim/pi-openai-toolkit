import { describe, expect, test } from "bun:test";
import extension from "./extension-runtime";

describe("inactive provider API", () => {
	test("request-path hooks do nothing and never read configuration", async () => {
		const handlers = new Map<string, (event: any, ctx: any) => unknown>();
		let reads = 0;
		let aborts = 0;
		const notices: string[] = [];
		extension({
			on: (name: string, handler: (event: any, ctx: any) => unknown) => handlers.set(name, handler),
			registerTool: () => undefined,
			getAllTools: () => [],
			getActiveTools: () => [],
			setActiveTools: () => undefined,
			sendMessage: () => undefined,
		} as never, {
			loadConfig: () => {
				reads += 1;
				throw new Error("configuration must not be read");
			},
		});
		const ctx = {
			model: { provider: "other", api: "openai-completions", id: "chat" },
			hasUI: true,
			ui: { notify: (message: string) => notices.push(message), setStatus: () => undefined },
			abort: () => { aborts += 1; },
			sessionManager: { getSessionId: () => "session-inactive", getBranch: () => [] },
		};
		const payload = { model: "chat", input: [], tools: [] };

		handlers.get("session_start")!({}, ctx);
		handlers.get("session_tree")!({}, ctx);
		expect(await handlers.get("context_with_system")!({ messages: [] }, ctx)).toBeUndefined();
		expect(await handlers.get("before_provider_request")!({ payload }, ctx)).toBeUndefined();
		expect(await handlers.get("before_provider_headers")!({ headers: {} }, ctx)).toBeUndefined();
		expect(payload).toEqual({ model: "chat", input: [], tools: [] });
		expect(reads).toBe(0);
		expect(aborts).toBe(0);
		expect(notices).toEqual([]);
	});
});
