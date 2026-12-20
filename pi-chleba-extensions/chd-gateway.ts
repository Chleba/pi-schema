/**
 * chd-gateway provider extension for pi.
 *
 * Registers the self-hosted LLM gateway "chd-gateway" (OpenAI-compatible API) as a custom provider.
 *
 * - Chat requests go to POST {baseUrl}/chat/completions, handled by pi's built-in
 *   "openai-completions" implementation. That implementation appends /chat/completions to the
 *   base URL, so baseUrl must include /v1.
 * - The model catalog is discovered live from GET {baseUrl}/models (OpenAI envelope
 *   {"data":[{"id": "..."}]}) and refreshed by pi at startup and on catalog refreshes. No static
 *   model list is registered: the provider starts empty and fills in from the gateway.
 * - When the gateway is unreachable, the refresh throws; pi catches provider refresh errors
 *   individually, reports a warning, and keeps the previously known catalog instead of crashing.
 *
 * /login chd-gateway:
 * - Run `/login chd-gateway` and pick "Sign in with an account" (the plain "API key" option stores
 *   a key without a gateway URL). The flow prompts for the gateway base URL first (press enter to
 *   accept the default, http://127.0.0.1:11435/v1), then for the chd_ API key.
 * - Credentials persist to ~/.pi/agent/auth.json under the "chd-gateway" provider. The key is
 *   stored in `access`; the base URL is stored in an extra `gatewayUrl` field. Extra fields are
 *   allowed by OAuthCredentials' index signature and survive pi's auth.json storage and its
 *   extension OAuth adapter (both pass the credential object through verbatim).
 * - `expires` is Number.MAX_SAFE_INTEGER and `refresh` is "" — the same shape pi's built-in
 *   OpenRouter login uses for non-expiring keys — so pi never attempts a token refresh.
 * - The stored URL and key take effect at request time: pi hands the stored credential to
 *   refreshModels (used for the /models fetch), and oauth.modifyModels projects the stored URL
 *   onto every chat model's baseUrl, which is exactly the URL openai-completions sends requests to.
 *   A /login in a running session is followed by a model-catalog refresh, so the new URL applies
 *   without restarting pi.
 *
 * Environment variables (fallbacks; consulted only when no credential is stored via /login):
 * - CHD_GATEWAY_API_KEY: bearer key sent as "Authorization: Bearer ...". Mint a key in the
 *   gateway's web console.
 * - CHD_GATEWAY_URL: gateway base URL including /v1. Defaults to "http://127.0.0.1:11435/v1"
 *   (the gateway's default listen address 127.0.0.1:11435).
 *
 * Model classification (live /models metadata first, env overrides always win, family fallbacks):
 * - Live /models fields honored per model: `reasoning`, `reasoning_efforts`, `vision_enabled`,
 *   `architecture.input_modalities`, `max_model_len`, `meta.n_ctx`, `recommended_sampling`, `owned_by`.
 * - CHD_GATEWAY_NON_REASONING_MODELS: force reasoning OFF (checked first).
 * - CHD_GATEWAY_REASONING_MODELS: force reasoning ON.
 * - CHD_GATEWAY_EFFORT_MODELS: force graded reasoning_effort ON; otherwise live `reasoning_efforts`
 *   or glm-5.x, qwen4, and nemochonk/breadchonk ids get graded effort.
 * - CHD_GATEWAY_NON_VISION_MODELS: force vision OFF (checked first).
 * - CHD_GATEWAY_VISION_MODELS: force vision ON; otherwise live `vision_enabled` /
 *   `architecture.input_modalities`, or qwen3.8, qwen4, glm, and nemochonk/breadchonk ids get vision.
 *
 * Context windows: live `max_model_len` or `meta.n_ctx` wins; otherwise CONTEXT_WINDOW_OVERRIDES,
 * falling back to DEFAULT_CONTEXT_WINDOW.
 */
import type {
	Api,
	Credential,
	Model,
	OAuthCredentials,
	OAuthLoginCallbacks,
	SamplingParams,
	ThinkingLevelMap,
} from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ProviderModelConfig, readStoredCredential } from "@earendil-works/pi-coding-agent";

const DEFAULT_BASE_URL = "http://127.0.0.1:11435/v1";
const STARTUP_MODELS_TIMEOUT_MS = 3_500;
const MODELS_TIMEOUT_MS = 10_000;
const DEFAULT_CONTEXT_WINDOW = 128_000;

interface GatewayModelDescriptor {
	id: string;
	ownedBy?: string;
	maxModelLen?: number;
	visionEnabled?: boolean;
	reasoning?: boolean;
	reasoningEfforts?: string[];
	recommendedSampling?: SamplingParams;
}

/**
 * Per-model context window overrides, in tokens, applied when live /models omits max_model_len /
 * meta.n_ctx. Exact model id match; ids not listed keep DEFAULT_CONTEXT_WINDOW.
 */
const CONTEXT_WINDOW_OVERRIDES: Record<string, number> = {
	edge0_145b: 256_000,
	"glm-5.3-flash": 500_000,
	"glm-5.3-flash-pro": 500_000,
	"glm-5.3-flash-verify": 500_000,
	"glm-5.3-flash-think": 500_000,
	"nemochonk-nano-95b": 1_048_576,
	"breadchonk-nano-95b": 1_048_576,
	"Qwen4-35B-A3B": 256_000,
};

/** Extra OAuthCredentials field carrying the gateway base URL (see loginChdGateway). */
const GATEWAY_URL_FIELD = "gatewayUrl";

/** Last successfully fetched catalog; republished in cache-only refresh phases so failed refreshes cannot wipe it. */
let lastModels: ProviderModelConfig[] | undefined;

function resolveBaseUrl(): string {
	const raw = process.env.CHD_GATEWAY_URL?.trim();
	if (raw === undefined || raw === "") return DEFAULT_BASE_URL;
	return raw.replace(/\/+$/, "");
}

/** Normalize a user-supplied base URL; undefined when empty or not a usable http(s) URL. */
function normalizeBaseUrl(raw: string): string | undefined {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (trimmed === "" || !/^https?:\/\//.test(trimmed)) return undefined;
	return trimmed;
}

/** The gateway base URL stored in an OAuth credential, or undefined when absent or malformed. */
function credentialBaseUrl(credentials: OAuthCredentials): string | undefined {
	const value = credentials[GATEWAY_URL_FIELD];
	return typeof value === "string" ? normalizeBaseUrl(value) : undefined;
}

/**
 * /login flow: prompts for the gateway base URL (empty input accepts the default) and then for the
 * chd_ API key. The key rides in `access` (returned by getApiKey) and the base URL in the extra
 * `gatewayUrl` field; see the header comment for why extra fields survive pi's credential storage.
 */
async function loginChdGateway(callbacks: OAuthLoginCallbacks): Promise<OAuthCredentials> {
	const urlInput =
		(await callbacks.onPrompt({
			message: "Gateway base URL, including /v1 (press enter for the default):",
			placeholder: DEFAULT_BASE_URL,
		})) ?? "";
	let baseUrl = DEFAULT_BASE_URL;
	if (urlInput.trim() !== "") {
		const normalized = normalizeBaseUrl(urlInput);
		if (normalized === undefined) {
			throw new Error(`chd-gateway: "${urlInput.trim()}" is not an http(s) URL. Example: ${DEFAULT_BASE_URL}`);
		}
		baseUrl = normalized;
	}
	const key = (
		(await callbacks.onPrompt({
			message: "API key (chd_...), minted in the gateway web console:",
		})) ?? ""
	).trim();
	if (key === "") throw new Error("chd-gateway: no API key entered");
	return {
		// OAuthCredentials requires refresh/expires. Gateway keys never expire, so expires uses the
		// far-future sentinel pi's built-in OpenRouter login uses, keeping refreshToken a no-op.
		access: key,
		refresh: "",
		expires: Number.MAX_SAFE_INTEGER,
		[GATEWAY_URL_FIELD]: baseUrl,
	};
}

/** Gateway keys do not expire; pi never calls this while `expires` is in the far future. */
async function refreshChdGatewayCredentials(
	credentials: OAuthCredentials,
	_signal: AbortSignal,
): Promise<OAuthCredentials> {
	return credentials;
}

/**
 * Project the stored gateway URL onto every chat model. Applied by pi to the provider's model list
 * whenever a stored chd-gateway OAuth credential is active, so the URL entered via /login governs
 * chat requests (openai-completions uses model.baseUrl as the request URL).
 */
function applyStoredGatewayUrl(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[] {
	const baseUrl = credentialBaseUrl(credentials);
	if (baseUrl === undefined) return models;
	return models.map((model) => ({ ...model, baseUrl }));
}

/** The request key for a refresh: stored credential first (OAuth or api_key), then the env var. */
function refreshApiKey(credential: Credential | undefined): string | undefined {
	if (credential?.type === "oauth" && credential.access !== "") return credential.access;
	if (credential?.type === "api_key" && credential.key !== undefined && credential.key !== "") {
		return credential.key;
	}
	const envKey = process.env.CHD_GATEWAY_API_KEY;
	return envKey === undefined || envKey === "" ? undefined : envKey;
}

function parsePositiveInt(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? Math.round(value) : undefined;
}

function parseRecommendedSampling(raw: unknown): SamplingParams | undefined {
	if (typeof raw !== "object" || raw === null) return undefined;
	const rec = raw as Record<string, unknown>;
	const out: SamplingParams = {};
	if (typeof rec.temperature === "number" && Number.isFinite(rec.temperature)) out.temperature = rec.temperature;
	if (typeof rec.top_p === "number" && Number.isFinite(rec.top_p)) out.top_p = rec.top_p;
	if (typeof rec.min_p === "number" && Number.isFinite(rec.min_p)) out.min_p = rec.min_p;
	return Object.keys(out).length > 0 ? out : undefined;
}

/** Extract id and live capability metadata from one /models row (wire trust boundary). */
function parseModelRow(row: unknown): GatewayModelDescriptor | undefined {
	if (typeof row !== "object" || row === null) return undefined;
	const rec = row as Record<string, unknown>;
	const id = rec.id;
	if (typeof id !== "string" || id.length === 0) return undefined;
	const ownedBy = typeof rec.owned_by === "string" && rec.owned_by.length > 0 ? rec.owned_by : undefined;
	const meta = typeof rec.meta === "object" && rec.meta !== null ? (rec.meta as Record<string, unknown>) : undefined;
	const maxModelLen = parsePositiveInt(rec.max_model_len) ?? parsePositiveInt(meta?.n_ctx);

	let visionEnabled = typeof rec.vision_enabled === "boolean" ? rec.vision_enabled : undefined;
	if (visionEnabled === undefined && typeof rec.architecture === "object" && rec.architecture !== null) {
		const modalities = (rec.architecture as Record<string, unknown>).input_modalities;
		if (Array.isArray(modalities)) {
			visionEnabled = modalities.some((m) => typeof m === "string" && m.toLowerCase() === "image");
		}
	}

	const reasoning = typeof rec.reasoning === "boolean" ? rec.reasoning : undefined;
	let reasoningEfforts: string[] | undefined;
	if (Array.isArray(rec.reasoning_efforts)) {
		const cleaned = rec.reasoning_efforts
			.filter((entry): entry is string => typeof entry === "string")
			.map((entry) => entry.trim())
			.filter((entry) => entry.length > 0);
		if (cleaned.length > 0) reasoningEfforts = cleaned;
	}

	const recommendedSampling = parseRecommendedSampling(rec.recommended_sampling);
	return { id, ownedBy, maxModelLen, visionEnabled, reasoning, reasoningEfforts, recommendedSampling };
}

/**
 * Parse the OpenAI {"data":[{"id": "..."}]} envelope. A top-level array is also accepted for
 * gateways that skip the envelope. Malformed payloads throw so pi keeps the previous catalog.
 */
function parseModelDescriptors(payload: unknown): GatewayModelDescriptor[] {
	let rows: unknown[];
	if (Array.isArray(payload)) {
		rows = payload;
	} else if (typeof payload === "object" && payload !== null) {
		const data = (payload as Record<string, unknown>).data;
		if (!Array.isArray(data)) {
			throw new Error("chd-gateway: /models returned an unexpected payload (expected {data:[{id}]} envelope)");
		}
		rows = data;
	} else {
		throw new Error("chd-gateway: /models returned an unexpected payload (expected {data:[{id}]} envelope)");
	}
	const byId = new Map<string, GatewayModelDescriptor>();
	for (const row of rows) {
		const desc = parseModelRow(row);
		if (desc !== undefined && !byId.has(desc.id)) byId.set(desc.id, desc);
	}
	return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

/** Split a comma-separated env list into trimmed, lowercase entries. */
function splitList(value: string | undefined): string[] {
	return (value ?? "")
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry.length > 0);
}

function isNemoChonkFamily(id: string, ownedBy?: string): boolean {
	return /nemochonk|breadchonk/i.test(id) || /nemochonk/i.test(ownedBy ?? "");
}

// Thinking-capable families known to work through the gateway when live /models omits
// `reasoning`. Other unmatched ids are registered as non-reasoning and can be opted in with
// CHD_GATEWAY_REASONING_MODELS.
//   qwen[-.]3 / 3.5 / 3.8 / 4 | deepseek(-...)-r1 | think(er) incl. rwkv-thinker | gemma-4
//   gpt-oss | minimax-m2 | kimi(-k2) | glm-4.5 / glm-4.6 / glm-5.x | hermes | nova | command-a | internlm
const REASONING_MODEL_PATTERN =
	/qwen[-_.]?[34]|deepseek[-\w.]*r1|think|gemma-?4|gpt-oss|minimax[-_.]?m2|kimi|glm[-_.]?4[-_.]?[56]|glm[-_.]?5|hermes|nova|command-a|internlm/i;

function supportsReasoning(descriptor: GatewayModelDescriptor): boolean {
	const lower = descriptor.id.toLowerCase();
	if (splitList(process.env.CHD_GATEWAY_NON_REASONING_MODELS).some((entry) => lower.includes(entry))) {
		return false;
	}
	if (splitList(process.env.CHD_GATEWAY_REASONING_MODELS).some((entry) => lower.includes(entry))) {
		return true;
	}
	if (descriptor.reasoning !== undefined) {
		return descriptor.reasoning;
	}
	if (descriptor.reasoningEfforts !== undefined && descriptor.reasoningEfforts.length > 0) {
		return true;
	}
	return isNemoChonkFamily(descriptor.id, descriptor.ownedBy) || REASONING_MODEL_PATTERN.test(lower);
}

// Backends that accept OpenAI-style graded `reasoning_effort` when live /models omits
// `reasoning_efforts`. nemochonk/breadchonk accept none/low/high/max (medium rejected and hidden).
// Qwen4 accepts none/low/high/xhigh. Opt other ids in with CHD_GATEWAY_EFFORT_MODELS.
const EFFORT_MODEL_PATTERN = /glm[-_.]?5|qwen[-_.]?4/i;

function thinkingLevelMapFromEfforts(efforts: readonly string[]): ThinkingLevelMap {
	const byLower = new Map<string, string>();
	for (const raw of efforts) {
		byLower.set(raw.toLowerCase(), raw);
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

// Per-family fallback effort maps when live /models does not advertise `reasoning_efforts`.
// glm-5.x accepts none/low/medium/high/max; nemochonk/breadchonk accept none/low/high/max and
// reject medium; Qwen4 accepts none/low/high/xhigh. null hides a level the backend cannot express.
function effortLevelMap(id: string, ownedBy?: string): ThinkingLevelMap {
	if (/qwen[-_.]?4/i.test(id)) {
		return { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: "xhigh", max: null };
	}
	if (isNemoChonkFamily(id, ownedBy)) {
		return { off: "none", minimal: null, low: "low", medium: null, high: "high", xhigh: null, max: "max" };
	}
	return { off: "none", minimal: null, low: "low", medium: "medium", high: "high", xhigh: null, max: "max" };
}

function supportsGradedEffort(descriptor: GatewayModelDescriptor): boolean {
	const lower = descriptor.id.toLowerCase();
	if (splitList(process.env.CHD_GATEWAY_EFFORT_MODELS).some((entry) => lower.includes(entry))) {
		return true;
	}
	if (descriptor.reasoningEfforts !== undefined && descriptor.reasoningEfforts.length > 0) {
		return true;
	}
	return isNemoChonkFamily(descriptor.id, descriptor.ownedBy) || EFFORT_MODEL_PATTERN.test(lower);
}

// Image-capable families known to work through the gateway when live /models omits
// `vision_enabled` and `architecture.input_modalities`. Anything not matched here is
// registered as text-only and can be opted in with CHD_GATEWAY_VISION_MODELS.
//   qwen3.8 | qwen4 | glm | nemochonk/breadchonk
const VISION_MODEL_PATTERN = /qwen[-_.]?3[-._]?8|qwen[-_.]?4|glm/i;

function supportsVision(descriptor: GatewayModelDescriptor): boolean {
	const lower = descriptor.id.toLowerCase();
	if (splitList(process.env.CHD_GATEWAY_NON_VISION_MODELS).some((entry) => lower.includes(entry))) {
		return false;
	}
	if (splitList(process.env.CHD_GATEWAY_VISION_MODELS).some((entry) => lower.includes(entry))) {
		return true;
	}
	if (descriptor.visionEnabled !== undefined) {
		return descriptor.visionEnabled;
	}
	return isNemoChonkFamily(descriptor.id, descriptor.ownedBy) || VISION_MODEL_PATTERN.test(lower);
}

function toChatModel(descriptor: GatewayModelDescriptor, baseUrl: string): ProviderModelConfig {
	const { id, ownedBy, maxModelLen, reasoningEfforts, recommendedSampling } = descriptor;
	const reasoning = supportsReasoning(descriptor);
	const vision = supportsVision(descriptor);
	const defaultSamplingParams =
		recommendedSampling ??
		(isNemoChonkFamily(id, ownedBy) ? { temperature: 1.0, top_p: 1.0, min_p: 0.005 } : undefined);
	const model = {
		type: "chat" as const,
		id,
		name: id,
		baseUrl,
		reasoning,
		input: (vision ? ["text", "image"] : ["text"]) as ("image" | "text")[],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: maxModelLen ?? CONTEXT_WINDOW_OVERRIDES[id] ?? DEFAULT_CONTEXT_WINDOW,
		maxTokens: 32_768,
		...(defaultSamplingParams ? { samplingParams: defaultSamplingParams } : {}),
	};
	if (!reasoning) return model;
	if (supportsGradedEffort(descriptor)) {
		// Graded-effort backend: pi's default "openai" thinking format sends top-level
		// reasoning_effort; off maps to "none". Live `reasoning_efforts` wins over family
		// fallbacks; levels with no backend equivalent stay hidden (null).
		return {
			...model,
			thinkingLevelMap:
				reasoningEfforts !== undefined && reasoningEfforts.length > 0
					? thinkingLevelMapFromEfforts(reasoningEfforts)
					: effortLevelMap(id, ownedBy),
			compat: {
				supportsDeveloperRole: false,
				supportsReasoningEffort: true,
			} as const,
		};
	}
	// This backend only speaks the Qwen chat-template thinking switch:
	// chat_template_kwargs { enable_thinking: <bool>, preserve_thinking: true } toggles
	// `reasoning_content` on/off. Graded effort is not expressible, so off/low/medium/high
	// all stay visible but behave as plain on/off toggles, while minimal/xhigh/max are
	// hidden as unsupported levels.
	return {
		...model,
		thinkingLevelMap: { minimal: null, xhigh: null, max: null } as const,
		compat: {
			thinkingFormat: "qwen-chat-template",
			supportsDeveloperRole: false,
			supportsReasoningEffort: false,
		} as const,
	};
}

async function fetchGatewayModels(base: string, key: string, signal: AbortSignal): Promise<ProviderModelConfig[]> {
	const response = await fetch(`${base}/models`, {
		headers: { accept: "application/json", authorization: `Bearer ${key}` },
		signal,
	});
	if (!response.ok) {
		throw new Error(`chd-gateway: GET ${base}/models failed with HTTP ${response.status}`);
	}
	return parseModelDescriptors(await response.json()).map((desc) => toChatModel(desc, base));
}

export default async function (pi: ExtensionAPI): Promise<void> {
	// Eagerly discover active models at startup (matching ollamamq.ts) so initial
	// model selection, `pi --list-models`, and `/orch-model` immediately see the
	// live chd-gateway catalog without waiting for a manual `/model` refresh.
	const stored = readStoredCredential("chd-gateway");
	const startupOAuth = stored?.type === "oauth" ? stored : undefined;
	const startupKey = refreshApiKey(stored);
	const startupBase = (startupOAuth !== undefined ? credentialBaseUrl(startupOAuth) : undefined) ?? resolveBaseUrl();
	if (startupKey !== undefined) {
		try {
			lastModels = await fetchGatewayModels(startupBase, startupKey, AbortSignal.timeout(STARTUP_MODELS_TIMEOUT_MS));
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			console.warn(`[chd-gateway] startup discovery failed (${message}); will retry on refresh`);
		}
	}

	pi.registerProvider("chd-gateway", {
		name: "chd-gateway",
		baseUrl: startupBase,
		apiKey: "$CHD_GATEWAY_API_KEY",
		api: "openai-completions",
		models: lastModels ?? [],
		oauth: {
			name: "chd-gateway",
			login: loginChdGateway,
			refreshToken: refreshChdGatewayCredentials,
			getApiKey: (credentials) => credentials.access,
			modifyModels: applyStoredGatewayUrl,
		},
		refreshModels: async (context) => {
			// Cache-only initialization phase: republish the last fetched catalog (populated
			// eagerly at startup above) instead of wiping the model list.
			if (!context.allowNetwork) return lastModels ?? [];
			const credential = context.credential?.type === "oauth" ? context.credential : undefined;
			const key = refreshApiKey(context.credential);
			if (key === undefined) {
				throw new Error("chd-gateway: no API key. Run /login chd-gateway or set CHD_GATEWAY_API_KEY");
			}
			const base =
				(credential !== undefined ? credentialBaseUrl(credential) : undefined) ??
				(context.baseUrl ?? resolveBaseUrl()).replace(/\/+$/, "");
			const signal = AbortSignal.any([context.signal, AbortSignal.timeout(MODELS_TIMEOUT_MS)]);
			const models = await fetchGatewayModels(base, key, signal);
			lastModels = models;
			return models;
		},
	});
}
