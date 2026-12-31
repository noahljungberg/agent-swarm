import { home, invoke } from './project-testkit.ts';
import { beforeEach, test } from 'node:test';
import {
  appendFileSync,
  existsSync,
  rmSync,
  linkSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import assert from 'node:assert/strict';
const { Project, digest } = await import('../src/projects/storage.ts');
const { localSources, currentChannel, link, capture, hook } = await import('../src/projects/capture.ts');
const { scanLog, findChannel, toolFile } = await import('../src/projects/claude-log.ts');
const { archive } = await import('../src/projects/view.ts');
const { exportProject, handoff, importProject, transfer } = await import('../src/projects/handoff.ts');
const { setupHooks } = await import('../src/projects/hooks.ts');
const cfg = join(home, '.claude'),
  root = join(cfg, 'projects', '-local');
const desk = join(home, 'desktop', 'organization', 'project');
const sid = '23456789-1234-1234-1234-123456789abc';
const transcript = join(root, sid + '.jsonl');
const results = join(root, sid, 'tool-results');
mkdirSync(results, { recursive: true });
mkdirSync(desk, { recursive: true });
writeFileSync(
  join(desk, 'local_a.json'),
  JSON.stringify({
    remoteControlSpawn: { projectThreadChild: true },
    cliSessionId: sid,
    title: 'Local',
    lastActivityAt: 42,
  })
);
writeFileSync(
  join(desk, 'local_b.json'),
  JSON.stringify({
    remoteControlSpawn: { projectThreadChild: false },
    cliSessionId: sid,
    title: 'Other',
    lastActivityAt: 99,
  })
);
const baseTime = Date.UTC(2026, 1, 1);
let index = 0;
function entry(type: string, content: unknown) {
  return (
    JSON.stringify({
      type,
      projectsSession: true,
      message: { content },
      uuid: 'entry-' + index,
      timestamp: new Date(baseTime + index++ * 1000).toISOString(),
    }) + '\n'
  );
}
const request = (id: string, name: string, input: Record<string, unknown> = {}) =>
  entry('assistant', [{ type: 'tool_use', id, name: 'mcp__hearthbot__' + name, input }]);
const response = (id: string, obj: any, err = false) =>
  entry('user', [
    {
      type: 'tool_result',
      tool_use_id: id,
      is_error: err,
      content:
        typeof obj === 'string'
          ? obj
          : '<child-session-output nonce="abc" untrusted="true">\n' +
            JSON.stringify(obj) +
            '\n</child-session-output nonce="abc">',
    },
  ]);
const first = entry(
  'user',
  '<wake><project id="chan_live"/><message id="m1" from="human" at="2026-01-01">A &amp; B</message><note>please check</note></wake>'
);
const second = entry('user', [
  { type: 'text', text: '<relay><project id="chan_live"/><cited id="m1">A</cited></relay>' },
]);
const txt = join(results, 'toolu_note.txt');
writeFileSync(txt, 'Hello private file');
const envelope = join(results, 'toolu_more.txt');
writeFileSync(
  envelope,
  '<child-session-output nonce="aa">' +
    JSON.stringify({ messages: [{ id: 'm6', body: 'paged' }] }) +
    '</child-session-output nonce="aa">'
);
const transcriptBody =
  first +
  second +
  entry('user', 'not a project message') +
  entry('assistant', [
    { type: 'thinking', thinking: 'PRIVATE REASONING' },
    { type: 'text', text: 'ordinary text' },
  ]) +
  entry('assistant', [{ type: 'tool_use', name: 'Bash', id: 'shell', input: { command: 'NOT ARCHIVED' } }]) +
  response('shell', 'another private detail') +
  request('threads', 'list_threads') +
  response('threads', {
    total: 2,
    sessions: [
      { thread_id: 'a', title: 'A' },
      { thread_id: 'b', title: 'B' },
    ],
  }) +
  request('chat', 'read_project_chat', { full_bodies: true }) +
  response('chat', {
    messages: [{ id: 'm2', author_name: 'user', body: 'password=confidential' }],
    has_more: true,
    cursor: 'next_page',
  }) +
  request('thread', 'read_thread', { thread_id: 'a' }) +
  response('thread', {
    messages: [{ id: 'm3', body: 'Report 1', thread_id: 'a', attached_outputs: [{ filename: 'data.csv' }] }],
  }) +
  request('message', 'post_message', { text: 'Posted original' }) +
  response('message', { message_id: 'm4', thread_id: 'a' }) +
  request('edit', 'edit_message', { message_id: 'm4', text: 'Edited' }) +
  response('edit', {}) +
  request('list', 'list_project_files') +
  response('list', { files: [{ path: '/mnt/project-files/listed.md' }] }) +
  request('note', 'read_project_file', { path: '/mnt/project-files/note.txt' }) +
  response('note', 'Existing prefix: saved to "' + txt + '" in local folder') +
  request('toolu_more', 'read_messages_by_id') +
  response('toolu_more', '<persisted-output>File saved to: ' + envelope + '\n</persisted-output>') +
  request('failed', 'read_thread') +
  response('failed', 'server unavailable', true) +
  request('check', 'update_progress_checklist', { text: '[x] Reviewed' }) +
  response('check', {});
const p = new Project('capture');
function connectHere(...flags: string[]) {
  process.env.CLAUDE_CODE_SESSION_ID = sid;
  try {
    return invoke(['connect', p.name, ...flags]);
  } finally {
    delete process.env.CLAUDE_CODE_SESSION_ID;
  }
}
beforeEach(() => {
  writeFileSync(transcript, transcriptBody);
  assert.ok(p.dir.startsWith(home + '/') && p.live.startsWith(home + '/'));
  rmSync(p.dir, { recursive: true, force: true });
  rmSync(p.live, { recursive: true, force: true });
  p.init('No cloud access', 'local', 'chan_live');
});
test('maps desktop child metadata to local channels without user login state', () => {
  assert.equal(findChannel(transcript), 'chan_live');
  assert.deepEqual(localSources(), [{ channel: 'chan_live', session: sid, title: 'Local', file: transcript, at: 42 }]);
  process.env.CLAUDE_CODE_SESSION_ID = sid;
  assert.equal(currentChannel(), 'chan_live');
  delete process.env.CLAUDE_CODE_SESSION_ID;
  const q = new Project('unlinked');
  q.init('No channel');
  assert.throws(() => capture(q), /Bind/);
  link(q, undefined, 'chan_other');
  assert.throws(() => link(p, undefined, 'chan_other'), /already belongs to unlinked/);
});
test('two Claude Projects share one notebook without mixing their archives', () => {
  const second = '33456789-1234-1234-1234-123456789abc';
  const other = join(root, second + '.jsonl');
  const say = (id: string) =>
    entry('user', `<relay><project id="chan_second"/><cited id="${id}">From the second</cited></relay>`);
  writeFileSync(other, say('s1'));
  assert.throws(() => capture(p, { transcript: other }), /does not match/);
  connectHere('--follow');
  const before = p.read('conversations/chan_live/index.json');
  assert.deepEqual(link(p, undefined, 'chan_second').linked, ['chan_second']);
  assert.equal(link(p, undefined, 'chan_second').revision, p.head);
  assert.equal(p.meta().channel, 'chan_live');
  hook({ hook_event_name: 'Stop', transcript_path: other, session_id: second });
  assert.equal(archive(p, 'messages', { channel: 'chan_second' }).total, 1);
  assert.equal(p.read('conversations/chan_live/index.json'), before);
  appendFileSync(other, say('s2'));
  const all: any = capture(p);
  assert.equal(all.channel, 'chan_live');
  assert.equal(all.linked[0].added, 1);
  assert.equal(all.linked[0].messages, 2);
  const frozen = handoff(p, undefined, 'next');
  transfer(p, frozen.revision!, { owner: 'next', channel: 'chan_third' });
  assert.equal(p.meta().linked, undefined);
  assert.ok(!p.meta().follow);
  rmSync(other);
});
test('preview and repeat capture are idempotent and only include approved traffic', () => {
  const base = p.head;
  const dry = capture(p, { dryRun: true });
  assert.equal(dry.messages, 6);
  assert.equal(p.head, base);
  const a = capture(p);
  assert.equal(a.added, 6);
  assert.equal(a.filesReferenced, 2);
  assert.equal(a.filesSaved, 0);
  assert.equal(a.threadsListed, 2);
  assert.ok(a.warnings.includes('Failed read_thread call'));
  assert.deepEqual(a.threadsWithoutRead, ['b']);
  assert.deepEqual(a.morePages, [{ source: 'project', cursor: 'next_page' }]);
  const text = p.read('conversations/chan_live/messages.jsonl');
  assert.match(text, /A & B/);
  assert.match(text, /Edited/);
  assert.match(text, /paged/);
  assert.doesNotMatch(
    text,
    /Posted original|confidential|PRIVATE REASONING|ordinary text|NOT ARCHIVED|not a project|private detail|Hello private file/
  );
  assert.equal(capture(p).revision, a.revision);
  assert.equal(capture(p, { rescan: true }).revision, a.revision);
  const b = capture(p, { assets: true });
  assert.equal(b.filesSaved, 1);
  assert.equal(p.read('artifacts/' + digest('Hello private file') + '.txt'), 'Hello private file');
  assert.equal(capture(p, { assets: true }).revision, b.revision);
  assert.equal(archive(p, 'messages', { thread: 'a' }).total, 2);
  assert.equal(archive(p, 'messages', { query: 'edited' }).total, 1);
  assert.equal(archive(p, 'files', { limit: 1 }).next, 1);
  assert.equal(archive(p, 'threads', {}).total, 2);
});
test('summary reads never replace a full message or an edit', () => {
  const read = (full: boolean, body: string) =>
    request('page', 'read_thread', { thread_id: 'a', full_bodies: full }) +
    response('page', { messages: [{ id: 'm3', body }, ...(full ? [] : [{ id: 'm4', body: 'excerpt' }])] });
  appendFileSync(transcript, read(true, 'complete report'));
  capture(p);
  appendFileSync(transcript, read(false, 'summary longer than the original'));
  capture(p);
  assert.equal(archive(p, 'messages', { query: 'complete report' }).total, 1);
  assert.equal(archive(p, 'messages', { query: 'Edited' }).total, 1);
  appendFileSync(transcript, read(true, 'revised'));
  capture(p);
  assert.equal(archive(p, 'messages', { query: 'revised' }).total, 1);
});
test('incremental importer retains pending tool calls, partial lines and later edits', () => {
  appendFileSync(transcript, request('partial', 'post_message', { text: 'new note' }));
  capture(p);
  const row = response('partial', { message_id: 'new', thread_id: 'a' });
  appendFileSync(transcript, row.slice(0, -5));
  assert.equal(capture(p).added, 0);
  appendFileSync(transcript, row.slice(-5));
  assert.equal(capture(p).added, 1);
  assert.equal(capture(p).added, 0);
  appendFileSync(
    transcript,
    request('edit2', 'edit_message', { message_id: 'm4', text: 'Final revision' }) + response('edit2', {})
  );
  capture(p);
  appendFileSync(
    transcript,
    entry('user', '<relay><project id="chan_live"/><cited id="m4">Earlier version</cited></relay>')
  );
  capture(p);
  const matches: any = archive(p, 'messages', { query: 'Final revision' });
  assert.equal(matches.total, 1);
  assert.equal(matches.items[0].thread, 'a');
});
test('large native read_thread result stored by tool name is recognized without following arbitrary text paths', () => {
  capture(p);
  const path = join(results, 'mcp-hearthbot-read_thread-123abcXYZdef.txt');
  writeFileSync(
    path,
    'Tool result\n<child-session-output nonce="ok">' +
      JSON.stringify({ messages: [{ id: 'large', body: 'full body' }] }) +
      '</child-session-output nonce="ok">'
  );
  appendFileSync(
    transcript,
    request('toolLarge', 'read_thread', { thread_id: 'a' }) +
      response('toolLarge', 'Output saved to ' + path + '.\nPreview only.')
  );
  const r = capture(p);
  assert.equal(r.added, 1);
  assert.equal(archive(p, 'messages', { query: 'full body' }).total, 1);
  appendFileSync(
    transcript,
    request('toolMismatch', 'read_project_chat') +
      response('toolMismatch', 'Output saved to ' + path + '.\nPreview only.')
  );
  assert.equal(capture(p).added, 0);
});
test('full snapshots omit native session IDs from the conversation index', () => {
  appendFileSync(transcript, request('page', 'read_thread') + response('page', { messages: [] }));
  capture(p);
  const path = 'conversations/chan_live/index.json';
  const dir = join(home, 'portable-index');
  const preview = exportProject(p, dir, 'full', true);
  const snapshot = exportProject(p, dir, 'full');
  assert.equal(snapshot.checksum, preview.checksum);
  const copy = new Project('portable-index');
  importProject(copy, dir, snapshot.checksum, 'local');
  assert.ok(p.read(path).includes(sid));
  assert.ok(!copy.read(path).includes(sid));
  assert.deepEqual(copy.get<any>(path).sessions, []);
  assert.match(copy.read(path), /Reviewed/);
  assert.equal(archive(copy, 'messages', { channel: 'chan_live' }).total, 6);
});
test('long histories page, append, export, and read older revisions across segment boundaries', async () => {
  const extra = (id: string) =>
    entry(
      'user',
      '<relay><project id="chan_live"/><message id="' +
        id +
        '" at="2026-03-01">' +
        id +
        ' ' +
        'z'.repeat(140000) +
        '</message></relay>'
    );
  appendFileSync(transcript, extra('seg-a') + extra('seg-b') + extra('seg-c'));
  const r = capture(p);
  assert.equal(r.messages, 9);
  const old = archive(p, 'messages', { query: 'seg-', offset: 1, limit: 1 });
  assert.equal(old.total, 3);
  assert.equal(old.next, 2);
  assert.equal((old.items[0] as any).id, 'seg-b');
  appendFileSync(transcript, extra('seg-d'));
  capture(p);
  assert.equal(archive(p, 'messages', { query: 'seg-', at: r.revision }).total, 3);
  assert.equal(archive(p, 'messages', { query: 'seg-' }).total, 4);
  const updated = p.git(['diff', '--name-only', r.revision, p.head]);
  assert.match(updated, /messages-00003.jsonl/);
  assert.doesNotMatch(updated, /messages-00001.jsonl/);
  const folder = join(home, 'segment-copy');
  const snapshot = exportProject(p, folder, 'full');
  const restored = new Project('segment-copy');
  importProject(restored, folder, snapshot.checksum, 'local');
  assert.equal(archive(restored, 'messages', { channel: 'chan_live', query: 'seg-' }).total, 4);
});
test('same-length transcript rewrites reset cursors and cannot cross a project boundary', () => {
  capture(p);
  const updated = transcriptBody.replace('A &amp; B', 'X &amp; Y');
  writeFileSync(transcript, updated);
  capture(p);
  assert.equal(archive(p, 'messages', { query: 'X & Y' }).total, 1);
  writeFileSync(transcript, updated.replaceAll('chan_live', 'chan_else'));
  assert.throws(() => capture(p, { transcript }), /does not match/);
});
test('file references outside the precise session, symlinks, oversized and hard-linked files are rejected', () => {
  const other = join(home, 'private.txt');
  writeFileSync(other, 'other data');
  assert.equal(toolFile(other, transcript, 2048), undefined);
  const soft = join(results, 'soft.txt'),
    hard = join(results, 'hard.txt');
  symlinkSync(other, soft);
  linkSync(other, hard);
  for (const f of [soft, hard]) assert.equal(toolFile(f, transcript, 2048), undefined);
  assert.equal(toolFile(txt, transcript, 3), undefined);
  const mixed = join(root, 'mixed.jsonl');
  writeFileSync(mixed, first + first.replace('chan_live', 'chan_wrong'));
  assert.throws(() => scanLog(mixed), /More than one/);
  writeFileSync(mixed, first.replace('"projectsSession":true', '"projectsSession":false'));
  assert.equal(scanLog(mixed).channel, undefined);
  writeFileSync(mixed, first.replace('chan_live', 'chan_wrong'));
  assert.throws(() => capture(p, { transcript: mixed }), /does not match/);
});
test('hooks require follow and a verified project marker near the start', () => {
  const event = { hook_event_name: 'SessionEnd', transcript_path: transcript, session_id: sid };
  connectHere();
  const before = p.head;
  appendFileSync(transcript, entry('user', '<relay><project id="chan_live"/><note>later</note></relay>'));
  hook(event);
  assert.equal(p.head, before);
  connectHere('--follow');
  const followed = p.head;
  for (const body of [
    first.replace('"projectsSession":true', '"projectsSession":false'),
    entry('user', 'Quoted: <relay><project id="chan_live"/><note>quote</note></relay>'),
    first.replace('"projectsSession":true', '"projectsSession":true,"sessionId":"unrelated"'),
    entry('user', 'x'.repeat(2 * 1024 * 1024)) + first.replace('A &amp; B', 'deep marker'),
  ]) {
    writeFileSync(transcript, body);
    hook(event);
    assert.equal(p.head, followed);
    assert.ok(!existsSync(join(p.live, 'capture-error.json')));
  }
  writeFileSync(transcript, first.replace('A &amp; B', 'visible'));
  hook(event);
  assert.equal(archive(p, 'messages', { query: 'visible' }).total, 1);
});
test('hooks checkpoint enrolled local sessions only and honor frozen projects', () => {
  connectHere('--follow');
  const e = { hook_event_name: 'Stop', transcript_path: transcript, session_id: sid };
  const rev = p.head;
  appendFileSync(transcript, entry('user', '<relay><project id="chan_live"/><note>Hook note</note></relay>'));
  hook({ ...e, session_id: 'not valid' });
  hook({ ...e, hook_event_name: 'Other' });
  assert.equal(p.head, rev);
  hook(e);
  assert.notEqual(p.head, rev);
  assert.equal(archive(p, 'messages', { query: 'Hook note' }).total, 1);
  const frozen = handoff(p, undefined, 'backup');
  appendFileSync(transcript, entry('user', '<relay><project id="chan_live"/><note>New after freeze</note></relay>'));
  hook(e);
  assert.equal(p.head, frozen.revision);
  assert.equal(archive(p, 'messages', { query: 'New after freeze' }).total, 0);
});
test('connect from a real-shaped Claude thread can preview, create and recheck a project', () => {
  const id = '00000000-0000-0000-0000-000000000001';
  const file = join(root, id + '.jsonl');
  writeFileSync(file, first.replace('chan_live', 'chan_new'));
  process.env.CLAUDE_CODE_SESSION_ID = id;
  try {
    assert.equal(invoke(['connect', 'joined', '--preview']).messages, 2);
    assert.ok(!existsSync(new Project('joined').dir));
    const a = invoke(['connect', 'joined', '--owner', 'lab']);
    assert.equal(a.created, true);
    assert.equal(a.checkpoint.added, 2);
    assert.equal(invoke(['connect', 'joined', '--writer', 'lab@1']).checkpoint.added, 0);
    assert.match(invoke(['connect', 'other'], '', 1).error, /belongs/);
  } finally {
    delete process.env.CLAUDE_CODE_SESSION_ID;
  }
});
test('optional hook registration preserves unrelated Claude settings and removes only its own commands', () => {
  const settings = join(cfg, 'settings.json');
  const before = {
    model: 'unchanged',
    hooks: { Stop: [{ hooks: [{ type: 'command', command: 'some-other-command' }] }] },
    other: { safe: true },
  };
  writeFileSync(settings, JSON.stringify(before));
  assert.deepEqual(setupHooks('status').installed, []);
  assert.equal(setupHooks('install').installed.length, 3);
  const installed = readFileSync(settings, 'utf8');
  assert.equal((installed.match(/swarm-project capture v1/g) || []).length, 3);
  setupHooks('install');
  assert.equal(readFileSync(settings, 'utf8'), installed);
  assert.deepEqual(setupHooks('remove').installed, []);
  assert.deepEqual(JSON.parse(readFileSync(settings, 'utf8')), before);
  writeFileSync(settings, '{ invalid');
  assert.throws(() => setupHooks('install'), /plain JSON/);
  assert.equal(readFileSync(settings, 'utf8'), '{ invalid');
});
