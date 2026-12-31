// Isolate state before importing the store. Never run real providers, use real user config or allow network calls.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after } from 'node:test';
import { fileURLToPath } from 'node:url';

export const home = realpathSync(mkdtempSync(join(tmpdir(), 'project-suite-')));
export const state = join(home, '.agent-swarm');
const bin = join(home, 'bin');
export const cli = fileURLToPath(new URL('../src/projects/cli.ts', import.meta.url));
export const src = fileURLToPath(new URL('../src/projects/', import.meta.url));
export const fake = fileURLToPath(new URL('./stubs/project-engine.cjs', import.meta.url));
for (const dir of [state, bin, join(home, 'calls'), join(home, 'tmp')]) mkdirSync(dir);
Object.assign(process.env, {
  AGENT_SWARM_HOME: state,
  HOME: home,
  CLAUDE_CONFIG_DIR: join(home, '.claude'),
  SWARM_CLAUDE_SESSIONS: join(home, 'desktop'),
  PATH: bin + ':' + process.env.PATH,
  TMPDIR: join(home, 'tmp'),
  UNRELATED_PARENT_SECRET: 'hidden',
});
delete process.env.SWARM_WRITER;
delete process.env.SWARM_CHILD;
for (const name of ['claude', 'codex', 'grok', 'agy']) {
  writeFileSync(join(bin, name), '#!/usr/bin/env node\nrequire(' + JSON.stringify(fake) + ');\n', { mode: 0o700 });
}
export function localProgram(name: string) {
  return { command: process.execPath, args: [fake, '--fake', name, '--fixture', home] };
}
export const config = {
  providers: Object.fromEntries(
    ['one', 'two', 'three', 'slow', 'flaky', 'judge', 'coord', 'broken', 'writer', 'inspector'].map((s) => [
      s,
      localProgram(s),
    ])
  ),
  graders: Object.fromEntries(['number', 'invalid', 'sleepy', 'variance'].map((s) => [s, localProgram(s)])),
};
writeFileSync(join(state, 'providers.json'), JSON.stringify(config));
export function calls(): any[] {
  return readdirSync(join(home, 'calls')).map((f) => JSON.parse(readFileSync(join(home, 'calls', f), 'utf8')));
}
export function invoke(args: string[], input = '', expected = 0) {
  const child = spawnSync(process.execPath, [cli, ...args], {
    env: process.env,
    cwd: home,
    encoding: 'utf8',
    input,
    timeout: 30000,
  });
  assert.equal(child.status, expected, child.error?.message || child.stderr || child.stdout);
  const text = (child.stdout || child.stderr).trim();
  return text ? JSON.parse(text) : undefined;
}
after(() => {
  if (existsSync(home)) rmSync(home, { recursive: true, force: true });
});
