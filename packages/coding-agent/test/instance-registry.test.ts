import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ENV_AGENT_DIR, ENV_INSTANCES_DIR, getInstancesDir } from "../src/config.ts";
import type { AgentSessionEvent } from "../src/core/agent-session.ts";
import {
	buildTmuxSyncCommands,
	clearInstanceWorkers,
	escapeTmuxFormatText,
	formatTmuxPaneStatus,
	formatTmuxRollupStatus,
	formatToolActivity,
	getInstanceFilePath,
	type InstanceModelInfo,
	type InstanceRecord,
	InstanceReporter,
	type InstanceTmuxInfo,
	type LiveTmuxPane,
	listLiveInstances,
	parseInstanceRecord,
	removeInstanceWorker,
	reportInstanceWorker,
	summarizePromptTask,
	writeInstanceRecord,
} from "../src/core/instance-registry.ts";

function assistantEnd(stopReason: AssistantMessage["stopReason"], errorMessage?: string): AgentSessionEvent {
	const message = {
		role: "assistant",
		content: [{ type: "text", text: "assistant text" }],
		stopReason,
		errorMessage,
	} as AssistantMessage;
	return { type: "message_end", message };
}

describe("instance-registry", () => {
	let tempDir: string;

	beforeEach(() => {
		tempDir = mkdtempSync(join(tmpdir(), "pi-instances-test-"));
	});

	afterEach(() => {
		clearInstanceWorkers();
		vi.unstubAllEnvs();
		rmSync(tempDir, { recursive: true, force: true });
	});

	it("resolves instances dir with PI_INSTANCES_DIR and custom agent-dir isolation", () => {
		vi.stubEnv(ENV_INSTANCES_DIR, tempDir);
		expect(getInstancesDir()).toBe(tempDir);

		vi.stubEnv(ENV_INSTANCES_DIR, "");
		vi.stubEnv(ENV_AGENT_DIR, join(tempDir, "custom-agent"));
		expect(getInstancesDir()).toBe(join(tempDir, "custom-agent", "instances"));
	});

	it("formats tool activity and prompt tasks concisely on a single line", () => {
		expect(formatToolActivity("bash", { command: "npm test\n&& echo done" })).toBe("bash: npm test && echo done");
		expect(formatToolActivity("edit", { path: "src/core/main.ts" })).toBe("edit: src/core/main.ts");
		expect(formatToolActivity("grep", { pattern: "InstanceReporter" })).toBe("grep: InstanceReporter");
		expect(formatToolActivity("custom_tool", { query: "status" })).toBe("custom_tool: status");
		expect(formatToolActivity("plain_tool", undefined)).toBe("plain_tool");

		expect(summarizePromptTask("\n  Fix auth middleware\nSecond line details")).toBe("Fix auth middleware");
		expect(summarizePromptTask("   \n  ")).toBeUndefined();
	});

	it("validates records at the disk trust boundary and prunes dead/corrupt entries", () => {
		const aliveRecord: InstanceRecord = {
			version: 1,
			pid: 4242,
			app: "pi",
			mode: "interactive",
			cwd: "/work/api",
			sessionId: "sess-1",
			sessionName: "Fix auth",
			model: { provider: "anthropic", id: "claude-sonnet-4-6" },
			thinkingLevel: "high",
			state: "working",
			currentTool: "bash: npm test",
			activeToolCount: 1,
			startedAt: 1000,
			stateChangedAt: 2000,
			updatedAt: 2000,
			tmux: {
				paneId: "%12",
				sessionName: "old-name",
				windowIndex: 0,
				windowName: "old-win",
				paneIndex: 0,
			},
		};
		const deadRecord: InstanceRecord = { ...aliveRecord, pid: 9999 };
		writeInstanceRecord(tempDir, aliveRecord);
		writeInstanceRecord(tempDir, deadRecord);
		writeFileSync(join(tempDir, "broken.json"), "{not-json", "utf-8");
		writeFileSync(join(tempDir, "invalid.json"), JSON.stringify({ version: 99, pid: -1 }), "utf-8");

		const livePanes = new Map<string, LiveTmuxPane>([
			[
				"%12",
				{
					paneId: "%12",
					sessionId: "$1",
					sessionName: "renamed-session",
					windowId: "@2",
					windowIndex: 2,
					windowName: "editor",
					paneIndex: 1,
					paneTitle: "pi",
					paneActive: true,
					windowActive: true,
					sessionAttached: true,
				},
			],
		]);

		const live = listLiveInstances({
			instancesDir: tempDir,
			checkAlive: (pid) => pid === 4242,
			tmuxPanes: livePanes,
		});

		expect(live).toHaveLength(1);
		expect(live[0]?.pid).toBe(4242);
		expect(live[0]?.tmux?.sessionName).toBe("renamed-session");
		expect(live[0]?.tmux?.windowIndex).toBe(2);
		expect(live[0]?.tmux?.windowName).toBe("editor");
		expect(live[0]?.tmuxPaneActive).toBe(true);

		expect(existsSync(getInstanceFilePath(tempDir, 9999))).toBe(false);
		expect(existsSync(join(tempDir, "broken.json"))).toBe(false);
		expect(existsSync(join(tempDir, "invalid.json"))).toBe(false);
	});

	it("rejects malformed records in parseInstanceRecord", () => {
		expect(parseInstanceRecord(null)).toBeUndefined();
		expect(parseInstanceRecord({ version: 1, pid: 0 })).toBeUndefined();
		expect(parseInstanceRecord({ version: 1, pid: 10, app: "pi", mode: "unknown" })).toBeUndefined();
	});

	it("tracks full agent lifecycle, active tools, blocked state, model changes, and cleans up on dispose", async () => {
		let nowMs = 10_000;
		let model: InstanceModelInfo | undefined = { provider: "anthropic", id: "claude-sonnet-4-6" };
		let sessionName: string | undefined;
		let thinkingLevel: "off" | "high" = "high";
		const tmuxInfo: InstanceTmuxInfo = {
			paneId: "%5",
			sessionName: "backend",
			windowIndex: 1,
			windowName: "pi",
			paneIndex: 0,
		};

		const reporter = new InstanceReporter({
			mode: "interactive",
			instancesDir: tempDir,
			pid: 5151,
			now: () => nowMs,
			resolveTmux: async () => tmuxInfo,
			registerExitHook: false,
			source: {
				getCwd: () => "/work/backend",
				getSessionId: () => "sess-abc",
				getSessionFile: () => "/sessions/sess-abc.jsonl",
				getSessionName: () => sessionName,
				getModel: () => model,
				getThinkingLevel: () => thinkingLevel,
			},
		});

		const readCurrent = (): InstanceRecord => {
			const raw = JSON.parse(readFileSync(getInstanceFilePath(tempDir, 5151), "utf-8")) as unknown;
			const parsed = parseInstanceRecord(raw);
			expect(parsed).toBeDefined();
			return parsed!;
		};

		reporter.start();
		await Promise.resolve();

		let snapshot = readCurrent();
		expect(snapshot.state).toBe("idle");
		expect(snapshot.tmux).toEqual(tmuxInfo);
		expect(snapshot.model).toEqual({ provider: "anthropic", id: "claude-sonnet-4-6" });

		// Unchanged sync should skip rewriting disk.
		const mtimeBefore = statSync(getInstanceFilePath(tempDir, 5151)).mtimeMs;
		nowMs += 5000;
		reporter.sync();
		expect(statSync(getInstanceFilePath(tempDir, 5151)).mtimeMs).toBe(mtimeBefore);

		// Start a task and tool execution.
		nowMs = 20_000;
		reporter.handleEvent({ type: "user_prompt_submitted", text: "Fix flaky tests\nDetails here" });
		reporter.handleEvent({ type: "agent_start" });
		reporter.handleEvent({
			type: "tool_execution_start",
			toolCallId: "t1",
			toolName: "bash",
			args: { command: "npm test" },
		});

		snapshot = readCurrent();
		expect(snapshot.state).toBe("working");
		expect(snapshot.stateChangedAt).toBe(20_000);
		expect(snapshot.currentTask).toBe("Fix flaky tests");
		expect(snapshot.currentTool).toBe("bash: npm test");
		expect(snapshot.activeToolCount).toBe(1);

		// Blocked dialog overrides working status.
		nowMs = 25_000;
		reporter.setBlocked("permission", { kind: "permission", message: "Allow bash?" });
		snapshot = readCurrent();
		expect(snapshot.state).toBe("blocked");
		expect(snapshot.blockedKind).toBe("permission");
		expect(snapshot.statusMessage).toBe("Allow bash?");
		expect(snapshot.stateChangedAt).toBe(25_000);

		// Clearing blocked returns to working.
		nowMs = 27_000;
		reporter.setBlocked("permission", undefined);
		reporter.handleEvent({
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "bash",
			result: { content: [], details: undefined },
			isError: false,
		});
		snapshot = readCurrent();
		expect(snapshot.state).toBe("working");
		expect(snapshot.currentTool).toBeUndefined();
		expect(snapshot.activeToolCount).toBe(0);

		// Error settlement persists error state.
		nowMs = 30_000;
		reporter.handleEvent(assistantEnd("error", "Gateway timeout\nstack"));
		reporter.handleEvent({ type: "agent_settled", aborted: false });
		snapshot = readCurrent();
		expect(snapshot.state).toBe("error");
		expect(snapshot.statusMessage).toBe("Gateway timeout");

		// Model + session name sync immediately.
		model = { provider: "openai", id: "gpt-5.4" };
		thinkingLevel = "off";
		sessionName = "Gateway fix";
		reporter.sync();
		snapshot = readCurrent();
		expect(snapshot.model).toEqual({ provider: "openai", id: "gpt-5.4" });
		expect(snapshot.sessionName).toBe("Gateway fix");
		expect(snapshot.thinkingLevel).toBe("off");

		// Reset clears transient state back to idle.
		reporter.reset();
		snapshot = readCurrent();
		expect(snapshot.state).toBe("idle");
		expect(snapshot.currentTask).toBeUndefined();

		// Dispose removes the state file.
		reporter.dispose();
		expect(existsSync(getInstanceFilePath(tempDir, 5151))).toBe(false);
	});

	it("tracks active worker subagents and promotes idle parent state to working/blocked", () => {
		const reporter = new InstanceReporter({
			mode: "interactive",
			instancesDir: tempDir,
			pid: 6161,
			now: () => 50_000,
			resolveTmux: async () => undefined,
			registerExitHook: false,
			source: {
				getCwd: () => "/work/orch",
				getSessionId: () => "sess-orch",
				getSessionFile: () => undefined,
				getSessionName: () => "Main orch",
				getModel: () => ({ provider: "chd-gateway", id: "nemochonk-nano-95b" }),
				getThinkingLevel: () => "high",
			},
		});

		const readCurrent = (): InstanceRecord => {
			const raw = JSON.parse(readFileSync(getInstanceFilePath(tempDir, 6161), "utf-8")) as unknown;
			return parseInstanceRecord(raw)!;
		};

		reporter.start();
		expect(readCurrent().state).toBe("idle");

		reportInstanceWorker({
			id: "worker-1",
			role: "worker",
			label: "worker-1 [qwen]",
			state: "working",
			model: { provider: "chd-gateway", id: "qwen3-coder" },
			currentTool: "edit: src/app.ts",
			startedAt: 45_000,
		});

		let snapshot = readCurrent();
		expect(snapshot.state).toBe("working");
		expect(snapshot.statusMessage).toBe("1 worker active");
		expect(snapshot.workers).toHaveLength(1);
		expect(snapshot.workers?.[0]?.currentTool).toBe("edit: src/app.ts");

		reportInstanceWorker({
			id: "worker-1",
			role: "worker",
			label: "worker-1 [qwen]",
			state: "waiting",
			startedAt: 45_000,
		});
		snapshot = readCurrent();
		expect(snapshot.state).toBe("blocked");
		expect(snapshot.statusMessage).toBe("1 worker waiting");

		removeInstanceWorker("worker-1");
		snapshot = readCurrent();
		expect(snapshot.state).toBe("idle");
		expect(snapshot.workers).toBeUndefined();

		reporter.dispose();
	});

	it("formats tmux choose-tree status strings safely and builds batched sync commands", () => {
		expect(escapeTmuxFormatText("fix #{bad} #[bg=red]")).toBe("fix ##{bad} ##[bg=red]");

		const livePanes = new Map<string, LiveTmuxPane>([
			[
				"%1",
				{
					paneId: "%1",
					sessionId: "$1",
					sessionName: "api",
					windowId: "@1",
					windowIndex: 0,
					windowName: "pi",
					paneIndex: 0,
					paneActive: true,
					windowActive: true,
					sessionAttached: true,
				},
			],
			[
				"%2",
				{
					paneId: "%2",
					sessionId: "$2",
					sessionName: "shell",
					windowId: "@2",
					windowIndex: 0,
					windowName: "bash",
					paneIndex: 0,
					paneActive: true,
					windowActive: true,
					sessionAttached: false,
				},
			],
		]);

		const instance: InstanceRecord = {
			version: 1,
			pid: 7001,
			app: "pi",
			mode: "interactive",
			cwd: "/work/api",
			sessionId: "s1",
			model: { provider: "chd-gateway", id: "nemochonk-nano-95b" },
			state: "working",
			activeToolCount: 0,
			workers: [
				{
					id: "w1",
					role: "worker",
					state: "working",
					currentTool: "bash: npm test #1",
					startedAt: 1000,
				},
			],
			startedAt: 1000,
			stateChangedAt: 2000,
			updatedAt: 2000,
			tmux: { paneId: "%1", sessionName: "api", windowId: "@1", windowIndex: 0, windowName: "pi", paneIndex: 0 },
		};

		const paneFmt = formatTmuxPaneStatus(instance);
		expect(paneFmt).toContain("● working");
		expect(paneFmt).toContain("[1w]");
		expect(paneFmt).toContain("nemochonk-nano-95b");
		expect(paneFmt).toContain("bash: npm test ##1");
		expect(paneFmt).not.toContain("#[default]");

		const rollupFmt = formatTmuxRollupStatus([instance]);
		expect(rollupFmt).toContain("● 1 working");
		expect(rollupFmt).toContain("(1w)");

		const cmds = buildTmuxSyncCommands([instance], livePanes).join(" ");
		expect(cmds).toContain("set-option -pq -t %1 @pi_status");
		expect(cmds).toContain("set-option -wq -t @1 @pi_window_status");
		expect(cmds).toContain("set-option -q -t $1 @pi_session_status");
		expect(cmds).toContain("set-option -puq -t %2 @pi_status");
		expect(cmds).toContain("set-option -wuq -t @2 @pi_window_status");
		expect(cmds).toContain("set-option -uq -t $2 @pi_session_status");
	});
});
