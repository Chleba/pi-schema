# pi-chleba Extensions

Custom extensions for the pi-chleba fork, versioned in this repo. All files
are plain TypeScript — pi loads and runs them directly from
`~/.pi/agent/extensions/` at startup, so the source **is** the build. No
compile step.

## Extensions

- **ask** — Registers an `ask_user` tool that opens a dialog for structured
  clarifying questions (1-4 questions, each with 2-4 answer options plus free
  text). Intended for the plan-preparation / orchestration phase; the Orch
  orchestrator prompt instructs the agent to use it before finalizing a plan.
- **ollamamq** — Connects pi to an [ollamaMQ](https://github.com/Chleba/ollamaMQ)
  dispatcher that fronts Ollama / LM Studio / vLLM backends. Discovers the full
  routable inventory from `/admin/models` at startup and on every catalog
  refresh, registers it under the `ollamamq` provider, and sends an
  `X-User-ID` header for per-user queuing. **Supersedes lmstudio** (and the
  unversioned vllm extension) — those are disabled in
  `~/.pi/agent/extensions-disabled/`.
- **chd-gateway** — Registers the self-hosted "chd-gateway" LLM gateway
  (OpenAI-compatible) as a custom provider. Discovers the model catalog live
  from `GET {baseUrl}/models` on every catalog refresh, and supports
  `/login chd-gateway` to store the gateway base URL and `chd_` API key.
- **lmstudio** *(disabled — superseded by ollamamq)* — Connects pi to a local
  LM Studio server on another PC. Discovers models from the `/v1/models`
  endpoint at startup and registers them under the `lmstudio` provider. Server
  address is configurable via the `LMSTUDIO_BASE_URL` env var (default
  `http://192.168.1.74:1234/v1`).
- **model-profiles** — Replaces the legacy `model-params` + `sampling-params` extensions.
  Loads `~/.pi/agent/model-profiles.json` (merged with `<cwd>/.pi/model-profiles.json`)
  to configure per-model sampling parameters (including `temperature`, `top_p`, `min_p`),
  per-role reasoning effort policies, model-specific orchestration prompt sets
  (`~/.pi/agent/prompts/<set>/`), and Prompt Rewriter behavior. Exposes `/profile` and
  `/params`. Also shared with `pi-orch-extension` so sub-agents inherit sampling params.
- **omarchy-system-theme** — Syncs pi's light/dark theme (`chleba-light` / `chleba-dark`
  by default) with the active Omarchy desktop theme.
- **searxng** — Registers a `searxng_search` web-search tool backed by the
  user's local SearXNG instance (`SEARXNG_URL` env var, LAN default, with
  fallback engines and unresponsive-engine reporting).

## Install

> **One-step new-machine bootstrap:** run `./install.sh` from the repo root to
> install dependencies, build `pi` (and the optional Rust `pi-env` daemon),
> link `~/.local/bin/pi`, symlink all config, prompts, themes, skills, and
> active extensions into `~/.pi/agent/`, and install the npm packages from
> `settings.json`. Pass `./install.sh --config-only` to refresh only the
> `~/.pi/agent` symlinks and npm extension packages.

Install via symlink so `~/.pi/agent/extensions/` always points at the
versioned files in this repo — edits here are picked up by pi immediately
(extensions reload with the next session, or run `/reload` to hot-reload):

```bash
mkdir -p ~/.pi/agent/extensions
ln -sf "$(pwd)/pi-chleba-extensions/ask.ts" ~/.pi/agent/extensions/
ln -sf "$(pwd)/pi-chleba-extensions/chd-gateway.ts" ~/.pi/agent/extensions/
ln -sf "$(pwd)/pi-chleba-extensions/ollamamq.ts" ~/.pi/agent/extensions/
ln -sf "$(pwd)/pi-chleba-extensions/model-profiles.ts" ~/.pi/agent/extensions/
ln -sf "$(pwd)/pi-chleba-extensions/omarchy-system-theme.ts" ~/.pi/agent/extensions/
ln -sf "$(pwd)/pi-chleba-extensions/searxng.ts" ~/.pi/agent/extensions/
ln -sf "$(pwd)/pi-orch-extension" ~/.pi/agent/extensions/orch
```

Note: lmstudio is disabled — it lives in `pi-config/extensions-disabled/`
(wired by `./install.sh`) and should not be symlinked into
`extensions/` while ollamamq is active.

Run from the repo root (`/home/chleba/Documents/pi-chleba`). To re-install
after pulling changes, just re-run the `ln -sf` commands — they update the
symlink targets in place.

> Prefer symlinks over copying (`cp`). Copies go stale when the repo changes
> and give no hint about where the source lives.

## Uninstall

```bash
rm -f ~/.pi/agent/extensions/ask.ts \
      ~/.pi/agent/extensions/ollamamq.ts \
      ~/.pi/agent/extensions/model-params.ts \
      ~/.pi/agent/extensions/omarchy-system-theme.ts \
      ~/.pi/agent/extensions/searxng.ts
```

## Usage

### ask

No configuration needed. The agent calls `ask_user` when it wants structured
clarification (typically while preparing a plan): a dialog shows each question
with its options plus an "Other" entry for a typed answer. Esc cancels the whole
dialog; the agent then proceeds with stated assumptions.

### ollamamq

No configuration needed if the dispatcher runs at the default address. On
startup (and on every `/model` refresh) the extension queries `/admin/models`
for the routable non-SystemOne chat inventory in parallel with `/v1/models`
for live per-model capability metadata (`capabilities`, `max_model_len`,
`reasoning`, `reasoning_efforts`, `vision_enabled`, `recommended_sampling`)
— zero hardcoded model-name tables. Falls back to `/v1/models` alone when
`/admin/models` is unavailable. Embedding models and non-generative
SystemOne/CLM backends are excluded automatically.

Env vars (optional escape hatches):

| Var | Default |
| --- | ------- |
| `OLLAMA_MQ_BASE_URL` | `http://192.168.1.27:11435` |
| `OLLAMA_MQ_API_KEY` | — (set when the proxy runs with auth) |
| `OLLAMA_MQ_USER_ID` | `pi-<hostname>-<pid>` (auto, unique per pi instance) |
| `OLLAMA_MQ_MAX_TOKENS` | `32768` |
| `OLLAMA_MQ_CONTEXT_WINDOW` | `262000` (fallback when `/v1/models` omits context length) |
| `OLLAMA_MQ_MODEL_CTX` | — (per-model context window overrides, e.g. `"qwendoc3=262144"`) |
| `OLLAMA_MQ_MODEL_MAXTOK` | — (per-model max output token overrides) |
| `OLLAMA_MQ_VISION_MODELS` / `OLLAMA_MQ_TEXT_ONLY_MODELS` | — (substring force-overrides for vision) |
| `OLLAMA_MQ_REASONING_MODELS` / `OLLAMA_MQ_NON_REASONING_MODELS` | — (substring force-overrides for reasoning) |
| `OLLAMA_MQ_EFFORT_MODELS` | — (substring force-override for graded `reasoning_effort`) |

### chd-gateway

No configuration needed if the gateway runs at the default address. On startup
(and on every catalog refresh) the extension fetches `GET {baseUrl}/models`
and registers the live catalog under `chd-gateway`. Run `/login chd-gateway`
and pick "Sign in with an account" to store the gateway base URL and API key.

All capabilities are read dynamically from the gateway's normalized
`capabilities` object (`context_window`, `max_output_tokens`, `reasoning`,
`reasoning_efforts`, `thinking_format`, `vision`, `tools`,
`recommended_sampling`) — with raw OpenAI/engine dialect fallback
(`max_model_len`, `meta.n_ctx`, `vision_enabled`,
`architecture.input_modalities`) when pointing directly at an engine. There
are **no hardcoded model-name or regex tables** in `chd-gateway.ts`; for
upstream servers that omit a capability (such as Basalt's `reasoning_efforts`),
set a persistent override once in `chd-gateway` via `PUT /admin/api/models/{id}`
with `{"capabilities": {...}}` or use the env overrides below.

Env vars (optional escape hatches):

| Var | Default |
| --- | ------- |
| `CHD_GATEWAY_URL` | `http://127.0.0.1:11435/v1` (gateway base URL, including `/v1`) |
| `CHD_GATEWAY_API_KEY` | — (bearer key, minted in the gateway web console) |
| `CHD_GATEWAY_NON_REASONING_MODELS` | — (ids forced to reasoning OFF; checked first) |
| `CHD_GATEWAY_REASONING_MODELS` | — (ids forced to reasoning ON) |
| `CHD_GATEWAY_EFFORT_MODELS` | — (ids forced to graded `reasoning_effort`) |
| `CHD_GATEWAY_NON_VISION_MODELS` | — (ids forced to vision OFF; checked first) |
| `CHD_GATEWAY_VISION_MODELS` | — (ids forced to vision ON) |

### lmstudio

*(Disabled by default — superseded by ollamamq. Re-enable by moving the file
back into `~/.pi/agent/extensions/`.)*

No configuration needed. On startup the extension queries LM Studio's
`/v1/models` endpoint and registers the discovered models under the
`lmstudio` provider. If the server is unreachable, a fallback
`lmstudio/local-model` is registered instead.

Env vars (optional):

| Var                 | Default                 |
| ------------------- | ----------------------- |
| `LMSTUDIO_BASE_URL` | `http://192.168.1.74:1234/v1` |
| `LMSTUDIO_API_KEY`  | `lm-studio`             |

### model-profiles

```
/profile                                   # show active model profile, prompt set, sampling & effort policy
/params                                    # show effective sampling params for active model
/params min_p 0.005                        # set sampling param on active profile (or default)
/params nemochonk-nano-95b temperature 1.0 # set sampling param on a named profile
/params reset [profile]                    # clear default or named profile sampling params
```

Config file: `~/.pi/agent/model-profiles.json` (versioned in `pi-config/model-profiles.json`).
Prompt sets: `~/.pi/agent/prompts/<set>/*.md` (versioned in `pi-config/prompts/`).

### omarchy-system-theme

No configuration needed. Runs automatically — polls every 2 seconds for
theme changes.

## Development

Edit the `.ts` files in this directory, then either start a new pi session or
run `/reload` inside a running session to pick up the changes. Keep the
symlinks in `~/.pi/agent/extensions/` pointing at this directory so the
installed version always matches the repo.
