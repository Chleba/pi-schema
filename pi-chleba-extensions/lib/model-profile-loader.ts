/**
 * Shared model profile loader for pi-chleba.
 *
 * Reads and merges `~/.pi/agent/model-profiles.json` and `<cwd>/.pi/model-profiles.json`
 * (re-checked via mtime so edits apply live). Provides:
 * - per-model sampling parameters (including `min_p`, `temperature`, `top_p`, `top_k`, penalties)
 * - per-role / per-complexity reasoning effort policies
 * - model-to-prompt-set resolution (`nemochonk-nano`, `qwen4-35b`, `glm-5.3-flash`, `_base`)
 * - prompt-rewriter configuration (`mode: "off" | "manual" | "complex" | "always"`)
 *
 * Imported by both `pi-chleba-extensions/model-profiles.ts` (main session) and
 * `pi-orch-extension/` (sub-agents) so main and worker sessions always stay aligned.
 */
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { CONFIG_DIR_NAME, getAgentDir } from "@earendil-works/pi-coding-agent";

export const MODEL_PROFILES_FILE_NAME = "model-profiles.json";

export type EffortLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

export type PromptRewriterMode = "off" | "manual" | "complex" | "always";

export type SamplingParamsMap = Record<string, number>;

export interface EffortPolicy {
	quick: EffortLevel;
	standard: EffortLevel;
	complex: EffortLevel;
	byRole: Record<string, EffortLevel>;
}

export interface PromptRewriterPolicy {
	mode: PromptRewriterMode;
	/** `"inherit"` uses the active model; otherwise `"provider/model"`. */
	rewriterModel: string;
	rewriterEffort: EffortLevel;
	includeFewShot: boolean;
	decomposeSteps: boolean;
	/** Minimum character count before `"complex"` mode considers auto-revamping a user prompt. */
	minPromptCharsForAuto: number;
	/** Automatically prepare detailed model-tailored briefs when spawning dynamic short-task agents. */
	selfPrepareAgentTasks: boolean;
}

export interface ModelProfileEntry {
	match: string[];
	promptSet?: string;
	samplingParams?: Record<string, unknown>;
	samplingParamsByThinkingLevel?: Partial<Record<EffortLevel, Record<string, unknown>>>;
	effortPolicy?: Partial<EffortPolicy>;
	promptRewriter?: Partial<PromptRewriterPolicy>;
	notes?: string;
}

export interface ModelProfilesConfigFile {
	defaultPromptSet?: string;
	defaultSamplingParams?: Record<string, unknown>;
	defaultEffortPolicy?: Partial<EffortPolicy>;
	defaultPromptRewriter?: Partial<PromptRewriterPolicy>;
	profiles?: Record<string, ModelProfileEntry>;
}

export interface ResolvedModelProfile {
	profileName: string;
	promptSet: string;
	samplingParams: SamplingParamsMap;
	samplingParamsByThinkingLevel: Partial<Record<EffortLevel, SamplingParamsMap>>;
	effortPolicy: EffortPolicy;
	promptRewriter: PromptRewriterPolicy;
	notes?: string;
}

const DEFAULT_EFFORT_POLICY: EffortPolicy = {
	quick: "low",
	standard: "high",
	complex: "max",
	byRole: {
		explorer: "low",
		plan_codebase: "low",
		research: "low",
		prompt_rewriter: "low",
		orchestrator: "high",
		worker: "high",
		validator: "max",
		advisor: "max",
		smart_friend: "max",
	},
};

const DEFAULT_PROMPT_REWRITER: PromptRewriterPolicy = {
	mode: "off",
	rewriterModel: "inherit",
	rewriterEffort: "low",
	includeFewShot: true,
	decomposeSteps: true,
	minPromptCharsForAuto: 48,
	selfPrepareAgentTasks: true,
};

const SUPPORTED_SAMPLING_KEYS = [
	"temperature",
	"top_p",
	"min_p",
	"top_k",
	"presence_penalty",
	"frequency_penalty",
	"repetition_penalty",
] as const;

interface CachedConfigEntry {
	mtimeMs: number;
	config: ModelProfilesConfigFile;
}

const fileCache = new Map<string, CachedConfigEntry>();

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function pickNumericSamplingParams(raw: unknown): SamplingParamsMap {
	const result: SamplingParamsMap = {};
	if (!isRecord(raw)) return result;
	for (const key of SUPPORTED_SAMPLING_KEYS) {
		const value = raw[key];
		if (typeof value === "number" && Number.isFinite(value)) {
			result[key] = value;
		}
	}
	return result;
}

function compileGlob(pattern: string): RegExp {
	const escaped = pattern
		.trim()
		.replace(/[.+?^${}()|[\]\\]/g, "\\$&")
		.replace(/\*/g, ".*");
	return new RegExp(`^${escaped}$`, "i");
}

function matchSpecificity(pattern: string, model: { provider: string; id: string }): number {
	const trimmed = pattern.trim();
	if (trimmed === "") return -1;
	const fullRef = `${model.provider}/${model.id}`;
	if (trimmed.toLowerCase() === model.id.toLowerCase() || trimmed.toLowerCase() === fullRef.toLowerCase()) {
		return Number.POSITIVE_INFINITY;
	}
	const regex = compileGlob(trimmed);
	if (regex.test(model.id) || regex.test(fullRef)) {
		return trimmed.replace(/\*/g, "").length;
	}
	return -1;
}

function readConfigCached(filePath: string): ModelProfilesConfigFile | undefined {
	if (!existsSync(filePath)) {
		fileCache.delete(filePath);
		return undefined;
	}
	try {
		const stat = statSync(filePath);
		const cached = fileCache.get(filePath);
		if (cached && cached.mtimeMs === stat.mtimeMs) {
			return cached.config;
		}
		const parsed: unknown = JSON.parse(readFileSync(filePath, "utf-8"));
		if (!isRecord(parsed)) return undefined;
		const config = parsed as ModelProfilesConfigFile;
		fileCache.set(filePath, { mtimeMs: stat.mtimeMs, config });
		return config;
	} catch {
		return undefined;
	}
}

export function getUserModelProfilesPath(): string {
	return join(getAgentDir(), MODEL_PROFILES_FILE_NAME);
}

export function getProjectModelProfilesPath(cwd: string): string {
	return join(cwd, CONFIG_DIR_NAME, MODEL_PROFILES_FILE_NAME);
}

/** Load and merge user + optional project model-profiles.json. */
export function loadModelProfilesConfig(cwd?: string): ModelProfilesConfigFile {
	const user = readConfigCached(getUserModelProfilesPath());
	const project = cwd ? readConfigCached(getProjectModelProfilesPath(cwd)) : undefined;
	if (!user && !project) return {};
	if (!project) return user!;
	if (!user) return project;
	return {
		defaultPromptSet: project.defaultPromptSet ?? user.defaultPromptSet,
		defaultSamplingParams: {
			...user.defaultSamplingParams,
			...project.defaultSamplingParams,
		},
		defaultEffortPolicy: {
			...user.defaultEffortPolicy,
			...project.defaultEffortPolicy,
			byRole: {
				...user.defaultEffortPolicy?.byRole,
				...project.defaultEffortPolicy?.byRole,
			},
		},
		defaultPromptRewriter: {
			...user.defaultPromptRewriter,
			...project.defaultPromptRewriter,
		},
		profiles: {
			...user.profiles,
			...project.profiles,
		},
	};
}

/** Save user-level model-profiles.json (creates parent dirs if absent). */
export function saveUserModelProfilesConfig(config: ModelProfilesConfigFile): string {
	const filePath = getUserModelProfilesPath();
	mkdirSync(dirname(filePath), { recursive: true });
	writeFileSync(filePath, `${JSON.stringify(config, null, 2)}\n`, "utf-8");
	fileCache.delete(filePath);
	return filePath;
}

/** Resolve the full model profile (prompt set, sampling, effort policy, rewriter) for a model. */
export function resolveModelProfile(
	model: { provider: string; id: string } | undefined,
	cwd?: string,
): ResolvedModelProfile {
	const config = loadModelProfilesConfig(cwd);
	const baseSampling = pickNumericSamplingParams(config.defaultSamplingParams);
	const baseEffort: EffortPolicy = {
		quick: config.defaultEffortPolicy?.quick ?? DEFAULT_EFFORT_POLICY.quick,
		standard: config.defaultEffortPolicy?.standard ?? DEFAULT_EFFORT_POLICY.standard,
		complex: config.defaultEffortPolicy?.complex ?? DEFAULT_EFFORT_POLICY.complex,
		byRole: {
			...DEFAULT_EFFORT_POLICY.byRole,
			...config.defaultEffortPolicy?.byRole,
		},
	};
	const baseRewriter: PromptRewriterPolicy = {
		...DEFAULT_PROMPT_REWRITER,
		...config.defaultPromptRewriter,
	};
	const fallbackPromptSet = config.defaultPromptSet?.trim() || "_base";

	if (!model || !config.profiles) {
		return {
			profileName: "default",
			promptSet: fallbackPromptSet,
			samplingParams: baseSampling,
			samplingParamsByThinkingLevel: {},
			effortPolicy: baseEffort,
			promptRewriter: baseRewriter,
		};
	}

	let bestName: string | undefined;
	let bestEntry: ModelProfileEntry | undefined;
	let bestScore = -1;

	for (const [name, entry] of Object.entries(config.profiles)) {
		if (!entry || !Array.isArray(entry.match)) continue;
		for (const pattern of entry.match) {
			if (typeof pattern !== "string") continue;
			const score = matchSpecificity(pattern, model);
			if (score > bestScore) {
				bestScore = score;
				bestName = name;
				bestEntry = entry;
			}
		}
	}

	if (!bestEntry || !bestName) {
		return {
			profileName: "default",
			promptSet: fallbackPromptSet,
			samplingParams: baseSampling,
			samplingParamsByThinkingLevel: {},
			effortPolicy: baseEffort,
			promptRewriter: baseRewriter,
		};
	}

	const byLevel: Partial<Record<EffortLevel, SamplingParamsMap>> = {};
	if (isRecord(bestEntry.samplingParamsByThinkingLevel)) {
		for (const [level, raw] of Object.entries(bestEntry.samplingParamsByThinkingLevel)) {
			const picked = pickNumericSamplingParams(raw);
			if (Object.keys(picked).length > 0) {
				byLevel[level as EffortLevel] = picked;
			}
		}
	}

	return {
		profileName: bestName,
		promptSet: bestEntry.promptSet?.trim() || fallbackPromptSet,
		samplingParams: {
			...baseSampling,
			...pickNumericSamplingParams(bestEntry.samplingParams),
		},
		samplingParamsByThinkingLevel: byLevel,
		effortPolicy: {
			quick: bestEntry.effortPolicy?.quick ?? baseEffort.quick,
			standard: bestEntry.effortPolicy?.standard ?? baseEffort.standard,
			complex: bestEntry.effortPolicy?.complex ?? baseEffort.complex,
			byRole: {
				...baseEffort.byRole,
				...bestEntry.effortPolicy?.byRole,
			},
		},
		promptRewriter: {
			...baseRewriter,
			...bestEntry.promptRewriter,
		},
		notes: bestEntry.notes,
	};
}

/** Merge base profile sampling params with any per-thinking-level overrides. */
export function resolveEffectiveSamplingParams(
	profile: ResolvedModelProfile,
	thinkingLevel?: EffortLevel,
): SamplingParamsMap {
	const levelOverrides = thinkingLevel ? profile.samplingParamsByThinkingLevel[thinkingLevel] : undefined;
	return {
		...profile.samplingParams,
		...levelOverrides,
	};
}

/** Resolve recommended reasoning effort for a role or complexity tier. */
export function resolveRoleEffort(
	profile: ResolvedModelProfile,
	role: string,
	complexity?: "quick" | "standard" | "complex",
): EffortLevel {
	if (complexity) return profile.effortPolicy[complexity];
	return profile.effortPolicy.byRole[role] ?? profile.effortPolicy.standard;
}

/**
 * Clamp a requested effort level to what the model's thinkingLevelMap supports.
 * Returns undefined for non-reasoning models.
 */
export function clampEffortForModel(
	model: Pick<Model<Api>, "reasoning" | "thinkingLevelMap">,
	requested: EffortLevel,
): EffortLevel | undefined {
	if (!model.reasoning) return undefined;
	const map = model.thinkingLevelMap as Partial<Record<EffortLevel, string | null>> | undefined;
	if (!map) return requested;
	if (map[requested] !== null) return requested;

	const fallbackOrder: Record<EffortLevel, EffortLevel[]> = {
		off: ["off"],
		minimal: ["low", "off"],
		low: ["low", "minimal", "medium", "high", "off"],
		medium: ["high", "low", "xhigh", "max", "off"],
		high: ["high", "xhigh", "max", "medium", "low", "off"],
		xhigh: ["max", "high", "medium", "low", "off"],
		max: ["xhigh", "high", "medium", "low", "off"],
	};
	for (const candidate of fallbackOrder[requested]) {
		if (map[candidate] !== null) return candidate;
	}
	return "off";
}

/**
 * Project profile sampling parameters directly onto a Model object so sub-agents
 * (which run with `noExtensions: true`) still receive `temperature`, `top_p`, `min_p`, etc.
 * via pi-ai's native `Model.samplingParams`.
 */
export function projectProfileSamplingOntoModel(
	model: Model<Api>,
	profile: ResolvedModelProfile,
	thinkingLevel?: EffortLevel,
): Model<Api> {
	const effective = resolveEffectiveSamplingParams(profile, thinkingLevel);
	if (Object.keys(effective).length === 0) return model;
	return {
		...model,
		samplingParams: {
			...(model.samplingParams ?? {}),
			...effective,
		},
	};
}

/**
 * Apply resolved sampling parameters to an outgoing provider payload inside `before_provider_request`.
 * Mutates `payload` in place. Supports `min_p`, `temperature`, `top_p`, `top_k`, and penalties
 * on OpenAI-compatible backends (llama.cpp, vLLM, SGLang, chd-gateway, ollamaMQ).
 */
export function applyProfileSamplingToPayload(payload: unknown, api: string, params: SamplingParamsMap): void {
	if (!isRecord(payload)) return;
	if (Object.keys(params).length === 0) return;

	const setNum = (target: Record<string, unknown>, key: string, value: number | undefined): void => {
		if (value !== undefined) target[key] = value;
	};

	switch (api) {
		case "openai-completions": {
			setNum(payload, "temperature", params.temperature);
			setNum(payload, "top_p", params.top_p);
			setNum(payload, "min_p", params.min_p);
			setNum(payload, "top_k", params.top_k);
			setNum(payload, "presence_penalty", params.presence_penalty);
			setNum(payload, "frequency_penalty", params.frequency_penalty);
			setNum(payload, "repetition_penalty", params.repetition_penalty);
			return;
		}
		case "openai-responses":
		case "azure-openai-responses":
		case "openai-codex-responses": {
			setNum(payload, "temperature", params.temperature);
			setNum(payload, "top_p", params.top_p);
			return;
		}
		case "google-generative-ai":
		case "google-vertex": {
			if (!isRecord(payload.config)) payload.config = {};
			const cfg = payload.config as Record<string, unknown>;
			setNum(cfg, "temperature", params.temperature);
			setNum(cfg, "topP", params.top_p);
			setNum(cfg, "topK", params.top_k);
			setNum(cfg, "presencePenalty", params.presence_penalty);
			setNum(cfg, "frequencyPenalty", params.frequency_penalty);
			return;
		}
		case "mistral-conversations": {
			setNum(payload, "temperature", params.temperature);
			setNum(payload, "topP", params.top_p);
			setNum(payload, "presencePenalty", params.presence_penalty);
			setNum(payload, "frequencyPenalty", params.frequency_penalty);
			return;
		}
		case "bedrock-converse-stream": {
			if (!isRecord(payload.inferenceConfig)) payload.inferenceConfig = {};
			const cfg = payload.inferenceConfig as Record<string, unknown>;
			setNum(cfg, "temperature", params.temperature);
			setNum(cfg, "topP", params.top_p);
			return;
		}
		default:
	}
}
