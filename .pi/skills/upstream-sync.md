# Upstream Sync (pi-upstream/main → fork)

Merge earendil-works/pi into this fork while preserving the local "schema-like"
features: `<plan>/<expected>` declaration enforcement, the `decisions` tool +
`/decisions` slash command, the Timeline schema-decisions subsystem, and TUI
decision-entry rendering.

## Remotes

```bash
git remote -v
# origin        git@github.com:Chleba/pi.git            (push target)
# pi-upstream   https://github.com/earendil-works/pi.git
```

## Fork features that must survive every sync

| Area | Files |
| --- | --- |
| Hook plumbing (agent level) | `packages/agent/src/{agent-loop.ts,agent.ts,types.ts}` — `beforeToolBatch` / `afterToolBatch` / `onModelRevision` |
| Decision tracking core | `packages/coding-agent/src/core/schema-decisions.ts`, `core/tools/decisions.ts` |
| Session integration | `packages/coding-agent/src/core/{agent-session.ts,session-manager.ts,sdk.ts,slash-commands.ts}` — hooks install, auto-continuation nag, `/decisions` command, decisions tool registration in `_baseToolDefinitions` + default active tools |
| System-prompt digest | `agent-session.ts` `_schemaDecisionPromptSections()` injected into `options.sections` at both prompt-build seams (per-turn `prepareNextTurnWithContext` and the run's first request). Since 0.87.0 the prompt is structured sections in the transcript, not `AgentContext.systemPrompt`; `SessionManager.getRecentDecisionsDigestBody()` supplies the untagged body (`getRecentDecisionsDigest()` keeps the wrapped flat form for tests), and `SCHEMA_DECLARATION_CONVENTION` is untagged too |
| Feature flag | `packages/coding-agent/src/core/experimental.ts` — must export BOTH `isSchemaDecisionTrackingEnabled()` (fork) and upstream's exports (`areExperimentalFeaturesEnabled`, `getExperimentalToolSampling`) |
| TUI rendering | `modes/interactive/components/{decision-entry.ts,index.ts}`, `interactive-mode.ts` (`RenderSessionItem` union, `isDecisionSessionEntry`, decision branch in `renderSessionEntries`, `addDecisionEntryToChat`), theme files: since 1.2.0 the plan/expected colors are entries in `THEME_TOKENS` (`theme/theme-tokens.ts`) — `ThemeColor`/`ThemeBg` derive via `keyof typeof THEME_TOKENS` and `theme-schema.ts` validates with `additionalProperties: false`, so missing tokens break theme validation; upstream deleted `theme-json.ts` in 1.2.0 |
| Tests / docs | `packages/coding-agent/test/schema-decisions.test.ts`, `docs/schema-harness-improvements.md`, `localbench.ts` |

## Procedure

1. **Commit all local work first.** Never start a merge with a dirty tree. Stage explicit paths only (never `git add -A`).

2. **Fetch and size the sync:**
   ```bash
   git fetch pi-upstream main
   git rev-list --left-right --count main...pi-upstream/main   # local-only / upstream-only
   git merge-base main pi-upstream/main                        # record as BASE
   git show pi-upstream/main:packages/coding-agent/package.json | grep '"version"'  # target version, e.g. 0.84.2
   ```

3. **Dry-run the merge to enumerate conflicts:**
   ```bash
   git merge-tree --write-tree --name-only main pi-upstream/main
   ```

4. **Merge and resolve per policy** (`git merge --no-ff pi-upstream/main -m "merge: pi-upstream/main (X.Y.Z) into main"`):
   - `package.json` / lockfiles / shrinkwrap conflicts → take upstream wholesale (`git checkout --theirs <file>`). Version bump happens in a later commit.
   - Any `*.generated.ts` → take upstream; never hand-edit generated files.
   - `CHANGELOG.md` → keep both sides' entries under `## [Unreleased]`.
   - **Code conflicts** (e.g. `agent-session.ts`, `experimental.ts`, `interactive-mode.ts`) → re-apply the fork feature on top of upstream's new code. The spec for "what we changed" is `git diff BASE main -- <file>`; where upstream refactored the same area, adapt our hunks to the new API instead of reverting upstream.
   - **Auto-merged files touched by both sides** (agent-loop/agent/types, sdk/session-manager/slash-commands/footer/themes/markdown) → auto-merge can silently drop or mangle our feature; verify each hunk from `git diff BASE main -- <file>` is still present and coherent.

5. **Install + generate:**
   ```bash
   npm install --ignore-scripts
   npm run generate:models    # regenerates models.generated.ts, image-models.generated.ts AND the gitignored packages/ai/src/providers/data/*.json (stale copies from a previous sync cause tsgo type errors in provider files/tests)
   ```

6. **Gate:** `npm run check` at repo root with FULL output — zero errors, warnings AND infos before committing. Then:
   ```bash
   npm --prefix packages/schema run build   # 1.5.2+: tests resolve @earendil-works/pi-schema from dist (no `source` condition in coding-agent's vitest config)
   cd packages/coding-agent && env -u PI_SCHEMA_DECISIONS -u PI_EXPERIMENTAL node ../../node_modules/vitest/dist/cli.js --run test/schema-decisions.test.ts
   ```
   Do not run the full vitest suite (e2e tests activate when endpoint/auth env vars are present).

7. **Commit the merge:** `PI_ALLOW_LOCKFILE_CHANGE=1 git commit` (pre-commit blocks lockfile changes without it; explicit paths only).

8. **Bump workspace one minor above upstream** (fork convention, e.g. 1.2.0 → 1.3.0): `npm run version:minor` is the whole step — it runs `npm version minor --workspace packages`, then `scripts/sync-versions.js` (which also updates `packages/ai/src/utils/version.ts`), then `npm install --package-lock-only --ignore-scripts`. Before 1.5.2 syncs this was done by hand with a sed over `packages/**/package.json`; the sed still works and the same safety argument applies (every old-version occurrence in those files is a version field or an internal pin, incl. non-`pi-`-prefixed `@earendil-works/chord`). Then
   ```bash
   npm install --ignore-scripts
   npm run install-lock:coding-agent   # always stale after a bump; check would fail on it
   npm run check   # must stay green
   PI_ALLOW_LOCKFILE_CHANGE=1 git commit -m "chore: bump workspace to X.Y.0"
   ```
   Root `package.json` stays at its own version (0.0.x). `npm-shrinkwrap.json` and its generator script were deleted upstream in 1.2.0 — only install-lock remains.

9. **Push:** user pushes `main` to origin.

## Gotchas learned the hard way

- The merge is large (hundreds of upstream commits) but real conflicts are usually few: most are version/lockfile noise; the code conflicts concentrate where the fork feature touches hot files.
- `experimental.ts` is an add/add conflict every sync (upstream added it independently): resolve as the union of both sides' exports. In the 0.85.1 sync upstream's side was a strict subset of the fork's, so `--ours` was the union.
- Upstream refactors `renderSessionEntries` and friends regularly — expect to re-port the decision branch into whatever shape upstream's entry→items pipeline has taken.
- Stale gitignored `packages/ai/src/providers/data/*.json` from an older sync break `tsgo --noEmit` with "unknown does not satisfy ModelGroups" / missing model id errors; always regenerate before check.
- The fork's cloudflare workers-ai mirror fix (`cbd752021`: `generate-models.ts` + `cloudflare-ai-gateway.ts` type) was UPSTREAMED in 0.85.x. If those files conflict, upstream now contains the fix — take upstream, do not re-apply the fork hunks.
- Upstream added `_compactBeforeNextAssistantResponse` to `agent-session.ts` at the same insertion point as `_installSchemaDecisionHooks` (0.85.1): keep BOTH methods, and note upstream renamed the next-turn context variable `previousContext` → `nextContext` (the fork's decorated `systemPrompt` spreads over `nextContext`).
- `git commit` during a merge opens `$EDITOR` (nvim) to confirm `MERGE_MSG` and hangs in non-TTY shells — always pass an explicit `-m`. The pre-commit hook re-runs the full `npm run check` + browser smoke (several minutes); a slow commit is not a hang.
- The fork's CHANGELOG once carried a duplicate `## [0.82.1]` section (fork release notes stacked on upstream's); it was deduplicated in the 0.85.1 merge. If a version section appears twice, merge the Fixed lists into one section.
- 0.87.0 sync: upstream deleted `shouldStopAfterTurn` from `packages/agent` (replaced by `finishTurn`/`prepareRequest`) and renamed `ShouldStopAfterTurnContext` → `AgentTurnContext`. In `agent.ts`/`types.ts` conflicts the resolution is union **minus** our `shouldStopAfterTurn` statements — do not resurrect them.
- 0.87.0 sync: `AgentContext` no longer carries `systemPrompt`; the prompt is `SystemMessage.sections` diffed per turn (`buildSystemPromptSections`). Injecting a flat string is no longer possible — add named sections (names must match `^[a-z][a-z0-9_-]*$`, renderer adds `<name>` tags, so supply untagged bodies).
- 0.87.0 sync: upstream moved `packages/evals/src/pi-harness.ts` → `src/harness.ts` and eval files to `packages/evals/evals/` (only `evals/**/*.eval.ts` is in the vitest include). The fork's `general-knowledge.eval.ts` moved there and imports `../src/harness.ts`; it now duplicates upstream's `evals/smoke.eval.ts` (same Paris assertion).
- Tests inherit the shell env: this pi session exports `PI_SCHEMA_DECISIONS=1`, which turns the fork feature on inside upstream's `system-prompt-updates.test.ts` and fails its exact-section assertions. Run tests with `env -u PI_SCHEMA_DECISIONS -u PI_EXPERIMENTAL`.
- 0.87.0 added workspace packages `durable` and `session-backends/sqlite-node` — include them in the version bump. `packages/coding-agent/examples/extensions/*` are workspace members but have no `@earendil-works/pi-*` deps, so the fork leaves them at upstream's version.
- `interactive-mode.ts`: `RenderSessionItem` now also carries `usage` (cache_warm) entries and the `entry_appended` chain has usage/custom_message/compaction branches — our `decision` branch needs its own `this.ui.requestRender()`, because the shared trailing one belongs to the last branch.
- If sub-agent delegation (orch workers) is down, do the merge directly in the main session — it is mechanical except for the 2–4 code-conflict files. (Observed 2026-09: worker sessions stalled after their first turn twice in a row; direct execution of the 0.85.1 sync took one pass.)
- 1.2.0 sync: upstream replaced the lazy `theme-json.ts` validator with `theme-schema.ts` + token-driven `theme-tokens.ts` (`THEME_TOKENS`). Port the plan/expected colors as THEME_TOKENS entries (`planBg`/`expectedBg` slot `"background"`, the rest `"foreground"`); `ThemeColor`/`ThemeBg` derive from the token keys, and `theme-schema.ts` rejects unknown colors (`additionalProperties: false`), so the dark.json/light.json entries fail validation without the tokens. `main.ts` imports `validateThemeJson` from `theme-schema.ts` and auto-merge resolves it — just `git rm theme-json.ts`.
- 1.2.0 sync: upstream refactored the run's first-request seam into `_prepareRun()` (called from `_startRun`); the `_schemaDecisionPromptSections()` injection goes right before `_preparePromptAndToolLoadout(result.systemPromptOptions)` there. The old post-`_startRun` block (`handlerEditedTools`, message building) moved verbatim into `_prepareRun` — take upstream's side of that conflict wholesale (upstream side is empty; delete the HEAD block, then re-inject only the Object.assign).
- 1.2.0 sync: upstream deleted `npm-shrinkwrap.json` + its generator and the `protocol`/`server` packages; internal deps are pinned to exact versions and include non-`pi-`-prefixed packages (`@earendil-works/chord`). A bump sed that only rewrites `@earendil-works/pi-*` leaves chord at the old version and `npm install` fails with ETARGET — `.npmrc` `min-release-age=2` blocks registry resolution of just-published versions, so the workspace link is the only valid resolution.
- 1.3.0 sync: first fully clean auto-merge (`git merge-tree` reported zero conflicts, zero conflict files). Even so, verify the fork feature before trusting it: grep the decision markers in the overlap files (`isDecisionSessionEntry`, `addDecisionEntryToChat`, the `entry.type === "decision"` branches with their own `this.ui.requestRender()` in interactive-mode.ts; both `case "decision"` blocks in tree-selector.ts; `planBg`/`expectedBg` in theme-tokens.ts; both export groups in experimental.ts), and confirm fork-only files are byte-identical to the pre-merge fork tip with `git diff <fork-tip> HEAD --stat -- <fork-only files>` (empty output = intact).
- 1.3.0 sync: upstream added `scripts/check-model-catalog-compat.mjs` + `scripts/model-catalog-minimum-version.mjs` (catalog checked against the latest release before publishing) and `packages/coding-agent/scripts/generate-references.ts` (models.json reference docs generated from `models.schema.json`). If a future sync touches model schemas, regenerate the reference docs too.
- 1.4.0 sync: auto-merge clean except 3 files. `package-lock.json` and `packages/durable/package.json` (both sides at 1.4.0 — fork bump vs upstream release; `--theirs` per policy, the bump sed rewrites the rest) and `interactive-mode.ts` (upstream extended `addMessageToChat` with `messageId`/`timestamp` options; resolution = union: keep `addDecisionEntryToChat` verbatim, adopt upstream's new signature). The marker-verification grep list caught everything else as intact.
- 1.4.0 sync: the version-bump sed `s/"version": "1\.4\.0"/…/; s/"@earendil-works\/\([a-z-]*\)": "1\.4\.0"/…/g` over `packages/*/package.json` touched 28 occurrences across 11 files, all version fields or internal pins (incl. `@earendil-works/chord`) — same safety argument as 1.3.0.
- 1.3.0 sync: the version-bump sed `s/"version": "1\.3\.0"/…/; s/"@earendil-works\/\([a-z-]*\)": "1\.3\.0"/…/g` over the 13 `packages/**/package.json` files is safe — every `1.3.0` occurrence in those files is a version field or internal pin. Verify with `grep -rn '1\.3\.0' packages/*/package.json` returning nothing before `npm install`.
- 1.5.2 sync: 15 conflicted files, all but 4 mechanical (version/lockfile `--theirs`). The real ones: root `tsconfig.json`, `packages/coding-agent/src/modes/interactive/theme/theme.ts`, `packages/tui/src/components/markdown.ts`, `packages/coding-agent/CHANGELOG.md` (keep both sides' entries under the shared `[1.5.0]` Changed section; remove only markers).
- 1.5.2 sync: pi-ai's main entry no longer re-exports TypeBox `Type`/`Static`/`TSchema` — extensions get them from the extension view `packages/coding-agent/src/core/extensions/pi-ai-extension-view.ts` (`export * from "@earendil-works/pi-ai/compat"` + TypeBox). Upstream therefore excludes `packages/coding-agent/examples/extensions/**` from the ROOT tsc project and typechecks them in `packages/coding-agent/examples/tsconfig.json`, whose path mapping resolves `@earendil-works/pi-ai` to the view. The fork's `pi-chleba-extensions/**/*` has the same `import { Type }` problem: keep it OUT of the root `tsconfig.json` include and add `"../../../pi-chleba-extensions/**/*"` to the examples project include. A union of both sides' root includes reintroduces ~8 `Type`/`AgentScope` type errors.
- 1.5.2 sync: upstream extracted `highlightCode()` into `theme.ts`; the fork's language-validation guard is already inside it, so the conflict resolves as upstream's shorthand `highlightCode,` plus keeping fork `planBlock`/`expectedBlock` (and the `planBg`/`expectedBg`/`planBorder`/`expectedBorder` tokens from 1.2.0).
- 1.5.2 sync: `markdown.ts` gained `removeHtmlCommentBlocks()` and a block-reuse loop. The fork's token cache key MUST stay `processedText` (the string the lexer actually sees after schema-marker processing), not `normalizedText`, otherwise the cache hits with stale tokens; `renderSchemaBlocks()` has to be re-applied to `renderBlock`'s token lines, not to the raw token.
- 1.5.2 sync: upstream added workspace package `packages/schema` (`@earendil-works/pi-schema`), which `packages/ai/src/utils/validation.ts` imports. Its `exports` only point at `dist/`, and coding-agent's vitest config has no `resolve.conditions: ["source"]`, so any coding-agent test fails with "Failed to resolve entry for package `@earendil-works/pi-schema`" until `npm --prefix packages/schema run build` has run (CI builds before testing; dist is gitignored).
- 1.5.2 sync: upstream changed active-tool loadout semantics (#11495): `_applyToolLoadout` keeps the existing order of tools that stay active and appends newly activated ones, so `setActiveToolsByName(["write", "read"])` on a `read,bash,edit,write` loadout yields `["read", "write"]`. The fork test `preserves the user's tool order across reload without re-appending decisions` asserted the old reorder; retitle it as loadout stability across reload and assert the loadout is unchanged + `decisions` is not resurrected.
- 1.6.1 sync: zero code conflicts — all 17 conflicted files were version/lockfile noise (`packages/*/package.json`, `apps/{p2,p3}/package.json`, both lockfiles, `packages/ai/src/utils/version.ts`), all `--theirs`. Fork feature verified via the marker grep + fork-only-files diff against the fork tip (both empty/clean); auto-merge handled every hot file.
- 1.6.1 sync: upstream added `apps/p3` (new app with its own `package.json`) — include it in the bump commit alongside `apps/p2`.
- 1.7.0 sync: only 4 conflicted files, all version/lockfile noise (`apps/{p2,p3}/package.json`, `nix/model-catalog.json`, `package-lock.json`), all `--theirs`. Auto-merge preserved every decision marker (interactive-mode.ts, tree-selector.ts, theme-tokens.ts, experimental.ts, agent-session.ts, markdown.ts, agent hook plumbing) and fork-only files were byte-identical to the fork tip — still verify via the marker grep + fork-only diff before trusting it. Upstream added `git-merge-and-resolve.ts` example/test containing literal conflict-marker strings, so the repo-wide `<<<<<<<` grep has known-good hits; scope the marker check to the fork's hot files.
- 1.7.0 sync: `npm run version:minor` bumps to 1.8.0 across the 12 `packages/*` workspace packages; `apps/p2` (0.0.x) and `apps/p3` (0.0.x) keep their own app versions (their package.json diffs are internal `@earendil-works/pi-*` dep pins only).
- 1.9.0 sync: 19 conflicted files, 18 version/lockfile noise (`--theirs`, incl. new `apps/p4/package.json`), 1 code conflict: `interactive-mode.ts` `entry_appended` — upstream refactored the usage branch (every usage entry now falls through to the shared `requestRender`; only `cache_warm` gets a transcript notice). Union resolution: keep the fork's `decision` branch (own `requestRender`) verbatim, adopt upstream's usage branch wholesale.
- 1.9.0 sync: upstream released 1.8.0 AND 1.9.0 since the last sync while the fork sat at 1.8.0 — a single `npm run version:minor` would land on upstream's published 1.9.0. Run the version:minor pipeline with an explicit version instead: `npm version 1.10.0 --workspace packages --no-git-tag-version --no-workspaces-update && node scripts/sync-versions.js && npm install --package-lock-only --ignore-scripts` (do NOT use the `version:set` script; it lacks `--no-git-tag-version`).
- 1.9.0 sync: new upstream chord example files (`test/examples/39-browser-build`, `49-plugin-api`) trip biome `useLiteralKeys` infos (`plugins["gallery"]!`); the fork gate requires zero infos — rewrite as literal key access (`.gallery!`).
- 1.9.0 sync: git rerere recorded all 19 resolutions ("Recorded resolution" lines) — future syncs that re-encounter the same conflict shapes resolve automatically.
- 1.10.0 sync: 4 conflicted files — 3 version/lockfile noise (`--theirs`) + 1 code conflict: `markdown.ts` lexer. Upstream added `lexReusingInline(source, previous)` (per-block inline-token reuse keyed by each block's `raw`). Resolution: feed `processedText` into `lexReusingInline` — reuse keys are raws of the processed text, so schema markers cannot desync a reused block; also union the `MarkdownOptions`/style interface fields (fork `planBlock`/`expectedBlock` + upstream `resolveLink`/`showLinkUrls`).
- 1.10.0 sync: upstream moved `tree-selector.ts` → `modes/interactive/components/tree-selector.ts`; both `case "decision"` blocks survive the rename — grep the new path in the marker check.
- 1.10.0 sync: upstream deleted `apps/p3` and added `p2-mac`/`p4-mac`/`p4-windows` (no `@earendil-works/*` pins — nothing to bump there). Fork 1.10.0 + upstream releasing its own 1.10.0 means plain `npm run version:minor` lands on 1.11.0 with no collision (unlike the 1.9.0 explicit-version case).
- `npm run check` runs biome with `--write`: it can auto-fix formatting in fork files outside `packages/` (1.6.1 sync: quote style in `pi-chleba-extensions/chd-gateway.ts`). Check `git status` for unstaged files after check and stage them into the merge commit.
- Orch delegation can be unusable: `orch_delegate`/`orch_parallel_workers` fail with "Orch worker model not found: chd-gateway/qwen3.8-27b" when `~/.pi/agent/orch/config.json` names a model the local server does not serve (check `curl localhost:11434/v1/models`). Then run the sync in the main session — it is mechanical apart from the 3–4 code-conflict files.
