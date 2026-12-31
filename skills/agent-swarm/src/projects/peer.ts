// Expose fixed notebook operations through ordinary, user-configured SSH.
// Never evaluate command text or read a path supplied by another machine.
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import {
  type Destination,
  binding,
  description,
  enableCopy,
  localList,
  provideCopy,
  receive,
  syncCopy,
} from './home.ts';
import { type FileBody, localInfo } from './fleet.ts';
import { workerRequest } from './compute.ts';
import { responsibility } from './chats.ts';
import { Project, atomic, key, redact, safePath, uid, writerID } from './storage.ts';
import { cleanText, readInputs, seconds } from './runs.ts';
import { cached, fallback } from './mirror.ts';
import { type Packet, exchange, request, Unreachable } from './transport.ts';
import type { catalog } from './mcp.ts';

type Options = Record<string, string | (string | boolean)[] | boolean | undefined>;
type Exec = (args: string[], origin: 'peer', inputs: string[]) => Promise<unknown>;
const remoteOps = new Set([
  'init',
  'status',
  'brief',
  'history',
  'note',
  'memory',
  'read',
  'search',
  'claim',
  'publish',
  'release',
  'job',
  'chat',
  'chats',
  'retire',
  'run',
  'research',
  'runs',
  'show',
  'wait',
  'stop',
  'reconcile',
  'distill',
  'promote',
  'link',
  'coverage',
  'messages',
  'threads',
  'files',
  'catchup',
  'mirror',
  'machines',
  'receipt',
  'handoff',
  'accept',
  'cancel',
]);
const launches = new Set(['chat', 'run', 'research', 'distill']);
const bodyOps = new Set(['chat', 'run', 'research', 'note', 'claim', 'publish', 'job', 'handoff']);
export function allowed(op: string, pos: string[], v: Options) {
  if (!remoteOps.has(op)) throw Error('Use this command directly on the project home.');
  if (op === 'memory' && (v.from !== undefined || v.to !== undefined))
    throw Error('Memory folders are local. Run this command on the home machine.');
  if (v.channel === 'auto' || (op === 'link' && pos[1] === 'auto'))
    throw Error('Use a specific channel or run directly in the linked Claude thread.');
  if (v.offline) throw Error('Use catchup --offline on your paired computer.');
}
function checkArgs(v: unknown): asserts v is string[] {
  if (!Array.isArray(v) || v.length > 300 || !v.every((x) => typeof x === 'string' && !x.includes('\0')))
    throw Error('Invalid project arguments.');
}
export function peer(exec: Exec) {
  return exchange(async (input) => {
    const op = input.op;
    if (op === 'info') return localInfo();
    if (op === 'list') return localList(true);
    if (op === 'submit' || op === 'cancel' || op === 'result') return workerRequest(input);
    const p = new Project(key(input.project, 'project'));
    if (op === 'receive' || op === 'probe' || op === 'revoke') return receive(p, input);
    if (binding(p)) throw Error('This computer is a client. Use the actual project home.');
    if (op === 'describe') return description(p);
    if (op === 'sync') return provideCopy(p, input);
    if (op === 'pair') {
      const { sender } = await import('./syncthing.ts');
      return sender(p, input);
    }
    if (op === 'enable-copy') return enableCopy(p, String(input.writer));
    if (op === 'mcp') {
      const { catalog } = await import('./mcp.ts');
      checkArgs(input.providers);
      if (input.writer !== undefined && typeof input.writer !== 'string') throw Error('Invalid writer.');
      const identity = writerID(p.meta());
      const api = catalog(p, input.writer, input.providers);
      if (input.list) return { identity, tools: api.tools };
      if (input.identity !== identity) throw Error('Writer changed. Reconnect with the current project owner.');
      return api.call(String(input.name), input.args);
    }
    if (op === 'command') {
      const argv = input.argv;
      checkArgs(argv);
      if (!remoteOps.has(argv[0]!) || argv[1] !== p.name)
        throw Error('Expected a supported command for this notebook.');
      if (!Array.isArray(input.files) || input.files.length > 32) throw Error('Invalid file list.');
      const files = input.files as FileBody[];
      if (!files.length) return exec(argv, 'peer', []);
      if (!['run', 'chat', 'research'].includes(argv[0]!)) throw Error('Unexpected input selection.');
      const dir = mkdtempSync(join(tmpdir(), 'swarm-inputs-'));
      try {
        const paths = files.map((f) => {
          if (!f || typeof f.path !== 'string' || typeof f.body !== 'string' || f.path !== 'inputs/' + basename(f.path))
            throw Error('Invalid input file name.');
          const file = safePath(dir, f.path);
          atomic(file, f.body);
          return file;
        });
        return await exec(argv, 'peer', paths);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }
    throw Error('Unsupported request.');
  });
}
export async function remoteMcp(d: Destination, p: Project, writer: string | undefined, providers: string[]) {
  const packet = { op: 'mcp', target: d.machine, project: p.name, writer, providers };
  const { tools, identity } = await request<{ identity: string; tools: ReturnType<typeof catalog>['tools'] }>(d.host, {
    ...packet,
    list: true,
  });
  const proxy: ReturnType<typeof catalog> = {
    tools,
    call: async (name, args) => {
      let redacted = false;
      if (args && typeof args === 'object' && !Array.isArray(args)) {
        if ('task' in args && typeof args.task === 'string') cleanText(args.task);
        if ('owns' in args && typeof args.owns === 'string') responsibility(args.owns);
        if ('text' in args && typeof args.text === 'string') {
          const text = redact(args.text);
          redacted = text !== args.text;
          args = { ...args, text };
        }
      }
      const result = await request<Record<string, unknown>>(d.host, { ...packet, identity, name, args }, 90000);
      if (name === 'project_note' && redacted) result.redacted = true;
      return result;
    },
  };
  const { serve } = await import('./mcp.ts');
  return serve(p, writer, providers, proxy);
}
// Re-encode validated flags, sending only the selected inputs by value. Detached starts get a stable retry key.
export async function forward(
  d: Destination,
  p: Project,
  op: string,
  pos: string[],
  options: Options,
  body: (optional?: boolean) => string,
  writer?: string
) {
  allowed(op, pos, options);
  const flags = { ...options, writer } as Options;
  const launch = launches.has(op) && !flags.preview;
  const wait = launch && flags.wait;
  if (launch) flags.request ??= uid();
  const files = readInputs(flags.input as string[] | undefined);
  if (typeof flags.owns === 'string') responsibility(flags.owns);
  if (typeof flags.check === 'string') flags.check = redact(flags.check);
  delete flags.input;
  delete flags.wait;
  const argv = [op, ...pos];
  for (const [name, value] of Object.entries(flags)) {
    if (value === true) argv.push('--' + name);
    else if (typeof value === 'string') argv.push('--' + name + '=' + value);
    else if (Array.isArray(value)) for (const item of value) argv.push('--' + name + '=' + item);
  }
  let redacted = false;
  if (bodyOps.has(op)) {
    const raw = body(op === 'handoff');
    let text = raw;
    if (launches.has(op)) cleanText(raw);
    else text = redact(raw);
    redacted = op === 'note' && text !== raw;
    argv.push('--', text);
  }
  const envelope = { op: 'command', project: p.name, target: d.machine };
  const send = (packet: Packet, timeout: number) => request<Record<string, unknown>>(d.host, packet, timeout);
  const time = () =>
    seconds(
      flags.timeout === undefined ? undefined : Number(flags.timeout),
      op === 'research' ? 3600 : op === 'wait' ? 300 : 600
    );
  let result: Record<string, unknown>;
  try {
    result = await send({ ...envelope, argv, files }, op === 'wait' ? time() * 1000 + 12000 : 60000);
  } catch (e) {
    if (!(e instanceof Unreachable)) throw e;
    if (op === 'catchup') {
      try {
        return { ...cached(d.host, p.name), connection: e.message };
      } catch {
        /* no previous snapshot */
      }
    }
    if (launch)
      throw Error(
        e.message +
          ' Delivery unconfirmed. Reuse --request ' +
          flags.request +
          ' with the same task to check or retry safely.'
      );
    throw e;
  }
  if (op === 'catchup' || op === 'status') {
    const view = { ...result, home: d.host, offline: false };
    if (op === 'catchup' && binding(p)?.machine === d.machine && existsSync(fallback(d.host, p.name))) {
      try {
        let previous;
        try {
          previous = cached(d.host, p.name);
        } catch {
          /* repair an incomplete local copy */
        }
        if (previous?.revision !== result.revision) await syncCopy(p, d);
      } catch (e) {
        return { ...view, copyWarning: (e as Error).message };
      }
    }
    return view;
  }
  if (redacted) result.redacted = true;
  if (!launch) return result;
  const id = result.id;
  if (typeof id !== 'string' || !/^[rw]-[a-f0-9]{16}$/.test(id))
    throw Error('Unexpected launch response. Check runs before starting new work.');
  const metadata = { request: flags.request, home: d.host, reused: result.reused };
  if (wait && ['running', 'queued'].includes(String(result.status))) {
    try {
      const answer = await send(
        { ...envelope, argv: ['wait', p.name, id, '--timeout=' + time()], files: [] },
        time() * 1000 + 15000
      );
      return { ...answer, ...metadata };
    } catch (e) {
      throw Error((e as Error).message + ' Work was accepted. Check wait ' + p.name + ' ' + id + ' before resending.');
    }
  }
  return { ...result, ...metadata };
}
