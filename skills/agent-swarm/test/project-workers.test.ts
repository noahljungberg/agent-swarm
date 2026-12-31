import { home, invoke, calls, state } from './project-testkit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const { Project, digest } = await import('../src/projects/storage.ts');
const { start, enqueue, work, preview, show, answer, memoryRequest, promote } = await import('../src/projects/runs.ts');
const { waitFor, stop, active, activityOf, claimRunner, controls, finish, reconcile } = await import(
  '../src/projects/lifecycle.ts'
);
const { handoff, transfer } = await import('../src/projects/handoff.ts');
const { board, note } = await import('../src/projects/notes.ts');
const { decode } = await import('../src/projects/providers.ts');
const p = new Project('workers');
p.init('PROJECT-NEVER-SHOW');
const first = note(p, undefined, 'memory', 'ORIGINAL MEMORY');
note(p, undefined, 'memory', 'HIDDEN MEMORY', true);
board(p, undefined, 'claim', 'draft', 'author', 'design a thing');
board(p, undefined, 'publish', 'draft', 'author', 'PUBLISHED ONLY');

test('fresh dispatch receives just the task, an empty new workspace and no parent env', async () => {
  const text = 'Return a different answer.';
  const before = p.head;
  assert.equal(preview(p, { task: text }).prompt, text);
  assert.equal(p.head, before);
  const a = await start(p, { engine: 'inspector', task: text }, true);
  const received = JSON.parse(answer(p, a.id));
  assert.equal(received.prompt, text);
  assert.deepEqual(received.files, []);
  assert.equal(received.previous, null);
  assert.equal(existsSync(received.cwd), false);
  assert.equal(activityOf<any>(p, a.id).promptHash, digest(text));
  assert.throws(() => preview(p, { task: 'anything', from: a.id }), /Only relay/);
  assert.throws(() => preview(p, { task: 'api_key=12345678' }), /credential/);
});
test('shared, historical and relay use deliberate material only', async () => {
  const a = await start(p, { engine: 'one', task: 'SECRET OLD PROMPT' }, true);
  const relay = preview(p, { engine: 'claude', task: 'Improve it', mode: 'relay', from: a.id });
  assert.equal(relay.run.inputs.length, 1);
  assert.match(relay.prompt, /relay\/answer.md/);
  assert.doesNotMatch(relay.prompt, /SECRET OLD|MEMORY|PROJECT-NEVER|PUBLISHED/);
  const shared = preview(p, { task: 'check', mode: 'shared' });
  assert.match(shared.prompt, /HIDDEN MEMORY/);
  assert.match(shared.prompt, /PUBLISHED ONLY/);
  assert.doesNotMatch(shared.prompt, /SECRET OLD PROMPT/);
  const old = preview(p, { task: 'check', mode: 'shared', at: first.revision });
  assert.match(old.prompt, /ORIGINAL MEMORY/);
  assert.doesNotMatch(old.prompt, /HIDDEN MEMORY|PUBLISHED ONLY/);
  assert.throws(() => preview(p, { task: 'check', at: first.revision }), /--at/);
});
for (const engine of ['claude', 'codex', 'grok', 'agy'])
  test(engine + ' gets a new session and native continuation is single-use', async () => {
    const opts = { task: 'unique-' + engine, engine };
    const first = await start(p, opts, true);
    assert.equal(answer(p, first.id), 'answer unique-' + engine);
    assert.equal((show(p, first.id) as any).resumable, true);
    const req = { mode: 'continue', from: first.id, task: 'NEXT-' + engine };
    assert.throws(() => preview(p, { ...req, engine: engine === 'codex' ? 'claude' : 'codex' }), /same provider/);
    const second = enqueue(p, req);
    assert.throws(() => enqueue(p, req), /reusable/);
    await work(p, second.id);
    assert.equal(answer(p, second.id), 'resumed unique-' + engine);
    const logs = calls();
    const a = logs.find((c) => c.prompt === opts.task);
    const b = logs.find((c) => c.prompt === req.task);
    assert.equal(b.previous, a.session);
    assert.equal(b.cwd, a.cwd);
    const independent = await start(p, { task: 'new-' + engine, engine }, true);
    assert.equal(answer(p, independent.id), 'answer new-' + engine);
    const other = calls().find((c) => c.prompt === 'new-' + engine);
    assert.notEqual(other.cwd, b.cwd);
    assert.notEqual(other.session, b.session);
    if (engine === 'codex') {
      for (const f of [
        '--ignore-user-config',
        '--no-read-memories',
        '--no-subagents',
        'skip_host_skill_discovery',
        'shell_tool',
      ])
        assert.ok(a.args.includes(f));
    }
    if (engine === 'claude') assert.ok(a.args.includes('--restricted'));
    if (engine === 'agy')
      assert.equal(JSON.parse(a.args[a.args.indexOf('--settings') + 1]).allowNonWorkspaceAccess, false);
    if (engine === 'grok') assert.equal(existsSync(a.args[a.args.indexOf('--prompt-file') + 1]), false);
  });
test('staged inputs pinned by value, outputs explicit, and relay can select one file', async () => {
  const path = join(home, 'sample.txt');
  writeFileSync(path, 'original text');
  const w = enqueue(p, {
    task: 'collect this please',
    engine: 'claude',
    tools: 'files',
    input: [path],
    collect: ['output.txt'],
  });
  writeFileSync(path, 'changed');
  await work(p, w.id);
  const a = calls().find((c) => c.prompt.startsWith('collect this'));
  assert.equal(a.input, 'original text');
  assert.equal((show(p, w.id, 'output.txt') as any).answer, 'chosen file');
  const follow = preview(p, { task: 'use only this', mode: 'relay', from: w.id, artifact: 'output.txt' });
  assert.match(follow.prompt, /chosen file/);
  assert.doesNotMatch(follow.prompt, /original text|collect this|HIDDEN/);
  assert.throws(() => preview(p, { task: 'escape', tools: 'files', collect: ['../oops'] }), /Unsafe/);
  const link = await start(
    p,
    { task: 'escape attempt', engine: 'claude', tools: 'files', collect: ['output.txt'] },
    true
  );
  assert.equal(link.status, 'failed');
  assert.throws(() => answer(p, link.id), /completed/);
});
test('an independent worker can claim and publish into later shared context without reading older notes', async () => {
  const q = new Project('talk');
  q.init('Peers');
  note(q, undefined, 'goal', 'Keep blind');
  const a = enqueue(q, { task: 'publish one', engine: 'three', publish: 'review' });
  assert.equal(q.get<any>('board.json').review.by, a.id);
  assert.throws(() => enqueue(q, { task: 'duplicate', engine: 'two', publish: 'review' }), /already/);
  assert.equal((show(q, a.id, undefined, true) as any).prompt, 'publish one');
  await work(q, a.id);
  assert.equal(q.get<any>('board.json').review.result, '3');
  assert.match(preview(q, { task: 'read', mode: 'shared' }).prompt, /published/);
  assert.equal(preview(q, { task: 'read' }).prompt, 'read');
  const bad = await start(q, { task: 'fail', engine: 'flaky', publish: 'retry' }, true);
  assert.equal(bad.status, 'failed');
  assert.equal(q.get<any>('board.json').retry.state, 'released');
  const next = await start(q, { task: 'retry', engine: 'two', publish: 'retry' }, true);
  assert.equal(q.get<any>('board.json').retry.by, next.id);
});
test('errors are redacted and transient text cannot masquerade as a completed answer', async () => {
  const bad = await start(p, { task: 'fail', engine: 'flaky' }, true);
  assert.equal(bad.status, 'failed');
  assert.doesNotMatch(activityOf(p, bad.id).error!, /sk-ant/);
  assert.throws(
    () => decode('codex', '{"type":"item.completed","item":{"type":"agent_message","text":"partial"}}'),
    /no completed/
  );
  assert.throws(() => decode('claude', '{"type":"result","subtype":"error","result":"no access"}'), /no access/);
  assert.throws(() => decode('agy', '{"event":"result","result":{"status":"FAILED","error":"oops"}}'), /oops/);
});
test('a disposable memory proposal does not write memory until reviewed and cannot overwrite a newer memory', async () => {
  const source = await start(p, { task: 'source info', engine: 'one' }, true);
  const req = memoryRequest(p, undefined, [source.id], 'writer');
  assert.doesNotMatch(req.task, /PUBLISHED ONLY/);
  const proposal = await start(p, req, true);
  assert.equal(p.read('MEMORY.md'), 'HIDDEN MEMORY\n');
  assert.throws(() => promote(p, undefined, source.id), /proposal/);
  assert.equal((show(p, proposal.id) as any).resumable, false);
  note(p, undefined, 'memory', 'New evidence');
  assert.throws(() => promote(p, undefined, proposal.id), /changed/);
  const second = await start(p, memoryRequest(p, undefined, [source.id], 'writer'), true);
  promote(p, undefined, second.id);
  assert.equal(p.read('MEMORY.md'), 'Proposed concise memory.\n');
});
test('background dispatch honors cancellation, deadlines and handoff fencing', async () => {
  const q = new Project('concurrent');
  q.init('concurrent');
  const a = await start(q, { task: 'hold', engine: 'slow' });
  assert.ok(active(q).length > 0);
  assert.throws(() => handoff(q, undefined, 'next'), /active/);
  stop(q, undefined, a.id);
  assert.equal((await waitFor(q, a.id, 12)).status, 'cancelled');
  const b = await start(q, { task: 'sleep', engine: 'slow', timeout: 1 }, true);
  assert.equal(b.status, 'cancelled');
  const c = await start(q, { task: 'valid', engine: 'claude' });
  assert.equal((await waitFor(q, c.id, 12)).status, 'succeeded');
  assert.equal(active(q).length, 0);
  const frozen = handoff(q, undefined, 'next');
  transfer(q, frozen.revision!, { owner: 'next' });
  assert.throws(
    () => enqueue(q, { writer: 'next@2', task: 'resume', mode: 'continue', from: c.id }),
    /writer|reusable/
  );
});
test('stopping a provider also closes a tool holding its pipes without waking that tool', async () => {
  const q = new Project('nested');
  q.init('Nested');
  const r = await start(q, { task: 'helper', engine: 'slow' });
  const until = Date.now() + 12000;
  while (!existsSync(join(home, 'test-helper-started')) && Date.now() < until)
    await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(existsSync(join(home, 'test-helper-started')));
  stop(q, undefined, r.id);
  assert.equal((await waitFor(q, r.id, 10)).status, 'cancelled');
  await new Promise((resolve) => setTimeout(resolve, 1550));
  assert.equal(existsSync(join(home, 'test-helper-unexpected')), false);
});
test('stop checks the orphaned provider group and its start time before killing it', async () => {
  const q = new Project('orphan');
  q.init('Orphan');
  const run = enqueue(q, { engine: 'slow', task: 'wait' });
  claimRunner(q, run.id);
  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], { detached: true, stdio: 'ignore' });
  const exit = once(child, 'exit');
  const ps = join(home, 'bin/ps');
  const marker = join(q.live, 'active', run.id + '.json');
  const identify = (start: string) =>
    writeFileSync(ps, '#!/bin/sh\necho "' + child.pid + ' ' + start + '"\n', { mode: 0o700 });
  try {
    identify('Thu Jan  1 00:00:00 2026');
    controls(q, run).started!(child.pid!);
    const saved = JSON.parse(readFileSync(marker, 'utf8'));
    writeFileSync(marker, JSON.stringify({ ...saved, pid: 2147483646 }));
    identify('Fri Jan  2 00:00:00 2026');
    assert.throws(() => stop(q, undefined, run.id), /verify.*provider/i);
    assert.equal(child.signalCode, null);
    identify('Thu Jan  1 00:00:00 2026');
    assert.equal(stop(q, undefined, run.id).status, 'interrupted');
    assert.deepEqual(await exit, [null, 'SIGKILL']);
    assert.deepEqual(active(q), []);
  } finally {
    rmSync(ps, { force: true });
    child.kill('SIGKILL');
    await exit;
  }
});
test('interrupted and unconfirmed workers keep publication claims until review', () => {
  const q = new Project('reserved');
  q.init('Reserved');
  for (const publish of ['interrupted', 'unconfirmed']) {
    const opts = { engine: 'one', task: 'check', publish };
    const run = enqueue(q, opts);
    if (publish === 'interrupted') {
      const marker = join(q.live, 'active', run.id + '.json');
      const saved = JSON.parse(readFileSync(marker, 'utf8'));
      writeFileSync(marker, JSON.stringify({ ...saved, pid: 2147483646 }));
      reconcile(q);
    } else {
      claimRunner(q, run.id);
      run.status = 'failed';
      run.deliveryUncertain = true;
      finish(q, run);
    }
    assert.throws(() => enqueue(q, opts), /claimed/);
    assert.equal(board(q, undefined, 'release', publish, run.id, '').state, 'released');
  }
});
test('abandoned workers are recorded as interrupted without rerunning them', () => {
  const q = new Project('interrupted');
  q.init('interrupted');
  const r = enqueue(q, { engine: 'one', task: 'one' });
  const file = join(q.live, 'active', r.id + '.json');
  const obj = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...obj, pid: 2147483646 }));
  assert.deepEqual(reconcile(q).interrupted, [r.id]);
  assert.equal(activityOf(q, r.id).status, 'interrupted');
  assert.deepEqual(active(q), []);
});
test('actual CLI accepts stdin, returns detached ID and preserves the exact prompt', () => {
  const init = invoke(['init', 'command']);
  assert.equal(init.writer, 'local@1');
  const task = 'Two lines.\nFinal line.';
  const started = invoke(['run', 'command', '--engine', 'two'], task);
  assert.equal(started.status, 'queued');
  assert.equal(invoke(['wait', 'command', started.id, '--timeout', '15']).answer, '2');
  assert.equal(invoke(['show', 'command', started.id, '--prompt']).prompt, task);
  assert.match(invoke(['run', 'command', '--badarg'], '', 1).error, /Unknown option/);
  assert.ok(readdirSync(join(state, 'projects')).includes('command'));
});
