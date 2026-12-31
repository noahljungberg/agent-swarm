#!/usr/bin/env bash
# Guided, interactive installation for a personal always-on host.
set -euo pipefail
umask 077
cd "$(dirname "$0")/.."
host="${1:-}"
mode="${2:-setup}"
if [[ ! "$host" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ || "$host" == local || "$host" == auto || "$mode" != setup && "$mode" != --preview && "$mode" != --prepare || $# -gt 2 ]]; then
  echo 'Usage: scripts/travel-setup.sh SSH_ALIAS [--preview|--prepare]' >&2
  exit 2
fi
export PATH="$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
echo "Home machine is $host. The SSH connection uses your normal account and host checks."
echo 'Install the project tools, an optional private Node runtime if needed, and a dedicated ~/SwarmProjects folder.'
echo 'Claude sign-in, folder trust, service setup and each data transfer are separate choices.'
if [[ "$mode" == --preview ]]; then
  echo 'Preview only. No connection or changes.'
  exit 0
fi
if [[ "$mode" == setup && ( ! -t 0 || ! -t 1 ) ]]; then
  echo 'Open this installer from a terminal for the Tailscale and Claude prompts.' >&2
  exit 1
fi
remote=(ssh -o ClearAllForwardings=yes -o ForwardAgent=no -o ForwardX11=no -o ConnectTimeout=10)
confirm() {
  local reply
  read -r -p "$1 [y/N] " reply
  [[ "$reply" == y || "$reply" == Y || "$reply" == yes || "$reply" == Yes ]]
}
if [[ "$mode" == setup ]]; then
  echo "If Tailscale asks for verification, follow its link, then return to this window."
  "${remote[@]}" -t -- "$host" 'set -eu; hostname; command -v bash >/dev/null; command -v git >/dev/null; command -v tar >/dev/null'
fi
bash scripts/install-home.sh "$host"
if [[ "$mode" == --prepare ]]; then exit 0; fi
if ! command -v swarm-project >/dev/null; then
  echo 'Installing the portable CLI on this client.'
  bash scripts/host-setup.sh --worker
fi
if ! grep -q 'home P ' <<<"$(swarm-project help)"; then echo 'Update your local swarm-project from this release first.' >&2; exit 1; fi
# shellcheck disable=SC2016
"${remote[@]}" -t -- "$host" '"$HOME/.local/bin/swarm-home" setup'
swarm-project check "$host"
echo
echo 'The home folder is ~/SwarmProjects. Select it from Work locally in Claude Projects.'
echo 'The list below is local. No notebook has been sent by this installer.'
swarm-project list
echo 'Press Return to keep all notebooks here. You can run this setup again for another notebook.'
read -r -p "One notebook ID to review for $host (blank to skip) " id
if [[ -z "$id" ]]; then exit 0; fi
[[ "$id" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]] || { echo 'Expected a notebook ID.' >&2; exit 2; }
record=$(swarm-project home "$id")
if [[ "$record" == *'"phase": "ready"'* ]]; then
  if [[ "$record" != *"\"host\": \"$host\""* ]]; then echo 'This notebook uses a different home.' >&2; exit 1; fi
else
  read -r -p 'Approved writer, such as team@1 (blank for the default local@1) ' writer
  move=(home "$id" --move "$host")
  if [[ -n "$writer" ]]; then move+=(--writer "$writer"); fi
  preview="$(swarm-project "${move[@]}" --preview)"
  printf '%s\n' "$preview"
  checksum_field='"checksum"[[:space:]]*:[[:space:]]*"([a-f0-9]{64})"'
  [[ "$preview" =~ $checksum_field ]] || { echo 'Missing preview checksum. No notebook moved.' >&2; exit 1; }
  checksum="${BASH_REMATCH[1]}"
  echo "Moving includes saved transcripts, notes and results on the list. Native chats stay on their original device."
  echo "The old notebook will be read-only. Check external jobs and permissions first."
  read -r -p "Type the notebook ID again to approve moving that data to $host (blank cancels) " approved
  if [[ "$approved" != "$id" ]]; then echo 'No notebook moved.'; exit 0; fi
  swarm-project "${move[@]}" --checksum "$checksum"
  if confirm "Prefer this computer for independent tasks while it is available?"; then
    route=(machines "$id")
    if [[ -n "$writer" ]]; then route+=(--writer "$writer"); fi
    preferred='+laptop'
    machine_id() { node -pe 'JSON.parse(require("fs").readFileSync(0)).id'; }
    local_id="$(swarm-project check local | machine_id)"
    mac="$(tailscale status --json 2>/dev/null | node -pe 'JSON.parse(require("fs").readFileSync(0)).Self.DNSName.split(".")[0]' 2>/dev/null || true)"
    if [[ "$mac" =~ ^[a-z0-9][a-z0-9_-]{0,62}$ ]]; then
      # shellcheck disable=SC2016
      peer_id=$("${remote[@]}" -T -- "$host" '"$HOME/.local/bin/swarm-project" check '"$mac" | machine_id 2>/dev/null || true)
      if [[ "$peer_id" == "$local_id" ]]; then preferred="$mac"; fi
    fi
    swarm-project "${route[@]}" --prefer "$preferred,local"
    if [[ "$preferred" == +laptop ]]; then
      echo "No verified inbound SSH route to this computer. The home will work independently."
      echo "To offer text tasks from this computer, run swarm-project offer $id --engines codex --budget 4"
      if [[ -n "$writer" ]]; then echo "Append --writer $writer"; fi
    fi
  fi
fi
if confirm 'Set up Syncthing for the offline notes and results on this computer?'; then
  if swarm-project pair "$id" --preview; then
    if confirm 'Share exactly this folder between the displayed devices?'; then swarm-project pair "$id"; fi
  else
    echo "Syncthing isn't ready on both devices. Using the SSH copy. Run swarm-project pair $id --preview later."
    swarm-project sync "$id"
  fi
fi
swarm-project catchup "$id"
echo "In the Claude Project, ask it to work in ~/SwarmProjects on $host and run swarm-project catchup $id."
echo 'Check that you can see the response on your phone before closing this computer.'
