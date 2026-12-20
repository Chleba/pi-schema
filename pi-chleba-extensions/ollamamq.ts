/**
 * Connects pi to an ollamaMQ dispatcher (https://github.com/Chleba/ollamaMQ).
 *
 * Discovers the routable model inventory from `/admin/models` (excluding
 * non-generative SystemOne/CLM backends and embedding models) and enriches
 * every model dynamically with live capability metadata from `/v1/models`
 * (`capabilities`, `max_model_len`, `reasoning`, `reasoning_efforts`,
 * `vision_enabled`, `recommended_sampling`) — zero hardcoded model-name tables.
 * Falls back to `/v1/models` alone if `/admin/models` is unavailable.
 *
 * Env overrides (optional escape hatches):
 *   OLLAMA_MQ_BASE_URL=url             dispatcher base URL (default: http://192.168.1.27:11435)
 *   OLLAMA_MQ_API_KEY=key              bearer token when proxy auth is enabled
 *   OLLAMA_MQ_USER_ID=id               X-User-ID header for per-user queuing
 *   OLLAMA_MQ_MAX_TOKENS=n             max output tokens fallback (default: 32768)
 *   OLLAMA_MQ_CONTEXT_WINDOW=n         context window fallback (default: 262000)
 *   OLLAMA_MQ_MODEL_CTX=id=ctx,...     per-model context window overrides
 *   OLLAMA_MQ_MODEL_MAXTOK=id=n,...    per-model max output token overrides
 *   OLLAMA_MQ_VISION_MODELS=ids        force vision ON (substring match)
 *   OLLAMA_MQ_TEXT_ONLY_MODELS=ids     force vision OFF (checked first)
 *   OLLAMA_MQ_REASONING_MODELS=ids     force reasoning ON (substring match)
 *   OLLAMA_MQ_NON_REASONING_MODELS=ids force reasoning OFF (checked first)
 *   OLLAMA_MQ_EFFORT_MODELS=ids        force graded reasoning_effort ON
 */

import { hostname } from "node:os";
import type { ExtensionAPI, ProviderModelConfig } from "@earendil-works/pi-coding-agent";
import {
	buildChatModelFromCapabilities,
	type ParsedModelCapabilities,
	parseOpenAiModelCapabilities,
} from "./lib/model-capabilities.ts";

const BASE_URL = process.env.OLLAMA_MQ_BASE_URL ?? "http://192.168.1.27:11435";
const API_KEY = process.env.OLLAMA_MQ_API_KEY ?? "";
const USER_ID = process.env.OLLAMA_MQ_USER_ID ?? `pi-${hostname()}-${process.pid}`;
const MAX_TOKENS = Number(process.env.OLLAMA_MQ_MAX_TOKENS) || 32_768;
const DEFAULT_CONTEXT_WINDOW = Number(process.env.OLLAMA_MQ_CONTEXT_WINDOW) || 262_000;

interface AdminBackend {
	index: number;
	url: string;
	online: boolean;
	api?: string;
	lmstudio?: boolean;
	available_models?: string[];
	loaded_models?: string[];
}

function parseIdMap(value: string | undefined): Map<string, number> {
	const map = new Map<string, number>();
	for (const entry of (value ?? "").split(",")) {
		const trimmed = entry.trim().toLowerCase();
		const eq = trimmed.indexOf("=");
		if (eq <= 0) continue;
		const id = trimmed.slice(0, eq).trim();
		const num = Number(trimmed.slice(eq + 1).trim());
		if (id.length > 0 && Number.isFinite(num) && num > 0) map.set(id, Math.round(num));
	}
	return map;
}

const MODEL_CTX = parseIdMap(process.env.OLLAMA_MQ_MODEL_CTX);
const MODEL_MAXTOK = parseIdMap(process.env.OLLAMA_MQ_MODEL_MAXTOK);

function authHeaders(): Record<string, string> {
	return API_KEY ? { Authorization: `Bearer ${API_KEY}` } : {};
}

/** Embedding models are not chat models — never register them for completions. */
function isEmbeddingModel(id: string): boolean {
	return /embedding|embed/i.test(id);
}

/** CLM / SystemOne backends are non-generative typed-decision servers. */
const NON_GENERATIVE_MODEL_PATTERN = /(^|[-/:._])clm([-/:._]|$)|system[-_. ]?one/i;
const NON_GENERATIVE_API_PATTERN = /system[-_. ]?one/i;

function isChatCapableId(id: string): boolean {
	return !isEmbeddingModel(id) && !NON_GENERATIVE_MODEL_PATTERN.test(id);
}

async function fetchV1Capabilities(signal?: AbortSignal): Promise<Map<string, ParsedModelCapabilities>> {
	const res = await fetch(`${BASE_URL}/v1/models`, {
		headers: authHeaders(),
		signal: signal ?? AbortSignal.timeout(4000),
	});
	if (!res.ok) throw new Error(`ollamaMQ /v1/models error: ${res.status}`);
	const payload = (await res.json()) as { data?: unknown[] };
	const map = new Map<string, ParsedModelCapabilities>();
	for (const row of payload.data ?? []) {
		const parsed = parseOpenAiModelCapabilities(row);
		if (parsed && isChatCapableId(parsed.id) && !map.has(parsed.id)) {
			map.set(parsed.id, parsed);
		}
	}
	return map;
}

async function fetchAdminModelIds(signal?: AbortSignal): Promise<string[]> {
	const res = await fetch(`${BASE_URL}/admin/models`, {
		headers: authHeaders(),
		signal: signal ?? AbortSignal.timeout(4000),
	});
	if (!res.ok) throw new Error(`ollamaMQ admin API error: ${res.status}`);
	const backends = (await res.json()) as AdminBackend[];
	const ids = new Set<string>();
	for (const backend of backends) {
		if (!backend.online) continue;
		if (NON_GENERATIVE_API_PATTERN.test(backend.api ?? "")) continue;
		for (const id of backend.available_models ?? []) {
			if (id && isChatCapableId(id)) ids.add(id);
		}
	}
	return [...ids].sort();
}

async function discoverModels(signal?: AbortSignal): Promise<ParsedModelCapabilities[]> {
	// Fetch `/admin/models` (routable non-SystemOne inventory) and `/v1/models`
	// (live per-model capability metadata) in parallel.
	const [adminRes, v1Res] = await Promise.allSettled([fetchAdminModelIds(signal), fetchV1Capabilities(signal)]);
	const v1Map = v1Res.status === "fulfilled" ? v1Res.value : new Map<string, ParsedModelCapabilities>();
	if (adminRes.status === "fulfilled") {
		return adminRes.value.map((id) => v1Map.get(id) ?? { id });
	}
	if (v1Res.status === "fulfilled") {
		return [...v1Map.values()].sort((a, b) => a.id.localeCompare(b.id));
	}
	throw adminRes.reason instanceof Error ? adminRes.reason : new Error(String(adminRes.reason));
}

function buildModels(entries: ParsedModelCapabilities[]): ProviderModelConfig[] {
	return entries.map((caps) =>
		buildChatModelFromCapabilities(caps, {
			defaultContextWindow: DEFAULT_CONTEXT_WINDOW,
			defaultMaxTokens: MAX_TOKENS,
			overrides: {
				nonReasoningModels: process.env.OLLAMA_MQ_NON_REASONING_MODELS,
				reasoningModels: process.env.OLLAMA_MQ_REASONING_MODELS,
				effortModels: process.env.OLLAMA_MQ_EFFORT_MODELS,
				nonVisionModels: process.env.OLLAMA_MQ_TEXT_ONLY_MODELS,
				visionModels: process.env.OLLAMA_MQ_VISION_MODELS,
				contextOverrides: MODEL_CTX,
				maxTokensOverrides: MODEL_MAXTOK,
			},
		}),
	);
}

export default async function (pi: ExtensionAPI) {
	console.log(`[ollamamq] user: ${USER_ID}`);
	let discovered: ParsedModelCapabilities[] = [];
	try {
		discovered = await discoverModels();
		console.log(`[ollamamq] discovered ${discovered.length} model(s)`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`[ollamamq] could not reach ${BASE_URL}: ${message}`);
	}

	let currentModels = buildModels(discovered);

	pi.registerProvider("ollamamq", {
		name: "ollamaMQ",
		baseUrl: `${BASE_URL}/v1`,
		apiKey: API_KEY || "ollamamq-local",
		authHeader: Boolean(API_KEY),
		api: "openai-completions",
		headers: { "X-User-ID": USER_ID },
		models: currentModels,
		refreshModels: async (context) => {
			if (!context.allowNetwork || context.signal?.aborted) return currentModels;
			const timeout = AbortSignal.timeout(15_000);
			const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
			try {
				const next = await discoverModels(signal);
				if (context.signal?.aborted) return currentModels;
				currentModels = buildModels(next);
			} catch (error) {
				console.warn(
					`[ollamamq] refresh failed, keeping ${currentModels.length} model(s): ${
						error instanceof Error ? error.message : String(error)
					}`,
				);
			}
			return currentModels;
		},
	});
}
