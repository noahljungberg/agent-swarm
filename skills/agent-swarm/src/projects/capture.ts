import { existsSync, lstatSync, readFileSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, extname, join, resolve } from 'node:path';
import {
  type Attachment,
  type Cursor,
  type Delta,
  type Message,
  type Page,
  findChannel,
  scanLog,
} from './claude-log.ts';
import { type Changes, activity } from './notes.ts';
import { setupHooks } from './hooks.ts';
import {
  Project,
  atomic,
  authorize,
  channel,
  channels,
  digest,
  inside,
  json,
  projects,
  readText,
  redact,
  stamp,
  writerID,
} from './storage.ts';

type Thread = { id: string; title: string; status: string; observed: string; updated: string };
interface Index {
  sessions: string[];
  threads: Thread[];
  total?: number;
  pages: Record<string, Page>;
  checklists: Record<string, string>;
  warnings: string[];
  files: Attachment[];
  count: number;
  parts?: number;
}
const empty = (): Index => ({
  sessions: [],
  threads: [],
  pages: {},
  checklists: {},
  warnings: [],
  files: [],
  count: 0,
});
export function portableIndex(data: Buffer) {
  const index = JSON.parse(data.toString()) as Index;
  for (const id of index.sessions) {
    const label = 'archived-' + digest(id).slice(0, 16);
    if (Object.hasOwn(index.checklists, id)) {
      index.checklists[label] = index.checklists[id]!;
      delete index.checklists[id];
    }
    // A thread read without a thread ID uses the local session as its page key.
    const page = index.pages['thread:' + id];
    if (page) {
      page.key = 'thread:' + label;
      index.pages[page.key] = page;
      delete index.pages['thread:' + id];
    }
  }
  index.sessions = [];
  return Buffer.from(json(index));
}
const claudeDir = () => resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), '.claude'), 'projects');
const desktopDir = () =>
  resolve(
    process.env.SWARM_CLAUDE_SESSIONS || join(homedir(), 'Library/Application Support/Claude/claude-code-sessions')
  );
const entries = (root: string) => (existsSync(root) ? readdirSync(root, { withFileTypes: true }) : []);
const dirs = (root: string) =>
  entries(root)
    .filter((d) => d.isDirectory())
    .map((d) => join(root, d.name));
const plain = (path: string) => lstatSync(path, { throwIfNoEntry: false })?.isFile();
const uuid = /^[a-f0-9-]{36}$/i;
export function localSources() {
  const local = new Map<string, { at: number; title: string }>();
  for (const org of dirs(desktopDir()).flatMap(dirs)) {
    for (const file of entries(org)) {
      if (!file.isFile() || !/^local_[\w-]+\.json$/.test(file.name)) continue;
      try {
        const data = JSON.parse(readText(join(org, file.name)));
        if (!data.remoteControlSpawn?.projectThreadChild || !uuid.test(data.cliSessionId)) continue;
        const id = String(data.cliSessionId),
          at = Number(data.lastActivityAt) || 0;
        if (at >= (local.get(id)?.at ?? 0)) local.set(id, { at, title: redact(String(data.title || 'Untitled')) });
      } catch {
        /* stale or partially written desktop index */
      }
    }
  }
  const sources: { channel: string; session: string; title: string; file: string; at: number }[] = [];
  for (const dir of dirs(claudeDir()))
    for (const [session, meta] of local) {
      const file = join(dir, session + '.jsonl');
      if (!plain(file)) continue;
      const source = findChannel(file);
      if (source) sources.push({ channel: source, session, file, ...meta });
    }
  return sources.sort((a, b) => b.at - a.at);
}
export function localSession(session?: string) {
  if (!session || !uuid.test(session))
    throw Error('Run inside a local Claude Project thread or supply its session ID.');
  const found = dirs(claudeDir())
    .map((dir) => join(dir, session + '.jsonl'))
    .filter(plain);
  if (found.length !== 1) throw Error('Cannot identify one local Claude Code transcript for this session.');
  return found[0]!;
}
function verifiedChannel(file: string) {
  const c = findChannel(file);
  if (!c) throw Error('This session has no verified local Claude Project marker yet.');
  return channel(c);
}
export function currentChannel() {
  return verifiedChannel(localSession(process.env.CLAUDE_CODE_SESSION_ID));
}
export function connect(
  p: Project,
  opts: { writer?: string; owner?: string; title?: string; follow?: boolean; preview?: boolean }
) {
  const file = localSession(process.env.CLAUDE_CODE_SESSION_ID),
    source = verifiedChannel(file);
  p.checkChannel(source);
  const existing = existsSync(p.dir);
  if (existing) {
    const m = p.meta();
    authorize(m, opts.writer);
    if (m.channel && !channels(m).includes(source))
      throw Error(
        `Different Claude Project. Run link ${p.name} ${source} to share this notebook, or use the handoff flow to move it.`
      );
    if (opts.owner && m.owner !== opts.owner) throw Error('Owner mismatch. Use the handoff flow.');
  }
  if (opts.preview) {
    const d = scanLog(file);
    return {
      preview: true,
      id: p.name,
      existing,
      channel: source,
      messages: new Set(d.messages.map((m) => m.id)).size,
      filesReferenced: new Set(d.files.map((f) => f.path)).size,
      wouldInstallHooks: !!opts.follow,
      warnings: [...new Set(d.warnings)],
    };
  }
  const created = !existing ? p.init(opts.title ?? p.name, opts.owner, source) : undefined;
  if (existing && !p.meta().channel) link(p, opts.writer, source);
  const writer = created?.writer ?? opts.writer;
  const checkpoint = capture(p, { writer, transcript: file });
  const hooks = opts.follow ? setupHooks('install') : setupHooks('status');
  if (opts.follow)
    p.transaction(writer, (meta) => {
      if (meta.follow) return;
      meta.follow = true;
      p.save({ 'project.json': json(meta) }, 'Follow linked Claude Projects');
      checkpoint.revision = p.head;
    });
  return { id: p.name, created: !!created, writer: writerID(p.meta()), path: p.dir, checkpoint, hooks };
}
export function link(p: Project, writer: string | undefined, id: string) {
  return p.transaction(writer, (meta) => {
    p.withChannels([id], () => {
      if (channels(meta).includes(id)) return;
      if (meta.channel) meta.linked = [...(meta.linked ?? []), id];
      else meta.channel = id;
      p.save({ 'project.json': json(meta) }, 'Link Claude Project');
    });
    return { channel: meta.channel, linked: meta.linked, revision: p.head };
  });
}
function applyMessage(messages: Map<string, Message>, m: Message) {
  const old = messages.get(m.id);
  if (!old) {
    messages.set(m.id, m);
    return;
  }
  if (m.summary && !old.summary) return;
  // An old citation of an edited message must never undo the edit.
  if (old.via === 'edit_message' && (m.via === 'cited' || m.via === 'message' || old.observed >= m.observed)) return;
  if (old.observed > m.observed && m.via !== 'edit_message' && !(old.summary && !m.summary)) return;
  if (m.via === 'edit_message') {
    if (old.via === 'edit_message' && old.observed > m.observed) return;
    messages.set(m.id, { ...old, body: m.body, via: m.via, observed: m.observed, summary: undefined });
  } else if (old.summary !== m.summary || old.body !== m.body || m.files?.length || (m.thread && !old.thread)) {
    if (m.via === 'cited' && old.body.length >= m.body.length) return;
    messages.set(m.id, {
      ...m,
      at: old.via === 'edit_message' ? old.at : m.at,
      thread: m.thread || old.thread,
      files: m.files?.length ? m.files : old.files,
    });
  }
}
function merge(index: Index, messages: Map<string, Message>, deltas: Delta[], changes: Changes, assets: boolean) {
  const threads = new Map(index.threads.map((t) => [t.id, t])),
    files = new Map(index.files.map((f) => [f.path, f]));
  let bytes = 0;
  for (const d of deltas) {
    if (!index.sessions.includes(d.session)) index.sessions.push(d.session);
    if (d.total !== undefined) index.total = d.total;
    for (const m of d.messages) applyMessage(messages, m);
    for (const t of d.threads) if ((threads.get(t.id)?.observed ?? '') <= t.observed) threads.set(t.id, t as Thread);
    for (const page of d.pages) if ((index.pages[page.key]?.when ?? '') <= page.when) index.pages[page.key] = page;
    Object.assign(index.checklists, d.checklists);
    index.warnings.push(...d.warnings);
    for (const ref of d.files) {
      const { local, ...entry } = ref;
      const previous = files.get(ref.path);
      if (previous && (previous.at > entry.at || (entry.reason === 'listed only' && previous.reason !== 'listed only')))
        continue;
      if (previous?.stored && entry.at === previous.at) continue;
      if (assets && local) {
        const size = lstatSync(local).size;
        if (bytes + size > 256 * 1024 * 1024) {
          entry.reason = 'capture size limit';
        } else {
          bytes += size;
          const data = readFileSync(local);
          const extension = extname(entry.path);
          const file = 'artifacts/' + digest(data) + (/^\.[a-zA-Z0-9]{1,10}$/.test(extension) ? extension : '');
          changes[file] = data;
          entry.stored = file;
          entry.size = data.length;
          delete entry.reason;
        }
      }
      files.set(entry.path, entry);
    }
  }
  index.count = messages.size;
  index.sessions.sort();
  index.threads = [...threads.values()].sort((a, b) => a.id.localeCompare(b.id));
  index.files = [...files.values()].sort((a, b) => a.path.localeCompare(b.path));
  index.warnings = [...new Set(index.warnings)].slice(-30);
}
function report(source: string, index: Index) {
  const pages = Object.values(index.pages);
  return {
    channel: source,
    localTranscripts: index.sessions.length,
    messages: index.count,
    threadsListed: index.threads.length,
    reportedThreadTotal: index.total,
    projectChatObserved: !!index.pages.project,
    threadsWithoutRead: index.threads.filter((t) => !index.pages['thread:' + t.id]).map((t) => t.id),
    summaryOnlyPages: pages.filter((x) => !x.full).map((p) => p.key),
    morePages: pages.filter((x) => x.more).map((p) => ({ source: p.key, cursor: p.cursor })),
    filesReferenced: index.files.length,
    filesSaved: index.files.filter((f) => f.stored).length,
    warnings: index.warnings,
    coverage: 'Observed Project messages and tool results only. Cloud history, memory and files may be incomplete.',
  };
}
export function coverage(p: Project) {
  const [first, ...rest] = channels(p.meta()).map((source) =>
    report(source, p.get<Index>('conversations/' + source + '/index.json', empty()))
  );
  if (!first) return { coverage: 'No Claude Project linked.' };
  return rest.length ? { ...first, linked: rest } : first;
}
export function messageFiles(parts = 1) {
  if (!Number.isSafeInteger(parts) || parts < 1 || parts > 20000) throw Error('Invalid archive segment count.');
  return Array.from({ length: parts }, (_, i) =>
    i ? 'messages-' + String(i).padStart(5, '0') + '.jsonl' : 'messages.jsonl'
  );
}
// Keep closed segments byte-for-byte unchanged on append. Git can then reuse their blobs.
function segments(ordered: Message[]) {
  const parts: string[] = [];
  let current = '',
    size = 0;
  for (const msg of ordered) {
    const row = JSON.stringify(msg) + '\n';
    const bytes = Buffer.byteLength(row);
    if (current && size + bytes > 256 * 1024) {
      parts.push(current);
      current = '';
      size = 0;
    }
    current += row;
    size += bytes;
  }
  parts.push(current);
  return parts;
}
export interface CaptureOptions {
  writer?: string;
  transcript?: string;
  assets?: boolean;
  dryRun?: boolean;
  rescan?: boolean;
}
function localPaths(p: Project, source: string, local: ReturnType<typeof localSources>) {
  const paths = local.filter((x) => x.channel === source).map((x) => x.file);
  // Remote Control threads started from a terminal may have no desktop index entry.
  const known = p.get<Index>('conversations/' + source + '/index.json', empty()).sessions;
  for (const id of known) {
    if (paths.some((f) => basename(f, '.jsonl') === id)) continue;
    try {
      paths.push(localSession(id));
    } catch {
      /* archived or offline */
    }
  }
  return paths;
}
export function capture(p: Project, opts: CaptureOptions = {}) {
  const sources = channels(p.meta());
  if (!sources.length) throw Error('Bind a Claude Project ID first with link. Use sources to see local threads.');
  if (opts.transcript) {
    const found = findChannel(opts.transcript);
    if (!found || !sources.includes(found))
      throw Error('Transcript does not match the linked Claude Project. Nothing imported.');
    return checkpoint(p, found, [opts.transcript], opts);
  }
  const local = localSources();
  const [first, ...rest] = sources
    .map((source) => ({ source, paths: localPaths(p, source, local) }))
    .filter((x) => x.paths.length)
    .map((x) => checkpoint(p, x.source, x.paths, opts));
  if (!first)
    throw Error('No matching local threads. Ask the Claude Project to work in a local folder, then retry.');
  return rest.length ? { ...first, revision: rest.at(-1)!.revision, linked: rest } : first;
}
function checkpoint(p: Project, source: string, paths: string[], opts: CaptureOptions) {
  const base = 'conversations/' + source + '/';
  return p.lock(() => {
    p.recover();
    const meta = p.meta();
    if (!channels(meta).includes(source)) throw Error('The active channel changed during capture.');
    if (!opts.dryRun) authorize(meta, opts.writer);
    const index = p.get<Index>(base + 'index.json', empty());
    const changes: Changes = {},
      cursors = new Map<string, Cursor>(),
      deltas: Delta[] = [];
    for (const path of paths) {
      const full = realpathSync(path);
      const cache = join(p.live, 'cursors', digest(source + full) + '.json');
      const prev: Cursor | undefined =
        !opts.rescan && !opts.assets && existsSync(cache) ? JSON.parse(readText(cache)) : undefined;
      const delta = scanLog(full, prev);
      if (delta.channel !== source)
        throw Error('Transcript does not match the linked Claude Project. Nothing imported.');
      if (
        prev?.offset === delta.cursor.offset &&
        prev.identity === delta.cursor.identity &&
        prev.anchor === delta.cursor.anchor
      )
        continue;
      deltas.push(delta);
      cursors.set(cache, delta.cursor);
    }
    if (!deltas.length) return { ...report(source, index), added: 0, revision: p.head };
    const messages = new Map<string, Message>();
    const oldFiles = messageFiles(index.parts);
    const oldHashes: string[] = [];
    for (const part of oldFiles) {
      const content = p.read(base + part);
      oldHashes.push(digest(content));
      for (const line of content.split('\n'))
        if (line) {
          const m = JSON.parse(line) as Message;
          messages.set(m.id, m);
        }
    }
    if (messages.size !== index.count)
      throw Error('Incomplete archive. Restore missing message segments before capture.');
    const before = index.count;
    merge(index, messages, deltas, changes, !!opts.assets && !opts.dryRun);
    const ordered = [...messages.values()].sort((a, b) => a.at.localeCompare(b.at) || a.id.localeCompare(b.id));
    const parts = segments(ordered);
    index.parts = parts.length;
    const names = messageFiles(Math.max(parts.length, oldFiles.length));
    for (const [i, name] of names.entries()) {
      const data = parts[i] ?? '';
      if (oldHashes[i] !== digest(data) || !existsSync(join(p.dir, base, name))) changes[base + name] = data;
    }
    if (!opts.dryRun) {
      if (json(index) !== p.read(base + 'index.json') || Object.keys(changes).length) {
        changes[base + 'index.json'] = json(index);
        activity(p, changes, `Claude checkpoint · ${messages.size} messages, ${index.files.length} file references`);
        p.save(changes, 'Checkpoint Claude Project');
      }
      for (const [cache, cursor] of cursors) atomic(cache, json(cursor));
      const error = join(p.live, 'capture-error.json');
      if (existsSync(error)) unlinkSync(error);
    }
    return { ...report(source, index), added: messages.size - before, revision: p.head, dryRun: !!opts.dryRun };
  });
}

// A hook runs only for transcripts from Claude's own local projects directory. A missing link is a no-op.
export function hook(event: Record<string, unknown>) {
  if (process.env.SWARM_CHILD || !['Stop', 'PostToolUse', 'SessionEnd'].includes(String(event.hook_event_name))) return;
  if (typeof event.transcript_path !== 'string' || typeof event.session_id !== 'string' || !uuid.test(event.session_id))
    return;
  const path = event.transcript_path;
  if (
    !plain(path) ||
    basename(path) !== event.session_id + '.jsonl' ||
    !existsSync(claudeDir()) ||
    !inside(realpathSync(claudeDir()), realpathSync(path))
  )
    return;
  const enrolled = projects().flatMap((name) => {
    const p = new Project(name);
    const meta = p.meta();
    return meta.follow === true && meta.channel && !meta.transfer && !existsSync(join(p.live, 'home.json'))
      ? [{ p, meta }]
      : [];
  });
  if (!enrolled.length) return;
  const ch = findChannel(path, 64 * 1024);
  if (!ch) return;
  const live = enrolled.filter(({ meta }) => channels(meta).includes(ch));
  if (live.length !== 1) return;
  const { p, meta } = live[0]!;
  try {
    checkpoint(p, ch, [path], { writer: writerID(meta) });
  } catch (err) {
    atomic(join(p.live, 'capture-error.json'), json({ at: stamp(), error: redact((err as Error).message) }));
  }
}
