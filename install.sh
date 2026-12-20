#!/usr/bin/env bash
# install.sh — one-command full installer for the pi-chleba (pi-schema) harness.
#
# Designed for a fresh clone on a new machine:
#   git clone <repo> pi-chleba && cd pi-chleba && ./install.sh
#
# What it does (idempotent — safe to re-run after git pull):
#   1. Verifies Node.js >= 22.19.0 and npm.
#   2. Installs workspace dependencies (`npm ci --ignore-scripts`).
#   3. Builds all workspace packages (`npm run build` / `build:offline`).
#   4. Builds the optional Rust `pi-env` daemon for `@` file completion if cargo is present.
#   5. Installs the `pi` CLI symlink into $PI_BIN_DIR (default ~/.local/bin/pi).
#   6. Links ~/.pi/agent config, prompts, themes, skills, and all extensions
#      (including pi-orch-extension and pi-chleba-extensions) via pi-config/install.sh,
#      and installs npm extension packages declared in settings.json.
#   7. Runs a smoke check (`pi --version`) and checks PATH shadowing.
#
# Options:
#   --bin-dir <dir>   Where to install the `pi` symlink (default: ~/.local/bin)
#   --offline         Build offline (`npm run build:offline`) and skip npm package updates
#   --skip-npm        Skip `npm ci --ignore-scripts` (reuse existing node_modules)
#   --skip-build      Skip `npm run build` (reuse existing dist/)
#   --skip-daemon     Skip building the optional Rust pi-env daemon
#   --skip-packages   Skip `pi update --extensions`
#   -h, --help        Show this help

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BIN_DIR="${PI_BIN_DIR:-$HOME/.local/bin}"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"

OFFLINE=0
SKIP_NPM=0
SKIP_BUILD=0
SKIP_DAEMON=0
SKIP_PACKAGES=0

usage() {
	sed -n '2,25p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--bin-dir)
			[[ $# -ge 2 ]] || { echo "ERROR: --bin-dir requires a path" >&2; exit 1; }
			BIN_DIR="$2"
			shift 2
			;;
		--offline)
			OFFLINE=1
			shift
			;;
		--skip-npm)
			SKIP_NPM=1
			shift
			;;
		--skip-build)
			SKIP_BUILD=1
			shift
			;;
		--skip-daemon)
			SKIP_DAEMON=1
			shift
			;;
		--skip-packages)
			SKIP_PACKAGES=1
			shift
			;;
		-h|--help)
			usage
			exit 0
			;;
		*)
			echo "ERROR: unknown option: $1" >&2
			usage >&2
			exit 1
			;;
	esac
done

log() {
	printf '\n==> %s\n' "$*"
}

warn() {
	printf 'WARNING: %s\n' "$*" >&2
}

# --- 1. Check Node.js & npm ---
log "Checking prerequisites"
if ! command -v node >/dev/null 2>&1; then
	echo "ERROR: node is not installed. Install Node.js >= 22.19.0 and re-run ./install.sh." >&2
	exit 1
fi
if ! command -v npm >/dev/null 2>&1; then
	echo "ERROR: npm is not installed. Install Node.js >= 22.19.0 (with npm) and re-run ./install.sh." >&2
	exit 1
fi

NODE_VER="$(node -p 'process.versions.node')"
if ! node -e '
const [maj, min] = process.versions.node.split(".").map(Number);
if (maj < 22 || (maj === 22 && min < 19)) process.exit(1);
'; then
	echo "ERROR: Node.js >= 22.19.0 is required (found v${NODE_VER})." >&2
	exit 1
fi
echo "Node v${NODE_VER}, npm v$(npm -v)"

# --- 2. Install workspace dependencies ---
if [[ "$SKIP_NPM" -eq 0 ]]; then
	if [[ "$OFFLINE" -eq 1 && -d "$REPO_ROOT/node_modules" ]]; then
		log "Offline mode: reusing existing node_modules"
	else
		log "Installing workspace dependencies (npm ci --ignore-scripts)"
		(
			cd "$REPO_ROOT"
			if [[ -f package-lock.json ]]; then
				npm ci --ignore-scripts
			else
				npm install --ignore-scripts
			fi
		)
	fi
else
	log "Skipping npm dependency install (--skip-npm)"
fi

# --- 3. Build workspace packages ---
if [[ "$SKIP_BUILD" -eq 0 ]]; then
	if [[ "$OFFLINE" -eq 1 ]]; then
		log "Building workspace packages (offline)"
		(cd "$REPO_ROOT" && npm run build:offline)
	else
		log "Building workspace packages"
		(cd "$REPO_ROOT" && npm run build)
	fi
else
	log "Skipping workspace build (--skip-build)"
fi

CLI_JS="$REPO_ROOT/packages/coding-agent/dist/cli.js"
if [[ ! -f "$CLI_JS" ]]; then
	echo "ERROR: built CLI not found at $CLI_JS" >&2
	exit 1
fi
chmod +x "$CLI_JS"

# --- 4. Optional Rust pi-env daemon (for local `@` file completion) ---
if [[ "$SKIP_DAEMON" -eq 0 ]]; then
	if [[ -d "$REPO_ROOT/packages/env/daemon" ]]; then
		if command -v cargo >/dev/null 2>&1; then
			log "Building pi-env native daemon (Cargo)"
			if ! (cd "$REPO_ROOT" && npm --prefix packages/env run build:daemon); then
				warn "pi-env daemon build failed (non-fatal; core pi still works without local '@' daemon)."
			fi
		else
			warn "cargo not found — skipping optional pi-env daemon build (install Rust/Cargo later if you want local '@' daemon completion)."
		fi
	fi
else
	log "Skipping pi-env daemon build (--skip-daemon)"
fi

# --- 5. Install `pi` CLI symlink ---
log "Installing pi CLI symlink into $BIN_DIR/pi"
mkdir -p "$BIN_DIR"
ln -sfn "$CLI_JS" "$BIN_DIR/pi"

# --- 6. Link ~/.pi/agent config, prompts, themes, skills, extensions & npm packages ---
log "Linking agent config, prompts, themes, skills, and extensions into $AGENT_DIR"
CONFIG_ARGS=()
if [[ "$OFFLINE" -eq 1 || "$SKIP_PACKAGES" -eq 1 ]]; then
	CONFIG_ARGS+=(--skip-packages)
fi
PI_BIN="$BIN_DIR/pi" PI_CODING_AGENT_DIR="$AGENT_DIR" \
	"$REPO_ROOT/pi-config/install.sh" "${CONFIG_ARGS[@]}"

# --- 7. Verify installation & PATH ---
log "Verifying installation"
PI_VERSION="$("$BIN_DIR/pi" --version 2>/dev/null || true)"
echo "installed binary: $BIN_DIR/pi -> $CLI_JS"
if [[ -n "$PI_VERSION" ]]; then
	echo "pi version:       $PI_VERSION"
fi

case ":$PATH:" in
	*":$BIN_DIR:"*)
		ACTIVE_PI="$(command -v pi || true)"
		if [[ -n "$ACTIVE_PI" && "$(realpath "$ACTIVE_PI" 2>/dev/null || echo "$ACTIVE_PI")" != "$(realpath "$CLI_JS")" ]]; then
			warn "Another 'pi' binary shadows $BIN_DIR/pi on your PATH: $ACTIVE_PI"
			echo "  Put $BIN_DIR earlier in PATH or remove $ACTIVE_PI so our fork is used." >&2
		fi
		;;
	*)
		warn "$BIN_DIR is not on your PATH."
		echo "  Add this to your shell profile (~/.bashrc, ~/.zshrc, etc.):" >&2
		echo "    export PATH=\"$BIN_DIR:\$PATH\"" >&2
		;;
esac

echo
echo "=== pi-chleba install complete ==="
echo "Next steps on a fresh machine:"
echo "  1. Restore $AGENT_DIR/auth.json OR run 'pi' and execute '/login chd-gateway'"
echo "  2. Run 'pi --list-models' to verify gateway/backend models"
echo "  3. Inside pi, run '/help' to inspect all commands, schema decisions, and agents"
