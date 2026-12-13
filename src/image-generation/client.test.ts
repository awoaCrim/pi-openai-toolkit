import { describe, expect, test } from "bun:test";
import type { ResponsesRuntime } from "../runtime";
import { DEFAULT_IMAGE_GENERATION_MODEL } from "../types";
import { _clientTest, requestGeneratedImage } from "./client";
import { buildImageGenerationRequest, normalizeGenerateImageParams } from "./protocol";
import { completedImageResponse, validPng } from "./test-helpers";

function runtime(overrides: Partial<ResponsesRuntime> = {}): ResponsesRuntime {
	return {
		provider: "newapi",
		api: "openai-responses",
		model: "gpt-5.5",
		baseUrl: "https://gateway.example/v1",
		apiKey: "sk-secret",
		headers: { "x-auth-header": "resolved" },
		responsesPath: "responses",
		responsesUrl: "https://gateway.example/v1/responses",
		currentModel: {
			provider: "newapi",
			api: "openai-responses",
			id: "gpt-5.5",
			baseUrl: "https://gateway.example/v1",
			headers: { "x-model-header": "model", "x-remove": "old" },
		} as never,
		...overrides,
	};
}

function codexToken(accountId: string): string {
	return [
		Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url"),
		Buffer.from(
			JSON.stringify({
				"https://api.openai.com/auth": { chatgpt_account_id: accountId },
			}),
		).toString("base64url"),
		"signature",
	].join(".");
}

function body(overrides: Parameters<typeof normalizeGenerateImageParams>[0] = {}) {
	return buildImageGenerationRequest({
		imageModel: DEFAULT_IMAGE_GENERATION_MODEL,
		params: normalizeGenerateImageParams({ prompt: "draw a cat", ...overrides }),
		references: [],
	});
}

describe("image generation client", () => {
	test("preserves provider headers and supports omitting content-type for multipart", () => {
		const headers = _clientTest.buildRequestHeaders(
			runtime({
				headers: {
					"X-Model-Header": "resolved-override",
					"x-remove": null,
					Authorization: "Custom auth",
				},
			}),
		);
		expect(headers.get("x-model-header")).toBe("resolved-override");
		expect(headers.has("x-remove")).toBe(false);
		expect(headers.get("authorization")).toBe("Custom auth");
		expect(headers.get("content-type")).toBe("application/json");
		expect(headers.get("accept")).toBe("application/json");

		const multipartHeaders = _clientTest.buildRequestHeaders(runtime(), null);
		expect(multipartHeaders.has("content-type")).toBe(false);
	});

	test("adds the established Codex headers for a current Codex model", () => {
		const token = codexToken("acct_image");
		const headers = _clientTest.buildRequestHeaders(
			runtime({
				api: "openai-codex-responses",
				apiKey: token,
				responsesPath: "codex/responses",
				responsesUrl: "https://chatgpt.com/backend-api/codex/responses",
				currentModel: {
					provider: "openai-codex",
					api: "openai-codex-responses",
					id: "gpt-5.5",
					baseUrl: "https://chatgpt.com/backend-api",
				} as never,
			}),
		);
		expect(headers.get("authorization")).toBe(`Bearer ${token}`);
		expect(headers.get("chatgpt-account-id")).toBe("acct_image");
		expect(headers.get("originator")).toBe("pi");
		expect(headers.get("openai-beta")).toBe("responses=experimental");
		expect(headers.get("user-agent")).toContain("pi (");
	});

	test("builds API-family-specific image endpoints", () => {
		expect(_clientTest.buildImagesEndpoint(runtime(), "generate")).toBe(
			"https://gateway.example/v1/images/generations",
		);
		expect(_clientTest.buildImagesEndpoint(runtime(), "edit")).toBe("https://gateway.example/v1/images/edits");
		expect(
			_clientTest.buildImagesEndpoint(
				runtime({ api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" }),
				"generate",
			),
		).toBe("https://chatgpt.com/backend-api/codex/images/generations");
		expect(
			_clientTest.buildImagesEndpoint(
				runtime({ api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api/codex" }),
				"edit",
			),
		).toBe("https://chatgpt.com/backend-api/codex/images/edits");
		expect(() => _clientTest.buildImagesEndpoint(runtime({ baseUrl: "https://gateway.example/v1/responses" }), "generate"))
			.toThrow("provider base URL");
	});

	test("sends one independent JSON Images request without Responses tool fields", async () => {
		let calls = 0;
		let capturedUrl = "";
		let capturedInit: RequestInit | undefined;
		const result = await requestGeneratedImage({
			runtime: runtime(),
			body: body(),
			fetchFn: async (input, init) => {
				calls += 1;
				capturedUrl = String(input);
				capturedInit = init;
				return new Response(JSON.stringify(completedImageResponse()), {
					status: 200,
					headers: { "content-type": "application/json" },
				});
			},
		});

		expect(result.ok).toBe(true);
		expect(calls).toBe(1);
		expect(capturedUrl).toBe("https://gateway.example/v1/images/generations");
		expect(capturedInit?.method).toBe("POST");
		const requestBody = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
		expect(requestBody).toEqual({
			model: DEFAULT_IMAGE_GENERATION_MODEL,
			prompt: "draw a cat",
			n: 1,
			size: "auto",
			output_format: "png",
			response_format: "b64_json",
		});
		expect(requestBody).not.toHaveProperty("tools");
		expect(requestBody).not.toHaveProperty("tool_choice");
		expect(requestBody).not.toHaveProperty("input");
	});

	test.each(["generate", "edit"] as const)("uses the Responses image tool for %s", async (action) => {
		const reference = { path: "ref.png", mimeType: "image/png" as const, bytes: validPng() };
		const base64 = reference.bytes.toString("base64");
		const payloads: unknown[] = [];
		const request = { ...body({ quality: "high", size: "1536x1024" }), action, references: action === "edit" ? [reference] : [] };
		const connector = runtime({ requestModel: "wire-model" });
		const result = await requestGeneratedImage({
			api: "responses",
			runtime: connector,
			body: request,
			fetchFn: async (url, init) => {
				expect(url).toBe(connector.responsesUrl);
				expect(init?.method).toBe("POST");
				payloads.push(JSON.parse(String(init?.body)));
				return Response.json({ id: "resp_1", output: [
					{ type: "message" },
					{ type: "image_generation_call", id: "ig_1", status: "completed", result: base64 },
				] });
			},
		});
		expect(result).toMatchObject({ ok: true, image: { responseId: "resp_1", imageCallId: "ig_1", mimeType: "image/png" } });
		expect(payloads).toEqual([{
			model: "wire-model",
			input: action === "generate" ? "draw a cat" : [{ role: "user", content: [
				{ type: "input_text", text: "draw a cat" },
				{ type: "input_image", detail: "auto", image_url: "data:image/png;base64," + base64 },
			] }],
			tools: [{ type: "image_generation", model: request.model, action, size: request.size, quality: "high" }],
			tool_choice: { type: "image_generation" },
		}]);
	});

	test("does not retry or switch API when Responses returns only a message", async () => {
		let calls = 0;
		const result = await requestGeneratedImage({
			api: "responses", runtime: runtime(), body: body(),
			fetchFn: async () => { calls++; return Response.json({ output: [{ type: "message" }] }); },
		});
		expect(result).toMatchObject({ ok: false, reason: "no-image" });
		expect(calls).toBe(1);
	});

	test("uses multipart for a standard-provider edit request", async () => {
		const reference = { path: "ref.png", mimeType: "image/png" as const, bytes: validPng() };
		const editBody = buildImageGenerationRequest({
			imageModel: "grok-imagine-image-2.0",
			params: normalizeGenerateImageParams({ prompt: "edit", referenceImagePaths: ["ref.png"] }),
			references: [reference],
		});
		let capturedInit: RequestInit | undefined;
		const result = await requestGeneratedImage({
			runtime: runtime(),
			body: editBody,
			fetchFn: async (_input, init) => {
				capturedInit = init;
				return new Response(JSON.stringify(completedImageResponse()), { status: 200 });
			},
		});
		expect(result.ok).toBe(true);
		expect(capturedInit?.body).toBeInstanceOf(FormData);
		expect((capturedInit?.body as FormData).get("model")).toBe("grok-imagine-image-2.0");
		expect((capturedInit?.body as FormData).get("prompt")).toBe("edit");
		expect((capturedInit?.body as FormData).get("quality")).toBeNull();
		expect((capturedInit?.body as FormData).getAll("image")).toHaveLength(1);
		expect((capturedInit?.headers as Headers).has("content-type")).toBe(false);
	});

	test("uses the Codex Images JSON edit shape", async () => {
		const reference = { path: "ref.png", mimeType: "image/png" as const, bytes: validPng() };
		const editBody = buildImageGenerationRequest({
			imageModel: "test-image-model",
			params: normalizeGenerateImageParams({ prompt: "edit", referenceImagePaths: ["ref.png"] }),
			references: [reference],
		});
		let capturedUrl = "";
		let capturedInit: RequestInit | undefined;
		const result = await requestGeneratedImage({
			runtime: runtime({ api: "openai-codex-responses", baseUrl: "https://chatgpt.com/backend-api" }),
			body: editBody,
			fetchFn: async (input, init) => {
				capturedUrl = String(input);
				capturedInit = init;
				return new Response(JSON.stringify(completedImageResponse()), { status: 200 });
			},
		});
		expect(result.ok).toBe(true);
		expect(capturedUrl).toBe("https://chatgpt.com/backend-api/codex/images/edits");
		const requestBody = JSON.parse(String(capturedInit?.body)) as Record<string, unknown>;
		expect(requestBody).toMatchObject({ model: "test-image-model", prompt: "edit", n: 1 });
		expect(requestBody.images).toEqual([{ image_url: `data:image/png;base64,${validPng().toString("base64")}` }]);
	});

	test("maps rate limits without exposing raw bodies and never retries", async () => {
		let calls = 0;
		const result = await requestGeneratedImage({
			runtime: runtime(),
			body: body(),
			fetchFn: async () => {
				calls += 1;
				return new Response(
					JSON.stringify({ error: { message: "quota exhausted\nAuthorization: secret" } }),
					{ status: 429, headers: { "content-type": "application/json" } },
				);
			},
		});
		expect(result).toEqual({
			ok: false,
			reason: "rate-limit",
			status: 429,
			errorMessage: "quota exhausted Authorization: [REDACTED]",
		});
		expect(calls).toBe(1);
	});

	test("fails closed on oversized responses and preserves cancellation", async () => {
		const oversized = await requestGeneratedImage({
			runtime: runtime(),
			body: body(),
			fetchFn: async () => new Response("{}", { status: 200, headers: { "content-length": String(49 * 1024 * 1024) } }),
		});
		expect(oversized).toEqual(expect.objectContaining({ ok: false, reason: "oversized-response", status: 200 }));

		const controller = new AbortController();
		controller.abort();
		const cancelled = await requestGeneratedImage({
			runtime: runtime(),
			body: body(),
			signal: controller.signal,
			fetchFn: async () => { throw new DOMException("aborted", "AbortError"); },
		});
		expect(cancelled).toEqual({ ok: false, reason: "aborted", errorMessage: "Image generation was cancelled." });
	});
});
