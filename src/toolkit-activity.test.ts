import { describe, expect, test } from "bun:test";
import { isToolkitActiveForModel } from "./toolkit-activity";

describe("Toolkit activity scope", () => {
	test("is active only for Responses API and virtual models", () => {
		for (const api of ["openai-responses", "openai-codex-responses", "azure-openai-responses", "pi-virtual"]) {
			expect(isToolkitActiveForModel({ api })).toBe(true);
		}
		for (const api of ["openai-completions", "anthropic-messages", "google-generative-ai", ""]) {
			expect(isToolkitActiveForModel({ api })).toBe(false);
		}
		expect(isToolkitActiveForModel(undefined)).toBe(false);
		expect(isToolkitActiveForModel({})).toBe(false);
	});
});
