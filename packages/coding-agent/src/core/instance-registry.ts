import { mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import type { ProgramStatus } from "@earendil-works/pi-tui";
import { APP_NAME, getInstancesDir } from "../config.ts";
import type { BlockedStatus } from "../modes/interactive/program-status-reporter.ts";
import { spawnProcess, spawnProcessSync } from "../utils/child-process.ts";
import type { AgentSession, AgentSessionEvent } from "./agent-session.ts";

export type InstanceState = "idle" | "working" | "blocked" | "done" | "error";
export type InstanceMode = "interactive" | "print" | "rpc";
export type InstanceWorkerState = "working" | "waiting" | "idle";

export interface InstanceModelInfo {
	provider: string;
	id: string;
}

export interface InstanceWorkerInfo {
	id: string;
	role: string;
	label?: string;
	state: InstanceWorkerState;
	model?: InstanceModelInfo;
	thinkingLevel?: ThinkingLevel;
	currentTool?: string;
	startedAt: number;
}

export interface InstanceTmuxInfo {
	paneId: string;
	sessionName: string;
	windowId?: string;
	windowIndex: number;
	windowName: string;
	paneIndex: number;
	paneTitle?: string;
}

export interface LiveTmuxPane extends InstanceTmuxInfo {
	sessionId: string;
	windowId: string;
	paneActive: boolean;
	windowActive: boolean;
	sessionAttached: boolean;
}

export interface InstanceRecord {
	version: 1;
	pid: number;
	app: string;
	mode: InstanceMode;
	cwd: string;
	sessionId: string;
	sessionFile?: string;
	sessionName?: string;
	model?: InstanceModelInfo;
	thinkingLevel?: ThinkingLevel;
	state: InstanceState;
	blockedKind?: NonNullable<ProgramStatus["kind"]>;
	statusMessage?: string;
	currentTask?: string;
	currentTool?: string;
	activeToolCount: number;
	workers?: InstanceWorkerInfo[];
	startedAt: number;
	stateChangedAt: number;
	updatedAt: number;
	tmux?: InstanceTmuxInfo;
}

export interface LiveInstance extends InstanceRecord {
	tmuxPaneActive?: boolean;
	tmuxWindowActive?: boolean;
	tmuxSessionAttached?: boolean;
}

export type InstanceActionResult = { ok: true; message?: string } | { ok: false; error: string };

export interface InstanceReporterSource {
	getCwd: () => string;
	getSessionId: () => string;
	getSessionFile: () => string | undefined;
	getSessionName: () => string | undefined;
	getModel: () => InstanceModelInfo | undefined;
	getThinkingLevel: () => ThinkingLevel | undefined;
}

/** Build an InstanceReporterSource backed by the current AgentSession. */
export function createSessionInstanceSource(getSession: () => AgentSession): InstanceReporterSource {
	return {
		getCwd: () => getSession().sessionManager.getCwd(),
		getSessionId: () => getSession().sessionId,
		getSessionFile: () => getSession().sessionFile,
		getSessionName: () => getSession().sessionManager.getSessionName(),
		getModel: () => {
			const model = getSession().model;
			return model ? { provider: model.provider, id: model.id } : undefined;
		},
		getThinkingLevel: () => getSession().thinkingLevel,
	};
}

export interface InstanceReporterOptions {
	mode: InstanceMode;
	source: InstanceReporterSource;
	instancesDir?: string;
	pid?: number;
	app?: string;
	now?: () => number;
	resolveTmux?: () => Promise<InstanceTmuxInfo | undefined>;
	registerExitHook?: boolean;
	attachGlobalWorkers?: boolean;
	syncTmuxOptions?: boolean;
}

const VALID_STATES = new Set<string>(["idle", "working", "blocked", "done", "error"]);
const VALID_MODES = new Set<string>(["interactive", "print", "rpc"]);
const VALID_WORKER_STATES = new Set<string>(["working", "waiting", "idle"]);
const VALID_BLOCKED_KINDS = new Set<string>(["permission", "question", "auth", "input"]);
const VALID_THINKING_LEVELS = new Set<string>(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);
const TMUX_TIMEOUT_MS = 1500;
const TMUX_SYNC_DEBOUNCE_MS = 60;
const MAX_SUMMARY_LENGTH = 120;

const processWorkers = new Map<string, InstanceWorkerInfo>();
const processWorkerListeners = new Set<() => void>();

function notifyProcessWorkerListeners(): void {
	for (const listener of [...processWorkerListeners]) {
		try {
			listener();
		} catch {
			// Listener errors must never break subagent execution.
		}
	}
}

/** Publish or update an active in-process worker subagent on this pi instance. */
export function reportInstanceWorker(worker: InstanceWorkerInfo): void {
	processWorkers.set(worker.id, {
		...worker,
		label: worker.label ? truncateSingleLine(worker.label, MAX_SUMMARY_LENGTH) : undefined,
		currentTool: worker.currentTool ? truncateSingleLine(worker.currentTool, 80) : undefined,
	});
	notifyProcessWorkerListeners();
}

/** Remove a finished worker subagent from this pi instance. */
export function removeInstanceWorker(id: string): void {
	if (!processWorkers.delete(id)) return;
	notifyProcessWorkerListeners();
}

/** Clear all tracked worker subagents on this pi instance (e.g. on session shutdown). */
export function clearInstanceWorkers(): void {
	if (processWorkers.size === 0) return;
	processWorkers.clear();
	notifyProcessWorkerListeners();
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readOptionalString(obj: Record<string, unknown>, key: string): string | undefined {
	const value = obj[key];
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

function firstLine(text: string | undefined, fallback?: string): string | undefined {
	const line = text
		?.replace(/\r/g, "")
		.split("\n")
		.map((part) => part.trim())
		.find((part) => part.length > 0);
	if (!line) return fallback;
	return truncateSingleLine(line, MAX_SUMMARY_LENGTH);
}

function truncateSingleLine(text: string, maxLength: number): string {
	const normalized = text.replace(/\s+/g, " ").trim();
	if (normalized.length <= maxLength) return normalized;
	return `${normalized.slice(0, Math.max(1, maxLength - 1))}…`;
}

/** Produce a concise single-line summary for a user prompt task. */
export function summarizePromptTask(text: string | undefined): string | undefined {
	return firstLine(text);
}

/** Produce a concise single-line summary for an active tool execution. */
export function formatToolActivity(toolName: string, args: unknown): string {
	if (!isRecord(args)) return toolName;

	const pickString = (keys: readonly string[]): string | undefined => {
		for (const key of keys) {
			const value = args[key];
			if (typeof value === "string" && value.trim().length > 0) {
				return value;
			}
		}
		return undefined;
	};

	switch (toolName) {
		case "bash":
		case "powershell": {
			const command = pickString(["command"]);
			return command ? `${toolName}: ${truncateSingleLine(command, 80)}` : toolName;
		}
		case "read":
		case "write":
		case "edit": {
			const path = pickString(["path", "file_path"]);
			return path ? `${toolName}: ${truncateSingleLine(path, 80)}` : toolName;
		}
		case "grep": {
			const pattern = pickString(["pattern", "query"]);
			return pattern ? `grep: ${truncateSingleLine(pattern, 80)}` : toolName;
		}
		case "find":
		case "ls": {
			const target = pickString(["pattern", "path"]);
			return target ? `${toolName}: ${truncateSingleLine(target, 80)}` : toolName;
		}
		default: {
			const detail = pickString(["command", "path", "file_path", "pattern", "query", "url", "name"]);
			return detail ? `${toolName}: ${truncateSingleLine(detail, 80)}` : toolName;
		}
	}
}

function parseTmuxInfo(raw: unknown): InstanceTmuxInfo | undefined {
	if (!isRecord(raw)) return undefined;
	const paneId = readOptionalString(raw, "paneId");
	const sessionName = readOptionalString(raw, "sessionName");
	const windowId = readOptionalString(raw, "windowId");
	const windowIndex = raw.windowIndex;
	const windowName = typeof raw.windowName === "string" ? raw.windowName : "";
	const paneIndex = raw.paneIndex;
	if (!paneId || !sessionName) return undefined;
	if (typeof windowIndex !== "number" || !Number.isInteger(windowIndex) || windowIndex < 0) return undefined;
	if (typeof paneIndex !== "number" || !Number.isInteger(paneIndex) || paneIndex < 0) return undefined;
	const paneTitle = readOptionalString(raw, "paneTitle");
	return {
		paneId,
		sessionName,
		...(windowId ? { windowId } : {}),
		windowIndex,
		windowName,
		paneIndex,
		...(paneTitle ? { paneTitle } : {}),
	};
}

function parseWorkerInfo(raw: unknown): InstanceWorkerInfo | undefined {
	if (!isRecord(raw)) return undefined;
	const id = readOptionalString(raw, "id");
	const role = readOptionalString(raw, "role");
	const state = raw.state;
	const startedAt = raw.startedAt;
	if (!id || !role || typeof state !== "string" || !VALID_WORKER_STATES.has(state)) return undefined;
	if (typeof startedAt !== "number" || !Number.isFinite(startedAt)) return undefined;

	let model: InstanceModelInfo | undefined;
	if (raw.model !== undefined) {
		if (!isRecord(raw.model)) return undefined;
		const provider = readOptionalString(raw.model, "provider");
		const modelId = readOptionalString(raw.model, "id");
		if (provider && modelId) model = { provider, id: modelId };
	}

	const thinkingRaw = raw.thinkingLevel;
	const thinkingLevel =
		typeof thinkingRaw === "string" && VALID_THINKING_LEVELS.has(thinkingRaw)
			? (thinkingRaw as ThinkingLevel)
			: undefined;

	return {
		id,
		role,
		label: readOptionalString(raw, "label"),
		state: state as InstanceWorkerState,
		model,
		thinkingLevel,
		currentTool: readOptionalString(raw, "currentTool"),
		startedAt,
	};
}

/** Validate an instance record loaded from disk (external trust boundary). */
export function parseInstanceRecord(raw: unknown): InstanceRecord | undefined {
	if (!isRecord(raw)) return undefined;
	if (raw.version !== 1) return undefined;
	if (typeof raw.pid !== "number" || !Number.isInteger(raw.pid) || raw.pid <= 0) return undefined;
	if (typeof raw.app !== "string" || raw.app.length === 0) return undefined;
	if (typeof raw.mode !== "string" || !VALID_MODES.has(raw.mode)) return undefined;
	if (typeof raw.cwd !== "string" || raw.cwd.length === 0) return undefined;
	if (typeof raw.sessionId !== "string" || raw.sessionId.length === 0) return undefined;
	if (typeof raw.state !== "string" || !VALID_STATES.has(raw.state)) return undefined;
	if (typeof raw.activeToolCount !== "number" || !Number.isInteger(raw.activeToolCount) || raw.activeToolCount < 0) {
		return undefined;
	}
	if (typeof raw.startedAt !== "number" || !Number.isFinite(raw.startedAt)) return undefined;
	if (typeof raw.stateChangedAt !== "number" || !Number.isFinite(raw.stateChangedAt)) return undefined;
	if (typeof raw.updatedAt !== "number" || !Number.isFinite(raw.updatedAt)) return undefined;

	let model: InstanceModelInfo | undefined;
	if (raw.model !== undefined) {
		if (!isRecord(raw.model)) return undefined;
		const provider = readOptionalString(raw.model, "provider");
		const id = readOptionalString(raw.model, "id");
		if (provider && id) model = { provider, id };
	}

	const thinkingRaw = raw.thinkingLevel;
	const thinkingLevel =
		typeof thinkingRaw === "string" && VALID_THINKING_LEVELS.has(thinkingRaw)
			? (thinkingRaw as ThinkingLevel)
			: undefined;

	const blockedRaw = raw.blockedKind;
	const blockedKind =
		typeof blockedRaw === "string" && VALID_BLOCKED_KINDS.has(blockedRaw)
			? (blockedRaw as NonNullable<ProgramStatus["kind"]>)
			: undefined;

	let workers: InstanceWorkerInfo[] | undefined;
	if (Array.isArray(raw.workers) && raw.workers.length > 0) {
		const parsedWorkers: InstanceWorkerInfo[] = [];
		for (const item of raw.workers) {
			const parsedWorker = parseWorkerInfo(item);
			if (parsedWorker) parsedWorkers.push(parsedWorker);
		}
		if (parsedWorkers.length > 0) workers = parsedWorkers;
	}

	return {
		version: 1,
		pid: raw.pid,
		app: raw.app,
		mode: raw.mode as InstanceMode,
		cwd: raw.cwd,
		sessionId: raw.sessionId,
		sessionFile: readOptionalString(raw, "sessionFile"),
		sessionName: readOptionalString(raw, "sessionName"),
		model,
		thinkingLevel,
		state: raw.state as InstanceState,
		blockedKind,
		statusMessage: readOptionalString(raw, "statusMessage"),
		currentTask: readOptionalString(raw, "currentTask"),
		currentTool: readOptionalString(raw, "currentTool"),
		activeToolCount: raw.activeToolCount,
		...(workers ? { workers } : {}),
		startedAt: raw.startedAt,
		stateChangedAt: raw.stateChangedAt,
		updatedAt: raw.updatedAt,
		tmux: parseTmuxInfo(raw.tmux),
	};
}

function tmuxInfosEqual(a: InstanceTmuxInfo | undefined, b: InstanceTmuxInfo | undefined): boolean {
	if (a === b) return true;
	if (!a || !b) return false;
	return (
		a.paneId === b.paneId &&
		a.sessionName === b.sessionName &&
		a.windowId === b.windowId &&
		a.windowIndex === b.windowIndex &&
		a.windowName === b.windowName &&
		a.paneIndex === b.paneIndex &&
		a.paneTitle === b.paneTitle
	);
}

function workersEqual(
	a: readonly InstanceWorkerInfo[] | undefined,
	b: readonly InstanceWorkerInfo[] | undefined,
): boolean {
	if (a === b) return true;
	const lenA = a?.length ?? 0;
	const lenB = b?.length ?? 0;
	if (lenA !== lenB) return false;
	if (!a || !b) return true;
	for (let i = 0; i < lenA; i++) {
		const wa = a[i]!;
		const wb = b[i]!;
		if (
			wa.id !== wb.id ||
			wa.role !== wb.role ||
			wa.label !== wb.label ||
			wa.state !== wb.state ||
			wa.model?.provider !== wb.model?.provider ||
			wa.model?.id !== wb.model?.id ||
			wa.thinkingLevel !== wb.thinkingLevel ||
			wa.currentTool !== wb.currentTool ||
			wa.startedAt !== wb.startedAt
		) {
			return false;
		}
	}
	return true;
}

/** Field-by-field comparison ignoring updatedAt so unchanged snapshots skip disk writes. */
function instanceSnapshotsEqual(a: InstanceRecord | undefined, b: InstanceRecord): boolean {
	if (!a) return false;
	return (
		a.pid === b.pid &&
		a.app === b.app &&
		a.mode === b.mode &&
		a.cwd === b.cwd &&
		a.sessionId === b.sessionId &&
		a.sessionFile === b.sessionFile &&
		a.sessionName === b.sessionName &&
		a.model?.provider === b.model?.provider &&
		a.model?.id === b.model?.id &&
		a.thinkingLevel === b.thinkingLevel &&
		a.state === b.state &&
		a.blockedKind === b.blockedKind &&
		a.statusMessage === b.statusMessage &&
		a.currentTask === b.currentTask &&
		a.currentTool === b.currentTool &&
		a.activeToolCount === b.activeToolCount &&
		workersEqual(a.workers, b.workers) &&
		a.startedAt === b.startedAt &&
		a.stateChangedAt === b.stateChangedAt &&
		tmuxInfosEqual(a.tmux, b.tmux)
	);
}

/** Return true if a process with the given PID currently exists. */
export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 0) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

export function getInstanceFilePath(instancesDir: string, pid: number): string {
	return join(instancesDir, `${pid}.json`);
}

let tmpWriteCounter = 0;

/** Atomically write an instance record to disk. Ignores filesystem errors so reporting never crashes pi. */
export function writeInstanceRecord(instancesDir: string, record: InstanceRecord): void {
	try {
		mkdirSync(instancesDir, { recursive: true, mode: 0o700 });
		const targetPath = getInstanceFilePath(instancesDir, record.pid);
		const tmpPath = join(instancesDir, `.${record.pid}.${++tmpWriteCounter}.tmp`);
		writeFileSync(tmpPath, `${JSON.stringify(record)}\n`, { encoding: "utf-8", mode: 0o600 });
		renameSync(tmpPath, targetPath);
	} catch {
		// Best-effort status reporting must never break agent execution.
	}
}

/** Remove an instance's state file from disk. */
export function removeInstanceRecord(instancesDir: string, pid: number): void {
	try {
		rmSync(getInstanceFilePath(instancesDir, pid), { force: true });
	} catch {
		// Ignore cleanup errors on exit.
	}
}

/** True when this process runs inside a tmux pane. */
export function isInsideTmux(env: NodeJS.ProcessEnv = process.env): boolean {
	return Boolean(env.TMUX && env.TMUX_PANE);
}

function parseTmuxPaneLine(line: string): InstanceTmuxInfo | undefined {
	const parts = line.split("\t");
	if (parts.length < 6) return undefined;
	const [paneId, sessionName, windowId, windowIndexStr, windowName, paneIndexStr, paneTitle] = parts;
	const windowIndex = Number.parseInt(windowIndexStr ?? "", 10);
	const paneIndex = Number.parseInt(paneIndexStr ?? "", 10);
	if (!paneId || !sessionName || Number.isNaN(windowIndex) || Number.isNaN(paneIndex)) {
		return undefined;
	}
	return {
		paneId,
		sessionName,
		...(windowId ? { windowId } : {}),
		windowIndex,
		windowName: windowName ?? "",
		paneIndex,
		...(paneTitle ? { paneTitle } : {}),
	};
}

/** Resolve the current process's tmux coordinates asynchronously so startup is not blocked. */
export function resolveCurrentTmuxInfo(env: NodeJS.ProcessEnv = process.env): Promise<InstanceTmuxInfo | undefined> {
	const paneId = env.TMUX_PANE;
	if (!env.TMUX || !paneId) return Promise.resolve(undefined);

	return new Promise((resolve) => {
		let settled = false;
		const finish = (info: InstanceTmuxInfo | undefined) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(info);
		};

		const child = spawnProcess(
			"tmux",
			[
				"display-message",
				"-p",
				"-t",
				paneId,
				"#{pane_id}\t#{session_name}\t#{window_id}\t#{window_index}\t#{window_name}\t#{pane_index}\t#{pane_title}",
			],
			{ stdio: ["ignore", "pipe", "pipe"] },
		);

		let stdout = "";
		const timer = setTimeout(() => {
			try {
				child.kill();
			} catch {}
			finish(undefined);
		}, TMUX_TIMEOUT_MS);
		timer.unref();

		child.stdout.setEncoding("utf-8");
		child.stdout.on("data", (chunk: string) => {
			stdout += chunk;
		});
		child.on("error", () => finish(undefined));
		child.on("close", (code) => {
			if (code !== 0) {
				finish(undefined);
				return;
			}
			finish(parseTmuxPaneLine(stdout.trim()));
		});
	});
}

/** Query live tmux panes across all sessions. Returns an empty map when tmux is unavailable. */
export function queryAllTmuxPanes(): Map<string, LiveTmuxPane> {
	const panes = new Map<string, LiveTmuxPane>();
	const result = spawnProcessSync(
		"tmux",
		[
			"list-panes",
			"-a",
			"-F",
			"#{pane_id}\t#{session_id}\t#{session_name}\t#{window_id}\t#{window_index}\t#{window_name}\t#{pane_index}\t#{pane_active}\t#{window_active}\t#{session_attached}\t#{pane_title}",
		],
		{
			encoding: "utf-8",
			timeout: TMUX_TIMEOUT_MS,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
	if (result.status !== 0 || !result.stdout) return panes;

	for (const rawLine of result.stdout.split(/\r?\n/)) {
		if (!rawLine) continue;
		const parts = rawLine.split("\t");
		if (parts.length < 10) continue;
		const [
			paneId,
			sessionId,
			sessionName,
			windowId,
			windowIndexStr,
			windowName,
			paneIndexStr,
			paneActiveStr,
			windowActiveStr,
			sessionAttachedStr,
			paneTitle,
		] = parts;
		const windowIndex = Number.parseInt(windowIndexStr ?? "", 10);
		const paneIndex = Number.parseInt(paneIndexStr ?? "", 10);
		if (!paneId || !sessionId || !sessionName || !windowId || Number.isNaN(windowIndex) || Number.isNaN(paneIndex)) {
			continue;
		}
		panes.set(paneId, {
			paneId,
			sessionId,
			sessionName,
			windowId,
			windowIndex,
			windowName: windowName ?? "",
			paneIndex,
			paneTitle: paneTitle || undefined,
			paneActive: paneActiveStr === "1",
			windowActive: windowActiveStr === "1",
			sessionAttached: sessionAttachedStr !== "0" && sessionAttachedStr !== "",
		});
	}
	return panes;
}

export interface ListInstancesOptions {
	instancesDir?: string;
	checkAlive?: (pid: number) => boolean;
	pruneStale?: boolean;
	tmuxPanes?: ReadonlyMap<string, LiveTmuxPane>;
	includeTmux?: boolean;
}

/**
 * List all live pi instances, pruning stale state files from crashed processes and overlaying
 * fresh tmux session/window/pane coordinates when tmux is available.
 */
export function listLiveInstances(options: ListInstancesOptions = {}): LiveInstance[] {
	const instancesDir = options.instancesDir ?? getInstancesDir();
	const checkAlive = options.checkAlive ?? isProcessAlive;
	const pruneStale = options.pruneStale ?? true;

	let entries: string[];
	try {
		entries = readdirSync(instancesDir);
	} catch {
		return [];
	}

	const records: InstanceRecord[] = [];
	for (const entry of entries) {
		if (!entry.endsWith(".json")) continue;
		const filePath = join(instancesDir, entry);
		let raw: unknown;
		try {
			raw = JSON.parse(readFileSync(filePath, "utf-8"));
		} catch {
			if (pruneStale) {
				try {
					rmSync(filePath, { force: true });
				} catch {}
			}
			continue;
		}
		const record = parseInstanceRecord(raw);
		if (!record) {
			if (pruneStale) {
				try {
					rmSync(filePath, { force: true });
				} catch {}
			}
			continue;
		}
		if (!checkAlive(record.pid)) {
			if (pruneStale) {
				try {
					rmSync(filePath, { force: true });
				} catch {}
			}
			continue;
		}
		records.push(record);
	}

	const hasAnyTmux = records.some((record) => record.tmux !== undefined);
	const tmuxPanes =
		options.tmuxPanes ?? (options.includeTmux !== false && hasAnyTmux ? queryAllTmuxPanes() : undefined);

	return records.map((record): LiveInstance => {
		const livePane = record.tmux ? tmuxPanes?.get(record.tmux.paneId) : undefined;
		if (!livePane) return record;
		return {
			...record,
			tmux: {
				paneId: livePane.paneId,
				sessionName: livePane.sessionName,
				windowId: livePane.windowId,
				windowIndex: livePane.windowIndex,
				windowName: livePane.windowName,
				paneIndex: livePane.paneIndex,
				paneTitle: livePane.paneTitle ?? record.tmux?.paneTitle,
			},
			tmuxPaneActive: livePane.paneActive,
			tmuxWindowActive: livePane.windowActive,
			tmuxSessionAttached: livePane.sessionAttached,
		};
	});
}

function runTmuxCommand(args: string[]): InstanceActionResult {
	const result = spawnProcessSync("tmux", args, {
		encoding: "utf-8",
		timeout: TMUX_TIMEOUT_MS,
		stdio: ["ignore", "pipe", "pipe"],
	});
	if (result.status === 0) return { ok: true };
	const reason = result.error?.message || result.stderr.trim() || `tmux exited with status ${result.status ?? "?"}`;
	return { ok: false, error: reason };
}

/** Switch the active tmux client to the given pane. */
export function focusTmuxPane(paneId: string): InstanceActionResult {
	const switched = runTmuxCommand(["switch-client", "-t", paneId]);
	if (!switched.ok) return switched;
	runTmuxCommand(["select-window", "-t", paneId]);
	runTmuxCommand(["select-pane", "-t", paneId]);
	return { ok: true };
}

/** Spawn a new tmux window running pi in the requested directory and tmux session. */
export function spawnTmuxInstance(options: {
	cwd: string;
	tmuxSession?: string;
	command?: string;
}): InstanceActionResult {
	const args = ["new-window", "-d", "-c", options.cwd];
	if (options.tmuxSession) {
		args.push("-t", `${options.tmuxSession}:`);
	}
	const command = options.command ?? APP_NAME;
	args.push(command);
	const result = runTmuxCommand(args);
	if (!result.ok) return result;
	const where = options.tmuxSession ? `${options.tmuxSession} (${basename(options.cwd)})` : basename(options.cwd);
	return { ok: true, message: `Spawned ${command} in ${where}` };
}

/** Send a literal prompt followed by Enter to a tmux pane running pi. */
export function sendTmuxPrompt(paneId: string, prompt: string): InstanceActionResult {
	const trimmed = prompt.trim();
	if (!trimmed) return { ok: false, error: "Prompt is empty" };
	const typed = runTmuxCommand(["send-keys", "-t", paneId, "-l", "--", trimmed]);
	if (!typed.ok) return typed;
	const submitted = runTmuxCommand(["send-keys", "-t", paneId, "Enter"]);
	if (!submitted.ok) return submitted;
	return { ok: true, message: "Prompt sent" };
}

/** Interrupt a running pi instance (Escape via tmux for interactive panes, SIGINT otherwise). */
export function abortInstance(instance: LiveInstance): InstanceActionResult {
	if (instance.mode === "interactive" && instance.tmux?.paneId) {
		const res = runTmuxCommand(["send-keys", "-t", instance.tmux.paneId, "Escape"]);
		return res.ok ? { ok: true, message: `Sent interrupt to ${instance.tmux.sessionName}` } : res;
	}
	try {
		process.kill(instance.pid, "SIGINT");
		return { ok: true, message: `Sent SIGINT to pid ${instance.pid}` };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Gracefully stop a pi instance with SIGTERM. */
export function killInstance(pid: number): InstanceActionResult {
	try {
		process.kill(pid, "SIGTERM");
		return { ok: true, message: `Sent SIGTERM to pid ${pid}` };
	} catch (error) {
		return { ok: false, error: error instanceof Error ? error.message : String(error) };
	}
}

/** Escape `#` so untrusted task/tool text cannot inject tmux format or style sequences. */
export function escapeTmuxFormatText(text: string): string {
	return text.replace(/#/g, "##");
}

/** Count active (working + waiting) worker subagents on an instance. */
export function countActiveWorkers(instance: Pick<InstanceRecord, "workers">): number {
	if (!instance.workers || instance.workers.length === 0) return 0;
	let count = 0;
	for (const worker of instance.workers) {
		if (worker.state === "working" || worker.state === "waiting") count++;
	}
	return count;
}

/**
 * Format a compact tmux-styled status string for one pi instance (used in choose-tree / Prefix+w).
 * Uses `#[fg=default]` rather than `#[default]` so choose-tree's selection highlight background stays intact.
 */
export function formatTmuxPaneStatus(instance: LiveInstance): string {
	let badge: string;
	switch (instance.state) {
		case "working":
			badge = "#[fg=cyan,bold]● working#[fg=default,nobold]";
			break;
		case "blocked":
			badge = "#[fg=yellow,bold]! blocked#[fg=default,nobold]";
			break;
		case "error":
			badge = "#[fg=red,bold]✗ error#[fg=default,nobold]";
			break;
		case "done":
			badge = "#[fg=green]✓ done#[fg=default]";
			break;
		case "idle":
			badge = "#[fg=colour244]○ idle#[fg=default]";
			break;
	}

	const parts: string[] = [badge];
	const activeWorkers = countActiveWorkers(instance);
	if (activeWorkers > 0) {
		parts.push(`#[fg=yellow][${activeWorkers}w]#[fg=default]`);
	}
	if (instance.model) {
		parts.push(`#[fg=colour245]${escapeTmuxFormatText(truncateSingleLine(instance.model.id, 28))}#[fg=default]`);
	}

	const workingWorkerTool = instance.workers?.find((w) => w.state === "working" && w.currentTool)?.currentTool;
	const activity =
		instance.state === "working" && instance.currentTool
			? instance.currentTool
			: workingWorkerTool
				? workingWorkerTool
				: instance.statusMessage
					? instance.statusMessage
					: instance.sessionName || instance.currentTask;
	if (activity) {
		const color =
			instance.state === "error"
				? "red"
				: instance.state === "blocked"
					? "yellow"
					: instance.state === "working"
						? "colour117"
						: "colour244";
		parts.push(`#[fg=${color}]${escapeTmuxFormatText(truncateSingleLine(activity, 44))}#[fg=default]`);
	}

	return parts.join(" ");
}

/** Format a compact tmux-styled rollup for a session or multi-pi window in choose-tree. */
export function formatTmuxRollupStatus(instances: readonly LiveInstance[]): string {
	let working = 0;
	let blocked = 0;
	let errorCount = 0;
	let idle = 0;
	let activeWorkers = 0;
	for (const instance of instances) {
		if (instance.state === "working") working++;
		else if (instance.state === "blocked") blocked++;
		else if (instance.state === "error") errorCount++;
		else idle++;
		activeWorkers += countActiveWorkers(instance);
	}

	const parts: string[] = [];
	if (working > 0) parts.push(`#[fg=cyan,bold]● ${working} working#[fg=default,nobold]`);
	if (blocked > 0) parts.push(`#[fg=yellow,bold]! ${blocked} blocked#[fg=default,nobold]`);
	if (errorCount > 0) parts.push(`#[fg=red,bold]✗ ${errorCount} error#[fg=default,nobold]`);
	if (activeWorkers > 0) parts.push(`#[fg=yellow](${activeWorkers}w)#[fg=default]`);
	if (idle > 0) parts.push(`#[fg=colour244]○ ${idle} idle#[fg=default]`);
	return parts.join(" ");
}

/**
 * Build a single batched tmux argv (`cmd1 ; cmd2 ; ...`) that updates `@pi_status` (pane),
 * `@pi_window_status` (window), and `@pi_session_status` (session) across all live tmux panes,
 * clearing options from panes/windows/sessions with no live pi instance.
 */
export function buildTmuxSyncCommands(
	instances: readonly LiveInstance[],
	panes: ReadonlyMap<string, LiveTmuxPane>,
): string[] {
	const byPane = new Map<string, LiveInstance>();
	const byWindow = new Map<string, LiveInstance[]>();
	const bySession = new Map<string, LiveInstance[]>();

	for (const instance of instances) {
		const paneId = instance.tmux?.paneId;
		if (!paneId) continue;
		const livePane = panes.get(paneId);
		if (!livePane) continue;

		byPane.set(paneId, instance);

		const windowList = byWindow.get(livePane.windowId);
		if (windowList) windowList.push(instance);
		else byWindow.set(livePane.windowId, [instance]);

		const sessionList = bySession.get(livePane.sessionId);
		if (sessionList) sessionList.push(instance);
		else bySession.set(livePane.sessionId, [instance]);
	}

	const argv: string[] = [];
	const pushCmd = (...args: string[]) => {
		if (argv.length > 0) argv.push(";");
		argv.push(...args);
	};

	const seenWindows = new Set<string>();
	const seenSessions = new Set<string>();

	for (const pane of panes.values()) {
		const paneInstance = byPane.get(pane.paneId);
		if (paneInstance) {
			pushCmd("set-option", "-pq", "-t", pane.paneId, "@pi_status", formatTmuxPaneStatus(paneInstance));
		} else {
			pushCmd("set-option", "-puq", "-t", pane.paneId, "@pi_status");
		}

		if (!seenWindows.has(pane.windowId)) {
			seenWindows.add(pane.windowId);
			const windowInstances = byWindow.get(pane.windowId);
			if (windowInstances && windowInstances.length === 1) {
				pushCmd(
					"set-option",
					"-wq",
					"-t",
					pane.windowId,
					"@pi_window_status",
					formatTmuxPaneStatus(windowInstances[0]!),
				);
			} else if (windowInstances && windowInstances.length > 1) {
				pushCmd(
					"set-option",
					"-wq",
					"-t",
					pane.windowId,
					"@pi_window_status",
					formatTmuxRollupStatus(windowInstances),
				);
			} else {
				pushCmd("set-option", "-wuq", "-t", pane.windowId, "@pi_window_status");
			}
		}

		if (!seenSessions.has(pane.sessionId)) {
			seenSessions.add(pane.sessionId);
			const sessionInstances = bySession.get(pane.sessionId);
			if (sessionInstances && sessionInstances.length > 0) {
				pushCmd(
					"set-option",
					"-q",
					"-t",
					pane.sessionId,
					"@pi_session_status",
					formatTmuxRollupStatus(sessionInstances),
				);
			} else {
				pushCmd("set-option", "-uq", "-t", pane.sessionId, "@pi_session_status");
			}
		}
	}

	return argv;
}

/** Synchronize live pi instance status options (`@pi_status`, `@pi_window_status`, `@pi_session_status`) into tmux. */
export function syncTmuxInstanceOptions(options: ListInstancesOptions = {}): void {
	const panes = options.tmuxPanes ?? queryAllTmuxPanes();
	if (panes.size === 0) return;
	const instances = listLiveInstances({ ...options, tmuxPanes: panes });
	const argv = buildTmuxSyncCommands(instances, panes);
	if (argv.length === 0) return;
	spawnProcessSync("tmux", argv, {
		encoding: "utf-8",
		timeout: TMUX_TIMEOUT_MS,
		stdio: ["ignore", "ignore", "ignore"],
	});
}

function runTmuxBatchAsync(argv: string[]): void {
	if (argv.length === 0) return;
	const child = spawnProcess("tmux", argv, { stdio: "ignore" });
	child.unref();
	const timer = setTimeout(() => {
		try {
			child.kill();
		} catch {}
	}, TMUX_TIMEOUT_MS);
	timer.unref();
	child.on("error", () => clearTimeout(timer));
	child.on("close", () => clearTimeout(timer));
}

/**
 * Publishes live state for the current pi process into the shared instances directory.
 * Mirrors ProgramStatusReporter's state machine while adding model, task, active tool,
 * and tmux coordinates so external viewers and `/instances` show every running pi.
 */
export class InstanceReporter {
	private readonly mode: InstanceMode;
	private readonly source: InstanceReporterSource;
	private readonly instancesDir: string;
	private readonly pid: number;
	private readonly app: string;
	private readonly now: () => number;
	private readonly resolveTmux: () => Promise<InstanceTmuxInfo | undefined>;
	private readonly registerExitHook: boolean;
	private readonly attachGlobalWorkers: boolean;
	private readonly syncTmuxOptions: boolean;

	private readonly startedAt: number;
	private stateChangedAt: number;
	private lastState: InstanceState = "idle";
	private started = false;
	private disposed = false;

	private runActive = false;
	private compacting = false;
	private retryingMessage: string | undefined;
	private runResult: { state: "done" | "error"; message?: string } = { state: "done" };
	private restingStatus: { state: "idle" | "done" | "error"; message?: string } = { state: "idle" };
	private readonly blocked = new Map<string, BlockedStatus>();
	private readonly activeTools = new Map<string, string>();
	private currentTask: string | undefined;
	private tmux: InstanceTmuxInfo | undefined;
	private lastWritten: InstanceRecord | undefined;
	private exitHandler: (() => void) | undefined;
	private workerListener: (() => void) | undefined;
	private tmuxSyncTimer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: InstanceReporterOptions) {
		this.mode = options.mode;
		this.source = options.source;
		this.instancesDir = options.instancesDir ?? getInstancesDir();
		this.pid = options.pid ?? process.pid;
		this.app = options.app ?? APP_NAME;
		this.now = options.now ?? Date.now;
		this.resolveTmux = options.resolveTmux ?? (() => resolveCurrentTmuxInfo());
		this.registerExitHook = options.registerExitHook ?? true;
		this.attachGlobalWorkers = options.attachGlobalWorkers ?? true;
		// Default to syncing tmux options only when using real tmux discovery (not mocked unit tests).
		this.syncTmuxOptions = options.syncTmuxOptions ?? options.resolveTmux === undefined;
		this.startedAt = this.now();
		this.stateChangedAt = this.startedAt;
	}

	/** Begin publishing instance state and resolve tmux coordinates in the background. */
	start(): void {
		if (this.started || this.disposed) return;
		this.started = true;
		if (this.registerExitHook) {
			this.exitHandler = () => {
				removeInstanceRecord(this.instancesDir, this.pid);
			};
			process.on("exit", this.exitHandler);
		}
		if (this.attachGlobalWorkers) {
			this.workerListener = () => this.sync();
			processWorkerListeners.add(this.workerListener);
		}
		this.sync();
		void this.resolveTmux().then((info) => {
			if (this.disposed || !info) return;
			this.tmux = info;
			this.sync();
		});
	}

	/** Update state from an AgentSessionEvent and write if anything changed. */
	handleEvent(event: AgentSessionEvent): void {
		if (this.disposed) return;

		switch (event.type) {
			case "user_prompt_submitted": {
				const summary = summarizePromptTask(event.text);
				if (summary) this.currentTask = summary;
				break;
			}
			case "agent_start":
				this.runActive = true;
				this.retryingMessage = undefined;
				this.activeTools.clear();
				this.runResult = { state: "done" };
				break;
			case "tool_execution_start":
				this.activeTools.set(event.toolCallId, formatToolActivity(event.toolName, event.args));
				break;
			case "tool_execution_end":
				this.activeTools.delete(event.toolCallId);
				break;
			case "message_start":
				if (event.message.role === "user") {
					const text =
						typeof event.message.content === "string"
							? event.message.content
							: event.message.content
									.filter((part): part is { type: "text"; text: string } => part.type === "text")
									.map((part) => part.text)
									.join(" ");
					const summary = summarizePromptTask(text);
					if (summary) this.currentTask = summary;
				}
				break;
			case "message_end":
				if (event.message.role !== "assistant") return;
				this.retryingMessage = undefined;
				this.runResult =
					event.message.stopReason === "error"
						? { state: "error", message: firstLine(event.message.errorMessage, "Error") }
						: { state: "done" };
				break;
			case "auto_retry_start":
				this.retryingMessage = `Retrying (${event.attempt}/${event.maxAttempts})`;
				break;
			case "auto_retry_end":
				this.retryingMessage = undefined;
				break;
			case "compaction_start":
				this.compacting = true;
				break;
			case "compaction_end":
				this.compacting = false;
				if (this.runActive) {
					if (event.aborted) this.runResult = { state: "done" };
					else if (event.errorMessage) {
						this.runResult = { state: "error", message: firstLine(event.errorMessage, "Compaction failed") };
					}
				} else if (event.aborted) {
					this.restingStatus = { state: "idle" };
				} else if (event.reason === "manual") {
					this.restingStatus = event.errorMessage
						? { state: "error", message: firstLine(event.errorMessage, "Compaction failed") }
						: { state: "done" };
				}
				break;
			case "agent_settled":
				this.runActive = false;
				this.retryingMessage = undefined;
				this.activeTools.clear();
				this.restingStatus = event.aborted ? { state: "idle" } : this.runResult;
				break;
			case "session_info_changed":
			case "thinking_level_changed":
				break;
			default:
				return;
		}
		this.sync();
	}

	/** Report `blocked` while a dialog waits for user input. */
	setBlocked(source: string, status: BlockedStatus | undefined): void {
		if (this.disposed) return;
		this.blocked.delete(source);
		if (status) this.blocked.set(source, status);
		this.sync();
	}

	/** Reset transient run state after switching or starting a new session. */
	reset(): void {
		if (this.disposed) return;
		this.runActive = false;
		this.compacting = false;
		this.retryingMessage = undefined;
		this.activeTools.clear();
		this.currentTask = undefined;
		this.runResult = { state: "done" };
		this.restingStatus = { state: "idle" };
		this.sync();
	}

	/** Recompute the snapshot and atomically write it if any tracked field changed. */
	sync(): void {
		if (!this.started || this.disposed) return;
		const snapshot = this.buildSnapshot();
		if (instanceSnapshotsEqual(this.lastWritten, snapshot)) return;
		this.lastWritten = snapshot;
		writeInstanceRecord(this.instancesDir, snapshot);
		this.scheduleTmuxSync();
	}

	/** Remove the state file and stop reporting. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		if (this.tmuxSyncTimer) {
			clearTimeout(this.tmuxSyncTimer);
			this.tmuxSyncTimer = undefined;
		}
		if (this.workerListener) {
			processWorkerListeners.delete(this.workerListener);
			this.workerListener = undefined;
		}
		if (this.exitHandler) {
			process.off("exit", this.exitHandler);
			this.exitHandler = undefined;
		}
		removeInstanceRecord(this.instancesDir, this.pid);
		if (this.syncTmuxOptions && this.tmux?.paneId) {
			syncTmuxInstanceOptions({ instancesDir: this.instancesDir });
		}
	}

	private scheduleTmuxSync(): void {
		if (!this.syncTmuxOptions || !this.tmux?.paneId || this.tmuxSyncTimer) return;
		this.tmuxSyncTimer = setTimeout(() => {
			this.tmuxSyncTimer = undefined;
			if (this.disposed) return;
			const panes = queryAllTmuxPanes();
			if (panes.size === 0) return;
			const instances = listLiveInstances({ instancesDir: this.instancesDir, tmuxPanes: panes });
			runTmuxBatchAsync(buildTmuxSyncCommands(instances, panes));
		}, TMUX_SYNC_DEBOUNCE_MS);
		this.tmuxSyncTimer.unref();
	}

	private collectWorkers(): InstanceWorkerInfo[] | undefined {
		if (!this.attachGlobalWorkers || processWorkers.size === 0) return undefined;
		return [...processWorkers.values()].sort((a, b) => a.startedAt - b.startedAt);
	}

	private buildSnapshot(): InstanceRecord {
		const timestamp = this.now();
		const workers = this.collectWorkers();
		const { state, blockedKind, statusMessage } = this.resolveState(workers);
		if (state !== this.lastState) {
			this.lastState = state;
			this.stateChangedAt = timestamp;
		}

		const activeToolsList = [...this.activeTools.values()];
		const currentTool = activeToolsList.at(-1);
		const model = this.source.getModel();

		return {
			version: 1,
			pid: this.pid,
			app: this.app,
			mode: this.mode,
			cwd: this.source.getCwd(),
			sessionId: this.source.getSessionId(),
			sessionFile: this.source.getSessionFile(),
			sessionName: this.source.getSessionName(),
			model: model ? { provider: model.provider, id: model.id } : undefined,
			thinkingLevel: this.source.getThinkingLevel(),
			state,
			blockedKind,
			statusMessage,
			currentTask: this.currentTask,
			currentTool,
			activeToolCount: activeToolsList.length,
			...(workers ? { workers } : {}),
			startedAt: this.startedAt,
			stateChangedAt: this.stateChangedAt,
			updatedAt: timestamp,
			tmux: this.tmux,
		};
	}

	private resolveState(workers: readonly InstanceWorkerInfo[] | undefined): {
		state: InstanceState;
		blockedKind?: NonNullable<ProgramStatus["kind"]>;
		statusMessage?: string;
	} {
		const blocked = [...this.blocked.values()].at(-1);
		if (blocked) {
			return {
				state: "blocked",
				blockedKind: blocked.kind,
				statusMessage: firstLine(blocked.message, "Waiting for input"),
			};
		}
		if (this.compacting) {
			return { state: "working", statusMessage: "Compacting context" };
		}
		if (this.runActive) {
			return { state: "working", statusMessage: this.retryingMessage };
		}
		if (workers && workers.length > 0) {
			const workingWorkers = workers.filter((w) => w.state === "working").length;
			if (workingWorkers > 0) {
				return {
					state: "working",
					statusMessage: `${workingWorkers} worker${workingWorkers === 1 ? "" : "s"} active`,
				};
			}
			const waitingWorkers = workers.filter((w) => w.state === "waiting").length;
			if (waitingWorkers > 0) {
				return {
					state: "blocked",
					blockedKind: "question",
					statusMessage: `${waitingWorkers} worker${waitingWorkers === 1 ? "" : "s"} waiting`,
				};
			}
		}
		return { state: this.restingStatus.state, statusMessage: this.restingStatus.message };
	}
}
