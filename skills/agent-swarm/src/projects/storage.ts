import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  linkSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { HOME } from '../store.ts';
import { publishIfEnabled } from './mirror.ts';

export const root = resolve(HOME, 'projects');
export const runtime = resolve(HOME, 'project-runtime');
export const stamp = () => new Date().toISOString();
export const uid = () => randomUUID().replaceAll('-', '').slice(0, 16);
export const digest = (s: string | Buffer) => createHash('sha256').update(s).digest('hex');
export const json = (v: unknown) => JSON.stringify(v, null, 2) + '\n';

export function key(input: unknown, label = 'name'): string {
  if (
    typeof input !== 'string' ||
    !/^[a-z0-9][a-z0-9_-]{0,62}$/.test(input) ||
    ['constructor', 'prototype'].includes(input)
  )
    throw Error(
      `Invalid ${label}. Use 1–63 lowercase letters, digits, underscores or dashes, starting with a letter or digit.`
    );
  return input;
}
export function channel(input: unknown) {
  if (typeof input !== 'string' || !/^chan_[a-zA-Z0-9_-]{1,120}$/.test(input))
    throw Error('Expected the Claude Project ID (chan_…).');
  return input;
}
export function inside(parent: string, child: string) {
  const part = relative(parent, child);
  return part === '' || !(part === '..' || part.startsWith('../') || part.startsWith('/'));
}
export function folder(path: string) {
  mkdirSync(path, { recursive: true, mode: 0o700 });
  if (!lstatSync(path).isDirectory()) throw Error('Expected a private directory at ' + path);
  return path;
}
export function atomic(path: string, data: string | Buffer) {
  folder(dirname(path));
  const tmp = join(dirname(path), '.tmp-' + uid());
  writeFileSync(tmp, data, { mode: 0o600, flag: 'wx', flush: true });
  renameSync(tmp, path);
}
export function safePath(root: string, path: string) {
  if (
    !path ||
    path.includes('\\') ||
    /[\x00-\x1f\x7f:]/.test(path) ||
    path.split('/').some((s) => !s || s.startsWith('.') || s.endsWith('.') || s.endsWith(' ') || s.length > 230)
  ) {
    throw Error('Unsafe path in project data');
  }
  let file = root;
  for (const part of path.split('/')) {
    file = join(file, part);
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw Error('Project paths cannot contain links');
  }
  return file;
}
export function readText(path: string, limit = 16 * 1024 * 1024) {
  const st = lstatSync(path);
  if (!st.isFile() || st.nlink !== 1 || st.size > limit)
    throw Error(`Expected a regular, unlinked file of at most ${limit} bytes`);
  const bytes = readFileSync(path);
  if (bytes.includes(0)) throw Error('Expected text, received binary data');
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}
export function redact(text: string): string {
  return text
    .replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, '[private key removed]')
    .replace(
      /\b(?:sk-(?:ant-)?[a-zA-Z0-9_-]{12,}|github_pat_[\w-]{15,}|gh[pousr]_\w{15,}|xox[abprs]-[\w-]{10,}|AKIA[A-Z0-9]{16}|hf_\w{20,}|xai-[\w-]{20,}|AIza[\w-]{30,})\b/g,
      '[secret removed]'
    )
    .replace(
      /((?:authorization|bearer|password|api[_-]?key|access[_-]?token|refresh[_-]?token|sessionkey|cookie|secret)(?:"|')?\s*[:=]\s*["']?(?:bearer\s+)?)[^\s,;"']+/gi,
      '$1[redacted]'
    )
    .replace(/\bBearer\s+[a-z0-9_.=/-]{8,}/gi, 'Bearer [redacted]');
}
export function processAlive(pid: number) {
  if (!Number.isSafeInteger(pid) || pid < 2) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'EPERM';
  }
}

// The lock covers short file transactions only. Inference and subprocess waits always happen outside it.
export function locked<T>(path: string, action: () => T): T {
  folder(dirname(path));
  const own = path + '.' + uid();
  writeFileSync(own, String(process.pid), { mode: 0o600, flag: 'wx' });
  const until = Date.now() + 30_000;
  const signal = new Int32Array(new SharedArrayBuffer(4));
  try {
    for (;;) {
      try {
        linkSync(own, path);
        break;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        try {
          const prev = readFileSync(path, 'utf8');
          if (!processAlive(Number(prev))) {
            // A reaper can die too. Give its lock the same recovery as the writer's.
            locked(path + '.reap-' + Number(prev), () => {
              if (readFileSync(path, 'utf8') === prev) unlinkSync(path);
            });
          }
        } catch (e) {
          if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
        }
        if (Date.now() > until) throw Error('Another writer is busy. Try again shortly.');
        Atomics.wait(signal, 0, 0, 30);
      }
    }
    try {
      return action();
    } finally {
      unlinkSync(path);
    }
  } finally {
    unlinkSync(own);
  }
}

export type ProjectMeta = {
  format: 1;
  id: string;
  title: string;
  created: string;
  owner: string;
  generation: number;
  channel?: string;
  follow?: boolean;
  linked?: string[]; // more Claude Projects writing to the same notebook
  homeImport?: string;
  transfer?: { target: string; created: string; source: string };
};
export const channels = (m: ProjectMeta) => (m.channel ? [m.channel, ...(m.linked ?? [])] : []);
export const writerID = (m: ProjectMeta) => m.owner + '@' + m.generation;
export function authorize(meta: ProjectMeta, writer?: string) {
  if (meta.transfer) throw Error('Project frozen for handoff. Accept or cancel the handoff first.');
  if (!writer && meta.owner === 'local' && meta.generation === 1) return;
  if (writer !== writerID(meta))
    throw Error('Stale or missing writer. Use the current owner@generation from the approved handoff.');
}

export class Project {
  readonly dir: string;
  readonly live: string;
  readonly name: string;
  constructor(name: string, store?: string) {
    this.name = key(name, 'project ID');
    this.dir = join(store ? join(store, 'projects') : root, name);
    this.live = join(store ? join(store, 'project-runtime') : runtime, name);
  }
  git(args: string[], input?: string | Buffer) {
    // Never use the caller's repository, index, signing, hooks or configured remotes.
    const result = spawnSync(
      'git',
      [
        '-C',
        this.dir,
        '-c',
        'core.hooksPath=/dev/null',
        '-c',
        'user.name=Swarm Projects',
        '-c',
        'user.email=local@swarm.invalid',
        '-c',
        'commit.gpgSign=false',
        '-c',
        'gc.auto=512',
        '-c',
        'gc.autoDetach=false',
        '-c',
        'gc.pruneExpire=never',
        ...args,
      ],
      {
        env: {
          PATH: process.env.PATH,
          HOME: this.live,
          GIT_CONFIG_GLOBAL: '/dev/null',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_TERMINAL_PROMPT: '0',
          GIT_LITERAL_PATHSPECS: '1',
          LC_ALL: 'C',
        },
        input,
        encoding: 'utf8',
        maxBuffer: 64 * 1024 * 1024,
      }
    );
    if (result.error) throw result.error;
    if (args[0] === 'grep' && result.status === 1) return '';
    if (result.status !== 0) throw Error('Project history: ' + (result.stderr.trim() || 'Git failed'));
    return result.stdout;
  }
  get head() {
    return this.git(['rev-parse', 'HEAD']).trim();
  }
  revision(at?: string) {
    if (!at || at === 'HEAD') return this.head;
    if (/^[0-9a-f]{7,40}$/.test(at)) return this.git(['rev-parse', '--verify', at + '^{commit}']).trim();
    if (!/^\d{4}-\d\d-\d\d(?:T[\d:.+-]+Z?)?$/.test(at) || isNaN(Date.parse(at)))
      throw Error('Use a commit ID or ISO date for --at.');
    const rev = this.git(['rev-list', '-1', '--before=' + (at.length === 10 ? at + 'T23:59:59Z' : at), 'HEAD']).trim();
    if (!rev) throw Error('No snapshot on or before that date.');
    return rev;
  }
  read(path: string, rev?: string): string {
    const file = safePath(this.dir, path);
    if (rev) {
      if (!/^[0-9a-f]{40,64}$/.test(rev)) throw Error('Invalid snapshot');
      return this.git(['show', rev + ':' + path]);
    }
    return existsSync(file) ? readText(file, 64 * 1024 * 1024) : '';
  }
  get<T>(path: string, fallback?: T): T {
    const raw = this.read(path);
    if (!raw && fallback !== undefined) return fallback;
    if (!raw) throw Error(`Missing ${path} in ${this.name}`);
    return JSON.parse(raw) as T;
  }
  meta(): ProjectMeta {
    if (
      !lstatSync(this.dir, { throwIfNoEntry: false })?.isDirectory() ||
      !lstatSync(join(this.dir, '.git'), { throwIfNoEntry: false })?.isDirectory()
    ) {
      throw Error(`Unknown project ${this.name}. Use swarm-project init ${this.name} first.`);
    }
    const meta = this.get<ProjectMeta>('project.json');
    if (meta.id !== this.name || meta.format !== 1) throw Error('Invalid project identity or format');
    return meta;
  }
  lock<T>(fn: () => T) {
    return locked(join(this.live, 'lock'), fn);
  }
  checkChannel(id: string) {
    channel(id);
    const other = projects().find((n) => n !== this.name && channels(new Project(n).meta()).includes(id));
    if (other) throw Error('This Claude Project already belongs to ' + other + '. Use that project ID.');
  }
  // A notebook's own lock cannot exclude a concurrent claim from another notebook.
  withChannels<T>(ids: string[], fn: () => T) {
    if (!ids.length) return fn();
    return locked(join(runtime, 'channels.lock'), () => {
      for (const id of ids) this.checkChannel(id);
      return fn();
    });
  }
  // Recover an interrupted file batch before readers see it. Only paths in the local journal are touched.
  recover() {
    const journal = join(this.live, 'writing.json');
    if (!existsSync(journal)) return;
    const paths = JSON.parse(readText(journal, 64 * 1024 * 1024)) as string[];
    this.flush(paths, 'Finish interrupted write');
  }
  private flush(paths: string[], reason: string) {
    for (const path of paths) {
      const file = safePath(this.dir, path);
      const pending = safePath(join(this.live, 'pending'), path);
      if (existsSync(pending)) {
        folder(dirname(file));
        renameSync(pending, file);
      }
    }
    this.git(['add', '--force', '--pathspec-from-file=-', '--pathspec-file-nul'], paths.join('\0') + '\0');
    // Respect separately staged user files. A local checkpoint only commits the named paths.
    const staged = new Set(this.git(['diff', '--cached', '--name-only', '-z']).split('\0'));
    if (paths.some((f) => staged.has(f))) {
      this.git(
        ['commit', '-q', '--no-verify', '--only', '-m', reason, '--pathspec-from-file=-', '--pathspec-file-nul'],
        paths.join('\0') + '\0'
      );
    }
    unlinkSync(join(this.live, 'writing.json'));
    publishIfEnabled(this, paths);
  }
  assertLocal() {
    if (existsSync(join(this.live, 'home.json')))
      throw Error('This notebook has a remote home. Use its owner for writes.');
  }
  save(files: Record<string, string | Buffer>, reason: string) {
    this.assertLocal();
    const paths = Object.keys(files);
    if (!paths.length) return;
    const pending = folder(join(this.live, 'pending'));
    for (const path of paths) {
      safePath(this.dir, path);
      atomic(safePath(pending, path), files[path]!);
    }
    atomic(join(this.live, 'writing.json'), json(paths));
    this.flush(paths, reason);
  }
  transaction<T>(writer: string | undefined, fn: (meta: ProjectMeta) => T) {
    return this.lock(() => {
      this.recover();
      this.assertLocal();
      const meta = this.meta();
      authorize(meta, writer);
      return fn(meta);
    });
  }
  init(
    title: string,
    owner = 'local',
    source?: string,
    extra: Record<string, string | Buffer> = {},
    transfer?: Pick<ProjectMeta, 'linked' | 'generation' | 'homeImport'>
  ) {
    key(owner, 'owner');
    if (!title.trim() || title.length > 220 || /[\r\n]/.test(title)) throw Error('Use a short, single-line title.');
    const create = () => {
      this.assertLocal();
      if (existsSync(this.dir)) throw Error('Project already exists. Choose a new ID.');
      folder(this.dir);
      chmodSync(this.dir, 0o700);
      this.git(['init', '--quiet', '--initial-branch=main']);
      const meta: ProjectMeta = {
        format: 1,
        id: this.name,
        title,
        created: stamp(),
        owner,
        generation: transfer?.generation ?? 1,
        linked: transfer?.linked,
        homeImport: transfer?.homeImport,
        channel: source,
      };
      this.save(
        {
          'PROJECT.md': '# ' + title + '\n',
          'INSTRUCTIONS.md': '',
          'MEMORY.md': '',
          'HANDOFF.md': '',
          'DECISIONS.md': '',
          'EXPERIMENTS.md': '',
          'board.json': '{}\n',
          'jobs.json': '{}\n',
          ...extra,
          'project.json': json(meta),
        },
        'Create project'
      );
      return { ...meta, path: realpathSync(this.dir), writer: writerID(meta), revision: this.head };
    };
    return this.lock(() => this.withChannels(source ? [source, ...(transfer?.linked ?? [])] : [], create));
  }
}

export function projects() {
  if (!existsSync(root)) return [];
  return readdirSync(root)
    .filter((n) => /^[a-z0-9][a-z0-9_-]{0,62}$/.test(n) && existsSync(join(root, n, 'project.json')))
    .sort();
}
