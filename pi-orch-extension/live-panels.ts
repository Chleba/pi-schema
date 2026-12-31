import type { ThinkingLevel } from "@earendil-works/pi-agent-core";
import {
	type ExtensionContext,
	type InstanceWorkerInfo,
	removeInstanceWorker,
	reportInstanceWorker,
} from "@earendil-works/pi-coding-agent";
import type { OrchLivePanelStyle, OrchRoleName } from "./config.ts";
import { GLYPHS } from "./constants.ts";
import { truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";

export type LivePanelTheme = ExtensionContext["ui"]["theme"];

export type LivePanelSchemaStats = {
	verified: number;
	failed: number;
};

/**
 * Live sub-agent activity panels: one bordered box per running (or recently
 * finished) Orch sub-agent, rendered above the editor while sub-agents run.
 *
 * The panel subscribes to a small module-level event bus. Both sub-agent
 * runners (the in-process SDK runner in role-runner.ts and the visible CMUX
 * runner in cmux-pi-runner.ts) emit into it, so interactive delegation,
 * parallel dispatch, smart friend, and goal-mode runs all show up.
 */

export type LiveRunStatus = "running" | "waiting_reply" | "done" | "failed" | "aborted" | "stalled" | "looping" | "hard_ceiling";

export type LiveRunState = {
	id: string;
	role: OrchRoleName;
	label: string;
	status: LiveRunStatus;
	startedAt: number;
	lastActivityAt: number;
	/** True while the sub-agent is streaming thinking tokens before/between tool calls. */
	isThinking?: boolean;
	/** Recent tool lines, newest last (tool name + short detail). */
	toolLines: string[];
	/** Tail of the latest text stream (capped accumulator; rendered tail is its last 200 chars). */
	textTail: string;
	finishedAt?: number;
};

export type SubagentPanelEvent =
	| {
			type: "run_start";
			id: string;
			role: OrchRoleName;
			label: string;
			model?: { provider: string; id: string };
			thinkingLevel?: ThinkingLevel;
			at: number;
	  }
	| { type: "run_status"; id: string; status: LiveRunStatus; at: number }
	| { type: "thinking"; id: string; at: number }
	| { type: "tool"; id: string; line: string; at: number }
	| { type: "text"; id: string; delta: string; at: number };

type SubagentPanelEventListener = (event: SubagentPanelEvent) => void;

const subagentPanelListeners = new Set<SubagentPanelEventListener>();
const trackedInstanceWorkers = new Map<string, InstanceWorkerInfo>();
let subagentRunCounter = 0;

function syncInstanceWorkerFromPanelEvent(event: SubagentPanelEvent): void {
	switch (event.type) {
		case "run_start": {
			const cleanLabel = sanitizePanelSingleLine(event.label) || event.role;
			const worker: InstanceWorkerInfo = {
				id: event.id,
				role: event.role,
				label: cleanLabel,
				state: "working",
				model: event.model,
				thinkingLevel: event.thinkingLevel,
				startedAt: event.at,
			};
			trackedInstanceWorkers.set(event.id, worker);
			reportInstanceWorker(worker);
			return;
		}
		case "run_status": {
			const existing = trackedInstanceWorkers.get(event.id);
			if (event.status === "running" || event.status === "waiting_reply") {
				if (!existing) return;
				const next: InstanceWorkerInfo = {
					...existing,
					state: event.status === "waiting_reply" ? "waiting" : "working",
				};
				trackedInstanceWorkers.set(event.id, next);
				reportInstanceWorker(next);
				return;
			}
			trackedInstanceWorkers.delete(event.id);
			removeInstanceWorker(event.id);
			return;
		}
		case "tool": {
			const existing = trackedInstanceWorkers.get(event.id);
			if (!existing) return;
			const cleanLine = sanitizePanelSingleLine(event.line);
			const next: InstanceWorkerInfo = {
				...existing,
				state: "working",
				currentTool: cleanLine || existing.currentTool,
			};
			trackedInstanceWorkers.set(event.id, next);
			reportInstanceWorker(next);
			return;
		}
		case "thinking": {
			const existing = trackedInstanceWorkers.get(event.id);
			if (!existing || existing.state === "working") return;
			const next: InstanceWorkerInfo = { ...existing, state: "working" };
			trackedInstanceWorkers.set(event.id, next);
			reportInstanceWorker(next);
			return;
		}
		case "text":
			return;
	}
}

/** Clear cached worker mirror entries (call on session shutdown). */
export function clearTrackedSubagentWorkers(): void {
	trackedInstanceWorkers.clear();
}

/** Stable per-run id. Callers may pass their own id in to span multiple runner invocations (stall nudge). */
export function nextOrchSubagentRunId(): string {
	subagentRunCounter += 1;
	return `orch-subagent-${subagentRunCounter}`;
}

/** Subscribe to sub-agent panel events. Returns an unsubscribe function. */
export function subscribeSubagentPanelEvents(listener: SubagentPanelEventListener): () => void {
	subagentPanelListeners.add(listener);
	return () => {
		subagentPanelListeners.delete(listener);
	};
}

/** Emit a panel event to every listener. Listener errors are swallowed so the panel can never break a sub-agent run. */
export function emitSubagentPanelEvent(event: SubagentPanelEvent): void {
	try {
		syncInstanceWorkerFromPanelEvent(event);
	} catch {
		// Instance status reporting must not break sub-agent execution.
	}
	for (const listener of [...subagentPanelListeners]) {
		try {
			listener(event);
		} catch {
			// Panel listeners must not break sub-agent execution.
		}
	}
}

const PANEL_TICK_ACTIVE_MS = 250;
const PANEL_TICK_MS = 1000;
const FINISHED_VISIBLE_MS = 3000;
const COMPACT_FINISHED_VISIBLE_MS = 12_000;
const TEXT_TAIL_CHARS = 200;
const TEXT_TAIL_BUFFER_MAX = 4000;
const MAX_TOOL_LINES = 50;

/** Collapse newlines, tabs, and non-ANSI control chars so a panel row can never break across terminal lines. */
export function sanitizePanelSingleLine(text: string): string {
	return text
		.replace(/[\r\n\t]+/g, " ")
		// biome-ignore lint/suspicious/noControlCharactersInRegex: strip stray terminal control chars while preserving printable text
		.replace(/[\x00-\x1a\x1c-\x1f\x7f]/g, "")
		.replace(/\s{2,}/g, " ")
		.trim();
}

/**
 * Applies a panel event to the run map (insertion order = start order).
 * A run_start for an already-known id re-opens a stalled run (stall nudge resume).
 */
export function applySubagentPanelEvent(runs: Map<string, LiveRunState>, event: SubagentPanelEvent): void {
	switch (event.type) {
		case "run_start": {
			const cleanLabel = sanitizePanelSingleLine(event.label) || event.role;
			const existing = runs.get(event.id);
			if (existing) {
				existing.status = "running";
				existing.label = cleanLabel;
				existing.finishedAt = undefined;
				existing.lastActivityAt = event.at;
				existing.textTail = "";
				return;
			}
			runs.set(event.id, {
				id: event.id,
				role: event.role,
				label: cleanLabel,
				status: "running",
				startedAt: event.at,
				lastActivityAt: event.at,
				toolLines: [],
				textTail: "",
			});
			return;
		}
		case "run_status": {
			const run = runs.get(event.id);
			if (!run) {
				return;
			}
			run.status = event.status;
			run.lastActivityAt = event.at;
			if (event.status === "running" || event.status === "waiting_reply") {
				run.finishedAt = undefined;
				if (event.status === "waiting_reply") run.isThinking = false;
			} else {
				run.finishedAt = event.at;
				run.isThinking = false;
			}
			return;
		}
		case "thinking": {
			const run = runs.get(event.id);
			if (!run) {
				return;
			}
			run.isThinking = true;
			run.lastActivityAt = event.at;
			return;
		}
		case "tool": {
			const run = runs.get(event.id);
			if (!run) {
				return;
			}
			run.isThinking = false;
			const cleanLine = sanitizePanelSingleLine(event.line);
			if (cleanLine) {
				run.toolLines.push(cleanLine);
				if (run.toolLines.length > MAX_TOOL_LINES) {
					run.toolLines.splice(0, run.toolLines.length - MAX_TOOL_LINES);
				}
			}
			run.lastActivityAt = event.at;
			// A tool call ends the current text stream.
			run.textTail = "";
			return;
		}
		case "text": {
			const run = runs.get(event.id);
			if (!run) {
				return;
			}
			run.isThinking = false;
			run.textTail = capTextTail(`${run.textTail}${event.delta}`);
			run.lastActivityAt = event.at;
			return;
		}
	}
}

function capTextTail(text: string): string {
	return text.length <= TEXT_TAIL_BUFFER_MAX ? text : text.slice(text.length - TEXT_TAIL_BUFFER_MAX);
}

/**
 * Renders one bordered box per visible run, in start order.
 * Runs with a terminal status stay visible for 3 seconds after finishing, then drop off.
 * Returns [] when no runs are visible.
 */
export function renderLivePanelLines(runs: LiveRunState[], width: number, maxLinesPerBox: number, now: number = Date.now()): string[] {
	const visible = [...runs]
		.filter((run) => isRunVisible(run, now))
		.sort((a, b) => a.startedAt - b.startedAt);
	if (visible.length === 0) {
		return [];
	}

	const lines: string[] = [];
	for (const run of visible) {
		lines.push(...renderLivePanelBox(run, width, maxLinesPerBox, now));
	}
	return lines;
}

/**
 * Renders ONE unified compact dashboard box with one high-signal row per visible agent,
 * preventing vertical sprawl when 3-4 parallel sub-agents run concurrently.
 * Placed below the editor (above the footer) so spawned worker activity is always visible.
 * Returns [] when no runs are visible.
 */
export function renderCompactDashboardLines(
	runs: LiveRunState[],
	width: number,
	schemaStats?: LivePanelSchemaStats,
	now: number = Date.now(),
	theme?: LivePanelTheme,
): string[] {
	const visible = [...runs]
		.filter((run) => isRunVisibleWithWindow(run, now, COMPACT_FINISHED_VISIBLE_MS))
		.sort((a, b) => a.startedAt - b.startedAt);
	if (visible.length === 0) {
		return [];
	}

	const fg = (token: "accent" | "success" | "error" | "warning" | "muted" | "dim" | "text" | "border", text: string): string =>
		theme ? theme.fg(token, text) : text;

	const activeCount = visible.filter((r) => r.status === "running" || r.status === "waiting_reply").length;
	const doneCount = visible.length - activeCount;
	const summaryParts = [`Agents (${activeCount} active${doneCount > 0 ? ` · ${doneCount} done` : ""})`];
	if (schemaStats && (schemaStats.verified > 0 || schemaStats.failed > 0)) {
		const failPart = schemaStats.failed > 0 ? ` ✗${schemaStats.failed}` : "";
		summaryParts.push(`Schema ✓${schemaStats.verified}${failPart}`);
	}
	const rawTitle = truncateToWidth(summaryParts.join(" · "), Math.max(0, width - 5), "…");
	const styledTitle = fg("accent", rawTitle);
	const dashCount = Math.max(0, width - 5 - visibleWidth(rawTitle));
	const top = `${fg("border", `${GLYPHS.boxTopLeft}${GLYPHS.boxDash}`)} ${styledTitle} ${fg("border", `${GLYPHS.boxDash.repeat(dashCount)}${GLYPHS.boxTopRight}`)}`;
	const bottom = fg("border", `${GLYPHS.boxBottomLeft}${GLYPHS.boxDash.repeat(Math.max(0, width - 2))}${GLYPHS.boxBottomRight}`);

	const spinnerIdx = Math.floor(now / PANEL_TICK_ACTIVE_MS) % GLYPHS.spinner.length;
	const rows = visible.map((run) => {
		const { glyph, color } = formatCompactStatusIcon(run.status, spinnerIdx);
		const elapsed = formatPanelElapsed(run, now).padStart(4, " ");
		const cleanLabel = sanitizePanelSingleLine(run.label) || run.role;
		const latestActivity = sanitizePanelSingleLine(resolveCompactActivityText(run));
		const iconStyled = fg(color, glyph);
		const labelColor = run.status === "running" ? "text" : run.status === "waiting_reply" ? "warning" : "muted";
		const rowContent = `${iconStyled} ${fg(labelColor, cleanLabel)} ${fg("dim", elapsed)}  ${fg("muted", latestActivity)}`;
		return renderStyledBodyLine(rowContent, width, theme);
	});

	return [top, ...rows, bottom];
}

function resolveCompactActivityText(run: LiveRunState): string {
	if (run.status === "waiting_reply") {
		const lastTool = run.toolLines[run.toolLines.length - 1];
		return lastTool ?? "waiting for reply from main…";
	}
	if (run.status === "running") {
		if (run.isThinking) {
			const lastTool = run.toolLines[run.toolLines.length - 1];
			return lastTool ? `thinking… (last: ${lastTool})` : "thinking…";
		}
		return (
			run.toolLines[run.toolLines.length - 1] ??
			formatTextTailLine(run.textTail) ??
			"starting…"
		);
	}
	if (run.status === "done") {
		const count = run.toolLines.length;
		const lastTool = run.toolLines[count - 1];
		return lastTool ? `done (${count} tools · ${lastTool})` : "done";
	}
	return run.toolLines[run.toolLines.length - 1] ?? run.status;
}

function formatCompactStatusIcon(
	status: LiveRunStatus,
	spinnerIdx: number,
): { glyph: string; color: "accent" | "success" | "error" | "warning" | "dim" } {
	switch (status) {
		case "running":
			return { glyph: GLYPHS.spinner[spinnerIdx] ?? GLYPHS.inProgress, color: "accent" };
		case "waiting_reply":
			return { glyph: "?", color: "warning" };
		case "done":
			return { glyph: GLYPHS.pass, color: "success" };
		case "failed":
		case "looping":
		case "hard_ceiling":
			return { glyph: GLYPHS.fail, color: "error" };
		case "stalled":
		case "aborted":
			return { glyph: GLYPHS.pending, color: "dim" };
	}
}

function renderStyledBodyLine(content: string, width: number, theme?: LivePanelTheme): string {
	const inner = Math.max(0, width - 4);
	const singleLine = content.replace(/[\r\n\t]+/g, " ");
	const truncated = truncateToWidth(singleLine, inner, "…");
	const padding = " ".repeat(Math.max(0, inner - visibleWidth(truncated)));
	const border = theme ? theme.fg("border", GLYPHS.boxVert) : GLYPHS.boxVert;
	return `${border} ${truncated}${padding} ${border}`;
}

function isRunVisible(run: LiveRunState, now: number): boolean {
	return isRunVisibleWithWindow(run, now, FINISHED_VISIBLE_MS);
}

function isRunVisibleWithWindow(run: LiveRunState, now: number, finishedWindowMs: number): boolean {
	if (run.status === "running" || run.status === "waiting_reply" || run.finishedAt === undefined) {
		return true;
	}
	return now - run.finishedAt < finishedWindowMs;
}

/**
 * Drops terminal runs that have left the finished-visible window, so the map doesn't
 * accumulate every run ever started (50 tool lines and a 4000-char text tail each).
 */
function pruneFinishedRuns(runs: Map<string, LiveRunState>, now: number, finishedWindowMs: number): void {
	for (const [id, run] of runs) {
		if (
			run.status !== "running" &&
			run.status !== "waiting_reply" &&
			run.finishedAt !== undefined &&
			now - run.finishedAt >= finishedWindowMs
		) {
			runs.delete(id);
		}
	}
}

function renderLivePanelBox(run: LiveRunState, width: number, maxLinesPerBox: number, now: number): string[] {
	const title = buildPanelTitle(run, Math.max(0, width - 5), now);
	// Pad by display width: for double-width (CJK) titles, string length undercounts the
	// rendered width, which would otherwise push the top border line past the box border.
	const top = `${GLYPHS.boxTopLeft}${GLYPHS.boxDash} ${title} ${GLYPHS.boxDash.repeat(Math.max(0, width - 5 - visibleWidth(title)))}${GLYPHS.boxTopRight}`;
	const bottom = `${GLYPHS.boxBottomLeft}${GLYPHS.boxDash.repeat(Math.max(0, width - 2))}${GLYPHS.boxBottomRight}`;

	const bodyLines = buildBodyLines(run, maxLinesPerBox);
	return [top, ...bodyLines.map((line) => renderBodyLine(line, width)), bottom];
}

/**
 * The most recent maxLinesPerBox body lines: tool lines first (newest last),
 * then the text tail if present.
 */
function buildBodyLines(run: LiveRunState, maxLinesPerBox: number): string[] {
	const candidates = run.toolLines.map((line) => `${GLYPHS.toolOut} ${line}`);
	const textLine = formatTextTailLine(run.textTail);
	if (textLine !== undefined) {
		candidates.push(textLine);
	}
	return candidates.slice(-maxLinesPerBox);
}

function formatTextTailLine(textTail: string): string | undefined {
	if (textTail.trim().length === 0) {
		return undefined;
	}
	const tail = textTail.slice(-TEXT_TAIL_CHARS).replace(/\s+/g, " ").trim();
	if (tail.length === 0) {
		return undefined;
	}
	return textTail.length > TEXT_TAIL_CHARS ? `… ${tail}` : tail;
}

function buildPanelTitle(run: LiveRunState, maxWidth: number, now: number): string {
	const elapsed = formatPanelElapsed(run, now);
	const cleanLabel = sanitizePanelSingleLine(run.label) || run.role;
	// Title: "<role>: <label> · <status> · <elapsed>". The label is the only flexible part.
	// The final clamp guarantees the visible width never exceeds maxWidth, so the top
	// border line (which pads from the title's length) can never overflow the box.
	const labelMax = maxWidth - run.role.length - 2 - 3 - run.status.length - 3 - elapsed.length;
	if (labelMax <= 0) {
		return truncateToWidth(`${run.role} · ${run.status} · ${elapsed}`, maxWidth, "…");
	}
	let label = cleanLabel;
	if (label.length > labelMax) {
		// Display-width-aware so double-width (CJK) labels can't exceed the label budget.
		label = truncateToWidth(label, labelMax, "…");
	}
	return truncateToWidth(`${run.role}: ${label} · ${run.status} · ${elapsed}`, maxWidth, "…");
}

function formatPanelElapsed(run: LiveRunState, now: number): string {
	const end = run.finishedAt ?? now;
	return `${Math.max(0, Math.floor((end - run.startedAt) / 1000))}s`;
}

function renderBodyLine(content: string, width: number): string {
	const inner = Math.max(0, width - 4);
	const singleLine = sanitizePanelSingleLine(content);
	const truncated = truncateToWidth(singleLine, inner, "…");
	// Pad by display width: for double-width (CJK) chars, string length undercounts the
	// rendered width, which would otherwise push the line past the box border.
	const padding = " ".repeat(Math.max(0, inner - visibleWidth(truncated)));
	return `${GLYPHS.boxVert}  ${truncated}${padding}${GLYPHS.boxVert}`;
}

export class SubagentLivePanelComponent implements Component {
	private readonly runs = new Map<string, LiveRunState>();
	private readonly tui: TUI;
	private readonly getMaxLinesPerBox: () => number;
	private readonly getStyle: () => OrchLivePanelStyle;
	private readonly getSchemaStats?: () => LivePanelSchemaStats;
	private readonly theme?: LivePanelTheme;
	private intervalId: ReturnType<typeof setInterval> | null = null;
	private intervalMs = 0;
	private readonly unsubscribe: () => void;

	constructor(
		tui: TUI,
		getMaxLinesPerBox: () => number,
		options?: {
			getStyle?: () => OrchLivePanelStyle;
			getSchemaStats?: () => LivePanelSchemaStats;
			theme?: LivePanelTheme;
		},
	) {
		this.tui = tui;
		this.getMaxLinesPerBox = getMaxLinesPerBox;
		this.getStyle = options?.getStyle ?? (() => "compact");
		this.getSchemaStats = options?.getSchemaStats;
		this.theme = options?.theme;
		this.unsubscribe = subscribeSubagentPanelEvents((event) => {
			applySubagentPanelEvent(this.runs, event);
			this.syncTickTimer();
			this.tui.requestRender();
		});
	}

	private hasRunningAgents(): boolean {
		for (const run of this.runs.values()) {
			if (run.status === "running") return true;
		}
		return false;
	}

	private syncTickTimer(): void {
		if (this.runs.size === 0) {
			this.stopTickTimer();
			return;
		}
		const desiredMs = this.hasRunningAgents() ? PANEL_TICK_ACTIVE_MS : PANEL_TICK_MS;
		if (this.intervalId && this.intervalMs === desiredMs) {
			return;
		}
		this.stopTickTimer();
		this.intervalMs = desiredMs;
		this.intervalId = setInterval(() => {
			const before = this.runs.size;
			const windowMs = this.getStyle() === "compact" ? COMPACT_FINISHED_VISIBLE_MS : FINISHED_VISIBLE_MS;
			pruneFinishedRuns(this.runs, Date.now(), windowMs);
			if (this.runs.size === 0) {
				this.stopTickTimer();
			} else {
				const nextMs = this.hasRunningAgents() ? PANEL_TICK_ACTIVE_MS : PANEL_TICK_MS;
				if (nextMs !== this.intervalMs) {
					this.syncTickTimer();
				}
			}
			if (before > 0 || this.runs.size > 0) {
				this.tui.requestRender();
			}
		}, desiredMs);
	}

	private stopTickTimer(): void {
		if (this.intervalId) {
			clearInterval(this.intervalId);
			this.intervalId = null;
			this.intervalMs = 0;
		}
	}

	render(width: number): string[] {
		const runs = [...this.runs.values()];
		if (this.getStyle() === "compact") {
			return renderCompactDashboardLines(runs, width, this.getSchemaStats?.(), Date.now(), this.theme);
		}
		return renderLivePanelLines(runs, width, clampPanelMaxLines(this.getMaxLinesPerBox()));
	}

	invalidate(): void {
		// Stateless aside from the run map; render recomputes fresh on every paint.
	}

	dispose(): void {
		this.stopTickTimer();
		this.unsubscribe();
	}
}

function clampPanelMaxLines(value: number): number {
	if (!Number.isFinite(value) || value < 1) {
		return 5;
	}
	return Math.min(20, Math.round(value));
}
