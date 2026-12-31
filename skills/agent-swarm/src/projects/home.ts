// An explicit per-notebook move, with a durable source fence and a destination receipt.
// A lost reply can be resolved without sending another copy or creating two live writers.
import { existsSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { HOME } from '../store.ts';
import {
  Project,
  atomic,
  authorize,
  channel,
  digest,
  folder,
  json,
  key,
  locked,
  projects,
  readText,
  root,
  runtime,
  safePath,
  stamp,
  uid,
  writerID,
} from './storage.ts';
import { exportProject, importProject, permitted, quiet } from './handoff.ts';
import { type Packet, alias, machine, request } from './transport.ts';
import { inspectMachine } from './fleet.ts';
import { applyReplica, fallback, mirror, mirrorStatus, pack, readIndex, type Replica } from './mirror.ts';

type Identity = { id: string; title: string; writer: string; channel?: string; linked?: string[]; frozen: boolean };
export type Destination = { host: string; machine: string };
export type Binding = Destination &
  Identity & {
    phase: 'ready' | 'moving';
    at: string;
    checksum?: string;
    sourceRevision?: string;
    token?: string;
  };
const bindingFile = (p: Project) => join(p.live, 'home.json');
const hash = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{64}$/.test(v);
const token = (v: unknown): v is string => typeof v === 'string' && /^[a-f0-9]{16}$/.test(v);
export function description(p: Project): Identity {
  const m = p.meta();
  return {
    id: p.name,
    title: m.title,
    writer: writerID(m),
    channel: m.channel,
    linked: m.linked,
    frozen: !!m.transfer,
  };
}
export function binding(p: Project) {
  const file = bindingFile(p);
  if (!existsSync(file)) return;
  const b = JSON.parse(readText(file, 64000)) as Binding;
  if (
    b.id !== p.name ||
    !token(b.machine) ||
    !['ready', 'moving'].includes(b.phase) ||
    (b.phase === 'moving' && (!token(b.token) || !hash(b.checksum)))
  )
    throw Error('Invalid project home record.');
  alias(b.host);
  return b;
}
export function homeInfo(b: Binding) {
  const { token: _token, ...info } = b;
  return {
    ...info,
    home: b.host,
    local: false,
    notice: 'Machine binding saved on this computer. Use status for the current writer and live state.',
  };
}
export function localList(localOnly = false) {
  const bound =
    localOnly || !existsSync(runtime)
      ? []
      : readdirSync(runtime).filter(
          (n) => /^[a-z0-9][a-z0-9_-]{0,62}$/.test(n) && existsSync(join(runtime, n, 'home.json'))
        );
  const items = [];
  for (const name of [...new Set([...projects(), ...bound])].sort()) {
    const p = new Project(name),
      b = binding(p);
    if (b) {
      if (!localOnly) items.push(homeInfo(b));
    } else items.push(description(p));
  }
  return items;
}
export async function destination(host: string): Promise<Destination> {
  const remote = await inspectMachine(alias(host));
  if (remote.id === machine().id) throw Error('Use a different machine as the project home.');
  return { host, machine: remote.id };
}
export function requireReady(p: Project) {
  const b = binding(p);
  if (!b) throw Error('This project has no remote home. Use home ' + p.name + ' --use HOST first.');
  if (b.phase !== 'ready')
    throw Error(
      'Move pending. Repeat home ' +
        p.name +
        ' --move ' +
        b.host +
        ' to check its receipt, or use home ' +
        p.name +
        ' --cancel.'
    );
  return b;
}
export async function syncCopy(p: Project, dest: Destination) {
  const dir = fallback(dest.host, p.name);
  let known: Record<string, string> = {};
  try {
    const files = readIndex(dir, p.name)?.files ?? {};
    for (const [path, sum] of Object.entries(files)) {
      const file = safePath(dir, path);
      if (existsSync(file) && digest(readText(file)) === sum) known[path] = sum;
    }
  } catch {
    known = {};
  }
  const replica = await request<Replica>(
    dest.host,
    { op: 'sync', project: p.name, target: dest.machine, known },
    120000
  );
  return locked(dir + '.lock', () => applyReplica(dir, p.name, replica));
}
export function provideCopy(p: Project, input: Packet) {
  if (!input.known || typeof input.known !== 'object' || Array.isArray(input.known))
    throw Error('Invalid mirror request.');
  return pack(p, input.known as Record<string, string>);
}
type Transfer = {
  manifest: string;
  entries: Record<string, string>;
  owner: string;
  generation: number;
  channel?: string;
  linked?: string[];
};
const gate = (p: Project) => join(p.live, 'receive.lock');
const rejected = (p: Project, id: string) => join(p.live, 'refused', id);
export function receive(p: Project, input: Packet) {
  const { op, checksum, token: id } = input;
  if (!token(id) || !hash(checksum)) throw Error('Invalid transfer ticket.');
  const receipt = digest(json([p.name, id, checksum]));
  return locked(gate(p), () => {
    p.assertLocal();
    if (existsSync(p.dir) && p.meta().homeImport === receipt) return { accepted: true, info: description(p) };
    if (op === 'revoke') {
      atomic(rejected(p, id), stamp());
      return { accepted: false, revoked: true };
    }
    if (existsSync(rejected(p, id))) throw Error('This move was cancelled.');
    if (existsSync(p.dir))
      throw Error('A project with this ID already exists on the destination. Nothing was replaced.');
    if (op === 'probe') return { accepted: false };
    if (op !== 'receive') throw Error('Unknown move operation.');
    const t = input.transfer as Transfer;
    if (
      !t ||
      typeof t.manifest !== 'string' ||
      digest(t.manifest) !== checksum ||
      !t.entries ||
      typeof t.entries !== 'object' ||
      !Number.isSafeInteger(t.generation) ||
      t.generation < 1
    )
      throw Error('Invalid transfer manifest.');
    const manifest = JSON.parse(t.manifest);
    if (
      manifest.scope !== 'full' ||
      !Array.isArray(manifest.files) ||
      manifest.files.length > 20000 ||
      manifest.files.length !== Object.keys(t.entries).length
    )
      throw Error('Invalid transfer contents.');
    const owner = key(t.owner, 'owner');
    const src = t.channel === undefined ? undefined : channel(t.channel);
    const linked = t.linked?.map(channel);
    if (linked && (!src || new Set([src, ...linked]).size !== 1 + linked.length))
      throw Error('Invalid linked project list.');
    // Materialize into an isolated store on this filesystem. Publish the entire Git snapshot atomically.
    const temp = mkdtempSync(join(folder(join(HOME, 'incoming')), 'move-'));
    try {
      atomic(join(temp, 'manifest.json'), t.manifest);
      for (const entry of manifest.files) {
        const path = entry.path;
        if (
          typeof path !== 'string' ||
          !permitted(path, true) ||
          !Object.hasOwn(t.entries, path) ||
          typeof t.entries[path] !== 'string'
        )
          throw Error('Unexpected project file.');
        atomic(safePath(temp, 'data/' + path), Buffer.from(t.entries[path]!, 'base64'));
      }
      const staging = new Project(p.name, join(temp, 'store'));
      importProject(staging, temp, checksum, owner, false, {
        channel: src,
        linked,
        generation: t.generation,
        homeImport: receipt,
      });
      p.lock(() => {
        p.assertLocal();
        if (existsSync(p.dir)) throw Error('Destination project appeared during transfer.');
        folder(root);
        p.withChannels(src ? [src, ...(linked ?? [])] : [], () => renameSync(staging.dir, p.dir));
      });
      return { accepted: true, info: description(p) };
    } finally {
      rmSync(temp, { recursive: true, force: true });
    }
  });
}
type Reply = { accepted: boolean; revoked?: boolean; info?: Identity };
function ticket(p: Project, b: Binding, op: string): Packet {
  return { op, project: p.name, target: b.machine, checksum: b.checksum, token: b.token };
}
const bind = (p: Project, b: Binding) => atomic(bindingFile(p), json(b));
async function finishMove(p: Project, b: Binding, r: Reply) {
  if (!r.accepted || !r.info || r.info.id !== p.name)
    throw Error('Move not acknowledged. Check the home before retrying.');
  const ready: Binding = { ...b, ...r.info, phase: 'ready', at: stamp() };
  p.lock(() => {
    const current = binding(p);
    if (current?.token !== b.token || current?.machine !== b.machine) throw Error('Binding changed during transfer.');
    bind(p, ready);
  });
  const result = homeInfo(ready);
  try {
    await request(b.host, { op: 'enable-copy', project: p.name, target: b.machine, writer: b.writer }, 60000);
    return { ...result, copy: await syncCopy(p, b) };
  } catch (e) {
    return { ...result, warning: 'Home changed successfully. Offline copy needs attention. ' + (e as Error).message };
  }
}
function compare(p: Project, b: Binding) {
  if (p.head !== b.sourceRevision || p.git(['status', '--porcelain', '--untracked-files=no']).trim())
    throw Error('Local project changed during the move.');
  quiet(p);
}
export async function home(
  p: Project,
  o: { move?: string; use?: string; cancel?: boolean; preview?: boolean; checksum?: string; writer?: string }
) {
  const current = binding(p);
  if (o.checksum !== undefined) {
    if (!o.move || o.preview || !hash(o.checksum)) throw Error('Use --checksum SHA256 with --move after preview.');
    if (current && current.checksum !== o.checksum) throw Error('Move checksum mismatch.');
  }
  if ([o.move, o.use, o.cancel].filter((v) => v !== undefined && v !== false).length > 1)
    throw Error('Choose one home action.');
  if (o.cancel) {
    if (o.preview) throw Error('Cancel cannot be previewed.');
    if (!current || current.phase !== 'moving') throw Error('No pending move.');
    authorize(p.meta(), o.writer);
    const r = await request<Reply>(current.host, ticket(p, current, 'revoke'));
    if (r.accepted) return finishMove(p, current, r);
    if (!r.revoked) throw Error('Destination did not cancel the move.');
    return p.lock(() => {
      const latest = binding(p);
      if (latest?.phase !== 'moving' || latest.token !== current.token) throw Error('Move already resolved.');
      compare(p, current);
      unlinkSync(bindingFile(p));
      return { ...description(p), local: true, cancelled: true };
    });
  }
  if (!o.move && !o.use) return current ? homeInfo(current) : { ...description(p), local: true, machine: machine().id };
  const host = alias(o.move ?? o.use!);
  if (current && current.host !== host)
    throw Error('This computer already routes the project to ' + current.host + '.');
  if (current?.phase === 'ready') return homeInfo(current);
  if (o.use) {
    if (current || existsSync(p.dir)) throw Error('A local project already exists. Review home --move first.');
    const d = await destination(host);
    const info = await request<Identity>(host, { op: 'describe', project: p.name, target: d.machine });
    if (info.id !== p.name) throw Error('Wrong project returned.');
    const b: Binding = { ...d, ...info, phase: 'ready', at: stamp() };
    if (!o.preview)
      p.lock(() => {
        if (binding(p) || existsSync(p.dir)) throw Error('Notebook already exists.');
        bind(p, b);
      });
    return { ...homeInfo(b), preview: !!o.preview };
  }
  const meta = p.meta();
  authorize(meta, o.writer);
  if (current && !o.preview) {
    const r = await request<Reply>(host, ticket(p, current, 'probe'));
    if (r.accepted) return finishMove(p, current, r);
  }
  const tmp = mkdtempSync(join(tmpdir(), 'project-transfer-'));
  try {
    const out = exportProject(p, join(tmp, 'snapshot'), 'full', !!o.preview);
    if (o.preview)
      return {
        ...out,
        directory: undefined,
        host,
        writer: writerID(meta),
        linked: meta.linked,
        channel: meta.channel,
        notice:
          'The full snapshot includes saved context, captured messages, selected files and results. The source becomes read-only. Native sessions, credentials, hooks, Git history and machine settings remain here.',
      };
    if (o.checksum && out.checksum !== o.checksum)
      throw Error('Notebook changed since the preview. Review the new snapshot before moving.');
    if (out.bytes > 80 * 1024 * 1024)
      throw Error('Project exceeds the 80 MiB move limit. Use a reviewed manual snapshot.');
    if (current && out.checksum !== current.checksum) throw Error('Source no longer matches the pending move.');
    const b: Binding = current ?? {
      ...description(p),
      ...(await destination(host)),
      at: stamp(),
      checksum: out.checksum,
      phase: 'moving',
      token: uid(),
      sourceRevision: out.revision,
    };
    const manifest = readText(join(out.directory, 'manifest.json')),
      entries: Record<string, string> = {};
    for (const { path } of JSON.parse(manifest).files)
      entries[path] = readFileSync(safePath(out.directory, 'data/' + path)).toString('base64');
    const transfer: Transfer = {
      manifest,
      entries,
      owner: meta.owner,
      generation: meta.generation,
      channel: meta.channel,
      linked: meta.linked,
    };
    if (!current) {
      await request(host, ticket(p, b, 'probe'));
      p.transaction(o.writer, (now) => {
        compare(p, b);
        if (json(now) !== json(meta)) throw Error('Owner or channels changed. Check the notebook and try again.');
        bind(p, b);
      });
    }
    try {
      const reply = await request<Reply>(host, { ...ticket(p, b, 'receive'), transfer }, 180000);
      return await finishMove(p, b, reply);
    } catch (e) {
      throw Error(
        (e as Error).message +
          ' The source stays read-only. Repeat home ' +
          p.name +
          ' --move ' +
          host +
          ' to check the receipt.'
      );
    }
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}
export function enableCopy(p: Project, writer: string) {
  if (writer !== writerID(p.meta())) throw Error('Owner changed. Review mirror sharing first.');
  if (mirrorStatus(p).enabled) return mirrorStatus(p);
  return mirror(p, writer, 'enable');
}
