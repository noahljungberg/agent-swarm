import { home, cli, state, invoke } from './project-testkit.ts';
import { test } from 'node:test';
import { spawn, spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const { Project, digest, key, json, atomic, safePath, writerID } = await import('../src/projects/storage.ts');
const { memory } = await import('../src/projects/memory.ts');
const { note, brief, board, job, search } = await import('../src/projects/notes.ts');
const { handoff, transfer, status, exportProject, importProject, legacy } = await import('../src/projects/handoff.ts');
const { start, show, enqueue, answer } = await import('../src/projects/runs.ts');
const { history, readDocument } = await import('../src/projects/view.ts');
const { catalog } = await import('../src/projects/mcp.ts');

test('a process-group stop request is pinned to one runner and one turn', async () => {
  const store = await import('../src/store.ts');
  const dir = store.path('stops', 'turns');
  mkdirSync(dir, { recursive: true });
  const turn = { n: 1, task: 'sleep', started: new Date().toISOString() };
  store.saveTurn('stops', turn);
  assert.equal(store.stopRequested('stops', turn), false);
  store.requestStop('stops', process.pid + 1);
  assert.equal(store.stopRequested('stops', turn), false);
  store.requestStop('stops', process.pid);
  assert.equal(store.stopRequested('stops', turn), true);
  assert.equal(store.stopRequested('stops', { ...turn, n: 2 }), false);
  assert.equal(store.stopRequested('stops', { ...turn, started: 'later' }), false);
});
test('strict project and file names prevent escapes and link traversal', () => {
  for (const name of ['../test', 'a/b', 'a.b', 'Foo', '-q', '__proto__', 'constructor', 'prototype'])
    assert.throws(() => key(name));
  for (const s of ['../hello', '.git/hooks/a', '/foo', 'data/../../a', 'a\\root', 'dir/a:', 'a/', 'sub//x'])
    assert.throws(() => safePath(home, s));
  const link = join(home, 'link');
  symlinkSync(state, link);
  assert.throws(() => safePath(home, 'link/file'), /links/);
});
test('notes preserve history, redact common secrets and compare before replacement', () => {
  const p = new Project('notes');
  const created = p.init('History');
  assert.throws(() => p.init('No overwrite'), /already exists/);
  const a = note(p, undefined, 'goal', 'Keep the first version.', true, created.revision);
  const b = note(p, undefined, 'goal', 'Keep the second version.', true, a.revision);
  assert.notEqual(a.revision, b.revision);
  assert.throws(() => note(p, undefined, 'goal', 'ignored', true, a.revision), /changed/);
  assert.equal(readDocument(p, 'goal', a.revision).body, 'Keep the first version.\n');
  assert.match(JSON.stringify(brief(p, a.revision)), /first version/);
  assert.doesNotMatch(JSON.stringify(brief(p, a.revision)), /second version/);
  assert.equal(search(p, 'first version', a.revision).hits[0]?.file, 'PROJECT.md');
  assert.equal(history(p, 2).length, 2);
  assert.equal(p.revision('2099-01-01'), b.revision);
  assert.throws(() => p.revision('1980-01-01'), /No snapshot/);
  assert.throws(() => p.revision('--help'), /commit ID/);
  const secret = note(p, undefined, 'decision', 'key was sk-ant-abcdefgh123456789');
  assert.equal(secret.redacted, true);
  assert.doesNotMatch(p.read('DECISIONS.md'), /sk-ant/);
  assert.equal(p.git(['remote']).trim(), '');
  assert.equal(p.git(['status', '--porcelain']).trim(), '');
});
test('search stays literal across many revisions, supports non-ASCII and linked notes', () => {
  const p = new Project('search');
  p.init('Search');
  const files = Object.fromEntries(
    Array.from({ length: 145 }, (_, i) => ['daily/file-' + i + '.md', i === 142 ? 'Ångström [abc].' : 'quiet'])
  );
  p.transaction(undefined, () => p.save(files, 'load'));
  const rev = p.head;
  assert.equal(search(p, '--nowhere').hits.length, 0);
  assert.equal(search(p, '[abc].').hits[0]?.file, 'daily/file-142.md');
  assert.equal(search(p, 'ångström').hits[0]?.file, 'daily/file-142.md');
  note(p, undefined, 'decision', 'New decision');
  assert.equal(search(p, 'new decision', rev).hits.length, 0);
  assert.ok(search(p, 'new decision').hits.length > 0);
});
test('independent staged files never get swept into an automatic checkpoint', () => {
  const p = new Project('stage');
  p.init('Staged content');
  writeFileSync(join(p.dir, 'outside.txt'), 'separate material');
  p.git(['add', 'outside.txt']);
  note(p, undefined, 'goal', 'review');
  assert.doesNotMatch(p.git(['ls-tree', '-r', '--name-only', p.head]), /outside/);
  assert.equal(p.git(['diff', '--cached', '--name-only']).trim(), 'outside.txt');
});
test('interrupted local multi-file saves recover once', () => {
  const p = new Project('recover');
  p.init('test');
  const before = p.head;
  atomic(join(p.live, 'pending', 'MEMORY.md'), 'retained\n');
  atomic(join(p.live, 'writing.json'), json(['MEMORY.md']));
  status(p);
  assert.notEqual(p.head, before);
  assert.equal(p.read('MEMORY.md'), 'retained\n');
  assert.equal(existsSync(join(p.live, 'writing.json')), false);
  assert.equal(history(p).length, 2);
});
test('a dead stale-lock reaper does not block the next writer', () => {
  const p = new Project('reap');
  p.init('Lock recovery');
  const lock = join(p.live, 'lock');
  writeFileSync(lock, '2147483646');
  writeFileSync(lock + '.reap-2147483646', '2147483645');
  const child = spawnSync(process.execPath, [cli, 'note', p.name, 'goal', '--', 'resumed'], {
    encoding: 'utf8',
    timeout: 5000,
    killSignal: 'SIGKILL',
  });
  assert.equal(child.status, 0, child.error?.message || child.stderr);
  assert.match(p.read('PROJECT.md'), /resumed/);
  assert.ok(!existsSync(lock) && !existsSync(lock + '.reap-2147483646'));
});
test('claim contention has exactly one winner across processes', async () => {
  const p = new Project('race');
  p.init('Concurrent');
  const compete = (by: string) =>
    new Promise<number | null>((resolve, reject) => {
      const child = spawn(process.execPath, [cli, 'claim', p.name, 'same', '--by', by, '--', 'task'], {
        stdio: 'ignore',
        env: process.env,
        cwd: home,
      });
      child.once('error', reject);
      child.once('close', resolve);
    });
  const result = await Promise.all(['one', 'two', 'three', 'four'].map(compete));
  assert.equal(result.filter((code) => code === 0).length, 1);
  const winner = status(p).board[0]!.by;
  assert.throws(() => board(p, undefined, 'release', 'same', 'outsider', ''), /claimant/);
  board(p, undefined, 'release', 'same', winner, '');
  board(p, undefined, 'claim', 'same', 'outsider', 'new task');
  board(p, undefined, 'publish', 'same', 'outsider', 'the result');
  assert.equal(status(p).board[0]?.result, 'the result');
  assert.throws(() => board(p, undefined, 'claim', 'same', 'other', 'task'), /published/);
});
test('init and accept reject a channel already linked to another notebook', () => {
  invoke(['init', 'linked', '--channel', 'chan_first']);
  invoke(['link', 'linked', 'chan_extra']);
  assert.match(invoke(['init', 'duplicate', '--channel', 'chan_extra'], '', 1).error, /already belongs/);
  assert.ok(!existsSync(new Project('duplicate').dir));
  const p = new Project('frozen');
  p.init('Frozen');
  const { revision } = handoff(p, undefined, 'next');
  const args = ['accept', p.name, '--owner', 'next', '--at', revision!, '--channel', 'chan_first'];
  assert.match(invoke(args, '', 1).error, /already belongs/);
  assert.equal(p.head, revision);
  assert.ok(p.meta().transfer);
});
test('freeze, accept, cancel, and round trip advance generations without modifying external jobs', async () => {
  const p = new Project('handoff');
  p.init('Live', 'work', 'chan_original');
  assert.throws(() => note(p, undefined, 'goal', 'missing'), /writer/);
  job(p, 'work@1', 'gpu7', 'running', 'GPU benchmark', 'Look at report.csv');
  const seed = await start(p, { task: 'one', engine: 'claude', writer: 'work@1' }, true);
  const initial = p.head;
  const preview = handoff(p, 'work@1', 'personal', 'Next steps', true);
  assert.match(preview.packet!, /GPU benchmark/);
  assert.equal(p.head, initial);
  const f = handoff(p, 'work@1', 'personal', 'Read next.');
  assert.equal(status(p).frozen, true);
  assert.equal(f.externalJobs?.length, 1);
  assert.throws(() => note(p, 'work@1', 'goal', 'blocked'), /frozen/);
  assert.throws(() => transfer(p, initial, { owner: 'personal' }), /exact frozen/);
  assert.throws(() => transfer(p, f.revision!, { owner: 'wrong' }), /Destination/);
  assert.throws(() => transfer(p, f.revision!, { owner: 'personal', channel: 'chan_original' }), /new Claude/);
  const next = transfer(p, f.revision!, { owner: 'personal', channel: 'chan_personal' });
  assert.equal(next.writer, 'personal@2');
  assert.equal(next.externalJobs[0]?.status, 'running');
  assert.equal(p.meta().channel, 'chan_personal');
  assert.equal((show(p, seed.id) as any).resumable, false);
  assert.throws(() => note(p, 'work@1', 'goal', 'stale'), /writer/);
  const back = handoff(p, 'personal@2', 'work');
  assert.throws(() => transfer(p, back.revision!, { cancel: true, writer: 'work@1' }), /original/);
  assert.equal(transfer(p, back.revision!, { cancel: true, writer: 'personal@2' }).writer, 'personal@3');
  const again = handoff(p, 'personal@3', 'work');
  transfer(p, again.revision!, { owner: 'work', channel: 'chan_original' });
  assert.equal(writerID(p.meta()), 'work@4');
  assert.throws(() => note(p, 'work@1', 'goal', 'late'), /writer/);
  note(p, 'work@4', 'goal', 'accepted');
});
test('import treats run.json outside a run directory as ordinary data', () => {
  const p = new Project('data');
  p.init('Data');
  const files = {
    'workers/w-0123456789abcdef/artifacts/run.json': 'opaque output',
    'workers/w-0123456789abcdef/staged/inputs/run.json': '{"status":"running"}',
    'experiments/r-0123456789abcdef/inputs/run.json': '{}',
    'legacy/0123456789abcdef/files/run.json': 'archived file',
  };
  p.transaction(undefined, () => p.save(files, 'Save data'));
  const dir = join(home, 'data-copy');
  const { checksum } = exportProject(p, dir, 'full');
  const copy = new Project('data-copy');
  importProject(copy, dir, checksum, 'local');
  for (const [path, body] of Object.entries(files)) assert.equal(copy.read(path), body);
});
test('brief vs full exports have auditable scope, pinned checksums and no provider session state', async () => {
  const p = new Project('export');
  p.init('Portable', 'local', 'chan_portable');
  note(p, undefined, 'memory', 'approved fact');
  const w = await start(p, { task: 'worker material', engine: 'claude' }, true);
  const a = join(home, 'brief'),
    b = join(home, 'full');
  const dry = exportProject(p, a, 'brief', true);
  assert.ok(dry.includes?.includes('MEMORY.md'));
  assert.ok(!dry.includes?.some((path) => path.startsWith('workers/')));
  assert.equal(existsSync(a), false);
  const small = exportProject(p, a);
  assert.equal(small.checksum, dry.checksum);
  const full = exportProject(p, b, 'full');
  assert.ok(full.bytes > small.bytes);
  const bytes = readFileSync(join(b, 'manifest.json'), 'utf8');
  assert.doesNotMatch(bytes, /project\.json|sessions|\.git|providers\.json/);
  const copy = new Project('cloned');
  assert.throws(() => importProject(copy, b, 'wrong', 'owner'), /checksum/);
  assert.equal(importProject(copy, b, full.checksum, 'owner', true).preview, true);
  assert.equal(existsSync(copy.dir), false);
  importProject(copy, b, full.checksum, 'owner');
  assert.equal(copy.meta().channel, undefined);
  assert.equal(copy.meta().owner, 'owner');
  assert.equal(copy.read('MEMORY.md'), p.read('MEMORY.md'));
  assert.equal(answer(copy, w.id), answer(p, w.id));
  assert.throws(() => enqueue(copy, { writer: 'owner@1', task: 'resume', mode: 'continue', from: w.id }), /reusable/);
  const briefCopy = new Project('small');
  importProject(briefCopy, a, small.checksum, 'local');
  assert.equal(status(briefCopy).runs.length, 0);
  writeFileSync(join(b, 'data', 'MEMORY.md'), 'altered');
  assert.throws(() => importProject(new Project('tamper'), b, full.checksum, 'other'), /contents changed/);
  const manifest = JSON.parse(bytes);
  manifest.files[0].path = '../escape';
  const altered = json(manifest);
  writeFileSync(join(b, 'manifest.json'), altered);
  assert.throws(() => importProject(new Project('malicious'), b, digest(altered), 'owner'), /unsafe/);
});
test('approved memory packs preserve historical linked notes and guard replacements', () => {
  const p = new Project('portable-memory');
  p.init('Memory');
  const dir = join(home, 'cloud-input');
  mkdirSync(join(dir, 'topic'), { recursive: true });
  writeFileSync(join(dir, 'MEMORY.md'), 'Main index\n');
  writeFileSync(join(dir, 'topic', 'facts.md'), 'Supporting facts\n');
  writeFileSync(join(dir, 'INSTRUCTIONS.md'), 'Test instructions');
  writeFileSync(join(dir, 'ignored.json'), 'non-header material');
  const original = p.head;
  const check = memory(p, { from: dir, preview: true });
  assert.equal(p.head, original);
  assert.ok('files' in check && check.files?.length === 3);
  const a = memory(p, { from: dir });
  assert.equal(p.read('MEMORY.md'), 'Main index\n');
  assert.match(JSON.stringify(brief(p)), /Test instructions/);
  assert.doesNotMatch(JSON.stringify(brief(p)), /Supporting facts/);
  assert.equal(search(p, 'Supporting facts').hits[0]?.file, 'memory/notes.json');
  const again = memory(p, { from: dir });
  assert.equal(again.revision, a.revision);
  writeFileSync(join(dir, 'MEMORY.md'), 'New main index');
  writeFileSync(join(dir, 'topic', 'facts.md'), 'New note');
  assert.throws(() => memory(p, { from: dir }), /--expect/);
  const old = memory(p, { from: dir, preview: true });
  note(p, undefined, 'goal', 'Changed while reviewing');
  assert.throws(() => memory(p, { from: dir, expect: old.revision }), /changed/);
  memory(p, { from: dir, expect: p.head });
  const dest = join(home, 'recovered-memory');
  memory(p, { to: dest, at: a.revision });
  assert.equal(readFileSync(join(dest, 'topic', 'facts.md'), 'utf8'), 'Supporting facts\n');
  assert.equal(readFileSync(join(dest, 'MEMORY.md'), 'utf8'), 'Main index\n');
  assert.equal(readFileSync(join(dest, 'INSTRUCTIONS.md'), 'utf8'), 'Test instructions');
  const latest = memory(p, { file: 'topic/facts.md' });
  assert.ok('body' in latest && latest.body === 'New note');
  assert.throws(() => memory(p, { file: '../outside' }), /No memory file/);
  writeFileSync(join(dir, 'sensitive.md'), 'password=secretvalue');
  assert.throws(() => memory(p, { from: dir, preview: true }), /credential/);
  const out = join(home, 'snapshot-memory');
  const pack = exportProject(p, out, 'full');
  const restored = new Project('restored-memory');
  importProject(restored, out, pack.checksum, 'local');
  const f = memory(restored, { file: 'topic/facts.md' });
  assert.ok('body' in f && f.body === 'New note');
});
test('old handoff folder import is opt-in, idempotent and inert', () => {
  const p = new Project('legacy');
  p.init('Old');
  const data = join(home, 'old');
  mkdirSync(join(data, 'files'), { recursive: true });
  writeFileSync(join(data, 'START-HERE.md'), 'intro');
  writeFileSync(join(data, 'conversation.md'), 'old conversation');
  writeFileSync(join(data, 'files', 'one.bin'), Buffer.from([1, 0, 9]));
  const before = p.head;
  assert.equal(legacy(p, undefined, data, true, true).files, 3);
  assert.equal(p.head, before);
  const result = legacy(p, undefined, data);
  assert.equal(result.files, 2);
  assert.equal(p.read('MEMORY.md'), '');
  const repeated = legacy(p, undefined, data);
  assert.ok('changed' in repeated && !repeated.changed);
  assert.equal(legacy(p, undefined, data, true).files, 3);
});
test('MCP stdio negotiates framing, handles notifications and returns tool errors without launching providers', () => {
  const p = new Project('stdio');
  p.init('Stdio');
  const req = (id: number, method: string, params: unknown = {}) =>
    JSON.stringify({ jsonrpc: '2.0', id, method, params });
  const input =
    [
      req(1, 'initialize', { protocolVersion: '2025-11-25' }),
      JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
      req(2, 'tools/list'),
      req(3, 'ping'),
      req(4, 'tools/call', { name: 'worker_start', arguments: { engine: 'one', task: 'new', preview: true } }),
      req(5, 'tools/call', { name: 'worker_start', arguments: { engine: 'one', task: 'no', input: ['test'] } }),
      req(6, 'tools/call', { name: 'project_memory', arguments: {} }),
      req(7, 'tools/call', {
        name: 'worker_start',
        arguments: { engine: 'one', task: 'preview', mode: 'fresh', preview: true },
      }),
      'broken json',
    ].join('\n') + '\n';
  const child = spawnSync(process.execPath, [cli, 'mcp', p.name, '--writer', 'local@1', '--allow-engines', 'one'], {
    input,
    encoding: 'utf8',
    timeout: 10000,
  });
  assert.equal(child.status, 0, child.stderr);
  const responses = child.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line));
  const result = (id: number) => responses.find((x) => x.id === id).result;
  assert.equal(responses.length, 8);
  assert.equal(result(1).protocolVersion, '2025-11-25');
  assert.equal(result(2).tools.length, 15);
  assert.ok(result(2).tools.some((t: { name: string }) => t.name === 'project_chats'));
  assert.deepEqual(result(3), {});
  assert.equal(JSON.parse(result(4).content[0].text).prompt, 'new');
  assert.equal(result(5).isError, true);
  assert.equal(JSON.parse(result(6).content[0].text).files[0].path, 'MEMORY.md');
  assert.equal(JSON.parse(result(7).content[0].text).run.status, 'preview');
  assert.equal(responses.find((x) => x.id === null).error.code, -32700);
  assert.deepEqual(status(p).runs, []);
});
test('MCP catalog is project-bound and denies unlisted files, providers and stale generations', async () => {
  const p = new Project('mcp');
  p.init('Server');
  const reader = catalog(p);
  await assert.rejects(reader.call('project_note', {}), /unavailable/);
  assert.throws(() => catalog(p, undefined, ['claude']), /writer/);
  const c = catalog(p, 'local@1', ['one']);
  await assert.rejects(c.call('worker_start', { engine: 'claude', task: 'no' }), /Invalid/);
  await assert.rejects(c.call('worker_start', { engine: 'one', task: 'no', input: ['anything'] }), /Invalid/);
  await assert.rejects(c.call('research_start', { task: 'no', engines: ['one'], budget: 2000 }), /Invalid/);
  const start = (await c.call('worker_start', { engine: 'one', task: 'test' })) as any;
  const result = (await c.call('worker_result', { id: start.id, waitSeconds: 15 })) as any;
  assert.equal(result.answer, '1');
  const f = handoff(p, undefined, 'second');
  transfer(p, f.revision!, { owner: 'second' });
  await assert.rejects(c.call('project_status', {}), /Reconnect/);
  await assert.rejects(reader.call('project_status', {}), /Reconnect/);
});
