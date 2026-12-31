import { existsSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { type Project, digest, json, key, redact, stamp } from './storage.ts';

export const documents = {
  goal: 'PROJECT.md',
  instructions: 'INSTRUCTIONS.md',
  memory: 'MEMORY.md',
  decision: 'DECISIONS.md',
  experiment: 'EXPERIMENTS.md',
  handoff: 'HANDOFF.md',
};
export type NoteKind = keyof typeof documents;
export type Changes = Record<string, string | Buffer>;
export interface Job {
  id: string;
  description: string;
  status: 'queued' | 'running' | 'done' | 'stopped' | 'unknown';
  at: string;
  check: string;
}
export interface Claim {
  id: string;
  task: string;
  by: string;
  state: 'claimed' | 'published' | 'released';
  at: string;
  result?: string;
}
export type Board = Record<string, Claim>;
export type Jobs = Record<string, Job>;
export function compact(text: string, n: number) {
  return text.length <= n ? text : text.slice(0, n) + '\n[… excerpt, read the source for the rest]';
}
export function line(text: string, n = 180) {
  return compact(text.trim().replace(/\s+/g, ' '), n).split('\n')[0]!;
}
export function append(p: Project, changes: Changes, file: string, content: string) {
  changes[file] = String(changes[file] ?? p.read(file)) + content;
}
export function activity(p: Project, changes: Changes, description: string, at = stamp()) {
  const file = 'daily/' + at.slice(0, 10) + '.md';
  append(p, changes, file, `- ${at.slice(11, 19)} UTC · ${line(redact(description), 500)}\n`);
}
function asNote(kind: string) {
  if (!Object.hasOwn(documents, kind)) throw Error('Expected ' + Object.keys(documents).join(', '));
  return kind as NoteKind;
}
export function note(
  p: Project,
  writer: string | undefined,
  what: string,
  text: string,
  replace = false,
  expect?: string
) {
  const kind = asNote(what);
  if (!text.trim()) throw Error('Provide the note after -- or on stdin.');
  if (text.length > 200_000) throw Error('A note can be at most 200,000 characters.');
  return p.transaction(writer, () => {
    if (expect && p.revision(expect) !== p.head)
      throw Error('The project changed. Read the new snapshot before replacing this note.');
    const at = stamp(),
      file = documents[kind],
      changes: Changes = {};
    const content = redact(text.trim());
    if (replace) changes[file] = content + '\n';
    else append(p, changes, file, `\n## ${at}\n\n${content}\n`);
    activity(p, changes, `${replace ? 'Replaced' : 'Added'} ${kind} · ${line(content)}`, at);
    p.save(changes, 'Record ' + kind);
    return { file, redacted: content !== text.trim(), revision: p.head };
  });
}
export function board(
  p: Project,
  writer: string | undefined,
  action: string,
  name: string,
  author: string,
  text: string
) {
  const id = key(name, 'task'),
    by = key(author, 'worker');
  return p.transaction(writer, () => {
    const items = p.get<Board>('board.json');
    const old = items[id],
      at = stamp();
    if (action === 'claim') {
      if (old && old.state !== 'released') {
        if (old.by === by && old.task === text && old.state === 'claimed') return old;
        throw Error(`${id} is already ${old.state} by ${old.by}.`);
      }
      if (!text.trim()) throw Error('Describe the task.');
      items[id] = { id, by, task: redact(text), state: 'claimed', at };
    } else {
      if (old?.state !== 'claimed' || old.by !== by) throw Error('Only the current claimant can release or publish.');
      if (action === 'publish' && text.trim()) items[id] = { ...old, state: 'published', at, result: redact(text) };
      else if (action === 'release') items[id] = { ...old, state: 'released', at };
      else throw Error('Supply a publish result or release the task.');
    }
    const changes: Changes = { 'board.json': json(items) };
    activity(p, changes, `${by} · ${items[id]!.state} ${id} · ${line(text)}`);
    p.save(changes, action + ' ' + id);
    return items[id]!;
  });
}
export function job(p: Project, writer: string | undefined, id: string, state: string, text: string, check?: string) {
  key(id, 'job ID');
  if (!['running', 'queued', 'done', 'stopped', 'unknown'].includes(state))
    throw Error('Use running, queued, done, stopped or unknown.');
  return p.transaction(writer, () => {
    const all = p.get<Jobs>('jobs.json');
    const description = text || all[id]?.description;
    if (!description) throw Error('Describe this job.');
    all[id] = {
      id,
      status: state as Job['status'],
      description: redact(description),
      check: redact(check ?? all[id]?.check ?? ''),
      at: stamp(),
    };
    const changes: Changes = { 'jobs.json': json(all) };
    activity(p, changes, `Job ${id} · ${state} · ${line(description)}`);
    p.save(changes, 'Record job ' + id);
    return all[id];
  });
}
export function recent(p: Project, count = 7) {
  const dir = join(p.dir, 'daily');
  if (!existsSync(dir)) return '';
  return readdirSync(dir)
    .filter((n) => /^\d{4}-\d\d-\d\d\.md$/.test(n))
    .sort()
    .slice(-count)
    .map((n) => '## ' + n.slice(0, 10) + '\n' + p.read('daily/' + n))
    .join('\n');
}

// Shared work starts from an explicit revision. Nothing here reads today's files for a past run.
export function shared(p: Project, rev: string) {
  const items = JSON.parse(p.read('board.json', rev)) as Board;
  const sections = ['PROJECT.md', 'INSTRUCTIONS.md', 'MEMORY.md', 'DECISIONS.md', 'HANDOFF.md', 'jobs.json']
    .map((path) => {
      const body = p.read(path, rev).trim();
      return body && body !== '{}' ? { path, body: compact(body, 20_000), sha256: digest(body) } : null;
    })
    .filter((x) => x !== null);
  const published = Object.values(items)
    .filter((x) => x.state !== 'released')
    .sort((a, b) => b.at.localeCompare(a.at));
  if (published.length) {
    const body = json(published);
    sections.push({ path: 'board.json', body: compact(body, 20_000), sha256: digest(body) });
  }
  return sections;
}
export function brief(p: Project, at?: string) {
  const rev = p.revision(at);
  return { revision: rev, sections: shared(p, rev) };
}

export function search(p: Project, query: string, at?: string, limit = 30) {
  if (!query.trim() || query.length > 500) throw Error('Supply a short search term.');
  const rev = p.revision(at);
  let files = p
    .git(['ls-tree', '-r', '--name-only', '-z', rev])
    .split('\0')
    .filter((f) =>
      /^(?:[A-Z]+\.md|daily\/.*\.md|board\.json|jobs\.json|memory\/notes\.json|conversations\/.*\.(?:md|jsonl)|legacy\/[a-f0-9]{16}\/[^/]+\.md|workers\/[^/]+\/(?:answer|task)\.md|experiments\/.*\.json)$/.test(
        f
      )
    );
  // Narrow a large history in Git first. For Unicode queries keep JavaScript's case folding.
  if (files.length > 32 && /^[\x20-\x7e]+$/.test(query)) {
    const matches = new Set<string>();
    for (let i = 0; i < files.length; i += 128) {
      const paths = files.slice(i, i + 128);
      const names = p
        .git(['grep', '--threads=2', '--no-textconv', '-lizF', '-e', query, rev, '--', ...paths])
        .split('\0');
      for (const name of names) if (name.startsWith(rev + ':')) matches.add(name.slice(rev.length + 1));
    }
    files = files.filter((f) => matches.has(f));
  }
  const hits: { file: string; line: number; excerpt: string }[] = [];
  const needle = query.toLowerCase();
  for (const file of files) {
    const lines = p.read(file, rev).split('\n');
    for (let i = 0; i < lines.length; i++) {
      const row = lines[i]!,
        index = row.toLowerCase().indexOf(needle);
      if (index < 0) continue;
      hits.push({ file, line: i + 1, excerpt: row.slice(Math.max(index - 90, 0), index + needle.length + 160) });
      if (hits.length >= limit) return { revision: rev, hits, limited: true };
    }
  }
  return { revision: rev, hits, limited: false };
}
