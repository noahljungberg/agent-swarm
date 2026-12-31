// Optional one-way offline views. Use Syncthing's own CLI so its private GUI key never enters our process.
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, realpathSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { HOME } from '../store.ts';
import { Project, digest, folder, inside, locked, readText, safePath } from './storage.ts';
import { type Binding } from './home.ts';
import { inbox, mirrorStatus, outgoing, readIndex, verifiedIndex } from './mirror.ts';
import { type Packet, machine, request } from './transport.ts';

const idPattern = /^[A-Z2-7]{7}(?:-[A-Z2-7]{7}){7}$/;
function device(value: unknown) {
  if (typeof value !== 'string' || !idPattern.test(value)) throw Error('Unexpected Syncthing device ID.');
  return value;
}
function cli(...args: string[]) {
  const r = spawnSync('syncthing', ['cli', ...args], { encoding: 'utf8', timeout: 8500, maxBuffer: 2 * 1024 * 1024 });
  if (r.error || r.status !== 0)
    throw Error(
      'Syncthing CLI unavailable or could not apply ' +
        args.slice(0, 2).join(' ') +
        '. Check that Syncthing is running under this user. You can still use sync over SSH.'
    );
  return r.stdout.trim();
}
function identity() {
  const raw = cli('show', 'system');
  let id;
  try {
    id = JSON.parse(raw).myID;
  } catch {
    throw Error('Cannot read Syncthing device identity.');
  }
  return device(id);
}
const config = (...args: string[]) => cli('config', ...args);
const list = (...args: string[]) =>
  config(...args, 'list')
    .split(/\r?\n/)
    .filter(Boolean);
const folderId = (project: string, source: string) => 'swarm-' + digest(source + '/' + project).slice(0, 24);
type Plan = {
  device: string;
  other: string;
  folder: string;
  directory: string;
  mode: 'sendonly' | 'receiveonly';
  shared: boolean;
  configured: boolean;
  revision?: string;
};
function physical(path: string) {
  path = resolve(path === '~' ? homedir() : path.startsWith('~/') ? join(homedir(), path.slice(2)) : path);
  const suffix: string[] = [];
  while (!existsSync(path) && path !== '/') {
    suffix.unshift(path.split('/').pop()!);
    path = resolve(path, '..');
  }
  return join(realpathSync(path), ...suffix);
}
function validateSource(path: string, project: string) {
  const idx = readIndex(path, project);
  if (!idx) throw Error('Missing published mirror manifest.');
  const files = new Set([...Object.keys(idx.files), 'MANIFEST.json']);
  function visit(base: string) {
    for (const entry of readdirSync(join(path, base), { withFileTypes: true })) {
      if (!base && entry.name === '.stfolder' && entry.isDirectory()) continue;
      const name = join(base, entry.name);
      if (entry.isDirectory()) visit(name);
      else if (!entry.isFile() || !files.delete(name))
        throw Error('Unlisted content in the outgoing folder. Review it before pairing.');
      else if (name !== 'MANIFEST.json' && digest(readText(safePath(path, name))) !== idx!.files[name])
        throw Error('Offline file changed. Refresh the mirror before pairing.');
    }
  }
  visit('');
  if (files.size) throw Error('Incomplete outgoing snapshot.');
}
function inspect(p: Project, source: string, other: string, host?: string, disconnect = false): Plan {
  const me = identity();
  if (device(other) === me) throw Error('Choose a different Syncthing device.');
  const directory = host ? inbox(host, p.name) : outgoing(p.name);
  const id = folderId(p.name, source);
  const mode = host ? 'receiveonly' : 'sendonly';
  const existing = list('folders');
  const configured = existing.includes(id);
  const relative = physical(directory);
  for (const otherId of existing) {
    if (otherId === id) continue;
    if (!/^[a-zA-Z0-9_][a-zA-Z0-9_.-]*$/.test(otherId))
      throw Error('Review existing Syncthing folder IDs before pairing.');
    const path = physical(config('folders', otherId, 'path', 'get'));
    if (inside(path, relative) || inside(relative, path))
      throw Error('Another Syncthing folder overlaps the proposed mirror.');
  }
  if (list('devices').includes(other) && !disconnect) {
    for (const flag of ['auto-accept-folders', 'introducer', 'untrusted', 'paused']) {
      if (config('devices', other, flag, 'get') !== 'false')
        throw Error('Peer has a non-default ' + flag + ' setting. Review that device in Syncthing first.');
    }
  }
  let shared = false;
  if (configured) {
    if (config('folders', id, 'type', 'get') !== mode || physical(config('folders', id, 'path', 'get')) !== relative)
      throw Error('Existing Syncthing folder has a different type or path.');
    if (config('folders', id, 'paused', 'get') !== 'false' && !disconnect)
      throw Error('The existing mirror is paused.');
    const peers = list('folders', id, 'devices');
    if (peers.some((id) => id !== me && id !== other))
      throw Error('This folder is also shared with another device. Review it manually.');
    shared = peers.includes(other);
  }
  if (!disconnect) {
    if (!host) {
      if (!mirrorStatus(p).enabled) throw Error('First enable the project mirror on its home machine.');
      p.lock(() => validateSource(directory, p.name));
    } else if (!configured && existsSync(directory) && readdirSync(directory).length) {
      // A detached receiver may be rejoined only if its saved manifest belongs to this project.
      if (!readIndex(directory, p.name)) throw Error('Choose an empty receiving directory.');
    }
    if (existsSync(directory) && !lstatSync(directory).isDirectory()) throw Error('Invalid mirror directory.');
  }
  return {
    device: me,
    other,
    folder: id,
    directory,
    mode,
    shared,
    configured,
    revision: host || disconnect ? undefined : readIndex(directory, p.name)?.revision,
  };
}
function apply(plan: Plan, project: string, disconnect: boolean) {
  const { folder: id, other, mode, directory } = plan;
  if (disconnect) {
    if (plan.configured) config('folders', id, 'delete');
    return { ...plan, shared: false, configured: false };
  }
  if (!list('devices').includes(other))
    config('devices', 'add', '--device-id=' + other, '--name=Swarm ' + (mode === 'sendonly' ? 'reader' : 'home'));
  if (!plan.configured) {
    folder(directory);
    config(
      'folders',
      'add',
      '--id=' + id,
      '--label=Swarm ' + project,
      '--path=' + directory,
      '--type=' + mode,
      '--fswatcher-delays=2'
    );
  }
  if (!plan.shared) config('folders', id, 'devices', 'add', '--device-id=' + other);
  return { ...plan, configured: true, shared: true };
}
function change(p: Project, source: string, other: string, host?: string, disconnect = false, expected?: string) {
  return locked(join(HOME, 'syncthing.lock'), () => {
    const plan = inspect(p, source, other, host, disconnect);
    if (plan.device !== expected) throw Error('Syncthing identity changed. Check both devices and retry.');
    apply(plan, p.name, disconnect);
    const verified = inspect(p, source, other, host, disconnect);
    if (verified.shared === disconnect || verified.configured === disconnect)
      throw Error('Syncthing configuration was not saved. Check both devices.');
    return verified;
  });
}
export function sender(p: Project, input: Packet) {
  p.assertLocal();
  const other = device(input.other),
    source = machine().id,
    disconnect = input.disconnect === true;
  if (input.apply === true) return change(p, source, other, undefined, disconnect, device(input.expected));
  return inspect(p, source, other, undefined, disconnect);
}
export async function pair(p: Project, b: Binding, preview = false, disconnect = false) {
  const me = identity();
  const packet = { op: 'pair', project: p.name, target: b.machine, other: me, disconnect };
  const source = await request<Plan>(b.host, packet, 65000);
  const dest = inspect(p, b.machine, device(source.device), b.host, disconnect);
  if (source.mode !== 'sendonly' || source.folder !== dest.folder || source.other !== me || dest.device !== me)
    throw Error('The two sides did not agree on an offline folder.');
  if (preview) return { preview, disconnect, source, destination: dest };
  const remote = () => request<Plan>(b.host, { ...packet, apply: true, expected: source.device }, 65000);
  const local = () => change(p, b.machine, source.device, b.host, disconnect, me);
  // A connected sender may ignore a receiver that announces a still unknown folder.
  // Offer first, then attach the receiver. Confirm actual data independently from the config.
  const reply = { source: await remote(), destination: local() };
  if (disconnect)
    return {
      ...reply,
      preview,
      disconnect,
      notice: 'Folder sharing stopped. Local files and device registrations remain.',
    };
  const until = Date.now() + 15000;
  let received: string | undefined;
  do {
    try {
      received = verifiedIndex(dest.directory, p.name)?.revision;
    } catch {
      /* Syncthing may deliver the manifest before the files. */
    }
    if (received && received === reply.source.revision) break;
    await sleep(400);
  } while (Date.now() < until);
  const verified = !!received && received === reply.source.revision;
  return {
    ...reply,
    preview,
    disconnect,
    verified,
    received,
    notice: verified
      ? 'Offline files and revision verified.'
      : 'Folder settings verified. Waiting for the latest files. Check catchup --offline, or use sync over SSH.',
  };
}
