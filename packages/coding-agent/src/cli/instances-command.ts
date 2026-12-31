/**
 * CLI command for inspecting and managing running pi instances (`pi instances` / `pi ps`).
 */

import chalk from "chalk";
import { APP_NAME, getInstancesDir } from "../config.ts";
import {
	isInsideTmux,
	type LiveInstance,
	listLiveInstances,
	syncTmuxInstanceOptions,
} from "../core/instance-registry.ts";
import type { SettingsManager } from "../core/settings-manager.ts";
import {
	buildInstanceTreeRows,
	formatElapsedDuration,
	type InstanceGroupMode,
	InstanceMonitorComponent,
	type InstanceStatusFilter,
} from "../modes/interactive/components/instance-monitor.ts";
import { stopThemeWatcher } from "../modes/interactive/theme/theme.ts";
import { flushStdout } from "../utils/flush-stdout.ts";
import { shortenHomePath } from "../utils/paths.ts";
import { createStartupTui, startStartupTui } from "./startup-ui.ts";

export interface ParsedInstancesArgs {
	help: boolean;
	json: boolean;
	plain: boolean;
	syncTmux: boolean;
	filter: InstanceStatusFilter;
	groupMode?: InstanceGroupMode;
	error?: string;
}

export function isInstancesSubcommand(args: readonly string[]): boolean {
	return args[0] === "instances" || args[0] === "ps";
}

export function parseInstancesArgs(args: readonly string[]): ParsedInstancesArgs {
	const result: ParsedInstancesArgs = {
		help: false,
		json: false,
		plain: false,
		syncTmux: false,
		filter: "all",
	};

	for (let i = 0; i < args.length; i++) {
		const arg = args[i]!;
		if (arg === "--help" || arg === "-h") {
			result.help = true;
		} else if (arg === "--json") {
			result.json = true;
		} else if (arg === "--plain") {
			result.plain = true;
		} else if (arg === "--sync-tmux") {
			result.syncTmux = true;
		} else if (arg === "--active" || arg === "--running") {
			result.filter = "active";
		} else if (arg === "--blocked") {
			result.filter = "blocked";
		} else if (arg === "--group") {
			const next = args[i + 1];
			if (next === "tmux" || next === "project") {
				result.groupMode = next;
				i++;
			} else {
				result.error = `--group requires "tmux" or "project"`;
				return result;
			}
		} else if (arg === "--offline") {
			// Global flag handled in main(); accept without error.
		} else {
			result.error = `Unknown option "${arg}" for "${APP_NAME} instances"`;
			return result;
		}
	}

	return result;
}

export function printInstancesHelp(): void {
	console.log(`${chalk.bold(`${APP_NAME} instances`)} - Show and manage running ${APP_NAME} instances across tmux sessions

${chalk.bold("Usage:")}
  ${APP_NAME} instances [options]
  ${APP_NAME} ps [options]

${chalk.bold("Options:")}
  --active, --running     Show only working or blocked instances
  --blocked               Show only blocked or errored instances
  --group <tmux|project>  Initial tree grouping (default: tmux when inside tmux)
  --plain                 Print a static tree to stdout instead of opening the TUI
  --json                  Print live instances as JSON and exit
  --sync-tmux             Sync @pi_status/@pi_window_status/@pi_session_status into tmux and exit
  --help, -h              Show this help

${chalk.bold("Tmux popup example (~/.tmux.conf):")}
  bind-key P display-popup -E -w 90% -h 80% "${APP_NAME} instances"
`);
}

function formatPlainState(state: LiveInstance["state"]): string {
	switch (state) {
		case "working":
			return "● working";
		case "blocked":
			return "! blocked";
		case "error":
			return "✗ error";
		case "done":
			return "✓ done";
		case "idle":
			return "○ idle";
	}
}

/** Format live instances as a plain-text tree suitable for stdout or piping. */
export function formatInstancesPlain(
	instances: readonly LiveInstance[],
	options: {
		groupMode?: InstanceGroupMode;
		filter?: InstanceStatusFilter;
		now?: number;
	} = {},
): string {
	const groupMode =
		options.groupMode ?? (instances.some((instance) => instance.tmux !== undefined) ? "tmux" : "project");
	const filter = options.filter ?? "all";
	const now = options.now ?? Date.now();
	const { rows } = buildInstanceTreeRows(instances, groupMode, filter, "", new Set());

	if (rows.length === 0) {
		return instances.length === 0
			? `No running ${APP_NAME} instances found.`
			: `No ${APP_NAME} instances match filter "${filter}".`;
	}

	const lines: string[] = [];
	for (const row of rows) {
		if (row.kind === "group") {
			const counts: string[] = [];
			if (row.group.workingCount > 0) counts.push(`${row.group.workingCount} working`);
			if (row.group.blockedCount > 0) counts.push(`${row.group.blockedCount} blocked`);
			if (row.group.errorCount > 0) counts.push(`${row.group.errorCount} error`);
			if (row.group.workerCount > 0) {
				counts.push(`${row.group.workerCount} worker${row.group.workerCount === 1 ? "" : "s"}`);
			}
			if (row.group.idleCount > 0) counts.push(`${row.group.idleCount} idle`);
			lines.push(`${row.group.label} (${counts.join(", ")})`);
			continue;
		}

		if (row.kind === "worker") {
			const outer = row.parentIsLast ? "   " : "│  ";
			const branch = row.isLast ? "└─" : "├─";
			const state =
				row.worker.state === "working" ? "● working" : row.worker.state === "waiting" ? "! waiting" : "○ idle";
			const label = row.worker.label ?? `${row.worker.id} [${row.worker.role}]`;
			const model = row.worker.model ? `  ${row.worker.model.provider}/${row.worker.model.id}` : "";
			const tool = row.worker.currentTool ? `  ${row.worker.currentTool}` : "";
			const elapsed = formatElapsedDuration(now - row.worker.startedAt);
			lines.push(`  ${outer}${branch} ${label}  ${state}${model}  ${elapsed}${tool}`);
			continue;
		}

		const { instance, isLast } = row;
		const branch = isLast ? "└─" : "├─";
		const loc =
			groupMode === "tmux" && instance.tmux
				? `${instance.tmux.windowIndex}:${instance.tmux.paneIndex}`
				: instance.tmux
					? `${instance.tmux.sessionName}:${instance.tmux.windowIndex}.${instance.tmux.paneIndex}`
					: `pid:${instance.pid}`;
		const model = instance.model ? `${instance.model.provider}/${instance.model.id}` : "no-model";
		const thinking = instance.thinkingLevel && instance.thinkingLevel !== "off" ? ` [${instance.thinkingLevel}]` : "";
		const elapsed = formatElapsedDuration(now - instance.stateChangedAt);
		const detailParts: string[] = [];
		if (instance.state === "working" && instance.currentTool) {
			detailParts.push(instance.currentTool);
		} else if (instance.statusMessage) {
			detailParts.push(instance.statusMessage);
		}
		if (instance.sessionName) detailParts.push(instance.sessionName);
		if (instance.currentTask && instance.currentTask !== instance.sessionName) {
			detailParts.push(`"${instance.currentTask}"`);
		}
		if (groupMode === "tmux") {
			detailParts.push(shortenHomePath(instance.cwd));
		}
		const details = detailParts.length > 0 ? `  ${detailParts.join(" · ")}` : "";
		lines.push(`  ${branch} ${loc}  ${formatPlainState(instance.state)}  ${model}${thinking}  ${elapsed}${details}`);
	}

	return lines.join("\n");
}

function filterInstancesForJson(instances: readonly LiveInstance[], filter: InstanceStatusFilter): LiveInstance[] {
	switch (filter) {
		case "all":
			return [...instances];
		case "active":
			return instances.filter((instance) => instance.state === "working" || instance.state === "blocked");
		case "blocked":
			return instances.filter((instance) => instance.state === "blocked" || instance.state === "error");
	}
}

export async function runInstancesCommand(
	args: readonly string[],
	settingsManager: SettingsManager,
	options: { instancesDir?: string } = {},
): Promise<number> {
	const parsed = parseInstancesArgs(args);
	if (parsed.error) {
		console.error(chalk.red(`Error: ${parsed.error}`));
		console.error(chalk.dim(`Use "${APP_NAME} instances --help" for usage.`));
		return 1;
	}
	if (parsed.help) {
		printInstancesHelp();
		return 0;
	}

	const instancesDir = options.instancesDir ?? getInstancesDir();

	if (parsed.syncTmux) {
		syncTmuxInstanceOptions({ instancesDir });
		return 0;
	}

	if (parsed.json) {
		const instances = filterInstancesForJson(listLiveInstances({ instancesDir }), parsed.filter);
		process.stdout.write(`${JSON.stringify(instances, null, 2)}\n`);
		return 0;
	}

	if (parsed.plain || !process.stdin.isTTY || !process.stdout.isTTY) {
		const instances = listLiveInstances({ instancesDir });
		process.stdout.write(
			`${formatInstancesPlain(instances, { groupMode: parsed.groupMode, filter: parsed.filter })}\n`,
		);
		return 0;
	}

	const ui = await createStartupTui(settingsManager);
	const maxVisibleRows = Math.max(4, Math.floor(Math.max(10, ui.terminal.rows - 10) / 2));

	return new Promise<number>((resolve) => {
		let settled = false;
		const finish = (code: number) => {
			if (settled) return;
			settled = true;
			process.off("SIGINT", onSignal);
			process.off("SIGTERM", onSignal);
			monitor.dispose();
			ui.stop();
			stopThemeWatcher();
			void flushStdout().then(() => resolve(code));
		};
		const onSignal = () => finish(0);
		process.on("SIGINT", onSignal);
		process.on("SIGTERM", onSignal);

		const monitor = new InstanceMonitorComponent({
			instancesDir,
			initialFilter: parsed.filter,
			initialGroupMode: parsed.groupMode ?? (isInsideTmux() ? "tmux" : undefined),
			maxVisibleRows,
			requestRender: () => ui.requestRender(),
			onJump: () => finish(0),
			onClose: () => finish(0),
		});

		ui.addChild(monitor);
		ui.setFocus(monitor);
		startStartupTui(ui, settingsManager);
	});
}
