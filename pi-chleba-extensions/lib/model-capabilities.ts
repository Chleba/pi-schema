/**
 * Shared dynamic `/v1/models` capability parser for pi-chleba provider extensions.
 *
 * Reads canonical `capabilities` metadata emitted by `chd-gateway` and
 * `glm53f-sm80` (with dialect normalization for raw OpenAI / vLLM / Basalt /
 * llama.cpp servers when connected directly), turning live wire metadata into
 * pi `ProviderModelConfig` fields without hardcoded model-name tables.
 */
import type { SamplingParams, ThinkingLevelMap } from "@earendil-works/pi-ai";
import type { ProviderModelConfig } from "@earendil-works/pi-coding-agent";

export interface ParsedModelCapabilities {
	id: string;
	contextWindow?: number;
	maxOutputTokens?: number;
	reasoning?: boolean;
	reasoningEfforts?: string[];
	thinkingFormat?: string;
	vision?: boolean;
	tools?: boolean;
	recommendedSampling?: SamplingParams;
}

export interface CapabilityEnvOverrides {
	nonReasoningModels?: string;
	reasoningModels?: string;
	effortModels?: string;
	nonVisionModels?: string;
	visionModels?: string;
	contextOverrides?: Map<string, number>;
	maxTokensOverrides?: Map<string, number>;
}

export interface BuildChatModelOptions {
	baseUrl?: string;
	defaultContextWindow: number;
	defaultMaxTokens: number;
	overrides?: CapabilityEnvOverrides;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function positiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

function parseStringArray(value: unknown): string[] | undefined {
	if (!Array.isArray(value)) return undefined;
	const items = value
		.filter((entry): entry is string => typeof entry === "string")
		.map((entry) => entry.trim())
		.filter((entry) => entry.length > 0);
	return items.length > 0 ? items : undefined;
}

function parseSampling(raw: unknown): SamplingParams | undefined {
	const rec = asRecord(raw);
	if (!rec) return undefined;
	const out: SamplingParams = {};
	if (typeof rec.temperature === "number" && Number.isFinite(rec.temperature)) out.temperature = rec.temperature;
	if (typeof rec.top_p === "number" && Number.isFinite(rec.top_p)) out.top_p = rec.top_p;
	if (typeof rec.min_p === "number" && Number.isFinite(rec.min_p)) out.min_p = rec.min_p;
	if (typeof rec.top_k === "number" && Number.isFinite(rec.top_k) && rec.top_k > 0) {
		out.top_k = Math.round(rec.top_k);
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

function splitList(value: string | undefined): string[] {
	return (value ?? "")
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry.length > 0);
}

/**
 * Parse one OpenAI `/v1/models` row at the wire trust boundary.
 *
 * Canonical `row.capabilities` (emitted by `chd-gateway` and `glm53f-sm80`)
 * takes precedence over legacy top-level dialect fields (`max_model_len`,
 * `meta.n_ctx`, `vision_enabled`, `architecture.input_modalities`, etc.).
 */
export function parseOpenAiModelCapabilities(row: unknown): ParsedModelCapabilities | undefined {
	const rec = asRecord(row);
	if (!rec) return undefined;
	const id = rec.id;
	if (typeof id !== "string" || id.length === 0) return undefined;

	const meta = asRecord(rec.meta);
	const arch = asRecord(rec.architecture);
	const cap = asRecord(rec.capabilities);

	const contextWindow =
		positiveInt(cap?.context_window) ??
		positiveInt(rec.max_model_len) ??
		positiveInt(rec.context_length) ??
		positiveInt(meta?.n_ctx);

	const maxOutputTokens =
		positiveInt(cap?.max_output_tokens) ??
		positiveInt(rec.max_output_tokens) ??
		positiveInt(rec.max_completion_tokens);

	const reasoningEfforts = parseStringArray(cap?.reasoning_efforts) ?? parseStringArray(rec.reasoning_efforts);

	let reasoning =
		typeof cap?.reasoning === "boolean"
			? cap.reasoning
			: typeof rec.reasoning === "boolean"
				? rec.reasoning
				: undefined;
	if (reasoning === undefined && reasoningEfforts !== undefined && reasoningEfforts.length > 0) {
		reasoning = true;
	}

	let thinkingFormat =
		typeof cap?.thinking_format === "string" && cap.thinking_format.trim().length > 0
			? cap.thinking_format.trim().toLowerCase()
			: typeof rec.thinking_format === "string" && rec.thinking_format.trim().length > 0
				? rec.thinking_format.trim().toLowerCase()
				: undefined;
	if (thinkingFormat === undefined && reasoningEfforts !== undefined && reasoningEfforts.length > 0) {
		thinkingFormat = "openai";
	}

	let vision =
		typeof cap?.vision === "boolean"
			? cap.vision
			: typeof rec.vision_enabled === "boolean"
				? rec.vision_enabled
				: undefined;
	if (vision === undefined && Array.isArray(arch?.input_modalities)) {
		vision = arch.input_modalities.some((m) => typeof m === "string" && m.toLowerCase() === "image");
	}

	const tools =
		typeof cap?.tools === "boolean"
			? cap.tools
			: typeof rec.tool_calling_enabled === "boolean"
				? rec.tool_calling_enabled
				: undefined;

	const recommendedSampling = parseSampling(cap?.recommended_sampling) ?? parseSampling(rec.recommended_sampling);

	return {
		id,
		contextWindow,
		maxOutputTokens,
		reasoning,
		reasoningEfforts,
		thinkingFormat,
		vision,
		tools,
		recommendedSampling,
	};
}

/** Build a pi `ThinkingLevelMap` directly from server-advertised `reasoning_efforts`. */
export function thinkingLevelMapFromEfforts(efforts: readonly string[]): ThinkingLevelMap {
	const byLower = new Map<string, string>();
	for (const raw of efforts) {
		const trimmed = raw.trim();
		if (trimmed.length > 0) byLower.set(trimmed.toLowerCase(), trimmed);
	}
	return {
		off: byLower.get("none") ?? byLower.get("off") ?? null,
		minimal: byLower.get("minimal") ?? null,
		low: byLower.get("low") ?? null,
		medium: byLower.get("medium") ?? null,
		high: byLower.get("high") ?? null,
		xhigh: byLower.get("xhigh") ?? null,
		max: byLower.get("max") ?? null,
	};
}

/** Convert parsed live capabilities + optional env overrides into a pi chat model config. */
export function buildChatModelFromCapabilities(
	caps: ParsedModelCapabilities,
	options: BuildChatModelOptions,
): ProviderModelConfig {
	const { id } = caps;
	const lower = id.toLowerCase();
	const ov = options.overrides;

	const reasoning = splitList(ov?.nonReasoningModels).some((e) => lower.includes(e))
		? false
		: splitList(ov?.reasoningModels).some((e) => lower.includes(e))
			? true
			: (caps.reasoning ?? false);

	const vision = splitList(ov?.nonVisionModels).some((e) => lower.includes(e))
		? false
		: splitList(ov?.visionModels).some((e) => lower.includes(e))
			? true
			: (caps.vision ?? false);

	const contextWindow = ov?.contextOverrides?.get(lower) ?? caps.contextWindow ?? options.defaultContextWindow;
	const maxTokens = ov?.maxTokensOverrides?.get(lower) ?? caps.maxOutputTokens ?? options.defaultMaxTokens;

	const model: ProviderModelConfig = {
		type: "chat",
		id,
		name: id,
		...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
		reasoning,
		input: vision ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow,
		maxTokens,
		...(caps.recommendedSampling ? { samplingParams: caps.recommendedSampling } : {}),
	};

	if (!reasoning) return model;

	const forcedEffort = splitList(ov?.effortModels).some((e) => lower.includes(e));
	if (caps.reasoningEfforts !== undefined && caps.reasoningEfforts.length > 0) {
		return {
			...model,
			thinkingLevelMap: thinkingLevelMapFromEfforts(caps.reasoningEfforts),
			compat: {
				supportsDeveloperRole: false,
				supportsReasoningEffort: true,
			},
		};
	}

	if (forcedEffort || caps.thinkingFormat === "openai") {
		return {
			...model,
			thinkingLevelMap: {
				off: "none",
				minimal: null,
				low: "low",
				medium: "medium",
				high: "high",
				xhigh: null,
				max: "max",
			},
			compat: {
				supportsDeveloperRole: false,
				supportsReasoningEffort: true,
			},
		};
	}

	// Reasoning-capable backend without graded `reasoning_efforts` (e.g. Ollama
	// `thinking` capability or Qwen chat-template toggle): expose standard on/off
	// thinking levels and hide unadvertised graded tiers.
	return {
		...model,
		thinkingLevelMap: { minimal: null, xhigh: null, max: null },
		compat: {
			thinkingFormat: "qwen-chat-template",
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
		},
	};
}
