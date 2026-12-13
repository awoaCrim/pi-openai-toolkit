import {
	DEFAULT_COMPACTION_CONFIG,
	DEFAULT_IMAGE_GENERATION_MODEL,
	type NativeFallbackConfig,
	type RemoteV2ContextSource,
} from "../types";

export type ConfigFeature = "context" | "webSearch" | "imageGeneration" | "compatibility" | "responsesWebSocket" | "codexFast" | "diagnostics";
export const IMAGE_GENERATION_APIS = ["images", "responses"] as const;
export type ImageGenerationApi = (typeof IMAGE_GENERATION_APIS)[number];
export type SearchRoute = "unmanaged" | "local" | "hosted" | "standalone-alpha";
export type DiagnosticsConfig = {
	level: "error" | "warn" | "info" | "debug";
	notifyOnLoad: boolean;
	captureRequests: boolean;
	/** Captures compact responses, not ordinary conversation responses. */
	captureResponses: boolean;
	redactSensitiveData: boolean;
	artifactRoot: string;
};
export type ContextPolicy = {
	mode: "pi" | "remote-compaction";
	remoteCompaction: {
		model: string | null;
		inputSource: RemoteV2ContextSource;
		allowContinuityBreak: boolean;
		apis: string[];
	};
	nativeFallback: Omit<NativeFallbackConfig, "model"> & { model: string | null };
};
export type EffectiveToolkitPolicy = {
	context: ContextPolicy;
	webSearch: { route: SearchRoute };
	imageGeneration: { api: ImageGenerationApi; enabled: boolean; defaultModel: string; allowedModels: string[] };
	responsesWebSocket: { enabled: boolean };
	codexFast: { defaultEnabled: boolean };
	compatibility: { transport: "standard" | "codex-gateway" };
	diagnostics: DiagnosticsConfig;
};
export type ConfigOrigin = {
	kind: "builtin" | "defaults" | "model" | "legacy";
	path?: string;
	source?: string;
};
export type ConfigIssue = {
	severity: "error" | "warning";
	/** Controlled code; do not include raw input values in messages. */
	code: string;
	path: string;
	feature: ConfigFeature | "document";
	/** Issues for a different model do not invalidate the selected model. */
	modelKey?: string;
};
/**
 * Stable code for a configuration section that was removed from the Toolkit. A retired section is
 * ignored in any shape and must never invalidate another feature, so it is reported as a warning.
 */
export const RETIRED_AUTO_MODE_ISSUE = "retired.autoMode" as const;
/** Controlled explanation of the retirement; never contains user-supplied values. */
export const RETIRED_AUTO_MODE_MESSAGE =
	"Auto Mode has been removed; these settings are ignored and tool calls are no longer reviewed by it.";
/** Opaque ancillary settings are warning-only; explicitly selected retired modes block context. */
export const RETIRED_REMOTE_WINDOWS_ISSUE = "retired.remoteWindows" as const;
export const RETIRED_REMOTE_WINDOWS_MODE_ISSUE = "retired.remoteWindows.mode" as const;
export const RETIRED_REMOTE_WINDOWS_CONFIG_MESSAGE =
	"Remote Windows has been removed; these settings are ignored. No window behavior or automatic migration is available.";
export const RETIRED_REMOTE_WINDOWS_MODE_MESSAGE =
	"Remote Windows has been removed. Context operations are blocked until you explicitly select pi or remote-compaction. No replacement mode was activated.";

export type ResolvedToolkitPolicy = {
	policy: EffectiveToolkitPolicy;
	origins: Record<string, ConfigOrigin>;
	issues: ConfigIssue[];
	invalidFeatures: ConfigFeature[];
};
export type ConfigDocumentSnapshot = {
	format: "legacy" | "v2" | "missing" | "invalid";
	configPath: string;
	/** In-memory only; never render arbitrary raw configuration values. */
	raw?: unknown;
	issues: ConfigIssue[];
};
export const CONFIG_FEATURES: readonly ConfigFeature[] = [
	"context", "webSearch", "imageGeneration", "compatibility", "responsesWebSocket", "codexFast", "diagnostics",
];

/** Independent per-operation defaults, preserving the existing shipped policy. */
export function createPolicyDefaults(): EffectiveToolkitPolicy {
	const context = DEFAULT_COMPACTION_CONFIG;
	return {
		context: {
			mode: "remote-compaction",
			remoteCompaction: {
				model: null,
				inputSource: context.remoteV2ContextSource,
				allowContinuityBreak: context.allowCompactionContinuityBreak,
				apis: [...context.responsesApis],
			},
			nativeFallback: { ...context.nativeFallback, model: null },
		},
		webSearch: { route: "unmanaged" },
		imageGeneration: {
			api: "images",
			enabled: false,
			defaultModel: DEFAULT_IMAGE_GENERATION_MODEL,
			allowedModels: [DEFAULT_IMAGE_GENERATION_MODEL],
		},
		responsesWebSocket: { enabled: false },
		codexFast: { defaultEnabled: false },
		compatibility: { transport: "standard" },
		diagnostics: {
			level: "info",
			notifyOnLoad: context.notifyOnLoad,
			captureRequests: context.logProviderPayloads,
			captureResponses: context.logCompactResponses,
			redactSensitiveData: context.redactSensitiveData,
			artifactRoot: context.artifactRoot,
		},
	};
}
