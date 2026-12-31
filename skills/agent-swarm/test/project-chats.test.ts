import { home, invoke, calls, cli } from './project-testkit.ts';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const { Project } = await import('../src/projects/storage.ts');
const { start, enqueue, work, preview, show, answer } = await import('../src/projects/runs.ts');
const { chats, setLimit, retire } = await import('../src/projects/chats.ts');
const { waitFor, stop, active, listRuns } = await import('../src/projects/lifecycle.ts');
const { handoff, transfer, status, exportProject, importProject } = await import('../src/projects/handoff.ts');
const { note } = await import('../src/projects/notes.ts');
const { catalog } = await import('../src/projects/mcp.ts');

function project(name: string) {
  const p = new Project(name);
  p.init('Unsent title');
  return p;
}

test('Astra by name opens once, then sends just the delta through a fresh CLI process', () => {
  invoke(['init', 'demo']);
  const initial = invoke(['note', 'demo', 'goal', '--', 'SENSITIVE GOAL']);
  const args = ['chat', 'demo', 'performance', '--model', '6.3 Astra', '--owns', 'Throughput and latency'];
  const first = invoke([...args, '--preview', '--', 'Read this baseline.']);
  assert.equal(first.run.engine, 'codex');
  assert.equal(first.run.model, 'gpt-6.3-astra');
  assert.equal(first.run.turn, 1);
  assert.match(first.prompt, /Throughput and latency/);
  assert.doesNotMatch(first.prompt, /SENSITIVE/);
  assert.equal(invoke(['status', 'demo']).revision, initial.revision);
  assert.deepEqual(invoke(['chats', 'demo']), { limit: 4, remaining: 4, chats: [] });
  const run = invoke([...args, '--wait', '--', 'Read this baseline.']);
  assert.equal(run.titled, true);
  const a = calls().find((c) => c.prompt.includes('Read this baseline.'));
  assert.equal(readFileSync(join(home, 'title-' + a.session), 'utf8'), 'demo · performance');
  const before = invoke(['chat', 'demo', 'performance', '--preview', '--', 'Review new numbers.']);
  assert.equal(before.prompt, 'Review new numbers.');
  assert.equal(before.priorSession, true);
  assert.equal(before.run.from, run.id);
  const ticket = invoke(['run', 'demo', '--chat', 'performance', '--', 'Review new numbers.']);
  assert.equal(ticket.chat, 'performance');
  assert.equal(ticket.turn, 2);
  assert.equal(ticket.from, run.id);
  const followup = invoke(['wait', 'demo', 'performance', '--timeout', '15']);
  assert.equal(followup.id, ticket.id);
  assert.equal(invoke(['show', 'demo', 'performance']).id, ticket.id);
  const b = calls().find((c) => c.prompt === 'Review new numbers.');
  assert.equal(b.previous, a.session);
  assert.equal(a.cwd, b.cwd);
  assert.equal(b.args[b.args.indexOf('--model') + 1], 'gpt-6.3-astra');
  assert.equal(followup.resumable, true);
  assert.equal(invoke(['show', 'demo', run.id]).resumable, false);
  assert.deepEqual(
    invoke(['runs', 'demo', '--chat', 'performance']).map((v: any) => v.turn),
    [2, 1]
  );
  const roster = invoke(['chats', 'demo']);
  assert.equal(roster.remaining, 3);
  assert.equal(roster.chats[0].state, 'ready');
  assert.equal(roster.chats[0].latest, followup.id);
  assert.equal(roster.chats[0].turns, 2);
  assert.ok(!JSON.stringify(roster).includes(a.session));
  assert.deepEqual(invoke(['status', 'demo']).team, roster);
  assert.match(
    invoke(['run', 'demo', '--mode', 'continue', '--from', ticket.id, '--', 'fork'], '', 1).error,
    /chat demo performance/
  );
  assert.match(invoke(['chat', 'demo', 'typo', '--', 'new'], '', 1).error, /new chat/);
  assert.equal(invoke(['chats', 'demo', '--set-limit', '2']).limit, 2);
  assert.equal(invoke(['retire', 'demo', 'performance']).remaining, 2);
  assert.equal(invoke(['show', 'demo', ticket.id]).resumable, false);
});

for (const engine of ['claude', 'codex', 'grok', 'agy'])
  test(engine + ' keeps a single scoped conversation across turns and separates projects', async () => {
    const p = project('keep-' + engine);
    note(p, undefined, 'memory', 'SHARED ONCE');
    const first = await start(
      p,
      { chat: 'owner', engine, task: 'first-' + engine, mode: 'shared', owns: 'Test quality' },
      true
    );
    assert.equal(first.status, 'succeeded');
    const follow = await start(p, { chat: 'owner', task: 'follow-' + engine }, true);
    assert.equal(follow.status, 'succeeded');
    assert.match(answer(p, follow.id), /SHARED ONCE/);
    const initial = calls().find((c) => c.engine === engine && c.prompt.includes('first-' + engine));
    const next = calls().find((c) => c.prompt === 'follow-' + engine);
    assert.equal(next.previous, initial.session);
    assert.equal(next.cwd, initial.cwd);
    assert.ok(next.cwd.startsWith(join(p.live, 'workspaces') + '/'));
    assert.ok(!p.read('chats.json').includes(initial.session));
    assert.ok(!p.read('chats.json').includes(initial.cwd));
    if (engine === 'claude') assert.equal(initial.args[initial.args.indexOf('--name') + 1], p.name + ' · owner');
    const other = project('other-' + engine);
    await start(other, { chat: 'owner', engine, task: 'independent-' + engine }, true);
    const b = calls().find((c) => c.prompt.includes('independent-' + engine));
    assert.notEqual(b.session, initial.session);
    assert.notEqual(b.cwd, next.cwd);
    assert.doesNotMatch(b.prompt, /SHARED ONCE/);
    const clean = await start(p, { task: 'blind-' + engine, engine }, true);
    assert.equal(answer(p, clean.id), 'answer blind-' + engine);
    const blind = calls().find((c) => c.prompt === 'blind-' + engine);
    assert.notEqual(blind.session, initial.session);
    assert.equal(blind.previous, null);
    assert.equal(chats(p).chats.length, 1);
    assert.equal(chats(p).chats[0]?.turns, 2);
    assert.equal(listRuns(p, 10, 'owner').length, 2);
  });

test('project-wide limit counts busy and idle owners across providers, never evicts or silently changes settings', async () => {
  const p = project('limit');
  for (const [chat, engine] of [
    ['design', 'codex'],
    ['build', 'claude'],
    ['test', 'grok'],
    ['review', 'agy'],
  ] as const) {
    const r = await start(p, { chat, engine, task: 'open ' + chat }, true);
    assert.equal(r.status, 'succeeded');
  }
  assert.equal(chats(p).remaining, 0);
  const head = p.head,
    before = calls().length;
  assert.throws(() => enqueue(p, { chat: 'extra', engine: 'codex', task: 'no' }), /limit \(4\).*design/);
  assert.throws(() => setLimit(p, undefined, 3), /Retire/);
  for (const limit of [0, 1.5, 65]) assert.throws(() => setLimit(p, undefined, limit), /between/);
  for (const opts of [
    { engine: 'claude' },
    { tools: 'files' },
    { model: 'other' },
    { owns: 'different' },
    { effort: 'low' },
  ])
    assert.throws(() => preview(p, { chat: 'design', task: 'no', ...opts }), /different/);
  assert.throws(() => preview(p, { chat: 'design', task: 'no', mode: 'fresh' }), /resumes/);
  assert.throws(() => preview(p, { chat: 'design', task: 'no', role: 'judge' }), /independent/);
  assert.throws(() => preview(p, { task: 'no', owns: 'something' }), /named chat/);
  assert.throws(() => preview(p, { chat: '../bad', task: 'no' }), /Invalid chat/);
  assert.equal(p.head, head);
  assert.equal(calls().length, before);
  await start(p, { chat: 'design', task: 'continue at capacity' }, true);
  assert.equal(chats(p).chats[0]?.turns, 2);
  assert.equal(setLimit(p, undefined, 5).remaining, 1);
  assert.throws(() => preview(p, { chat: 'extra', engine: 'one', task: 'no' }), /native conversation/);
  const extra = await start(p, { chat: 'extra', engine: 'codex', task: 'additional' }, true);
  assert.equal(chats(p).remaining, 0);
  assert.equal(retire(p, undefined, 'extra').remaining, 1);
  assert.equal(setLimit(p, undefined, 4).remaining, 0);
  assert.ok(answer(p, extra.id).includes('extra'));
});

test('a busy owner serializes concurrent requests even if the second runner starts first', async () => {
  const p = project('queue');
  setLimit(p, undefined, 1);
  const first = enqueue(p, { chat: 'reviews', engine: 'codex', task: 'SLOW-FIRST' });
  const second = enqueue(p, { chat: 'reviews', task: 'queue-second' });
  const third = enqueue(p, { chat: 'reviews', task: 'queue-third' });
  assert.equal(second.from, first.id);
  assert.equal(third.from, second.id);
  assert.equal(third.turn, 3);
  assert.equal(chats(p).chats[0]?.pending, 3);
  assert.equal(chats(p).chats[0]?.state, 'busy');
  assert.throws(() => retire(p, undefined, 'reviews'), /stop all/);
  assert.throws(() => enqueue(p, { chat: 'reviews', task: 'no', restart: true }), /stop all/);
  assert.throws(() => handoff(p, undefined, 'new'), /active/);
  assert.throws(() => enqueue(p, { chat: 'overflow', engine: 'codex', task: 'no' }), /limit/);
  const done = await Promise.all([third, second, first].map((r) => work(p, r.id)));
  for (const r of done) assert.equal(r.status, 'succeeded', r.error ?? r.id);
  assert.match(answer(p, third.id), /SLOW-FIRST.*queue-second/s);
  const a = calls().filter((c) => /SLOW-FIRST|queue-second|queue-third/.test(c.prompt));
  assert.equal(a.length, 3);
  assert.equal(new Set(a.map((c) => c.session)).size, 1);
  assert.equal(new Set(a.map((c) => c.cwd)).size, 1);
  assert.equal(chats(p).chats[0]?.state, 'ready');
  assert.equal(chats(p).chats[0]?.pending, 0);
});

test('failed or missing conversations cannot silently spawn a new one', async () => {
  const p = project('missing');
  const source = await start(p, { chat: 'lead', model: 'gpt-6.3-astra', task: 'base report' }, true);
  const bad = enqueue(p, { chat: 'lead', task: 'WRONG-SESSION' });
  const queued = enqueue(p, { chat: 'lead', task: 'never called' });
  await Promise.all([work(p, queued.id), work(p, bad.id)]);
  assert.equal(show(p, bad.id).status, 'failed');
  assert.match(show(p, queued.id).error!, /preceding turn/);
  assert.ok(!calls().some((c) => c.prompt === 'never called'));
  assert.equal(chats(p).chats[0]?.state, 'needs-review');
  assert.throws(() => enqueue(p, { chat: 'lead', task: 'another' }), /--restart/);
  const fresh = await start(
    p,
    { chat: 'lead', task: 'check selected result', restart: true, mode: 'relay', from: source.id },
    true
  );
  const after = show(p, fresh.id, undefined, true) as any;
  assert.equal(after.turn, 1);
  assert.equal(after.model, 'gpt-6.3-astra');
  assert.match(after.prompt, /relay\/answer.md/);
  assert.notEqual(after.chatRoot, source.id);
  assert.equal(chats(p).chats.length, 1);
  rmSync(join(p.live, 'workspaces', fresh.id), { recursive: true });
  assert.equal(chats(p).chats[0]?.state, 'needs-restart');
  assert.throws(() => enqueue(p, { chat: 'lead', task: 'no' }), /unavailable/);
  assert.equal((show(p, fresh.id) as any).resumable, false);
  const old = await start(p, { chat: 'older', engine: 'codex', task: 'test title' }, true);
  assert.equal((show(p, old.id) as any).titled, false);
  assert.equal((show(p, old.id) as any).resumable, true);
});

test('handoff and full snapshots preserve responsibilities and require an explicit new session', async () => {
  const p = project('origin');
  const run = await start(p, { chat: 'proof', engine: 'claude', task: 'prove it', owns: 'Check correctness' }, true);
  const original = calls().find((c) => c.prompt.includes('prove it'));
  const directory = join(home, 'snap');
  assert.ok(!exportProject(p, directory, 'brief', true).includes?.includes('chats.json'));
  const pack = exportProject(p, directory, 'full');
  const snap = readFileSync(join(directory, 'data/chats.json'), 'utf8');
  assert.ok(!snap.includes(original.session));
  assert.ok(!snap.includes(original.cwd));
  const q = new Project('copy');
  importProject(q, directory, pack.checksum, 'local');
  assert.equal(chats(q).chats[0]?.owns, 'Check correctness');
  assert.equal(chats(q).chats[0]?.state, 'needs-restart');
  assert.throws(() => enqueue(q, { chat: 'proof', task: 'no' }), /another device or writer/);
  const replacement = await start(
    q,
    { chat: 'proof', task: 'review the evidence', restart: true, mode: 'relay', from: run.id },
    true
  );
  assert.equal(replacement.status, 'succeeded');
  const frozen = handoff(p, undefined, 'other');
  const packet = p.read('CHECKPOINT.md');
  assert.ok(!packet.includes(original.session));
  assert.match(packet, /Check correctness/);
  assert.equal(status(p).team.chats[0]?.state, 'frozen');
  transfer(p, frozen.revision!, { owner: 'other' });
  assert.equal(chats(p).chats[0]?.state, 'needs-restart');
  assert.throws(() => enqueue(p, { writer: 'other@2', chat: 'proof', task: 'no' }), /another device or writer/);
  assert.throws(() => retire(p, 'local@1', 'proof'), /writer/);
  const next = await start(p, { writer: 'other@2', chat: 'proof', task: 'take over', restart: true }, true);
  assert.equal(next.status, 'succeeded');
  assert.notEqual(calls().find((c) => c.prompt.includes('take over')).session, original.session);
  assert.equal(chats(p).chats[0]?.turns, 1);
});

test('share one result or collected artifact with a peer without creating another chat', async () => {
  const p = project('share');
  note(p, undefined, 'goal', 'NEVER SEND THIS BRIEF');
  const input = join(home, 'sample.txt');
  writeFileSync(input, 'review input');
  const a = await start(
    p,
    { chat: 'builder', engine: 'claude', task: 'open builder', tools: 'files', input: [input] },
    true
  );
  const b = await start(p, { chat: 'editor', engine: 'codex', task: 'open editor' }, true);
  const file = await start(p, { chat: 'builder', task: 'collect summary', collect: ['output.txt'] }, true);
  assert.equal(file.status, 'succeeded');
  const builder = calls().find((c) => c.prompt.startsWith('collect summary'));
  assert.equal(builder.input, 'review input');
  assert.equal(builder.cwd, calls().find((c) => c.prompt.includes('open builder')).cwd);
  const third = preview(p, { chat: 'new', engine: 'agy', include: 'builder', task: 'see this' });
  assert.equal(third.run.from, file.id);
  assert.equal(third.run.mode, 'relay');
  assert.equal(third.run.included, file.id);
  assert.match(third.prompt, /relay\/answer.md/);
  const request = { chat: 'editor', task: 'review just the artifact', include: 'builder', artifact: 'output.txt' };
  const delta = preview(p, request);
  assert.equal(delta.run.mode, 'continue');
  assert.equal(delta.run.included, file.id);
  assert.equal(delta.run.from, b.id);
  assert.match(delta.prompt, /chosen file/);
  assert.doesNotMatch(delta.prompt, /review input|open builder|open editor|NEVER SEND/);
  assert.throws(() => preview(p, { ...request, mode: 'fresh' }), /resumes|--include/);
  assert.throws(() => preview(p, { ...request, include: 'missing' }), /no chat/);
  const following = await start(p, request, true);
  assert.equal(following.status, 'succeeded');
  const next = calls().find((c) => c.prompt.includes('review just the artifact'));
  assert.equal(next.previous, calls().find((c) => c.prompt.includes('open editor')).session);
  assert.equal(chats(p).chats.length, 2);
  assert.equal((show(p, following.id) as any).included, file.id);
  const peer = enqueue(p, { chat: 'builder', task: 'next task' });
  assert.throws(() => preview(p, request), /no completed latest/);
  assert.equal(preview(p, { ...request, include: file.id }).run.included, file.id);
  await work(p, peer.id);
  assert.equal((show(p, a.id) as any).resumable, false);
});

test('queued cancellation stops before the provider, recovery sends a new message once to the last good session', async () => {
  const p = project('cancelqueued');
  const first = await start(p, { chat: 'review', engine: 'codex', task: 'queue baseline' }, true);
  const second = enqueue(p, { chat: 'review', task: 'second response' });
  const queued = await start(p, { chat: 'review', task: 'do not send' });
  assert.ok(active(p).some((r) => r.id === queued.id && r.state === 'waiting'));
  stop(p, undefined, queued.id);
  assert.equal((await waitFor(p, queued.id, 10)).status, 'cancelled');
  assert.ok(!calls().some((c) => c.prompt === 'do not send'));
  assert.throws(() => enqueue(p, { chat: 'review', task: 'recover early', recover: true }), /stop all/);
  await work(p, second.id);
  const report = chats(p).chats[0]!;
  assert.equal(report.state, 'needs-review');
  assert.equal(report.lastSuccess, second.id);
  assert.equal(report.latest, queued.id);
  const recovery = await start(p, { chat: 'review', task: 'post recovery', recover: true }, true);
  const r = show(p, recovery.id) as any;
  assert.equal(r.from, second.id);
  assert.equal(r.recoveredAfter, queued.id);
  assert.equal(r.chatRoot, first.id);
  assert.equal(chats(p).chats[0]?.state, 'ready');
  assert.equal(
    calls().find((c) => c.prompt === 'post recovery').previous,
    calls().find((c) => c.prompt === 'second response').session
  );
  assert.throws(() => enqueue(p, { chat: 'review', task: 'unneeded', recover: true }), /failed turn/);
  const held = enqueue(p, { chat: 'review', task: 'keep this' });
  const late = await start(p, { chat: 'review', task: 'too late', timeout: 1 }, true);
  assert.equal(late.status, 'cancelled');
  assert.ok(!calls().some((c) => c.prompt === 'too late'));
  await work(p, held.id);
  assert.equal(active(p).length, 0);
});

test('MCP clients rediscover existing specialists with the same scope and cannot change providers or tools', async () => {
  const p = project('scoped');
  const client = catalog(p, 'local@1', ['codex']);
  const input = { chat: 'stats', engine: 'codex', model: '6.3 Astra', owns: 'Statistics only', task: 'opening stats' };
  const packet = (await client.call('worker_start', input)) as any;
  assert.equal((await waitFor(p, packet.id, 10)).status, 'succeeded');
  const reader = catalog(p);
  assert.equal(((await reader.call('project_chats', {})) as any).chats[0].owns, 'Statistics only');
  await assert.rejects(reader.call('worker_start', input), /unavailable/);
  const reconnect = catalog(p, 'local@1', ['codex']);
  const opts = { chat: 'stats', task: 'next stats' };
  const preview = (await reconnect.call('worker_start', { ...opts, preview: true })) as any;
  assert.equal(preview.prompt, 'next stats');
  assert.equal(preview.run.from, packet.id);
  const followup = (await reconnect.call('worker_start', opts)) as any;
  assert.equal((await waitFor(p, followup.id, 10)).status, 'succeeded');
  const turns = (await client.call('worker_list', { chat: 'stats' })) as any[];
  assert.deepEqual(
    turns.map((t) => t.turn),
    [2, 1]
  );
  await assert.rejects(reconnect.call('worker_start', { ...opts, engine: 'claude' }), /Invalid/);
  await assert.rejects(reconnect.call('worker_start', { ...opts, restart: true }), /Invalid/);
  assert.equal(((await reader.call('worker_result', { id: 'stats' })) as any).id, followup.id);
  const different = catalog(p, 'local@1', ['claude']);
  await assert.rejects(different.call('worker_start', opts), /provider is unavailable/);
  await assert.rejects(
    different.call('worker_start', { chat: 'extra', model: '6.3 Astra', task: 'no' }),
    /provider is unavailable/
  );
  await assert.rejects(different.call('worker_start', { task: 'no' }), /Missing engine/);
  await assert.rejects(different.call('worker_start', { ...opts, engine: 'claude' }), /different/);
  await start(p, { chat: 'files', engine: 'codex', task: 'a local file specialist', tools: 'files' }, true);
  await assert.rejects(reconnect.call('worker_start', { ...opts, chat: 'files' }), /different/);
  assert.equal(chats(p).chats.length, 2);
});

test('disposable research does not use any chat slots or save a resumable native conversation on Claude or Codex', async () => {
  const p = project('ephemeral');
  setLimit(p, undefined, 1);
  await start(p, { engine: 'codex', chat: 'main', task: 'regular work' }, true);
  for (const [engine, flag] of [
    ['claude', '--no-session-persistence'],
    ['codex', '--ephemeral'],
  ] as const) {
    const worker = await start(p, { engine, task: 'outside-roster-' + engine, role: 'researcher' }, true);
    assert.equal(worker.status, 'succeeded');
    const call = calls().find((c) => c.prompt === 'outside-roster-' + engine);
    assert.ok(call.args.includes(flag));
    assert.equal(existsSync(join(home, 'session-' + call.session)), false);
    assert.equal((show(p, worker.id) as any).resumable, false);
  }
  assert.equal(chats(p).chats.length, 1);
  assert.equal(chats(p).chats[0]?.turns, 1);
});

test('simultaneous first messages from separate processes reserve one chat before the first result', async () => {
  const p = project('process-race');
  setLimit(p, undefined, 1);
  const exec = promisify(execFile);
  const pending = Array.from({ length: 5 }, async (_, i) => {
    const { stdout } = await exec(
      process.execPath,
      [cli, 'chat', p.name, 'benchmark', '--model', '6.3 Astra', '--wait', '--timeout', '40', '--', 'race-turn-' + i],
      { cwd: home, timeout: 45000 }
    );
    return JSON.parse(stdout);
  });
  const result = (await Promise.all(pending)).sort((a, b) => a.turn - b.turn);
  for (const [i, r] of result.entries()) {
    assert.equal(r.status, 'succeeded');
    assert.equal(r.turn, i + 1);
    assert.equal(r.chatRoot, result[0].id);
    if (i > 0) assert.equal(r.from, result[i - 1].id);
  }
  const sent = calls().filter((c) => c.prompt.includes('race-turn-'));
  assert.equal(sent.length, 5);
  assert.equal(new Set(sent.map((c) => c.session)).size, 1);
  assert.equal(sent.filter((c) => !c.previous).length, 1);
  assert.equal(sent.filter((c) => c.prompt.includes('Project role')).length, 1);
  const team = chats(p);
  assert.equal(team.chats[0]?.lastSuccess, result.at(-1).id);
  assert.equal(team.chats[0]?.state, 'ready');
  assert.equal(team.remaining, 0);
});

test('a provider response without a native thread confirmation cannot count as a resumed turn', async () => {
  const p = project('missing-id');
  const first = await start(p, { chat: 'owner', engine: 'codex', task: 'known native chat' }, true);
  const next = await start(p, { chat: 'owner', task: 'NO-SESSION' }, true);
  assert.equal(next.status, 'failed');
  assert.match(show(p, next.id).error!, /did not confirm/);
  const owner = chats(p).chats[0]!;
  assert.equal(owner.lastSuccess, first.id);
  assert.equal(owner.state, 'needs-review');
  assert.throws(() => preview(p, { chat: 'owner', task: 'new turn' }), /--recover/);
});
