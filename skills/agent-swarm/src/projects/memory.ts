// An explicit Markdown interchange for cloud-only project memory. Only the index becomes shared context.
import { existsSync, mkdirSync, readdirSync, realpathSync } from 'node:fs';
import { resolve } from 'node:path';
import { type Changes, activity } from './notes.ts';
import { Project, atomic, digest, inside, json, readText, redact, root, runtime, safePath } from './storage.ts';

const sidecar = 'memory/notes.json';
const index = 'MEMORY.md',
  instructions = 'INSTRUCTIONS.md';
type Entry = { path: string; body: string };
interface Options {
  from?: string;
  to?: string;
  file?: string;
  at?: string;
  expect?: string;
  preview?: boolean;
  writer?: string;
}
function validate(entries: Entry[], dir: string) {
  const names = new Set<string>();
  let total = 0;
  if (!Array.isArray(entries) || entries.length > 256)
    throw Error('A memory pack can contain up to 256 Markdown files.');
  for (const f of entries) {
    if (typeof f.path !== 'string' || typeof f.body !== 'string' || !f.path.endsWith('.md') || f.body.includes('\0'))
      throw Error('Expected Markdown notes.');
    safePath(dir, f.path);
    const normalized = f.path.normalize().toLowerCase();
    if (names.has(normalized)) throw Error('Duplicate memory filename.');
    if (redact(f.body) !== f.body) throw Error('Possible credential in a memory file. Review the selected folder.');
    if (f.body.length > 200_000 || (total += Buffer.byteLength(f.body)) > 4 * 1024 * 1024)
      throw Error('Maximum 200,000 characters per note and 4 MiB per memory pack.');
    names.add(normalized);
  }
  return entries.map(({ path, body }) => ({ path, sha256: digest(body), bytes: Buffer.byteLength(body) }));
}
function loadFolder(from: string) {
  const dir = realpathSync(from),
    entries: Entry[] = [];
  let bytes = 0;
  function walk(rel: string, depth: number) {
    if (depth > 16) throw Error('Memory folder nesting exceeds 16 levels.');
    for (const f of readdirSync(rel ? safePath(dir, rel) : dir, { withFileTypes: true })) {
      if (f.name.startsWith('.')) continue;
      const path = rel ? rel + '/' + f.name : f.name;
      if (f.isSymbolicLink()) throw Error('Memory folders cannot contain symlinks.');
      if (f.isDirectory()) walk(path, depth + 1);
      else if (f.isFile() && path.endsWith('.md')) {
        const body = readText(safePath(dir, path), 800_000);
        if ((bytes += Buffer.byteLength(body)) > 4 * 1024 * 1024 || entries.length >= 256)
          throw Error('Select fewer memory notes.');
        entries.push({ path, body });
      }
    }
  }
  walk('', 0);
  entries.sort((a, b) => a.path.localeCompare(b.path));
  if (!entries.some((e) => e.path === index && e.body.trim()))
    throw Error('Select a folder with a nonempty MEMORY.md at its root.');
  return entries;
}
function readPack(p: Project, rev: string) {
  const extra: Entry[] = p.git(['ls-tree', '--name-only', rev, '--', sidecar]).trim()
    ? JSON.parse(p.read(sidecar, rev))
    : [];
  const entries = [{ path: index, body: p.read(index, rev) }, ...extra];
  const text = p.read(instructions, rev);
  if (text) entries.push({ path: instructions, body: text });
  return entries;
}
export function memory(p: Project, o: Options) {
  if ([o.from, o.to, o.file].filter(Boolean).length > 1) throw Error('Choose a single --from, --to or --file.');
  if (o.from) {
    if (o.at) throw Error('Use --expect to guard a memory update.');
    const entries = loadFolder(o.from);
    const files = validate(entries, p.live);
    return p.transaction(o.writer, () => {
      const rev = p.head;
      if (o.expect && p.revision(o.expect) !== rev) throw Error('Project changed since preview. Preview memory again.');
      const extra = entries.filter((e) => e.path !== index && e.path !== instructions);
      const old = p.get<Entry[]>(sidecar, []);
      const data: Changes = { [index]: entries.find((e) => e.path === index)!.body, [sidecar]: json(extra) };
      const instr = entries.find((e) => e.path === instructions);
      if (instr) data[instructions] = instr.body;
      const replaced = Object.keys(data).filter(
        (f) => p.read(f) !== data[f] && (f === sidecar ? old.length > 0 : !!p.read(f).trim())
      );
      const removed = old.filter((e) => !extra.some((x) => x.path === e.path)).map((e) => e.path);
      const changed = Object.keys(data).some((f) => p.read(f) !== data[f]);
      if (o.preview) return { preview: true, revision: rev, files, changed, replaced, removed };
      if (replaced.length && !o.expect)
        throw Error('Preview the changes first and use --expect REV to replace existing memory.');
      if (changed) {
        activity(p, data, 'Record project memory · ' + entries.length + ' Markdown files');
        p.save(data, 'Record approved project memory');
      }
      return { revision: p.head, changed, files, removed };
    });
  }
  if (o.expect) throw Error('--expect applies only when importing a memory folder.');
  const revision = p.revision(o.at);
  const entries = readPack(p, revision);
  const files = validate(entries, p.live);
  if (o.file) {
    const found = entries.find((e) => e.path === o.file);
    if (!found) throw Error('No memory file with that name at this revision.');
    return { revision, ...found };
  }
  if (o.to && !o.preview) {
    const folder = resolve(o.to);
    if (existsSync(folder) || inside(root, folder) || inside(runtime, folder))
      throw Error('Choose a new folder outside the project store.');
    mkdirSync(folder, { mode: 0o700 });
    for (const { path, body } of entries) atomic(safePath(folder, path), body);
  }
  return { revision, files, directory: o.to ? resolve(o.to) : undefined, preview: !!o.preview };
}
