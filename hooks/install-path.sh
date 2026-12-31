#!/usr/bin/env bash
# Expose the plugin commands. A manual checkout or another program takes priority.
set -euo pipefail
root="${CLAUDE_PLUGIN_ROOT:-$(cd "$(dirname "$0")/.." && pwd)}"
mkdir -p "$HOME/.local/bin"
link_swarm_cli() {
  local src="$root/skills/agent-swarm/src/$1" dst="$HOME/.local/bin/$2"
  [[ -f "$src" ]] || return 0
  if [[ -L "$dst" ]]; then
    local current
    current="$(readlink "$dst")"
    [[ "$src" == "$current" ]] && return 0
    case "$current" in
      */plugins/cache/*/agent-swarm/*/skills/agent-swarm/src/*) unlink "$dst" ;;
      *) [[ -e "$dst" ]] && return 0; unlink "$dst" ;;
    esac
  elif [[ -e "$dst" ]]; then
    return 0
  fi
  chmod +x "$src" 2>/dev/null || true
  ln -s "$src" "$dst"
}
link_swarm_cli cli.ts agent-swarm
link_swarm_cli projects/cli.ts swarm-project
