#!/usr/bin/env bash
# install.sh — single unified installer for the pi-chleba (pi-schema) harness.
#
# Fresh-machine bootstrap:
#   git clone <repo> pi-chleba && cd pi-chleba && ./install.sh
#
# What it does (idempotent — safe to re-run after `git pull`):
#   1. Verifies Node.js (version from package.json engines.node) and npm.
#   2. Installs workspace dependencies (`npm ci --ignore-scripts`).
#   3. Builds all workspace packages (`npm run build` / `npm run build:offline`).
#   4. Builds the optional Rust `pi-env` daemon for `@` file completion if cargo is present.
#   5. Links `$PI_BIN_DIR/pi` (default `~/.local/bin/pi`) to `packages/coding-agent/dist/cli.js`
#      (refuses to overwrite a non-symlink regular file).
#   6. Optionally unpacks `PI_CONFIG_TARBALL` into `$HOME` if set (e.g. for `auth.json`).
#   7. Symlinks all versioned config, prompts, themes, skills, and active extensions
#      (pi-chleba-extensions + pi-orch-extension) into `$PI_CODING_AGENT_DIR` (`~/.pi/agent`),
#      backing up any overwritten real files under `~/.pi/backups/<timestamp>/`.
#   8. Installs/reconciles npm extension packages declared in `settings.json`.
#   9. Verifies `pi --version` and checks PATH / shadowing binaries.
#
# auth.json is NEVER read, copied, or printed by this script.
#
# Options:
#   --config-only     Only link ~/.pi/agent config/extensions and reconcile npm packages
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

CONFIG_ONLY=0
OFFLINE=0
SKIP_NPM=0
SKIP_BUILD=0
SKIP_DAEMON=0
SKIP_PACKAGES=0

usage() {
	sed -n '2,32p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'
}

while [[ $# -gt 0 ]]; do
	case "$1" in
		--config-only)
			CONFIG_ONLY=1
			SKIP_NPM=1
			SKIP_BUILD=1
			SKIP_DAEMON=1
			shift
			;;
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

# Portable canonical path resolver (GNU realpath or Node fallback for macOS/BSD).
canon_path() {
	if realpath "$1" >/dev/null 2>&1; then
		realpath "$1"
	else
		node -e 'const fs = require("node:fs"); console.log(fs.realpathSync(process.argv[1]));' "$1"
	fi
}

# Portable relative path from directory $1 to target $2.
rel_path() {
	if realpath --relative-to="$1" "$2" >/dev/null 2>&1; then
		realpath --relative-to="$1" "$2"
	else
		node -e 'const path = require("node:path"); console.log(path.relative(process.argv[1], process.argv[2]));' "$1" "$2"
	fi
}

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_ROOT="${HOME}/.pi/backups/${TIMESTAMP}"
LINKED=()
SKIPPED=()
BACKED_UP=()

rel_to_agent() {
	local p="$1"
	if [[ "$p" == "$AGENT_DIR"/* ]]; then
		printf '%s\n' "${p#"$AGENT_DIR"/}"
	else
		printf '%s\n' "$p"
	fi
}

backup_item() {
	local dst="$1"
	local rel bp
	rel="$(rel_to_agent "$dst")"
	bp="${BACKUP_ROOT}/${rel}"
	mkdir -p "$(dirname "$bp")"
	mv "$dst" "$bp"
	BACKED_UP+=("$rel")
}

# link_into_agent <src> <dst>
#   dst symlink already resolving to src  -> skip
#   dst symlink pointing elsewhere        -> replace
#   dst real file/dir                     -> back up, then symlink
#   dst missing                           -> symlink directly
link_into_agent() {
	local src="$1"
	local dst="$2"

	if [[ ! -e "$src" ]]; then
		echo "ERROR: source does not exist: $src" >&2
		exit 1
	fi

	mkdir -p "$(dirname "$dst")"
	local rel_target
	rel_target="$(rel_path "$(dirname "$dst")" "$src")"

	if [[ -L "$dst" ]]; then
		local cur target_canon
		cur="$(canon_path "$dst" 2>/dev/null || true)"
		target_canon="$(canon_path "$src")"
		if [[ "$cur" == "$target_canon" ]]; then
			SKIPPED+=("$(rel_to_agent "$dst")")
			return
		fi
		rm "$dst"
		ln -s "$rel_target" "$dst"
		LINKED+=("$(rel_to_agent "$dst")")
		return
	fi

	if [[ -e "$dst" ]]; then
		backup_item "$dst"
	fi
	ln -s "$rel_target" "$dst"
	LINKED+=("$(rel_to_agent "$dst")")
}

CLI_JS="$REPO_ROOT/packages/coding-agent/dist/cli.js"

# --- 1. Check Node.js & npm (against package.json engines.node) ---
if [[ "$CONFIG_ONLY" -eq 0 ]]; then
	log "Checking prerequisites"
	if ! command -v node >/dev/null 2>&1; then
		req_hint="$(sed -n 's/.*"node"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p' "$REPO_ROOT/package.json")"
		echo "ERROR: node is not installed (required: ${req_hint:-">=22.19.0"}). Install Node.js and re-run ./install.sh." >&2
		exit 1
	fi
	if ! command -v npm >/dev/null 2>&1; then
		echo "ERROR: npm is not installed. Install Node.js (with npm) and re-run ./install.sh." >&2
		exit 1
	fi

	REQUIRED_NODE="$(node -p "require('$REPO_ROOT/package.json').engines.node")"
	MIN_NODE="${REQUIRED_NODE//[^0-9.]/}"
	CURRENT_NODE="$(node --version)"
	if ! node -e '
const [min, cur] = process.argv.slice(1).map((v) => v.replace(/^v/, "").split(".").map(Number));
const score = (p) => ((p[0] || 0) * 100 + (p[1] || 0)) * 100 + (p[2] || 0);
process.exit(score(cur) >= score(min) ? 0 : 1);
' "$MIN_NODE" "$CURRENT_NODE"; then
		echo "ERROR: Node.js ${REQUIRED_NODE} is required (found ${CURRENT_NODE})." >&2
		exit 1
	fi
	echo "Node ${CURRENT_NODE} (requires ${REQUIRED_NODE}), npm v$(npm -v)"
fi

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
elif [[ "$CONFIG_ONLY" -eq 0 ]]; then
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
elif [[ "$CONFIG_ONLY" -eq 0 ]]; then
	log "Skipping workspace build (--skip-build)"
fi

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
elif [[ "$CONFIG_ONLY" -eq 0 ]]; then
	log "Skipping pi-env daemon build (--skip-daemon)"
fi

# --- 5. Install `pi` CLI symlink ---
if [[ "$CONFIG_ONLY" -eq 0 ]]; then
	if [[ ! -f "$CLI_JS" ]]; then
		echo "ERROR: built CLI not found at $CLI_JS" >&2
		exit 1
	fi
	chmod +x "$CLI_JS"

	log "Installing pi CLI symlink into $BIN_DIR/pi"
	mkdir -p "$BIN_DIR"
	PI_LINK="$BIN_DIR/pi"
	if [[ -e "$PI_LINK" || -L "$PI_LINK" ]]; then
		if [[ ! -L "$PI_LINK" ]]; then
			echo "ERROR: $PI_LINK exists and is not a symlink. Move it out of the way, then rerun ./install.sh." >&2
			exit 1
		fi
		rm "$PI_LINK"
	fi
	ln -s "$CLI_JS" "$PI_LINK"
fi

# --- 6. Optional config tarball restore (e.g. ~/.pi/agent/auth.json) ---
if [[ -n "${PI_CONFIG_TARBALL:-}" ]]; then
	if [[ ! -f "$PI_CONFIG_TARBALL" ]]; then
		echo "ERROR: PI_CONFIG_TARBALL is set but $PI_CONFIG_TARBALL does not exist" >&2
		exit 1
	fi
	log "Restoring config tarball $PI_CONFIG_TARBALL into $HOME"
	tar xzf "$PI_CONFIG_TARBALL" -C "$HOME"
fi

# --- 7. Link ~/.pi/agent config, prompts, themes, skills, and extensions ---
log "Linking agent config, prompts, themes, skills, and extensions into $AGENT_DIR"
mkdir -p "$AGENT_DIR"

link_into_agent "$REPO_ROOT/pi-config/settings.json"              "$AGENT_DIR/settings.json"
link_into_agent "$REPO_ROOT/pi-config/model-profiles.json"        "$AGENT_DIR/model-profiles.json"
link_into_agent "$REPO_ROOT/pi-config/hermes-memory-config.json"  "$AGENT_DIR/hermes-memory-config.json"
link_into_agent "$REPO_ROOT/pi-config/prompts"                    "$AGENT_DIR/prompts"
link_into_agent "$REPO_ROOT/pi-config/orch/config.json"    "$AGENT_DIR/orch/config.json"
link_into_agent "$REPO_ROOT/pi-config/skills"              "$AGENT_DIR/skills"
link_into_agent "$REPO_ROOT/pi-config/extensions-disabled" "$AGENT_DIR/extensions-disabled"

shopt -s nullglob
for theme_file in "$REPO_ROOT"/pi-config/themes/*.json; do
	link_into_agent "$theme_file" "$AGENT_DIR/themes/$(basename "$theme_file")"
done

for ext_file in "$REPO_ROOT"/pi-chleba-extensions/*.ts; do
	base="$(basename "$ext_file")"
	if [[ -e "$REPO_ROOT/pi-config/extensions-disabled/$base" ]]; then
		continue
	fi
	link_into_agent "$ext_file" "$AGENT_DIR/extensions/$base"
done
shopt -u nullglob

link_into_agent "$REPO_ROOT/pi-orch-extension" "$AGENT_DIR/extensions/orch"

# Clean up retired legacy symlinks (replaced by model-profiles.ts + chd-gateway.ts)
rm -f "$AGENT_DIR/model-params.json" \
      "$AGENT_DIR/extensions/model-params.ts" \
      "$AGENT_DIR/extensions/sampling-params.ts" \
      "$AGENT_DIR/extensions/chd-gw.ts"

if [[ ! -f "$AGENT_DIR/auth.json" ]]; then
	warn "$AGENT_DIR/auth.json not found."
	echo "  auth.json is intentionally not versioned and must be restored manually:" >&2
	echo "  copy it from another machine (or pass PI_CONFIG_TARBALL=...), or run 'pi' and '/login chd-gateway'." >&2
fi

# --- 8. Reconcile/install npm extension packages declared in settings.json ---
PI_CMD=""
if [[ -x "$BIN_DIR/pi" ]]; then
	PI_CMD="$BIN_DIR/pi"
elif [[ -x "$CLI_JS" ]]; then
	PI_CMD="$CLI_JS"
elif command -v pi >/dev/null 2>&1; then
	PI_CMD="$(command -v pi)"
fi

if [[ "$OFFLINE" -eq 0 && "$SKIP_PACKAGES" -eq 0 ]]; then
	if [[ -n "$PI_CMD" ]]; then
		log "Installing / updating npm extension packages from settings.json"
		if ! PI_CODING_AGENT_DIR="$AGENT_DIR" "$PI_CMD" update --extensions; then
			warn "'$PI_CMD update --extensions' failed (non-fatal). Run 'pi update --extensions' manually later."
		fi
	else
		warn "pi binary not found; skipped installing npm extension packages from settings.json."
	fi
fi

# --- 9. Summary & verification ---
echo
echo "=== pi-chleba install summary ==="
echo "agent dir: $AGENT_DIR"
if [[ ${#BACKED_UP[@]} -gt 0 ]]; then
	echo "backed up (${#BACKED_UP[@]}) -> $BACKUP_ROOT:"
	printf '  %s\n' "${BACKED_UP[@]}"
fi
if [[ ${#LINKED[@]} -gt 0 ]]; then
	echo "linked (${#LINKED[@]}):"
	printf '  %s\n' "${LINKED[@]}"
fi
if [[ ${#SKIPPED[@]} -gt 0 ]]; then
	echo "already linked, skipped (${#SKIPPED[@]}):"
	printf '  %s\n' "${SKIPPED[@]}"
fi

if [[ "$CONFIG_ONLY" -eq 0 ]]; then
	PI_VERSION="$("$BIN_DIR/pi" --version 2>/dev/null || true)"
	echo "binary:    $BIN_DIR/pi -> $CLI_JS"
	if [[ -n "$PI_VERSION" ]]; then
		echo "version:   $PI_VERSION"
	fi

	case ":$PATH:" in
		*":$BIN_DIR:"*)
			ACTIVE_PI="$(command -v pi || true)"
			if [[ -n "$ACTIVE_PI" && "$(canon_path "$ACTIVE_PI" 2>/dev/null || echo "$ACTIVE_PI")" != "$(canon_path "$CLI_JS")" ]]; then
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
fi

echo
echo "Next steps on a fresh machine:"
echo "  1. Restore $AGENT_DIR/auth.json OR run 'pi' and execute '/login chd-gateway'"
echo "  2. Run 'pi --list-models' to verify gateway/backend models"
echo "  3. Inside pi, run '/help' to inspect all commands, schema decisions, and agents"
