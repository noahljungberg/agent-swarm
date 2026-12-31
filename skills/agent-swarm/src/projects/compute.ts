// An SSH worker has an isolated store for this conversation, with no copy of the home notebook.
// Reuse the normal runner for timeouts, staging, cancellation and native conversation continuity.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { HOME } from '../store.ts';
import { type FileBody, type RemoteResult } from './fleet.ts';
import type { Packet } from './transport.ts';
import { activityOf, directory, dispatch, queue, record, stop, waitFor, worker } from './lifecycle.ts';
import { reserve, route } from './chats.ts';
import type { Changes } from './notes.ts';
import { engines, validateEngine, type Engine } from './providers.ts';
import { type Run } from './runs.ts';
import { Project, atomic, digest, json, key, locked, redact, safePath, stamp, writerID } from './storage.ts';

interface Order extends Engine {
  id: string;
  prompt: string;
  files: FileBody[];
  collect: string[];
  chat?: string;
  previous?: string;
  disposable: boolean;
  recover: boolean;
  until: number;
}
function validate(p: Project, o: Order) {
  if (
    !engines.includes(o.engine) ||
    typeof o.disposable !== 'boolean' ||
    typeof o.recover !== 'boolean' ||
    (o.model !== undefined && typeof o.model !== 'string') ||
    (o.effort !== undefined && typeof o.effort !== 'string')
  )
    throw Error('A worker must use a supported native provider.');
  validateEngine(o);
  if (!Number.isSafeInteger(o.until) || o.until <= Date.now() || o.until > Date.now() + 86401_000)
    throw Error('Expired or invalid worker deadline. Check both clocks.');
  if (
    typeof o.prompt !== 'string' ||
    !o.prompt.trim() ||
    o.prompt.length > 1_500_000 ||
    o.prompt.includes('\0') ||
    redact(o.prompt) !== o.prompt
  )
    throw Error('Invalid worker prompt.');
  if (
    !Array.isArray(o.collect) ||
    !Array.isArray(o.files) ||
    o.collect.length > 16 ||
    o.files.length > 33 ||
    (o.tools !== 'files' && (o.files.length || o.collect.length))
  )
    throw Error('Unexpected files for this worker.');
  if (o.previous !== undefined && (!worker(o.previous) || o.disposable || o.id === o.previous))
    throw Error('Invalid prior turn.');
  if (o.chat !== undefined) key(o.chat, 'chat');
  if (o.disposable && o.chat) throw Error('Disposable turns cannot own a conversation.');
  for (const name of o.collect) {
    if (typeof name !== 'string') throw Error('Expected output path.');
    safePath(p.live, name);
  }
  for (const f of o.files) {
    if (
      !f ||
      typeof f.path !== 'string' ||
      !/^(inputs|relay)\//.test(f.path) ||
      typeof f.body !== 'string' ||
      f.body.length > 1_500_000 ||
      redact(f.body) !== f.body
    )
      throw Error('Invalid selected input.');
    safePath(p.live, f.path);
  }
  for (const names of [o.collect, o.files.map((f) => f.path)])
    if (new Set(names.map((s) => s.toLowerCase())).size !== names.length) throw Error('Duplicate file path.');
}
function accept(p: Project, o: Order) {
  validate(p, o);
  const remoteDigest = digest(json(o));
  return p.transaction(undefined, (meta) => {
    if (p.read(record(o.id))) {
      if (activityOf<Run>(p, o.id).remoteDigest !== remoteDigest)
        throw Error('This receipt already belongs to a different request.');
      return false;
    }
    const writer = writerID(meta);
    // A home can fail before the laptop receives anything. In that case the peer's last turn is still the expected success.
    const chat = o.chat ?? 'worker';
    const last = o.recover
      ? p
          .get<{ chats: { name: string; latest: string }[] }>('chats.json', { chats: [] })
          .chats.find((c) => c.name === chat)?.latest
      : undefined;
    const plan = o.disposable
      ? undefined
      : route(p, writer, {
          chat,
          engine: o.engine,
          model: o.model,
          effort: o.effort,
          tools: o.tools,
          task: o.prompt,
          recover: o.recover && last !== o.previous,
        });
    if (plan?.options.from !== o.previous)
      throw Error('The saved worker does not match the requested turn. Review the existing work.');
    const run: Run = {
      id: o.id,
      writer,
      status: 'running',
      created: stamp(),
      deadline: o.until,
      at: p.head,
      engine: o.engine,
      tools: o.tools,
      model: o.model,
      effort: o.effort,
      promptHash: digest(o.prompt),
      fingerprint: 'builtin',
      remoteDigest,
      collect: o.collect,
      mode: o.previous ? 'continue' : 'fresh',
      from: o.previous,
      role: o.disposable ? 'researcher' : undefined,
      inputs: o.files.map((f) => ({ path: f.path, sha256: digest(f.body) })),
    };
    const dir = directory(o.id);
    const files: Changes = {
      ...(plan ? reserve(plan, run) : {}),
      [dir + 'prompt.md']: o.prompt,
      [dir + 'task.md']: 'Remote request ' + o.id,
    };
    for (const f of o.files) files[dir + 'staged/' + f.path] = f.body;
    queue(p, run, files, 'Accept ' + o.id);
    return true;
  });
}
export async function workerRequest(packet: Packet) {
  const { project, id, group, op } = packet;
  if (typeof id !== 'string' || !worker(id) || typeof group !== 'string' || !/^[a-f0-9]{64}$/.test(group))
    throw Error('Invalid worker receipt.');
  const base = join(HOME, 'compute', group);
  const p = new Project(key(project, 'project'), base);
  const gate = join(base, 'init.lock');
  const refused = join(p.live, 'refused', id);
  if (op === 'cancel')
    return locked(gate, () => {
      if (existsSync(p.dir) && p.read(record(id))) return stop(p, undefined, id);
      atomic(refused, stamp());
      return { id, status: 'missing' };
    });
  if (op === 'submit') {
    const accepted = locked(gate, () => {
      if (existsSync(refused)) throw Error('This worker request was cancelled.');
      if (!existsSync(p.dir)) p.init('Worker ' + p.name);
      return accept(p, packet as unknown as Order);
    });
    return accepted ? dispatch(p, id) : { id, reused: true };
  }
  if (!existsSync(p.dir) || !p.read(record(id))) return { id, status: 'missing' };
  if (op !== 'result') throw Error('Unsupported worker operation.');
  const seconds = Number(packet.seconds ?? 0);
  if (!Number.isSafeInteger(seconds) || seconds < 0 || seconds > 15) throw Error('Invalid poll time.');
  const run = (await waitFor(p, id, seconds)) as Run;
  const result: RemoteResult = { id, status: run.status, error: run.error };
  if (run.status === 'succeeded') {
    result.answer = p.read(directory(id) + 'answer.md');
    result.files = run.collect.map((path) => ({ path, body: p.read(directory(id) + 'artifacts/' + path) }));
    result.model = run.resolvedModel;
    result.usage = run.usage;
    result.titled = run.titled;
  }
  return result;
}
