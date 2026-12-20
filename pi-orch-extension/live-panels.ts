import type { OrchLivePanelStyle, OrchRoleName } from "./config.ts";
import { GLYPHS } from "./constants.ts";
import { truncateToWidth, visibleWidth, type Component, type TUI } from "@earendil-works/pi-tui";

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

export type LiveRunStatus = "running" | "done" | "failed" | "aborted" | "stalled" | "looping" | "hard_ceiling";

export type LiveRunState = {
	id: string;
	role: OrchRoleName;
	label: string;
	status: LiveRunStatus;
	startedAt: number;
	lastActivityAt: number;
	/** Recent tool lines, newest last (tool name + short detail). */
	toolLines: string[];
	/** Tail of the latest text stream (capped accumulator; rendered tail is its last 200 chars). */
	textTail: string;
	finishedAt?: number;
};

export type SubagentPanelEvent =
	| { type: "run_start"; id: string; role: OrchRoleName; label: string; at: number }
	| { type: "run_status"; id: string; status: LiveRunStatus; at: number }
	| { type: "tool"; id: string; line: string; at: number }
	| { type: "text"; id: string; delta: string; at: number };

type SubagentPanelEventListener = (event: SubagentPanelEvent) => void;

const subagentPanelListeners = new Set<SubagentPanelEventListener>();
let subagentRunCounter = 0;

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
	for (const listener of [...subagentPanelListeners]) {
		try {
			listener(event);
		} catch {
			// Panel listeners must not break sub-agent execution.
		}
	}
}

const PANEL_TICK_MS = 1000;
const FINISHED_VISIBLE_MS = 3000;
const TEXT_TAIL_CHARS = 200;
const TEXT_TAIL_BUFFER_MAX = 4000;
const MAX_TOOL_LINES = 50;

/**
 * Applies a panel event to the run map (insertion order = start order).
 * A run_start for an already-known id re-opens a stalled run (stall nudge resume).
 */
export function applySubagentPanelEvent(runs: Map<string, LiveRunState>, event: SubagentPanelEvent): void {
	switch (event.type) {
		case "run_start": {
			const existing = runs.get(event.id);
			if (existing) {
				existing.status = "running";
				existing.finishedAt = undefined;
				existing.lastActivityAt = event.at;
				existing.textTail = "";
				return;
			}
			runs.set(event.id, {
				id: event.id,
				role: event.role,
				label: event.label,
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
			if (event.status === "running") {
				run.finishedAt = undefined;
			} else {
				run.finishedAt = event.at;
			}
			return;
		}
		case "tool": {
			const run = runs.get(event.id);
			if (!run) {
				return;
			}
			run.toolLines.push(event.line);
			if (run.toolLines.length > MAX_TOOL_LINES) {
				run.toolLines.splice(0, run.toolLines.length - MAX_TOOL_LINES);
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
 * Returns [] when no runs are visible.
 */
export function renderCompactDashboardLines(
	runs: LiveRunState[],
	width: number,
	schemaStats?: LivePanelSchemaStats,
	now: number = Date.now(),
): string[] {
	const visible = [...runs]
		.filter((run) => isRunVisible(run, now))
		.sort((a, b) => a.startedAt - b.startedAt);
	if (visible.length === 0) {
		return [];
	}

	const activeCount = visible.filter((r) => r.status === "running").length;
	const doneCount = visible.length - activeCount;
	const summaryParts = [`Agents (${activeCount} active${doneCount > 0 ? ` · ${doneCount} done` : ""})`];
	if (schemaStats && (schemaStats.verified > 0 || schemaStats.failed > 0)) {
		const failPart = schemaStats.failed > 0 ? ` ✗${schemaStats.failed}` : "";
		summaryParts.push(`Schema ✓${schemaStats.verified}${failPart}`);
	}
	const title = truncateToWidth(summaryParts.join(" · "), Math.max(0, width - 5), "…");
	const top = `${GLYPHS.boxTopLeft}${GLYPHS.boxDash} ${title} ${GLYPHS.boxDash.repeat(Math.max(0, width - 5 - visibleWidth(title)))}${GLYPHS.boxTopRight}`;
	const bottom = `${GLYPHS.boxBottomLeft}${GLYPHS.boxDash.repeat(Math.max(0, width - 2))}${GLYPHS.boxBottomRight}`;

	const rows = visible.map((run) => {
		const icon = formatCompactStatusIcon(run.status);
		const elapsed = formatPanelElapsed(run, now).padStart(4, " ");
		const latestActivity =
			run.toolLines[run.toolLines.length - 1] ??
			formatTextTailLine(run.textTail) ??
			run.status;
		const rowContent = `${icon} ${run.label} ${elapsed}  ${latestActivity}`;
		return renderBodyLine(rowContent, width);
	});

	return [top, ...rows, bottom];
}

function formatCompactStatusIcon(status: LiveRunStatus): string {
	switch (status) {
		case "running":
			return GLYPHS.inProgress;
		case "done":
			return GLYPHS.pass;
		case "failed":
		case "looping":
		case "hard_ceiling":
			return GLYPHS.fail;
		case "stalled":
		case "aborted":
			return GLYPHS.pending;
	}
}

function isRunVisible(run: LiveRunState, now: number): boolean {
	if (run.status === "running" || run.finishedAt === undefined) {
		return true;
	}
	return now - run.finishedAt < FINISHED_VISIBLE_MS;
}

/**
 * Drops terminal runs that have left the 3s finished-visible window, so the map doesn't
 * accumulate every run ever started (50 tool lines and a 4000-char text tail each).
 * A later run_start for a pruned id creates a fresh single entry, so the stall-nudge
 * re-open still shows one box.
 */
function pruneFinishedRuns(runs: Map<string, LiveRunState>, now: number): void {
	for (const [id, run] of runs) {
		if (run.status !== "running" && run.finishedAt !== undefined && now - run.finishedAt >= FINISHED_VISIBLE_MS) {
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
	// Title: "<role>: <label> · <status> · <elapsed>". The label is the only flexible part.
	// The final clamp guarantees the visible width never exceeds maxWidth, so the top
	// border line (which pads from the title's length) can never overflow the box.
	const labelMax = maxWidth - run.role.length - 2 - 3 - run.status.length - 3 - elapsed.length;
	if (labelMax <= 0) {
		return truncateToWidth(`${run.role} · ${run.status} · ${elapsed}`, maxWidth, "…");
	}
	let label = run.label;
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
	const truncated = truncateToWidth(content, inner, "…");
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
	private intervalId: ReturnType<typeof setInterval> | null = null;
	private readonly unsubscribe: () => void;

	constructor(
		tui: TUI,
		getMaxLinesPerBox: () => number,
		options?: {
			getStyle?: () => OrchLivePanelStyle;
			getSchemaStats?: () => LivePanelSchemaStats;
		},
	) {
		this.tui = tui;
		this.getMaxLinesPerBox = getMaxLinesPerBox;
		this.getStyle = options?.getStyle ?? (() => "compact");
		this.getSchemaStats = options?.getSchemaStats;
		this.unsubscribe = subscribeSubagentPanelEvents((event) => {
			applySubagentPanelEvent(this.runs, event);
			this.syncTickTimer();
			this.tui.requestRender();
		});
	}

	private syncTickTimer(): void {
		if (this.runs.size > 0) {
			if (!this.intervalId) {
				this.intervalId = setInterval(() => {
					const before = this.runs.size;
					pruneFinishedRuns(this.runs, Date.now());
					if (this.runs.size === 0) {
						this.stopTickTimer();
					}
					if (before > 0 || this.runs.size > 0) {
						this.tui.requestRender();
					}
				}, PANEL_TICK_MS);
			}
		} else {
			this.stopTickTimer();
		}
	}

	private stopTickTimer(): void {
		if (this.intervalId) {
			clearInterval(this.intervalId);
			this.intervalId = null;
		}
	}

	render(width: number): string[] {
		const runs = [...this.runs.values()];
		if (this.getStyle() === "compact") {
			return renderCompactDashboardLines(runs, width, this.getSchemaStats?.());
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
