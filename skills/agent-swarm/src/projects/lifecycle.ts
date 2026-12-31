import { spawn, spawnSync } from 'node:child_process';
import { existsSync, readdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as sleep } from 'node:timers/promises';
import { terminateGroup } from '../process-group.ts';
import { activity, compact, type Board, type Changes } from './notes.ts';
import { check, type Control } from './providers.ts';
import { Project, atomic, authorize, digest, json, key, processAlive, readText, redact, stamp } from './storage.ts';

export interface Activity {
  id: string;
  writer: string;
  created: string;
  deadline: number;
  status: 'running' | 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
  parent?: string;
  chat?: string;
  turn?: number;
  from?: string;
  host?: string;
  requestHash?: string;
  reused?: boolean;
  publish?: string;
  deliveryUncertain?: boolean;
  ended?: string;
  error?: string;
}
interface Runner {
  id: string;
  writer: string;
  pid?: number;
  providerPid?: number;
  providerStart?: string;
  parent?: string;
  chat?: string;
  after?: string;
  created: string;
}
export const worker = (id: string) => /^w-[a-f0-9]{16}$/.test(id);
export function directory(id: string) {
  key(id, 'run ID');
  if (worker(id)) return 'workers/' + id + '/';
  if (/^r-[a-f0-9]{16}$/.test(id)) return 'experiments/' + id + '/';
  throw Error('Expected a worker or research ID.');
}
export const record = (id: string) => directory(id) + 'run.json';
export const activityOf = <T extends Activity = Activity>(p: Project, id: string) => p.get<T>(record(id));
// The request ID is scoped to the current notebook and writer. The terminal record is its durable receipt.
export function reservation<T extends Activity>(
  p: Project,
  prefix: 'w' | 'r',
  writer: string,
  request: string | undefined,
  context: unknown
) {
  if (request === undefined) return;
  const suffix = '-' + digest(json([p.name, writer, key(request, 'request ID')])).slice(0, 16);
  const id = prefix + suffix;
  const other = (prefix === 'w' ? 'r' : 'w') + suffix;
  if (p.read(record(other))) throw Error('Request ID already used for ' + other + '.');
  const requestHash = digest(json(context));
  if (!p.read(record(id))) return { id, requestHash };
  const prior = activityOf<T>(p, id);
  if (prior.writer !== writer || prior.requestHash !== requestHash)
    throw Error('Request ID already used with different parameters. Check ' + id + '.');
  return { id, requestHash, prior: { ...prior, reused: true } };
}
const marker = (p: Project, id: string) => join(p.live, 'active', key(id) + '.json');
const cancelled = (p: Project, id: string) => join(p.live, 'cancel', key(id));
const getRunner = (p: Project, id: string): Runner => JSON.parse(readText(marker(p, id)));
function providerStart(pid: number) {
  const info = spawnSync('ps', ['-p', String(pid), '-o', 'pgid=', '-o', 'lstart='], {
    encoding: 'utf8',
    env: { PATH: process.env.PATH, LC_ALL: 'C', TZ: 'UTC' },
    timeout: 1000,
  });
  if (info.status !== 0) return;
  const group = /^(\d+)\s+(.+)$/.exec(info.stdout.trim());
  if (group && Number(group[1]) === pid) return group[2];
}
const runnerAlive = (r: Runner) => r.pid ? processAlive(r.pid) : Date.now() - Date.parse(r.created) < 30_000;
const running = (r: Runner) => runnerAlive(r) || (!!r.providerPid && processAlive(r.providerPid));
function clear(p: Project, id: string) {
  for (const f of [marker(p, id), cancelled(p, id)]) if (existsSync(f)) unlinkSync(f);
}
export function active(p: Project) {
  const d = join(p.live, 'active');
  if (!existsSync(d)) return [];
  return readdirSync(d)
    .filter((f) => /^[wr]-[a-f0-9]{16}\.json$/.test(f))
    .map((f) => f.slice(0, -5))
    .flatMap((id) => {
      let r: Runner;
      try {
        r = getRunner(p, id);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === 'ENOENT') return [];
        throw e;
      }
      return [
        {
          id,
          parent: r.parent,
          chat: r.chat,
          after: r.providerPid ? undefined : r.after,
          created: r.created,
          state: !running(r)
            ? 'interrupted'
            : existsSync(cancelled(p, id))
              ? 'cancelling'
              : r.after && !r.providerPid
                ? 'waiting'
                : r.pid
                  ? 'running'
                  : 'queued',
        },
      ];
    });
}
export function listRuns(p: Project, limit = 20, chat?: string) {
  if (chat !== undefined) key(chat, 'chat');
  const records = ['workers', 'experiments'].flatMap((dir) => {
    const d = join(p.dir, dir);
    return !existsSync(d)
      ? []
      : readdirSync(d)
          .filter((n) => /^[wr]-[a-f0-9]{16}$/.test(n))
          .map((id) => activityOf<Activity & { engine?: string; mode?: string; best?: unknown }>(p, id));
  });
  return records
    .filter((r) => chat === undefined || r.chat === chat)
    .sort((a, b) => b.created.localeCompare(a.created))
    .slice(0, limit)
    .map((r) => ({
      id: r.id,
      engine: r.engine,
      mode: r.mode,
      chat: r.chat,
      host: r.host,
      turn: r.turn,
      status: r.status,
      parent: r.parent,
      best: r.best,
      created: r.created,
      ended: r.ended,
      error: r.error,
    }));
}
// Called under the project lock. Only local runs can be started. An imported run.json is inert.
export function queue(p: Project, run: Activity, files: Changes, summary: string) {
  const r: Runner = { id: run.id, writer: run.writer, parent: run.parent, chat: run.chat, created: run.created };
  if (run.chat && run.turn && run.turn > 1) r.after = run.from;
  if (run.parent && (!existsSync(marker(p, run.parent)) || existsSync(cancelled(p, run.parent))))
    throw Error('Research stopped.');
  if (active(p).length >= 65) throw Error('Too many workers in one project.');
  if (run.publish) {
    const name = key(run.publish, 'publication');
    const board = p.get<Board>('board.json');
    if (board[name] && board[name]!.state !== 'released') throw Error('This task is already claimed or published.');
    board[name] = {
      id: name,
      by: run.id,
      state: 'claimed',
      task: compact(String(files[directory(run.id) + 'task.md']), 2000),
      at: run.created,
    };
    files['board.json'] = json(board);
  }
  atomic(marker(p, run.id), json(r));
  files[record(run.id)] = json(run);
  activity(p, files, summary);
  try {
    p.save(files, summary);
  } catch (e) {
    if (!existsSync(join(p.live, 'writing.json'))) clear(p, run.id);
    throw e;
  }
}
export function claimRunner<T extends Activity>(p: Project, id: string) {
  return p.lock(() => {
    p.recover();
    const run = activityOf<T>(p, id);
    authorize(p.meta(), run.writer);
    if (!existsSync(marker(p, id))) throw Error('No local launch request.');
    const r = getRunner(p, id);
    if (run.status !== 'running' || r.pid || r.writer !== run.writer || r.id !== id)
      throw Error('This run has already been claimed.');
    r.pid = process.pid;
    atomic(marker(p, id), json(r));
    return run;
  });
}
let stopping = false;
export function catchSignals() {
  const stop = () => {
    stopping = true;
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
export function controls(p: Project, run: Activity): Control {
  return {
    deadline: run.deadline,
    cancelled: () =>
      stopping ||
      existsSync(cancelled(p, run.id)) ||
      !existsSync(marker(p, run.id)) ||
      (!!run.parent && (existsSync(cancelled(p, run.parent)) || !existsSync(marker(p, run.parent)))),
    started: (pid: number) => {
      const r = getRunner(p, run.id);
      if (r.pid !== process.pid) throw Error('Worker ownership changed.');
      atomic(marker(p, run.id), json({ ...r, providerPid: pid, providerStart: providerStart(pid) }));
    },
  };
}
function settlePublication(p: Project, run: Activity, changes: Changes) {
  if (!run.publish || run.deliveryUncertain || run.status === 'interrupted') return;
  const board = p.get<Board>('board.json'),
    entry = board[run.publish];
  if (!entry || entry.state !== 'claimed' || entry.by !== run.id) return;
  const body = changes[directory(run.id) + 'answer.md'];
  if (run.status === 'succeeded' && typeof body === 'string') {
    entry.state = 'published';
    entry.result = compact(body, 12_000);
  } else entry.state = 'released';
  entry.at = stamp();
  changes['board.json'] = json(board);
}
export function finish(p: Project, run: Activity, changes: Changes = {}, onSuccess?: () => void) {
  return p.transaction(run.writer, () => {
    const r = getRunner(p, run.id);
    if (r.pid !== process.pid || activityOf(p, run.id).status !== 'running') throw Error('Worker ownership changed.');
    if (run.status === 'succeeded' && controls(p, run).cancelled()) {
      run.status = 'cancelled';
      run.error = 'Cancelled.';
      changes = {};
    }
    run.ended = stamp();
    if (run.status === 'succeeded') onSuccess?.();
    settlePublication(p, run, changes);
    changes[record(run.id)] = json(run);
    const reason = run.id + ' ' + run.status;
    activity(p, changes, reason);
    p.save(changes, reason);
    clear(p, run.id);
    return run;
  });
}
function interrupt(p: Project, id: string) {
  if (p.read(record(id))) {
    const run = activityOf(p, id);
    if (run.status === 'running') {
      run.status = 'interrupted';
      run.ended = stamp();
      run.error = 'Local runner exited without saving a final result. No automatic retry.';
      const changes: Changes = { [record(id)]: json(run) };
      activity(p, changes, id + ' interrupted');
      p.save(changes, 'Reconcile interrupted run');
    }
  }
  clear(p, id);
}
export function reconcile(p: Project, writer?: string) {
  return p.transaction(writer, () => {
    const interrupted: string[] = [];
    for (const r of active(p)) {
      if (r.state !== 'interrupted') continue;
      interrupt(p, r.id);
      interrupted.push(r.id);
    }
    return { interrupted, active: active(p) };
  });
}
export function stop(p: Project, writer: string | undefined, id: string) {
  return p.transaction(writer, () => {
    const run = activityOf(p, id);
    if (run.status !== 'running') return { id, status: run.status };
    if (!existsSync(marker(p, id))) throw Error('No local worker for this ID.');
    const r = getRunner(p, id);
    if (r.id !== id || r.writer !== run.writer) throw Error('Worker ownership changed.');
    if (!runnerAlive(r)) {
      if (r.providerPid && processAlive(r.providerPid)) {
        if (!r.providerStart || providerStart(r.providerPid) !== r.providerStart)
          throw Error('Runner exited. Could not verify the provider process group. No signal sent.');
        terminateGroup(r.providerPid);
      }
      interrupt(p, id);
      return { id, status: 'interrupted' };
    }
    atomic(cancelled(p, id), stamp());
    return { id, status: 'cancelling' };
  });
}
export async function waitFor(p: Project, id: string, seconds = 300, control?: Control) {
  const until = control?.deadline ?? Date.now() + seconds * 1000;
  for (;;) {
    if (control) check(control);
    // A final state is visible only after its answers are committed and the active marker has gone.
    const run = p.lock(() => {
      p.recover();
      const r = activityOf(p, id);
      if (r.status === 'running' && (!existsSync(marker(p, id)) || !running(getRunner(p, id)))) {
        throw Error('Runner interrupted. Use reconcile before starting more work.');
      }
      return r;
    });
    if (run.status !== 'running' || Date.now() >= until || stopping) return run;
    await sleep(250);
  }
}
export function dispatch(p: Project, id: string) {
  const cli = fileURLToPath(new URL('./cli.ts', import.meta.url));
  const store = join(p.live, '..', '..');
  if (process.platform === 'linux' && process.env.SWARM_PROJECT_DETACH === 'systemd') {
    // A user service survives the end of the SSH login and restarts of the Remote Control server.
    // The user's normal provider sign-ins stay on this machine. Never copy the caller's full environment.
    const unit = 'swarm-worker-' + digest(json([store, p.name, id])).slice(0, 24);
    const launched = spawnSync(
      'systemd-run',
      [
        '--user',
        '--quiet',
        '--collect',
        '--service-type=exec',
        '--unit=' + unit,
        '--working-directory=' + p.live,
        '--property=UMask=0077',
        '--property=StandardOutput=null',
        '--property=StandardError=journal',
        '--setenv=AGENT_SWARM_HOME=' + store,
        '--setenv=PATH=' + process.env.PATH,
        process.execPath,
        cli,
        '_work',
        p.name,
        id,
      ],
      { encoding: 'utf8', timeout: 8000, stdio: 'ignore' }
    );
    if (launched.status !== 0)
      throw Error(
        'Could not confirm the user service for ' +
          id +
          '. Check its status and reconcile if interrupted. Nothing was resubmitted.'
      );
    return { id, status: 'queued', project: p.name };
  }
  const child = spawn(process.execPath, [cli, '_work', p.name, id], {
    cwd: p.live,
    detached: true,
    stdio: 'ignore',
    env: {
      ...process.env,
      AGENT_SWARM_HOME: store,
    },
  });
  child.unref();
  return { id, status: 'queued', project: p.name };
}
export function failed(run: Activity, e: unknown) {
  run.error = redact(e instanceof Error ? e.message : String(e)).slice(0, 1800);
  run.status = /^Cancelled|^Time limit/.test(run.error) ? 'cancelled' : 'failed';
}
