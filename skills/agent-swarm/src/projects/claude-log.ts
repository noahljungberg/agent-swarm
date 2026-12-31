// Read only the public conversation and the Project tool traffic in a local Claude Code transcript.
// Ordinary tool inputs, reasoning, credentials and unrelated local turns never enter the archive.
import { closeSync, existsSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { digest, inside, readText, redact } from './storage.ts';

type Obj = Record<string, any>;
type Call = { op: string; args: Obj; at: string };
export type Cursor = {
  offset: number;
  identity: string;
  anchor?: string;
  channel?: string;
  pending: Record<string, Call>;
};
export type Message = {
  id: string;
  at: string;
  author: string;
  body: string;
  thread?: string;
  via: string;
  summary?: boolean;
  observed: string;
  files?: string[];
};
export type Attachment = { path: string; at: string; size?: number; stored?: string; reason?: string; local?: string };
export type Page = { key: string; when: string; more: boolean; cursor?: string; full: boolean };
export interface Delta {
  channel?: string;
  session: string;
  messages: Message[];
  threads: Obj[];
  pages: Page[];
  total?: number;
  files: Attachment[];
  checklists: Record<string, string>;
  warnings: string[];
  cursor: Cursor;
}
const allowed = new Set([
  'read_thread',
  'read_project_chat',
  'list_threads',
  'read_messages_by_id',
  'read_project_file',
  'list_project_files',
  'list_project_artifacts',
  'post_message',
  'edit_message',
  'update_progress_checklist',
  'rename_thread',
  'set_thread_resolved',
]);
const text = (value: any): string =>
  typeof value === 'string'
    ? value
    : Array.isArray(value)
      ? value.map((x) => (x?.type === 'text' && typeof x.text === 'string' ? x.text : '')).join('')
      : '';
const decode = (s: string) =>
  s
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&apos;|&#39;/g, "'")
    .replace(/&amp;/g, '&');
const attr = (s: string, key: string) => new RegExp('(?:^|\\s)' + key + '="([^"]*)"').exec(s)?.[1];
const idOf = (s: any) =>
  typeof s === 'string' && /^[A-Za-z0-9_:-]{1,190}$/.test(s) && !Object.hasOwn(Object.prototype, s) ? s : undefined;
function message(d: Delta, m: Message) {
  if (!idOf(m.id) || (!m.body.trim() && !m.files?.length)) return;
  d.messages.push({ ...m, author: redact(m.author), body: redact(m.body.trim()) });
}
const relayChannel = (input: string) =>
  /^\s*<(?:relay|wake)(?:\s[^>]*)?>\s*<project(?:\s[^>]*)?\sid="(chan_[\w-]{1,120})"[^>]*>/.exec(input)?.[1];
function relay(d: Delta, input: string, at: string, uuid: string) {
  if (!/^\s*<(?:relay|wake)(?:\s|>)/.test(input)) return;
  const project = relayChannel(input);
  if (project) {
    if (d.channel && d.channel !== project)
      throw Error('More than one Claude Project in a transcript. No data imported.');
    d.channel = project;
  }
  for (const hit of input.matchAll(/<(message|cited)\s([^>]*)>([\s\S]*?)<\/\1>/g)) {
    const attributes = hit[2]!,
      id = attr(attributes, 'id');
    if (!id) continue;
    const author = attr(attributes, 'from') || attr(attributes, 'author') || 'unknown';
    message(d, {
      id,
      author: author === 'human' ? 'user' : author,
      body: decode(hit[3]!),
      observed: at,
      at: attr(attributes, 'at') || attr(attributes, 'sent-at') || at,
      thread: attr(attributes, 'thread-id'),
      via: hit[1]!,
    });
  }
  let i = 0;
  for (const note of input.matchAll(/<note>([\s\S]*?)<\/note>/g)) {
    message(d, {
      id: `note-${uuid}-${i++}`,
      author: 'coordinator',
      body: decode(note[1]!),
      at,
      observed: at,
      via: 'relay',
    });
  }
}

// A message body can name any path. Accept files only in this exact session's tool-results directory.
export function toolFile(path: string, transcript: string, max: number) {
  const local = resolve(path);
  const base = join(dirname(transcript), basename(transcript, '.jsonl'), 'tool-results');
  if (dirname(local) !== base || !existsSync(local)) return;
  const stat = lstatSync(local);
  if (
    !stat.isFile() ||
    stat.nlink !== 1 ||
    stat.size > max ||
    !inside(realpathSync(dirname(transcript)), realpathSync(local)) ||
    realpathSync(local) !== local
  )
    return;
  return local;
}
function envelope(raw: string): Obj | undefined {
  const body = raw
    .replace(/^[\s\S]*?<child-session-output\b[^>]*>\s*/, '')
    .replace(/\s*<\/child-session-output\b[^>]*>[\s\S]*$/, '');
  const start = body.indexOf('{'),
    stop = body.lastIndexOf('}');
  if (start < 0 || stop < start) return;
  try {
    return JSON.parse(body.slice(start, stop + 1));
  } catch {
    return;
  }
}
function result(d: Delta, call: Call, raw: string, transcript: string, toolId: string) {
  const { op, args, at } = call;
  // Recent desktop builds summarize oversized MCP responses in plain text and add a period after the filename.
  if (!raw.includes('<child-session-output') && /(?:saved to|stored in|saved at)/i.test(raw)) {
    const prefix = join(dirname(transcript), d.session, 'tool-results', 'mcp-hearthbot-' + op + '-');
    const start = raw.indexOf(prefix);
    if (start >= 0) {
      const suffix = /^[a-zA-Z0-9_-]{8,80}\.txt(?=[."\s]|$)/.exec(raw.slice(start + prefix.length))?.[0];
      const local = suffix && toolFile(prefix + suffix, transcript, 32 * 1024 * 1024);
      if (!local) {
        d.warnings.push('Missing persisted ' + op + ' result');
        return;
      }
      const saved = readText(local, 32 * 1024 * 1024);
      if (!saved.includes('<child-session-output')) {
        d.warnings.push('Invalid persisted ' + op + ' result');
        return;
      }
      raw = saved;
    }
  }
  if (raw.startsWith('<persisted-output>')) {
    const path = /(?:saved to|stored in|saved at):?\s*(\/[^\n]+)/i.exec(raw)?.[1]?.trim();
    const local = path && toolFile(path, transcript, 32 * 1024 * 1024);
    if (!local || !basename(local).startsWith(toolId + '.')) {
      d.warnings.push('Missing persisted ' + op + ' result');
      return;
    }
    raw = readText(local, 32 * 1024 * 1024);
  }
  const obj = envelope(raw);
  if (op === 'post_message' || op === 'edit_message') {
    const id = idOf(op === 'edit_message' ? args.message_id : obj?.message_id);
    if (id)
      message(d, {
        id,
        author: 'thread',
        body: text(args.text),
        at,
        via: op,
        observed: at,
        thread: idOf(obj?.thread_id),
      });
    else d.warnings.push('A posted message had no message ID');
    return;
  }
  if (op === 'update_progress_checklist') {
    d.checklists[d.session] = redact(text(args.text));
    return;
  }
  if (op === 'read_project_file') {
    const path = String(args.path ?? '')
      .replace(/^\/mnt\/project-files\//, '')
      .replace(/^\/+/, '');
    if (!path) return;
    let local: string | undefined;
    const prefix = join(dirname(transcript), d.session, 'tool-results') + '/';
    for (const row of raw.split('\n')) {
      const start = row.indexOf(prefix);
      if (start === -1) continue;
      local = toolFile(row.slice(start).split('"')[0]!.trim(), transcript, 64 * 1024 * 1024);
      if (local) break;
    }
    d.files.push({ path: redact(path), at, local, reason: local ? 'available locally' : 'no complete local copy' });
    return;
  }
  if (!obj) {
    if (!['rename_thread', 'set_thread_resolved'].includes(op))
      d.warnings.push('Unreadable or partial ' + op + ' result');
    return;
  }
  if (Array.isArray(obj.messages)) {
    for (const m of obj.messages) {
      if (!m || !idOf(m.id)) continue;
      const files = Array.isArray(m.attached_outputs)
        ? m.attached_outputs.map((f: Obj) => redact(text(f?.filename))).filter(Boolean)
        : [];
      message(d, {
        id: m.id,
        at: text(m.created_at) || at,
        observed: at,
        author: text(m.author_name) || text(m.author) || 'unknown',
        body: text(m.body),
        thread: idOf(m.thread_id || obj.thread_id || args.thread_id),
        via: op,
        summary: (op !== 'read_messages_by_id' && args.full_bodies !== true) || undefined,
        files,
      });
    }
    if (op !== 'read_messages_by_id') {
      const cursor = typeof obj.cursor === 'string' && obj.cursor.length < 4096 ? obj.cursor : undefined;
      d.pages.push({
        key: op === 'read_project_chat' ? 'project' : 'thread:' + (idOf(obj.thread_id || args.thread_id) ?? d.session),
        when: at,
        more: obj.has_more === true,
        cursor: obj.has_more === true ? cursor : undefined,
        full: args.full_bodies === true,
      });
    }
  }
  if (Array.isArray(obj.sessions)) {
    for (const s of obj.sessions)
      if (idOf(s?.thread_id)) {
        d.threads.push({
          id: s.thread_id,
          title: redact(text(s.title)),
          status: text(s.status_bucket || s.status || s.state),
          updated: text(s.last_activity_at || s.created_at) || at,
          observed: at,
        });
      }
    if (Number.isSafeInteger(obj.total)) d.total = obj.total;
  }
  for (const f of [
    ...(Array.isArray(obj.files) ? obj.files : []),
    ...(Array.isArray(obj.artifacts) ? obj.artifacts : []),
  ]) {
    const path = text(f?.path || f?.filename || f?.title)
      .replace(/^\/mnt\/project-files\//, '')
      .replace(/^\/+/, '');
    if (path)
      d.files.push({
        path: redact(path),
        at: text(f.created_at) || at,
        size: typeof f.size_bytes === 'number' ? f.size_bytes : undefined,
        reason: 'listed only',
      });
  }
}

function consume(d: Delta, row: Obj, path: string, probe: boolean) {
  // A pasted relay in an ordinary Claude chat is never proof of project membership.
  if (row.projectsSession !== true || (row.type !== 'assistant' && row.type !== 'user')) return;
  if (row.sessionId !== undefined && row.sessionId !== d.session) return;
  const at = text(row.timestamp),
    content = row.message?.content;
  if (probe) {
    if (row.type === 'user') d.channel = relayChannel(text(content));
    return;
  }
  if (row.type === 'user') relay(d, text(content), at, idOf(row.uuid) || digest(text(content)).slice(0, 20));
  if (!Array.isArray(content)) return;
  for (const block of content) {
    if (row.type === 'assistant' && block?.type === 'tool_use' && idOf(block.id)) {
      const op = /^mcp__hearthbot__(\w+)$/.exec(text(block.name))?.[1];
      if (!op || !allowed.has(op)) continue;
      const args: Obj = {};
      for (const k of ['message_id', 'thread_id', 'path', 'text', 'full_bodies']) {
        const val = block.input?.[k];
        if (typeof val === 'string') args[k] = redact(val);
        if (typeof val === 'boolean') args[k] = val;
      }
      d.cursor.pending[block.id] = { op, args, at };
    } else if (row.type === 'user' && block?.type === 'tool_result' && idOf(block.tool_use_id)) {
      const call = d.cursor.pending[block.tool_use_id];
      if (!call) continue;
      delete d.cursor.pending[block.tool_use_id];
      if (!block.is_error) result(d, call, text(block.content), path, block.tool_use_id);
      else d.warnings.push('Failed ' + call.op + ' call');
    }
  }
}

// A file can be compacted or recreated in place. Validate the previously read prefix and boundary
// before carrying pending tool calls forward into appended bytes.
function anchor(fd: number, offset: number) {
  const size = Math.min(4096, offset),
    start = Buffer.alloc(size),
    last = Buffer.alloc(size);
  const a = readSync(fd, start, 0, size, 0);
  const b = readSync(fd, last, 0, size, offset - size);
  return digest(Buffer.concat([start.subarray(0, a), last.subarray(0, b)]));
}

export function scanLog(input: string, previous?: Cursor, probeBytes?: number): Delta {
  const path = realpathSync(input),
    s = lstatSync(path);
  if (!s.isFile() || s.nlink !== 1 || !path.endsWith('.jsonl')) throw Error('Expected a local .jsonl transcript.');
  const session = idOf(basename(path, '.jsonl'));
  if (!session) throw Error('Invalid transcript filename.');
  const identity = `${s.dev}:${s.ino}:${s.birthtimeMs}`;
  const cursor: Cursor =
    previous && previous.identity === identity && previous.offset <= s.size
      ? structuredClone(previous)
      : { offset: 0, identity, pending: {} };
  const d: Delta = {
    channel: cursor.channel,
    session,
    messages: [],
    threads: [],
    pages: [],
    files: [],
    checklists: {},
    warnings: [],
    cursor,
  };
  const end = Math.min(probeBytes ?? s.size, s.size);
  const fd = openSync(path, 'r');
  try {
    if (cursor.offset && cursor.anchor !== anchor(fd, cursor.offset)) {
      cursor.offset = 0;
      cursor.pending = {};
      delete cursor.channel;
      delete d.channel;
    }
    let pos = cursor.offset,
      carry: Buffer = Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(Math.min(end, 1024 * 1024));
    while (pos < end) {
      const size = readSync(fd, buf, 0, Math.min(end - pos, buf.length), pos);
      if (!size) break;
      pos += size;
      const chunk = Buffer.concat([carry, buf.subarray(0, size)]);
      let start = 0,
        eol: number;
      while ((eol = chunk.indexOf(10, start)) !== -1) {
        const row = chunk.subarray(start, eol);
        start = eol + 1;
        if (probeBytes !== undefined && !row.includes('<project')) continue;
        if (
          !row.includes('__hearthbot__') &&
          !row.includes('<relay') &&
          !row.includes('<wake') &&
          !(row.includes('tool_result') && Object.keys(cursor.pending).length)
        )
          continue;
        let parsed: Obj;
        try {
          parsed = JSON.parse(row.toString());
        } catch {
          d.warnings.push('Invalid transcript row');
          continue;
        }
        consume(d, parsed, path, probeBytes !== undefined);
        if (probeBytes !== undefined && d.channel) return d;
      }
      carry = chunk.subarray(start);
      if (carry.length > 64 * 1024 * 1024) throw Error('Transcript entry larger than 64 MiB.');
      cursor.offset = pos - carry.length; // leave a partial line for the next checkpoint
    }
    if (probeBytes === undefined) cursor.anchor = anchor(fd, cursor.offset);
  } finally {
    closeSync(fd);
  }
  cursor.channel = d.channel;
  return d;
}

export function findChannel(file: string, limit = Infinity) {
  return scanLog(file, undefined, limit).channel;
}
