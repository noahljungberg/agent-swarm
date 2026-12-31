#!/usr/bin/env bash
# Unpacked by install-home.sh in a private temporary directory on the destination.
set -euo pipefail
umask 077
base="$HOME/.local/share/swarm-project"
bin="$HOME/.local/bin"
export PATH="$bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
mkdir -p "$bin" "$base/releases"
for path in "$base" "$base/releases"; do
  if [[ -L "$path" ]]; then echo "Review the symlink at $path first." >&2; exit 1; fi
done
command -v git >/dev/null || { echo 'Install Git on this machine first.' >&2; exit 1; }
# Prefer an installed Node. A private, checksum-pinned fallback does not change the system default.
node_ok() {
  [[ -x "$1" ]] && "$1" -e 'const [major,minor]=process.versions.node.split(".").map(Number); process.exit(major>22||major===22&&minor>=18?0:1)' >/dev/null 2>&1
}
node_path=''
for n in "$(command -v node || true)" "$base/node-v24.24.0/bin/node" "$HOME"/.nvm/versions/node/v*/bin/node /opt/homebrew/opt/node@*/bin/node; do
  if node_ok "$n"; then node_path="$n"; break; fi
done
if [[ -z "$node_path" ]]; then
  case "$(uname -s)-$(uname -m)" in
    Linux-x86_64) arch=linux-x64; sum=dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937 ;;
    Linux-aarch64|Linux-arm64) arch=linux-arm64; sum=b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8 ;;
    Darwin-arm64) arch=darwin-arm64; sum=a729e07b7a04780eaf657544ab0a6d6c25a64a06f835cbc4caf50d9fe4126e14 ;;
    Darwin-x86_64) arch=darwin-x64; sum=584e8ea7a28ae61bd74d550c23883026b6febf7c0def35588a0ff62128875272 ;;
    *) echo 'Install Node 22.18+ before installing the project tools.' >&2; exit 1 ;;
  esac
  echo "Fetching Node v24.24.0 for $arch into the private project tools directory."
  if [[ -e "$base/node-v24.24.0" ]]; then echo 'The private runtime is unavailable. Install Node 22.18+ and retry.' >&2; exit 1; fi
  (
    temp="$(mktemp -d "$base/node.XXXXXXXX")"
    trap 'rm -rf "$temp"' EXIT
    cd "$temp"
    curl -fsSL --proto '=https' --proto-redir '=https' --max-time 180 "https://nodejs.org/dist/v24.24.0/node-v24.24.0-$arch.tar.gz" -o node.tar.gz
    if command -v sha256sum >/dev/null; then actual="$(sha256sum node.tar.gz)"; else actual="$(shasum -a 256 node.tar.gz)"; fi
    [[ "${actual%% *}" == "$sum" ]] || { echo 'Private Node download did not match the published checksum.' >&2; exit 1; }
    tar -xzf node.tar.gz "node-v24.24.0-$arch/bin/node"
    node_ok "$PWD/node-v24.24.0-$arch/bin/node" || { echo 'Install a compatible Node 22.18+ runtime first.' >&2; exit 1; }
    mv "node-v24.24.0-$arch" "$base/node-v24.24.0"
  )
  node_path="$base/node-v24.24.0/bin/node"
fi
node_dir="$(dirname "$node_path")"
export PATH="$node_dir:$PATH"
role="${1:-home}"
if [[ "$role" == --worker && -L "$bin/swarm-home" ]]; then role=home; fi
check_destination() {
  local link="$1" target="$2"
  if [[ -L "$link" ]]; then
    [[ "$(readlink "$link")" == "$target" ]] && return
  elif [[ ! -e "$link" ]]; then
    return
  fi
  echo "Keeping an existing installation at $link. Review it before upgrading." >&2
  exit 1
}
check_destination "$bin/swarm-project" "$base/current/project"
if [[ "$role" == home ]]; then check_destination "$bin/swarm-home" "$base/current/home"; fi
if [[ -e "$base/current" || -L "$base/current" ]]; then
  [[ -L "$base/current" && "$(readlink "$base/current")" == "$base/releases/"* ]] || { echo 'Review existing current release first.' >&2; exit 1; }
fi
if [[ "$role" == home ]]; then
  entry="$HOME/SwarmProjects"
  [[ ! -L "$entry" ]] || { echo 'Choose a regular SwarmProjects directory.' >&2; exit 1; }
  mkdir -p "$entry"
  if [[ -L "$entry/CLAUDE.md" || -e "$entry/CLAUDE.md" ]] && ! cmp -s examples/Travel-CLAUDE.md "$entry/CLAUDE.md"; then
    echo 'Keeping your existing SwarmProjects/CLAUDE.md. Review the supplied travel instructions separately.'
  elif [[ ! -e "$entry/CLAUDE.md" && ! -L "$entry/CLAUDE.md" ]]; then
    cp examples/Travel-CLAUDE.md "$entry/CLAUDE.md"
  fi
fi
release="$(mktemp -d "$base/releases/0.9.1.XXXXXXXX")"
cp -R LICENSE scripts skills examples "$release/"
wrapper() {
  local name="$1" target="$2"
  {
    echo '#!/usr/bin/env bash'
    echo 'set -eu'
    echo 'umask 077'
    # shellcheck disable=SC2016
    echo 'if [[ -S "/run/user/$(id -u)/bus" && -d /run/systemd/system ]] && command -v systemd-run >/dev/null; then export SWARM_PROJECT_DETACH=systemd; fi'
    # The wrapper expands the caller's environment on the destination.
    # shellcheck disable=SC2016
    printf 'export PATH=%q:"$HOME/.local/bin":/opt/homebrew/bin:/usr/local/bin:$PATH\n' "$(dirname "$node_path")"
    printf 'exec %q %q "$@"\n' "$node_path" "$release/$target"
  } > "$release/$name"
  chmod 700 "$release/$name"
}
wrapper project skills/agent-swarm/src/projects/cli.ts
wrapper home scripts/swarm-home.mjs
"$release/project" help >/dev/null
# Replace only our own current-release link. Already running workers keep their original code.
"$node_path" - "$base" "$release" <<'JS'
const fs=require('node:fs'),[, ,base,release]=process.argv;
const tmp=base+'/next-'+process.pid;
fs.symlinkSync(release,tmp); fs.renameSync(tmp,base+'/current');
JS
if [[ ! -L "$bin/swarm-project" ]]; then ln -s "$base/current/project" "$bin/swarm-project"; fi
if [[ "$role" == home ]]; then
  if [[ ! -L "$bin/swarm-home" ]]; then ln -s "$base/current/home" "$bin/swarm-home"; fi
  for host in .claude .codex .gemini/config .grok; do
    if [[ "$host" != .claude && ! -d "$HOME/$host" ]]; then continue; fi
    target="$HOME/$host/skills/swarm-projects"
    mkdir -p "$(dirname "$target")"
    if [[ ! -e "$target" && ! -L "$target" ]]; then ln -s "$base/current/skills/swarm-projects" "$target"; fi
  done
fi
echo "Installed project tools at $release"
"$bin/swarm-project" check local
if [[ "$role" == home ]]; then "$bin/swarm-home" status; fi
