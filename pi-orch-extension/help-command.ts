/**
 * Interactive `/help [topic]` reference card for pi-chleba + Orch v2.
 *
 * Displays live session metadata (active model, effort, prompt set, project profile,
 * active agents, Schema stats) plus filterable, scrollable sections covering every
 * command, tool, config path, and workflow. Supports switching topics live with
 * `Tab` / `1`-`6` and scrolling with `↑`/`↓`/`j`/`k`/`PgUp`/`PgDn`.
 */
import { DynamicBorder, type ExtensionAPI, type ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { matchesKey, truncateToWidth } from "@earendil-works/pi-tui";

import { resolveModelProfile } from "../pi-chleba-extensions/lib/model-profile-loader.ts";
import { listAvailablePromptSets, resolvePromptSetName } from "./prompt-loader.ts";
import { loadProjectProfile } from "./project-profile.ts";
import type { OrchRuntimeState } from "./runtime.ts";

export const HELP_TOPICS = ["all", "orch", "prompts", "schema", "models", "project"] as const;
export type HelpTopic = (typeof HELP_TOPICS)[number];

export interface HelpLine {
	kind: "section" | "entry" | "note" | "blank";
	title?: string;
	command?: string;
	detail?: string;
	text?: string;
}

export interface HelpContextSnapshot {
	modelRef: string;
	effort: string;
	promptSet: string;
	availablePromptSets: string[];
	projectName: string;
	projectKind: string;
	autoVerify: string;
	activeAgents: number;
	schemaVerified: number;
	schemaFailed: number;
	rewriterMode: string;
}

export function isHelpTopic(value: string): value is HelpTopic {
	return (HELP_TOPICS as readonly string[]).includes(value);
}

/** Build structured help lines for a given topic (tested directly in unit tests). */
export function buildHelpLines(topic: HelpTopic, snap: HelpContextSnapshot): HelpLine[] {
	const include = (section: Exclude<HelpTopic, "all">) => topic === "all" || topic === section;
	const lines: HelpLine[] = [];

	if (include("orch")) {
		lines.push(
			{ kind: "section", title: "Async Multi-Agent Orchestrator (Orch v2)" },
			{ kind: "note", text: "Main agent stays talkative & non-blocking: spawns short tasks, yields immediately, wakes reactively on mail." },
			{ kind: "entry", command: "agent_spawn", detail: "Launch 1..N short tasks concurrently (role, paths, plan, expected, verifyCommand, effort)" },
			{ kind: "entry", command: "agent_message", detail: "Reply to a waiting agent, steer a running worker mid-flight, or assign follow-up to idle worker" },
			{ kind: "entry", command: "agent_status / agent_kill", detail: "Inspect active agents instantly (no polling) or stop one / 'all'" },
			{ kind: "entry", command: "send_message (subagents)", detail: "Direct peer-to-peer messaging between agents + blocking questions to 'main' (cap: 12 + cycle guard)" },
			{ kind: "entry", command: "task_board / TodoWrite", detail: "Multi-in-progress task checklist (auto-synced with agent_spawn; stays visible 8s when complete)" },
			{ kind: "entry", command: "/orch [status|config|goal|takeover]", detail: "Orch control center, config inspector, and autonomous goal mode" },
			{ kind: "entry", command: "/orch-model [scope] [role] [model]", detail: "Assign models per role (defaults to 'inherit' = active session model)" },
			{ kind: "entry", command: "/orch-mail", detail: "View recent inter-agent AgentBus mail envelopes (.pi/orch/runs/<id>/bus.jsonl)" },
			{ kind: "entry", command: "/orch-todos [clear]", detail: "Inspect or clear the live Orch todo list" },
			{ kind: "blank" },
		);
	}

	if (include("prompts")) {
		lines.push(
			{ kind: "section", title: "Model Prompt Sets & Auto Prompt Rewriter" },
			{ kind: "note", text: `Active set: ${snap.promptSet} (rewriter: ${snap.rewriterMode}) · Available: ${snap.availablePromptSets.join(", ") || "_base"}` },
			{ kind: "entry", command: "/prompt-set [auto|<name>]", detail: "Switch model-specific orchestration prompts (~/.pi/agent/prompts/<set>/)" },
			{ kind: "entry", command: "/revamp [auto|complex|always|manual|off]", detail: "Inspect or switch live session auto-revamp mode for subsequent prompts" },
			{ kind: "entry", command: "/revamp <prompt>", detail: "Run low-effort Prompt Architect on a one-off prompt to preview, edit, and run" },
			{ kind: "entry", command: "orch_revamp_prompt (tool)", detail: "Orchestrator self-prepares detailed model-tailored briefs before spawning dynamic short-task agents" },
			{ kind: "note", text: "Auto mode: complex prompts auto-revamp; quick one-liners drop to 'low' effort automatically." },
			{ kind: "note", text: "Editable prompt dirs: ~/.pi/agent/prompts/{_base,nemochonk-nano,qwen4-35b,glm-5.3-flash}/ (supports {{include:...}})" },
			{ kind: "blank" },
		);
	}

	if (include("schema")) {
		lines.push(
			{ kind: "section", title: "Schema Decision Planning (<plan> / <expected>) & World Model" },
			{ kind: "note", text: `Session verdicts: ✓${snap.schemaVerified} verified · ✗${snap.schemaFailed} failed (enabled via settings.json schemaDecisions)` },
			{ kind: "entry", command: "<plan> + <expected>", detail: "Required before mutating tool batches in main & workers; verified deterministically on completion" },
			{ kind: "entry", command: "1st fail -> auto-revise", detail: "Failed workers automatically get 1 Schema 4-question self-revision pass on the same warm session" },
			{ kind: "entry", command: "2nd fail -> P3 escalate", detail: "Persistent same-shape failure stops retries, logs ruled-out hypothesis, escalates to reproducer / smart_friend" },
			{ kind: "entry", command: "/decisions  &  decisions tool", detail: "Inspect the append-only Decision Timeline (includes mirrored sub-agent contracts)" },
			{ kind: "entry", command: "world_model_update", detail: "Shared .pi/orch/world-model.md (Verified Facts, Active Invariants, Ruled-Out Hypotheses; preserved on /compact)" },
			{ kind: "blank" },
		);
	}

	if (include("models")) {
		lines.push(
			{ kind: "section", title: "Local Models, Sampling Profiles & Filtering" },
			{ kind: "note", text: `Active: ${snap.modelRef} · effort=${snap.effort} · Anthropic & OpenAI hidden via settings.json` },
			{ kind: "entry", command: "/model  &  /thinking", detail: "Pick live chd-gateway / ollamamq models (with live max_model_len & vision) or adjust effort (Shift+Tab)" },
			{ kind: "entry", command: "/profile", detail: "Inspect active model's resolved prompt set, sampling (temp/top_p/min_p), effort policy, and rewriter mode" },
			{ kind: "entry", command: "/params [profile] <key> <val>", detail: "View or update samplingParams (including min_p=0.005 for nemochonk-nano) — projected onto sub-agents too" },
			{ kind: "entry", command: "disabledProviders / excludedModels", detail: "Configured in ~/.pi/agent/settings.json to hide unwanted cloud providers/models cleanly" },
			{ kind: "blank" },
		);
	}

	if (include("project")) {
		lines.push(
			{ kind: "section", title: "Per-Project Presets, Themes & Config Paths" },
			{ kind: "note", text: `Current repo: ${snap.projectName} (${snap.projectKind}) · auto-verify: ${snap.autoVerify}` },
			{ kind: "entry", command: "/orch-project [init [force]]", detail: "Inspect or scaffold .pi/project.json (verifyCommand, verifyByExt, promptSet, worktree isolation, conventions, skills)" },
			{ kind: "entry", command: "workerIsolation: worktree", detail: "Run parallel workers in isolated .pi/orch/worktrees/<session>/<agent> branches with serialized auto-merge" },
			{ kind: "entry", command: "/settings  &  /hotkeys", detail: "Change themes (chleba-dark, chleba-light, omarchy-system), settings, and view all keyboard shortcuts" },
			{ kind: "entry", command: "/reload  &  /compact", detail: "Hot-reload extensions/prompts/themes/profiles; compact context (preserving Schema + world-model)" },
			{ kind: "note", text: "Versioned config (symlinked via ./install.sh):" },
			{ kind: "note", text: "  ~/.pi/agent/settings.json        ~/.pi/agent/model-profiles.json" },
			{ kind: "note", text: "  ~/.pi/agent/prompts/<set>/*.md   ~/.pi/agent/orch/config.json" },
			{ kind: "note", text: "  ~/.pi/agent/themes/chleba-{dark,light}.json   docs/harness-overhaul-plan.md" },
			{ kind: "blank" },
		);
	}

	// Trim trailing blank line
	while (lines.length > 0 && lines[lines.length - 1].kind === "blank") {
		lines.pop();
	}
	return lines;
}

/** Render plain-text output for non-UI/print contexts. */
export function formatPlainHelp(topic: HelpTopic, snap: HelpContextSnapshot): string {
	const header = `pi-chleba Help (${topic}) — ${snap.modelRef} · effort=${snap.effort} · promptSet=${snap.promptSet} · project=${snap.projectName}`;
	const body = buildHelpLines(topic, snap).map((line) => {
		switch (line.kind) {
			case "section":
				return `\n== ${line.title} ==`;
			case "entry":
				return `  ${(line.command ?? "").padEnd(32, " ")} ${line.detail ?? ""}`;
			case "note":
				return `  ${line.text ?? ""}`;
			case "blank":
				return "";
		}
	});
	return [header, ...body].join("\n");
}

function captureSnapshot(pi: ExtensionAPI, ctx: ExtensionCommandContext, state: OrchRuntimeState): HelpContextSnapshot {
	const model = ctx.model;
	const profile = resolveModelProfile(model, ctx.cwd);
	const project = loadProjectProfile(ctx.cwd);
	const promptSet = resolvePromptSetName({
		cwd: ctx.cwd,
		model,
		promptSetOverride: state.promptSetOverride ?? project.promptSet,
	});
	return {
		modelRef: model ? `${model.provider}/${model.id}` : "(no model)",
		effort: String(pi.getThinkingLevel() ?? "off"),
		promptSet,
		availablePromptSets: listAvailablePromptSets(ctx.cwd),
		projectName: project.name,
		projectKind: project.detectedKind,
		autoVerify: project.autoVerify ? (project.verifyCommand ?? "none detected") : "disabled",
		activeAgents: state.activeAsyncAgents,
		schemaVerified: state.schemaVerifiedCount,
		schemaFailed: state.schemaFailedCount,
		rewriterMode: state.revampModeOverride
			? `${state.revampModeOverride} (override)`
			: profile.promptRewriter.mode,
	};
}

export function registerHelpCommand(pi: ExtensionAPI, state: OrchRuntimeState): void {
	pi.registerCommand("help", {
		description: "Interactive pi-chleba & Orch v2 feature guide (/help [all|orch|prompts|schema|models|project])",
		getArgumentCompletions: (prefix) => {
			const matches = HELP_TOPICS.filter((t) => t.startsWith(prefix.trim().toLowerCase())).map((t) => ({
				value: t,
				label: t,
			}));
			return matches.length > 0 ? matches : null;
		},
		handler: async (args, ctx) => {
			const rawTopic = args.trim().toLowerCase();
			let initialTopic: HelpTopic = "all";
			if (rawTopic.length > 0) {
				if (!isHelpTopic(rawTopic)) {
					ctx.ui.notify(
						`Unknown help topic "${rawTopic}". Available topics: ${HELP_TOPICS.join(", ")}`,
						"warning",
					);
					return;
				}
				initialTopic = rawTopic;
			}

			const snap = captureSnapshot(pi, ctx, state);
			if (!ctx.hasUI) {
				process.stdout.write(`${formatPlainHelp(initialTopic, snap)}\n`);
				return;
			}

			await ctx.ui.custom<void>((tui, theme, _keybindings, done) => {
				let currentTopic: HelpTopic = initialTopic;
				let scrollOffset = 0;
				const border = new DynamicBorder((text) => theme.fg("borderAccent", text));

				const renderContentLines = (width: number): string[] => {
					const innerWidth = Math.max(20, width - 2);
					const cmdColWidth = Math.min(34, Math.max(20, Math.floor(innerWidth * 0.34)));
					return buildHelpLines(currentTopic, snap).map((line) => {
						switch (line.kind) {
							case "section":
								return truncateToWidth(
									` ${theme.bold(theme.fg("accent", `▎ ${line.title ?? ""}`))}`,
									width,
									theme.fg("dim", "…"),
								);
							case "entry": {
								const rawCmd = line.command ?? "";
								const paddedCmd =
									rawCmd.length >= cmdColWidth
										? `${rawCmd} `
										: `${rawCmd}${" ".repeat(cmdColWidth - rawCmd.length)}`;
								const styled = `   ${theme.fg("text", paddedCmd)}${theme.fg("muted", line.detail ?? "")}`;
								return truncateToWidth(styled, width, theme.fg("dim", "…"));
							}
							case "note":
								return truncateToWidth(`   ${theme.fg("dim", line.text ?? "")}`, width, theme.fg("dim", "…"));
							case "blank":
								return "";
						}
					});
				};

				const renderTopicTabs = (width: number): string => {
					const tabs = HELP_TOPICS.map((t, idx) => {
						const label = `${idx + 1}:${t}`;
						return t === currentTopic
							? theme.bold(theme.fg("accent", `[${label}]`))
							: theme.fg("dim", label);
					}).join(theme.fg("dim", "  "));
					return truncateToWidth(` ${tabs}`, width, theme.fg("dim", "…"));
				};

				return {
					render(width: number): string[] {
						const allLines = renderContentLines(width);
						const maxVisible = 20;
						const maxOffset = Math.max(0, allLines.length - maxVisible);
						scrollOffset = Math.min(scrollOffset, maxOffset);
						const visible = allLines.slice(scrollOffset, scrollOffset + maxVisible);

						const statusBar = truncateToWidth(
							` ${theme.bold(theme.fg("accent", "pi-chleba /help"))} ${theme.fg("dim", "·")} ${theme.fg("text", snap.modelRef)} ${theme.fg("dim", "·")} ${theme.fg("success", `effort:${snap.effort}`)} ${theme.fg("dim", "·")} ${theme.fg("accent", `prompts:${snap.promptSet}`)} ${theme.fg("dim", "·")} ${theme.fg("muted", `${snap.projectName} (${snap.projectKind})`)}`,
							width,
							theme.fg("dim", "…"),
						);

						const scrollInfo =
							maxOffset > 0
								? ` · lines ${scrollOffset + 1}-${Math.min(allLines.length, scrollOffset + maxVisible)}/${allLines.length}`
								: "";
						const footerHint = truncateToWidth(
							` ${theme.fg("dim", `Tab / 1-6 switch topic · ↑↓ / PgUp/PgDn scroll · Enter/Esc/q close${scrollInfo}`)}`,
							width,
							theme.fg("dim", "…"),
						);

						return [
							...border.render(width),
							statusBar,
							renderTopicTabs(width),
							"",
							...visible,
							"",
							footerHint,
							...border.render(width),
						];
					},
					invalidate(): void {
						border.invalidate();
					},
					handleInput(data: string): void {
						if (matchesKey(data, "escape") || matchesKey(data, "return") || data === "q" || data === "Q") {
							done(undefined);
							return;
						}
						if (matchesKey(data, "tab")) {
							const nextIdx = (HELP_TOPICS.indexOf(currentTopic) + 1) % HELP_TOPICS.length;
							currentTopic = HELP_TOPICS[nextIdx];
							scrollOffset = 0;
							tui.requestRender();
							return;
						}
						if (matchesKey(data, "shift+tab")) {
							const prevIdx = (HELP_TOPICS.indexOf(currentTopic) - 1 + HELP_TOPICS.length) % HELP_TOPICS.length;
							currentTopic = HELP_TOPICS[prevIdx];
							scrollOffset = 0;
							tui.requestRender();
							return;
						}
						if (data >= "1" && data <= String(HELP_TOPICS.length)) {
							currentTopic = HELP_TOPICS[Number(data) - 1];
							scrollOffset = 0;
							tui.requestRender();
							return;
						}
						if (matchesKey(data, "down") || data === "j") {
							scrollOffset += 1;
							tui.requestRender();
							return;
						}
						if (matchesKey(data, "up") || data === "k") {
							scrollOffset = Math.max(0, scrollOffset - 1);
							tui.requestRender();
							return;
						}
						if (matchesKey(data, "pageDown") || data === " ") {
							scrollOffset += 10;
							tui.requestRender();
							return;
						}
						if (matchesKey(data, "pageUp")) {
							scrollOffset = Math.max(0, scrollOffset - 10);
							tui.requestRender();
							return;
						}
						if (data === "g") {
							scrollOffset = 0;
							tui.requestRender();
							return;
						}
						if (data === "G") {
							scrollOffset = 9999;
							tui.requestRender();
							return;
						}
					},
				};
			});
		},
	});
}
