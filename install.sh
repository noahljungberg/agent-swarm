#!/usr/bin/env bash
# Manual install. No registry, server, background service or Claude settings change.
set -euo pipefail
REPO="$(cd "$(dirname "$0")" && pwd)"
BIN="$HOME/.local/bin"
CLI="$REPO/skills/agent-swarm/src/cli.ts"
PROJECT="$REPO/skills/agent-swarm/src/projects/cli.ts"
command -v git >/dev/null || { echo "Install Git first." >&2; exit 1; }
node -e 'const [major,minor]=process.versions.node.split(".").map(Number); if(major<22 || (major===22 && minor<18)) { console.error("Node 22.18+ required");process.exit(1); }'

link_skill_or_cli() {
  local target="$1" destination="$2"
  if [[ -L "$destination" ]]; then
    local old manifest relative="${target#"$REPO"/}"
    old="$(readlink "$destination")"
    [[ "$old" == "$target" ]] && return
    [[ "$old" == /* ]] || old="$(dirname "$destination")/$old"
    manifest="${old%/"$relative"}/.claude-plugin/plugin.json"
    if [[ "$old" != */"$relative" || ! -f "$manifest" ]] ||
      ! node -e 'if (JSON.parse(require("fs").readFileSync(process.argv[1])).name !== "agent-swarm") process.exit(1)' "$manifest" 2>/dev/null; then
      echo "Keeping unrelated symlink $destination" >&2
      return
    fi
    unlink "$destination"
  elif [[ -e "$destination" ]]; then
    echo "Keeping existing file or directory $destination" >&2
    return
  fi
  ln -s "$target" "$destination"
}

mkdir -p "$BIN" "$HOME/.codex/skills" "$HOME/.claude/skills"
chmod +x "$CLI" "$PROJECT"
link_skill_or_cli "$CLI" "$BIN/agent-swarm"
link_skill_or_cli "$PROJECT" "$BIN/swarm-project"
for skill in agent-swarm council swarm-projects; do
  for host in .claude .codex; do
    link_skill_or_cli "$REPO/skills/$skill" "$HOME/$host/skills/$skill"
  done
done
# Add just the portable project skill to installed Antigravity and Grok hosts.
for host in .gemini/config .grok; do
  if [[ -d "$HOME/$host" ]]; then
    mkdir -p "$HOME/$host/skills"
    link_skill_or_cli "$REPO/skills/swarm-projects" "$HOME/$host/skills/swarm-projects"
  fi
done
echo "Installed local CLI and skills. Put ~/.local/bin on PATH and run swarm-project doctor."
