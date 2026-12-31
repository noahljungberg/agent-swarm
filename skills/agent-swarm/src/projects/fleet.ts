// Only the authoritative notebook picks a host. Probes carry no task text.
import { contact, laptop } from './offer.ts';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Control, type Response, check, engines, installedProviders } from './providers.ts';
import { Project, atomic, digest, json, readText, redact, stamp, writerID } from './storage.ts';
import { type Packet, alias, machine, request, Unreachable } from './transport.ts';
import { activityOf, active, directory, record, worker } from './lifecycle.ts';
import { activity, type Changes } from './notes.ts';
import type { Run } from './runs.ts';

export interface Placement {
  host: string;
  machine: string;
  group: string;
}
export interface NodeInfo {
  id: string;
  name: string;
  os: string;
  arch: string;
  node: string;
  providers: string[];
}
export interface Plan {
  prefer: string[];
  specialists: string[];
}
export type Step = { host: string; reason: string; at: string };
export type FileBody = { path: string; body: string };
export type TurnResult = Response & { files?: FileBody[] };
export type RemoteResult = {
  id: string;
  status: string;
  error?: string;
  answer?: string;
  files?: FileBody[];
  usage?: Response['usage'];
  model?: string;
  titled?: boolean;
};
const name = (host: string) => (host === 'local' || host === laptop ? host : alias(host));
function send<T>(p: Project, host: string, input: Packet, timeout: number, control?: Control) {
  return host === laptop ? contact<T>(p, input, timeout, control) : request<T>(host, input, timeout, control);
}
const policyFile = (p: Project) => join(p.live, 'machines.json');
function list(options: string[]) {
  if (!Array.isArray(options) || !options.length || options.length > 8 || new Set(options).size !== options.length)
    throw Error('Choose 1–8 distinct machine names in preference order.');
  return options.map(name);
}
export function plan(p: Project): Plan {
  const file = policyFile(p);
  if (!existsSync(file)) return { prefer: ['local'], specialists: ['local'] };
  const item = JSON.parse(readText(file, 4096));
  return { prefer: list(item.prefer), specialists: list(item.specialists) };
}
export function machines(p: Project, writer?: string, prefer?: string, specialists?: string) {
  if (prefer === undefined && specialists === undefined) return plan(p);
  return p.transaction(writer, () => {
    const old = plan(p);
    const next = {
      prefer: prefer === undefined ? old.prefer : list(prefer.split(',')),
      specialists: specialists === undefined ? old.specialists : list(specialists.split(',')),
    };
    if (next.specialists.includes(laptop))
      throw Error('Keep persistent specialists on a stable machine. Laptop offers are for independent text tasks.');
    atomic(policyFile(p), json(next));
    return next;
  });
}
export function localInfo(): NodeInfo {
  return { ...machine(), providers: installedProviders() };
}
export async function inspectMachine(host: string, control?: Control, p?: Project): Promise<NodeInfo> {
  if (host === 'local') return localInfo();
  const remote =
    host === laptop && p
      ? await contact<NodeInfo>(p, { op: 'info', project: p.name }, 2500, control)
      : await request<NodeInfo>(alias(host), { op: 'info' }, 7500, control);
  if (!/^[a-f0-9]{16}$/.test(remote.id) || !Array.isArray(remote.providers))
    throw Error('Invalid machine information.');
  return remote;
}
export async function checkMachines(p: Project) {
  const order = plan(p);
  const hosts = await Promise.all(
    [...new Set([...order.prefer, ...order.specialists])].map(async (host) => {
      try {
        return { host, available: true, ...(await inspectMachine(host, undefined, p)) };
      } catch (e) {
        return { host, available: false, reason: (e as Error).message };
      }
    })
  );
  return {
    ...order,
    hosts,
    scope: 'Executable availability only. Account permissions, sign-in and usage are checked by each provider.',
  };
}
export function choices(p: Project, requested?: string, named = false) {
  const { prefer, specialists } = plan(p);
  const order = named ? specialists : prefer;
  if (!requested || requested === 'auto') return order;
  if (name(requested) !== 'local' && ![...prefer, ...specialists].includes(requested))
    throw Error('Enable this host in the project machine list first.');
  return [requested];
}
export function validatePlacement(p: Project, run: Run, prior?: Placement) {
  if (run.retrySafe && (run.chat || run.mode === 'continue' || run.tools !== 'none' || !engines.includes(run.engine)))
    throw Error('Only independent, text-only built-in calls may be retried automatically.');
  if (run.on === laptop && (run.chat || run.mode === 'continue' || run.tools !== 'none'))
    throw Error('Laptop offers only support independent text tasks.');
  if (prior && run.on && run.on !== 'auto' && run.on !== prior.host)
    throw Error('Conversation belongs to ' + prior.host + '. Restart explicitly to change machines.');
  return choices(p, run.on, !!run.chat);
}
function log(run: Run, host: string, reason: string) {
  (run.routing ??= []).push({ host, reason: reason.slice(0, 400), at: stamp() });
}
function saveRoute(p: Project, run: Run) {
  p.transaction(run.writer, () => {
    if (activityOf(p, run.id).status !== 'running') throw Error('Run changed before dispatch.');
    p.save({ [record(run.id)]: json(run) }, 'Route ' + run.id + ' to ' + run.host);
  });
}
export function receiptFile(p: Project, id: string) {
  if (!worker(id)) throw Error('Expected a worker ID.');
  return join(p.live, 'receipts', id + '.json');
}
export function checkHandle(p: Project, last: string, id: string, remote?: Placement) {
  // A peer issues an opaque receipt, never a native session ID. Do not send a damaged receipt to a local CLI.
  if (!remote) {
    const host = activityOf<Run>(p, last).host;
    if (worker(id) || (host && host !== 'local'))
      throw Error('Missing remote conversation receipt. Review the saved result.');
    return;
  }
  const path = receiptFile(p, last);
  const known = existsSync(path) ? JSON.parse(readText(path, 4096)) : undefined;
  if (
    id !== last ||
    !known ||
    known.machine !== remote.machine ||
    known.group !== remote.group ||
    known.host !== remote.host ||
    !/^[a-f0-9]{16}$/.test(remote.machine) ||
    !/^[a-f0-9]{64}$/.test(remote.group) ||
    remote.host === 'local'
  )
    throw Error('Mismatched remote conversation receipt. Verify the original machine.');
  alias(remote.host);
}
function packet(p: Project, run: Run, placement: Placement, op: string): Packet {
  return { op, project: p.name, id: run.id, group: placement.group, target: placement.machine };
}
export async function remoteResult(p: Project, run: Run, placement: Placement, seconds = 0, control?: Control) {
  return send<RemoteResult>(
    p,
    placement.host,
    { ...packet(p, run, placement, 'result'), seconds },
    9000 + seconds * 1000,
    control
  );
}
export async function receipt(p: Project, id: string, adopt = false, writer?: string) {
  const file = receiptFile(p, id);
  if (!existsSync(file)) throw Error('No remote receipt for this worker.');
  const placement = JSON.parse(readText(file, 4096)) as Placement;
  const run = activityOf<Run>(p, id);
  if (run.writer !== writerID(p.meta())) throw Error('Receipt belongs to another writer.');
  choices(p, placement.host);
  const remote = await remoteResult(p, run, placement);
  if (remote.id !== run.id) throw Error('Unexpected remote receipt.');
  const result = remote.status === 'succeeded' ? completed(run, remote) : undefined;
  if (adopt) {
    if (!result) throw Error('The peer has no completed answer to accept.');
    const { saveChat } = await import('./chats.ts');
    return p.transaction(writer, (meta) => {
      const current = activityOf<Run>(p, id);
      if (
        current.writer !== writerID(meta) ||
        current.host !== placement.host ||
        current.parent ||
        current.role ||
        current.publish ||
        !(current.status === 'interrupted' || (current.status === 'failed' && current.deliveryUncertain)) ||
        active(p).some((a) => a.id === id || (current.chat && a.chat === current.chat))
      )
        throw Error('Only standalone interrupted or unconfirmed turns with no active owner can be recovered.');
      checkHandle(p, id, id, placement);
      const dir = directory(id);
      const changes: Changes = { [dir + 'answer.md']: result.answer };
      if (result.files?.length)
        current.artifacts = result.files.map((f) => {
          changes[dir + 'artifacts/' + f.path] = f.body;
          return { path: f.path, sha256: digest(f.body), size: Buffer.byteLength(f.body) };
        });
      if (current.chat) {
        const chat = p
          .get<{ chats: { name: string; latest: string; detached?: boolean }[] }>('chats.json')
          .chats.find((c) => c.name === current.chat);
        if (!chat || chat.detached || chat.latest !== id)
          throw Error('A newer or detached conversation cannot be rewound.');
        saveChat(p, current, id, changes, placement);
      }
      log(current, placement.host, 'Accepted completed remote result after interruption');
      current.status = 'succeeded';
      current.resumable = !!current.chat;
      current.ended = stamp();
      current.usage = result.usage;
      current.resolvedModel = result.model;
      current.titled = result.titled;
      delete current.error;
      delete current.deliveryUncertain;
      changes[record(id)] = json(current);
      activity(p, changes, 'Recovered ' + id + ' from ' + placement.host);
      p.save(changes, 'Accept completed remote result ' + id);
      return {
        id,
        status: current.status,
        host: placement.host,
        resumable: current.resumable,
        revision: p.head,
        accepted: true,
      };
    });
  }
  return {
    id,
    status: remote.status,
    host: placement.host,
    homeStatus: run.status,
    error: remote.error,
    answer: result?.answer,
    files: result?.files,
    notice: 'Read only. This check does not restart a worker or change the home record.',
  };
}
export function completed(run: Run, r: RemoteResult): TurnResult {
  if (
    r.id !== run.id ||
    r.status !== 'succeeded' ||
    typeof r.answer !== 'string' ||
    !r.answer.trim() ||
    r.answer.length > 2_000_000
  )
    throw Error(r.error || 'No completed answer for this receipt.');
  const files = r.files ?? [];
  if (
    !Array.isArray(files) ||
    files.length !== run.collect.length ||
    files.some(
      (f, i) => f.path !== run.collect[i] || typeof f.body !== 'string' || Buffer.byteLength(f.body) > 1024 * 1024
    )
  )
    throw Error('Unexpected artifact in worker reply.');
  if (
    redact(r.answer) !== r.answer ||
    r.answer.includes('\0') ||
    files.some((f) => f.body.includes('\0') || redact(f.body) !== f.body)
  )
    throw Error('Unsafe or sensitive reply.');
  // A remote continuation only uses this opaque group reference. Native session IDs stay on the worker.
  return {
    session: run.role || run.host === laptop ? undefined : run.id,
    answer: r.answer,
    files,
    usage: r.usage,
    model: r.model,
    titled: r.titled,
  };
}
async function submit(p: Project, run: Run, placement: Placement, prompt: string, files: FileBody[], control: Control) {
  const start = {
    ...packet(p, run, placement, 'submit'),
    prompt,
    files,
    collect: run.collect,
    engine: run.engine,
    tools: run.tools,
    model: run.model,
    effort: run.effort,
    chat: run.chat,
    disposable: !!run.role || placement.host === laptop,
    previous: run.mode === 'continue' ? run.from : undefined,
    recover: !!run.recoveredAfter,
    until: run.deadline,
  };
  // Persist the receipt before the first byte can reach SSH. An interrupted submission is never blindly repeated.
  atomic(receiptFile(p, run.id), json(placement));
  let outage = 0;
  try {
    try {
      const accepted = await send<{ id: string }>(p, placement.host, start, 20000, control);
      if (accepted.id !== run.id) throw Error('Unexpected machine receipt.');
    } catch (e) {
      if (!(e instanceof Unreachable)) throw e;
      outage = Date.now();
    }
    for (;;) {
      check(control);
      try {
        const r = await remoteResult(
          p,
          run,
          placement,
          Math.min(10, Math.max(1, Math.floor((control.deadline - Date.now()) / 1000))),
          control
        );
        if (r.id !== run.id) throw Error('Wrong worker receipt.');
        if (r.status === 'missing') throw new Unreachable('Worker has not acknowledged the request.');
        outage = 0;
        if (r.status !== 'running') return completed(run, r);
      } catch (e) {
        if (!(e instanceof Unreachable)) throw e;
        check(control);
        outage ||= Date.now();
        if (Date.now() - outage >= 15000)
          throw new Unreachable(
            'Connection lost after dispatch to ' +
              placement.host +
              '. Work may still be running. Use receipt ' +
              p.name +
              ' ' +
              run.id +
              ' to check it.'
          );
        await sleep(1000);
      }
    }
  } finally {
    if (control.cancelled() || Date.now() >= control.deadline) {
      try {
        const reply = await send<RemoteResult>(p, placement.host, packet(p, run, placement, 'cancel'), 4000);
        if (reply.id !== run.id || reply.status !== 'cancelled') run.deliveryUncertain = true;
      } catch {
        run.deliveryUncertain = true;
      }
      check(control);
    }
  }
}

export async function executePlaced(
  p: Project,
  run: Run,
  prior: Placement | undefined,
  prompt: string,
  files: FileBody[],
  control: Control,
  local: () => Promise<Response>
): Promise<{ result: TurnResult; placement?: Placement }> {
  const prefs = validatePlacement(p, run, prior);
  // A previously local conversation may never be sent as a fresh turn to another provider.
  const resume = run.mode === 'continue';
  const order = resume ? [prior?.host ?? 'local'] : prefs;
  if (resume && run.on && run.on !== 'auto' && run.on !== order[0])
    throw Error('Resume on the original machine or explicitly restart.');
  if (resume && prior && !choices(p, prior.host, true).includes(prior.host))
    throw Error('Original machine no longer authorized.');
  if (order.length === 1 && order[0] === 'local') {
    run.host = 'local';
    return { result: await local() };
  }
  for (const [index, host] of order.entries()) {
    check(control);
    let place: Placement | undefined;
    try {
      if (host === 'local') {
        if (engines.includes(run.engine) && !installedProviders().includes(run.engine))
          throw Error('Provider unavailable.');
      } else {
        if (!engines.includes(run.engine)) throw Error('Custom providers execute on their configured home only.');
        if (host === laptop && (run.chat || resume || run.tools !== 'none'))
          throw Error('Only independent text tasks are eligible.');
        const info = await inspectMachine(host, control, p);
        if (!info.providers.includes(run.engine))
          throw Error(
            host === laptop
              ? 'The laptop is not offering this provider or has used its budget.'
              : 'Provider is not installed.'
          );
        if (info.id === machine().id) throw Error('This alias points back to the project home.');
        if (prior && prior.machine !== info.id) throw Error('Original provider machine changed.');
        place = prior ?? {
          host,
          machine: info.id,
          group: digest(json([machine().id, p.name, run.writer, run.chatRoot ?? run.id])),
        };
      }
    } catch (e) {
      check(control);
      log(run, host, (e as Error).message);
      continue;
    }
    run.host = host;
    log(run, host, 'selected');
    saveRoute(p, run);
    check(control);
    if (!place) return { result: await local() };
    try {
      return { result: await submit(p, run, place, prompt, files, control), placement: place };
    } catch (e) {
      if (!(e instanceof Unreachable)) throw e;
      run.deliveryUncertain = true;
      log(run, host, e.message);
      if (!run.retrySafe || index + 1 === order.length) throw e;
    }
  }
  if (resume)
    throw Error(
      'The original conversation on ' +
        order[0] +
        ' is unavailable. No replacement was launched. Check its connection or explicitly restart with a reviewed result.'
    );
  throw Error(
    'No eligible machine for ' + run.engine + '. ' + run.routing?.map((s) => s.host + ' · ' + s.reason).join(' ')
  );
}
