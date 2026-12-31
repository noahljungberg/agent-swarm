#!/usr/bin/env bash
# Install only the project tools on a named SSH host. No notebook, provider files or accounts are sent.
set -euo pipefail
umask 077
host="${1:-}"
role="${2:-home}"
if [[ ! "$host" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ || "$host" == local || "$host" == auto || "$role" != home && "$role" != --worker || $# -gt 2 ]]; then
  echo 'Usage: scripts/install-home.sh SSH_ALIAS [--worker]' >&2
  exit 2
fi
cd "$(dirname "$0")/.."
payload=(LICENSE scripts/{host-setup.sh,swarm-home.mjs} skills/agent-swarm/package.json
  skills/agent-swarm/src/{store,process-group}.ts skills/agent-swarm/src/engines/{codex,chats,newest,types}.ts
  skills/agent-swarm/src/projects/*.ts skills/swarm-projects/SKILL.md examples/Travel-CLAUDE.md)
for f in "${payload[@]}"; do
  [[ -f "$f" && ! -L "$f" ]] || { echo "Missing or unexpected file $f" >&2; exit 1; }
done
# Expansion belongs to the remote shell.
# shellcheck disable=SC2016
boot='set -eu
umask 077
temp=$(mktemp -d)
trap '\''rm -rf "$temp"'\'' EXIT
tar -xzf - -C "$temp"
cd "$temp"
bash scripts/host-setup.sh'
if [[ "$role" == --worker ]]; then boot="$boot --worker"; fi
COPYFILE_DISABLE=1 tar --format=ustar -czf - "${payload[@]}" |
  ssh -T -o BatchMode=yes -o StrictHostKeyChecking=yes -o ForwardAgent=no -o ForwardX11=no \
    -o ClearAllForwardings=yes -o ConnectTimeout=8 -- "$host" "$boot"
if [[ "$role" == home ]]; then
  printf '\nNext, sign in and approve the dedicated folder on %s\n' "$host"
  # shellcheck disable=SC2016
  printf '  ssh -t %s '\''"$HOME/.local/bin/swarm-home" setup'\''\n' "$host"
fi
