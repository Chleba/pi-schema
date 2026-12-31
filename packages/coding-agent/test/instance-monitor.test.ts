import { setKeybindings, visibleWidth } from "@earendil-works/pi-tui";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LiveInstance } from "../src/core/instance-registry.ts";
import { KeybindingsManager } from "../src/core/keybindings.ts";
import {
	buildInstanceTreeRows,
	formatElapsedDuration,
	InstanceMonitorComponent,
} from "../src/modes/interactive/components/instance-monitor.ts";
import { initTheme } from "../src/modes/interactive/theme/theme.ts";

function stripAnsi(text: string): string {
	return text.replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, "");
}

function makeInstance(overrides: Partial<LiveInstance> & { pid: number }): LiveInstance {
	return {
		version: 1,
		pid: overrides.pid,
		app: "pi",
		mode: overrides.mode ?? "interactive",
		cwd: overrides.cwd ?? "/work/api",
		sessionId: overrides.sessionId ?? `sess-${overrides.pid}`,
		sessionName: overrides.sessionName,
		model: overrides.model ?? { provider: "anthropic", id: "claude-sonnet-4-6" },
		thinkingLevel: overrides.thinkingLevel ?? "high",
		state: overrides.state ?? "idle",
		blockedKind: overrides.blockedKind,
		statusMessage: overrides.statusMessage,
		currentTask: overrides.currentTask,
		currentTool: overrides.currentTool,
		activeToolCount: overrides.activeToolCount ?? (overrides.currentTool ? 1 : 0),
		workers: overrides.workers,
		startedAt: overrides.startedAt ?? 1000,
		stateChangedAt: overrides.stateChangedAt ?? 2000,
		updatedAt: overrides.updatedAt ?? 2000,
		tmux: overrides.tmux,
	};
}

describe("InstanceMonitorComponent", () => {
	beforeAll(() => {
		initTheme("dark");
	});

	beforeEach(() => {
		setKeybindings(new KeybindingsManager());
	});

	it("formats elapsed durations cleanly", () => {
		expect(formatElapsedDuration(0)).toBe("0s");
		expect(formatElapsedDuration(12_400)).toBe("12s");
		expect(formatElapsedDuration(5 * 60_000)).toBe("5m");
		expect(formatElapsedDuration(3 * 3600_000)).toBe("3h");
		expect(formatElapsedDuration(2 * 86_400_000)).toBe("2d");
	});

	it("groups by tmux session with active sessions first and supports project grouping and search", () => {
		const instances: LiveInstance[] = [
			makeInstance({
				pid: 101,
				cwd: "/work/web",
				state: "idle",
				sessionName: "Landing page",
				tmux: { paneId: "%1", sessionName: "web", windowIndex: 0, windowName: "ui", paneIndex: 0 },
			}),
			makeInstance({
				pid: 102,
				cwd: "/work/api",
				state: "working",
				currentTool: "bash: pytest",
				tmux: { paneId: "%2", sessionName: "api", windowIndex: 0, windowName: "srv", paneIndex: 1 },
			}),
			makeInstance({
				pid: 103,
				cwd: "/work/api",
				state: "blocked",
				statusMessage: "Allow edit?",
				tmux: { paneId: "%3", sessionName: "api", windowIndex: 0, windowName: "srv", paneIndex: 0 },
			}),
			makeInstance({
				pid: 104,
				cwd: "/work/scripts",
				state: "done",
			}),
		];

		const tmuxTree = buildInstanceTreeRows(instances, "tmux", "all", "", new Set());
		expect(tmuxTree.groups.map((g) => g.label)).toEqual(["api", "web", "(not in tmux)"]);
		expect(tmuxTree.groups[0]?.instances.map((i) => i.pid)).toEqual([103, 102]);

		const activeOnly = buildInstanceTreeRows(instances, "tmux", "active", "", new Set());
		expect(activeOnly.groups).toHaveLength(1);
		expect(activeOnly.groups[0]?.instances.map((i) => i.pid)).toEqual([103, 102]);

		const projectTree = buildInstanceTreeRows(instances, "project", "all", "", new Set());
		expect(projectTree.groups[0]?.cwd).toBe("/work/api");
		expect(projectTree.groups[0]?.instances.map((i) => i.pid)).toEqual([102, 103]);

		// Search auto-expands collapsed groups and filters across tool/model/session.
		const searchTree = buildInstanceTreeRows(instances, "tmux", "all", "pytest", new Set(["tmux:api"]));
		expect(searchTree.rows).toHaveLength(2);
		expect(searchTree.rows[1]?.kind).toBe("instance");
	});

	it("renders tree within width bounds and handles jump, fold, filter, prompt, spawn, abort, and kill", () => {
		const instances: LiveInstance[] = [
			makeInstance({
				pid: 201,
				cwd: "/work/api",
				state: "working",
				currentTool: "bash: npm run test:unit",
				currentTask: "Investigate timeout in worker pool",
				stateChangedAt: 50_000,
				tmux: { paneId: "%10", sessionName: "api", windowIndex: 1, windowName: "code", paneIndex: 0 },
			}),
			makeInstance({
				pid: 202,
				cwd: "/work/web",
				state: "idle",
				sessionName: "CSS cleanup",
				stateChangedAt: 10_000,
				tmux: { paneId: "%11", sessionName: "web", windowIndex: 0, windowName: "dev", paneIndex: 0 },
			}),
		];

		const focusPane = vi.fn(() => ({ ok: true as const }));
		const spawnInstance = vi.fn(() => ({ ok: true as const, message: "Spawned pi in api" }));
		const sendPrompt = vi.fn(() => ({ ok: true as const, message: "Prompt sent" }));
		const abortInstance = vi.fn(() => ({ ok: true as const, message: "Interrupted" }));
		const killInstance = vi.fn(() => ({ ok: true as const, message: "Stopped" }));
		const onJump = vi.fn();
		const onClose = vi.fn();

		const monitor = new InstanceMonitorComponent({
			currentPid: 999,
			initialGroupMode: "tmux",
			enableLiveUpdates: false,
			now: () => 80_000,
			actions: {
				listInstances: () => instances,
				focusPane,
				spawnInstance,
				sendPrompt,
				abortInstance,
				killInstance,
			},
			onJump,
			onClose,
		});

		try {
			const rendered = monitor.render(90);
			for (const line of rendered) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(90);
			}
			const plain = rendered.map(stripAnsi).join("\n");
			expect(plain).toContain("api");
			expect(plain).toContain("working");
			expect(plain).toContain("anthropic/claude-sonnet-4-6");
			expect(plain).toContain("bash: npm run test:unit");
			expect(plain).toContain("30s");

			// Initial selection is the first instance (pid 201).
			const initialRow = monitor.getSelectedRow();
			expect(initialRow?.kind).toBe("instance");
			if (initialRow?.kind === "instance") {
				expect(initialRow.instance.pid).toBe(201);
			}

			// Enter jumps to tmux pane %10.
			monitor.handleInput("\r");
			expect(focusPane).toHaveBeenCalledWith("%10");
			expect(onJump).toHaveBeenCalledTimes(1);

			// Ctrl+N spawns in selected instance's session + cwd.
			monitor.handleInput("\x0e");
			expect(spawnInstance).toHaveBeenCalledWith({ cwd: "/work/api", tmuxSession: "api" });

			// Ctrl+P opens inline prompt and sends on Enter.
			monitor.handleInput("\x10");
			monitor.handleInput("s");
			monitor.handleInput("t");
			monitor.handleInput("a");
			monitor.handleInput("t");
			monitor.handleInput("u");
			monitor.handleInput("s");
			monitor.handleInput("\r");
			expect(sendPrompt).toHaveBeenCalledWith("%10", "status");

			// Ctrl+X interrupts selected instance.
			monitor.handleInput("\x18");
			expect(abortInstance).toHaveBeenCalledTimes(1);

			// Ctrl+D requires Enter confirmation before killing.
			monitor.handleInput("\x04");
			expect(killInstance).not.toHaveBeenCalled();
			monitor.handleInput("\r");
			expect(killInstance).toHaveBeenCalledWith(201);

			// Ctrl+F filters to Active (hiding idle pid 202).
			monitor.handleInput("\x06");
			expect(monitor.getRows().filter((row) => row.kind === "instance")).toHaveLength(1);

			// Escape closes monitor.
			monitor.handleInput("\x1b");
			expect(onClose).toHaveBeenCalledTimes(1);
		} finally {
			monitor.dispose();
		}
	});

	it("renders nested worker subagents and lets Enter jump to the parent tmux pane", () => {
		const instances: LiveInstance[] = [
			makeInstance({
				pid: 301,
				cwd: "/work/orch",
				state: "working",
				statusMessage: "2 workers active",
				stateChangedAt: 50_000,
				workers: [
					{
						id: "worker-1",
						role: "worker",
						label: "worker-1 [qwen]",
						state: "working",
						model: { provider: "chd-gateway", id: "qwen3-coder" },
						currentTool: "edit: src/router.ts",
						startedAt: 60_000,
					},
					{
						id: "val-1",
						role: "validator",
						label: "val-1 [glm]",
						state: "waiting",
						startedAt: 65_000,
					},
				],
				tmux: { paneId: "%20", sessionName: "orch", windowIndex: 0, windowName: "pi", paneIndex: 0 },
			}),
		];

		const focusPane = vi.fn(() => ({ ok: true as const }));
		const onJump = vi.fn();

		const monitor = new InstanceMonitorComponent({
			currentPid: 999,
			initialGroupMode: "tmux",
			enableLiveUpdates: false,
			now: () => 80_000,
			actions: {
				listInstances: () => instances,
				focusPane,
			},
			onJump,
		});

		try {
			const rendered = monitor.render(90);
			for (const line of rendered) {
				expect(visibleWidth(line)).toBeLessThanOrEqual(90);
			}
			const plain = rendered.map(stripAnsi).join("\n");
			expect(plain).toContain("2 workers");
			expect(plain).toContain("worker-1 [qwen]");
			expect(plain).toContain("edit: src/router.ts");
			expect(plain).toContain("val-1 [glm]");
			expect(plain).toContain("! waiting");

			// Move down from instance row onto first worker row and press Enter.
			monitor.handleInput("\x1b[B");
			expect(monitor.getSelectedRow()?.kind).toBe("worker");
			monitor.handleInput("\r");
			expect(focusPane).toHaveBeenCalledWith("%20");
			expect(onJump).toHaveBeenCalledTimes(1);

			// Search matches worker tool text.
			const filtered = buildInstanceTreeRows(instances, "tmux", "all", "router.ts", new Set());
			expect(filtered.rows.some((r) => r.kind === "worker")).toBe(true);
		} finally {
			monitor.dispose();
		}
	});
});
