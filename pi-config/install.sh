#!/usr/bin/env bash
# pi-config/install.sh — bootstrap the live pi agent config (~/.pi/agent) from
# the versioned copy in this repo (pi-config/ + pi-chleba-extensions/ + pi-orch-extension/).
#
# - Idempotent: re-running is a no-op when everything is already linked.
# - Anything overwritten is backed up under ~/.pi/backups/<timestamp>/,
#   preserving its path relative to the agent dir.
# - Symlink targets are computed relative at runtime, so the repo can live
#   anywhere (and multiple clones can coexist).
#
# auth.json is NEVER read, copied, or printed by this script.
#
# Options:
#   --skip-packages   Skip running `pi update --extensions` for npm packages in settings.json

set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
AGENT_DIR="${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}"
SKIP_PACKAGES=0

while [[ $# -gt 0 ]]; do
	case "$1" in
		--skip-packages)
			SKIP_PACKAGES=1
			shift
			;;
		*)
			echo "ERROR: unknown option: $1" >&2
			exit 1
			;;
	esac
done

TIMESTAMP="$(date +%Y%m%d-%H%M%S)"
BACKUP_ROOT="${HOME}/.pi/backups/${TIMESTAMP}"

LINKED=()
SKIPPED=()
BACKED_UP=()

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

# Print a path relative to AGENT_DIR (for tidy output).
rel_to_agent() {
	local p="$1"
	if [[ "$p" == "$AGENT_DIR"/* ]]; then
		printf '%s\n' "${p#"$AGENT_DIR"/}"
	else
		printf '%s\n' "$p"
	fi
}

# Move an existing real file/dir at $1 (a path under AGENT_DIR) into the
# backup root, preserving its path relative to AGENT_DIR. The backup root is
# created lazily — only when something is actually backed up.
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
# Make <dst> a symlink to <src>, using a relative target computed at runtime.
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

mkdir -p "$AGENT_DIR"

# --- versioned config: pi-config/* -> $AGENT_DIR ---
link_into_agent "$REPO_ROOT/pi-config/settings.json"       "$AGENT_DIR/settings.json"
link_into_agent "$REPO_ROOT/pi-config/model-profiles.json" "$AGENT_DIR/model-profiles.json"
link_into_agent "$REPO_ROOT/pi-config/prompts"             "$AGENT_DIR/prompts"
link_into_agent "$REPO_ROOT/pi-config/orch/config.json"    "$AGENT_DIR/orch/config.json"
link_into_agent "$REPO_ROOT/pi-config/skills"              "$AGENT_DIR/skills"
link_into_agent "$REPO_ROOT/pi-config/extensions-disabled" "$AGENT_DIR/extensions-disabled"

# Dynamically link all themes in pi-config/themes/*.json
shopt -s nullglob
for theme_file in "$REPO_ROOT"/pi-config/themes/*.json; do
	link_into_agent "$theme_file" "$AGENT_DIR/themes/$(basename "$theme_file")"
done

# --- extensions versioned in this repo -> $AGENT_DIR/extensions ---
# Dynamically link all active top-level *.ts extensions from pi-chleba-extensions/
# (skipping any file parked in pi-config/extensions-disabled/).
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

# auth.json is deliberately not versioned (secrets) — warn if it is missing.
if [[ ! -f "$AGENT_DIR/auth.json" ]]; then
	{
		echo "WARNING: $AGENT_DIR/auth.json not found."
		echo "  auth.json is intentionally not versioned and must be restored manually:"
		echo "  copy it from an existing machine, or run 'pi' and complete '/login chd-gateway'."
	} >&2
fi

# Reconcile/install npm packages declared in settings.json (pi-playwright,
# pi-hermes-memory, pi-annotate). Prefer PI_BIN (passed by root install.sh),
# then the repo's built CLI, then `pi` on PATH.
if [[ "$SKIP_PACKAGES" -eq 0 ]]; then
	PI_CMD="${PI_BIN:-}"
	if [[ -z "$PI_CMD" && -x "$REPO_ROOT/packages/coding-agent/dist/cli.js" ]]; then
		PI_CMD="$REPO_ROOT/packages/coding-agent/dist/cli.js"
	elif [[ -z "$PI_CMD" ]] && command -v pi >/dev/null 2>&1; then
		PI_CMD="$(command -v pi)"
	fi

	if [[ -n "$PI_CMD" ]]; then
		if ! PI_CODING_AGENT_DIR="$AGENT_DIR" "$PI_CMD" update --extensions; then
			echo "WARNING: '$PI_CMD update --extensions' failed (non-fatal)." >&2
			echo "  Run 'pi update --extensions' manually to install npm packages from settings.json." >&2
		fi
	else
		echo "WARNING: pi binary not found; skipped installing npm packages from settings.json." >&2
		echo "  Run ./install.sh from the repo root to build pi and install everything." >&2
	fi
fi

# --- summary ---
echo
echo "=== pi-config install summary ==="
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
if [[ ${#LINKED[@]} -eq 0 && ${#BACKED_UP[@]} -eq 0 ]]; then
	echo "nothing to do — all links already in place."
fi
