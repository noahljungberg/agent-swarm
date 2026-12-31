// One named responsibility owns one native provider thread. Only the roster and turn IDs travel with a project.
import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { active, activityOf, record, waitFor, worker } from './lifecycle.ts';
import { activity, type Changes } from './notes.ts';
import { check, engines, normalize, validateEngine, type Control, type Engine } from './providers.ts';
import { checkHandle, type Placement } from './fleet.ts';
import type { Run, RunOptions } from './runs.ts';
import { Project, atomic, folder, json, key, readText, redact, safePath, writerID } from './storage.ts';

interface Chat extends Engine {
  name: string;
  owns: string;
  root: string;
  latest: string;
  lastSuccess?: string;
  turns: number;
  writer: string;
  updated: string;
  detached?: boolean;
}
interface Roster {
  limit: number;
  chats: Chat[];
}
const file = 'chats.json';
const runID = (value: string) => worker(value) || /^r-[a-f0-9]{16}$/.test(value);
const message =
  'Use --restart to open a replacement. For continuity, select an approved result with --mode relay --from W.';
function capacity(n: number) {
  if (!Number.isSafeInteger(n) || n < 1 || n > 64) throw Error('Use a chat limit between 1 and 64.');
  return n;
}
export function responsibility(text: string) {
  if (
    typeof text !== 'string' ||
    !text.trim() ||
    text.length > 300 ||
    /[\x00-\x1f\x7f]/.test(text) ||
    redact(text) !== text
  )
    throw Error('Use a short, single-line responsibility without credentials.');
  return text.trim();
}
function validate(r: Roster) {
  if (!r || !Array.isArray(r.chats) || r.chats.length > capacity(r.limit)) throw Error('Invalid project chat roster.');
  const names = new Set<string>(),
    roots = new Set<string>();
  for (const c of r.chats) {
    if (
      !c ||
      names.has(key(c.name, 'chat')) ||
      runID(c.name) ||
      roots.has(c.root) ||
      typeof c.root !== 'string' ||
      typeof c.latest !== 'string' ||
      !worker(c.root) ||
      !worker(c.latest) ||
      (c.lastSuccess !== undefined && (typeof c.lastSuccess !== 'string' || !worker(c.lastSuccess))) ||
      !Number.isSafeInteger(c.turns) ||
      c.turns < 1 ||
      !engines.includes(c.engine) ||
      typeof c.writer !== 'string' ||
      !/^[a-z0-9][a-z0-9_-]{0,62}@[1-9]\d*$/.test(c.writer) ||
      typeof c.updated !== 'string' ||
      !Number.isFinite(Date.parse(c.updated)) ||
      (c.model !== undefined && typeof c.model !== 'string') ||
      (c.effort !== undefined && typeof c.effort !== 'string')
    )
      throw Error('Invalid project chat entry.');
    responsibility(c.owns);
    validateEngine(c);
    names.add(c.name);
    roots.add(c.root);
  }
  return r;
}
function load(p: Project) {
  return validate(p.get<Roster>(file, { limit: 4, chats: [] }));
}
export function detachImportedChats(files: Changes) {
  if (!files[file]) return;
  const r = validate(JSON.parse(String(files[file])));
  for (const c of r.chats) {
    for (const id of new Set([c.root, c.latest, c.lastSuccess].filter((x): x is string => !!x))) {
      const turn = JSON.parse(String(files[record(id)])) as Run;
      if (
        turn.chat !== c.name ||
        turn.chatRoot !== c.root ||
        turn.writer !== c.writer ||
        turn.engine !== c.engine ||
        (id === c.lastSuccess && turn.status !== 'succeeded')
      )
        throw Error('Chat history does not match the snapshot.');
    }
    c.detached = true;
  }
  files[file] = json(r);
}

// The runtime handle never enters the Git history, CLI responses or exported snapshots.
const handleFile = (p: Project, root: string) => safePath(p.live, 'chat-sessions/' + key(root) + '.json');
const workspace = (p: Project, root: string) => safePath(p.live, 'workspaces/' + key(root));
function handle(p: Project, c: Chat, expected: string) {
  const local = handleFile(p, c.root);
  const dir = workspace(p, c.root);
  if (!existsSync(local) || !lstatSync(dir, { throwIfNoEntry: false })?.isDirectory())
    throw Error('The saved chat or workspace is unavailable. ' + message);
  const h = JSON.parse(readText(local, 4096));
  if (
    h.last !== expected ||
    h.writer !== c.writer ||
    h.engine !== c.engine ||
    h.tools !== c.tools ||
    typeof h.id !== 'string' ||
    !/^[a-zA-Z0-9][a-zA-Z0-9_-]{1,180}$/.test(h.id)
  )
    throw Error('The saved chat does not match its last successful turn. ' + message);
  checkHandle(p, expected, h.id, h.remote);
  return { id: h.id as string, workspace: realpathSync(dir), remote: h.remote as Placement | undefined };
}
function usable(p: Project, c: Chat, expected = c.latest) {
  try {
    handle(p, c, expected);
    return true;
  } catch {
    return false;
  }
}
export function currentChat(p: Project, run: Run) {
  const c = load(p).chats.find((x) => x.name === run.chat);
  return (
    !!c && !c.detached && c.latest === run.id && c.root === run.chatRoot && c.writer === run.writer && usable(p, c)
  );
}

// Caller holds the short project lock. Never read or concatenate conversation bodies to route a task.
export function roster(p: Project, running = active(p)) {
  const r = load(p),
    m = p.meta();
  return {
    limit: r.limit,
    remaining: r.limit - r.chats.length,
    chats: r.chats.map((c) => {
      const pending = running.filter((a) => a.chat === c.name);
      const latest = activityOf<Run>(p, c.latest);
      let state = 'needs-restart';
      if (m.transfer) state = 'frozen';
      else if (!c.detached && c.writer === writerID(m)) {
        if (pending.some((a) => a.state === 'interrupted')) state = 'interrupted';
        else if (pending.length) state = 'busy';
        else if (latest.status === 'succeeded' && usable(p, c)) state = 'ready';
        else if (c.lastSuccess && usable(p, c, c.lastSuccess)) state = 'needs-review';
      }
      const { name, owns, engine, model, effort, tools, turns, updated } = c;
      return {
        name,
        owns,
        engine,
        model,
        effort,
        tools,
        turns,
        updated,
        state,
        host: latest.host,
        pending: pending.length,
        latest: c.latest,
        lastSuccess: c.lastSuccess,
        status: latest.status,
      };
    }),
  };
}
export function chats(p: Project) {
  return p.lock(() => {
    p.recover();
    return roster(p);
  });
}
function edit(p: Project, writer: string | undefined, change: (r: Roster) => string) {
  return p.transaction(writer, () => {
    const r = load(p),
      summary = change(r);
    const changes: Changes = { [file]: json(r) };
    activity(p, changes, summary);
    p.save(changes, summary);
    return roster(p);
  });
}
export function setLimit(p: Project, writer: string | undefined, n: number) {
  return edit(p, writer, (r) => {
    if (capacity(n) < r.chats.length) throw Error('Retire a chat first. No in-use slot is dropped automatically.');
    r.limit = n;
    return 'Set project chat limit to ' + n;
  });
}
function requireIdle(p: Project, name: string) {
  if (active(p).some((a) => a.chat === name)) throw Error('Wait for or stop all turns in ' + name + ' first.');
}
export function retire(p: Project, writer: string | undefined, name: string) {
  key(name, 'chat');
  return edit(p, writer, (r) => {
    const index = r.chats.findIndex((c) => c.name === name);
    if (index < 0) throw Error('Unknown chat ' + name + '.');
    requireIdle(p, name);
    r.chats.splice(index, 1);
    return 'Retire chat ' + name + ' and keep its recorded work';
  });
}

function latest(p: Project, name: string) {
  key(name, 'chat or run ID');
  const c = load(p).chats.find((x) => x.name === name);
  if (!c) throw Error('There is no chat named ' + name + ' in this project.');
  return c.latest;
}
// Resolve a name once. A later enqueue must not move an in-progress wait to another turn.
export function resolveTurn(p: Project, value: string) {
  if (runID(value)) return value;
  return p.lock(() => {
    p.recover();
    return latest(p, value);
  });
}
export function reportID(p: Project, source: string) {
  key(source, 'source chat or worker ID');
  if (worker(source)) return source;
  const id = latest(p, source);
  if (activityOf(p, id).status !== 'succeeded')
    throw Error('The peer has no completed latest answer. Wait or choose a successful worker ID explicitly.');
  return id;
}

// Use stable names, never a heuristic or a second model call. The host chooses the owner from the compact roster.
export function route(p: Project, writer: string, o: RunOptions) {
  if (o.chat === undefined) {
    if (o.owns !== undefined || o.restart || o.recover || o.include !== undefined)
      throw Error('Specify a named chat to set its responsibility, include a result, recover or restart.');
    return;
  }
  if (o.role || o.parent) throw Error('Research and memory workers are independent of project chats.');
  const name = key(o.chat, 'chat'),
    book = load(p);
  if (runID(name)) throw Error('Choose a chat name distinct from a run ID.');
  const existing = book.chats.find((c) => c.name === name);
  if (o.recover && (!existing || o.restart))
    throw Error('Use --recover alone on an existing chat after a failed turn.');
  if (!existing && o.restart) throw Error('There is no chat named ' + name + ' to restart.');
  if (!existing && book.chats.length >= book.limit)
    throw Error(
      `Project chat limit (${book.limit}) reached. Reuse ${book.chats.map((c) => c.name).join(', ')}, retire a chat or change the limit with chats ${p.name} --set-limit N.`
    );
  const owns = responsibility(o.owns ?? existing?.owns ?? name);
  const model = o.model?.trim().replace(/^(?:gpt[- ]?)?(\d+(?:\.\d+)?)[ -]astra$/i, 'gpt-$1-astra');
  const requested = o.engine ?? (model && /^gpt-\d+(?:\.\d+)?-astra$/.test(model) ? 'codex' : undefined);
  if (!existing && !requested)
    throw Error('For a new chat specify --engine or an Astra model. Check chats ' + p.name + ' for an existing owner.');
  const engine = normalize(requested ?? existing!.engine);
  if (!engines.includes(engine)) throw Error('Named chats need a native conversation. Use claude, codex, agy or grok.');
  if (model && /^gpt-\d+(?:\.\d+)?-astra$/.test(model) && engine !== 'codex')
    throw Error('Astra uses the Codex engine.');
  const same = existing?.engine === engine ? existing : undefined;
  const options = {
    ...o,
    engine,
    model: model ?? same?.model,
    effort: o.effort ?? same?.effort,
    tools: o.tools ?? (same && !same.detached && same.writer === writer ? same.tools : 'none'),
  };
  const prior = o.restart ? undefined : existing;
  if (prior) {
    if (prior.detached || prior.writer !== writer)
      throw Error('This chat belongs to another device or writer. ' + message);
    if (
      !same ||
      options.model !== prior.model ||
      options.effort !== prior.effort ||
      options.tools !== prior.tools ||
      owns !== prior.owns
    )
      throw Error(
        'This chat already has a different provider, model, effort, tool scope or responsibility. Reuse its settings or explicitly --restart.'
      );
    if (o.mode !== undefined || o.from !== undefined || o.at !== undefined)
      throw Error(
        'An existing chat resumes automatically. Omit the context mode or use run without a chat for independent work.'
      );
    const prev = activityOf<Run>(p, prior.latest);
    if (prev.chatRoot !== prior.root || prev.writer !== writer || prev.chat !== name)
      throw Error('Mismatched chat history.');
    options.mode = 'continue';
    options.from = prior.latest;
    if (o.recover) {
      requireIdle(p, name);
      if (prev.status === 'succeeded' || !prior.lastSuccess)
        throw Error('Recover requires a failed turn after a successful one.');
      handle(p, prior, prior.lastSuccess);
      options.from = prior.lastSuccess;
    } else if (prev.status === 'succeeded') handle(p, prior, prior.latest);
    else if (prev.status !== 'running') {
      const help = prior.lastSuccess
        ? 'Review it and use --recover with a new message to keep the same conversation, or --restart.'
        : message;
      throw Error('The last turn did not finish successfully. ' + help);
    }
  } else {
    if (existing) requireIdle(p, name);
    if (o.mode === 'continue')
      throw Error('Start a chat fresh, from shared notes or by relay. Later turns resume automatically.');
  }
  return { book, name, owns, prior, options };
}
export function reserve(plan: NonNullable<ReturnType<typeof route>>, run: Run) {
  const { book, prior, name, owns } = plan;
  run.chat = name;
  run.chatRoot = prior?.root ?? run.id;
  run.turn = (prior?.turns ?? 0) + 1;
  const entry: Chat = {
    name,
    owns,
    root: run.chatRoot,
    latest: run.id,
    lastSuccess: prior?.lastSuccess,
    turns: run.turn,
    updated: run.created,
    writer: run.writer,
    engine: run.engine,
    model: run.model,
    effort: run.effort,
    tools: run.tools,
  };
  const i = book.chats.findIndex((c) => c.name === name);
  if (i === -1) book.chats.push(entry);
  else book.chats[i] = entry;
  return { [file]: json(book) };
}
export async function openChat(p: Project, run: Run, control: Control) {
  if (run.mode === 'continue') {
    const previous = await waitFor(p, run.from!, 0, control);
    check(control);
    if (previous.status !== 'succeeded')
      throw Error('Skipped because the preceding turn ' + previous.id + ' did not succeed. No new chat was created.');
  }
  const c = load(p).chats.find((x) => x.name === run.chat);
  if (
    !c ||
    c.detached ||
    c.writer !== run.writer ||
    c.root !== run.chatRoot ||
    c.engine !== run.engine ||
    c.tools !== run.tools
  )
    throw Error('The chat is no longer available to this worker.');
  if (run.mode === 'continue') return handle(p, c, run.from!);
  if (c.root !== run.id) throw Error('Expected the first turn of this chat.');
  return { id: undefined, workspace: realpathSync(folder(workspace(p, c.root))), remote: undefined };
}
// Called inside finish's transaction. Other turns may already be queued behind this one.
export function saveChat(p: Project, run: Run, id: string, changes: Changes, remote?: Placement) {
  const book = load(p);
  const c = book.chats.find((x) => x.name === run.chat);
  if (!c || c.root !== run.chatRoot || c.writer !== run.writer) throw Error('The active chat changed.');
  c.lastSuccess = run.id;
  changes[file] = json(book);
  atomic(
    handleFile(p, run.chatRoot!),
    json({ id, last: run.id, writer: run.writer, engine: run.engine, tools: run.tools, remote })
  );
}
