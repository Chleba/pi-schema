import type { WriteStream } from "node:fs";
import type { ImageContent } from "@earendil-works/pi-ai";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";

import type { PromptRewriterMode } from "../pi-chleba-extensions/lib/model-profile-loader.ts";
import { ORCH_ROLE_NAMES, type OrchLoadedConfig, type OrchRoleName } from "./config.ts";
import { ORCH_COMMANDS, ORCH_EXTENSION_ID, ORCH_EXTENSION_NAME, ORCH_EXTENSION_VERSION } from "./constants.ts";
import type { MissionFeaturesStateFile, MissionLiveState } from "./mission-types.ts";

export type OrchFooterMascotMood =
	| "idle"
	| "thinking"
	| "tool"
	| "orchestrator"
	| "worker"
	| "validator"
	| "success"
	| "error"
	| "interrupted";

export type OrchFooterRuntimeState = {
	toolActive: boolean;
	turnHadError: boolean;
	lastToolName?: string;
	transientMood?: OrchFooterMascotMood;
	transientUntil?: number;
};

export type OrchPendingTakeoverPrompt = {
	text: string;
	images: ImageContent[];
};

export type OrchCmuxRoleStream = {
	role: OrchRoleName;
	surfaceRef: string;
	paneRef?: string;
	logFilePath: string;
	stream: WriteStream;
};

/** Per-feature worker stream for parallel batches; keeps concurrent streams out of the shared role log. */
export type OrchCmuxFeatureStream = {
	streamKey: string;
	logFilePath: string;
	stream: WriteStream;
};

export type OrchCmuxMissionStreaming = {
	enabled: boolean;
	workspaceRef: string;
	anchorSurfaceRef: string;
	streamDir: string;
	roleStreams: Partial<Record<OrchRoleName, OrchCmuxRoleStream>>;
	featureStreams?: Map<string, OrchCmuxFeatureStream>;
};

export type OrchActiveMission = {
	readonly id: string;
	readonly goal: string;
	readonly startedAt: string;
	abortController: AbortController;
	phase: string;
	orchestratorThinking: string;
	orchestratorText: string;
	featuresState?: MissionFeaturesStateFile;
	liveState?: MissionLiveState;
	takeoverRequested: boolean;
	cancelRequested?: boolean;
	cmuxStreaming?: OrchCmuxMissionStreaming;
	stateDir?: string;
	stateFilePath?: string;
	pendingTakeover?: OrchPendingTakeoverPrompt;
	backgroundPromise?: Promise<void>;
};

export type OrchTodoStatus = "pending" | "in_progress" | "completed";

export type OrchTodoItem = {
	id: string;
	content: string;
	status: OrchTodoStatus;
};

export type OrchRuntimeState = {
	readonly bootId: string;
	readonly version: string;
	readonly loadedAt: string;
	configState?: OrchLoadedConfig;
	activeMission?: OrchActiveMission;
	todos: OrchTodoItem[];
	nextTodoId: number;
	footer: OrchFooterRuntimeState;
	lastSessionStartReason?: string;
	lastSessionStartedAt?: string;
	/** Session-level prompt set override (`undefined` or `"auto"` matches model profile). */
	promptSetOverride?: string;
	/** Session-level auto-revamp mode override (`undefined` follows model profile). */
	revampModeOverride?: PromptRewriterMode;
	/** Short summary of the most recent Prompt Rewriter run for footer/status display. */
	lastRevampSummary?: string;
	/** Number of currently running or waiting_reply async sub-agents. */
	activeAsyncAgents: number;
	/** Schema verified / failed counts for async sub-agent micro-tasks. */
	schemaVerifiedCount: number;
	schemaFailedCount: number;
	/** Live async supervisor instance (typed loosely here to avoid circular imports). */
	supervisor?: { getActiveCount(): number; getSchemaStats(): { verified: number; failed: number }; listSnapshots(): unknown[] };
};

export function createRuntimeState(): OrchRuntimeState {
	const loadedAt = new Date().toISOString();

	return {
		bootId: `orch-${loadedAt}`,
		version: ORCH_EXTENSION_VERSION,
		loadedAt,
		todos: [],
		nextTodoId: 1,
		footer: {
			toolActive: false,
			turnHadError: false,
		},
		activeAsyncAgents: 0,
		schemaVerifiedCount: 0,
		schemaFailedCount: 0,
	};
}

export function markSessionStart(state: OrchRuntimeState, reason: string): void {
	state.lastSessionStartReason = reason;
	state.lastSessionStartedAt = new Date().toISOString();
}

export function setOrchStatus(ctx: ExtensionContext, state: OrchRuntimeState): void {
	if (!ctx.hasUI) return;

	const parts = [
		ctx.ui.theme.fg("accent", ORCH_EXTENSION_NAME),
		ctx.ui.theme.fg("dim", `v${state.version}`),
		ctx.ui.theme.fg("muted", `loaded ${state.loadedAt}`),
	];

	if (state.lastSessionStartReason) {
		parts.push(ctx.ui.theme.fg("dim", `session ${state.lastSessionStartReason}`));
	}

	const warningCount = state.configState?.warnings.length ?? 0;
	if (warningCount > 0) {
		parts.push(ctx.ui.theme.fg("warning", `${warningCount} config warning${warningCount === 1 ? "" : "s"}`));
	}

	if (state.activeMission) {
		parts.push(ctx.ui.theme.fg("accent", `goal:${state.activeMission.phase}`));
	}

	ctx.ui.setStatus(ORCH_EXTENSION_ID, parts.join(" "));
}

export function clearOrchStatus(ctx: ExtensionContext): void {
	if (!ctx.hasUI) return;
	ctx.ui.setStatus(ORCH_EXTENSION_ID, undefined);
}

export function setFooterTransientMood(
	state: OrchRuntimeState,
	mood: OrchFooterMascotMood,
	durationMs = 1500,
): void {
	state.footer.transientMood = mood;
	state.footer.transientUntil = Date.now() + durationMs;
}

export function getFooterTransientMood(state: OrchRuntimeState): OrchFooterMascotMood | undefined {
	if (!state.footer.transientMood || !state.footer.transientUntil) {
		return undefined;
	}
	if (Date.now() > state.footer.transientUntil) {
		state.footer.transientMood = undefined;
		state.footer.transientUntil = undefined;
		return undefined;
	}
	return state.footer.transientMood;
}

export function setFooterToolActivity(state: OrchRuntimeState, toolName: string): void {
	state.footer.toolActive = true;
	state.footer.lastToolName = toolName;
}

export function clearFooterToolActivity(state: OrchRuntimeState): void {
	state.footer.toolActive = false;
}

export function resetRuntimeTodos(state: OrchRuntimeState): void {
	state.todos = [];
	state.nextTodoId = 1;
}

export function setRuntimeTodos(
	state: OrchRuntimeState,
	todos: Array<{ id?: string; content: string; status: OrchTodoStatus }>,
): OrchTodoItem[] {
	if (todos.length === 0) {
		throw new Error("TodoWrite requires at least one todo item. Mark all todos completed instead of sending an empty list.");
	}

	const normalizedTodos: OrchTodoItem[] = [];
	const seenIds = new Set<string>();
	let nextTodoId = state.nextTodoId;
	let maxNumericTodoId = 0;
	let inProgressCount = 0;
	let completedCount = 0;

	for (const todo of todos) {
		const content = todo.content.trim();
		if (content.length === 0) {
			throw new Error("TodoWrite requires every todo to have non-empty content.");
		}

		const providedId = todo.id?.trim();
		const id = providedId && providedId.length > 0 ? providedId : `todo-${nextTodoId++}`;
		if (seenIds.has(id)) {
			throw new Error(`TodoWrite received duplicate todo id: ${id}`);
		}
		seenIds.add(id);

		const numericMatch = /^todo-(\d+)$/.exec(id);
		if (numericMatch) {
			maxNumericTodoId = Math.max(maxNumericTodoId, Number(numericMatch[1]));
		}

		if (todo.status === "in_progress") {
			inProgressCount++;
		} else if (todo.status === "completed") {
			completedCount++;
		}

		normalizedTodos.push({ id, content, status: todo.status });
	}

	const allCompleted = normalizedTodos.length > 0 && completedCount === normalizedTodos.length;
	if (normalizedTodos.length > 0 && !allCompleted && inProgressCount < 1) {
		throw new Error("TodoWrite requires at least one in_progress todo unless all todos are completed.");
	}

	state.todos = normalizedTodos;
	state.nextTodoId = Math.max(nextTodoId, maxNumericTodoId + 1);
	return state.todos;
}

export function formatRuntimeSummary(state: OrchRuntimeState, cwd: string): string {
	const sessionReason = state.lastSessionStartReason ?? "unknown";
	const sessionStartedAt = state.lastSessionStartedAt ?? "unknown";
	const lines = [
		`${ORCH_EXTENSION_NAME} ${state.version}`,
		`bootId: ${state.bootId}`,
		`loadedAt: ${state.loadedAt}`,
		`sessionReason: ${sessionReason}`,
		`sessionStartedAt: ${sessionStartedAt}`,
		`cwd: ${cwd}`,
		`commands: /${ORCH_COMMANDS.main} | /${ORCH_COMMANDS.main} ${ORCH_COMMANDS.goal} <goal> | /${ORCH_COMMANDS.main} ${ORCH_COMMANDS.goal} status | /${ORCH_COMMANDS.main} ${ORCH_COMMANDS.goal} cancel | /${ORCH_COMMANDS.model} | /${ORCH_COMMANDS.status} | /${ORCH_COMMANDS.reload} | /${ORCH_COMMANDS.takeover} | /reload`,
	];

	if (state.activeMission) {
		lines.push(`activeGoal: ${state.activeMission.goal}`);
		lines.push(`activeGoalPhase: ${state.activeMission.phase}`);
		lines.push(`goalControlCommands: /${ORCH_COMMANDS.main} ${ORCH_COMMANDS.goal} status | /${ORCH_COMMANDS.main} ${ORCH_COMMANDS.goal} cancel | /${ORCH_COMMANDS.main} takeover | /${ORCH_COMMANDS.takeover}`);
		if (state.activeMission.stateDir) {
			lines.push(`goalStateDir: ${state.activeMission.stateDir}`);
		}
		if (state.activeMission.stateFilePath) {
			lines.push(`goalStateFile: ${state.activeMission.stateFilePath}`);
		}
		if (state.activeMission.cmuxStreaming?.enabled) {
			const cmuxPanes = Object.values(state.activeMission.cmuxStreaming.roleStreams).filter(
				(stream): stream is OrchCmuxRoleStream => stream !== undefined,
			);
			lines.push(`cmuxStreaming: workspace=${state.activeMission.cmuxStreaming.workspaceRef}`);
			lines.push(`cmuxPanes: ${cmuxPanes.map((stream) => `${stream.role}=${stream.surfaceRef}`).join(", ")}`);
		}
	}


	if (state.todos.length > 0) {
		lines.push(`todos: ${state.todos.map((todo) => `${todo.id}[${todo.status}]=${todo.content}`).join(" | ")}`);
	}

	if (state.configState) {
		const { merged, project, resolvedPaths, user, warnings } = state.configState;
		lines.push(
			`roles: ${ORCH_ROLE_NAMES.map((role) => `${role}=${merged.roles[role].provider}/${merged.roles[role].model}`).join(", ")}`,
		);
		lines.push(
			`tokenThresholds: learningExtraction=${merged.tokenThresholds.learningExtraction}, contextWarning=${merged.tokenThresholds.contextWarning}`,
		);
		lines.push(`userConfig: ${user.path} (${formatConfigFileStatus(user.exists, user.parseError)})`);
		lines.push(`projectConfig: ${project.path} (${formatConfigFileStatus(project.exists, project.parseError)})`);
		lines.push(`userProfileFile: ${resolvedPaths.userProfileFile}`);
		lines.push(`projectContextFile: ${resolvedPaths.projectContextFile}`);
		lines.push(`knowledgeBaseFile: ${resolvedPaths.knowledgeBaseFile}`);
		lines.push(`goalRunsDir: ${resolvedPaths.missionsDir}`);
		lines.push(`adaptationLogFile: ${resolvedPaths.adaptationLogFile}`);
		lines.push(`plansDir: ${resolvedPaths.plansDir}`);

		if (warnings.length > 0) {
			lines.push(`warnings: ${warnings.join(" | ")}`);
		}
	}

	return lines.join("\n");
}

function formatConfigFileStatus(exists: boolean, parseError: string | undefined): string {
	if (!exists) return "missing";
	if (parseError) return "invalid";
	return "present";
}
