import { home } from './project-testkit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync, mkdirSync, readFileSync, readlinkSync, realpathSync, rmSync, symlinkSync, writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const dest = join(home, 'remote user');
const bin = join(dest, '.local/bin');
const command = (name: string, ...args: string[]) =>
  spawnSync(name, args, { cwd: root, env: { ...process.env, FAKE_USER: dest }, encoding: 'utf8', timeout: 30000 });

test('public instructions leave project and account choices to the user', () => {
  const skill = readFileSync(join(root, 'skills/agent-swarm/SKILL.md'), 'utf8');
  const projects = readFileSync(join(root, 'PROJECTS.md'), 'utf8');
  assert.match(skill, /Use the project the user names\./);
  assert.match(projects, /Switch through your normal authorized account controls\.\n4\./);
});

test('installers preserve unrelated live and dangling links and replace only their own', () => {
  const dir = join(home, 'links');
  const bin = join(dir, '.local/bin');
  const cli = join(bin, 'agent-swarm');
  const project = join(bin, 'swarm-project');
  const unrelated = join(dir, 'agent-swarm', 'other');
  const cached = join(dir, 'plugins/cache/catalog/agent-swarm/old/skills/agent-swarm/src');
  const install = (script: string) => {
    const r = spawnSync('bash', [script], {
      cwd: root,
      encoding: 'utf8',
      env: { ...process.env, HOME: dir, CLAUDE_PLUGIN_ROOT: root },
    });
    assert.equal(r.status, 0, r.stderr);
  };
  mkdirSync(bin, { recursive: true });
  symlinkSync(unrelated, cli);
  symlinkSync(join(cached, 'other.ts'), project);
  install('hooks/install-path.sh');
  assert.equal(readlinkSync(cli), unrelated);
  assert.equal(readlinkSync(project), join(cached, 'other.ts'));
  rmSync(project);
  symlinkSync(join(cached, 'projects/cli.ts'), project);
  install('hooks/install-path.sh');
  assert.equal(realpathSync(project), join(root, 'skills/agent-swarm/src/projects/cli.ts'));
  mkdirSync(join(dir, 'agent-swarm'));
  writeFileSync(unrelated, 'keep');
  mkdirSync(join(dir, '.codex/skills'), { recursive: true });
  const skill = join(dir, '.codex/skills/council');
  const other = join(dir, 'other/skills/council');
  mkdirSync(other, { recursive: true });
  symlinkSync(other, skill);
  const previous = join(dir, 'previous');
  mkdirSync(join(previous, '.claude-plugin'), { recursive: true });
  writeFileSync(join(previous, '.claude-plugin/plugin.json'), '{"name":"agent-swarm"}');
  const owned = join(dir, '.codex/skills/swarm-projects');
  symlinkSync(join(previous, 'skills/swarm-projects'), owned);
  install('install.sh');
  assert.equal(readlinkSync(cli), unrelated);
  assert.equal(readlinkSync(skill), other);
  assert.equal(realpathSync(owned), join(root, 'skills/swarm-projects'));
  assert.equal(realpathSync(join(bin, 'swarm-project')), join(root, 'skills/agent-swarm/src/projects/cli.ts'));
});

test('private Node download and extraction leave checkout files untouched on failure', () => {
  const dir = join(home, 'fallback');
  const bin = join(dir, '.local/bin');
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, 'node'), '#!/bin/sh\nexit 1\n', { mode: 0o700 });
  const archive = join(dir, 'node.tar.gz');
  writeFileSync(archive, 'keep');
  const env = join(dir, 'setup-env');
  writeFileSync(env, [
    'curl() { echo "$PWD" > "$HOME/download"; echo fixture > "${!#}"; }',
    'sha256sum() { echo "$sum"; }',
    'tar() { echo "$PWD" > "$HOME/extract"; return 47; }',
  ].join('\n'));
  const r = spawnSync('bash', ['-f', join(root, 'scripts/host-setup.sh'), '--worker'], {
    cwd: dir,
    encoding: 'utf8',
    env: { ...process.env, HOME: dir, BASH_ENV: env },
  });
  assert.equal(r.status, 47, r.stderr);
  assert.equal(readFileSync(archive, 'utf8'), 'keep');
  const tmp = readFileSync(join(dir, 'download'), 'utf8').trim();
  assert.equal(readFileSync(join(dir, 'extract'), 'utf8').trim(), tmp);
  assert.ok(!existsSync(tmp));
});

test('host installer stages only the intended release and serves native Claude in the dedicated directory', () => {
  mkdirSync(bin, { recursive: true });
  symlinkSync(process.execPath, join(bin, 'node'));
  const script = (file: string, body: string) =>
    writeFileSync(file, '#!/bin/bash\nset -eu\n' + body + '\n', { mode: 0o700 });
  script(
    join(home, 'bin/ssh'),
    `while [[ "$1" != -- ]]; do shift; done
[[ "$2" == primary ]]
export HOME="$FAKE_USER" AGENT_SWARM_HOME="$FAKE_USER/.agent-swarm"
exec /bin/sh -c "$3"`
  );
  for (const name of ['systemctl', 'loginctl', 'launchctl', 'curl']) script(join(bin, name), 'exit 1');
  script(
    join(bin, 'claude'),
    `case "$1" in
--version) echo '2.1.302 (Claude Code)' ;;
auth) echo '{"loggedIn":true}' ;;
remote-control) printf '%s\\n' "$PWD" "$@" > "$HOME/remote-output" ;;
*) exit 41;;
esac`
  );
  assert.equal(command('bash', 'scripts/travel-setup.sh', 'primary', '--preview').status, 0);
  assert.equal(existsSync(join(dest, 'SwarmProjects')), false);
  assert.equal(command('bash', 'scripts/install-home.sh', '-bad').status, 2);
  const worker = command('bash', 'scripts/install-home.sh', 'primary', '--worker');
  assert.equal(worker.status, 0, worker.stderr);
  assert.ok(existsSync(join(bin, 'swarm-project')));
  assert.ok(!existsSync(join(bin, 'swarm-home')));
  assert.ok(!existsSync(join(dest, 'SwarmProjects')));
  const install = () => command('bash', 'scripts/install-home.sh', 'primary');
  const first = install();
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /"signedIn": true/);
  const release = realpathSync(join(bin, 'swarm-project'));
  const instructions = join(dest, 'SwarmProjects', 'CLAUDE.md');
  assert.match(readFileSync(instructions, 'utf8'), /catchup/);
  writeFileSync(instructions, 'my own instructions');
  const again = install();
  assert.equal(again.status, 0, again.stderr);
  assert.notEqual(realpathSync(join(bin, 'swarm-project')), release);
  assert.equal(readFileSync(instructions, 'utf8'), 'my own instructions');
  assert.ok(existsSync(join(dest, '.claude/skills/swarm-projects/SKILL.md')));
  for (const path of [
    '.claude/settings.json',
    '.agent-swarm/projects',
    '.agent-swarm/project-runtime',
    '.local/share/swarm-project/current/skills/agent-swarm/test',
    '.local/share/swarm-project/current/skills/agent-swarm/node_modules',
  ])
    assert.equal(existsSync(join(dest, path)), false);
  const service = (arg: string) =>
    spawnSync(join(bin, 'swarm-home'), [arg], {
      env: { ...process.env, HOME: dest },
      encoding: 'utf8',
      timeout: 10000,
    });
  assert.match(service('print-systemd').stdout, /WorkingDirectory=%h\/SwarmProjects/);
  assert.match(service('print-launchd').stdout, /<string>serve<\/string>/);
  assert.equal(service('foreground').status, 0);
  const args = readFileSync(join(dest, 'remote-output'), 'utf8').trim().split('\n');
  assert.equal(args[0], realpathSync(join(dest, 'SwarmProjects')));
  assert.equal(args[1], 'remote-control');
  assert.deepEqual(args.slice(4), ['--spawn', 'same-dir', '--capacity', '4', '--no-create-session-in-dir']);
});
