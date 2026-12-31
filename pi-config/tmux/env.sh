#!/usr/bin/env bash
# Push secrets exported in ~/.bashrc into the tmux server environment,
# so programs started by tmux (incl. resurrected panes) can see them.
set -u
[ -f "$HOME/.bashrc" ] || exit 0
for var_name in OLLAMA_MQ_GLM_API_KEY CHD_GATEWAY_API_KEY; do
  val="$(grep -E "^export ${var_name}=" "$HOME/.bashrc" | tail -n1 | cut -d= -f2- | sed -e "s/^['\"]//" -e "s/['\"]$//")"
  if [ -n "${val:-}" ]; then tmux set-environment -g "$var_name" "$val"; fi
done
