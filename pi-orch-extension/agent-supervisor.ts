/**
 * Orch v2 Non-Blocking Async Actor Supervisor (`AgentSupervisor`).
 *
 * Replaces blocking sequential delegation with Antigravity-CLI-style reactive
 * multi-agent orchestration:
 * - `agent_spawn` returns immediately (<50ms); the main agent stays talkative
 *   and responsive while sub-agents run concurrently in the background.
 * - Direct inter-agent messaging via `AgentBus` (`main` <-> agents AND direct
 *   peer `agent` <-> `agent`), with generous configurable limits + cycle guards.
 * - Global disjoint file-scope enforcement across all currently active workers
 *   (plus opt-in git worktree isolation).
 * - Deep Schema `<plan>`/`<expected>` micro-task contracts: worker sessions run
 *   with Schema decision hooks enabled, optional deterministic `verifyCommand`
 *   certifies results at zero LLM cost, 1st failure triggers 1 automatic Schema
 *   self-revision pass on the same live worker, and 2nd failure escalates to
 *   `main` + records the ruled-out hypothesis in `.pi/orch/world-model.md`.
 * - Unified model profiles: every sub-agent gets its model's `samplingParams`
 *   (including `min_p`), role-clamped reasoning `effort`, and `~/.pi/agent/prompts/<set>/`
 *   prompt set automatically.
 */
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { Api, Model, TextContent } from "@earendil-works/pi-ai";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createBashToolDefinition,
	createEditToolDefinition,
	createFindToolDefinition,
	createGrepToolDefinition,
	createLsToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	DefaultResourceLoader,
	defineTool,
	type ExtensionAPI,
	type ExtensionContext,
	getAgentDir,
	type ModelRegistry,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

import {
	clampEffortForModel,
	type EffortLevel,
	projectProfileSamplingOntoModel,
	resolveModelProfile,
	resolveRoleEffort,
} from "../pi-chleba-extensions/lib/model-profile-loader.ts";
import { AgentBus, type AgentMail, buildBusLogPath, formatMailDigestForMain } from "./agent-bus.ts";
import { loadOrchConfig, type OrchLoadedConfig, type OrchRoleName } from "./config.ts";
import { emitSubagentPanelEvent } from "./live-panels.ts";
import { createParallelFetchToolDefinition, createParallelSearchToolDefinition, PARALLEL_FETCH_TOOL_NAME, PARALLEL_SEARCH_TOOL_NAME } from "./parallel-tools.ts";
import { loadOrchRolePromptDetailed } from "./prompt-loader.ts";
import { setOrchStatus, setRuntimeTodos, type OrchRuntimeState, type OrchTodoStatus } from "./runtime.ts";
import { createTinyFishToolDefinition, TINYFISH_TOOL_NAME } from "./tinyfish.ts";
import { updateTodoUi } from "./todos.ts";
import { findOverlappingPathPairs } from "./utils.ts";
import { appendWorldModelEntry, formatWorldModelPromptSection, type WorldModelSection } from "./world-model.ts";
import {
	formatProjectConventionsSection,
	loadProjectProfile,
	resolveAutoVerifyCommand,
	scaffoldProjectProfile,
} from "./project-profile.ts";
import {
	commitFeatureWorktree,
	createFeatureWorktree,
	type FeatureWorktreeInfo,
	mergeFeatureBranch,
	removeFeatureWorktree,
} from "./worktrees.ts";

const execFileAsync = promisify(execFile);

export type AsyncAgentRole = "worker" | "validator" | "plan_codebase" | "research" | "smart_friend";

export type AgentActorState = "running" | "waiting_reply" | "idle" | "completed" | "failed" | "aborted";

export interface AgentTaskContract {
	plan: string;
	expected: string;
	verifyCommand?: string;
}

export interface AgentReport {
	status: "success" | "failed" | "blocked";
	actual: string;
	filesTouched: string[];
	checksRun: string[];
	followUps: string[];
}

export interface SpawnAgentSpec {
	role: AsyncAgentRole;
	name?: string;
	task: string;
	plan?: string;
	expected?: string;
	verifyCommand?: string;
	paths?: string[];
	effort?: EffortLevel;
	model?: string;
	promptSet?: string;
}

export interface AgentActorSnapshot {
	id: string;
	role: AsyncAgentRole;
	state: AgentActorState;
	modelId: string;
	provider: string;
	effort: string;
	promptSet: string;
	paths: string[];
	plan: string;
	expected: string;
	elapsedMs: number;
	toolCalls: number;
	attemptCount: number;
	lastTool?: string;
	verified?: boolean;
	peerMessages: number;
}

type AgentSessionInstance = Awaited<ReturnType<typeof createAgentSession>>["session"];

interface AgentActor {
	id: string;
	role: AsyncAgentRole;
	state: AgentActorState;
	/** Effective working directory (either main repo root or isolated git worktree). */
	cwd: string;
	/** Main repository root (always the project root, used for world-model and git merges). */
	rootCwd: string;
	worktree?: FeatureWorktreeInfo;
	model: Model<Api>;
	effort: EffortLevel | undefined;
	promptSet: string;
	paths: string[];
	contract: AgentTaskContract;
	startedAt: number;
	finishedAt?: number;
	toolCalls: number;
	attemptCount: number;
	lastTool?: string;
	lastActual?: string;
	verified?: boolean;
	report?: AgentReport;
	waitingQuestion?: string;
	abortController: AbortController;
	session?: AgentSessionInstance;
	idleCleanupTimer?: ReturnType<typeof setTimeout>;
	turnPromise?: Promise<void>;
	autoReviseWorkers: boolean;
}

const SPAWN_ROLE_NAMES = ["worker", "validator", "plan_codebase", "research", "smart_friend"] as const;
const EFFORT_LEVEL_NAMES = ["off", "low", "medium", "high", "xhigh", "max"] as const;

const ROLE_DEFAULT_TOOLS: Record<AsyncAgentRole, string[]> = {
	worker: ["read", "edit", "write", "bash", "grep", "find", "ls"],
	validator: ["read", "grep", "find", "ls", "bash"],
	plan_codebase: ["read", "grep", "find", "ls"],
	research: ["read", "grep", "find", "ls", TINYFISH_TOOL_NAME, PARALLEL_SEARCH_TOOL_NAME, PARALLEL_FETCH_TOOL_NAME],
	smart_friend: ["read", "grep", "find", "ls", "bash"],
};

const IDLE_ACTOR_TTL_MS = 5 * 60_000;
const VERIFY_COMMAND_TIMEOUT_MS = 90_000;

export const ASYNC_ORCH_TOOL_NAMES = {
	spawn: "agent_spawn",
	message: "agent_message",
	status: "agent_status",
	kill: "agent_kill",
	taskBoard: "task_board",
} as const;

export const ORCH_AGENT_MAIL_CUSTOM_TYPE = "orch-agent-mail";

function slugifyName(raw: string): string {
	const cleaned = raw
		.toLowerCase()
		.replace(/[^a-z0-9_-]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 28);
	return cleaned || "agent";
}

function buildRevisionFollowUp(actor: AgentActor, actual: string): string {
	return [
		"## Schema Self-Revision Required (Attempt 1 Failed)",
		"",
		"Your short task did not satisfy its `<expected>` contract.",
		`**Plan:** ${actor.contract.plan}`,
		`**Expected:** ${actor.contract.expected}`,
		`**Actual:** ${actual.slice(0, 800)}`,
		"",
		"Briefly answer:",
		"1. What assumption in your mental model was wrong?",
		"2. How did actual output contradict `<expected>`?",
		"3. What is your exact corrected edit?",
		"",
		"Then emit `<plan>` + `<expected>`, apply the corrected fix, re-verify, and call `report_result`.",
		"Also record any ruled-out assumption with `world_model_update` so sibling agents avoid repeating it.",
	].join("\n");
}

function extractLastAssistantText(session: AgentSessionInstance): string {
	const messages = session.state.messages;
	for (let i = messages.length - 1; i >= 0; i--) {
		const msg = messages[i];
		if (msg.role === "assistant" && Array.isArray(msg.content)) {
			const text = msg.content
				.filter((c): c is TextContent => c.type === "text")
				.map((c) => c.text)
				.join("\n")
				.trim();
			if (text) return text;
		}
	}
	return "";
}

async function runVerifyCommand(
	command: string,
	cwd: string,
	signal: AbortSignal,
): Promise<{ passed: boolean; output: string }> {
	try {
		const { stdout, stderr } = await execFileAsync("bash", ["-lc", command], {
			cwd,
			timeout: VERIFY_COMMAND_TIMEOUT_MS,
			maxBuffer: 1024 * 1024,
			signal,
		});
		const combined = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n").slice(0, 1200);
		return { passed: true, output: combined || "exit 0" };
	} catch (error) {
		const err = error as { code?: number | string; stdout?: string; stderr?: string; message?: string };
		const combined = [
			err.stdout?.trim(),
			err.stderr?.trim(),
			err.message?.trim(),
		]
			.filter(Boolean)
			.join("\n")
			.slice(0, 1200);
		return {
			passed: false,
			output: `verifyCommand failed (code=${err.code ?? "err"}): ${combined}`,
		};
	}
}

export class AgentSupervisor {
	private readonly actors = new Map<string, AgentActor>();
	private readonly bus: AgentBus;
	private counter = 0;
	private disposed = false;
	private readonly onActivityChange?: () => void;
	private schemaVerifiedCount = 0;
	private schemaFailedCount = 0;
	private mergeQueue: Promise<void> = Promise.resolve();
	private uiCtx?: ExtensionContext;

	constructor(
		private readonly pi: ExtensionAPI,
		private readonly state: OrchRuntimeState,
		options: {
			cwd: string;
			maxPeerMessagesPerAgent?: number;
			wakeupCoalesceMs?: number;
			onActivityChange?: () => void;
		},
	) {
		this.onActivityChange = options.onActivityChange;
		this.bus = new AgentBus({
			maxPeerMessagesPerAgent: options.maxPeerMessagesPerAgent ?? 12,
			wakeupCoalesceMs: options.wakeupCoalesceMs ?? 350,
			logFilePath: buildBusLogPath(options.cwd, state.bootId),
			onWakeMain: (envelopes, urgent) => {
				const content = formatMailDigestForMain(envelopes);
				this.pi.sendMessage(
					{
						customType: ORCH_AGENT_MAIL_CUSTOM_TYPE,
						content,
						display: false,
						details: { envelopes },
					},
					{
						triggerTurn: true,
						deliverAs: urgent ? "steer" : "followUp",
					},
				);
			},
			onDeliverToAgent: async (envelope) => this.deliverMailToActor(envelope),
			onMailLogged: (envelope) => {
				if (envelope.from !== "main" && envelope.to !== "main") {
					emitSubagentPanelEvent({
						type: "tool",
						id: envelope.from,
						line: `mail -> ${envelope.to}: ${envelope.body.replace(/\s+/g, " ").trim().slice(0, 60)}`,
						at: envelope.timestamp,
					});
				}
			},
		});
	}

	/** Keep latest ExtensionContext so background completions can refresh the todo widget live. */
	bindUiContext(ctx: ExtensionContext): void {
		this.uiCtx = ctx;
	}

	private syncSpawnedAgentTodo(actor: AgentActor): void {
		const prefix = `[${actor.id}] `;
		const existing = this.state.todos.find((t) => t.content.startsWith(prefix));
		const summary = actor.contract.plan.replace(/\s+/g, " ").trim().slice(0, 72);
		if (existing) {
			existing.status = "in_progress";
			existing.content = `${prefix}${summary}`;
		} else {
			this.state.todos.push({
				id: `agent-${actor.id}`,
				content: `${prefix}${summary}`,
				status: "in_progress",
			});
		}
		if (this.uiCtx) {
			updateTodoUi(this.uiCtx, this.state.todos);
		}
	}

	private syncCompletedAgentTodo(actor: AgentActor, passed: boolean): void {
		const prefix = `[${actor.id}] `;
		const existing = this.state.todos.find((t) => t.content.startsWith(prefix));
		if (!existing) return;
		if (passed) {
			existing.status = "completed";
		} else if (!existing.content.endsWith("(failed)")) {
			existing.content = `${existing.content} (failed)`;
			existing.status = "completed";
		}
		if (this.uiCtx) {
			updateTodoUi(this.uiCtx, this.state.todos);
		}
	}

	getBus(): AgentBus {
		return this.bus;
	}

	getActiveCount(): number {
		let count = 0;
		for (const actor of this.actors.values()) {
			if (actor.state === "running" || actor.state === "waiting_reply") {
				count += 1;
			}
		}
		return count;
	}

	getSchemaStats(): { verified: number; failed: number } {
		return { verified: this.schemaVerifiedCount, failed: this.schemaFailedCount };
	}

	listSnapshots(): AgentActorSnapshot[] {
		const now = Date.now();
		return [...this.actors.values()].map((actor) => ({
			id: actor.id,
			role: actor.role,
			state: actor.state,
			modelId: actor.model.id,
			provider: actor.model.provider,
			effort: actor.effort ?? "off",
			promptSet: actor.promptSet,
			paths: [...actor.paths],
			plan: actor.contract.plan,
			expected: actor.contract.expected,
			elapsedMs: (actor.finishedAt ?? now) - actor.startedAt,
			toolCalls: actor.toolCalls,
			attemptCount: actor.attemptCount,
			lastTool: actor.lastTool,
			verified: actor.verified,
			peerMessages: this.bus.getPeerCount(actor.id),
		}));
	}

	/**
	 * Validate and launch one or more sub-agents asynchronously.
	 * Enforces global active-worker path disjointness and concurrency cap before spawning any actor.
	 */
	async spawnMany(
		specs: SpawnAgentSpec[],
		ctx: Pick<ExtensionContext, "cwd" | "model" | "modelRegistry">,
		configState: OrchLoadedConfig,
	): Promise<AgentActorSnapshot[]> {
		if (this.disposed) {
			throw new Error("AgentSupervisor is shut down.");
		}
		if (specs.length === 0) {
			throw new Error("agent_spawn requires at least one agent specification.");
		}

		// 1. Validate concurrency cap for workers
		const activeWorkers = [...this.actors.values()].filter(
			(a) => a.role === "worker" && (a.state === "running" || a.state === "waiting_reply"),
		);
		const newWorkers = specs.filter((s) => s.role === "worker");
		const maxWorkers = configState.merged.maxParallelWorkers;
		if (activeWorkers.length + newWorkers.length > maxWorkers) {
			throw new Error(
				`Cannot spawn ${newWorkers.length} worker(s): ${activeWorkers.length} already active and maxParallelWorkers=${maxWorkers}.`,
			);
		}

		// 2. Global disjoint file-scope check across ALL active workers + new workers (unless worktree isolation)
		const projectProfile = loadProjectProfile(ctx.cwd);
		const effectiveIsolation = projectProfile.workerIsolation ?? configState.merged.workerIsolation;
		if (effectiveIsolation !== "worktree" && newWorkers.length > 0) {
			const scopeSets: string[][] = [];
			const scopeLabels: string[] = [];
			for (const active of activeWorkers) {
				if (active.paths.length > 0) {
					scopeSets.push(active.paths);
					scopeLabels.push(`active:${active.id}`);
				}
			}
			for (let i = 0; i < newWorkers.length; i++) {
				const w = newWorkers[i];
				if (w.paths && w.paths.length > 0) {
					scopeSets.push(w.paths);
					scopeLabels.push(`new:${w.name ?? `worker-${i}`}`);
				}
			}
			const overlaps = findOverlappingPathPairs(scopeSets);
			if (overlaps.length > 0) {
				const msg = overlaps
					.map(
						(pair) =>
							`paths overlap between ${scopeLabels[pair.a]} and ${scopeLabels[pair.b]} at ${pair.paths.map((p) => `"${p}"`).join(", ")}`,
					)
					.join("; ");
				throw new Error(`Disjoint file scope violation: ${msg}. Sequence overlapping edits or split scopes.`);
			}
		}

		// 3. Resolve models, profiles, and spawn all actors immediately (non-blocking)
		const snapshots: AgentActorSnapshot[] = [];
		for (const spec of specs) {
			const actor = await this.createAndStartActor(spec, ctx, configState);
			snapshots.push(this.toSnapshot(actor));
		}
		this.onActivityChange?.();
		return snapshots;
	}

	/** Send a direct message from `main` to a running, waiting, or idle agent. */
	async sendFromMain(
		to: string,
		body: string,
		mode: "steer" | "followUp" = "followUp",
	): Promise<{ ok: boolean; reason?: string }> {
		return this.bus.send({
			from: "main",
			to,
			kind: mode === "steer" ? "steer" : "reply",
			body,
		});
	}

	/** Abort and dispose one agent or `"all"`. */
	async kill(target: string): Promise<string[]> {
		const targets =
			target === "all"
				? [...this.actors.values()]
				: this.actors.has(target)
					? [this.actors.get(target)!]
					: [];
		const killed: string[] = [];
		for (const actor of targets) {
			if (actor.idleCleanupTimer) {
				clearTimeout(actor.idleCleanupTimer);
				actor.idleCleanupTimer = undefined;
			}
			actor.abortController.abort();
			actor.state = "aborted";
			actor.finishedAt = Date.now();
			try {
				await actor.session?.abort();
			} catch {
				// ignore abort errors
			}
			try {
				actor.session?.dispose();
			} catch {
				// ignore dispose errors
			}
			actor.session = undefined;
			if (actor.worktree) {
				await removeFeatureWorktree({ root: actor.rootCwd, worktreePath: actor.worktree.worktreePath });
				actor.worktree = undefined;
			}
			emitSubagentPanelEvent({
				type: "run_status",
				id: actor.id,
				status: "aborted",
				at: Date.now(),
			});
			this.actors.delete(actor.id);
			killed.push(actor.id);
		}
		this.onActivityChange?.();
		return killed;
	}

	async dispose(): Promise<void> {
		this.disposed = true;
		this.bus.dispose();
		await this.kill("all");
	}

	private toSnapshot(actor: AgentActor): AgentActorSnapshot {
		return {
			id: actor.id,
			role: actor.role,
			state: actor.state,
			modelId: actor.model.id,
			provider: actor.model.provider,
			effort: actor.effort ?? "off",
			promptSet: actor.promptSet,
			paths: [...actor.paths],
			plan: actor.contract.plan,
			expected: actor.contract.expected,
			elapsedMs: (actor.finishedAt ?? Date.now()) - actor.startedAt,
			toolCalls: actor.toolCalls,
			attemptCount: actor.attemptCount,
			lastTool: actor.lastTool,
			verified: actor.verified,
			peerMessages: this.bus.getPeerCount(actor.id),
		};
	}

	private resolveModelForSpec(
		spec: SpawnAgentSpec,
		ctx: Pick<ExtensionContext, "model" | "modelRegistry">,
		configState: OrchLoadedConfig,
	): Model<Api> {
		// 1. Explicit provider/model override on spawn
		if (spec.model) {
			const slash = spec.model.indexOf("/");
			if (slash > 0) {
				const found = ctx.modelRegistry.find(spec.model.slice(0, slash), spec.model.slice(slash + 1));
				if (found && ctx.modelRegistry.hasConfiguredAuth(found)) return found;
			}
		}

		// 2. Role config from orch/config.json (unless "inherit")
		const roleCfg = configState.merged.roles[spec.role as OrchRoleName];
		if (roleCfg && roleCfg.provider !== "inherit" && roleCfg.model !== "inherit") {
			const found = ctx.modelRegistry.find(roleCfg.provider, roleCfg.model);
			if (found && ctx.modelRegistry.hasConfiguredAuth(found)) return found;
		}

		// 3. Inherit active main session model
		if (ctx.model) return ctx.model;

		// 4. First available authenticated model
		const available = ctx.modelRegistry.getAvailable();
		if (available.length > 0) return available[0];

		throw new Error(`No available authenticated model found for Orch role "${spec.role}".`);
	}

	private allocateActorId(role: AsyncAgentRole, requestedName?: string): string {
		const base = slugifyName(requestedName || role.replace("_", "-"));
		if (!this.actors.has(base)) return base;
		let n = ++this.counter;
		while (this.actors.has(`${base}-${n}`)) {
			n = ++this.counter;
		}
		return `${base}-${n}`;
	}

	private async createAndStartActor(
		spec: SpawnAgentSpec,
		ctx: Pick<ExtensionContext, "cwd" | "model" | "modelRegistry">,
		configState: OrchLoadedConfig,
	): Promise<AgentActor> {
		const baseModel = this.resolveModelForSpec(spec, ctx, configState);
		const profile = resolveModelProfile(baseModel, ctx.cwd);
		const projectProfile = loadProjectProfile(ctx.cwd);
		const effectiveIsolation = projectProfile.workerIsolation ?? configState.merged.workerIsolation;
		const requestedEffort = spec.effort ?? resolveRoleEffort(profile, spec.role);
		const clampedEffort = clampEffortForModel(baseModel, requestedEffort);
		const projectedModel = projectProfileSamplingOntoModel(baseModel, profile, clampedEffort);
		const promptSetOverride = spec.promptSet ?? this.state.promptSetOverride ?? projectProfile.promptSet;

		const loadedPrompt = await loadOrchRolePromptDetailed(spec.role, {
			cwd: ctx.cwd,
			model: projectedModel,
			promptSetOverride,
			vars: {
				maxParallelWorkers: configState.merged.maxParallelWorkers,
			},
		});

		const id = this.allocateActorId(spec.role, spec.name);
		let actorCwd = ctx.cwd;
		let worktreeInfo: FeatureWorktreeInfo | undefined;
		if (effectiveIsolation === "worktree" && spec.role === "worker") {
			worktreeInfo = await createFeatureWorktree({
				root: ctx.cwd,
				missionId: this.state.bootId,
				featureId: id,
			});
			actorCwd = worktreeInfo.worktreePath;
		}

		const resolvedVerify =
			spec.role === "worker"
				? resolveAutoVerifyCommand(ctx.cwd, spec.paths ?? [], spec.verifyCommand)
				: spec.verifyCommand?.trim() || undefined;

		const actor: AgentActor = {
			id,
			role: spec.role,
			state: "running",
			cwd: actorCwd,
			rootCwd: ctx.cwd,
			worktree: worktreeInfo,
			model: projectedModel,
			effort: clampedEffort,
			promptSet: loadedPrompt.promptSet,
			paths: spec.paths ?? [],
			contract: {
				plan: spec.plan?.trim() || spec.task.slice(0, 180),
				expected: spec.expected?.trim() || "Task completes cleanly with verified concrete evidence.",
				verifyCommand: resolvedVerify,
			},
			startedAt: Date.now(),
			toolCalls: 0,
			attemptCount: 1,
			abortController: new AbortController(),
			autoReviseWorkers: configState.merged.autoReviseWorkers ?? true,
		};

		const worldModelSection = await formatWorldModelPromptSection(ctx.cwd);
		const projectConventionsSection = formatProjectConventionsSection(ctx.cwd);
		const enableSubagentSchema = spec.role === "worker";

		const settingsManager = SettingsManager.inMemory({
			compaction: { enabled: false },
			...(enableSubagentSchema
				? {
						schemaDecisions: {
							enabled: true,
							requireDeclarations: true,
							escalationThreshold: 2,
						},
					}
				: {}),
		});

		const resourceLoader = new DefaultResourceLoader({
			cwd: actorCwd,
			agentDir: getAgentDir(),
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			systemPromptOverride: (base) =>
				[
					loadedPrompt.content,
					`You are sub-agent "${actor.id}" (role=${actor.role}, model=${actor.model.id}, effort=${actor.effort ?? "off"}${worktreeInfo ? `, worktree=${worktreeInfo.branchName}` : ""}).`,
					projectConventionsSection,
					worldModelSection,
					base,
				]
					.filter(Boolean)
					.join("\n\n"),
		});
		await resourceLoader.reload();

		const customTools = this.buildSubagentTools(actor);
		const { session } = await createAgentSession({
			cwd: actorCwd,
			model: projectedModel,
			modelRegistry: ctx.modelRegistry,
			resourceLoader,
			thinkingLevel: (clampedEffort ?? "off") as ThinkingLevel,
			customTools,
			sessionManager: SessionManager.inMemory(actorCwd),
			settingsManager,
		});

		const activeToolNames = [
			...ROLE_DEFAULT_TOOLS[actor.role],
			"send_message",
			"world_model_update",
			"report_result",
		];
		session.setActiveToolsByName(activeToolNames);
		actor.session = session;

		let lastThinkingEmitAt = 0;
		session.subscribe((event) => {
			if (event.type === "tool_execution_start") {
				actor.toolCalls += 1;
				actor.lastTool = event.toolName;
				emitSubagentPanelEvent({
					type: "tool",
					id: actor.id,
					line: formatCompactToolEvent(event.toolName, event.args),
					at: Date.now(),
				});
			} else if (
				event.type === "message_update" &&
				event.assistantMessageEvent.type === "thinking_delta"
			) {
				const now = Date.now();
				if (now - lastThinkingEmitAt >= 500) {
					lastThinkingEmitAt = now;
					emitSubagentPanelEvent({
						type: "thinking",
						id: actor.id,
						at: now,
					});
				}
			} else if (
				event.type === "message_update" &&
				event.assistantMessageEvent.type === "text_delta"
			) {
				emitSubagentPanelEvent({
					type: "text",
					id: actor.id,
					delta: event.assistantMessageEvent.delta,
					at: Date.now(),
				});
			}
		});

		this.actors.set(actor.id, actor);
		this.syncSpawnedAgentTodo(actor);
		emitSubagentPanelEvent({
			type: "run_start",
			id: actor.id,
			role: actor.role,
			label: `${actor.id} [${actor.model.id}·${actor.effort ?? "off"}]`,
			model: { provider: actor.model.provider, id: actor.model.id },
			thinkingLevel: (actor.effort ?? "off") as ThinkingLevel,
			at: actor.startedAt,
		});
		emitSubagentPanelEvent({
			type: "thinking",
			id: actor.id,
			at: actor.startedAt,
		});

		const initialPrompt = this.buildInitialActorPrompt(actor, spec.task);
		actor.turnPromise = this.runActorTurn(actor, initialPrompt);
		return actor;
	}

	private buildInitialActorPrompt(actor: AgentActor, task: string): string {
		const activeSiblings = [...this.actors.values()]
			.filter((a) => a.id !== actor.id && (a.state === "running" || a.state === "waiting_reply"))
			.map((a) => `- ${a.id} (${a.role}${a.paths.length > 0 ? `, paths: ${a.paths.join(", ")}` : ""})`);

		const lines = [
			`## Assignment (${actor.id} · ${actor.role})`,
			task.trim(),
			"",
			"## Schema Contract",
			`- **Plan:** ${actor.contract.plan}`,
			`- **Expected:** ${actor.contract.expected}`,
		];

		if (actor.contract.verifyCommand) {
			lines.push(`- **Automated Verification Command:** \`${actor.contract.verifyCommand}\``);
		}
		if (actor.paths.length > 0) {
			lines.push(
				"",
				"## Declared File Scope (Strict)",
				"Only create or modify files under these repo-relative paths:",
				...actor.paths.map((p) => `- ${p}`),
				"Never run git add/commit/stash/reset.",
			);
		}
		if (activeSiblings.length > 0) {
			lines.push(
				"",
				"## Active Sibling Agents (Direct Peer Messaging Available via `send_message`)",
				...activeSiblings,
			);
		}

		return lines.join("\n");
	}

	private buildSubagentTools(actor: AgentActor): ToolDefinition[] {
		const bus = this.bus;
		const sendMessageTool = defineTool({
			name: "send_message",
			label: "Send Message",
			description:
				'Send a direct message to "main" (the orchestrator) or to an active sibling agent by its agentId. Use kind="question" to ask main a blocking question and pause mutating edits until answered; use kind="update" to share facts or findings directly with a sibling or main.',
			parameters: Type.Object({
				to: Type.String({ description: 'Recipient: "main" or a sibling agentId (e.g. "worker-1").' }),
				kind: Type.Union([Type.Literal("question"), Type.Literal("update"), Type.Literal("reply")], {
					description: "Message kind: question (wakes recipient immediately), update (factual handoff), or reply.",
				}),
				message: Type.String({ minLength: 1, description: "Concise, concrete message content." }),
			}),
			async execute(_toolCallId, params) {
				if (params.to === "main" && params.kind === "question") {
					actor.state = "waiting_reply";
					actor.waitingQuestion = params.message;
					emitSubagentPanelEvent({
						type: "run_status",
						id: actor.id,
						status: "waiting_reply",
						at: Date.now(),
					});
					emitSubagentPanelEvent({
						type: "tool",
						id: actor.id,
						line: `?main: ${params.message.replace(/\s+/g, " ").trim().slice(0, 60)}`,
						at: Date.now(),
					});
				}
				const result = await bus.send({
					from: actor.id,
					to: params.to,
					kind: params.kind,
					body: params.message,
					metadata: {
						role: actor.role,
						modelId: actor.model.id,
						effort: actor.effort ?? "off",
					},
				});
				if (!result.ok) {
					return {
						content: [{ type: "text", text: `Message not delivered: ${result.reason}` }],
						details: { ok: false, id: result.id, reason: result.reason },
					};
				}
				const extra =
					params.to === "main" && params.kind === "question"
						? " Stop mutating tools now and end your turn so main's answer can resume you."
						: "";
				return {
					content: [{ type: "text", text: `Delivered ${params.kind} (${result.id}) to ${params.to}.${extra}` }],
					details: { ok: true, id: result.id, reason: undefined as string | undefined },
				};
			},
		});

		const worldModelTool = defineTool({
			name: "world_model_update",
			label: "Update World Model",
			description:
				"Record a durable verified fact, active invariant, or ruled-out hypothesis in .pi/orch/world-model.md so sibling agents share verified reality.",
			parameters: Type.Object({
				section: Type.Union(
					[Type.Literal("verified_facts"), Type.Literal("active_invariants"), Type.Literal("ruled_out")],
					{
						description: "Which section of the shared world model to append to.",
					},
				),
				entry: Type.String({ minLength: 1, description: "One concise factual bullet (<= 240 chars)." }),
			}),
			async execute(_toolCallId, params) {
				const res = await appendWorldModelEntry(
					actor.rootCwd,
					params.section as WorldModelSection,
					params.entry,
					actor.id,
				);
				return {
					content: [
						{
							type: "text",
							text: res.added
								? `Recorded in ${params.section} (${res.path}).`
								: `Already present in ${params.section}.`,
						},
					],
					details: res,
				};
			},
		});

		const reportResultTool = defineTool({
			name: "report_result",
			label: "Report Result",
			description:
				"Submit your structured short-task handoff when finished (or blocked). The supervisor uses this to certify against <expected> and notify main.",
			parameters: Type.Object({
				status: Type.Union([Type.Literal("success"), Type.Literal("failed"), Type.Literal("blocked")]),
				actual: Type.String({ description: "Exact observed result (commands run, exit codes, verified output)." }),
				filesTouched: Type.Optional(Type.Array(Type.String())),
				checksRun: Type.Optional(Type.Array(Type.String())),
				followUps: Type.Optional(Type.Array(Type.String())),
			}),
			async execute(_toolCallId, params) {
				actor.report = {
					status: params.status,
					actual: params.actual,
					filesTouched: params.filesTouched ?? [],
					checksRun: params.checksRun ?? [],
					followUps: params.followUps ?? [],
				};
				return {
					content: [{ type: "text", text: `Recorded structured report (${params.status}). You may now end your turn.` }],
					details: { report: actor.report },
				};
			},
		});

		const baseTools: ToolDefinition[] = [
			createReadToolDefinition(actor.cwd) as ToolDefinition,
			createEditToolDefinition(actor.cwd) as ToolDefinition,
			createWriteToolDefinition(actor.cwd) as ToolDefinition,
			createBashToolDefinition(actor.cwd) as ToolDefinition,
			createGrepToolDefinition(actor.cwd) as ToolDefinition,
			createFindToolDefinition(actor.cwd) as ToolDefinition,
			createLsToolDefinition(actor.cwd) as ToolDefinition,
			createTinyFishToolDefinition() as ToolDefinition,
			createParallelSearchToolDefinition() as ToolDefinition,
			createParallelFetchToolDefinition() as ToolDefinition,
			sendMessageTool as ToolDefinition,
			worldModelTool as ToolDefinition,
			reportResultTool as ToolDefinition,
		];

		return baseTools;
	}

	private async deliverMailToActor(envelope: AgentMail): Promise<{ delivered: boolean; reason?: string }> {
		const actor = this.actors.get(envelope.to);
		if (!actor || !actor.session) {
			return { delivered: false, reason: `Agent "${envelope.to}" is not active or has been disposed.` };
		}

		const formatted = `[Message from ${envelope.from} (${envelope.kind})]\n${envelope.body}`;

		if (actor.state === "running") {
			if (envelope.kind === "steer") {
				await actor.session.steer(formatted);
			} else {
				await actor.session.followUp(formatted);
			}
			return { delivered: true };
		}

		if (actor.state === "waiting_reply" || actor.state === "idle") {
			if (actor.idleCleanupTimer) {
				clearTimeout(actor.idleCleanupTimer);
				actor.idleCleanupTimer = undefined;
			}
			actor.state = "running";
			actor.waitingQuestion = undefined;
			actor.finishedAt = undefined;
			emitSubagentPanelEvent({
				type: "run_status",
				id: actor.id,
				status: "running",
				at: Date.now(),
			});
			actor.turnPromise = this.runActorTurn(actor, formatted);
			this.onActivityChange?.();
			return { delivered: true };
		}

		return { delivered: false, reason: `Agent "${envelope.to}" is in terminal state "${actor.state}".` };
	}

	private async runActorTurn(actor: AgentActor, prompt: string): Promise<void> {
		if (!actor.session || actor.abortController.signal.aborted) return;

		try {
			await actor.session.prompt(prompt);
		} catch (error) {
			if (actor.abortController.signal.aborted || this.disposed) {
				return;
			}
			const message = error instanceof Error ? error.message : String(error);
			actor.state = "failed";
			actor.finishedAt = Date.now();
			this.schemaFailedCount += 1;
			emitSubagentPanelEvent({ type: "run_status", id: actor.id, status: "failed", at: actor.finishedAt });
			await this.bus.send({
				from: actor.id,
				to: "main",
				kind: "failed",
				body: `Sub-agent errored: ${message}`,
				metadata: {
					role: actor.role,
					modelId: actor.model.id,
					effort: actor.effort ?? "off",
					elapsedMs: actor.finishedAt - actor.startedAt,
					toolCalls: actor.toolCalls,
					verified: false,
				},
			});
			this.onActivityChange?.();
			return;
		}

		if (actor.abortController.signal.aborted || this.disposed) {
			return;
		}

		// If the agent paused with a blocking question to `main`, keep the session live in waiting_reply!
		if (actor.state === "waiting_reply") {
			this.onActivityChange?.();
			return;
		}

		const finalText = actor.report?.actual || extractLastAssistantText(actor.session) || "(no text output)";
		let passed = actor.report ? actor.report.status === "success" : true;
		let verifyNote = "";

		// Deterministic certify phase (zero LLM tokens)
		if (passed && actor.contract.verifyCommand) {
			emitSubagentPanelEvent({
				type: "tool",
				id: actor.id,
				line: `verify: ${actor.contract.verifyCommand.replace(/\s+/g, " ").trim().slice(0, 60)}`,
				at: Date.now(),
			});
			const check = await runVerifyCommand(actor.contract.verifyCommand, actor.cwd, actor.abortController.signal);
			passed = check.passed;
			verifyNote = `\nVerify (\`${actor.contract.verifyCommand}\`): ${check.passed ? "PASS" : "FAIL"}\n${check.output}`;
		}

		const actualSummaryBase = `${finalText}${verifyNote}`.trim();
		let actualSummary = actualSummaryBase;

		// If worker ran inside an isolated git worktree and passed verify, sequentially
		// commit + merge its branch into the main tree before reporting success.
		if (passed && actor.worktree) {
			const mergeResult = await this.commitAndMergeWorktree(actor);
			if (!mergeResult.ok) {
				passed = false;
				actualSummary = `${actualSummaryBase}\nWorktree merge failed: ${mergeResult.reason}`.trim();
			} else if (mergeResult.note) {
				actualSummary = `${actualSummaryBase}\n${mergeResult.note}`.trim();
			}
		}

		actor.lastActual = actualSummary;
		actor.verified = passed;

		// Mirror top-level micro-task contract verdict into the main session's Schema Decision Timeline
		try {
			this.pi.appendDecision({
				planId: `orch-${actor.id}-a${actor.attemptCount}`,
				label: `agent:${actor.id} (${actor.role})`,
				plan: actor.contract.plan,
				expected: actor.contract.expected,
				actual: actualSummary.slice(0, 600),
				outcome: passed ? "success" : "failure",
				revision: passed
					? undefined
					: actor.attemptCount >= 2
						? `Escalated after ${actor.attemptCount} failed attempts`
						: "Triggering Schema self-revision",
			});
		} catch {
			// Mirroring must never break sub-agent settlement.
		}

		// Schema 1st-failure automatic self-revision on the same warm worker session (skip if worktree conflict)
		if (!passed && actor.role === "worker" && actor.autoReviseWorkers && actor.attemptCount < 2 && !actualSummary.includes("Worktree merge failed:")) {
			actor.attemptCount += 1;
			actor.report = undefined;
			emitSubagentPanelEvent({
				type: "tool",
				id: actor.id,
				line: `schema auto-revision (attempt ${actor.attemptCount})`,
				at: Date.now(),
			});
			await this.runActorTurn(actor, buildRevisionFollowUp(actor, actualSummary));
			return;
		}

		actor.finishedAt = Date.now();
		this.syncCompletedAgentTodo(actor, passed);
		if (passed) {
			this.schemaVerifiedCount += 1;
			// Keep session warm in `idle` pool so main can send fast follow-ups via agent_message
			actor.state = "idle";
			actor.idleCleanupTimer = setTimeout(() => {
				if (actor.state === "idle") {
					actor.state = "completed";
					try {
						actor.session?.dispose();
					} catch {
						// ignore
					}
					actor.session = undefined;
				}
			}, IDLE_ACTOR_TTL_MS);

			emitSubagentPanelEvent({ type: "run_status", id: actor.id, status: "done", at: actor.finishedAt });
			const reportBody = [
				`**Plan:** ${actor.contract.plan}`,
				`**Expected:** ${actor.contract.expected}`,
				`**Actual:** ${actualSummary.slice(0, 2200)}`,
				actor.report?.checksRun.length ? `**Checks:** ${actor.report.checksRun.join(" | ")}` : undefined,
				actor.report?.followUps.length ? `**Follow-ups:** ${actor.report.followUps.join("; ")}` : undefined,
			]
				.filter(Boolean)
				.join("\n");

			await this.bus.send({
				from: actor.id,
				to: "main",
				kind: "completed",
				body: reportBody,
				metadata: {
					role: actor.role,
					modelId: actor.model.id,
					effort: actor.effort ?? "off",
					elapsedMs: actor.finishedAt - actor.startedAt,
					toolCalls: actor.toolCalls,
					verified: true,
					filesTouched: actor.report?.filesTouched,
				},
			});
		} else {
			this.schemaFailedCount += 1;
			actor.state = "failed";
			emitSubagentPanelEvent({ type: "run_status", id: actor.id, status: "failed", at: actor.finishedAt });

			// Record failed hypothesis in shared world model (Schema P2/P3)
			await appendWorldModelEntry(
				actor.rootCwd,
				"ruled_out",
				`Plan "${actor.contract.plan.slice(0, 100)}" failed (${actor.attemptCount}x): ${actualSummary.slice(0, 140)}`,
				actor.id,
			);

			const isEscalated = actor.attemptCount >= 2;
			const failureBody = [
				`**Plan:** ${actor.contract.plan}`,
				`**Expected:** ${actor.contract.expected}`,
				`**Actual:** ${actualSummary.slice(0, 2200)}`,
				isEscalated
					? "\n**Escalation (Schema P3):** Failed 2x on the same task shape. Do not blindly retry — run a minimal reproducer probe, consult `smart_friend` (`effort: max`), or revise `.pi/orch/world-model.md`."
					: "",
			]
				.filter(Boolean)
				.join("\n");

			await this.bus.send({
				from: actor.id,
				to: "main",
				kind: isEscalated ? "escalated" : "failed",
				body: failureBody,
				metadata: {
					role: actor.role,
					modelId: actor.model.id,
					effort: actor.effort ?? "off",
					elapsedMs: actor.finishedAt - actor.startedAt,
					toolCalls: actor.toolCalls,
					verified: false,
					filesTouched: actor.report?.filesTouched,
				},
			});
		}

		// If no other agents are running, flush coalesced wakeups immediately so main isn't kept waiting 350ms
		if (this.getActiveCount() === 0) {
			this.bus.flushMainWakeups();
		}
		this.onActivityChange?.();
	}

	/** Serialize worktree commit + merge into the main tree so parallel workers never race git index locks. */
	private async commitAndMergeWorktree(actor: AgentActor): Promise<{ ok: boolean; note?: string; reason?: string }> {
		const wt = actor.worktree;
		if (!wt) return { ok: true };

		let result: { ok: boolean; note?: string; reason?: string } = { ok: true };
		const prev = this.mergeQueue;
		const next = prev
			.catch(() => {})
			.then(async () => {
				try {
					const commitRes = await commitFeatureWorktree({
						root: actor.rootCwd,
						worktreePath: wt.worktreePath,
						message: `orch(${actor.id}): ${actor.contract.plan.slice(0, 72)}`,
					});
					if (!commitRes.committed) {
						await removeFeatureWorktree({ root: actor.rootCwd, worktreePath: wt.worktreePath });
						actor.worktree = undefined;
						result = { ok: true, note: `Worktree ${wt.branchName}: no file changes to merge.` };
						return;
					}
					const mergeRes = await mergeFeatureBranch({
						root: actor.rootCwd,
						branchName: wt.branchName,
					});
					if (mergeRes.merged) {
						await removeFeatureWorktree({ root: actor.rootCwd, worktreePath: wt.worktreePath });
						actor.worktree = undefined;
						result = { ok: true, note: `Merged worktree branch ${wt.branchName} cleanly into main tree.` };
					} else {
						const conflicts = mergeRes.conflictPaths?.join(", ") || "unknown conflict";
						result = {
							ok: false,
							reason: `Merge conflict merging ${wt.branchName} (conflicts: ${conflicts}). Worktree preserved at ${wt.worktreePath} for manual steering.`,
						};
					}
				} catch (error) {
					const message = error instanceof Error ? error.message : String(error);
					result = {
						ok: false,
						reason: `${message} (worktree preserved at ${wt.worktreePath})`,
					};
				}
			});
		this.mergeQueue = next;
		await next;
		return result;
	}
}

function formatCompactToolEvent(toolName: string, args: unknown): string {
	const rec = typeof args === "object" && args !== null ? (args as Record<string, unknown>) : {};
	const rawTarget =
		typeof rec.path === "string"
			? rec.path
			: typeof rec.command === "string"
				? rec.command
				: typeof rec.pattern === "string"
					? rec.pattern
					: typeof rec.to === "string"
						? `-> ${rec.to}`
						: "";
	const target = rawTarget.replace(/\s+/g, " ").trim().slice(0, 80);
	return target ? `${toolName} ${target}` : toolName;
}

/** Register Orch v2 non-blocking async tools (`agent_spawn`, `agent_message`, `agent_status`, `agent_kill`, `task_board`) and lifecycle hooks. */
export function registerAsyncOrchestrator(
	pi: ExtensionAPI,
	state: OrchRuntimeState,
	onActivityChange?: () => void,
): void {
	let supervisor: AgentSupervisor | undefined;

	const ensureSupervisor = async (ctx: ExtensionContext): Promise<AgentSupervisor> => {
		if (!state.configState) {
			state.configState = await loadOrchConfig(ctx.cwd);
		}
		if (!supervisor) {
			supervisor = new AgentSupervisor(pi, state, {
				cwd: ctx.cwd,
				maxPeerMessagesPerAgent: state.configState.merged.maxPeerMessagesPerAgent,
				wakeupCoalesceMs: state.configState.merged.wakeupCoalesceMs,
				onActivityChange: () => {
					state.activeAsyncAgents = supervisor?.getActiveCount() ?? 0;
					const stats = supervisor?.getSchemaStats();
					if (stats) {
						state.schemaVerifiedCount = stats.verified;
						state.schemaFailedCount = stats.failed;
					}
					onActivityChange?.();
				},
			});
			state.supervisor = supervisor;
		}
		supervisor.bindUiContext(ctx);
		return supervisor;
	};

	const SingleAgentSpecSchema = Type.Object({
		role: StringEnum(SPAWN_ROLE_NAMES, {
			description: "Sub-agent role: worker (edits), validator (read-only verify), plan_codebase (fast explorer), research (web/docs), smart_friend (max-effort advisor).",
		}),
		name: Type.Optional(Type.String({ description: "Short human-readable agent slug (e.g. 'worker-auth', 'explorer-theme')." })),
		task: Type.String({ minLength: 1, description: "Self-contained, richly detailed short-task brief (exact files, constraints, user requirements)." }),
		plan: Type.Optional(Type.String({ description: "Schema <plan>: exact bounded action this agent will take." })),
		expected: Type.Optional(Type.String({ description: "Schema <expected>: falsifiable observable verification outcome." })),
		verifyCommand: Type.Optional(Type.String({ description: "Optional deterministic shell check run automatically on completion (zero LLM cost)." })),
		paths: Type.Optional(Type.Array(Type.String(), { description: "Repo-relative files/dirs this worker may create or modify (must be disjoint across concurrent workers)." })),
		effort: Type.Optional(StringEnum(EFFORT_LEVEL_NAMES, { description: "Per-request reasoning effort override (low for read-only/fast, high for worker, max/xhigh for complex)." })),
		model: Type.Optional(Type.String({ description: "Optional provider/model override (defaults to role config or active model)." })),
		promptSet: Type.Optional(Type.String({ description: "Optional prompt set override from ~/.pi/agent/prompts/." })),
	});

	pi.registerTool({
		name: ASYNC_ORCH_TOOL_NAMES.spawn,
		label: "Spawn Agent",
		description:
			"Launch one or more short-task sub-agents asynchronously in the background. Returns IMMEDIATELY with agent IDs so you can talk to the user and end your turn; agents wake you reactively via AgentBus when they finish, ask a question, or escalate.",
		promptSnippet:
			"Spawn 1..N non-blocking parallel short-task sub-agents with Schema <plan>/<expected> contracts, disjoint paths, and per-request effort.",
		promptGuidelines: [
			"Always narrate in 1-3 crisp lines what short tasks you are launching before calling agent_spawn, then end your turn cleanly after spawning so the user stays in the loop.",
			"Prefer multiple short, richly detailed tasks (1-5 tool calls each) with explicit paths, plan, expected, and verifyCommand over one giant vague task.",
			"Pass effort='low' for plan_codebase and research, effort='high' for worker, effort='max' (or 'xhigh') for validator and smart_friend.",
		],
		parameters: Type.Object({
			agents: Type.Optional(Type.Array(SingleAgentSpecSchema, { minItems: 1, description: "Batch of agents to launch concurrently." })),
			role: Type.Optional(StringEnum(SPAWN_ROLE_NAMES)),
			name: Type.Optional(Type.String()),
			task: Type.Optional(Type.String()),
			plan: Type.Optional(Type.String()),
			expected: Type.Optional(Type.String()),
			verifyCommand: Type.Optional(Type.String()),
			paths: Type.Optional(Type.Array(Type.String())),
			effort: Type.Optional(StringEnum(EFFORT_LEVEL_NAMES)),
			model: Type.Optional(Type.String()),
			promptSet: Type.Optional(Type.String()),
		}),
		executionMode: "parallel",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			state.configState = await loadOrchConfig(ctx.cwd);
			const sup = await ensureSupervisor(ctx);
			const specs: SpawnAgentSpec[] =
				params.agents && params.agents.length > 0
					? (params.agents as SpawnAgentSpec[])
					: params.role && params.task
						? [
								{
									role: params.role as AsyncAgentRole,
									name: params.name,
									task: params.task,
									plan: params.plan,
									expected: params.expected,
									verifyCommand: params.verifyCommand,
									paths: params.paths,
									effort: params.effort as EffortLevel | undefined,
									model: params.model,
									promptSet: params.promptSet,
								},
							]
						: [];

			if (specs.length === 0) {
				return {
					content: [{ type: "text", text: "agent_spawn requires either `agents: [...]` or `role` + `task`." }],
					details: {},
				};
			}

			const launched = await sup.spawnMany(specs, ctx, state.configState);
			const lines = launched.map(
				(a) =>
					`- ${a.id} (${a.role} · ${a.provider}/${a.modelId} · effort=${a.effort} · promptSet=${a.promptSet}${a.paths.length > 0 ? ` · paths=[${a.paths.join(", ")}]` : ""}) — running`,
			);
			return {
				content: [
					{
						type: "text",
						text: `Launched ${launched.length} agent(s) in background:\n${lines.join("\n")}\n\nYield control now — AgentBus will wake you automatically when they report back or ask a question.`,
					},
				],
				details: { launched },
			};
		},
	});

	pi.registerTool({
		name: ASYNC_ORCH_TOOL_NAMES.message,
		label: "Message Agent",
		description:
			"Send a message directly to a running, waiting_reply, or warm idle sub-agent (answer its question, steer it mid-flight, or assign a quick follow-up).",
		promptSnippet: "Send a follow-up, answer, or mid-flight steer to a named sub-agent.",
		parameters: Type.Object({
			to: Type.String({ description: "Target agentId (from agent_spawn or agent_status)." }),
			message: Type.String({ minLength: 1, description: "Message, answer, or steering instruction." }),
			mode: Type.Optional(
				Type.Union([Type.Literal("followUp"), Type.Literal("steer")], {
					description: "Use 'steer' to interrupt/redirect a running agent immediately; 'followUp' (default) to reply or resume cleanly.",
				}),
			),
		}),
		executionMode: "parallel",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sup = await ensureSupervisor(ctx);
			const mode = params.mode ?? "followUp";
			const result = await sup.sendFromMain(params.to, params.message, mode);
			return {
				content: [
					{
						type: "text",
						text: result.ok
							? `Delivered to ${params.to} (${mode}).`
							: `Could not deliver to ${params.to}: ${result.reason}`,
					},
				],
				details: result,
			};
		},
	});

	pi.registerTool({
		name: ASYNC_ORCH_TOOL_NAMES.status,
		label: "Agent Status",
		description: "Return an instant snapshot of all active, waiting, idle, and finished sub-agents and their Schema verification counts (non-blocking).",
		promptSnippet: "Inspect active and recent sub-agents without waiting.",
		parameters: Type.Object({}),
		executionMode: "parallel",
		async execute(_toolCallId, _params, _signal, _onUpdate, ctx) {
			const sup = await ensureSupervisor(ctx);
			const snaps = sup.listSnapshots();
			const stats = sup.getSchemaStats();
			if (snaps.length === 0) {
				return {
					content: [{ type: "text", text: `No sub-agents spawned yet. Schema contracts: ${stats.verified}✓ ${stats.failed}✗.` }],
					details: { agents: snaps, stats },
				};
			}
			const rows = snaps.map(
				(a) =>
					`- ${a.id} [${a.state}] ${a.role} · ${a.modelId}·${a.effort} · ${Math.round(a.elapsedMs / 1000)}s · ${a.toolCalls} tools${a.lastTool ? ` (last: ${a.lastTool})` : ""}${a.verified !== undefined ? (a.verified ? " · ✓" : " · ✗") : ""}`,
			);
			return {
				content: [
					{
						type: "text",
						text: `Agents (${sup.getActiveCount()} active · Schema ${stats.verified}✓ ${stats.failed}✗):\n${rows.join("\n")}`,
					},
				],
				details: { agents: snaps, stats },
			};
		},
	});

	pi.registerTool({
		name: ASYNC_ORCH_TOOL_NAMES.kill,
		label: "Kill Agent",
		description: 'Abort and dispose one sub-agent by agentId, or "all" to stop every running sub-agent.',
		promptSnippet: "Cancel and clean up one or all background sub-agents.",
		parameters: Type.Object({
			target: Type.String({ description: 'Specific agentId or "all".' }),
		}),
		executionMode: "parallel",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const sup = await ensureSupervisor(ctx);
			const killed = await sup.kill(params.target);
			return {
				content: [
					{
						type: "text",
						text: killed.length > 0 ? `Stopped and disposed: ${killed.join(", ")}.` : `No matching active agents for "${params.target}".`,
					},
				],
				details: { killed },
			};
		},
	});

	pi.registerTool({
		name: ASYNC_ORCH_TOOL_NAMES.taskBoard,
		label: "Task Board",
		description:
			"Maintain the live parallel task board for the main orchestrator. Supports multiple concurrent in_progress tasks, optional linked agentId, and Schema plan/expected notes.",
		promptSnippet: "Update the live multi-agent task board (multiple concurrent in_progress tasks supported).",
		parameters: Type.Object({
			tasks: Type.Array(
				Type.Object({
					id: Type.Optional(Type.String()),
					content: Type.String({ minLength: 1 }),
					status: Type.Union([Type.Literal("pending"), Type.Literal("in_progress"), Type.Literal("completed")]),
					agentId: Type.Optional(Type.String()),
				}),
				{ minItems: 1 },
			),
		}),
		executionMode: "parallel",
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const normalized = params.tasks.map((t) => ({
				id: t.id,
				content: t.agentId ? `[${t.agentId}] ${t.content}` : t.content,
				status: t.status as OrchTodoStatus,
			}));
			const todos = setRuntimeTodos(state, normalized);
			setOrchStatus(ctx, state);
			updateTodoUi(ctx, todos);
			onActivityChange?.();
			const completed = todos.filter((t) => t.status === "completed").length;
			const active = todos.filter((t) => t.status === "in_progress").length;
			return {
				content: [{ type: "text", text: `Task board updated: ${completed}/${todos.length} completed, ${active} in progress.` }],
				details: { todos },
			};
		},
	});

	// Inspect or initialize per-project profile (<cwd>/.pi/project.json)
	pi.registerCommand("orch-project", {
		description: "Inspect or scaffold per-project Orch preset (.pi/project.json: auto-verify, promptSet, worktree isolation, conventions, skills)",
		getArgumentCompletions: (prefix) => {
			const opts = ["init", "init force"].filter((v) => v.startsWith(prefix)).map((v) => ({ value: v, label: v }));
			return opts.length > 0 ? opts : null;
		},
		handler: async (args, ctx) => {
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts[0] === "init") {
				const force = parts[1] === "force";
				const res = await scaffoldProjectProfile(ctx.cwd, force);
				ctx.ui.notify(
					res.written
						? `Created project profile at ${res.path}\n${JSON.stringify(res.profile, null, 2)}`
						: `Project profile already exists at ${res.path}. Run '/orch-project init force' to overwrite.`,
					res.written ? "info" : "warning",
				);
				return;
			}
			const profile = loadProjectProfile(ctx.cwd);
			const lines = [
				`Project: ${profile.name} (${profile.detectedKind})`,
				`File: ${profile.path} (${profile.exists ? "present" : "auto-detected defaults; run /orch-project init to customize"})`,
				`Auto-verify: ${profile.autoVerify ? (profile.verifyCommand ?? "(none detected)") : "disabled"}`,
				`Prompt set override: ${profile.promptSet ?? "(inherit model profile)"}`,
				`Worker isolation override: ${profile.workerIsolation ?? "(inherit orch config)"}`,
				`Skills: ${profile.skills.length > 0 ? profile.skills.join(", ") : "(none)"}`,
				`Conventions: ${profile.conventions.length > 0 ? `\n  - ${profile.conventions.join("\n  - ")}` : "(none)"}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	// Inspect bus mail history via /orch-mail
	pi.registerCommand("orch-mail", {
		description: "Show recent inter-agent AgentBus mail envelopes for this session",
		handler: async (_args, ctx) => {
			if (!supervisor) {
				ctx.ui.notify("No AgentBus activity in this session yet.", "info");
				return;
			}
			const history = supervisor.getBus().getHistory(20);
			if (history.length === 0) {
				ctx.ui.notify("AgentBus history is empty.", "info");
				return;
			}
			const lines = history.map(
				(m) => `[${new Date(m.timestamp).toLocaleTimeString()}] ${m.from} -> ${m.to} (${m.kind}): ${m.body.replace(/\s+/g, " ").slice(0, 100)}`,
			);
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});

	pi.on("session_shutdown", async () => {
		if (supervisor) {
			await supervisor.dispose();
			supervisor = undefined;
			state.supervisor = undefined;
			state.activeAsyncAgents = 0;
		}
	});
}
