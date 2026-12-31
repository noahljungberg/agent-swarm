import { home } from './project-testkit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const dest = join(home, 'remote user');
const bin = join(dest, '.local/bin');
const command = (name: string, ...args: string[]) =>
  spawnSync(name, args, { cwd: root, env: { ...process.env, FAKE_USER: dest }, encoding: 'utf8', timeout: 30000 });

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
