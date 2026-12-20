/**
 * chd-gateway provider extension for pi.
 *
 * Registers the self-hosted LLM gateway "chd-gateway" (OpenAI-compatible API) as a custom provider.
 *
 * - Chat requests go to POST {baseUrl}/chat/completions, handled by pi's built-in
 *   "openai-completions" implementation. That implementation appends /chat/completions to the
 *   base URL, so baseUrl must include /v1.
 * - The model catalog is discovered live from GET {baseUrl}/models (OpenAI envelope
 *   {"data":[{"id": "...", "capabilities": {...}}]}) at startup and on every catalog refresh.
 *   All per-model capabilities (context_window, max_output_tokens, reasoning, reasoning_efforts,
 *   thinking_format, vision, tools, recommended_sampling) are read dynamically from the gateway's
 *   normalized `capabilities` block (or raw engine dialect fields when pointing directly at an
 *   engine) — zero hardcoded model-name tables.
 * - When the gateway is unreachable, the refresh throws; pi catches provider refresh errors
 *   individually, reports a warning, and keeps the previously known catalog instead of crashing.
 *
 * /login chd-gateway:
 * - Run `/login chd-gateway` and pick "Sign in with an account" to store the gateway base URL
 *   (default http://127.0.0.1:11435/v1) and `chd_` API key in ~/.pi/agent/auth.json.
 *
 * Environment variables (fallbacks / emergency escape hatches):
 * - CHD_GATEWAY_API_KEY: bearer key sent as "Authorization: Bearer ...".
 * - CHD_GATEWAY_URL: gateway base URL including /v1 (default "http://127.0.0.1:11435/v1").
 * - CHD_GATEWAY_NON_REASONING_MODELS / CHD_GATEWAY_REASONING_MODELS: substring force-overrides.
 * - CHD_GATEWAY_EFFORT_MODELS: substring force-override for graded reasoning_effort.
 * - CHD_GATEWAY_NON_VISION_MODELS / CHD_GATEWAY_VISION_MODELS: substring force-overrides.
 */
import type { Api, Credential, Model, OAuthCredentials, OAuthLoginCallbacks } from "@earendil-works/pi-ai";
import { type ExtensionAPI, type ProviderModelConfig, readStoredCredential } from "@earendil-works/pi-coding-agent";
import {
	buildChatModelFromCapabilities,
	type ParsedModelCapabilities,
	parseOpenAiModelCapabilities,
} from "./lib/model-capabilities.ts";

const DEFAULT_BASE_URL = "http://127.0.0.1:11435/v1";
const STARTUP_MODELS_TIMEOUT_MS = 3_500;
const MODELS_TIMEOUT_MS = 10_000;
const DEFAULT_CONTEXT_WINDOW = 128_000;
const DEFAULT_MAX_TOKENS = 32_768;

/** Extra OAuthCredentials field carrying the gateway base URL (see loginChdGateway). */
const GATEWAY_URL_FIELD = "gatewayUrl";

/** Last successfully fetched catalog; republished in cache-only refresh phases so failed refreshes cannot wipe it. */
let lastModels: ProviderModelConfig[] | undefined;

function resolveBaseUrl(): string {
	const raw = process.env.CHD_GATEWAY_URL?.trim();
	if (raw === undefined || raw === "") return DEFAULT_BASE_URL;
	return raw.replace(/\/+$/, "");
}

function normalizeBaseUrl(raw: string): string | undefined {
	const trimmed = raw.trim().replace(/\/+$/, "");
	if (trimmed === "" || !/^https?:\/\//.test(trimmed)) return undefined;
	return trimmed;
}

function credentialBaseUrl(credentials: OAuthCredentials): string | undefined {
	const value = credentials[GATEWAY_URL_FIELD];
	return typeof value === "string" ? normalizeBaseUrl(value) : undefined;
}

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
		access: key,
		refresh: "",
		expires: Number.MAX_SAFE_INTEGER,
		[GATEWAY_URL_FIELD]: baseUrl,
	};
}

async function refreshChdGatewayCredentials(
	credentials: OAuthCredentials,
	_signal: AbortSignal,
): Promise<OAuthCredentials> {
	return credentials;
}

function applyStoredGatewayUrl(models: Model<Api>[], credentials: OAuthCredentials): Model<Api>[] {
	const baseUrl = credentialBaseUrl(credentials);
	if (baseUrl === undefined) return models;
	return models.map((model) => ({ ...model, baseUrl }));
}

function refreshApiKey(credential: Credential | undefined): string | undefined {
	if (credential?.type === "oauth" && credential.access !== "") return credential.access;
	if (credential?.type === "api_key" && credential.key !== undefined && credential.key !== "") {
		return credential.key;
	}
	const envKey = process.env.CHD_GATEWAY_API_KEY;
	return envKey === undefined || envKey === "" ? undefined : envKey;
}

/**
 * Parse the OpenAI {"data":[{"id": "..."}]} envelope (or top-level array).
 * Malformed payloads throw so pi keeps the previous catalog.
 */
function parseModelDescriptors(payload: unknown): ParsedModelCapabilities[] {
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
	const byId = new Map<string, ParsedModelCapabilities>();
	for (const row of rows) {
		const desc = parseOpenAiModelCapabilities(row);
		if (desc !== undefined && !byId.has(desc.id)) byId.set(desc.id, desc);
	}
	return [...byId.values()].sort((a, b) => a.id.localeCompare(b.id));
}

async function fetchGatewayModels(base: string, key: string, signal: AbortSignal): Promise<ProviderModelConfig[]> {
	const response = await fetch(`${base}/models`, {
		headers: { accept: "application/json", authorization: `Bearer ${key}` },
		signal,
	});
	if (!response.ok) {
		throw new Error(`chd-gateway: GET ${base}/models failed with HTTP ${response.status}`);
	}
	return parseModelDescriptors(await response.json()).map((caps) =>
		buildChatModelFromCapabilities(caps, {
			baseUrl: base,
			defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
			defaultMaxTokens: DEFAULT_MAX_TOKENS,
			overrides: {
				nonReasoningModels: process.env.CHD_GATEWAY_NON_REASONING_MODELS,
				reasoningModels: process.env.CHD_GATEWAY_REASONING_MODELS,
				effortModels: process.env.CHD_GATEWAY_EFFORT_MODELS,
				nonVisionModels: process.env.CHD_GATEWAY_NON_VISION_MODELS,
				visionModels: process.env.CHD_GATEWAY_VISION_MODELS,
			},
		}),
	);
}

export default async function (pi: ExtensionAPI): Promise<void> {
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
