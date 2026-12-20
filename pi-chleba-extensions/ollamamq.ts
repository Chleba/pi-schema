/**
 * Connects pi to an ollamaMQ dispatcher (https://github.com/Chleba/ollamaMQ).
 *
 * ollamaMQ fronts one or more Ollama / LM Studio / OpenAI-compatible backends
 * with per-user queuing, fair-share scheduling and model-aware routing. This
 * extension discovers the full routable inventory from the proxy's
 * `GET /admin/models` endpoint (union of all online backends) and registers it
 * under the `ollamamq` provider, so pi talks to the dispatcher instead of any
 * backend directly. Falls back to the OpenAI-compatible `/v1/models` route if
 * `/admin/models` is unavailable (older proxy builds).
 *
 * Embedding models reported by backends are filtered out (they cannot serve
 * chat completions), as are CLM / SystemOne ids: those backends are non-generative
 * typed-decision servers with no chat endpoint at all.
 *
 * The inventory is re-fetched whenever pi refreshes its model catalogs
 * (/model), so models on backends that come online later appear without a
 * restart. On fetch failure the previous list is kept.
 *
 * Env overrides:
 *   OLLAMA_MQ_BASE_URL=url        dispatcher base URL (default: http://192.168.1.27:11435)
 *   OLLAMA_MQ_API_KEY=key         bearer token, set when the proxy runs with auth
 *                                 enabled (OLLAMA_MQ_API_KEY on the proxy side).
 *                                 Never hardcoded here; empty sends no header.
 *   OLLAMA_MQ_USER_ID=id          X-User-ID header for per-user queuing
 *                                 (default: "pi-<hostname>-<pid>", unique per pi instance)
 *   OLLAMA_MQ_MAX_TOKENS=n        max output tokens default (default: 32768)
 *   OLLAMA_MQ_CONTEXT_WINDOW=n    context window default (default: 128000)
 *   OLLAMA_MQ_MODEL_CTX=id=ctx,...     per-model context windows, e.g. "qwendoc3=262144"
 *   OLLAMA_MQ_MODEL_MAXTOK=id=n,...    per-model max output tokens
 *   OLLAMA_MQ_VISION_MODELS=ids        force vision ON (substring match on id)
 *   OLLAMA_MQ_TEXT_ONLY_MODELS=ids     force vision OFF (checked first)
 *   OLLAMA_MQ_REASONING_MODELS=ids     force reasoning ON (substring match on id)
 *   OLLAMA_MQ_NON_REASONING_MODELS=ids force reasoning OFF (checked first)
 *   OLLAMA_MQ_EFFORT_MODELS=ids        force graded reasoning_effort ON (substring match on
 *                                      id); otherwise glm-5.x and qwen4 ids get graded effort
 *
 * The proxy (v0.5.1+) attaches each backend's configured token itself and strips client
 * credentials before forwarding, so this extension never needs backend keys.
 */

import { hostname } from "node:os";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const BASE_URL = process.env.OLLAMA_MQ_BASE_URL ?? "http://192.168.1.27:11435";
// No default key: ollamaMQ (v0.5.1+) attaches each backend's configured token itself and
// strips client-supplied credentials before forwarding, so pi never needs backend keys.
// Set OLLAMA_MQ_API_KEY only when the proxy itself runs with auth enabled.
const API_KEY = process.env.OLLAMA_MQ_API_KEY ?? "";

const USER_ID = process.env.OLLAMA_MQ_USER_ID ?? `pi-${hostname()}-${process.pid}`;
const MAX_TOKENS = Number(process.env.OLLAMA_MQ_MAX_TOKENS) || 32768;
const DEFAULT_CONTEXT_WINDOW = Number(process.env.OLLAMA_MQ_CONTEXT_WINDOW) || 262000;

interface AdminBackend {
	index: number;
	url: string;
	online: boolean;
	api?: string;
	lmstudio?: boolean;
	available_models?: string[];
	loaded_models?: string[];
}

const VISION_MODEL_PATTERN =
	/(^|[-/._])vl([-/._]|$)|vlm|internvl|llava|vision|multimodal|omni|pixtral|gemma-?3|minicpm-v|moondream|smolvlm|idefics|cogvlm|glm-4v|glm[-_.]?5\.3|qwen[-_.]?[34]|nemochonk|breadchonk|step1v|step3-vision|llama-?3\.2-(11b|90b)|mistral-small-?3\.2|phi-?4-multimodal|ovis/i;

function splitList(value: string | undefined): string[] {
	return (value ?? "")
		.split(",")
		.map((entry) => entry.trim().toLowerCase())
		.filter((entry) => entry.length > 0);
}

function hasVision(id: string): boolean {
	const lower = id.toLowerCase();
	if (splitList(process.env.OLLAMA_MQ_TEXT_ONLY_MODELS).some((entry) => lower.includes(entry))) {
		return false;
	}
	if (splitList(process.env.OLLAMA_MQ_VISION_MODELS).some((entry) => lower.includes(entry))) {
		return true;
	}
	return VISION_MODEL_PATTERN.test(lower);
}

// Thinking-capable families known to work through the dispatcher. The proxy exposes no
// per-model capability metadata, so anything not matched here is registered as non-reasoning
// and can be opted in with OLLAMA_MQ_REASONING_MODELS.
//   qwen[-.]3 / 3.5 / 3.8 / 4 | deepseek(-...)-r1 | think(er) incl. rwkv-thinker | gemma-4
//   gpt-oss | minimax-m2 | kimi(-k2) | glm-4.5 / glm-4.6 / glm-5.x | hermes | nova | command-a | internlm
const REASONING_MODEL_PATTERN =
	/qwen[-_.]?[34]|deepseek[-\w.]*r1|think|gemma-?4|gpt-oss|minimax[-_.]?m2|kimi|glm[-_.]?4[-_.]?[56]|glm[-_.]?5|nemochonk|breadchonk|hermes|nova|command-a|internlm/i;

function supportsReasoning(id: string): boolean {
	const lower = id.toLowerCase();
	if (splitList(process.env.OLLAMA_MQ_NON_REASONING_MODELS).some((entry) => lower.includes(entry))) {
		return false;
	}
	if (splitList(process.env.OLLAMA_MQ_REASONING_MODELS).some((entry) => lower.includes(entry))) {
		return true;
	}
	return REASONING_MODEL_PATTERN.test(lower);
}

// Backends that accept OpenAI-style graded `reasoning_effort`. Verified against the
// glm-5.3-flash backend through the dispatcher: none/low return no thinking, medium/high/max
// think with growing depth, and thinking streams back as `reasoning` deltas (which pi's
// openai-completions parser consumes). Qwen4 backends take none/low/high/xhigh. Opt other
// ids in with OLLAMA_MQ_EFFORT_MODELS.
const EFFORT_MODEL_PATTERN = /glm[-_.]?5|qwen[-_.]?4|nemochonk|breadchonk/i;

// Per-family effort maps for graded-effort backends. glm-5.x accepts none/low/medium/high/max;
// nemochonk/breadchonk accept none/low/high/max (no medium); Qwen4 accepts none/low/high/xhigh.
// null hides a level the backend cannot express.
function effortLevelMap(id: string) {
	if (/qwen[-_.]?4/i.test(id)) {
		return {
			off: "none",
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: "xhigh",
			max: null,
		} as const;
	}
	if (/nemochonk|breadchonk/i.test(id)) {
		return {
			off: "none",
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: "max",
		} as const;
	}
	return {
		off: "none",
		minimal: null,
		low: "low",
		medium: "medium",
		high: "high",
		xhigh: null,
		max: "max",
	} as const;
}

function supportsGradedEffort(id: string): boolean {
	const lower = id.toLowerCase();
	if (splitList(process.env.OLLAMA_MQ_EFFORT_MODELS).some((entry) => lower.includes(entry))) {
		return true;
	}
	return EFFORT_MODEL_PATTERN.test(lower);
}

/** Parse "id=value,id=value" env maps into a lowercase-keyed number map. */
function parseIdMap(value: string | undefined): Map<string, number> {
	const map = new Map<string, number>();
	for (const entry of splitList(value)) {
		const eq = entry.indexOf("=");
		if (eq <= 0) continue;
		const id = entry.slice(0, eq).trim().toLowerCase();
		const num = Number(entry.slice(eq + 1).trim());
		if (id.length > 0 && Number.isFinite(num)) map.set(id, num);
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

// CLM / SystemOne backends are non-generative typed-decision servers: their only endpoint is
// POST /v1/systemone, which returns a decision, never a completion. A chat request against
// one of these ids can therefore never succeed, so they must not reach the model picker.
// /v1/models reports no backend `api`, so the id itself is the only signal available there.
const NON_GENERATIVE_MODEL_PATTERN = /(^|[-/:._])clm([-/:._]|$)|system[-_. ]?one/i;

/** SystemOne/CLM server `api` tag from /admin/models; authoritative when present. */
const NON_GENERATIVE_API_PATTERN = /system[-_. ]?one/i;

function isNonGenerativeModelId(id: string): boolean {
	return NON_GENERATIVE_MODEL_PATTERN.test(id);
}

function isNonGenerativeApi(api: string | undefined): boolean {
	return NON_GENERATIVE_API_PATTERN.test(api ?? "");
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
		// Drop the whole backend: the `api` tag is the authoritative discriminator, the id
		// pattern below only backstops backends that mislabel themselves.
		if (isNonGenerativeApi(backend.api)) continue;
		for (const id of backend.available_models ?? []) {
			if (id && !isEmbeddingModel(id) && !isNonGenerativeModelId(id)) ids.add(id);
		}
	}
	return [...ids].sort();
}

async function fetchV1ModelIds(signal?: AbortSignal): Promise<string[]> {
	const res = await fetch(`${BASE_URL}/v1/models`, {
		headers: authHeaders(),
		signal: signal ?? AbortSignal.timeout(4000),
	});
	if (!res.ok) throw new Error(`ollamaMQ API error: ${res.status}`);
	const payload = (await res.json()) as { data?: { id?: string }[] };
	return (payload.data ?? [])
		.map((model) => model.id)
		.filter((id): id is string => typeof id === "string" && id.length > 0)
		.filter((id) => !isEmbeddingModel(id) && !isNonGenerativeModelId(id))
		.sort();
}

function buildModels(ids: string[]) {
	return ids.map((id) => {
		const reasoning = supportsReasoning(id);
		const defaultSamplingParams = /nemochonk|breadchonk/i.test(id)
			? { temperature: 1.0, top_p: 1.0, min_p: 0.005 }
			: undefined;
		const model = {
			id,
			name: id,
			reasoning,
			input: hasVision(id) ? (["text", "image"] as ("image" | "text")[]) : (["text"] as ("image" | "text")[]),
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: MODEL_CTX.get(id.toLowerCase()) ?? DEFAULT_CONTEXT_WINDOW,
			maxTokens: MODEL_MAXTOK.get(id.toLowerCase()) ?? MAX_TOKENS,
			...(defaultSamplingParams ? { samplingParams: defaultSamplingParams } : {}),
		};
		if (!reasoning) return model;
		if (supportsGradedEffort(id)) {
			// Graded-effort backend: pi's default "openai" thinking format sends top-level
			// reasoning_effort; off maps to "none" (verified to disable thinking). Levels with
			// no backend equivalent stay hidden (null); see effortLevelMap for per-family sets.
			return {
				...model,
				thinkingLevelMap: effortLevelMap(id),
				compat: {
					supportsDeveloperRole: false,
					supportsReasoningEffort: true,
				} as const,
			};
		}
		// This backend only speaks the Qwen chat-template thinking switch:
		// chat_template_kwargs { enable_thinking: <bool>, preserve_thinking: true } toggles
		// `reasoning_content` on/off (verified against the dispatcher, streaming included).
		// Graded effort is not expressible, so off/low/medium/high all stay visible but behave
		// as plain on/off toggles, while minimal/xhigh/max are hidden as unsupported levels.
		return {
			...model,
			thinkingLevelMap: { minimal: null, xhigh: null, max: null } as const,
			compat: {
				thinkingFormat: "qwen-chat-template",
				supportsDeveloperRole: false,
				supportsReasoningEffort: false,
			} as const,
		};
	});
}

export default async function (pi: ExtensionAPI) {
	console.log(`[ollamamq] user: ${USER_ID}`);
	let ids: string[] = [];
	try {
		ids = await fetchAdminModelIds();
		console.log(`[ollamamq] discovered ${ids.length} model(s) via /admin/models`);
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		console.warn(`[ollamamq] /admin/models failed (${message}); trying /v1/models`);
		try {
			ids = await fetchV1ModelIds();
			console.log(`[ollamamq] discovered ${ids.length} model(s) via /v1/models`);
		} catch (fallbackError) {
			const fallbackMessage = fallbackError instanceof Error ? fallbackError.message : String(fallbackError);
			console.warn(`[ollamamq] could not reach ${BASE_URL}: ${fallbackMessage}`);
		}
	}

	let currentModels = buildModels(ids);

	pi.registerProvider("ollamamq", {
		name: "ollamaMQ",
		baseUrl: `${BASE_URL}/v1`,
		// pi requires a resolvable API key per provider. The proxy strips client credentials
		// before forwarding to backends, so this sentinel never reaches token-protected ones.
		apiKey: API_KEY || "ollamamq-local",
		authHeader: Boolean(API_KEY),
		api: "openai-completions",
		headers: { "X-User-ID": USER_ID },
		models: currentModels,
		refreshModels: async (context) => {
			if (!context.allowNetwork || context.signal?.aborted) return currentModels;
			const timeout = AbortSignal.timeout(15000);
			const signal = context.signal ? AbortSignal.any([context.signal, timeout]) : timeout;
			let next: string[] | null = null;
			try {
				next = await fetchAdminModelIds(signal);
			} catch {
				try {
					next = await fetchV1ModelIds(signal);
				} catch (error) {
					console.warn(
						`[ollamamq] refresh failed, keeping ${currentModels.length} model(s): ${
							error instanceof Error ? error.message : String(error)
						}`,
					);
				}
			}
			if (next === null || context.signal?.aborted) return currentModels;
			currentModels = buildModels(next);
			return currentModels;
		},
	});
}
