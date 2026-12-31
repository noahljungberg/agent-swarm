// A read-only view for the laptop. Never execute, import or lock anything from the sync folder.
import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { HOME } from '../store.ts';
import {
  type Project,
  atomic,
  digest,
  folder,
  json,
  key,
  readText,
  redact,
  safePath,
  stamp,
  writerID,
} from './storage.ts';
import { type Jobs, type Board, line } from './notes.ts';
import type { Run } from './runs.ts';

export const outgoing = (id: string) => safePath(HOME, 'travel/out/' + key(id));
export const inbox = (host: string, id: string) => safePath(HOME, 'travel/in/' + key(host) + '/' + key(id));
export const fallback = (host: string, id: string) => safePath(HOME, 'travel/cache/' + key(host) + '/' + key(id));
const enabled = (p: Project) => join(p.live, 'mirror.json');
const fault = (p: Project) => join(p.live, 'mirror-error.json');
const manifest = 'MANIFEST.json';
const current = 'CURRENT.json';
const allowed = (path: string) =>
  /^(?:PROJECT|MEMORY|INSTRUCTIONS|DECISIONS|EXPERIMENTS|HANDOFF)\.md$/.test(path) ||
  ['board.json', 'jobs.json', 'memory/notes.json'].includes(path) ||
  /^workers\/w-[a-f0-9]{16}\/(?:answer\.md|artifacts\/.+)$/.test(path);
type FileIndex = Record<string, string>;
interface Index {
  format: 1;
  project: string;
  revision: string;
  files: FileIndex;
  updated: string;
  writer: string;
}
export interface Replica {
  index: Index;
  data: Record<string, string>;
}
export function overview(p: Project) {
  const meta = p.meta();
  const recent = ['workers', 'experiments']
    .flatMap((d) => {
      const dir = join(p.dir, d);
      return existsSync(dir)
        ? readdirSync(dir)
            .filter((id) => /^[wr]-[a-f0-9]{16}$/.test(id))
            .map((id) => {
              const r = p.get<Run & { best?: { id: string; score?: number }; reason?: string }>(
                d + '/' + id + '/run.json'
              );
              return {
                id,
                status: r.status,
                chat: r.chat,
                turn: r.turn,
                host: r.host,
                engine: r.engine,
                model: r.model ?? r.resolvedModel,
                at: r.ended ?? r.created,
                needsReview: r.deliveryUncertain || r.status === 'interrupted' || r.status === 'failed',
                error: r.error ? line(redact(r.error), 250) : undefined,
                best: r.best,
                reason: r.reason,
              };
            })
        : [];
    })
    .sort((a, b) => b.at.localeCompare(a.at));
  const jobs = Object.values(p.get<Jobs>('jobs.json')).filter((j) => !['stopped', 'done'].includes(j.status));
  const claims = Object.values(p.get<Board>('board.json')).filter((c) => c.state === 'claimed');
  const chats = p
    .get<{
      chats: Array<{
        name: string;
        owns: string;
        latest: string;
        lastSuccess?: string;
        turns: number;
        engine: string;
        model?: string;
      }>;
    }>('chats.json', { chats: [] })
    .chats.map((c) => ({
      name: c.name,
      owns: c.owns,
      latest: c.latest,
      lastSuccess: c.lastSuccess,
      turns: c.turns,
      engine: c.engine,
      model: c.model,
    }));
  return {
    project: p.name,
    title: meta.title,
    writer: writerID(meta),
    revision: p.head,
    at: stamp(),
    frozen: !!meta.transfer,
    handoff: line(redact(p.read('HANDOFF.md')), 1500),
    jobs,
    claims,
    chats,
    running: recent.filter((x) => x.status === 'running'),
    review: recent.filter((x) => x.needsReview).slice(0, 10),
    recent: recent.filter((x) => x.status !== 'running').slice(0, 12),
  };
}
export type Overview = ReturnType<typeof overview>;
function markdown(r: Overview) {
  const list = (a: string[]) => (a.length ? a.map((x) => '- ' + x).join('\n') : 'None recorded.');
  const describe = (x: Overview['recent'][number]) =>
    [x.id, x.chat ?? x.engine ?? 'research', x.host, x.status, x.at, x.error].filter(Boolean).join(' · ');
  return (
    [
      '# ' + r.title,
      'Last saved ' + r.at + ' · ' + r.writer + ' · ' + r.revision.slice(0, 10),
      'This copy can be stale. Check the home machine before restarting work or changing a job.',
      '## Next steps',
      r.handoff || 'No handoff note yet.',
      '## In progress',
      list(r.running.map(describe)),
      '## External jobs to verify',
      list(r.jobs.map((j) => [j.id, j.status, j.description, j.check].filter(Boolean).join(' · '))),
      '## Needs review',
      list(r.review.map(describe)),
      '## Specialists',
      list(r.chats.map((c) => [c.name, c.owns, c.engine, c.model, c.latest].filter(Boolean).join(' · '))),
      '## Recent results',
      list(
        r.recent.map((x) =>
          x.status === 'succeeded' && x.id.startsWith('w-')
            ? '[' + describe(x) + '](workers/' + x.id + '/answer.md)'
            : describe(x)
        )
      ),
      '## Open claims',
      list(r.claims.map((c) => c.id + ' · ' + c.by + ' · ' + line(c.task, 200))),
    ].join('\n\n') + '\n'
  );
}
export function readIndex(dir: string, project: string) {
  const file = safePath(dir, manifest);
  if (!existsSync(file)) return;
  const index = JSON.parse(readText(file, 8 * 1024 * 1024)) as Index;
  validate(index, project, dir);
  return index;
}
function validate(index: Index, project: string, dir: string) {
  if (
    index?.format !== 1 ||
    index.project !== project ||
    !/^[a-f0-9]{40,64}$/.test(index.revision) ||
    !index.files ||
    !index.files[current] ||
    !index.files['RETURN.md'] ||
    Object.keys(index.files).length > 30000
  )
    throw Error('Invalid mirror index.');
  for (const [path, sum] of Object.entries(index.files)) {
    if ((!allowed(path) && path !== current && path !== 'RETURN.md') || !/^([a-f0-9]{64})$/.test(sum))
      throw Error('Unexpected mirror file.');
    safePath(dir, path);
  }
}
function publish(p: Project, paths?: string[]) {
  const dest = folder(outgoing(p.name));
  const prev = readIndex(dest, p.name);
  const all = !prev || !paths || existsSync(fault(p));
  const changed = all ? p.git(['ls-tree', '-r', '--name-only', '-z', 'HEAD']).split('\0') : paths!;
  const files: FileIndex = all ? {} : { ...prev.files };
  const save = (path: string, text: string) => {
    const data = [current, 'board.json', 'jobs.json', 'memory/notes.json'].includes(path)
      ? JSON.stringify(JSON.parse(text), (_key, value) => (typeof value === 'string' ? redact(value) : value), 2) + '\n'
      : redact(text);
    const sha = digest(data);
    if (all || files[path] !== sha || !existsSync(safePath(dest, path))) atomic(safePath(dest, path), data);
    files[path] = sha;
  };
  for (const path of changed) if (allowed(path)) save(path, p.read(path));
  const summary = overview(p);
  save('RETURN.md', markdown(summary));
  save(current, json(summary));
  const index: Index = {
    format: 1,
    project: p.name,
    revision: summary.revision,
    updated: summary.at,
    writer: summary.writer,
    files,
  };
  validate(index, p.name, dest);
  atomic(safePath(dest, manifest), json(index));
  if (existsSync(fault(p))) unlinkSync(fault(p));
  return { directory: dest, revision: index.revision, updated: index.updated, files: Object.keys(files).length };
}
// Called after the local commit. A failed replica must not turn a successful worker into a retry.
export function publishIfEnabled(p: Project, paths: string[]) {
  if (!existsSync(enabled(p))) return;
  try {
    const m = p.meta();
    if (JSON.parse(readText(enabled(p))).writer !== writerID(m))
      throw Error('Owner changed. Review the mirror destination before enabling it again.');
    publish(p, paths);
  } catch (e) {
    try {
      atomic(fault(p), json({ at: stamp(), error: redact((e as Error).message) }));
    } catch {
      /* Local history is still authoritative. */
    }
  }
}
export function mirrorStatus(p: Project) {
  const on = existsSync(enabled(p)) && JSON.parse(readText(enabled(p))).writer === writerID(p.meta());
  const dir = outgoing(p.name);
  const index = existsSync(dir) ? readIndex(dir, p.name) : undefined;
  return {
    enabled: on,
    directory: dir,
    revision: index?.revision,
    updated: index?.updated,
    files: Object.keys(index?.files ?? {}).length,
    error: existsSync(fault(p)) ? JSON.parse(readText(fault(p))) : undefined,
  };
}
export function mirror(p: Project, writer?: string, action?: string) {
  if (!action) return mirrorStatus(p);
  if (!['enable', 'disable'].includes(action)) throw Error('Choose enable or disable.');
  return p.transaction(writer, (m) => {
    if (action === 'disable') {
      if (existsSync(enabled(p))) unlinkSync(enabled(p));
      return { ...mirrorStatus(p), notice: 'Publishing stopped. Existing copies remain on each device.' };
    }
    const result = publish(p);
    atomic(enabled(p), json({ writer: writerID(m) }));
    return { enabled: true, ...result };
  });
}
export function pack(p: Project, known: FileIndex): Replica {
  return p.lock(() => {
    p.recover();
    if (!mirrorStatus(p).enabled) throw Error('Enable this project mirror on its home machine first.');
    const dir = outgoing(p.name);
    let index = readIndex(dir, p.name);
    if (!index || index.revision !== p.head) {
      publish(p);
      index = readIndex(dir, p.name)!;
    }
    const data: Record<string, string> = {};
    let size = 0;
    for (const [path, sha] of Object.entries(index.files)) {
      if (known[path] === sha) continue;
      const body = readText(safePath(dir, path));
      if (digest(body) !== sha) throw Error('Mirror changed. Refresh it before syncing.');
      size += Buffer.byteLength(body);
      if (size > 60 * 1024 * 1024) throw Error('Use Syncthing for this large copy.');
      data[path] = body;
    }
    return { index, data };
  });
}
export function applyReplica(dest: string, project: string, { index, data }: Replica) {
  validate(index, project, dest);
  const paths = Object.keys(data);
  for (const [path, sum] of Object.entries(index.files)) {
    const text = Object.hasOwn(data, path) ? data[path] : readText(safePath(dest, path));
    if (typeof text !== 'string' || digest(text) !== sum) throw Error('Mirror checksum failed for ' + path);
  }
  for (const path of paths) if (!Object.hasOwn(index.files, path)) throw Error('Unlisted mirror file.');
  folder(dest);
  for (const path of paths) atomic(safePath(dest, path), data[path]!);
  atomic(safePath(dest, manifest), json(index));
  return {
    project,
    revision: index.revision,
    changed: paths.length,
    files: Object.keys(index.files).length,
    directory: dest,
  };
}
export function verifiedIndex(dir: string, project: string) {
  const index = readIndex(dir, project);
  if (!index) return;
  for (const [path, sum] of Object.entries(index.files)) {
    if (digest(readText(safePath(dir, path), 64 * 1024 * 1024)) !== sum) throw Error('Still waiting for ' + path);
  }
  return index;
}
export function cached(host: string, project: string) {
  const copies = [inbox(host, project), fallback(host, project)].flatMap((dir) => {
    try {
      const index = verifiedIndex(dir, project);
      if (!index) return [];
      const data = readText(safePath(dir, current));
      if (digest(data) !== index.files[current]) return [];
      const r = JSON.parse(data) as Overview;
      if (r.project !== project || r.revision !== index.revision || r.writer !== index.writer) return [];
      return [
        {
          ...r,
          home: host,
          offline: true,
          directory: dir,
          checkedAt: index.updated,
          warning: 'Saved copy only. Verify live jobs before acting.',
        },
      ];
    } catch {
      return [];
    }
  });
  const result = copies.sort((a, b) => b.checkedAt.localeCompare(a.checkedAt))[0];
  if (!result) throw Error('No complete offline snapshot yet. Run sync ' + project + ' when connected.');
  return result;
}
