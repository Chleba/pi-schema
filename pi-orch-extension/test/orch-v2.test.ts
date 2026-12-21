import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Api, Model } from "@earendil-works/pi-ai";
import { visibleWidth } from "@earendil-works/pi-tui";
import { describe, expect, it } from "vitest";

import {
	buildChatModelFromCapabilities,
	parseOpenAiModelCapabilities,
} from "../../pi-chleba-extensions/lib/model-capabilities.ts";
import {
	applyProfileSamplingToPayload,
	clampEffortForModel,
	projectProfileSamplingOntoModel,
	resolveModelProfile,
} from "../../pi-chleba-extensions/lib/model-profile-loader.ts";
import { AgentBus, type AgentMail, formatMailDigestForMain } from "../agent-bus.ts";
import { buildHelpLines, formatPlainHelp, HELP_TOPICS } from "../help-command.ts";
import { applySubagentPanelEvent, renderCompactDashboardLines, renderLivePanelLines, subscribeSubagentPanelEvents, type LiveRunState, type SubagentPanelEvent } from "../live-panels.ts";
import { resolveConfiguredModel, spawnOrchSubagent } from "../role-runner.ts";
import {
	formatProjectConventionsSection,
	loadProjectProfile,
	resolveAutoVerifyCommand,
	scaffoldProjectProfile,
} from "../project-profile.ts";
import { loadOrchRolePromptDetailed } from "../prompt-loader.ts";
import {
	formatRevampedSystemInjection,
	isQuickLatencyPrompt,
	parseRevampedPromptSpec,
	parseRevampModeArg,
	resolveEffectiveRevampMode,
	shouldAutoRevampPrompt,
} from "../prompt-rewriter.ts";
import { createRuntimeState, setRuntimeTodos } from "../runtime.ts";
import { appendWorldModelEntry, formatWorldModelPromptSection } from "../world-model.ts";

function makeNemochonkModel(): Model<Api> {
	return {
		id: "nemochonk-nano-95b",
		name: "nemochonk-nano-95b",
		api: "openai-completions",
		provider: "chd-gateway",
		baseUrl: "http://127.0.0.1:11435/v1",
		reasoning: true,
		input: ["text", "image"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 1_048_576,
		maxTokens: 32_768,
		thinkingLevelMap: {
			off: "none",
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: "max",
		},
	} as Model<Api>;
}

describe("Orch v2 — Model Profiles, Prompt Sets, Rewriter, AgentBus & World Model", () => {
	it("applies temperature, top_p, and min_p to openai-completions payloads and projects onto Model", () => {
		const model = makeNemochonkModel();
		const payload: Record<string, unknown> = { model: model.id, messages: [] };
		applyProfileSamplingToPayload(payload, "openai-completions", {
			temperature: 1.0,
			top_p: 1.0,
			min_p: 0.005,
		});
		expect(payload.temperature).toBe(1.0);
		expect(payload.top_p).toBe(1.0);
		expect(payload.min_p).toBe(0.005);

		const profile = resolveModelProfile(model);
		const projected = projectProfileSamplingOntoModel(model, {
			...profile,
			samplingParams: { temperature: 1.0, top_p: 1.0, min_p: 0.005 },
		});
		expect(projected.samplingParams).toEqual({ temperature: 1.0, top_p: 1.0, min_p: 0.005 });

		// breadchonk-nano-95b alias resolves to the nemochonk-nano profile
		const breadchonkProfile = resolveModelProfile({ ...model, id: "breadchonk-nano-95b", name: "breadchonk-nano-95b" });
		expect(breadchonkProfile.promptSet).toBe("nemochonk-nano");
		expect(breadchonkProfile.samplingParams?.min_p).toBe(0.005);
	});

	it("clamps unsupported thinking effort levels per model thinkingLevelMap", () => {
		const nemo = makeNemochonkModel();
		expect(clampEffortForModel(nemo, "low")).toBe("low");
		expect(clampEffortForModel(nemo, "max")).toBe("max");
		// medium and xhigh are null on nemochonk-nano-95b
		expect(clampEffortForModel(nemo, "medium")).toBe("high");
		expect(clampEffortForModel(nemo, "xhigh")).toBe("max");
	});

	it("classifies auto-revamp complexity and parses RevampedPromptSpec clamping efforts", () => {
		expect(parseRevampModeArg("complex")).toBe("complex");
		expect(parseRevampModeArg("OFF")).toBe("off");
		expect(parseRevampModeArg("auto")).toBe("auto");
		expect(parseRevampModeArg("complex refactor of auth retry loop")).toBeUndefined();
		expect(resolveEffectiveRevampMode("complex", undefined)).toBe("complex");
		expect(resolveEffectiveRevampMode("complex", "off")).toBe("off");

		expect(shouldAutoRevampPrompt("yes", "complex", 36)).toBe(false);
		expect(shouldAutoRevampPrompt("/reload", "complex", 36)).toBe(false);
		expect(isQuickLatencyPrompt("what time is it?", 36)).toBe(true);
		expect(
			shouldAutoRevampPrompt(
				"Refactor the retry loop in auth.ts and add unit tests for timeout exhaustion",
				"complex",
				36,
			),
		).toBe(true);

		const nemo = makeNemochonkModel();
		const spec = parseRevampedPromptSpec(
			JSON.stringify({
				taskType: "agentic_multi_step",
				recommendedEffort: "xhigh",
				systemAddendum: "Fix retry loop and run unit tests.",
				fewShotExamples: [{ input: "edit retry", output: "<plan>x</plan><expected>y</expected>" }],
				decomposedSteps: [
					{
						id: "step-1",
						role: "explorer",
						goal: "Find retry.ts",
						detail: "Locate retry loop",
						tools: ["grep", "read"],
						paths: [],
						effort: "low",
						plan: "Search auth/",
						expected: "Exact file paths",
						dependsOn: [],
					},
				],
				revampedUserPrompt: "1. Find retry.ts 2. Fix loop 3. Run tests",
			}),
			"fix retry",
			nemo,
			"nemochonk-nano",
			"high",
		);

		expect(spec.recommendedEffort).toBe("max"); // xhigh clamped to max
		expect(spec.decomposedSteps[0].role).toBe("plan_codebase"); // explorer normalized
		expect(formatRevampedSystemInjection(spec)).toContain("Pre-Decomposed Short Tasks");
	});

	it("supports multiple concurrent in_progress todos in runtime state", () => {
		const state = createRuntimeState();
		const todos = setRuntimeTodos(state, [
			{ content: "Worker 1: theme tokens", status: "in_progress" },
			{ content: "Worker 2: model filters", status: "in_progress" },
			{ content: "Final check", status: "pending" },
		]);
		expect(todos.filter((t) => t.status === "in_progress")).toHaveLength(2);
	});

	it("delivers direct peer messages up to cap, suppresses duplicates, and flushes questions immediately", async () => {
		const woken: Array<{ envelopes: AgentMail[]; urgent: boolean }> = [];
		const deliveredPeers: AgentMail[] = [];

		const bus = new AgentBus({
			maxPeerMessagesPerAgent: 12,
			wakeupCoalesceMs: 5000,
			onWakeMain: (envelopes, urgent) => woken.push({ envelopes, urgent }),
			onDeliverToAgent: async (envelope) => {
				deliveredPeers.push(envelope);
				return { delivered: true };
			},
		});

		// Direct peer delivery works (>6 allowed up to 12)
		for (let i = 1; i <= 8; i++) {
			const res = await bus.send({
				from: "explorer-1",
				to: "worker-1",
				kind: "update",
				body: `Found symbol #${i} at src/file${i}.ts:${i * 10}`,
			});
			expect(res.ok).toBe(true);
		}
		expect(deliveredPeers).toHaveLength(8);

		// Duplicate message suppressed
		const dup = await bus.send({
			from: "explorer-1",
			to: "worker-1",
			kind: "update",
			body: "Found symbol #1 at src/file1.ts:10",
		});
		expect(dup.ok).toBe(false);
		expect(dup.reason).toContain("Duplicate");

		// Question to main flushes immediately with urgent=true
		await bus.send({
			from: "worker-1",
			to: "main",
			kind: "question",
			body: "Should timeout=0 disable timeouts?",
		});
		expect(woken).toHaveLength(1);
		expect(woken[0].urgent).toBe(true);
		expect(formatMailDigestForMain(woken[0].envelopes)).toContain("worker-1 -> main [question]");

		bus.dispose();
	});

	it("writes and formats shared world model safely across concurrent appends", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "orch-world-model-"));
		try {
			await Promise.all([
				appendWorldModelEntry(tmp, "verified_facts", "ModelRuntime lives in packages/coding-agent/src/core/model-runtime.ts", "explorer-1"),
				appendWorldModelEntry(tmp, "verified_facts", "ModelRuntime lives in packages/coding-agent/src/core/model-runtime.ts", "explorer-2"),
				appendWorldModelEntry(tmp, "ruled_out", "Editing models.generated.ts breaks upstream syncs", "worker-1"),
			]);
			const section = await formatWorldModelPromptSection(tmp);
			expect(section).toContain("## Verified Facts");
			expect(section).toContain("## Ruled-Out Hypotheses");
			// Deduplicated across explorer-1 and explorer-2
			expect(section.match(/ModelRuntime lives in/g)).toHaveLength(1);
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("loads prompts cleanly with fallback resolution", async () => {
		const loaded = await loadOrchRolePromptDetailed("orchestrator", {
			model: makeNemochonkModel(),
		});
		expect(loaded.content.length).toBeGreaterThan(50);
	});

	it("auto-detects project verify commands and loads .pi/project.json presets", async () => {
		const tmp = mkdtempSync(join(tmpdir(), "orch-project-profile-"));
		try {
			writeFileSync(join(tmp, "Cargo.toml"), '[package]\nname = "demo"\n', "utf8");

			const detected = loadProjectProfile(tmp);
			expect(detected.detectedKind).toBe("rust");
			expect(detected.verifyCommand).toBe("cargo check --quiet");
			expect(resolveAutoVerifyCommand(tmp, ["src/main.rs"])).toBe("cargo check --quiet");
			expect(resolveAutoVerifyCommand(tmp, ["src/main.rs"], "none")).toBeUndefined();
			expect(resolveAutoVerifyCommand(tmp, ["src/main.rs"], "cargo test --lib")).toBe("cargo test --lib");

			const scaffolded = await scaffoldProjectProfile(tmp);
			expect(scaffolded.written).toBe(true);
			writeFileSync(
				scaffolded.path,
				JSON.stringify({
					name: "breadgine",
					promptSet: "nemochonk-nano",
					workerIsolation: "worktree",
					verifyCommand: "cargo check --all-targets",
					verifyByExt: { ".wgsl": "naga-cli validate" },
					conventions: ["No HashMap iteration inside simulation tick."],
					skills: ["rts-architecture"],
				}),
				"utf8",
			);

			const loaded = loadProjectProfile(tmp);
			expect(loaded.exists).toBe(true);
			expect(loaded.promptSet).toBe("nemochonk-nano");
			expect(loaded.workerIsolation).toBe("worktree");
			expect(resolveAutoVerifyCommand(tmp, ["shaders/terrain.wgsl"])).toBe("naga-cli validate");
			expect(resolveAutoVerifyCommand(tmp, ["src/sim.rs"])).toBe("cargo check --all-targets");

			const section = formatProjectConventionsSection(tmp);
			expect(section).toContain("breadgine");
			expect(section).toContain("No HashMap iteration inside simulation tick.");
			expect(section).toContain("rts-architecture");
		} finally {
			rmSync(tmp, { recursive: true, force: true });
		}
	});

	it("renders a single unified compact dashboard box for multiple concurrent agents", () => {
		const now = 1_700_000_015_000;
		const runs: LiveRunState[] = [
			{
				id: "worker-1",
				role: "worker",
				label: "worker-1 [nemochonk·high]",
				status: "running",
				startedAt: now - 14_000,
				lastActivityAt: now,
				toolLines: ["edit src/sim.rs"],
				textTail: "",
			},
			{
				id: "explorer-1",
				role: "plan_codebase",
				label: "explorer-1 [qwen4·low]",
				status: "running",
				startedAt: now - 4_000,
				lastActivityAt: now,
				toolLines: ["mail -> worker-1: found TickLoop"],
				textTail: "",
			},
			{
				id: "worker-2",
				role: "worker",
				label: "worker-2 [nemochonk·high]",
				status: "done",
				startedAt: now - 21_000,
				lastActivityAt: now - 1_000,
				finishedAt: now - 1_000,
				toolLines: ["verify: cargo check --quiet"],
				textTail: "",
			},
		];

		const lines = renderCompactDashboardLines(runs, 80, { verified: 3, failed: 0 }, now);
		// Single top border + 3 rows + single bottom border = 5 lines total!
		expect(lines).toHaveLength(5);
		expect(lines[0]).toContain("Agents (2 active · 1 done)");
		expect(lines[0]).toContain("Schema ✓3");
		// Sorted by startedAt ascending: worker-2 (t-21s), worker-1 (t-14s), explorer-1 (t-4s)
		expect(lines[1]).toContain("worker-2");
		expect(lines[2]).toContain("worker-1");
		expect(lines[3]).toContain("mail -> worker-1");
	});

	it("shows thinking phase, waiting_reply status, and keeps finished agents visible for 12s in compact mode", () => {
		const runs = new Map<string, LiveRunState>();
		const t0 = 1_700_000_000_000;
		applySubagentPanelEvent(runs, { type: "run_start", id: "w1", role: "worker", label: "w1 [glm·high]", at: t0 });
		applySubagentPanelEvent(runs, { type: "thinking", id: "w1", at: t0 + 1000 });
		applySubagentPanelEvent(runs, { type: "run_start", id: "w2", role: "worker", label: "w2 [glm·high]", at: t0 + 500 });
		applySubagentPanelEvent(runs, { type: "run_status", id: "w2", status: "waiting_reply", at: t0 + 2000 });
		applySubagentPanelEvent(runs, { type: "run_start", id: "e1", role: "plan_codebase", label: "e1 [glm·low]", at: t0 + 800 });
		applySubagentPanelEvent(runs, { type: "tool", id: "e1", line: "grep auth", at: t0 + 1500 });
		applySubagentPanelEvent(runs, { type: "run_status", id: "e1", status: "done", at: t0 + 2000 });

		// At t0 + 9s (7s after e1 finished): e1 is still visible (<12s compact window)
		const lines = renderCompactDashboardLines([...runs.values()], 90, { verified: 1, failed: 0 }, t0 + 9_000);
		expect(lines).toHaveLength(5);
		expect(lines[0]).toContain("Agents (2 active · 1 done)");
		expect(lines[1]).toContain("thinking…");
		expect(lines[2]).toContain("? w2");
		expect(lines[3]).toContain("done (1 tools · grep auth)");
	});

	it("sanitizes multi-line bash tool args so live dashboard borders never wrap or corrupt", () => {
		const runs = new Map<string, LiveRunState>();
		const t0 = 1_700_000_000_000;
		applySubagentPanelEvent(runs, {
			type: "run_start",
			id: "w1",
			role: "worker",
			label: "worker-frontend\n[breadchonk]",
			at: t0,
		});
		applySubagentPanelEvent(runs, {
			type: "tool",
			id: "w1",
			line: "bash ls /home/chleba/Documents/rust/chd-web-main/src/html/breadgin\ncp /home/a /home/b",
			at: t0 + 1000,
		});
		applySubagentPanelEvent(runs, { type: "thinking", id: "w1", at: t0 + 2000 });

		const compact = renderCompactDashboardLines([...runs.values()], 90, { verified: 6, failed: 0 }, t0 + 3000);
		expect(compact).toHaveLength(3);
		for (const line of compact) {
			expect(line).not.toMatch(/[\r\n]/);
			expect(visibleWidth(line)).toBe(90);
		}

		const boxed = renderLivePanelLines([...runs.values()], 90, 4, t0 + 3000);
		for (const line of boxed) {
			expect(line).not.toMatch(/[\r\n]/);
			expect(visibleWidth(line)).toBe(90);
		}
	});

	it("builds structured and plain /help output for all topics", () => {
		const snap = {
			modelRef: "chd-gateway/nemochonk-nano-95b",
			effort: "high",
			promptSet: "nemochonk-nano",
			availablePromptSets: ["_base", "nemochonk-nano", "qwen4-35b"],
			projectName: "pi-chleba",
			projectKind: "typescript",
			autoVerify: "./node_modules/.bin/tsc --noEmit",
			activeAgents: 2,
			schemaVerified: 4,
			schemaFailed: 1,
			rewriterMode: "complex",
		};
		for (const topic of HELP_TOPICS) {
			const lines = buildHelpLines(topic, snap);
			expect(lines.length).toBeGreaterThan(3);
			const plain = formatPlainHelp(topic, snap);
			expect(plain).toContain("pi-chleba Help");
		}
		const allPlain = formatPlainHelp("all", snap);
		expect(allPlain).toContain("agent_spawn");
		expect(allPlain).toContain("/revamp");
		expect(allPlain).toContain("/decisions");
		expect(allPlain).toContain("/profile");
		expect(allPlain).toContain("/orch-project");
	});

	it("dynamically builds pi models from canonical gateway capabilities without hardcoded model names", () => {
		const arbitraryRow = {
			id: "my-brand-new-custom-model-v9",
			object: "model",
			capabilities: {
				context_window: 1_048_576,
				max_output_tokens: 32_768,
				reasoning: true,
				reasoning_efforts: ["none", "low", "high", "max"],
				thinking_format: "openai",
				vision: true,
				tools: true,
				recommended_sampling: { temperature: 1.0, top_p: 1.0, min_p: 0.005 },
			},
		};
		const caps = parseOpenAiModelCapabilities(arbitraryRow);
		expect(caps).toBeDefined();
		const built = buildChatModelFromCapabilities(caps!, {
			baseUrl: "http://127.0.0.1:11435/v1",
			defaultContextWindow: 128_000,
			defaultMaxTokens: 32_768,
		});
		expect(built.reasoning).toBe(true);
		expect(built.input).toEqual(["text", "image"]);
		expect(built.contextWindow).toBe(1_048_576);
		expect(built.thinkingLevelMap).toEqual({
			off: "none",
			minimal: null,
			low: "low",
			medium: null,
			high: "high",
			xhigh: null,
			max: "max",
		});
		expect(built.samplingParams).toEqual({ temperature: 1.0, top_p: 1.0, min_p: 0.005 });

		// Basalt dialect without nested `capabilities` still resolves context + vision dynamically
		const basaltCaps = parseOpenAiModelCapabilities({
			id: "custom-basalt-model",
			meta: { n_ctx: 262_144 },
			architecture: { input_modalities: ["text", "image"] },
		});
		const basaltModel = buildChatModelFromCapabilities(basaltCaps!, {
			defaultContextWindow: 128_000,
			defaultMaxTokens: 32_768,
		});
		expect(basaltModel.contextWindow).toBe(262_144);
		expect(basaltModel.input).toEqual(["text", "image"]);
		expect(basaltModel.reasoning).toBe(false);
	});

	it("inherits active parentModel for roles and never leaks a ghost panel entry when spawn fails early", async () => {
		const activeModel = { ...makeNemochonkModel(), id: "breadchonk-nano-95b", name: "breadchonk-nano-95b" };
		const emptyRegistry = {
			find: () => undefined,
			hasConfiguredAuth: () => false,
			getAvailable: () => [],
		} as unknown as Parameters<typeof resolveConfiguredModel>[0];

		// Both "inherit" and stale model ids fall back cleanly to the active parentModel
		expect(resolveConfiguredModel(emptyRegistry, "inherit", "inherit", "smart_friend", activeModel).id).toBe(
			"breadchonk-nano-95b",
		);
		expect(
			resolveConfiguredModel(emptyRegistry, "chd-gateway", "nemochonk-nano-95b", "smart_friend", activeModel).id,
		).toBe("breadchonk-nano-95b");

		// When model resolution fails with no parentModel, zero run_start events leak to the live dashboard
		const events: SubagentPanelEvent[] = [];
		const unsub = subscribeSubagentPanelEvents((ev) => events.push(ev));
		try {
			await expect(
				spawnOrchSubagent({
					role: "smart_friend",
					label: "smart-friend",
					prompt: "check",
					cwd: process.cwd(),
					modelRegistry: emptyRegistry,
					configState: {
						merged: {
							roles: {
								orchestrator: { provider: "inherit", model: "inherit" },
								worker: { provider: "inherit", model: "inherit" },
								validator: { provider: "inherit", model: "inherit" },
								smart_friend: { provider: "chd-gateway", model: "nemochonk-nano-95b" },
								research: { provider: "inherit", model: "inherit" },
								plan_codebase: { provider: "inherit", model: "inherit" },
							},
						},
					} as unknown as Parameters<typeof spawnOrchSubagent>[0]["configState"],
				}),
			).rejects.toThrow(/model not found/);
			expect(events).toHaveLength(0);
		} finally {
			unsub();
		}
	});
});
