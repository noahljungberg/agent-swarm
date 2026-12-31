#!/usr/bin/env node
import { spawn } from 'node:child_process';
import { existsSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { basename, join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { isatty } from 'node:tty';
import { parseArgs } from 'node:util';
import type { Chat } from './engines/chats.ts';
import { CHATS, COUNCIL, WORKER_MODELS } from './engines/index.ts';
import { git } from './git.ts';
import * as store from './store.ts';
import { work } from './worker.ts';
import { terminateGroup } from './process-group.ts';

const HELP = `agent-swarm: give tasks to persistent worker agents and collect their replies

  agent-swarm project help                 named specialists, portable project memory and independent research
  agent-swarm run NAME [options] -- TASK   give NAME a task. Hires NAME if new, else continues its conversation
  agent-swarm ask THREAD [--to A,B] [--new]     send the prompt on stdin, unchanged, to the council and print every answer
  agent-swarm chats [WORDS]                the user's existing chats with each member, to seat a member in one
  agent-swarm wait [NAME...] [--timeout S] block until they finish, then print every new reply and the uncommitted files
  agent-swarm list                         every worker and what it is doing
  agent-swarm log NAME [LINES]             what NAME did, step by step
  agent-swarm stop NAME                    cut NAME's current turn and drop its queued tasks
  agent-swarm rm NAME                      stop NAME and forget it

run options, used when hiring (a worker keeps them for life):
  --engine ENGINE   ${Object.entries(WORKER_MODELS).map(([name, e]) => `${name} = newest ${e.model}${e.effort ? ` ${e.effort}` : ''}`).join(', ')}. Default codex
  --model MODEL     a family (opus, fable, astra) = its newest model on every turn, or a full id to pin it
  --effort LEVEL    override the reasoning effort
  --cwd DIR         where it works. Default: here
  --worktree        give it its own git worktree on a new branch agent/NAME, cut from HEAD

A long TASK can come on stdin instead:  agent-swarm run NAME <<'EOF' ... EOF
A task sent to a busy worker queues behind its current turn.
Workers never commit. Review the uncommitted files that wait lists, then commit them yourself.
A name belongs to the project (git repo) it was hired in. Call agent-swarm from inside that project.
wait with no names covers this project's workers (not council members, name those). It exits 0 if
every turn finished ok, 1 if one failed, was stopped or died, 124 on timeout.

Models are named by family. Each turn runs on the newest one the engine's CLI offers, and wait, ask and
list print its full id. Too old? Update that CLI.

The council: ${Object.entries(COUNCIL).map(([name, seat]) => `${name} = newest ${seat.model}${seat.effort ? ` ${seat.effort}` : ''}`).join(', ')}.
ask gives each member the same prompt in its own chat and blocks like wait (same exit codes, same --timeout).
The prompt comes on stdin only, so it arrives byte for byte:  agent-swarm ask THREAD <<'EOF' ... EOF
The same THREAD continues those chats, a new THREAD starts fresh ones. --new refuses a THREAD that exists.
--to picks members, default all. A member is the worker THREAD-MEMBER for wait, log, stop and rm.
Members only answer: they can read files and search the web, never edit.
--chat MEMBER=ID seats a member in a chat the user already has instead of a fresh one, when the seat is
first filled: a codex thread for astra, a claude code session for fable, an antigravity conversation for
neon. chats prints each as MEMBER=ID, ready to pass. The prompts are then written into that chat, and it
stays the seat's chat. Wrong id? agent-swarm rm THREAD-MEMBER, then ask again. chats takes words in any order.`;

function fail(message: string): never {
  console.error(`agent-swarm: ${message}`);
  process.exit(2);
}

// not process.stdin.isTTY: touching process.stdin makes fd 0 non-blocking, and a pipe whose writer
// is not done yet then throws EAGAIN
const stdinText = () => (isatty(0) ? '' : readFileSync(0, 'utf8'));

// --- finding a worker ---

// The repo a dir belongs to. Worktrees of one repo share it
function project(dir: string): string {
  try { return realpathSync(git(dir, 'rev-parse', '--path-format=absolute', '--git-common-dir')); } catch { return dir; }
}

// the pattern also keeps a name from walking out of the workers dir
function validName(name: string | undefined): string {
  return name && /^[a-z0-9][a-z0-9-]*$/.test(name) ? name : fail('a worker name is lowercase letters, digits and dashes');
}

// A name only resolves inside its own project, so a task, a stop or a wait never lands on another repo's worker
function lookup(name: string, here: string): store.Worker | null {
  const worker = store.loadWorker(name);
  if (worker && project(here) !== project(worker.cwd)) {
    fail(`${name} belongs to another project (${worker.cwd}). Pick another name, or call agent-swarm from there (run also takes --cwd ${worker.cwd})`);
  }
  return worker;
}

function existing(name: string | undefined): store.Worker {
  return lookup(validName(name), realpathSync(process.cwd())) ?? fail(`no worker named ${name}. agent-swarm list shows them`);
}

// --- state ---

// queue first: the runner locks before it takes a task, so an empty queue and no runner is really idle
const busy = (name: string) => store.queueLength(name) > 0 || store.runnerPid(name) !== null;

// a turn with no end and no runner -> the runner died under it
const turnState = (turn: store.Turn) => (!turn.ended ? 'died' : turn.ok ? 'done' : turn.error === 'stopped' ? 'stopped' : 'failed');

function status(name: string): string {
  if (busy(name)) return 'busy';
  const turn = store.loadTurn(name);
  return turn ? turnState(turn) : 'idle';
}

// Finished turns `wait` has not printed. A turn the caller stopped is not news to them
function unseen(name: string): store.Turn[] {
  return store.loadTurns(name).filter((t) => t.ended && t.n > store.reported(name) && turnState(t) !== 'stopped');
}

function startRunner(name: string): void {
  if (store.runnerPid(name) !== null) return;
  const err = openSync(store.path(name, 'runner.err'), 'a');
  // detached -> its own process group, so it outlives this command and `stop` can kill the group
  spawn(process.execPath, [process.argv[1]!, '_work', name], { detached: true, stdio: ['ignore', 'ignore', err] }).unref();
}

// --- run ---

function addWorktree(repo: string, name: string): string {
  const top = git(repo, 'rev-parse', '--show-toplevel');
  const dir = join(store.HOME, 'worktrees', `${basename(top)}-${name}`);  // under the home dir, never /tmp
  const branch = `agent/${name}`;
  // hired again after an rm -> it gets its old worktree back
  if (existsSync(dir) && project(dir) === project(top) && git(dir, 'branch', '--show-current') === branch) {
    console.log(`${name}: back in its worktree ${dir} (branch ${branch})`);
    return realpathSync(dir);
  }
  git(top, 'worktree', 'add', '-b', branch, dir);
  console.log(`${name}: worktree ${dir} on new branch ${branch}, cut from ${git(top, 'rev-parse', '--short', 'HEAD')}`);
  if (git(top, 'status', '--short')) console.log(`${name}: note, uncommitted changes in ${top} are not in the worktree`);
  return realpathSync(dir);
}

function run(args: string[]): void {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { engine: { type: 'string' }, model: { type: 'string' }, effort: { type: 'string' }, cwd: { type: 'string' }, worktree: { type: 'boolean' } },
  });
  const name = validName(positionals[0]);
  const task = (positionals.slice(1).join(' ') || stdinText()).trim();
  if (!task) fail('no task. Pass it after -- or on stdin');
  const here = realpathSync(values.cwd ?? process.cwd());

  let worker = lookup(name, here);
  if (worker) {
    if (worker.advisor) fail(`${name} is a council member, it only answers. Send it prompts with agent-swarm ask`);
    // hiring flags are fine to repeat, but one the worker cant honour must not pass silently
    for (const key of ['engine', 'model', 'effort'] as const) {
      if (values[key] && values[key] !== worker[key]) fail(`${name} already exists with ${key} ${worker[key] ?? '(engine default)'}. agent-swarm rm ${name} to change it`);
    }
    if (values.worktree && !worker.branch) fail(`${name} already exists without a worktree, in ${worker.cwd}. agent-swarm rm ${name}, then hire it again with --worktree`);
    if (values.cwd && !values.worktree && here !== worker.cwd) fail(`${name} already works in ${worker.cwd}, not ${here}`);
  } else {
    const engine = values.engine ?? 'codex';
    if (!Object.hasOwn(WORKER_MODELS, engine)) fail(`unknown engine ${engine}. Use ${Object.keys(WORKER_MODELS).join(' or ')}`);
    const defaults = WORKER_MODELS[engine]!;
    const cwd = values.worktree ? addWorktree(here, name) : here;
    worker = { name, engine, cwd, model: values.model ?? defaults.model, effort: values.effort ?? defaults.effort, branch: values.worktree ? `agent/${name}` : undefined, advisor: false, attached: false, session: null };
    store.saveWorker(worker);
  }
  const queuedBehind = busy(name);
  store.enqueue(name, task);
  startRunner(name);
  console.log(queuedBehind ? `${name}: queued behind its current turn` : `${name}: working (${worker.engine} ${worker.model}, ${worker.cwd})`);
}

// --- wait ---

function block(name: string, state: string, turn: store.Turn | null, body: string): string {
  if (!turn) return `== ${name}: ${state}\n${body}\n`;
  const s = Math.round(((turn.ended ? Date.parse(turn.ended) : Date.now()) - Date.parse(turn.started)) / 1000);
  return `== ${name}: ${state}, turn ${turn.n}, ${s < 60 ? `${s}s` : `${Math.floor(s / 60)}m${s % 60}s`}${turn.model ? `, ${turn.model}` : ''}\n${body}\n`;
}

// The worker's tree as it is right now, so a commit made since the turn is not listed
function uncommitted(cwd: string): string {
  let files: string[] = [];
  try { files = git(cwd, 'status', '--short').split('\n').filter(Boolean); } catch { /* cwd is not a repo */ }
  if (!files.length) return '';
  const more = files.length > 30 ? `\n... and ${files.length - 30} more` : '';
  return `\n\nuncommitted in ${cwd}:\n${files.slice(0, 30).join('\n')}${more}`;
}

// Every turn that finished since the last wait, then where the worker is now. One reply back per task given
function report(worker: store.Worker): { blocks: string[]; states: string[] } {
  const { name } = worker;
  const state = status(name);
  const finished = store.loadTurns(name).filter((t) => t.ended);
  const fresh = unseen(name);
  // nothing new -> its last result again. Not while busy: that would read as the answer to the running task
  const shown = fresh.length || state === 'busy' ? fresh : finished.slice(-1);
  const states: string[] = shown.map(turnState);
  const blocks = shown.map((turn, i) => {
    // not while busy, the tree is still changing. Not for an advisor, it cant edit so the files are not its own
    const last = i === shown.length - 1 && state !== 'busy' && !worker.advisor;
    return block(name, turnState(turn), turn, `${turn.ok ? turn.reply : turn.error}${last ? uncommitted(worker.cwd) : ''}`);
  });
  const current = store.loadTurn(name);
  const running = current && !current.ended ? current : null;
  if (state === 'idle') blocks.push(block(name, state, null, 'has not finished a turn yet'));
  if (state === 'busy') blocks.push(block(name, state, running, store.readLog(name, 1)));
  if (state === 'died') blocks.push(block(name, state, running, `the worker process died mid-turn, see ${store.path(name, 'runner.err')}. Run it again to continue`));
  if (state === 'busy' || state === 'died') states.push(state);
  if (finished.length) store.markReported(name, finished.at(-1)!.n);
  return { blocks, states };
}

function timeoutSeconds(value: string | undefined): number {
  const seconds = value === undefined ? Infinity : Number(value);
  return seconds > 0 ? seconds : fail('--timeout takes a number of seconds');
}

// Block until the workers are idle or the time is up, then print what they have to say
async function collect(workers: store.Worker[], seconds: number): Promise<void> {
  for (const { name } of workers) if (store.queueLength(name)) startRunner(name);  // tasks left over from a crash or reboot
  const deadline = Date.now() + seconds * 1000;
  while (workers.some((w) => busy(w.name)) && Date.now() < deadline) await sleep(1000);
  const reports = workers.map(report);
  const states = reports.flatMap((r) => r.states);
  console.log(reports.flatMap((r) => r.blocks).join('\n'));
  const working = workers.filter((w) => busy(w.name)).map((w) => w.name).join(' ');
  if (working) console.log(`still working: ${working}. Nothing is lost, collect with: agent-swarm wait ${working}`);
  process.exitCode = states.includes('busy') ? 124 : states.every((s) => s === 'done') ? 0 : 1;
}

async function wait(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { timeout: { type: 'string' } } });
  const seconds = timeoutSeconds(values.timeout);
  const here = project(realpathSync(process.cwd()));
  // no names -> every worker of this project that is busy or has a reply we have not printed.
  // Not council members: their answers belong to the ask that is collecting them
  const workers = positionals.length ? positionals.map(existing) : store.listWorkers()
    .map((name) => store.loadWorker(name))
    .filter((w) => w !== null && !w.advisor && project(w.cwd) === here && (busy(w.name) || unseen(w.name).length > 0)) as store.Worker[];
  if (!workers.length) { console.log('nothing to wait for: no worker in this project is busy or has an unread reply'); return; }
  await collect(workers, seconds);
}

// --- ask ---

// One prompt to every council member, each in its own chat. A member is a worker named THREAD-MEMBER,
// so wait, list, log, stop and rm work on it too
async function ask(args: string[]): Promise<void> {
  const { values, positionals } = parseArgs({
    args, allowPositionals: true,
    options: { to: { type: 'string' }, new: { type: 'boolean' }, chat: { type: 'string', multiple: true }, timeout: { type: 'string' } },
  });
  // the prompt is the user's own words, so it comes on stdin only: a stray argument can never stand in for it
  if (positionals.length !== 1) fail("ask takes one THREAD name, and the prompt goes on stdin:  agent-swarm ask THREAD <<'EOF' ... EOF");
  const thread = validName(positionals[0]);
  const prompt = stdinText().trim();
  if (!prompt) fail('no prompt on stdin');
  const seconds = timeoutSeconds(values.timeout);
  const here = realpathSync(process.cwd());
  const members = [...new Set((values.to ?? Object.keys(COUNCIL).join(',')).split(',').filter(Boolean))];
  if (!members.length) fail(`--to names no member. Use ${Object.keys(COUNCIL).join(', ')}`);
  // --chat MEMBER=ID: the chat a member's seat starts in. Only a full id, exactly as the engine writes it
  const chatOf = new Map<string, string>();
  for (const spec of values.chat ?? []) {
    const [, member, id] = /^([a-z]+)=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.exec(spec)
      ?? fail(`--chat takes MEMBER=ID, with the id as agent-swarm chats prints it. Got ${spec}`);
    if (!members.includes(member!)) fail(`--chat names ${member}, who is not being asked`);
    // a second writer in the transcript this very session is writing
    if (id === process.env['CLAUDE_CODE_SESSION_ID']) fail(`${id} is the chat you are running in. A member cannot be seated in it`);
    if (chatOf.has(member!)) fail(`one chat per member: ${member} was given two. For a second chat use a second thread name`);
    chatOf.set(member!, id!);
  }
  const seats = members.map((member) => {
    if (!Object.hasOwn(COUNCIL, member)) fail(`unknown council member ${member}. Use ${Object.keys(COUNCIL).join(', ')}`);
    const name = `${thread}-${member}`;
    return { name, seat: COUNCIL[member]!, hired: lookup(name, here), chat: chatOf.get(member) };
  });
  // check every seat before starting any, so a bad one does not leave half the council asked
  for (const { name, hired, chat } of seats) {
    if (hired && !hired.advisor) fail(`${name} is already a worker. Pick another thread name`);
    if (hired && values.new) fail(`thread ${thread} already exists (${name}). Pick another name, or drop --new to continue it`);
    // also where a mistyped id ends up: the seat exists but its chat was never found
    if (hired && chat && hired.session !== chat) fail(`${name} is already seated in another chat. To seat it in ${chat}: agent-swarm rm ${name}, then ask again`);
  }
  const turns = Math.max(...seats.map(({ name }) => store.loadTurn(name)?.n ?? 0));
  console.log(`${thread}: asking ${members.join(', ')} (${turns ? `continuing their chats, ${turns} turn${turns > 1 ? 's' : ''} so far` : 'new chats'})\n`);
  const workers = seats.map(({ name, seat, hired, chat }) => {
    const worker: store.Worker = hired ?? { name, ...seat, cwd: here, advisor: true, attached: chat !== undefined, session: chat ?? null };
    if (!hired) store.saveWorker(worker);
    if (!hired && chat) console.log(`${name}: continuing the existing chat ${chat}\n`);
    store.enqueue(name, prompt);
    return worker;
  });
  await collect(workers, seconds);  // starts their runners
}

// --- the rest ---

async function chats(words: string[]): Promise<void> {
  const found: Array<Chat & { member: string }> = [];
  await Promise.all(Object.entries(COUNCIL).map(async ([member, { engine }]) => {
    // a member whose engine is not installed must not hide the others' chats
    try { for (const chat of await CHATS[engine]!(words)) found.push({ member, ...chat }); }
    catch (err) { console.error(`${member}: can't list its chats: ${(err as Error).message}`); }
  }));
  if (!found.length) { console.log(words.length ? `no chat matches "${words.join(' ')}"` : 'no chats'); return; }
  // MEMBER=ID as --chat takes it, last used (local time), title, where it works. Last used first
  for (const chat of found.sort((a, b) => b.updatedAt - a.updatedAt)) {
    // sv-SE writes a date the ISO way, 2026-12-13 04:36
    const used = new Date(chat.updatedAt * 1000).toLocaleString('sv-SE').slice(0, 16);
    console.log(`${chat.member}=${chat.id}  ${used}  ${chat.title}${chat.cwd ? `  (${chat.cwd})` : ''}`);
  }
}

function list(): void {
  const workers = store.listWorkers().map((name) => store.loadWorker(name)).filter((w) => w !== null);
  if (!workers.length) { console.log('no workers'); return; }
  for (const worker of workers) {
    const turn = store.loadTurn(worker.name);
    const state = status(worker.name);
    console.log(`${worker.name.padEnd(18)} ${state.padEnd(8)} ${`${worker.engine} ${turn?.model ?? worker.model}`.padEnd(28)} ${(turn ? `turn ${turn.n}` : '').padEnd(8)} ${worker.cwd}`);
    if (state === 'busy') console.log(`  ${store.readLog(worker.name, 1)}`);
  }
}

function log(args: string[]): void {
  console.log(store.readLog(existing(args[0]).name, Number(args[1] ?? 40)));
}

async function halt(name: string): Promise<boolean> {
  store.clearQueue(name);
  const pid = store.runnerPid(name);
  if (pid === null) return false;
  store.requestStop(name, pid);
  // Signal the runner alone. Group TERM can interrupt a shell's child and wake the shell
  // to run its next command before we get to KILL. Let the runner record the stop first.
  try { process.kill(pid, 'SIGTERM'); } catch { /* the runner already exited */ }
  const limit = Date.now() + 2000;
  while (Date.now() < limit && store.ownsLock(name, pid)) {
    try { process.kill(pid, 0); } catch { break; }
    await sleep(25);
  }
  terminateGroup(pid);
  return true;
}

async function stop(args: string[]): Promise<void> {
  const { name } = existing(args[0]);
  console.log((await halt(name)) ? `${name}: stopped. Its conversation is kept, run it again to continue` : `${name}: was not running`);
}

async function rm(args: string[]): Promise<void> {
  const worker = existing(args[0]);
  await halt(worker.name);
  store.removeWorker(worker.name);
  console.log(`${worker.name}: removed`);
  if (worker.branch) console.log(`${worker.name}: its worktree stays at ${worker.cwd} (branch ${worker.branch}). After merging: git worktree remove ${worker.cwd}`);
}

const commands: Record<string, (args: string[]) => unknown> = {
  run, ask, chats, wait, list, log, stop, rm,
  project: async (args) => (await import('./projects/cli.ts')).main(args),
  _work: (args) => work(args[0]!),  // the detached runner, started by run
  help: () => console.log(HELP),
};

const [command = 'help', ...args] = process.argv.slice(2);
try {
  await (commands[command] ?? (() => fail(`unknown command ${command}\n\n${HELP}`)))(args);
} catch (err) {
  fail((err as Error).message);
}
