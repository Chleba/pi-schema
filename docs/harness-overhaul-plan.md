# Pi-Chleba Harness Overhaul — Architecture & Implementation Specification

> Versioned specification for the pi-chleba v2 harness overhaul: Anthropic exclusion, unified `~/.pi/agent/` model profiles and prompt sets, automatic self-preparing Prompt Rewriter, Orch v2 async parallel talkative orchestrator with direct inter-agent messaging, deep Schema `<plan>`/`<expected>` micro-task contracts, and modern high-contrast TUI themes.

---

## 1. Decided Design Choices

| Decision | Selected Approach |
|---|---|
| **Anthropic removal** | Hide both the built-in `anthropic` provider (`disabledProviders: ["anthropic"]`) and `anthropic/*` / `*claude*` models exposed via aggregators (`excludedModels`) in `settings.json`, enforced centrally in `ModelRuntime`. Zero edits to `packages/ai/src/models.generated.ts` so upstream syncs stay clean. |
| **Model params consolidation** | Delete `pi-chleba-extensions/model-params.ts`, `pi-config/model-params.json`, and the redundant `sampling-params.ts` symlink. Replace with unified `pi-chleba-extensions/model-profiles.ts` + `~/.pi/agent/model-profiles.json` (supporting `min_p` and projecting `samplingParams` onto both main sessions and subagents). |
| **Prompt Rewriter & self-preparing agents** | `auto` mode (`mode: "complex"` for `nemochonk-nano-95b` and orchestrator dynamic-agent preparation). Agents actively self-prepare detailed, model-tailored prompts for spawned short-task agents so the user gets exact results via shorter, well-specified tasks. `/revamp` is also available manually. |
| **Inter-agent messaging** | Direct peer-to-peer + parent-child messaging over `AgentBus` (`main` <-> agents and `agent` <-> `agent`). Generous configurable cap (`maxPeerMessagesPerAgent: 12`) paired with duplicate/cycle loop detection rather than a restrictive low cap. |
| **Schema `<plan>`/`<expected>` strictness** | Enabled by default via `settings.json` (`schemaDecisions.enabled: true`). Required for mutating tool batches in both main and worker sessions, with 1 automatic self-revision (`autoReviseWorkers: true`) before escalating to `main` and 2nd same-shape failure escalating to a minimal reproducer / world-model revision / advisor. |

---

## 2. System Architecture

```mermaid
flowchart TB
    User["User (TUI / Chat)"] <--> Main["Main Agent (Always Talkative Orchestrator)"]
    Main <-->|"auto-revamp / self-prepare short tasks"| Rewriter["Prompt Rewriter Agent (effort: low)"]

    subgraph Config["~/.pi/agent/ (symlinked to pi-config/)"]
        Settings["settings.json (disabledProviders, excludedModels, schemaDecisions, theme)"]
        Profiles["model-profiles.json (sampling incl. min_p, effortPolicy, promptSet, promptRewriter)"]
        PromptSets["prompts/{_base, nemochonk-nano, qwen4-35b, glm-5.3-flash}/*.md"]
        OrchCfg["orch/config.json (roles, concurrency, worktree, bus limits)"]
        Themes["themes/{chleba-dark, chleba-light, omarchy-system}.json"]
    end

    Config --> Main
    Config --> Supervisor

    subgraph OrchV2["Orch v2 Async Runtime (pi-orch-extension)"]
        Supervisor["Agent Supervisor & Task Board"]
        Bus["AgentBus (direct peer + parent mail, burst coalescing, cycle guard)"]
        WorldModel[".pi/orch/world-model.md (Shared Schema P2 State)"]
        Timeline["Schema Decision Timeline (append-only JSONL)"]
    end

    Main <-->|"agent_spawn / agent_message / agent_status / agent_kill (non-blocking)"| Supervisor
    Bus -->|"pi.sendMessage(triggerTurn: true)"| Main
    Supervisor --> W1["Worker 1 (short task + plan/expected + verifyCommand)"]
    Supervisor --> W2["Worker 2 (disjoint scope / worktree)"]
    Supervisor --> E1["Explorer / Research (effort: low)"]
    Supervisor --> V1["Validator / Advisor (effort: max)"]
    W1 <--> Bus
    W2 <--> Bus
    E1 <--> Bus
    V1 <--> Bus
    W1 & W2 & V1 --> Timeline
    W1 & W2 & V1 <--> WorldModel
```

---

## 3. Bugs & Hygiene Fixed First (Phase 0)

1. **`theme.ts` (`planBlock`/`expectedBlock`) broken borders:** Previously computed footer dash counts from `border.length` (including ANSI escape bytes), creating overhanging borders and ignoring `planBg`/`expectedBg`/`planLabel`/`expectedLabel`. Fixed with clean, width-independent left-bar callouts (`▎ PLAN` / `▎ EXPECTED`) using the semantic theme tokens.
2. **`decision-entry.ts` uniform yellow label:** Now color-codes headers by outcome (`✓` emerald for `success`, `✗` rose for `failure`, `◐` amber for `partial`).
3. **`pi-orch-extension/footer.ts` idle redraw loop:** Previously ran a 180ms `setInterval` permanently even when idle (~5.5 full TUI redraws/sec). Now only ticks while a turn or background subagent is active and stops immediately when idle.
4. **`pi-orch-extension/runtime.ts` parallel todo crash:** `setRuntimeTodos` previously threw when more than one todo had status `in_progress`, contradicting parallel worker dispatch. Now allows multiple concurrent `in_progress` items (requiring at least one while incomplete).
5. **`schema-decisions.ts` prompt/copy defects:** Fixed `buildDeclarationRequiredMessage` example (replaced read-only `read` example with a real mutating `edit` example) and fixed string typos (`errors.Actual`, `declaration. none`).
6. **Removed legacy `model-params`:** Deleted `pi-chleba-extensions/model-params.ts` and `pi-config/model-params.json`; removed legacy `sampling-params.ts` symlink from `pi-config/install.sh` (which stripped `min_p`).
7. **Config & install hygiene:** Removed duplicate `npm:pi-orch-extension` from `pi-config/settings.json`; updated `pi-config/install.sh` to symlink `chd-gateway.ts`, `ask.ts`, `model-profiles.ts`, `orch`, `model-profiles.json`, `prompts/`, and `themes/`.

---

## 4. Workstreams & Specifications

### 4.1 Provider & Model Filtering (Anthropic Removal)

- **Settings (`packages/coding-agent/src/core/settings-schema.ts`, `settings-defaults.ts`, `settings-manager.ts`):**
  - `disabledProviders?: string[]` — provider IDs skipped before composition, availability checks, and `/login` listing.
  - `excludedModels?: string[]` — case-insensitive glob patterns matched against `model.id` and `${model.provider}/${model.id}`.
- **Central enforcement (`packages/coding-agent/src/core/model-runtime.ts`):**
  - `ModelRuntime` filters `disabledProviders` out of `providerIds()` / `rebuildProviders()` and excludes matching models in `updateModelSnapshot()`, `runAvailabilityRefresh()`, and `getModel()`.
  - Propagates automatically to `/model`, `Ctrl+P`, `/orch-model`, and SDK consumers.
- **Default `pi-config/settings.json`:**
  ```json
  "disabledProviders": ["anthropic"],
  "excludedModels": ["anthropic/*", "*claude*"]
  ```
- **Orch defaults (`pi-orch-extension/config.ts`):** Replaced all hardcoded `anthropic/claude-*` role defaults with `"inherit"` (inherits active main session model unless overridden in `orch/config.json`).

### 4.2 Unified `~/.pi/agent/` Model Profiles & Prompt Sets

Versioned in `pi-config/` and symlinked into `~/.pi/agent/`:

```text
~/.pi/agent/
├── settings.json
├── model-profiles.json
├── orch/
│   └── config.json
├── prompts/
│   ├── _base/
│   │   ├── orchestrator.md
│   │   ├── worker.md
│   │   ├── validator.md
│   │   ├── explorer.md
│   │   ├── research.md
│   │   ├── advisor.md
│   │   └── prompt-rewriter.md
│   ├── nemochonk-nano/
│   │   ├── profile.json
│   │   ├── orchestrator.md
│   │   ├── worker.md
│   │   ├── validator.md
│   │   ├── explorer.md
│   │   ├── research.md
│   │   └── prompt-rewriter.md
│   ├── qwen4-35b/
│   │   ├── profile.json
│   │   ├── orchestrator.md
│   │   ├── worker.md
│   │   └── validator.md
│   └── glm-5.3-flash/
│       ├── profile.json
│       ├── orchestrator.md
│       └── worker.md
└── themes/
    ├── chleba-dark.json
    ├── chleba-light.json
    └── omarchy-system.json
```

#### Shared Profile Loader (`pi-chleba-extensions/lib/model-profile-loader.ts`)
- Loads and merges `~/.pi/agent/model-profiles.json` + `<cwd>/.pi/model-profiles.json` with mtime caching (edits apply live).
- Matches any `(provider, modelId)` via exact match -> longest glob match -> `defaultPromptSet`.
- Exposes:
  - `samplingParams` (including `temperature`, `top_p`, `min_p`, `top_k`, `presence_penalty`, `frequency_penalty`, `repetition_penalty`) and `samplingParamsByThinkingLevel`.
  - `effortPolicy` (`quick`, `standard`, `complex`, and `byRole`).
  - `promptSet` name.
  - `promptRewriter` configuration (`mode`, `rewriterModel`, `rewriterEffort`, `includeFewShot`, `decomposeSteps`).
- Applied in **two places** so main and subagents always stay consistent:
  1. `pi-chleba-extensions/model-profiles.ts` via `before_provider_request` (with API-aware mapping and `/profile` + `/prompt-set` commands).
  2. `pi-orch-extension/role-runner.ts` by projecting `samplingParams` onto the `Model` passed to `createAgentSession({ model })` (which `pi-ai`'s `openai-completions` adapter sends natively even when `noExtensions: true`).
- `pi-chleba-extensions/chd-gateway.ts` also attaches `nemochonk-nano-95b`'s recommended HF defaults (`temperature: 1.0, top_p: 1.0, min_p: 0.005`) directly on the discovered model.

#### Composable Prompt Loader (`pi-orch-extension/prompt-loader.ts`)
Resolution order for `(role, modelId, overrideSet?)`:
1. `<cwd>/.pi/prompts/<set>/<role>.md`
2. `~/.pi/agent/prompts/<set>/<role>.md`
3. `~/.pi/agent/prompts/_base/<role>.md`
4. Extension-bundled fallback in `pi-orch-extension/prompts/`

Supports `{{include:../_base/<file>.md}}` (cycle-guarded) and `{{var}}` interpolation (`{{modelId}}`, `{{promptSet}}`, `{{maxParallelWorkers}}`, `{{activeTools}}`).

### 4.3 Auto Prompt Rewriter & Self-Preparing Dynamic Agents

Designed around Hugging Face's `nemochonk-nano-95b` prompting tips and generalized to any profile:
- Clear system message stating task, desired format, and hard constraints.
- Few-shot examples when structured output (`<plan>`/`<expected>`, JSON verdicts, tool sequences) is required.
- Explicit decomposition into short, self-contained agentic steps with concrete tool lists and file scopes.
- Per-request reasoning effort: `low` for latency-sensitive/read-only/rewriter calls, `high` for standard coding, `max` for complex reasoning/validation/escalation (clamped via `clampThinkingLevel` to each model's `thinkingLevelMap`).
- Sampling: `temperature: 1.0, top_p: 1.0, min_p: 0.005` for `nemochonk-nano-95b`.

#### Three Entry Points
1. **Automatic self-preparation for complex user turns (`before_agent_start` / input interceptor):** When the active model profile has `promptRewriter.mode: "complex"` (default for `nemochonk-nano-95b`) or `"always"`, trivial/short prompts run immediately at `effortPolicy.quick` (`low`), while multi-step/ambiguous prompts run a fast `effort: "low"` rewriter pass that returns a structured `RevampedPromptSpec` (`systemAddendum`, `fewShotExamples`, `decomposedSteps`, `recommendedEffort`, `revampedUserPrompt`) applied to that turn.
2. **Orchestrator self-preparation tool (`orch_revamp_prompt`):** Before spawning dynamic short-task agents, the orchestrator can prepare model-specific, richly detailed task packets tailored to the target worker's model (e.g., adding few-shot `<plan>`/`<expected>` examples, exact tool lists, file scopes, and effort tier when targeting `nemochonk-nano-95b`).
3. **Manual `/revamp <prompt>` command:** Runs the rewriter, previews the revamped prompt + decomposed micro-tasks + chosen effort in a TUI card, and lets the user run, edit, or cancel.

### 4.4 Orch v2 — Async Parallel Talkative Orchestrator & Direct Inter-Agent Bus

#### Key Architectural Shift
- **Non-blocking `agent_spawn`:** Returns immediately (`<50ms`) with `{ agentId, role, model, effort, paths, status: "running" }`. The main agent narrates what it launched and immediately yields control to the user — never freezing the terminal.
- **`AgentBus` (`pi-orch-extension/agent-bus.ts`):**
  - Typed `AgentMail` envelopes (`task`, `question`, `reply`, `update`, `steer`, `completed`, `failed`, `stalled`).
  - **Direct peer-to-peer delivery:** Agents can message `"main"` OR any active sibling by `agentId` (`send_message`), waking or steering the recipient directly.
  - **Burst coalescing:** Multiple completions arriving within `wakeupCoalesceMs` (default `350ms`) coalesce into one wakeup turn via `pi.sendMessage({ customType: "orch-agent-mail", content, display: false }, { triggerTurn: true, deliverAs: "followUp" })`. Questions flush immediately.
  - **Smart chatter & cycle guard:** Generous `maxPeerMessagesPerAgent` (default `12`, configurable in `orch/config.json`) plus duplicate-content / A<->B ping-pong detection. Every envelope is logged to `.pi/orch/runs/<sessionId>/bus.jsonl`.
- **`AgentSupervisor` (`pi-orch-extension/agent-supervisor.ts`):**
  - Manages live `AgentActor` instances (`running | waiting_reply | idle | completed | failed | aborted`).
  - Global active-worker disjoint `paths` guard across all concurrently running workers (plus opt-in `workerIsolation: "worktree"` with sequential merge).
  - Live `waiting_reply` resume via `session.prompt(reply)` — zero blocked tool promises.
  - Warm idle pool (TTL 5 min) so `agent_message` can send fast follow-ups to a finished worker.
- **Tool surface:**
  - Main agent (all `executionMode: "parallel"`, non-blocking): `agent_spawn`, `agent_message`, `agent_status`, `agent_kill`, `orch_revamp_prompt`, `task_board` (multi-`in_progress` board linked to `agentId` + Schema contract).
  - Subagent-only tools: `send_message`, `world_model_update`, `report_result`.
  - Legacy `orch_delegate` / `orch_parallel` / `orch_parallel_workers` remain thin wrappers or aliases where needed for existing tests while the orchestrator prompts drive the new async tools.

### 4.5 Schema `<plan>`/`<expected>` Micro-Task Contracts & World Model

- **First-class setting (`settings.json`):**
  ```json
  "schemaDecisions": {
    "enabled": true,
    "requireDeclarations": true,
    "escalationThreshold": 2,
    "subagentTracking": true,
    "autoReviseWorkers": true,
    "worldModel": true
  }
  ```
  Env var `PI_SCHEMA_DECISIONS=0|1` overrides for CLI/CI.
- **Worker `TaskContract`:** Every worker spawn carries `plan`, `expected`, and optional `verifyCommand`.
  - Inside the worker, `createSchemaDecisionHooks` enforces `<plan>`/`<expected>` before mutating tool batches.
  - When the worker completes, `AgentSupervisor` runs `verifyCommand` deterministically (zero LLM cost), writes a `DecisionEntry` into the main session Timeline, and certifies `actual` against `expected`.
  - **1st failure:** If `autoReviseWorkers` is true, sends Schema's 4-question revision prompt to the same live worker for 1 self-correction pass.
  - **2nd same-shape failure (Schema P3):** Escalates to `main` with a minimal-reproducer / `advisor` (`effort: "max"`) / world-model revision recommendation.
- **Shared World Model (Schema P2 — `.pi/orch/world-model.md`):** Bounded (~120 lines) shared file with `Verified Facts`, `Active Invariants`, and `Ruled-Out Hypotheses`, injected into newly spawned agents so parallel short tasks share verified reality.
- **Compaction-aware Timeline & Sub-agent Mirroring:** Sub-agent micro-task contract outcomes mirror directly into the main session Timeline via `pi.appendDecision(...)`, and `_runDefaultCompaction` automatically injects recent failed/revised decisions plus `.pi/orch/world-model.md` so long sessions never lose verified facts or ruled-out hypotheses across compaction.
- **Project Auto-Certify & Per-Project Presets (`project-profile.ts`, `/orch-project`):** Reads `<cwd>/.pi/project.json` (with auto-detected fallbacks for `Cargo.toml`, `go.mod`, `tsconfig.json`, and Python files) to attach fast static verification checks to workers automatically (opt out with `verifyCommand: "none"` or `autoVerify: false`), pin per-repo `promptSet` / `workerIsolation`, and inject project conventions & recommended skills.
- **Worktree Isolation in `AgentSupervisor`:** When `workerIsolation: "worktree"` is active (globally or in `.pi/project.json`), each async worker runs in an isolated git worktree, verifies inside it, and commits + merges sequentially through an in-process merge queue on pass (preserving conflicted worktrees intact for steering).

### 4.6 Modern High-Contrast UI, Themes & Live Dashboard

- **Themes (`pi-config/themes/`):**
  - `chleba-dark.json` — Obsidian slate (`#111318` base, `#181b23` panel, `#e6edf3` primary ~14:1, `#9ba5b4` muted ~6.8:1, `#788394` dim ~4.6:1, `#58b8ff` sky accent, `#34d399` emerald, `#fbbf24` amber, `#fb7185` coral-rose, `#a78bfa` lavender).
  - `chleba-light.json` — High-contrast alabaster (`#f8fafc` base, `#0f172a` ink, `#475569` muted, `#64748b` dim).
  - Upgraded `omarchy-system.json` (raised `dimText` contrast to >=4.5:1) and updated `omarchy-system-theme.ts` to map Omarchy light/dark to `chleba-light` / `chleba-dark`.
- **Unified Compact Live Dashboard (`pi-orch-extension/live-panels.ts`):** Single bordered card above the editor with 1 dense row per agent (`role`, `model·effort`, elapsed time, last tool/action, peer mail indicator, Schema verified count) plus expandable detail mode.
- **Zero-Idle-Redraw Footer (`pi-orch-extension/footer.ts`):** Displays `model · effort · prompt-set · ctx used/total · ⚡N active`, only ticking animation frames while work is in flight.
