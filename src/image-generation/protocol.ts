import { DEFAULT_IMAGE_GENERATION_MODELS } from "../types";
import {
	IMAGE_GENERATION_MIME_TYPES,
	IMAGE_GENERATION_QUALITIES,
	IMAGE_GENERATION_SIZES,
	MAX_GENERATED_IMAGE_BYTES,
	MAX_IMAGE_BATCH_SIZE,
	MAX_IMAGE_DIAGNOSTIC_CHARS,
	MAX_IMAGE_DIMENSION,
	MAX_IMAGE_IDENTIFIER_CHARS,
	MAX_IMAGE_MODEL_ID_CHARS,
	MAX_IMAGE_PATH_CHARS,
	MAX_IMAGE_PROMPT_CHARS,
	MAX_REFERENCE_IMAGE_COUNT,
	ImageGenerationError,
	sanitizeImageDiagnostic,
	type GenerateImageParams,
	type ImageGenerationMimeType,
	type NormalizedGenerateImageParams,
	type ParsedGeneratedImage,
	type PreparedReferenceImage,
	type ReferenceImageMimeType,
} from "./types";

const MAX_DISPLAYED_IMAGE_MODELS_IN_ERROR = 5;
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const DATA_URL_PATTERN = /^data:image\/[a-z0-9.+-]+;base64,(.*)$/is;

export type ImageGenerationRequestBody = {
	action: NormalizedGenerateImageParams["action"];
	model: string;
	prompt: string;
	n: 1;
	size: NormalizedGenerateImageParams["size"];
	quality: NormalizedGenerateImageParams["quality"];
	references: readonly PreparedReferenceImage[];
};

export type ParsedImageResponseResult =
	| { ok: true; image: ParsedGeneratedImage }
	| {
			ok: false;
			reason: "malformed-response" | "no-image" | "request-rejected" | "oversized-response";
			errorMessage: string;
	  };

function isRecord(value: unknown): value is Record<string, unknown> {
	return !!value && typeof value === "object" && !Array.isArray(value);
}

function normalizedOptionalString(value: unknown, maxChars: number): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed ? trimmed.slice(0, maxChars) : undefined;
}

function normalizePathList(value: unknown): string[] {
	if (value === null || value === undefined) return [];
	if (!Array.isArray(value)) {
		throw new ImageGenerationError(
			"invalid-parameters",
			"referenceImagePaths must be an array of path strings or null.",
		);
	}

	const normalized: string[] = [];
	for (const rawPath of value) {
		if (typeof rawPath !== "string") {
			throw new ImageGenerationError(
				"invalid-parameters",
				"referenceImagePaths must contain only path strings.",
			);
		}
		const trimmed = rawPath.trim();
		if (!trimmed) continue;
		if (trimmed.length > MAX_IMAGE_PATH_CHARS) {
			throw new ImageGenerationError(
				"invalid-parameters",
				`Each reference image path must be at most ${MAX_IMAGE_PATH_CHARS} characters.`,
			);
		}
		normalized.push(trimmed);
		if (normalized.length > MAX_REFERENCE_IMAGE_COUNT) {
			throw new ImageGenerationError(
				"invalid-parameters",
				`referenceImagePaths must contain at most ${MAX_REFERENCE_IMAGE_COUNT} paths.`,
			);
		}
	}
	return normalized;
}

function normalizeOutputPath(value: unknown): string | undefined {
	if (value === null || value === undefined) return undefined;
	if (typeof value !== "string") {
		throw new ImageGenerationError(
			"invalid-parameters",
			"outputPath must be a path string or null.",
		);
	}
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	if (trimmed.length > MAX_IMAGE_PATH_CHARS) {
		throw new ImageGenerationError(
			"invalid-parameters",
			`outputPath must be at most ${MAX_IMAGE_PATH_CHARS} characters when provided.`,
		);
	}
	return trimmed;
}

function normalizeRequestedModel(value: unknown): string | undefined {
	if (value === null || value === undefined) return undefined;
	if (typeof value !== "string") {
		throw new ImageGenerationError("invalid-parameters", "model must be a model id string or null.");
	}
	const trimmed = value.trim();
	if (!trimmed) return undefined;
	if (trimmed.length > MAX_IMAGE_MODEL_ID_CHARS) {
		throw new ImageGenerationError(
			"invalid-parameters",
			`model must be at most ${MAX_IMAGE_MODEL_ID_CHARS} characters when provided.`,
		);
	}
	return trimmed;
}

function normalizeBatchSize(value: unknown): number {
	if (value === null || value === undefined) return 1;
	if (
		typeof value !== "number" ||
		!Number.isInteger(value) ||
		value < 1 ||
		value > MAX_IMAGE_BATCH_SIZE
	) {
		throw new ImageGenerationError(
			"invalid-parameters",
			`batchSize must be an integer from 1 to ${MAX_IMAGE_BATCH_SIZE}.`,
		);
	}
	return value;
}

/**
 * Configured model ids are only trusted as far as the shared bounds: unusable entries are
 * dropped, and an empty or malformed list falls back to the shipped default model.
 */
function usableImageModels(models: readonly string[] | undefined): string[] {
	const usable: string[] = [];
	for (const rawModel of Array.isArray(models) ? models : []) {
		if (typeof rawModel !== "string") continue;
		const trimmed = rawModel.trim();
		if (!trimmed || trimmed.length > MAX_IMAGE_MODEL_ID_CHARS) continue;
		if (!usable.includes(trimmed)) usable.push(trimmed);
	}
	return usable.length > 0 ? usable : [...DEFAULT_IMAGE_GENERATION_MODELS];
}

/**
 * Resolve the independent Images API model for one call. An omitted request selects the
 * explicit default when supplied (v2), or the first configured model for legacy callers.
 * An explicit request must match a configured id exactly before any paid dispatch.
 */
function formatAvailableImageModels(models: readonly string[]): string {
	const visible = models.slice(0, MAX_DISPLAYED_IMAGE_MODELS_IN_ERROR);
	const remaining = models.length - visible.length;
	return remaining > 0 ? `${visible.join(", ")}, … and ${remaining} more` : visible.join(", ");
}

export function selectImageGenerationModel(args: {
	requestedModel?: string;
	configuredModels?: readonly string[];
	defaultModel?: string;
}): string {
	const models = usableImageModels(args.configuredModels);
	if (args.defaultModel !== undefined && (!args.configuredModels?.length ||
		!args.configuredModels.every((model) => typeof model === "string" && model.trim().length > 0 && model.trim().length <= MAX_IMAGE_MODEL_ID_CHARS) ||
		!models.includes(args.defaultModel))) {
		throw new ImageGenerationError("invalid-parameters", "The configured default image model must be in the nonempty allowedModels list.");
	}
	const requested = typeof args.requestedModel === "string" ? args.requestedModel.trim() : "";
	if (!requested) return args.defaultModel ?? models[0]!;
	if (models.includes(requested)) return requested;
	throw new ImageGenerationError(
		"invalid-parameters",
		`Unknown image generation model "${requested.slice(0, MAX_IMAGE_MODEL_ID_CHARS)}". ` +
			`Configure it in imageGeneration.allowedModels (legacy: imageGeneration.models) first; available models: ${formatAvailableImageModels(models)}.`,
	);
}

export function normalizeGenerateImageParams(
	params: GenerateImageParams,
): NormalizedGenerateImageParams {
	const prompt = typeof params.prompt === "string" ? params.prompt.trim() : "";
	if (!prompt || prompt.length > MAX_IMAGE_PROMPT_CHARS) {
		throw new ImageGenerationError(
			"invalid-parameters",
			`prompt must be 1-${MAX_IMAGE_PROMPT_CHARS} characters.`,
		);
	}

	const size = params.size ?? "auto";
	if (!(IMAGE_GENERATION_SIZES as readonly string[]).includes(size)) {
		throw new ImageGenerationError(
			"invalid-parameters",
			`Unsupported image size: ${String(size)}.`,
		);
	}

	const quality = params.quality ?? "auto";
	if (!(IMAGE_GENERATION_QUALITIES as readonly string[]).includes(quality)) {
		throw new ImageGenerationError(
			"invalid-parameters",
			`Unsupported image quality: ${String(quality)}.`,
		);
	}

	const referenceImagePaths = normalizePathList(params.referenceImagePaths);
	const outputPath = normalizeOutputPath(params.outputPath);
	const batchSize = normalizeBatchSize(params.batchSize);
	if (batchSize > 1 && outputPath !== undefined) {
		throw new ImageGenerationError(
			"invalid-parameters",
			"outputPath cannot be used when batchSize is greater than 1; use the generated artifacts instead.",
		);
	}

	return {
		prompt,
		referenceImagePaths,
		outputPath,
		size,
		quality,
		model: normalizeRequestedModel(params.model),
		batchSize,
		action: referenceImagePaths.length > 0 ? "edit" : "generate",
	};
}

export function buildImageGenerationRequest(args: {
	imageModel: string;
	params: NormalizedGenerateImageParams;
	references: readonly PreparedReferenceImage[];
}): ImageGenerationRequestBody {
	const imageModel = typeof args.imageModel === "string" ? args.imageModel.trim() : "";
	if (!imageModel || imageModel.length > MAX_IMAGE_MODEL_ID_CHARS) {
		throw new ImageGenerationError(
			"invalid-parameters",
			"A configured image generation model is required.",
		);
	}
	return {
		action: args.params.action,
		model: imageModel,
		prompt: args.params.prompt,
		n: 1,
		size: args.params.size,
		quality: args.params.quality,
		references: args.references,
	};
}

function hasPngEndChunk(buffer: Buffer): boolean {
	return (
		buffer.length >= 33 &&
		buffer.readUInt32BE(buffer.length - 12) === 0 &&
		buffer.toString("ascii", buffer.length - 8, buffer.length - 4) === "IEND"
	);
}

export function detectReferenceImageMimeType(bytes: Uint8Array): ReferenceImageMimeType | undefined {
	return readImageMetadata(bytes)?.mimeType;
}

export function isValidPng(bytes: Uint8Array): boolean {
	return bytes.byteLength >= PNG_SIGNATURE.length && Buffer.from(bytes).subarray(0, 8).equals(PNG_SIGNATURE);
}

export function readPngDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (!isValidPng(buffer) || buffer.length < 24) return undefined;
	if (buffer.readUInt32BE(8) !== 13 || buffer.toString("ascii", 12, 16) !== "IHDR") return undefined;
	const width = buffer.readUInt32BE(16);
	const height = buffer.readUInt32BE(20);
	if (
		width <= 0 ||
		height <= 0 ||
		width > MAX_IMAGE_DIMENSION ||
		height > MAX_IMAGE_DIMENSION
	) return undefined;
	return { width, height };
}

function boundedDimensions(width: number, height: number): { width: number; height: number } | undefined {
	if (
		!Number.isInteger(width) ||
		!Number.isInteger(height) ||
		width <= 0 ||
		height <= 0 ||
		width > MAX_IMAGE_DIMENSION ||
		height > MAX_IMAGE_DIMENSION
	) {
		return undefined;
	}
	return { width, height };
}

const JPEG_DIMENSION_MARKERS = new Set([
	0xc0,
	0xc1,
	0xc2,
	0xc3,
	0xc5,
	0xc6,
	0xc7,
	0xc9,
	0xca,
	0xcb,
	0xcd,
	0xce,
	0xcf,
]);

function readJpegDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (buffer.length < 4 || buffer[0] !== 0xff || buffer[1] !== 0xd8) return undefined;
	let offset = 2;
	while (offset < buffer.length) {
		if (buffer[offset] !== 0xff) {
			offset += 1;
			continue;
		}
		while (offset < buffer.length && buffer[offset] === 0xff) offset += 1;
		if (offset >= buffer.length) return undefined;
		const marker = buffer[offset++];
		if (marker === 0xd9 || marker === 0xda) return undefined;
		if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) continue;
		if (offset + 2 > buffer.length) return undefined;
		const segmentLength = buffer.readUInt16BE(offset);
		if (segmentLength < 2 || offset + segmentLength > buffer.length) return undefined;
		if (JPEG_DIMENSION_MARKERS.has(marker) && segmentLength >= 7) {
			const height = buffer.readUInt16BE(offset + 3);
			const width = buffer.readUInt16BE(offset + 5);
			return boundedDimensions(width, height);
		}
		offset += segmentLength;
	}
	return undefined;
}

function hasJpegEndMarker(bytes: Uint8Array): boolean {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	return buffer.length >= 2 && buffer[buffer.length - 2] === 0xff && buffer[buffer.length - 1] === 0xd9;
}

function readWebpDimensions(bytes: Uint8Array): { width: number; height: number } | undefined {
	const buffer = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	if (
		buffer.length < 20 ||
		buffer.toString("ascii", 0, 4) !== "RIFF" ||
		buffer.toString("ascii", 8, 12) !== "WEBP"
	) {
		return undefined;
	}
	const declaredSize = buffer.readUInt32LE(4) + 8;
	if (declaredSize !== buffer.length) return undefined;
	let offset = 12;
	while (offset + 8 <= buffer.length) {
		const chunkType = buffer.toString("ascii", offset, offset + 4);
		const chunkSize = buffer.readUInt32LE(offset + 4);
		const dataStart = offset + 8;
		const dataEnd = dataStart + chunkSize;
		if (dataEnd > buffer.length) return undefined;
		if (chunkType === "VP8X" && chunkSize >= 10) {
			const width = 1 + buffer.readUIntLE(dataStart + 4, 3);
			const height = 1 + buffer.readUIntLE(dataStart + 7, 3);
			return boundedDimensions(width, height);
		}
		if (chunkType === "VP8 " && chunkSize >= 10) {
			if (
				buffer[dataStart + 3] === 0x9d &&
				buffer[dataStart + 4] === 0x01 &&
				buffer[dataStart + 5] === 0x2a
			) {
				const width = buffer.readUInt16LE(dataStart + 6) & 0x3fff;
				const height = buffer.readUInt16LE(dataStart + 8) & 0x3fff;
				return boundedDimensions(width, height);
			}
		}
		if (chunkType === "VP8L" && chunkSize >= 5 && buffer[dataStart] === 0x2f) {
			const width = 1 + ((buffer[dataStart + 1] | (buffer[dataStart + 2] << 8)) & 0x3fff);
			const height = 1 + ((buffer[dataStart + 2] >> 6) | (buffer[dataStart + 3] << 2) | (buffer[dataStart + 4] << 10));
			return boundedDimensions(width, height);
		}
		offset = dataEnd + (chunkSize % 2);
	}
	return undefined;
}

function extractBase64(value: string): string {
	const trimmed = value.trim();
	const dataUrl = DATA_URL_PATTERN.exec(trimmed);
	return (dataUrl?.[1] ?? trimmed).trim();
}

function normalizeImageMimeType(value: unknown): ImageGenerationMimeType | undefined {
	if (typeof value !== "string") return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "image/jpg") return "image/jpeg";
	return (IMAGE_GENERATION_MIME_TYPES as readonly string[]).includes(normalized)
		? normalized as ImageGenerationMimeType
		: undefined;
}

export function readImageMetadata(bytes: Uint8Array):
	| { mimeType: ImageGenerationMimeType; width: number; height: number }
	| undefined {
	if (readPngDimensions(bytes) && hasPngEndChunk(Buffer.from(bytes))) {
		const dimensions = readPngDimensions(bytes)!;
		return { mimeType: "image/png", ...dimensions };
	}
	if (hasJpegEndMarker(bytes)) {
		const dimensions = readJpegDimensions(bytes);
		if (dimensions) return { mimeType: "image/jpeg", ...dimensions };
	}
	const dimensions = readWebpDimensions(bytes);
	if (dimensions) return { mimeType: "image/webp", ...dimensions };
	return undefined;
}

export function decodeGeneratedImage(value: string, hintedMimeType?: unknown):
	| { ok: true; bytes: Buffer; mimeType: ImageGenerationMimeType; width: number; height: number }
	| { ok: false; reason: "malformed-response" | "oversized-response"; errorMessage: string } {
	const base64 = extractBase64(value);
	const maxBase64Chars = Math.ceil(MAX_GENERATED_IMAGE_BYTES / 3) * 4;
	if (base64.length > maxBase64Chars) {
		return {
			ok: false,
			reason: "oversized-response",
			errorMessage: "Image generation returned an image larger than the 32 MiB limit.",
		};
	}
	if (!base64 || base64.length % 4 !== 0 || !BASE64_PATTERN.test(base64)) {
		return {
			ok: false,
			reason: "malformed-response",
			errorMessage: "Image generation returned invalid base64 image data.",
		};
	}

	const bytes = Buffer.from(base64, "base64");
	if (
		bytes.length === 0 ||
		bytes.length > MAX_GENERATED_IMAGE_BYTES ||
		bytes.toString("base64") !== base64
	) {
		bytes.fill(0);
		return {
			ok: false,
			reason: bytes.length > MAX_GENERATED_IMAGE_BYTES ? "oversized-response" : "malformed-response",
			errorMessage: "Image generation returned invalid or oversized image data.",
		};
	}
	const metadata = readImageMetadata(bytes);
	if (!metadata) {
		bytes.fill(0);
		return {
			ok: false,
			reason: "malformed-response",
			errorMessage: "Image generation returned data that is not a supported PNG, JPEG, or WebP image.",
		};
	}
	if (typeof hintedMimeType === "string" && hintedMimeType.trim()) {
		const hinted = normalizeImageMimeType(hintedMimeType);
		if (!hinted || hinted !== metadata.mimeType) {
			bytes.fill(0);
			return {
				ok: false,
				reason: "malformed-response",
				errorMessage: "Image generation returned an image with inconsistent MIME metadata.",
			};
		}
	}
	return { ok: true, bytes, ...metadata };
}

export function decodeGeneratedPng(value: string):
	| { ok: true; bytes: Buffer; width: number; height: number }
	| { ok: false; reason: "malformed-response" | "oversized-response"; errorMessage: string } {
	const decoded = decodeGeneratedImage(value, "image/png");
	if (!decoded.ok) return decoded;
	return {
		ok: true,
		bytes: decoded.bytes,
		width: decoded.width,
		height: decoded.height,
	};
}

export function extractProviderErrorMessage(value: unknown, fallback: string): string {
	if (!isRecord(value)) return fallback;
	const direct = normalizedOptionalString(value.message, MAX_IMAGE_DIAGNOSTIC_CHARS);
	if (direct) return sanitizeImageDiagnostic(direct, fallback);
	if (isRecord(value.error)) {
		const nested = normalizedOptionalString(value.error.message, MAX_IMAGE_DIAGNOSTIC_CHARS);
		if (nested) return sanitizeImageDiagnostic(nested, fallback);
	}
	return fallback;
}

export function parseResponsesImageGenerationResponse(value: unknown): ParsedImageResponseResult {
	if (!isRecord(value)) {
		return { ok: false, reason: "malformed-response", errorMessage: "Responses returned a non-object response." };
	}
	if (value.status === "failed" || value.status === "cancelled" || value.error) {
		return {
			ok: false,
			reason: "request-rejected",
			errorMessage: extractProviderErrorMessage(value, "Responses image generation failed or was cancelled."),
		};
	}
	if (!Array.isArray(value.output)) {
		return { ok: false, reason: "malformed-response", errorMessage: "Responses did not contain an output array." };
	}
	const images = value.output.filter((item): item is Record<string, unknown> =>
		isRecord(item) && item.type === "image_generation_call" && item.status === "completed" &&
		typeof item.result === "string" && !!item.result.trim(),
	);
	// Use the same size limits, MIME detection, and image validation as the standalone API.
	return parseImagesApiResponse({
		id: value.id,
		data: images.map((item) => ({ id: item.id, b64_json: item.result, revised_prompt: item.revised_prompt })),
	});
}

export function parseImagesApiResponse(value: unknown): ParsedImageResponseResult {
	if (!isRecord(value)) {
		return {
			ok: false,
			reason: "malformed-response",
			errorMessage: "Image generation returned a non-object response.",
		};
	}
	if (!Array.isArray(value.data)) {
		return {
			ok: false,
			reason: "malformed-response",
			errorMessage: "Image generation response did not contain a data array.",
		};
	}
	if (value.data.length === 0) {
		return {
			ok: false,
			reason: "no-image",
			errorMessage: "Image generation completed without a usable image result.",
		};
	}
	if (value.data.length !== 1) {
		return {
			ok: false,
			reason: "malformed-response",
			errorMessage: "Image generation returned more than one image for a single request.",
		};
	}

	const item = value.data[0];
	if (!isRecord(item) || typeof item.b64_json !== "string" || !item.b64_json.trim()) {
		return {
			ok: false,
			reason: "no-image",
			errorMessage: "Image generation response did not contain base64 image data.",
		};
	}
	const mimeHint = item.mime_type ?? item.mimeType;
	if (mimeHint !== undefined && typeof mimeHint !== "string") {
		return {
			ok: false,
			reason: "malformed-response",
			errorMessage: "Image generation returned invalid MIME metadata.",
		};
	}
	const decoded = decodeGeneratedImage(item.b64_json, mimeHint);
	if (!decoded.ok) return decoded;

	return {
		ok: true,
		image: {
			bytes: decoded.bytes,
			mimeType: decoded.mimeType,
			imageCallId:
				normalizedOptionalString(item.id, MAX_IMAGE_IDENTIFIER_CHARS) ?? "image_generation_0",
			responseId: normalizedOptionalString(value.id, MAX_IMAGE_IDENTIFIER_CHARS),
			revisedPrompt: normalizedOptionalString(item.revised_prompt, MAX_IMAGE_DIAGNOSTIC_CHARS),
			width: decoded.width,
			height: decoded.height,
		},
	};
}

export const _protocolTest = {
	PNG_SIGNATURE,
	IMAGE_GENERATION_MIME_TYPES,
};
