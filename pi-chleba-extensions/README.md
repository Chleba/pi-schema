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

> **One-step bootstrap:** `../pi-config/install.sh` now performs the full
> setup — extensions, settings, model params, orch config, themes, skills, and
> extensions-disabled — by symlinking the live `~/.pi/agent` into the repo.
> The manual per-extension symlinks below still work and stay in sync with it.

Install via symlink so `~/.pi/agent/extensions/` always points at the
versioned files in this repo — edits here are picked up by pi immediately
(extensions reload with the next session, or run `/reload` to hot-reload):

```bash
mkdir -p ~/.pi/agent/extensions
ln -sf "$(pwd)/pi-chleba-extensions/ask.ts" ~/.pi/agent/extensions/
ln -sf "$(pwd)/pi-chleba-extensions/ollamamq.ts" ~/.pi/agent/extensions/
ln -sf "$(pwd)/pi-chleba-extensions/model-params.ts" ~/.pi/agent/extensions/
ln -sf "$(pwd)/pi-chleba-extensions/omarchy-system-theme.ts" ~/.pi/agent/extensions/
ln -sf "$(pwd)/pi-chleba-extensions/searxng.ts" ~/.pi/agent/extensions/
```

Note: lmstudio is disabled — it lives in `pi-config/extensions-disabled/`
(wired by `pi-config/install.sh`) and should not be symlinked into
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
startup the extension queries the proxy's `/admin/models` endpoint (falling
back to `/v1/models`) and registers every model available on any online
backend under the `ollamamq` provider. The list is re-fetched whenever pi
refreshes its catalogs (`/model`), so models on backends that come online later
appear without a restart. Embedding models are filtered out, and vision support
is detected heuristically from the model id (same rules as lmstudio). Models
served by non-generative SystemOne/CLM backends (`clm-latest`, `clm-raw`) are
excluded from the model list because they answer only `POST /v1/systemone` and
can never serve a chat completion.

Env vars (optional):

| Var | Default |
| --- | ------- |
| `OLLAMA_MQ_BASE_URL` | `http://192.168.1.23:11435` |
| `OLLAMA_MQ_API_KEY` | `ollamaMQ` (set when the proxy runs with auth) |
| `OLLAMA_MQ_USER_ID` | `pi-<hostname>-<pid>` (auto, unique per pi instance) |
| `OLLAMA_MQ_MAX_TOKENS` | `32768` |
| `OLLAMA_MQ_CONTEXT_WINDOW` | `128000` |
| `OLLAMA_MQ_MODEL_CTX` | — (per-model context windows, e.g. `"qwendoc3=262144"`) |
| `OLLAMA_MQ_MODEL_MAXTOK` | — (per-model max output tokens) |
| `OLLAMA_MQ_VISION_MODELS` / `OLLAMA_MQ_TEXT_ONLY_MODELS` | — (substring overrides for vision detection) |

> Tip: set per-model context windows with `OLLAMA_MQ_MODEL_CTX` to match the
> `max_ctx` values in your ollamaMQ `appconf.yaml`.

### chd-gateway

No configuration needed if the gateway runs at the default address. On startup
(and on every catalog refresh) the extension fetches the model list from
`GET {baseUrl}/models` and registers it under the `chd-gateway` provider. Run
`/login chd-gateway` and pick "Sign in with an account" to store the gateway
base URL and API key; stored credentials take precedence over the env vars
below.

Live per-model capability metadata from `GET /v1/models` is honored first when
the backend provides it (`reasoning`, `reasoning_efforts`, `vision_enabled`,
`architecture.input_modalities`, `max_model_len`, `meta.n_ctx`,
`recommended_sampling`, `owned_by`), falling back to known-family rules (including
`nemochonk` / `breadchonk`, `qwen4`, and `glm-5.x`). Env overrides always take
precedence.

Env vars (optional):

| Var | Default |
| --- | ------- |
| `CHD_GATEWAY_URL` | `http://127.0.0.1:11435/v1` (gateway base URL, including `/v1`) |
| `CHD_GATEWAY_API_KEY` | — (bearer key, minted in the gateway web console) |
| `CHD_GATEWAY_NON_REASONING_MODELS` | — (ids forced to reasoning OFF; checked first) |
| `CHD_GATEWAY_REASONING_MODELS` | — (ids forced to reasoning ON) |
| `CHD_GATEWAY_EFFORT_MODELS` | — (ids forced to graded `reasoning_effort`; otherwise live `reasoning_efforts` or glm-5.x, qwen4, and nemochonk/breadchonk ids get graded effort) |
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
