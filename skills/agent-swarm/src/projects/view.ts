import { messageFiles } from './capture.ts';
import { type Project, channel } from './storage.ts';
import { type Message } from './claude-log.ts';
import { documents } from './notes.ts';
import { bounded } from './research.ts';
export function history(p: Project, count = 30) {
  return p
    .git(['log', '-n', String(bounded(count, 1, 500, 'Limit')), '--format=%H%x09%cI%x09%s'])
    .trim()
    .split('\n')
    .map((s) => {
      const [revision, at, description] = s.split('\t');
      return { revision, at, description };
    });
}
export function readDocument(p: Project, name: string, at?: string) {
  const revision = p.revision(at);
  const known: Record<string, string> = {
    ...documents,
    board: 'board.json',
    jobs: 'jobs.json',
    checkpoint: 'CHECKPOINT.md',
  };
  const path = Object.hasOwn(known, name)
    ? known[name]!
    : /^\d{4}-\d\d-\d\d$/.test(name)
      ? 'daily/' + name + '.md'
      : null;
  if (!path) throw Error('Choose a project note, board, jobs, checkpoint or YYYY-MM-DD.');
  return { path, revision, body: p.read(path, revision) };
}
export function archive(
  p: Project,
  op: 'messages' | 'files' | 'threads',
  options: { at?: string; channel?: string; limit?: number; offset?: number; thread?: string; query?: string }
) {
  const revision = p.revision(options.at);
  const source = channel(options.channel || JSON.parse(p.read('project.json', revision)).channel);
  const dir = 'conversations/' + source + '/';
  const limit = bounded(options.limit ?? 30, 1, 500, 'Limit'),
    offset = bounded(options.offset ?? 0, 0, Number.MAX_SAFE_INTEGER, 'Offset');
  if (options.thread && !/^[a-zA-Z0-9_:-]{1,190}$/.test(options.thread)) throw Error('Invalid thread ID.');
  const query = options.query?.toLowerCase();
  const index = JSON.parse(p.read(dir + 'index.json', revision));
  if (op === 'messages') {
    const items: Message[] = [];
    let total = 0;
    for (const path of messageFiles(index.parts)) {
      for (const line of p.read(dir + path, revision).split('\n')) {
        if (!line) continue;
        const m = JSON.parse(line) as Message;
        if ((options.thread && m.thread !== options.thread) || (query && !m.body.toLowerCase().includes(query)))
          continue;
        if (total >= offset && items.length < limit) items.push(m);
        total++;
      }
    }
    return { revision, channel: source, offset, total, next: total > offset + limit ? offset + limit : null, items };
  }
  const rows = (index[op] as unknown[]).filter((row) => !query || JSON.stringify(row).toLowerCase().includes(query));
  return {
    revision,
    channel: source,
    offset,
    total: rows.length,
    next: rows.length > offset + limit ? offset + limit : null,
    items: rows.slice(offset, offset + limit),
  };
}
