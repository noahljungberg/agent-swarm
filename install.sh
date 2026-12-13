#!/usr/bin/env bash
# Manual install (no plugin marketplace): symlink this repo's skills into
# Codex + Claude Code and put the CLI on PATH.
set -euo pipefail
REPO="$(cd "$(dirname "$0")" && pwd)"
CLI="$REPO/skills/agent-swarm/src/cli.ts"
mkdir -p ~/.local/bin ~/.codex/skills ~/.claude/skills
chmod +x "$CLI"
ln -sfn "$CLI" ~/.local/bin/agent-swarm
for skill in agent-swarm council; do
  ln -sfn "$REPO/skills/$skill" ~/.codex/skills/$skill
  ln -sfn "$REPO/skills/$skill" ~/.claude/skills/$skill
done
echo "installed. ensure ~/.local/bin is on PATH, then run: agent-swarm help"
