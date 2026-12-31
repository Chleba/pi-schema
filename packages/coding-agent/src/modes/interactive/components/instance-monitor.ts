import type { FSWatcher } from "node:fs";
import {
	type Component,
	Container,
	type Focusable,
	getKeybindings,
	Input,
	Spacer,
	truncateToWidth,
	visibleWidth,
} from "@earendil-works/pi-tui";
import { getInstancesDir } from "../../../config.ts";
import {
	abortInstance,
	countActiveWorkers,
	focusTmuxPane,
	type InstanceActionResult,
	type InstanceState,
	type InstanceWorkerInfo,
	isInsideTmux,
	killInstance,
	type LiveInstance,
	listLiveInstances,
	sendTmuxPrompt,
	spawnTmuxInstance,
} from "../../../core/instance-registry.ts";
import { closeWatcher, watchWithErrorHandler } from "../../../utils/fs-watch.ts";
import { shortenHomePath } from "../../../utils/paths.ts";
import { theme } from "../theme/theme.ts";
import { DynamicBorder } from "./dynamic-border.ts";
import { keyHint } from "./keybinding-hints.ts";

export type InstanceGroupMode = "tmux" | "project";
export type InstanceStatusFilter = "all" | "active" | "blocked";

export interface InstanceGroup {
	key: string;
	label: string;
	tmuxSession?: string;
	cwd?: string;
	instances: LiveInstance[];
	workingCount: number;
	blockedCount: number;
	errorCount: number;
	idleCount: number;
	workerCount: number;
}

export type InstanceTreeRow =
	| {
			kind: "group";
			key: string;
			group: InstanceGroup;
			collapsed: boolean;
	  }
	| {
			kind: "instance";
			key: string;
			group: InstanceGroup;
			instance: LiveInstance;
			isLast: boolean;
	  }
	| {
			kind: "worker";
			key: string;
			group: InstanceGroup;
			instance: LiveInstance;
			worker: InstanceWorkerInfo;
			parentIsLast: boolean;
			isLast: boolean;
	  };

export interface InstanceMonitorActions {
	listInstances: () => LiveInstance[];
	focusPane: (paneId: string) => InstanceActionResult;
	spawnInstance: (options: { cwd: string; tmuxSession?: string }) => InstanceActionResult;
	sendPrompt: (paneId: string, prompt: string) => InstanceActionResult;
	abortInstance: (instance: LiveInstance) => InstanceActionResult;
	killInstance: (pid: number) => InstanceActionResult;
}

export interface InstanceMonitorOptions {
	instancesDir?: string;
	currentPid?: number;
	currentTmuxPane?: string;
	fallbackCwd?: string;
	initialFilter?: InstanceStatusFilter;
	initialGroupMode?: InstanceGroupMode;
	maxVisibleRows?: number;
	enableLiveUpdates?: boolean;
	now?: () => number;
	actions?: Partial<InstanceMonitorActions>;
	onJump?: (instance: LiveInstance) => void;
	onClose?: () => void;
	requestRender?: () => void;
}

const SPINNER_FRAMES = ["⠋", "⠙", "⠹", "⠸", "⠼", "⠴", "⠦", "⠧", "⠇", "⠏"] as const;
const REFRESH_INTERVAL_MS = 1000;
const WATCH_DEBOUNCE_MS = 80;
const STATUS_MESSAGE_TTL_MS = 3500;
const OTHER_GROUP_KEY = "other";

const STATE_PRIORITY: Record<InstanceState, number> = {
	working: 0,
	blocked: 1,
	error: 2,
	done: 3,
	idle: 4,
};

/** Format elapsed milliseconds as a compact duration string (e.g. "12s", "4m", "2h", "3d"). */
export function formatElapsedDuration(ms: number): string {
	const seconds = Math.max(0, Math.floor(ms / 1000));
	if (seconds < 60) return `${seconds}s`;
	const minutes = Math.floor(seconds / 60);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	if (hours < 24) return `${hours}h`;
	const days = Math.floor(hours / 24);
	return `${days}d`;
}

function matchesStatusFilter(instance: LiveInstance, filter: InstanceStatusFilter): boolean {
	switch (filter) {
		case "all":
			return true;
		case "active":
			return instance.state === "working" || instance.state === "blocked";
		case "blocked":
			return instance.state === "blocked" || instance.state === "error";
	}
}

function matchesSearchQuery(instance: LiveInstance, tokens: readonly string[]): boolean {
	if (tokens.length === 0) return true;
	const workerTokens =
		instance.workers?.flatMap((worker) => [
			worker.id,
			worker.role,
			worker.label,
			worker.state,
			worker.model ? `${worker.model.provider}/${worker.model.id}` : undefined,
			worker.currentTool,
		]) ?? [];
	const haystack = [
		instance.tmux?.sessionName,
		instance.tmux?.windowName,
		instance.tmux ? `${instance.tmux.windowIndex}:${instance.tmux.paneIndex}` : undefined,
		instance.cwd,
		shortenHomePath(instance.cwd),
		instance.sessionName,
		instance.model ? `${instance.model.provider}/${instance.model.id}` : undefined,
		instance.thinkingLevel,
		instance.state,
		instance.mode,
		instance.currentTool,
		instance.currentTask,
		instance.statusMessage,
		String(instance.pid),
		...workerTokens,
	]
		.filter((part): part is string => Boolean(part))
		.join(" ")
		.toLowerCase();

	return tokens.every((token) => haystack.includes(token));
}

/** Group, sort, and flatten live instances into navigable tree rows. */
export function buildInstanceTreeRows(
	instances: readonly LiveInstance[],
	groupMode: InstanceGroupMode,
	filter: InstanceStatusFilter,
	query: string,
	collapsedGroups: ReadonlySet<string>,
): { groups: InstanceGroup[]; rows: InstanceTreeRow[] } {
	const tokens = query
		.trim()
		.toLowerCase()
		.split(/\s+/)
		.filter((token) => token.length > 0);

	const filtered = instances.filter(
		(instance) => matchesStatusFilter(instance, filter) && matchesSearchQuery(instance, tokens),
	);

	const byGroup = new Map<string, InstanceGroup>();
	for (const instance of filtered) {
		let key: string;
		let label: string;
		let tmuxSession: string | undefined;
		let cwd: string | undefined;

		if (groupMode === "tmux") {
			if (instance.tmux) {
				key = `tmux:${instance.tmux.sessionName}`;
				label = instance.tmux.sessionName;
				tmuxSession = instance.tmux.sessionName;
			} else {
				key = OTHER_GROUP_KEY;
				label = "(not in tmux)";
			}
		} else {
			key = `project:${instance.cwd}`;
			label = shortenHomePath(instance.cwd);
			cwd = instance.cwd;
		}

		let group = byGroup.get(key);
		if (!group) {
			group = {
				key,
				label,
				tmuxSession,
				cwd,
				instances: [],
				workingCount: 0,
				blockedCount: 0,
				errorCount: 0,
				idleCount: 0,
				workerCount: 0,
			};
			byGroup.set(key, group);
		}
		group.instances.push(instance);
		if (instance.state === "working") group.workingCount++;
		else if (instance.state === "blocked") group.blockedCount++;
		else if (instance.state === "error") group.errorCount++;
		else group.idleCount++;
		group.workerCount += countActiveWorkers(instance);
	}

	const groups = [...byGroup.values()];
	for (const group of groups) {
		group.instances.sort((a, b) => {
			if (groupMode === "tmux" && a.tmux && b.tmux) {
				if (a.tmux.windowIndex !== b.tmux.windowIndex) return a.tmux.windowIndex - b.tmux.windowIndex;
				if (a.tmux.paneIndex !== b.tmux.paneIndex) return a.tmux.paneIndex - b.tmux.paneIndex;
			}
			const priorityDiff = STATE_PRIORITY[a.state] - STATE_PRIORITY[b.state];
			if (priorityDiff !== 0) return priorityDiff;
			return b.stateChangedAt - a.stateChangedAt;
		});
	}

	groups.sort((a, b) => {
		if (a.key === OTHER_GROUP_KEY && b.key !== OTHER_GROUP_KEY) return 1;
		if (b.key === OTHER_GROUP_KEY && a.key !== OTHER_GROUP_KEY) return -1;
		const aActive = a.workingCount + a.blockedCount;
		const bActive = b.workingCount + b.blockedCount;
		if (aActive !== bActive) return bActive - aActive;
		if (a.workingCount !== b.workingCount) return b.workingCount - a.workingCount;
		return a.label.localeCompare(b.label);
	});

	const rows: InstanceTreeRow[] = [];
	for (const group of groups) {
		// Expand automatically when searching so matches are immediately visible.
		const collapsed = tokens.length === 0 && collapsedGroups.has(group.key);
		rows.push({ kind: "group", key: `group:${group.key}`, group, collapsed });
		if (collapsed) continue;
		for (let i = 0; i < group.instances.length; i++) {
			const instance = group.instances[i]!;
			const instanceIsLast = i === group.instances.length - 1;
			rows.push({
				kind: "instance",
				key: `instance:${instance.pid}`,
				group,
				instance,
				isLast: instanceIsLast,
			});
			const workers = instance.workers ?? [];
			for (let j = 0; j < workers.length; j++) {
				const worker = workers[j]!;
				rows.push({
					kind: "worker",
					key: `worker:${instance.pid}:${worker.id}`,
					group,
					instance,
					worker,
					parentIsLast: instanceIsLast,
					isLast: j === workers.length - 1,
				});
			}
		}
	}

	return { groups, rows };
}

function summarizeGroupCounts(group: InstanceGroup): string {
	const parts: string[] = [];
	if (group.workingCount > 0) parts.push(theme.fg("accent", `${group.workingCount} working`));
	if (group.blockedCount > 0) parts.push(theme.fg("warning", `${group.blockedCount} blocked`));
	if (group.errorCount > 0) parts.push(theme.fg("error", `${group.errorCount} error`));
	if (group.workerCount > 0) {
		parts.push(theme.fg("warning", `${group.workerCount} worker${group.workerCount === 1 ? "" : "s"}`));
	}
	if (group.idleCount > 0) parts.push(theme.fg("muted", `${group.idleCount} idle`));
	return parts.join(theme.fg("dim", " · "));
}

function formatStateBadge(state: InstanceState, spinnerFrame: string): string {
	switch (state) {
		case "working":
			return theme.fg("accent", `${spinnerFrame} working`);
		case "blocked":
			return theme.fg("warning", "! blocked");
		case "error":
			return theme.fg("error", "✗ error");
		case "done":
			return theme.fg("success", "✓ done");
		case "idle":
			return theme.fg("muted", "○ idle");
	}
}

function formatModelLabel(instance: LiveInstance): string {
	if (!instance.model) return theme.fg("dim", "no model");
	const base = `${instance.model.provider}/${instance.model.id}`;
	const thinking =
		instance.thinkingLevel && instance.thinkingLevel !== "off"
			? ` ${theme.fg("dim", `[${instance.thinkingLevel}]`)}`
			: "";
	return theme.fg("muted", base) + thinking;
}

function buildDetailLine(instance: LiveInstance, groupMode: InstanceGroupMode): string {
	const parts: string[] = [];

	if (instance.state === "working" && instance.currentTool) {
		const extra = instance.activeToolCount > 1 ? ` (+${instance.activeToolCount - 1})` : "";
		parts.push(theme.fg("toolTitle", `${instance.currentTool}${extra}`));
	} else if (instance.statusMessage) {
		const color = instance.state === "error" ? "error" : instance.state === "blocked" ? "warning" : "accent";
		parts.push(theme.fg(color, instance.statusMessage));
	}

	if (instance.sessionName) {
		parts.push(theme.fg("text", instance.sessionName));
	}
	if (instance.currentTask && instance.currentTask !== instance.sessionName) {
		parts.push(theme.fg("muted", `"${instance.currentTask}"`));
	}
	if (groupMode === "tmux") {
		parts.push(theme.fg("dim", shortenHomePath(instance.cwd)));
	}
	if (parts.length === 0) {
		parts.push(theme.fg("dim", `pid ${instance.pid}`));
	}

	return parts.join(theme.fg("dim", " · "));
}

function describeInstanceTarget(instance: LiveInstance): string {
	if (instance.tmux) {
		const win = instance.tmux.windowName ? ` (${instance.tmux.windowName})` : "";
		return `${instance.tmux.sessionName}:${instance.tmux.windowIndex}.${instance.tmux.paneIndex}${win}`;
	}
	return `pid ${instance.pid}`;
}

type MonitorMode = "list" | "prompt";

/**
 * Live TUI tree showing all running pi instances across tmux sessions and projects,
 * with status, model, active tool/task, elapsed time, filtering, jump-to-pane,
 * spawn, prompt broadcast, interrupt, and graceful stop actions.
 */
export class InstanceMonitorComponent extends Container implements Focusable {
	private readonly instancesDir: string;
	private readonly currentPid: number;
	private readonly currentTmuxPane: string | undefined;
	private readonly fallbackCwd: string;
	private readonly now: () => number;
	private readonly maxVisibleRows: number;
	private readonly actions: InstanceMonitorActions;
	private readonly onJump?: (instance: LiveInstance) => void;
	private readonly onClose?: () => void;
	private readonly requestRender: () => void;

	private readonly searchInput = new Input();
	private readonly promptInput = new Input();

	private instances: LiveInstance[] = [];
	private rows: InstanceTreeRow[] = [];
	private selectedIndex = 0;
	private selectedRowKey: string | undefined;
	private groupMode: InstanceGroupMode;
	private groupModeExplicit: boolean;
	private statusFilter: InstanceStatusFilter;
	private readonly collapsedGroups = new Set<string>();
	private spinnerIndex = 0;

	private mode: MonitorMode = "list";
	private promptTarget: LiveInstance | undefined;
	private confirmingKillPid: number | undefined;
	private statusMessage: { type: "info" | "error"; message: string } | undefined;
	private statusTimeout: ReturnType<typeof setTimeout> | undefined;

	private watcher: FSWatcher | null = null;
	private watchDebounce: ReturnType<typeof setTimeout> | undefined;
	private refreshTimer: ReturnType<typeof setInterval> | undefined;
	private disposed = false;

	private _focused = false;
	get focused(): boolean {
		return this._focused;
	}
	set focused(value: boolean) {
		this._focused = value;
		this.searchInput.focused = value && this.mode === "list";
		this.promptInput.focused = value && this.mode === "prompt";
	}

	get capturesViewportInput(): boolean {
		return this.mode === "list";
	}

	constructor(options: InstanceMonitorOptions = {}) {
		super();
		this.instancesDir = options.instancesDir ?? getInstancesDir();
		this.currentPid = options.currentPid ?? process.pid;
		this.currentTmuxPane = options.currentTmuxPane ?? process.env.TMUX_PANE;
		this.fallbackCwd = options.fallbackCwd ?? process.cwd();
		this.now = options.now ?? Date.now;
		this.maxVisibleRows = options.maxVisibleRows ?? 14;
		this.statusFilter = options.initialFilter ?? "all";
		this.groupModeExplicit = options.initialGroupMode !== undefined;
		this.groupMode = options.initialGroupMode ?? (isInsideTmux() ? "tmux" : "project");
		this.onJump = options.onJump;
		this.onClose = options.onClose;
		this.requestRender = options.requestRender ?? (() => {});

		const dir = this.instancesDir;
		this.actions = {
			listInstances: options.actions?.listInstances ?? (() => listLiveInstances({ instancesDir: dir })),
			focusPane: options.actions?.focusPane ?? focusTmuxPane,
			spawnInstance: options.actions?.spawnInstance ?? spawnTmuxInstance,
			sendPrompt: options.actions?.sendPrompt ?? sendTmuxPrompt,
			abortInstance: options.actions?.abortInstance ?? abortInstance,
			killInstance: options.actions?.killInstance ?? killInstance,
		};

		this.promptInput.onSubmit = (value) => {
			this.submitPrompt(value);
		};
		this.promptInput.onEscape = () => {
			this.exitPromptMode();
		};

		this.refreshInstances();

		const border = new DynamicBorder();
		const body: Component = {
			invalidate: () => {},
			render: (width: number) => this.renderBody(width),
		};
		this.addChild(border);
		this.addChild(body);
		this.addChild(new Spacer(1));
		this.addChild(border);

		if (options.enableLiveUpdates !== false) {
			this.startLiveUpdates();
		}
	}

	/** Stop background watchers and timers. */
	dispose(): void {
		if (this.disposed) return;
		this.disposed = true;
		closeWatcher(this.watcher);
		this.watcher = null;
		if (this.watchDebounce) {
			clearTimeout(this.watchDebounce);
			this.watchDebounce = undefined;
		}
		if (this.refreshTimer) {
			clearInterval(this.refreshTimer);
			this.refreshTimer = undefined;
		}
		if (this.statusTimeout) {
			clearTimeout(this.statusTimeout);
			this.statusTimeout = undefined;
		}
	}

	/** Reload live instances and rebuild visible tree rows while preserving selection. */
	refreshInstances(): void {
		this.instances = this.actions.listInstances();
		if (!this.groupModeExplicit) {
			const hasTmux = this.instances.some((instance) => instance.tmux !== undefined);
			if (hasTmux) this.groupMode = "tmux";
		}
		this.rebuildRows();
	}

	getSelectedRow(): InstanceTreeRow | undefined {
		return this.rows[this.selectedIndex];
	}

	getRows(): readonly InstanceTreeRow[] {
		return this.rows;
	}

	private startLiveUpdates(): void {
		const scheduleRefresh = () => {
			if (this.disposed || this.watchDebounce) return;
			this.watchDebounce = setTimeout(() => {
				this.watchDebounce = undefined;
				if (this.disposed) return;
				this.refreshInstances();
				this.requestRender();
			}, WATCH_DEBOUNCE_MS);
			this.watchDebounce.unref();
		};

		this.watcher = watchWithErrorHandler(
			this.instancesDir,
			() => scheduleRefresh(),
			() => {
				closeWatcher(this.watcher);
				this.watcher = null;
			},
		);

		this.refreshTimer = setInterval(() => {
			if (this.disposed) return;
			this.spinnerIndex = (this.spinnerIndex + 1) % SPINNER_FRAMES.length;
			this.refreshInstances();
			this.requestRender();
		}, REFRESH_INTERVAL_MS);
		this.refreshTimer.unref();
	}

	private rebuildRows(): void {
		const { rows } = buildInstanceTreeRows(
			this.instances,
			this.groupMode,
			this.statusFilter,
			this.searchInput.getValue(),
			this.collapsedGroups,
		);
		this.rows = rows;

		if (this.confirmingKillPid !== undefined) {
			const stillExists = this.instances.some((instance) => instance.pid === this.confirmingKillPid);
			if (!stillExists) this.confirmingKillPid = undefined;
		}

		if (rows.length === 0) {
			this.selectedIndex = 0;
			this.selectedRowKey = undefined;
			return;
		}

		if (this.selectedRowKey) {
			const preserved = rows.findIndex((row) => row.key === this.selectedRowKey);
			if (preserved !== -1) {
				this.selectedIndex = preserved;
				return;
			}
		}

		// Default to the first instance row rather than a group header when no prior selection exists.
		const firstInstance = rows.findIndex((row) => row.kind === "instance");
		this.selectedIndex = firstInstance !== -1 ? firstInstance : Math.min(this.selectedIndex, rows.length - 1);
		this.selectedRowKey = rows[this.selectedIndex]?.key;
	}

	private selectIndex(nextIndex: number): void {
		if (this.rows.length === 0) {
			this.selectedIndex = 0;
			this.selectedRowKey = undefined;
			return;
		}
		this.selectedIndex = Math.max(0, Math.min(this.rows.length - 1, nextIndex));
		this.selectedRowKey = this.rows[this.selectedIndex]?.key;
	}

	private setStatus(type: "info" | "error", message: string): void {
		if (this.statusTimeout) {
			clearTimeout(this.statusTimeout);
			this.statusTimeout = undefined;
		}
		this.statusMessage = { type, message };
		this.statusTimeout = setTimeout(() => {
			this.statusMessage = undefined;
			this.statusTimeout = undefined;
			this.requestRender();
		}, STATUS_MESSAGE_TTL_MS);
		this.statusTimeout.unref();
	}

	private enterPromptMode(instance: LiveInstance): void {
		if (!instance.tmux?.paneId) {
			this.setStatus("error", "Sending prompts requires a tmux pane");
			return;
		}
		this.mode = "prompt";
		this.promptTarget = instance;
		this.promptInput.setValue("");
		this.searchInput.focused = false;
		this.promptInput.focused = this._focused;
	}

	private exitPromptMode(): void {
		this.mode = "list";
		this.promptTarget = undefined;
		this.promptInput.setValue("");
		this.promptInput.focused = false;
		this.searchInput.focused = this._focused;
	}

	private submitPrompt(text: string): void {
		const target = this.promptTarget;
		this.exitPromptMode();
		if (!target?.tmux?.paneId) return;
		const trimmed = text.trim();
		if (!trimmed) return;
		const result = this.actions.sendPrompt(target.tmux.paneId, trimmed);
		if (result.ok) {
			this.setStatus("info", `Sent prompt to ${describeInstanceTarget(target)}`);
		} else {
			this.setStatus("error", result.error);
		}
	}

	private getSelectedInstance(): LiveInstance | undefined {
		const row = this.rows[this.selectedIndex];
		if (!row || row.kind === "group") return undefined;
		return row.instance;
	}

	handleInput(data: string): void {
		const kb = getKeybindings();

		if (this.mode === "prompt") {
			if (kb.matches(data, "tui.select.cancel")) {
				this.exitPromptMode();
				return;
			}
			this.promptInput.handleInput(data);
			return;
		}

		if (this.confirmingKillPid !== undefined) {
			const pid = this.confirmingKillPid;
			if (kb.matches(data, "tui.select.confirm") || kb.matches(data, "app.instances.kill")) {
				this.confirmingKillPid = undefined;
				const result = this.actions.killInstance(pid);
				if (result.ok) {
					this.setStatus("info", result.message ?? `Stopped pid ${pid}`);
					this.refreshInstances();
				} else {
					this.setStatus("error", result.error);
				}
				return;
			}
			if (kb.matches(data, "tui.select.cancel")) {
				this.confirmingKillPid = undefined;
				return;
			}
			// Any other key cancels confirmation without performing a destructive action.
			this.confirmingKillPid = undefined;
			return;
		}

		if (kb.matches(data, "tui.select.cancel")) {
			this.onClose?.();
			return;
		}

		if (kb.matches(data, "tui.input.tab")) {
			this.groupModeExplicit = true;
			this.groupMode = this.groupMode === "tmux" ? "project" : "tmux";
			this.rebuildRows();
			return;
		}

		if (kb.matches(data, "app.instances.toggleFilter")) {
			this.statusFilter =
				this.statusFilter === "all" ? "active" : this.statusFilter === "active" ? "blocked" : "all";
			this.rebuildRows();
			return;
		}

		if (kb.matches(data, "app.instances.spawn")) {
			const selected = this.rows[this.selectedIndex];
			let cwd = this.fallbackCwd;
			let tmuxSession: string | undefined;
			if (selected?.kind === "instance" || selected?.kind === "worker") {
				cwd = selected.instance.cwd;
				tmuxSession = selected.instance.tmux?.sessionName;
			} else if (selected?.kind === "group") {
				cwd = selected.group.cwd ?? selected.group.instances[0]?.cwd ?? this.fallbackCwd;
				tmuxSession = selected.group.tmuxSession;
			}
			const result = this.actions.spawnInstance({ cwd, tmuxSession });
			if (result.ok) {
				this.setStatus("info", result.message ?? "Spawned new pi instance");
			} else {
				this.setStatus("error", result.error);
			}
			return;
		}

		if (kb.matches(data, "app.instances.sendPrompt")) {
			const instance = this.getSelectedInstance();
			if (!instance) {
				this.setStatus("error", "Select an instance to send a prompt");
				return;
			}
			this.enterPromptMode(instance);
			return;
		}

		if (kb.matches(data, "app.instances.abort")) {
			const instance = this.getSelectedInstance();
			if (!instance) {
				this.setStatus("error", "Select an instance to interrupt");
				return;
			}
			if (instance.pid === this.currentPid) {
				this.setStatus("error", "Cannot interrupt the current instance from this view");
				return;
			}
			const result = this.actions.abortInstance(instance);
			if (result.ok) {
				this.setStatus("info", result.message ?? `Interrupted pid ${instance.pid}`);
			} else {
				this.setStatus("error", result.error);
			}
			return;
		}

		if (kb.matches(data, "app.instances.kill")) {
			const instance = this.getSelectedInstance();
			if (!instance) {
				this.setStatus("error", "Select an instance to stop");
				return;
			}
			if (instance.pid === this.currentPid) {
				this.setStatus("error", "Use /quit to exit the current instance");
				return;
			}
			this.confirmingKillPid = instance.pid;
			return;
		}

		if (kb.matches(data, "app.tree.foldOrUp")) {
			const selected = this.rows[this.selectedIndex];
			if (selected?.kind === "group" && !selected.collapsed) {
				this.collapsedGroups.add(selected.group.key);
				this.rebuildRows();
			} else if (selected?.kind === "worker") {
				const parentInstanceIndex = this.rows.findIndex(
					(row) => row.kind === "instance" && row.instance.pid === selected.instance.pid,
				);
				if (parentInstanceIndex !== -1) this.selectIndex(parentInstanceIndex);
			} else if (selected?.kind === "instance") {
				const parentIndex = this.rows.findIndex(
					(row) => row.kind === "group" && row.group.key === selected.group.key,
				);
				if (parentIndex !== -1) this.selectIndex(parentIndex);
			}
			return;
		}

		if (kb.matches(data, "app.tree.unfoldOrDown")) {
			const selected = this.rows[this.selectedIndex];
			if (selected?.kind === "group" && selected.collapsed) {
				this.collapsedGroups.delete(selected.group.key);
				this.rebuildRows();
			} else if (selected?.kind === "group" && this.selectedIndex + 1 < this.rows.length) {
				this.selectIndex(this.selectedIndex + 1);
			}
			return;
		}

		if (kb.matches(data, "tui.select.up")) {
			this.selectIndex(this.selectedIndex - 1);
			return;
		}

		if (kb.matches(data, "tui.select.down")) {
			this.selectIndex(this.selectedIndex + 1);
			return;
		}

		if (kb.matches(data, "tui.select.pageUp")) {
			this.selectIndex(this.selectedIndex - Math.max(1, Math.floor(this.maxVisibleRows / 2)));
			return;
		}

		if (kb.matches(data, "tui.select.pageDown")) {
			this.selectIndex(this.selectedIndex + Math.max(1, Math.floor(this.maxVisibleRows / 2)));
			return;
		}

		if (kb.matches(data, "tui.select.confirm")) {
			const selected = this.rows[this.selectedIndex];
			if (!selected) return;
			if (selected.kind === "group") {
				if (this.collapsedGroups.has(selected.group.key)) {
					this.collapsedGroups.delete(selected.group.key);
				} else {
					this.collapsedGroups.add(selected.group.key);
				}
				this.rebuildRows();
				return;
			}
			const target = selected.instance;
			if (!target.tmux?.paneId) {
				this.setStatus("error", `pid ${target.pid} is not running inside tmux`);
				return;
			}
			const focused = this.actions.focusPane(target.tmux.paneId);
			if (!focused.ok) {
				this.setStatus("error", focused.error);
				return;
			}
			this.onJump?.(target);
			return;
		}

		const prevQuery = this.searchInput.getValue();
		this.searchInput.handleInput(data);
		if (this.searchInput.getValue() !== prevQuery) {
			this.selectedRowKey = undefined;
			this.rebuildRows();
		}
	}

	private renderBody(width: number): string[] {
		const lines: string[] = [];
		lines.push(...this.renderHeader(width));
		lines.push("");

		if (this.mode === "prompt" && this.promptTarget) {
			const promptLabel = theme.fg("accent", `Prompt -> ${describeInstanceTarget(this.promptTarget)}:`);
			lines.push(truncateToWidth(promptLabel, width, "…"));
			lines.push(...this.promptInput.render(width));
			lines.push("");
		} else {
			lines.push(...this.searchInput.render(width));
			lines.push("");
		}

		lines.push(...this.renderTree(width));
		return lines;
	}

	private renderHeader(width: number): string[] {
		let working = 0;
		let blocked = 0;
		let errorCount = 0;
		let idle = 0;
		let activeWorkers = 0;
		for (const instance of this.instances) {
			if (instance.state === "working") working++;
			else if (instance.state === "blocked") blocked++;
			else if (instance.state === "error") errorCount++;
			else idle++;
			activeWorkers += countActiveWorkers(instance);
		}

		const countParts: string[] = [];
		if (working > 0) countParts.push(theme.fg("accent", `● ${working} working`));
		if (blocked > 0) countParts.push(theme.fg("warning", `! ${blocked} blocked`));
		if (errorCount > 0) countParts.push(theme.fg("error", `✗ ${errorCount} error`));
		if (activeWorkers > 0) {
			countParts.push(theme.fg("warning", `${activeWorkers} worker${activeWorkers === 1 ? "" : "s"}`));
		}
		if (idle > 0 || countParts.length === 0) countParts.push(theme.fg("muted", `○ ${idle} idle`));

		const leftRaw = `${theme.bold("Instances")}  ${countParts.join(theme.fg("dim", " · "))}`;

		const groupText =
			this.groupMode === "tmux"
				? `${theme.fg("accent", "◉ Tmux")}${theme.fg("muted", " | ○ Project")}`
				: `${theme.fg("muted", "○ Tmux | ")}${theme.fg("accent", "◉ Project")}`;
		const filterLabel =
			this.statusFilter === "all" ? "All" : this.statusFilter === "active" ? "Active" : "Blocked/Err";
		const rightRaw = `${groupText}  ${theme.fg("muted", "Filter: ")}${theme.fg("accent", filterLabel)}`;

		const rightText = truncateToWidth(rightRaw, width, "");
		const availableLeft = Math.max(0, width - visibleWidth(rightText) - 1);
		const leftText = truncateToWidth(leftRaw, availableLeft, "");
		const spacing = Math.max(0, width - visibleWidth(leftText) - visibleWidth(rightText));
		const titleLine = `${leftText}${" ".repeat(spacing)}${rightText}`;

		const sep = theme.fg("muted", " · ");
		let hint1: string;
		let hint2: string;

		if (this.confirmingKillPid !== undefined) {
			const target = this.instances.find((instance) => instance.pid === this.confirmingKillPid);
			const targetDesc = target ? describeInstanceTarget(target) : `pid ${this.confirmingKillPid}`;
			hint1 = theme.fg(
				"error",
				truncateToWidth(
					`Stop pi (${targetDesc})? ${keyHint("tui.select.confirm", "confirm")} · ${keyHint("tui.select.cancel", "cancel")}`,
					width,
					"…",
				),
			);
			hint2 = "";
		} else if (this.mode === "prompt") {
			hint1 = truncateToWidth(
				keyHint("tui.select.confirm", "send") + sep + keyHint("tui.select.cancel", "cancel"),
				width,
				"…",
			);
			hint2 = "";
		} else if (this.statusMessage) {
			const color = this.statusMessage.type === "error" ? "error" : "accent";
			hint1 = theme.fg(color, truncateToWidth(this.statusMessage.message, width, "…"));
			hint2 = "";
		} else {
			hint1 = truncateToWidth(
				[
					keyHint("tui.select.confirm", "jump/fold"),
					keyHint("tui.input.tab", "group"),
					keyHint("app.instances.toggleFilter", "filter"),
					keyHint("app.instances.spawn", "spawn"),
				].join(sep),
				width,
				"…",
			);
			hint2 = truncateToWidth(
				[
					keyHint("app.instances.sendPrompt", "prompt"),
					keyHint("app.instances.abort", "interrupt"),
					keyHint("app.instances.kill", "stop"),
					keyHint("tui.select.cancel", "close"),
				].join(sep),
				width,
				"…",
			);
		}

		return hint2 ? [titleLine, hint1, hint2] : [titleLine, hint1];
	}

	private renderTree(width: number): string[] {
		if (this.rows.length === 0) {
			const msg =
				this.instances.length === 0
					? "No running pi instances found."
					: "No instances match the current filter/search.";
			return [theme.fg("muted", truncateToWidth(`  ${msg}`, width, "…"))];
		}

		const { startIndex, endIndex } = this.computeVisibleWindow();
		const lines: string[] = [];
		const spinner = SPINNER_FRAMES[this.spinnerIndex]!;
		const nowMs = this.now();

		for (let i = startIndex; i < endIndex; i++) {
			const row = this.rows[i]!;
			const isSelected = i === this.selectedIndex;
			switch (row.kind) {
				case "group":
					lines.push(this.renderGroupRow(row, isSelected, width));
					break;
				case "instance":
					lines.push(...this.renderInstanceRow(row, isSelected, width, spinner, nowMs));
					break;
				case "worker":
					lines.push(this.renderWorkerRow(row, isSelected, width, spinner, nowMs));
					break;
			}
		}

		if (startIndex > 0 || endIndex < this.rows.length) {
			lines.push(theme.fg("dim", truncateToWidth(`  (${this.selectedIndex + 1}/${this.rows.length})`, width, "…")));
		}

		return lines;
	}

	private computeVisibleWindow(): { startIndex: number; endIndex: number } {
		const budgetLines = Math.max(4, this.maxVisibleRows * 2);
		const rowHeight = (row: InstanceTreeRow) => (row.kind === "instance" ? 2 : 1);

		let startIndex = this.selectedIndex;
		let endIndex = this.selectedIndex + 1;
		let used = rowHeight(this.rows[this.selectedIndex]!);

		while (true) {
			let expanded = false;
			if (startIndex > 0) {
				const h = rowHeight(this.rows[startIndex - 1]!);
				if (used + h <= budgetLines) {
					startIndex--;
					used += h;
					expanded = true;
				}
			}
			if (endIndex < this.rows.length) {
				const h = rowHeight(this.rows[endIndex]!);
				if (used + h <= budgetLines) {
					endIndex++;
					used += h;
					expanded = true;
				}
			}
			if (!expanded) break;
		}

		return { startIndex, endIndex };
	}

	private renderGroupRow(
		row: Extract<InstanceTreeRow, { kind: "group" }>,
		isSelected: boolean,
		width: number,
	): string {
		const arrow = row.collapsed ? "▸" : "▾";
		const cursor = isSelected ? theme.fg("accent", "› ") : "  ";
		const label = theme.bold(row.group.label);
		const counts = summarizeGroupCounts(row.group);
		const raw = `${cursor}${theme.fg("muted", arrow)} ${label}  ${theme.fg("dim", "(")}${counts}${theme.fg("dim", ")")}`;
		const truncated = truncateToWidth(raw, width, "…");
		return isSelected ? theme.bg("selectedBg", padToWidth(truncated, width)) : truncated;
	}

	private renderInstanceRow(
		row: Extract<InstanceTreeRow, { kind: "instance" }>,
		isSelected: boolean,
		width: number,
		spinner: string,
		nowMs: number,
	): [string, string] {
		const { instance, isLast } = row;
		const cursor = isSelected ? theme.fg("accent", "› ") : "  ";
		const connector = theme.fg("borderMuted", isLast ? "└─ " : "├─ ");
		const gutter = theme.fg("borderMuted", isLast ? "   " : "│  ");

		const isHere =
			instance.pid === this.currentPid ||
			(this.currentTmuxPane !== undefined && instance.tmux?.paneId === this.currentTmuxPane);
		const hereBadge = isHere ? ` ${theme.fg("accent", "(here)")}` : "";

		let locLabel: string;
		if (this.groupMode === "tmux" && instance.tmux) {
			const winPart = `${instance.tmux.windowIndex}:${instance.tmux.paneIndex}`;
			locLabel = instance.tmux.windowName ? `${winPart} ${instance.tmux.windowName}` : winPart;
		} else if (instance.tmux) {
			locLabel = `${instance.tmux.sessionName}:${instance.tmux.windowIndex}.${instance.tmux.paneIndex}`;
		} else {
			locLabel = `pid:${instance.pid}`;
		}

		const modeTag = instance.mode !== "interactive" ? ` ${theme.fg("dim", `[${instance.mode}]`)}` : "";
		const elapsed = theme.fg("dim", formatElapsedDuration(nowMs - instance.stateChangedAt));
		const stateBadge = formatStateBadge(instance.state, spinner);
		const modelLabel = formatModelLabel(instance);

		const leftLine1 = `${cursor}${connector}${theme.fg("text", locLabel)}${hereBadge}  ${stateBadge}  ${modelLabel}${modeTag}`;
		const rightWidth = visibleWidth(elapsed);
		const maxLeftWidth = Math.max(0, width - rightWidth - 2);
		const clampedLeft1 = truncateToWidth(leftLine1, maxLeftWidth, "…");
		const pad1 = Math.max(1, width - visibleWidth(clampedLeft1) - rightWidth);
		const line1 = truncateToWidth(`${clampedLeft1}${" ".repeat(pad1)}${elapsed}`, width, "…");

		const detailText = buildDetailLine(instance, this.groupMode);
		const hasWorkers = (instance.workers?.length ?? 0) > 0;
		const childPipe = hasWorkers ? theme.fg("borderMuted", "│  ") : "";
		const line2 = truncateToWidth(`  ${gutter}${childPipe}${detailText}`, width, "…");

		if (isSelected) {
			return [theme.bg("selectedBg", padToWidth(line1, width)), theme.bg("selectedBg", padToWidth(line2, width))];
		}
		return [line1, line2];
	}

	private renderWorkerRow(
		row: Extract<InstanceTreeRow, { kind: "worker" }>,
		isSelected: boolean,
		width: number,
		spinner: string,
		nowMs: number,
	): string {
		const { worker, parentIsLast, isLast } = row;
		const cursor = isSelected ? theme.fg("accent", "› ") : "  ";
		const outerGutter = theme.fg("borderMuted", parentIsLast ? "   " : "│  ");
		const connector = theme.fg("borderMuted", isLast ? "└─ " : "├─ ");

		const stateBadge =
			worker.state === "working"
				? theme.fg("accent", `${spinner} working`)
				: worker.state === "waiting"
					? theme.fg("warning", "! waiting")
					: theme.fg("muted", "○ idle");

		const label = worker.label ?? `${worker.id} [${worker.role}]`;
		const modelPart = worker.model ? `  ${theme.fg("muted", `${worker.model.provider}/${worker.model.id}`)}` : "";
		const toolPart = worker.currentTool ? `  ${theme.fg("toolTitle", worker.currentTool)}` : "";
		const elapsed = theme.fg("dim", formatElapsedDuration(nowMs - worker.startedAt));

		const left = `${cursor}${outerGutter}${connector}${theme.fg("text", label)}  ${stateBadge}${modelPart}${toolPart}`;
		const rightWidth = visibleWidth(elapsed);
		const maxLeftWidth = Math.max(0, width - rightWidth - 2);
		const clampedLeft = truncateToWidth(left, maxLeftWidth, "…");
		const pad = Math.max(1, width - visibleWidth(clampedLeft) - rightWidth);
		const line = truncateToWidth(`${clampedLeft}${" ".repeat(pad)}${elapsed}`, width, "…");
		return isSelected ? theme.bg("selectedBg", padToWidth(line, width)) : line;
	}
}

function padToWidth(line: string, width: number): string {
	const missing = width - visibleWidth(line);
	return missing > 0 ? `${line}${" ".repeat(missing)}` : line;
}
