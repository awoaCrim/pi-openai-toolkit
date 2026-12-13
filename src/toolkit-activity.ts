import { VIRTUAL_MODEL_API } from "./runtime";
import { RESPONSES_COMPACT_CAPABLE_APIS } from "./types";

export type ToolkitScopedModel = { api?: string } | undefined;

/**
 * The Toolkit acts only on Responses API models. For every other provider API, and when no
 * model is selected, it behaves as if it were not installed: no tools, payload changes, prompt
 * sections, configuration aborts or notifications. A virtual model stays active here; each
 * feature resolves its physical model at execution time.
 */
export function isToolkitActiveForModel(model: ToolkitScopedModel): boolean {
	if (typeof model?.api !== "string") return false;
	return model.api === VIRTUAL_MODEL_API
		|| (RESPONSES_COMPACT_CAPABLE_APIS as readonly string[]).includes(model.api);
}
