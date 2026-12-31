import { home, state, invoke, calls, cli } from './project-testkit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { once } from 'node:events';
import type { Run } from '../src/projects/runs.ts';

const { Project } = await import('../src/projects/storage.ts');
const { binding, receive } = await import('../src/projects/home.ts');
const { request, endpoint } = await import('../src/projects/transport.ts');
const { mirror, pack, applyReplica } = await import('../src/projects/mirror.ts');
const { note } = await import('../src/projects/notes.ts');
const { catalog } = await import('../src/projects/mcp.ts');
const { machines, receipt } = await import('../src/projects/fleet.ts');
const { start } = await import('../src/projects/runs.ts');
const { activityOf } = await import('../src/projects/lifecycle.ts');
const { workerRequest } = await import('../src/projects/compute.ts');

const host = (name: string) => join(home, 'computers', name);
const file = (name: string, key: string) => join(host(name), key);
for (const name of ['base', 'spare', 'away']) {
  for (const dir of ['calls', 'tmp', '.agent-swarm']) mkdirSync(file(name, dir), { recursive: true });
}
const unavailable = (name: string, offline = true) => {
  if (offline) writeFileSync(file(name, 'offline'), '');
  else rmSync(file(name, 'offline'), { force: true });
};
unavailable('away');
// Real CLI processes and real state on three isolated machines. The only stubbed transport is the SSH executable.
writeFileSync(
  join(home, 'bin', 'ssh'),
  `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const alias=process.argv.at(-2), cmd=process.argv.at(-1), root=${JSON.stringify(home)};
const offering=cmd===${JSON.stringify(endpoint.replace('_wire', '_offer'))};
if(!offering&&cmd!==${JSON.stringify(endpoint)}||!['base','away','spare'].includes(alias)||!process.argv.includes('BatchMode=yes'))process.exit(57);
const dir=path.join(root,'computers',alias);
const env={...process.env,HOME:dir,AGENT_SWARM_HOME:path.join(dir,'.agent-swarm'),TMPDIR:path.join(dir,'tmp')};
if(offering)process.exit(require('node:child_process').spawnSync(process.execPath,[${JSON.stringify(cli)},'_offer'],{env,cwd:dir,stdio:'inherit'}).status??255);
const input=fs.readFileSync(0,'utf8'), packet=JSON.parse(input);
if(input.includes('sensitive-fixture'))fs.writeFileSync(path.join(dir,'unredacted'),'');
fs.appendFileSync(path.join(dir,'requests'),JSON.stringify({op:packet.op,argv:packet.argv?.[0],id:packet.id})+'\\n');
if(fs.existsSync(path.join(dir,'offline')))process.exit(255);
const cancel=path.join(dir,'cancel-reply');
if(fs.existsSync(cancel)&&['submit','cancel'].includes(packet.op)){
  if(packet.op==='submit'){
    const flags=path.join(root,'.agent-swarm','project-runtime',packet.project,'cancel');
    fs.mkdirSync(flags,{recursive:true});
    fs.writeFileSync(path.join(flags,packet.id),'stop');
  }
  const status=packet.op==='submit'?'queued':fs.readFileSync(cancel,'utf8');
  console.log(JSON.stringify({protocol:packet.protocol,machine:packet.target,ok:true,value:{id:packet.id,status}}));
  process.exit(0);
}
const lose=path.join(dir,'lose-'+packet.op);
if(fs.existsSync(path.join(dir,'reject-'+packet.op)))process.exit(255);
const child=require('node:child_process').spawnSync(process.execPath,[${JSON.stringify(cli)},'_wire'],{
  cwd:dir,env,
  input,encoding:'utf8',maxBuffer:32*1024*1024
});
if(fs.existsSync(lose)){fs.unlinkSync(lose);process.exit(255);}
process.stdout.write(child.stdout||'');process.stderr.write(child.stderr||'');process.exitCode=child.status??254;
`,
  { mode: 0o700 }
);
function requests(name: string) {
  return readFileSync(file(name, 'requests'), 'utf8')
    .trim()
    .split('\n')
    .map((s) => JSON.parse(s));
}
function received(name: string) {
  return readdirSync(file(name, 'calls')).map((f) => JSON.parse(readFileSync(file(name, 'calls/' + f), 'utf8')));
}
function project(id: string) {
  const p = new Project(id);
  p.init('Title ' + id);
  return p;
}

test('remote tasks and notes are checked before SSH, including previews', () => {
  const id = 'filtered';
  invoke(['on', 'base', 'init', id]);
  invoke(['home', id, '--use', 'base']);
  const secret = 'password=sensitive-fixture';
  const before = requests('base').length;
  for (const args of [
    ['run', id, '--engine', 'claude'],
    ['chat', id, 'review', '--engine', 'claude', '--preview'],
    ['research', id, '--engines', 'claude', '--preview'],
  ])
    assert.match(invoke(args, secret, 1).error, /credential/);
  assert.match(invoke(['chat', id, 'review', '--owns', secret, '--preview', '--', 'safe'], '', 1).error, /credential/);
  assert.equal(requests('base').length, before);
  assert.equal(invoke(['note', id, 'memory', '--', secret]).redacted, true);
  assert.match(invoke(['read', id, 'memory']).body, /\[redacted\]/);
  const job = invoke(['job', id, 'test', 'unknown', '--check', secret, '--', secret]);
  assert.match(job.check, /\[redacted\]/);
  assert.match(invoke(['handoff', id, '--to', 'next', '--preview', '--', secret]).packet, /\[redacted\]/);
  const mcp = spawnSync(process.execPath, [cli, 'mcp', id, '--writer', 'local@1', '--allow-engines', 'claude'], {
    encoding: 'utf8',
    input: [
      { method: 'initialize' },
      { method: 'tools/call', params: { name: 'worker_start', arguments: { task: secret, engine: 'claude', preview: true } } },
      { method: 'tools/call', params: { name: 'project_note', arguments: { kind: 'memory', text: secret } } },
    ].map((msg, id) => JSON.stringify({ jsonrpc: '2.0', id, ...msg }) + '\n').join(''),
    timeout: 15000,
  });
  assert.equal(mcp.status, 0, mcp.stderr);
  assert.match(mcp.stdout, /credential/);
  assert.match(mcp.stdout, /redacted/);
  assert.ok(!existsSync(file('base', 'unredacted')));
});

test('a move refuses changes since the reviewed checksum before sending data', () => {
  const p = project('reviewed');
  const args = ['home', p.name, '--move', 'base'];
  const preview = invoke([...args, '--preview']);
  note(p, undefined, 'goal', 'not in the preview');
  assert.match(invoke([...args, '--checksum', preview.checksum], '', 1).error, /changed since|checksum mismatch/i);
  assert.equal(binding(p), undefined);
  assert.ok(!existsSync(file('base', '.agent-swarm/projects/' + p.name)));
  const reviewed = invoke([...args, '--preview']);
  assert.equal(invoke([...args, '--checksum', reviewed.checksum]).phase, 'ready');
});

test('probe, automatic preflight fallback, explicit machine policy, and no prompt on the sleeping laptop', () => {
  project('route');
  assert.deepEqual(invoke(['machines', 'route']), { prefer: ['local'], specialists: ['local'] });
  const plan = invoke(['machines', 'route', '--prefer', 'away,local,spare', '--check']);
  assert.deepEqual(
    plan.hosts.map((h: any) => h.available),
    [false, true, true]
  );
  const n = requests('away').length;
  const r = invoke(['run', 'route', '--engine', 'claude', '--wait', '--', 'local first safe']);
  assert.equal(r.host, 'local');
  assert.deepEqual(
    r.routing.map((x: any) => x.host),
    ['away', 'local']
  );
  assert.deepEqual(requests('away').slice(n), [{ op: 'info' }]);
  assert.match(
    invoke(['run', 'route', '--engine', 'claude', '--on', 'x', '--', 'bad'], '', 1).error,
    /Enable this host/
  );
  assert.match(invoke(['machines', 'route', '--prefer', 'x,local,x'], '', 1).error, /distinct/);
  assert.match(invoke(['check', '-oSomething'], '', 1).error, /alias/);
  assert.match(
    invoke(['run', 'route', '--engine', 'codex', '--tools', 'files', '--retry-safe', '--', 'bad'], '', 1).error,
    /text-only/
  );
});

test('named specialist stays on its host, sends only the delta, and a disconnected continuation never creates another', () => {
  project('pin');
  invoke(['machines', 'pin', '--specialists', 'spare,local']);
  const a = invoke(['chat', 'pin', 'design', '--model', '6.3 Astra', '--wait', '--', 'design-first']);
  assert.equal(a.host, 'spare');
  const b = invoke(['chat', 'pin', 'design', '--wait', '--', 'design-second']);
  assert.equal(b.host, 'spare');
  assert.equal(b.turn, 2);
  const old = received('spare').find((c) => c.prompt.includes('design-first'));
  const next = received('spare').find((c) => c.prompt === 'design-second');
  assert.equal(next.previous, old.session);
  assert.equal(next.cwd, old.cwd);
  assert.ok(!JSON.stringify(b).includes(old.session));
  assert.equal(invoke(['receipt', 'pin', b.id]).answer, b.answer);
  assert.equal(invoke(['chats', 'pin']).chats[0].host, 'spare');
  unavailable('spare');
  try {
    const lost = invoke(['chat', 'pin', 'design', '--wait', '--', 'do not resend'], '', 1);
    assert.match(lost.error, /original conversation/);
    assert.ok(!calls().some((c) => c.prompt === 'do not resend'));
  } finally {
    unavailable('spare', false);
  }
  const recovered = invoke(['chat', 'pin', 'design', '--recover', '--wait', '--', 'design-third']);
  assert.equal(recovered.host, 'spare');
  assert.equal(received('spare').find((c) => c.prompt === 'design-third').previous, old.session);
});

test('move preserves multiple Claude links and writer, fences the Mac, and gives a verified incremental offline return copy', async () => {
  const p = new Project('portable');
  p.init('Travel', 'team', 'chan_alpha');
  invoke(['link', 'portable', 'chan_beta', '--writer', 'team@1']);
  note(p, 'team@1', 'goal', 'memory for this trip');
  const api = catalog(p, 'team@1');
  const args = ['home', p.name, '--move', 'base', '--writer', 'team@1'];
  const preview = invoke([...args, '--preview']);
  assert.ok(preview.includes.includes('PROJECT.md'));
  assert.ok(!binding(p));
  const result = invoke(args);
  assert.equal(result.phase, 'ready');
  assert.ok(result.copy?.files > 4, JSON.stringify(result));
  assert.throws(() => note(p, 'team@1', 'goal', 'fork'), /remote home/);
  await assert.rejects(api.call('project_status', {}), /remote home/);
  const info = invoke(['status', 'portable']);
  assert.equal(info.writer, 'team@1');
  assert.deepEqual(
    info.linked.map((s: any) => s.channel),
    ['chan_beta']
  );
  assert.equal(info.channel, 'chan_alpha');
  assert.equal(invoke(['sync', 'portable']).changed, 0);
  assert.match(invoke(['note', 'portable', 'handoff', '--', 'bad'], '', 1).error, /writer/);
  invoke(['note', 'portable', 'handoff', '--writer', 'team@1'], 'the real next step');
  assert.equal(p.read('HANDOFF.md'), '');
  const delta = invoke(['sync', 'portable']);
  assert.equal(delta.changed, 3);
  assert.ok(readFileSync(join(delta.directory, 'RETURN.md'), 'utf8').includes('the real next step'));
  assert.equal(invoke(['catchup', 'portable', '--offline']).revision, delta.revision);
  unavailable('base');
  try {
    const copy = invoke(['catchup', 'portable']);
    assert.equal(copy.offline, true);
    assert.equal(copy.home, 'base');
    assert.match(copy.handoff, /real next step/);
    assert.match(invoke(['note', 'portable', 'decision', '--writer', 'team@1', '--', 'fork'], '', 1).error, /SSH/);
  } finally {
    unavailable('base', false);
  }
  assert.equal(invoke(['list']).find((x: any) => x.id === 'portable').home, 'base');
  assert.equal(invoke(args).phase, 'ready');
  invoke(['note', 'portable', 'handoff', '--writer', 'team@1', '--', 'After reopening']);
  const live = invoke(['catchup', 'portable']);
  assert.equal(live.offline, false);
  assert.equal(live.home, 'base');
  assert.equal(invoke(['catchup', 'portable', '--offline']).revision, live.revision);
});

test('lost transfer ack resolves against the receipt; an unaccepted move can be cancelled without a late duplicate', () => {
  const p = project('dropped');
  writeFileSync(file('base', 'lose-receive'), '');
  const args = ['home', p.name, '--move', 'base'];
  assert.match(invoke(args, '', 1).error, /read-only/);
  assert.equal(binding(p)?.phase, 'moving');
  assert.throws(() => note(p, undefined, 'goal', 'fork'), /remote home/);
  assert.equal(invoke(args).phase, 'ready');
  const missing = project('cancelledmove');
  writeFileSync(file('base', 'reject-receive'), '');
  assert.match(invoke(['home', missing.name, '--move', 'base'], '', 1).error, /read-only/);
  rmSync(file('base', 'reject-receive'));
  const b = binding(missing)!;
  assert.equal(invoke(['home', missing.name, '--cancel']).cancelled, true);
  assert.ok(!binding(missing));
  note(missing, undefined, 'goal', 'still writable');
  const target = new Project(missing.name, file('base', '.agent-swarm'));
  assert.throws(() => receive(target, { op: 'receive', token: b.token, checksum: b.checksum }), /cancelled/);
});

test('new home, idempotent retry after a lost command ack, staged file contents and selected output, remote MCP', () => {
  invoke(['on', 'base', 'init', 'fresh']);
  invoke(['home', 'fresh', '--use', 'base']);
  const input = join(home, 'sample.txt');
  writeFileSync(input, 'only selected content');
  const launch = [
    'run',
    'fresh',
    '--engine',
    'claude',
    '--tools',
    'files',
    '--input=' + input,
    '--collect',
    'output.txt',
    '--request',
    'sample-id',
    '--wait',
    '--',
    'collect travel',
  ];
  writeFileSync(file('base', 'lose-command'), '');
  assert.match(invoke(launch, '', 1).error, /--request sample-id/);
  const r = invoke(launch);
  assert.equal(r.status, 'succeeded');
  assert.equal(r.reused, true);
  assert.equal(invoke(['show', 'fresh', r.id, '--artifact', 'output.txt']).answer, 'chosen file');
  const calls = received('base').filter((c) => c.prompt.startsWith('collect travel'));
  assert.equal(calls.length, 1);
  assert.equal(calls[0].input, 'only selected content');
  assert.match(invoke([...launch.slice(0, -1), 'collect something else'], '', 1).error, /different parameters/);
  assert.match(invoke(['memory', 'fresh', '--from', home], '', 1).error, /local/);
  const child = spawnSync(process.execPath, [cli, 'mcp', 'fresh', '--writer', 'local@1', '--allow-engines', 'claude'], {
    input: ['initialize', 'tools/list', 'tools/call']
      .map(
        (method, id) =>
          JSON.stringify({ jsonrpc: '2.0', id, method, params: { name: 'project_catchup', arguments: {} } }) + '\n'
      )
      .join(''),
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(child.status, 0, child.stderr);
  const rows = child.stdout
    .trim()
    .split('\n')
    .map((line) => JSON.parse(line).result);
  assert.ok(rows[1].tools.some((t: any) => t.name === 'worker_start'));
  assert.equal(JSON.parse(rows[2].content[0].text).recent[0].id, r.id);
});

test('home -> other machine -> home, selected files and worker lost-ack lookup, no second submission', () => {
  invoke(['on', 'base', 'init', 'relaytravel']);
  invoke(['home', 'relaytravel', '--use', 'base']);
  invoke(['machines', 'relaytravel', '--prefer', 'away,spare,local']);
  writeFileSync(file('spare', 'lose-submit'), '');
  const sample = join(home, 'sample.txt');
  writeFileSync(sample, 'approved only');
  const result = invoke([
    'run',
    'relaytravel',
    '--engine',
    'codex',
    '--input',
    sample,
    '--tools',
    'files',
    '--collect',
    'output.txt',
    '--wait',
    '--',
    'collect through two hops',
  ]);
  assert.equal(result.host, 'spare');
  assert.equal(result.status, 'succeeded');
  assert.equal(received('spare').filter((c) => c.prompt.startsWith('collect through')).length, 1);
  assert.equal(received('spare').find((c) => c.prompt.startsWith('collect through')).input, 'approved only');
  assert.equal(invoke(['show', 'relaytravel', result.id, '--artifact', 'output.txt']).answer, 'chosen file');
  assert.equal(invoke(['receipt', 'relaytravel', result.id]).status, 'succeeded');
});

test('mirror excludes raw prompts, staged files, live metadata and transcript archives; rejects damaged payloads', async () => {
  const p = project('filter');
  const x = mirror(p, undefined, 'enable');
  assert.ok(x.enabled);
  note(p, undefined, 'memory', 'approved memory');
  p.transaction(undefined, () =>
    p.save({ 'conversations/chan_ID/messages.jsonl': 'private raw transcript\n' }, 'Fixture')
  );
  const r = await start(p, { engine: 'claude', task: 'public task\nprivate details' }, true);
  const packet = pack(p, {});
  assert.ok(Object.hasOwn(packet.data, 'workers/' + r.id + '/answer.md'));
  assert.doesNotMatch(
    JSON.stringify(packet.data),
    /private raw transcript|private details|task.md|prompt.md|.git\/|project.json/
  );
  const dir = join(home, 'offline-test');
  applyReplica(dir, p.name, packet);
  packet.data['MEMORY.md'] = 'bad';
  assert.throws(() => applyReplica(dir, p.name, packet), /checksum/);
  assert.match(readFileSync(join(dir, 'MEMORY.md'), 'utf8'), /approved memory/);
  const corrupt = {
    ...packet,
    index: {
      ...packet.index,
      files: { ...packet.index.files, 'workers/w-0123456789abcdef/artifacts/../file': '0'.repeat(64) },
    },
  };
  assert.throws(() => applyReplica(dir, p.name, corrupt), /Unsafe/);
  mirror(p, undefined, 'disable');
  assert.throws(() => pack(p, {}), /Enable/);
});

test('a remote cancellation refuses a late submission and checks the final receipt', async () => {
  const ticket = { project: 'late', id: 'w-0123456789abcdef', group: 'b'.repeat(64) };
  await workerRequest({ ...ticket, op: 'cancel' });
  const submit = {
    ...ticket,
    op: 'submit',
    engine: 'claude',
    tools: 'none',
    disposable: true,
    recover: false,
    prompt: 'too late',
    files: [],
    collect: [],
    until: Date.now() + 30000,
  };
  await assert.rejects(workerRequest(submit), /cancelled/);
  assert.ok(!calls().some((c) => c.prompt === submit.prompt));
  const p = project('cancelled');
  machines(p, undefined, 'spare');
  const reply = file('spare', 'cancel-reply');
  try {
    for (const status of ['missing', 'succeeded', 'cancelling', 'cancelled']) {
      writeFileSync(reply, status);
      const run = await start(p, { engine: 'claude', task: 'cancel me' }, true);
      assert.equal(run.status, 'cancelled');
      assert.equal(!!activityOf<Run>(p, run.id).deliveryUncertain, status !== 'cancelled');
    }
  } finally {
    rmSync(reply, { force: true });
  }
});

test('a late answer can be explicitly accepted and continued without replay; only opt-in text calls fail over after dispatch', async () => {
  const p = project('uncertain');
  machines(p, undefined, 'spare,local', 'spare,local');
  const deny = file('spare', 'reject-result');
  writeFileSync(deny, '');
  let first, second;
  try {
    [first, second] = await Promise.all([
      start(p, { engine: 'claude', task: 'keep this answer', chat: 'persist', timeout: 90 }, true),
      start(p, { engine: 'claude', task: 'opt-in double call', retrySafe: true, timeout: 90 }, true),
    ]);
  } finally {
    rmSync(deny, { force: true });
  }
  assert.equal(first.status, 'failed');
  assert.match((first as any).error, /Connection lost/);
  assert.equal(second.status, 'succeeded');
  assert.equal((second as any).host, 'local');
  assert.equal((second as any).deliveryUncertain, true);
  assert.equal(received('spare').filter((c) => c.prompt.includes('keep this answer')).length, 1);
  assert.equal(received('spare').filter((c) => c.prompt.includes('opt-in double call')).length, 1);
  assert.equal(calls().filter((c) => c.prompt.includes('opt-in double call')).length, 1);
  assert.equal(calls().filter((c) => c.prompt.includes('keep this answer')).length, 0);
  assert.equal((await receipt(p, first.id)).status, 'succeeded');
  const ack = await receipt(p, first.id, true);
  assert.equal((ack as any).accepted, true);
  await assert.rejects(receipt(p, first.id, true), /Only standalone/);
  const resumed = await start(p, { chat: 'persist', task: 'what was saved?' }, true);
  assert.equal(resumed.status, 'succeeded');
  assert.match((resumed as any).answer, /keep this answer/);
});

test('remote research uses independent workers and an explicit budget, replays reuse the same receipt', () => {
  const id = 'labs';
  invoke(['on', 'base', 'init', id]);
  invoke(['home', id, '--use', 'base']);
  invoke(['machines', id, '--prefer', 'spare,local']);
  const args = [
    'research',
    id,
    '--engines',
    'codex,claude',
    '--budget',
    '2',
    '--request',
    'laptop-off',
    '--wait',
    '--',
    'Independent design travel test.',
  ];
  const r = invoke(args);
  assert.equal(r.status, 'succeeded');
  assert.equal(r.used, 2);
  assert.equal(invoke(args).id, r.id);
  const workers = invoke(['runs', id]).filter((item: any) => item.parent === r.id);
  assert.deepEqual(
    workers.map((x: any) => x.host),
    ['spare', 'spare']
  );
  assert.equal(invoke(['chats', id]).chats.length, 0);
  assert.equal(received('spare').filter((c) => c.prompt.includes('Independent design travel test.')).length, 2);
});

test('remote conversation handles cannot degrade to local sessions and a writer change freezes publishing', () => {
  const id = 'guard';
  const p = project(id);
  machines(p, undefined, 'spare', 'spare');
  const first = invoke(['chat', id, 'design', '--engine', 'codex', '--wait', '--', 'round 1']);
  const handle = join(p.live, 'chat-sessions', first.id + '.json');
  const raw = JSON.parse(readFileSync(handle, 'utf8'));
  delete raw.remote;
  writeFileSync(handle, JSON.stringify(raw));
  assert.match(invoke(['chat', id, 'design', '--', 'round 2'], '', 1).error, /remote conversation receipt/);
  assert.equal(invoke(['chats', id]).chats[0].state, 'needs-restart');
  invoke(['mirror', id, 'enable']);
  const handoff = invoke(['handoff', id, '--to', 'newowner']);
  invoke(['accept', id, '--owner', 'newowner', '--at', handoff.revision]);
  const m = invoke(['mirror', id]);
  assert.equal(m.enabled, false);
  assert.match(m.error.error, /Owner changed/);
  const before = readFileSync(join(m.directory, 'MANIFEST.json'), 'utf8');
  invoke(['note', id, 'memory', '--writer', 'newowner@2', '--', 'private new note']);
  assert.equal(readFileSync(join(m.directory, 'MANIFEST.json'), 'utf8'), before);
});

test('outbound laptop connection is optional, scoped to approved text providers and a finite turn budget', async () => {
  const id = 'outbound';
  invoke(['on', 'base', 'init', id]);
  invoke(['home', id, '--use', 'base']);
  invoke(['machines', id, '--prefer', '+laptop,local']);
  assert.match(invoke(['machines', id, '--specialists', '+laptop'], '', 1).error, /persistent/);
  assert.match(invoke(['offer', id, '--engines', 'codex', '--budget', '0'], '', 1).error, /budget/);
  assert.match(
    invoke(['offer', id, '--engines', 'codex', '--budget', '1', '--writer', 'old@2'], '', 1).error,
    /writer|connection/
  );
  const processOffer = spawn(process.execPath, [cli, 'offer', id, '--engines', 'codex', '--budget', '1'], {
    cwd: home,
  });
  const done = once(processOffer, 'close');
  try {
    const ready = await Promise.race([once(processOffer.stderr, 'data'), done]);
    assert.match(String(ready[0]), /Offering/);
    const live = invoke(['machines', id, '--check']).hosts[0];
    assert.equal(live.available, true);
    assert.deepEqual(live.providers, ['codex']);
    const run = ['run', id, '--wait', '--engine'];
    assert.equal(invoke([...run, 'claude', '--', 'not on the laptop']).host, 'local');
    assert.equal(invoke([...run, 'codex', '--tools', 'files', '--', 'only elsewhere']).host, 'local');
    const remote = invoke([...run, 'codex', '--', 'test outbound offer']);
    assert.equal(remote.host, '+laptop');
    assert.equal(remote.resumable, false);
    assert.equal(invoke([...run, 'codex', '--', 'budget reached']).host, 'local');
    assert.equal(calls().filter((c) => c.prompt === 'test outbound offer').length, 1);
    assert.ok(!calls().some((c) => ['budget reached', 'not on the laptop', 'only elsewhere'].includes(c.prompt)));
  } finally {
    processOffer.kill('SIGINT');
    await done;
  }
  assert.equal(invoke(['machines', id, '--check']).hosts[0].available, false);
});

test('Syncthing preview is inert, pairing is one-way, and disconnect keeps the offline copy', () => {
  const stub = join(home, 'bin/syncthing');
  writeFileSync(
    stub,
    `#!/usr/bin/env node
const fs=require('node:fs'),path=require('node:path');
const file=path.join(process.env.HOME,'sync-test.json');
const me=Array(8).fill(process.env.HOME===${JSON.stringify(home)}?'AAAAAAA':'BBBBBBB').join('-');
const [cli,op,collection,id,sub,action,last]=process.argv.slice(2);
if(cli!=='cli')process.exit(1);
if(op==='show'){console.log(JSON.stringify({myID:me}));process.exit(0);}
if(op!=='config')process.exit(1);
const state=fs.existsSync(file)?JSON.parse(fs.readFileSync(file,'utf8')):{devices:{[me]:{}},folders:{}};
const attrs=Object.fromEntries(process.argv.slice(2).filter(s=>s.startsWith('--')).map(x=>x.slice(2).split('=')));
const c=state[collection];
if(id==='list')console.log(Object.keys(c).join('\\n'));
else if(id==='add')c[attrs.id||attrs['device-id']]={...attrs,devices:[me]};
else if(sub==='delete')delete c[id];
else if(sub==='devices'&&action==='list')console.log(c[id].devices.join('\\n'));
else if(sub==='devices'&&action==='add'){
  c[id].devices.push(attrs['device-id']);
  if(c[id].type==='receiveonly')fs.cpSync(${JSON.stringify(file('base', '.agent-swarm/travel/out/pairing'))},c[id].path,{recursive:true});
}
else if(action==='get')console.log(c[id][sub]??'false');
else process.exit(1);
if(id==='add'||sub==='delete'||action==='add')fs.writeFileSync(file,JSON.stringify(state));
`,
    { mode: 0o700 }
  );
  const id = 'pairing';
  invoke(['on', 'base', 'init', id]);
  invoke(['home', id, '--use', 'base']);
  assert.match(invoke(['pair', id, '--preview'], '', 1).error, /enable/i);
  invoke(['mirror', id, 'enable']);
  const result = invoke(['pair', id, '--preview']);
  assert.equal(result.source.mode, 'sendonly');
  assert.equal(result.destination.mode, 'receiveonly');
  assert.ok(!existsSync(file('base', 'sync-test.json')) && !existsSync(join(home, 'sync-test.json')));
  const paired = invoke(['pair', id]);
  assert.equal(paired.verified, true);
  assert.equal(invoke(['pair', id]).verified, true);
  assert.equal(invoke(['catchup', id, '--offline']).revision, paired.received);
  writeFileSync(join(result.source.directory, 'unexpected.txt'), 'must not share');
  assert.match(invoke(['pair', id, '--preview'], '', 1).error, /Unlisted/);
  const stopped = invoke(['pair', id, '--disconnect']);
  assert.ok(!stopped.source.shared && !stopped.destination.shared);
  assert.ok(existsSync(join(result.destination.directory, 'RETURN.md')));
});

test('command endpoint rejects foreign identities, remote paths and arbitrary subcommands', async () => {
  const base = invoke(['check', 'base']);
  await assert.rejects(request('base', { op: 'describe', target: 'f'.repeat(16), project: 'any' }), /changed/);
  for (const argv of [
    ['hooks', 'any'],
    ['run', 'any', '--input=/etc/hosts', '--', 'x'],
    ['memory', 'any', '--to=/tmp'],
    ['legacy', 'any', '/tmp'],
    ['status', 'elsewhere'],
  ]) {
    await assert.rejects(
      request('base', { op: 'command', project: 'any', target: base.id, argv, files: [] }),
      /directly|supported|staged|local/
    );
  }
  assert.ok(!existsSync(join(state, 'projects', 'any')));
});
