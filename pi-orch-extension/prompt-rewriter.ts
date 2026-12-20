/**
 * Auto Prompt Rewriter & Self-Preparing Task Architect for pi-orch.
 *
 * Designed around HF Nemochonk-Nano prompting tips (and generalized to every model
 * profile in `~/.pi/agent/model-profiles.json`):
 * - Clear system message stating task, desired output format, and constraints
 * - Few-shot examples when structured output is required
 * - Explicit decomposition into shorter, richly detailed micro-tasks with named tools
 * - Per-request reasoning effort (`low` for latency-sensitive/quick, `high` for standard,
 *   `max`/`xhigh` for complex reasoning)
 *
 * Exposes:
 * 1. Automatic `before_agent_start` self-preparation for complex user prompts (and low-effort
 *    fast path for quick prompts) when enabled in the active model's profile.
 * 2. `orch_revamp_prompt` tool so the orchestrator can self-prepare tailored briefs before
 *    spawning dynamic short-task agents for any target model.
 * 3. `/revamp <prompt>` command for interactive preview + edit + run.
 * 4. `/prompt-set [auto|<name>]` command to inspect or switch the active prompt set.
 */
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Context, Model } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRegistry } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	clampEffortForModel,
	type EffortLevel,
	type PromptRewriterMode,
	projectProfileSamplingOntoModel,
	resolveModelProfile,
} from "../pi-chleba-extensions/lib/model-profile-loader.ts";
import {
	listAvailablePromptSets,
	loadOrchRolePromptDetailed,
	resolvePromptSetName,
} from "./prompt-loader.ts";
import type { OrchRuntimeState } from "./runtime.ts";

export type RevampTaskType = "quick_query" | "structured_output" | "agentic_multi_step" | "complex_reasoning";

export interface RevampFewShotExample {
	input: string;
	output: string;
}

export interface RevampDecomposedStep {
	id: string;
	role: "plan_codebase" | "research" | "worker" | "validator";
	goal: string;
	detail: string;
	tools: string[];
	paths: string[];
	effort: EffortLevel;
	plan: string;
	expected: string;
	verifyCommand?: string;
	dependsOn: string[];
}

export interface RevampedPromptSpec {
	taskType: RevampTaskType;
	recommendedEffort: EffortLevel;
	systemAddendum: string;
	fewShotExamples: RevampFewShotExample[];
	decomposedSteps: RevampDecomposedStep[];
	revampedUserPrompt: string;
	targetModelId: string;
	promptSet: string;
}

export const ORCH_REVAMP_TOOL_NAME = "orch_revamp_prompt";

export const REVAMP_MODE_CHOICES = ["auto", "complex", "always", "manual", "off"] as const;
export type RevampModeChoice = (typeof REVAMP_MODE_CHOICES)[number];

/** Parse a single-word `/revamp` mode argument (`auto|off|manual|complex|always`); returns undefined for free-text prompts. */
export function parseRevampModeArg(raw: string): RevampModeChoice | undefined {
	const trimmed = raw.trim().toLowerCase();
	if (
		trimmed === "auto" ||
		trimmed === "off" ||
		trimmed === "manual" ||
		trimmed === "complex" ||
		trimmed === "always"
	) {
		return trimmed;
	}
	return undefined;
}

/** Resolve the effective auto-revamp mode from the session override and active model profile. */
export function resolveEffectiveRevampMode(
	profileMode: PromptRewriterMode,
	sessionOverride?: PromptRewriterMode,
): PromptRewriterMode {
	return sessionOverride ?? profileMode;
}

const TRIVIAL_CONFIRMATIONS = /^(y|yes|ok|okay|sure|continue|go|go ahead|do it|proceed|thanks|thank you|nope|no|cancel|stop)\b[.!?]*$/i;
const MULTI_STEP_SIGNALS = /\b(implement|build|refactor|rework|redesign|add|fix|create|migrate|optimize|debug|investigate|compare|test|document|plan|architect|split|parallel|update)\b/i;

/** Determine whether a user prompt should automatically trigger the fast rewriter pass. */
export function shouldAutoRevampPrompt(
	prompt: string,
	mode: "off" | "manual" | "complex" | "always",
	minChars: number,
): boolean {
	const trimmed = prompt.trim();
	if (trimmed.length === 0 || trimmed.startsWith("/")) return false;
	if (mode === "off" || mode === "manual") return false;
	if (TRIVIAL_CONFIRMATIONS.test(trimmed)) return false;
	if (mode === "always") return true;
	// mode === "complex": trigger on substantive or multi-step prompts, skip quick one-liners
	if (trimmed.length >= minChars) return true;
	const hasMultipleClauses = /[\n;]|(\band\b|\bthen\b|\balso\b)/i.test(trimmed);
	return hasMultipleClauses && MULTI_STEP_SIGNALS.test(trimmed);
}

/** Classify whether a prompt that skipped auto-revamp is a quick latency-sensitive query. */
export function isQuickLatencyPrompt(prompt: string, minChars: number): boolean {
	const trimmed = prompt.trim();
	if (trimmed.length === 0) return false;
	if (TRIVIAL_CONFIRMATIONS.test(trimmed)) return true;
	return trimmed.length < minChars && !MULTI_STEP_SIGNALS.test(trimmed);
}

function resolveRewriterModel(
	targetModel: Model<Api>,
	rewriterModelSpec: string,
	modelRegistry: ModelRegistry,
): Model<Api> {
	if (!rewriterModelSpec || rewriterModelSpec === "inherit") {
		return targetModel;
	}
	const slash = rewriterModelSpec.indexOf("/");
	if (slash > 0) {
		const provider = rewriterModelSpec.slice(0, slash);
		const id = rewriterModelSpec.slice(slash + 1);
		const found = modelRegistry.find(provider, id);
		if (found && modelRegistry.hasConfiguredAuth(found)) {
			return found;
		}
	}
	return targetModel;
}

function extractAssistantText(content: Array<{ type: string; text?: string }>): string {
	return content
		.filter((block) => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text as string)
		.join("\n")
		.trim();
}

function stripJsonCodeFence(raw: string): string {
	const trimmed = raw.trim();
	const fenced = trimmed.match(/^```(?:json)?\s*([\s\S]*?)\s*```$/i);
	if (fenced) return fenced[1].trim();
	const firstBrace = trimmed.indexOf("{");
	const lastBrace = trimmed.lastIndexOf("}");
	if (firstBrace >= 0 && lastBrace > firstBrace) {
		return trimmed.slice(firstBrace, lastBrace + 1);
	}
	return trimmed;
}

function normalizeEffort(raw: unknown, fallback: EffortLevel): EffortLevel {
	if (
		raw === "off" ||
		raw === "minimal" ||
		raw === "low" ||
		raw === "medium" ||
		raw === "high" ||
		raw === "xhigh" ||
		raw === "max"
	) {
		return raw;
	}
	return fallback;
}

function normalizeRole(raw: unknown): RevampDecomposedStep["role"] {
	if (raw === "plan_codebase" || raw === "research" || raw === "worker" || raw === "validator") {
		return raw;
	}
	if (raw === "explorer") return "plan_codebase";
	return "worker";
}

function normalizeTaskType(raw: unknown): RevampTaskType {
	if (
		raw === "quick_query" ||
		raw === "structured_output" ||
		raw === "agentic_multi_step" ||
		raw === "complex_reasoning"
	) {
		return raw;
	}
	return "agentic_multi_step";
}

/** Parse and validate JSON output from the Prompt Rewriter model, clamping efforts to targetModel. */
export function parseRevampedPromptSpec(
	rawText: string,
	originalPrompt: string,
	targetModel: Model<Api>,
	promptSet: string,
	fallbackEffort: EffortLevel,
): RevampedPromptSpec {
	const cleaned = stripJsonCodeFence(rawText);
	const parsed = JSON.parse(cleaned) as Record<string, unknown>;

	const rawEffort = normalizeEffort(parsed.recommendedEffort, fallbackEffort);
	const clampedEffort = clampEffortForModel(targetModel, rawEffort) ?? "off";

	const fewShotExamples: RevampFewShotExample[] = Array.isArray(parsed.fewShotExamples)
		? parsed.fewShotExamples
				.filter(
					(entry): entry is Record<string, unknown> =>
						typeof entry === "object" && entry !== null && typeof (entry as Record<string, unknown>).input === "string" && typeof (entry as Record<string, unknown>).output === "string",
				)
				.slice(0, 3)
				.map((entry) => ({
					input: String(entry.input).trim(),
					output: String(entry.output).trim(),
				}))
		: [];

	const decomposedSteps: RevampDecomposedStep[] = Array.isArray(parsed.decomposedSteps)
		? parsed.decomposedSteps
				.filter((entry): entry is Record<string, unknown> => typeof entry === "object" && entry !== null)
				.slice(0, 8)
				.map((entry, idx) => {
					const stepEffort = clampEffortForModel(
						targetModel,
						normalizeEffort(entry.effort, clampedEffort),
					) ?? "off";
					return {
						id: typeof entry.id === "string" && entry.id.trim() ? entry.id.trim() : `step-${idx + 1}`,
						role: normalizeRole(entry.role),
						goal: typeof entry.goal === "string" ? entry.goal.trim() : `Step ${idx + 1}`,
						detail: typeof entry.detail === "string" ? entry.detail.trim() : "",
						tools: Array.isArray(entry.tools) ? entry.tools.filter((t): t is string => typeof t === "string") : [],
						paths: Array.isArray(entry.paths) ? entry.paths.filter((p): p is string => typeof p === "string") : [],
						effort: stepEffort,
						plan: typeof entry.plan === "string" ? entry.plan.trim() : "",
						expected: typeof entry.expected === "string" ? entry.expected.trim() : "",
						verifyCommand:
							typeof entry.verifyCommand === "string" && entry.verifyCommand.trim()
								? entry.verifyCommand.trim()
								: undefined,
						dependsOn: Array.isArray(entry.dependsOn)
							? entry.dependsOn.filter((d): d is string => typeof d === "string")
							: [],
					};
				})
		: [];

	const systemAddendum =
		typeof parsed.systemAddendum === "string" ? parsed.systemAddendum.trim() : "";
	const revampedUserPrompt =
		typeof parsed.revampedUserPrompt === "string" && parsed.revampedUserPrompt.trim()
			? parsed.revampedUserPrompt.trim()
			: originalPrompt;

	return {
		taskType: normalizeTaskType(parsed.taskType),
		recommendedEffort: clampedEffort,
		systemAddendum,
		fewShotExamples,
		decomposedSteps,
		revampedUserPrompt,
		targetModelId: targetModel.id,
		promptSet,
	};
}

export interface RunPromptRewriterOptions {
	prompt: string;
	targetModel: Model<Api>;
	modelRegistry: ModelRegistry;
	cwd: string;
	promptSetOverride?: string;
	targetRole?: string;
	availableTools?: readonly string[];
	extraContext?: string;
	signal?: AbortSignal;
}

/** Run the fast low-effort Prompt Rewriter completion and return a validated RevampedPromptSpec. */
export async function runPromptRewriter(options: RunPromptRewriterOptions): Promise<RevampedPromptSpec> {
	const profile = resolveModelProfile(options.targetModel, options.cwd);
	const promptSet = resolvePromptSetName({
		cwd: options.cwd,
		model: options.targetModel,
		promptSetOverride: options.promptSetOverride,
	});
	const loaded = await loadOrchRolePromptDetailed("prompt_rewriter", {
		cwd: options.cwd,
		model: options.targetModel,
		promptSetOverride: promptSet,
	});

	const rewriterBase = resolveRewriterModel(
		options.targetModel,
		profile.promptRewriter.rewriterModel,
		options.modelRegistry,
	);
	const rewriterProfile = resolveModelProfile(rewriterBase, options.cwd);
	const rewriterEffort = clampEffortForModel(rewriterBase, profile.promptRewriter.rewriterEffort);
	const rewriterModel = projectProfileSamplingOntoModel(rewriterBase, rewriterProfile, rewriterEffort);

	const userLines = [
		`Target model: ${options.targetModel.provider}/${options.targetModel.id} (promptSet: ${promptSet})`,
		`Target role: ${options.targetRole ?? "orchestrator"}`,
		`Include few-shot examples: ${profile.promptRewriter.includeFewShot ? "yes" : "only if strict format required"}`,
		`Decompose into short micro-tasks: ${profile.promptRewriter.decomposeSteps ? "yes (1-5 tool calls each, richly detailed)" : "only if multi-step"}`,
	];
	if (options.availableTools && options.availableTools.length > 0) {
		userLines.push(`Available tools: ${options.availableTools.join(", ")}`);
	}
	if (options.extraContext?.trim()) {
		userLines.push("", "Additional context:", options.extraContext.trim());
	}
	userLines.push("", "Raw prompt to revamp:", options.prompt.trim());

	const context: Context = {
		systemPrompt: loaded.content,
		messages: [
			{
				role: "user",
				content: userLines.join("\n"),
				timestamp: Date.now(),
			},
		],
	};

	const timeoutSignal = AbortSignal.timeout(12_000);
	const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal;

	const stream = options.modelRegistry.streamSimple(rewriterModel, context, {
		...(rewriterEffort && rewriterEffort !== "off"
			? { reasoning: rewriterEffort as Exclude<ThinkingLevel, "off"> }
			: {}),
		maxTokens: 1024,
		signal,
	});
	const response = await stream.result();
	const rawText = extractAssistantText(response.content);

	return parseRevampedPromptSpec(
		rawText,
		options.prompt,
		options.targetModel,
		promptSet,
		profile.effortPolicy.standard,
	);
}

/** Render a RevampedPromptSpec into a clean system-prompt addendum for the active turn. */
export function formatRevampedSystemInjection(spec: RevampedPromptSpec): string {
	const sections: string[] = [
		`# Self-Prepared Execution Blueprint (${spec.targetModelId} · effort=${spec.recommendedEffort} · ${spec.taskType})`,
	];

	if (spec.systemAddendum) {
		sections.push("## Task, Format & Constraints", spec.systemAddendum);
	}

	if (spec.revampedUserPrompt) {
		sections.push("## Clarified Goal", spec.revampedUserPrompt);
	}

	if (spec.decomposedSteps.length > 0) {
		const stepLines = spec.decomposedSteps.map((step) => {
			const deps = step.dependsOn.length > 0 ? ` [after: ${step.dependsOn.join(", ")}]` : "";
			const paths = step.paths.length > 0 ? ` | paths: ${step.paths.join(", ")}` : "";
			const tools = step.tools.length > 0 ? ` | tools: ${step.tools.join(", ")}` : "";
			const verify = step.verifyCommand ? ` | verify: \`${step.verifyCommand}\`` : "";
			return [
				`- **${step.id}** (${step.role} · effort=${step.effort}${deps}): **${step.goal}**${paths}${tools}${verify}`,
				step.detail ? `  - Brief: ${step.detail}` : undefined,
				step.plan ? `  - Plan: ${step.plan}` : undefined,
				step.expected ? `  - Expected: ${step.expected}` : undefined,
			]
				.filter(Boolean)
				.join("\n");
		});
		sections.push(
			"## Pre-Decomposed Short Tasks (Ready to Dispatch via `agent_spawn`)",
			"Dispatch independent steps concurrently; pass each step's detailed brief, `paths`, `plan`, `expected`, and `verifyCommand` to its agent.",
			stepLines.join("\n"),
		);
	}

	if (spec.fewShotExamples.length > 0) {
		const exLines = spec.fewShotExamples.map(
			(ex, i) => `### Example ${i + 1}\nInput: ${ex.input}\nOutput:\n${ex.output}`,
		);
		sections.push("## Few-Shot Format Examples", exLines.join("\n\n"));
	}

	return sections.join("\n\n");
}

function summarizeSpecForNotice(spec: RevampedPromptSpec): string {
	const stepSummary =
		spec.decomposedSteps.length > 0
			? `\nSteps (${spec.decomposedSteps.length}):\n${spec.decomposedSteps
					.map((s) => `  • [${s.role}/${s.effort}] ${s.goal}`)
					.join("\n")}`
			: "";
	return [
		`Prompt revamped for ${spec.targetModelId} (${spec.taskType} · effort=${spec.recommendedEffort})`,
		`Prompt: ${spec.revampedUserPrompt}`,
		stepSummary,
	]
		.filter(Boolean)
		.join("\n");
}

export function registerPromptRewriter(pi: ExtensionAPI, state: OrchRuntimeState): void {
	let savedThinkingLevel: ThinkingLevel | undefined;

	// Restore session thinking level after a dynamically adjusted turn completes.
	pi.on("turn_end", async () => {
		if (savedThinkingLevel !== undefined) {
			const toRestore = savedThinkingLevel;
			savedThinkingLevel = undefined;
			pi.setThinkingLevel(toRestore);
		}
	});

	// Automatic per-turn self-preparation & dynamic effort selection for user prompts.
	pi.on("before_agent_start", async (event, ctx) => {
		if (event.messageType !== "user") return;
		const model = ctx.model;
		if (!model) return;

		const profile = resolveModelProfile(model, ctx.cwd);
		const effectiveMode = resolveEffectiveRevampMode(profile.promptRewriter.mode, state.revampModeOverride);
		const prompt = event.prompt;

		// Fast path for trivial/latency-sensitive prompts: drop to quick effort (`low`) with zero extra LLM call.
		if (
			effectiveMode !== "off" &&
			effectiveMode !== "manual" &&
			isQuickLatencyPrompt(prompt, profile.promptRewriter.minPromptCharsForAuto)
		) {
			const quickEffort = clampEffortForModel(model, profile.effortPolicy.quick);
			if (quickEffort && quickEffort !== pi.getThinkingLevel()) {
				savedThinkingLevel = pi.getThinkingLevel();
				pi.setThinkingLevel(quickEffort as ThinkingLevel);
			}
			return;
		}

		if (
			!shouldAutoRevampPrompt(
				prompt,
				effectiveMode,
				profile.promptRewriter.minPromptCharsForAuto,
			)
		) {
			return;
		}

		try {
			if (ctx.hasUI) {
				ctx.ui.setWorkingMessage("Revamping prompt (low effort)…");
			}
			const spec = await runPromptRewriter({
				prompt,
				targetModel: model,
				modelRegistry: ctx.modelRegistry,
				cwd: ctx.cwd,
				promptSetOverride: state.promptSetOverride,
				availableTools: pi.getActiveTools(),
				signal: ctx.signal,
			});

			// Apply per-request reasoning effort for this turn (restored on turn_end).
			if (spec.recommendedEffort && spec.recommendedEffort !== pi.getThinkingLevel()) {
				savedThinkingLevel = pi.getThinkingLevel();
				pi.setThinkingLevel(spec.recommendedEffort as ThinkingLevel);
			}

			state.lastRevampSummary = `${spec.taskType} · ${spec.recommendedEffort} · ${spec.decomposedSteps.length} steps`;

			return {
				systemPrompt: `${event.systemPrompt}\n\n${formatRevampedSystemInjection(spec)}`,
			};
		} catch {
			// Auto-revamp is strictly best-effort; never block or fail the user's turn.
			return;
		} finally {
			if (ctx.hasUI) {
				ctx.ui.setWorkingMessage();
			}
		}
	});

	// Tool for the orchestrator to self-prepare a model-tailored brief before spawning dynamic short-task agents.
	pi.registerTool({
		name: ORCH_REVAMP_TOOL_NAME,
		label: "Revamp Prompt",
		description:
			"Prepare a model-optimized prompt and short-task decomposition (task, constraints, few-shot examples, tools, per-request effort, <plan>/<expected>) for a target model such as nemochonk-nano-95b before spawning dynamic agents.",
		promptSnippet:
			"Self-prepare a crisp, richly detailed short-task prompt and step breakdown tailored to a target model's prompting profile.",
		parameters: Type.Object({
			prompt: Type.String({ description: "Raw task or user goal to optimize and decompose into short detailed tasks." }),
			targetRole: Type.Optional(
				Type.String({ description: "Target role (orchestrator, worker, validator, plan_codebase, research)." }),
			),
			targetModel: Type.Optional(
				Type.String({ description: "Optional provider/model reference (defaults to current session model)." }),
			),
			extraContext: Type.Optional(
				Type.String({ description: "Relevant file paths, constraints, or user preferences to preserve." }),
			),
		}),
		executionMode: "parallel",
		async execute(_toolCallId, params, signal, _onUpdate, ctx) {
			let targetModel = ctx.model;
			if (params.targetModel) {
				const slash = params.targetModel.indexOf("/");
				if (slash > 0) {
					targetModel =
						ctx.modelRegistry.find(params.targetModel.slice(0, slash), params.targetModel.slice(slash + 1)) ??
						targetModel;
				}
			}
			if (!targetModel) {
				return {
					content: [{ type: "text", text: "No active or target model available for prompt revamping." }],
					details: {},
				};
			}

			const spec = await runPromptRewriter({
				prompt: params.prompt,
				targetModel,
				modelRegistry: ctx.modelRegistry,
				cwd: ctx.cwd,
				promptSetOverride: state.promptSetOverride,
				targetRole: params.targetRole,
				extraContext: params.extraContext,
				signal,
			});

			return {
				content: [{ type: "text", text: JSON.stringify(spec, null, 2) }],
				details: { spec },
			};
		},
	});

	// Interactive /revamp command: switch session auto-revamp mode OR revamp a one-off prompt.
	pi.registerCommand("revamp", {
		description:
			"Switch session auto-revamp mode (auto|complex|always|manual|off) or revamp a prompt for the active model",
		getArgumentCompletions: (prefix) => {
			const lower = prefix.toLowerCase();
			const matches = REVAMP_MODE_CHOICES.filter((m) => m.startsWith(lower)).map((m) => ({
				value: m,
				label: m,
			}));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const raw = args.trim();
			const profile = resolveModelProfile(ctx.model, ctx.cwd);
			const profileMode = profile.promptRewriter.mode;
			const activeMode = resolveEffectiveRevampMode(profileMode, state.revampModeOverride);

			const applyMode = (choice: RevampModeChoice): void => {
				if (choice === "auto") {
					state.revampModeOverride = undefined;
					const msg = `Auto-revamp mode reset to profile default ("${profileMode}") for subsequent prompts.`;
					if (ctx.hasUI) ctx.ui.notify(msg, "info");
					else process.stdout.write(`${msg}\n`);
					return;
				}
				state.revampModeOverride = choice;
				const desc =
					choice === "off"
						? "disabled"
						: choice === "manual"
							? "manual only (/revamp <prompt> and orch_revamp_prompt tool)"
							: choice === "always"
								? "every non-trivial prompt auto-revamped"
								: "complex/multi-step prompts auto-revamped; quick prompts use low effort";
				const msg = `Auto-revamp mode set to "${choice}" (${desc}) for subsequent prompts.`;
				if (ctx.hasUI) ctx.ui.notify(msg, "info");
				else process.stdout.write(`${msg}\n`);
			};

			// 1. No args -> show active mode and interactive mode picker.
			if (!raw) {
				if (!ctx.hasUI) {
					process.stdout.write(
						`Auto-revamp mode: ${activeMode} (override: ${state.revampModeOverride ?? "auto"}, profile default: ${profileMode})\nUsage: /revamp [auto|complex|always|manual|off|<prompt>]\n`,
					);
					return;
				}
				const options = [
					`auto (profile default: ${profileMode})${state.revampModeOverride === undefined ? " (active)" : ""}`,
					`complex — auto-revamp complex/multi-step prompts, low effort on quick${state.revampModeOverride === "complex" ? " (active)" : ""}`,
					`always — auto-revamp every non-trivial prompt${state.revampModeOverride === "always" ? " (active)" : ""}`,
					`manual — only when running /revamp <prompt> or tool${state.revampModeOverride === "manual" ? " (active)" : ""}`,
					`off — disable auto-revamp & automatic effort switching${state.revampModeOverride === "off" ? " (active)" : ""}`,
				];
				const picked = await ctx.ui.select(
					`Auto-revamp mode (active: ${activeMode}${state.revampModeOverride ? ", session override" : ", from profile"})`,
					options,
				);
				if (!picked) return;
				const modeToken = parseRevampModeArg(picked.split(/\s+/)[0] ?? "");
				if (modeToken) applyMode(modeToken);
				return;
			}

			// 2. Single mode keyword -> switch session mode for subsequent prompts.
			const modeArg = parseRevampModeArg(raw);
			if (modeArg !== undefined) {
				applyMode(modeArg);
				return;
			}

			// 3. Free-text prompt -> preview and optionally run revamped prompt.
			if (!ctx.model) {
				ctx.ui.notify("No active model selected.", "warning");
				return;
			}

			ctx.ui.notify(`Revamping prompt for ${ctx.model.id} (low effort)...`, "info");
			try {
				const spec = await runPromptRewriter({
					prompt: raw,
					targetModel: ctx.model,
					modelRegistry: ctx.modelRegistry,
					cwd: ctx.cwd,
					promptSetOverride: state.promptSetOverride,
					availableTools: pi.getActiveTools(),
				});

				if (!ctx.hasUI) {
					process.stdout.write(`${JSON.stringify(spec, null, 2)}\n`);
					return;
				}

				const summary = summarizeSpecForNotice(spec);
				const choice = await ctx.ui.select(summary, [
					`Run now (effort: ${spec.recommendedEffort})`,
					"Copy revamped prompt to editor",
					"Cancel",
				]);

				if (choice?.startsWith("Run now")) {
					savedThinkingLevel = pi.getThinkingLevel();
					if (spec.recommendedEffort) {
						pi.setThinkingLevel(spec.recommendedEffort as ThinkingLevel);
					}
					pi.sendUserMessage(
						`${spec.revampedUserPrompt}\n\n${formatRevampedSystemInjection(spec)}`,
					);
				} else if (choice === "Copy revamped prompt to editor") {
					ctx.ui.setEditorText(spec.revampedUserPrompt);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				ctx.ui.notify(`Prompt revamp failed: ${message}`, "error");
			}
		},
	});

	// Interactive /prompt-set command to view or switch active prompt set.
	pi.registerCommand("prompt-set", {
		description: "Select or inspect the active model orchestration prompt set from ~/.pi/agent/prompts/",
		getArgumentCompletions: (prefix) => {
			const sets = ["auto", ...listAvailablePromptSets()];
			const matches = sets.filter((s) => s.startsWith(prefix)).map((s) => ({ value: s, label: s }));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const available = listAvailablePromptSets(ctx.cwd);
			const requested = args.trim();
			const activeEffective = resolvePromptSetName({
				cwd: ctx.cwd,
				model: ctx.model,
				promptSetOverride: state.promptSetOverride,
			});

			if (!requested) {
				if (!ctx.hasUI) {
					process.stdout.write(`Active prompt set: ${activeEffective} (override: ${state.promptSetOverride ?? "auto"})\nAvailable: ${available.join(", ")}\n`);
					return;
				}
				const options = [
					`auto (current model resolves to "${resolvePromptSetName({ cwd: ctx.cwd, model: ctx.model })}")`,
					...available.map((name) => (name === activeEffective ? `${name} (active)` : name)),
				];
				const picked = await ctx.ui.select("Select orchestration prompt set (~/.pi/agent/prompts/)", options);
				if (!picked) return;
				if (picked.startsWith("auto")) {
					state.promptSetOverride = undefined;
					ctx.ui.notify(`Prompt set reset to auto (${resolvePromptSetName({ cwd: ctx.cwd, model: ctx.model })}).`, "info");
					return;
				}
				const chosenName = picked.replace(/ \(active\)$/, "");
				state.promptSetOverride = chosenName;
				ctx.ui.notify(`Active prompt set switched to "${chosenName}".`, "info");
				return;
			}

			if (requested === "auto") {
				state.promptSetOverride = undefined;
				ctx.ui.notify(`Prompt set reset to auto (${resolvePromptSetName({ cwd: ctx.cwd, model: ctx.model })}).`, "info");
				return;
			}

			if (!available.includes(requested)) {
				ctx.ui.notify(`Unknown prompt set "${requested}". Available: ${available.join(", ")}`, "warning");
				return;
			}

			state.promptSetOverride = requested;
			ctx.ui.notify(`Active prompt set switched to "${requested}".`, "info");
		},
	});
}
