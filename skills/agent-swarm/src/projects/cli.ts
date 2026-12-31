#!/usr/bin/env node
import { readFileSync, realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import { capture, connect, coverage, currentChannel, hook, link, localSession, localSources } from './capture.ts';
import { chats, resolveTurn, retire, setLimit } from './chats.ts';
import { exportProject, handoff, importProject, legacy, status, transfer } from './handoff.ts';
import { setupHooks } from './hooks.ts';
import { catchSignals, listRuns, reconcile, stop, waitFor, worker } from './lifecycle.ts';
import { memory } from './memory.ts';
import { board, brief, job, note, search } from './notes.ts';
import { doctor } from './providers.ts';
import { bounded, research, startResearch } from './research.ts';
import { memoryRequest, preview, promote, seconds, show, start, work, type RunOptions } from './runs.ts';
import { Project, channel, redact } from './storage.ts';
import { type Destination, binding, destination, home, localList, requireReady, syncCopy } from './home.ts';
import { checkMachines, inspectMachine, machines, receipt } from './fleet.ts';
import { cached, mirror, overview } from './mirror.ts';
import { allowed, forward, peer, remoteMcp } from './peer.ts';
import { request } from './transport.ts';
import { archive, history, readDocument } from './view.ts';

const help = `swarm-project · local project tools for Claude, Codex, Antigravity and Grok
Also available as agent-swarm project. Results are JSON. P = project ID, W = worker ID, R = research ID.
Use --writer OWNER@GENERATION on writes after handoff or with a named owner.

  check HOST | on HOST COMMAND...                         Use an existing SSH alias or check local
  home P [--use HOST | --move HOST [--checksum SHA256] | --cancel] [--preview]  Connect to a home or move a quiet notebook
  machines P [--prefer CLIENT,local,BACKUP] [--specialists local] [--check]
  catchup P [--offline] | mirror P [enable|disable] | sync P | receipt P W [--accept]
  offer P --engines codex,claude --budget N              Offer this laptop for independent text turns over SSH
  pair P [--preview] [--disconnect]                      Syncthing one-way copies of an enabled mirror
  doctor | list | sources                                 Check local providers, projects or Claude threads
  init P [--title TITLE] [--owner OWNER] [--channel auto|chan_ID]
  connect P [--title TITLE] [--owner OWNER] [--follow] [--preview]  From a local Claude Project thread
  status P | brief P [--at REV] | history P [--limit N]   View state and snapshots
  note P KIND [--replace] [--expect REV] -- TEXT          goal, instructions, memory, decision, experiment, handoff
  memory P [--from DIR | --to DIR | --file NAME] [--preview] [--expect REV] [--at REV]
  read P KIND [--at REV] | search P QUERY [--at REV]      Read a note or search archived text
  claim P TASK --by NAME -- DESCRIPTION                   Claim an open task
  publish P TASK --by NAME -- RESULT | release P TASK --by NAME
  job P JOB STATE [--check HOW] -- DESCRIPTION            queued, running, stopped, done or unknown

  chats P [--set-limit N] | retire P NAME                 Four persistent specialists per project by default
  chat P NAME [--engine ENGINE] [--model ID] [--owns TEXT] [--include NAME|W] [run options] -- TASK
      Open once with an engine or Astra model. Follow-ups reuse the native chat and durable workspace.
      After a failure, --recover sends a new message in the same chat. --restart explicitly replaces it.
  run P --engine ENGINE [--mode fresh|relay|shared|continue] [--from W] -- TASK
      [--input FILE]... [--tools none|files|web] [--collect PATH]... [--publish TASK] [--artifact PATH]
      [--at REV] [--model ID] [--effort LEVEL] [--timeout S] [--preview] [--wait]
  research P --engines codex,claude,agy,grok [--rounds N] [--judge ENGINE | --grader NAME] -- TASK
      [--coordinator ENGINE] [--concurrency N] [--budget TURNS] [--fresh N] [--from W] [--input FILE]...
      [--tools none|files|web] [--candidate PATH] [--direction min|max] [--target N] [--samples N] [--stall N] [--timeout S] [--turn-timeout S] [--preview] [--wait]
  run, chat and research accept --on HOST and --request UNIQUE_NAME. Text-only independent runs may use --retry-safe.
  runs P [--chat NAME] | show P NAME|W|R [--prompt] [--artifact PATH] | wait P NAME|W|R [--timeout S] | stop P W|R | reconcile P
  distill P W... [--engine ENGINE] [--preview] [--wait] | promote P W

  link P auto|chan_ID                                     Repeat to let several Claude Projects share P
  capture P [--session UUID] [--assets] [--rescan] [--preview] | coverage P
  messages P [--thread ID] | threads P | files P          --query TEXT, --channel chan_ID, --limit N, --offset N, --at REV
  hooks status|install|remove                             Optional Claude Code capture hooks
  legacy P DIR [--assets] [--preview]                     Read an earlier project_handoff.py or coordinator folder
  handoff P --to LABEL [--preview] [-- NEXT STEPS]         Freeze and prepare a local checkpoint
  accept P --owner LABEL --at REV [--channel auto|chan_ID] | cancel P --writer OWNER@N --at REV
  export P NEW_DIR [--scope brief|full] [--preview] | import P DIR --checksum SHA256 [--owner NAME] [--preview]
  mcp P [--writer OWNER@N] [--allow-engines LIST]          Project-scoped MCP tools on stdio

Tasks and notes also accept stdin. Chat, run and research return immediately unless --wait is set.
With --preview no worker starts. Unnamed runs default to fresh. No command switches accounts or submits external jobs.`;
const runFlags =
  'engine mode from input tools collect publish artifact at model effort timeout preview wait owns include restart recover on retry-safe request';
const specs: Record<string, string> = {
  home: 'move use preview cancel checksum',
  catchup: 'offline',
  mirror: '',
  machines: 'prefer specialists check',
  receipt: 'accept',
  sync: '',
  offer: 'engines budget',
  pair: 'preview disconnect',
  init: 'title owner channel',
  connect: 'title owner follow preview',
  status: '',
  brief: 'at',
  history: 'limit',
  note: 'replace expect',
  memory: 'from to file at preview expect',
  read: 'at',
  search: 'at limit',
  claim: 'by',
  publish: 'by',
  release: 'by',
  job: 'check',
  chat: runFlags,
  chats: 'set-limit',
  retire: '',
  run: runFlags + ' chat',
  research:
    'engines rounds judge grader coordinator concurrency budget fresh from input tools candidate direction target samples stall timeout turn-timeout preview wait on request',
  runs: 'limit chat',
  show: 'prompt artifact',
  wait: 'timeout',
  stop: '',
  reconcile: '',
  distill: 'engine model preview wait request on',
  promote: '',
  link: '',
  capture: 'session transcript assets rescan preview',
  coverage: '',
  messages: 'thread channel query limit offset at',
  threads: 'channel query limit offset at',
  files: 'channel query limit offset at',
  legacy: 'assets preview',
  handoff: 'to preview',
  accept: 'owner at channel',
  cancel: 'at',
  export: 'scope preview',
  import: 'owner checksum preview',
  mcp: 'allow-engines',
  _work: '',
};
const booleans = new Set([
  'replace',
  'preview',
  'wait',
  'prompt',
  'assets',
  'rescan',
  'follow',
  'restart',
  'recover',
  'retry-safe',
  'offline',
  'cancel',
  'disconnect',
  'accept',
]);
const multiple = new Set(['input', 'collect']);
function parse(op: string, argv: string[]) {
  if (!Object.hasOwn(specs, op)) throw Error('Unknown command. Run swarm-project help.');
  const options: NonNullable<ParseArgsConfig['options']> = {};
  for (const name of ['writer', ...specs[op]!.split(' ').filter(Boolean)]) {
    options[name] = {
      type: booleans.has(name) || (op === 'machines' && name === 'check') ? 'boolean' : 'string',
      multiple: multiple.has(name),
    };
  }
  const divider = argv.indexOf('--');
  const args = divider < 0 ? argv : argv.slice(0, divider);
  const { values, positionals } = parseArgs({
    args,
    options,
    strict: true,
    allowPositionals: true,
    allowNegative: false,
  });
  const flag = (name: string) => values[name] as string | undefined;
  const many = (name: string) => values[name] as string[] | undefined;
  const num = (name: string) => {
    const value = flag(name);
    if (value === undefined) return;
    if (!value.trim() || !Number.isFinite(Number(value))) throw Error('Use a number for --' + name);
    return Number(value);
  };
  const yes = (name: string) => values[name] === true;
  const need = (name: string) => {
    const s = flag(name);
    if (!s) throw Error('Provide --' + name);
    return s;
  };
  const item = (index: number) => {
    const s = positionals[index];
    if (!s) throw Error('Missing argument. Run swarm-project help.');
    return s;
  };
  const body = (optional = false) => {
    if (divider >= 0) return argv.slice(divider + 1).join(' ');
    if (optional || process.stdin.isTTY) return '';
    return readFileSync(0, 'utf8').trimEnd();
  };
  const arity: Record<string, number> = {
    note: 2,
    read: 2,
    search: 2,
    claim: 2,
    publish: 2,
    release: 2,
    job: 3,
    chat: 2,
    retire: 2,
    show: 2,
    wait: 2,
    stop: 2,
    promote: 2,
    link: 2,
    legacy: 2,
    export: 2,
    import: 2,
    _work: 2,
    receipt: 2,
  };
  if (
    op === 'mirror' ? ![1, 2].includes(positionals.length) : op !== 'distill' && positionals.length !== (arity[op] ?? 1)
  )
    throw Error('Check arguments. Put tasks and notes after --. See swarm-project help.');
  if (divider >= 0 && !['chat', 'run', 'research', 'note', 'claim', 'publish', 'job', 'handoff'].includes(op))
    throw Error('Unexpected text after --.');
  return { flag, many, num, yes, need, item, body, positionals, values };
}
const source = (raw?: string) => (raw === 'auto' ? currentChannel() : raw ? channel(raw) : undefined);
export async function executeCommand(
  args: string[],
  origin?: Destination | 'peer',
  inputs?: string[]
): Promise<unknown> {
  const [op = 'help', ...argv] = args;
  if (!origin && op === '_wire') return peer(executeCommand);
  if (!origin && op === '_offer') {
    try {
      return await (await import('./offer.ts')).receiveOffer();
    } finally {
      process.stdin.destroy();
    }
  }
  if (!origin && op === 'check') {
    if (argv.length !== 1) throw Error('Use check HOST.');
    return inspectMachine(argv[0]!);
  }
  if (!origin && op === 'on') {
    if (argv.length < 2) throw Error('Use on HOST COMMAND.');
    const d = await destination(argv[0]!);
    return executeCommand(argv.slice(1), d);
  }
  if (['help', '--help', '-h'].includes(op)) return help;
  if (op === 'list')
    return origin && origin !== 'peer' ? request(origin.host, { op: 'list', target: origin.machine }) : localList();
  if (
    origin &&
    ['doctor', 'sources', 'hooks', 'hook', '_wire', '_work', 'on', 'check', 'home', 'sync', 'pair', 'offer'].includes(
      op
    )
  )
    throw Error('Run this command directly on the appropriate computer.');
  if (op === 'doctor') return doctor();
  if (op === 'sources') return localSources().map(({ file, ...s }) => s);
  if (op === 'hooks') return setupHooks(argv[0] ?? 'status');
  if (op === 'hook') {
    try {
      hook(JSON.parse(readFileSync(0, 'utf8')));
    } catch {
      /* hooks must not disrupt unrelated Claude sessions */
    }
    return;
  }
  const { flag, many, num, yes, need, item, body, positionals, values } = parse(op, argv);
  const p = new Project(item(0)),
    writer = flag('writer') || (origin === 'peer' ? undefined : process.env.SWARM_WRITER);
  const at = flag('at'),
    dry = yes('preview');
  if (op === 'home')
    return home(p, {
      move: flag('move'),
      use: flag('use'),
      cancel: yes('cancel'),
      checksum: flag('checksum'),
      preview: dry,
      writer,
    });
  if (op === 'sync') return syncCopy(p, requireReady(p));
  if (op === 'offer')
    return (await import('./offer.ts')).offer(p, requireReady(p), writer, need('engines'), num('budget') ?? 0);
  if (op === 'pair') {
    const { pair } = await import('./syncthing.ts');
    return pair(p, requireReady(p), dry, yes('disconnect'));
  }
  if (origin === 'peer') {
    allowed(op, positionals, values);
    if (many('input') !== undefined || yes('wait')) throw Error('Use staged inputs and a detached launch.');
    if (binding(p)) throw Error('Use the actual project home.');
  } else {
    const b = !origin ? binding(p) : undefined;
    const d = origin ?? (b ? requireReady(p) : undefined);
    if (d) {
      if (op === 'mcp') return remoteMcp(d, p, writer, flag('allow-engines')?.split(',') ?? []);
      if (op === 'catchup' && yes('offline')) return cached(d.host, p.name);
      return forward(d, p, op, positionals, values, body, writer);
    }
    if (yes('offline')) throw Error('This project is on this computer. Use catchup without --offline.');
  }
  if (op === 'init') return p.init(flag('title') ?? p.name, flag('owner'), source(flag('channel')));
  if (op === 'connect')
    return connect(p, { writer, owner: flag('owner'), title: flag('title'), follow: yes('follow'), preview: dry });
  if (op === 'import') return importProject(p, item(1), need('checksum'), flag('owner') ?? 'local', dry);
  p.meta();
  switch (op) {
    case 'catchup':
      return p.lock(() => {
        p.recover();
        return overview(p);
      });
    case 'mirror':
      return mirror(p, writer, positionals[1]);
    case 'machines': {
      const policy = machines(p, writer, flag('prefer'), flag('specialists'));
      return yes('check') ? checkMachines(p) : policy;
    }
    case 'receipt':
      return receipt(p, item(1), yes('accept'), writer);
    case 'status':
      return status(p);
    case 'brief':
      return brief(p, at);
    case 'history':
      return history(p, num('limit'));
    case 'read':
      return readDocument(p, item(1), at);
    case 'search':
      return search(p, item(1), at, bounded(num('limit') ?? 30, 1, 500, 'Limit'));
    case 'memory':
      return memory(p, {
        from: flag('from'),
        to: flag('to'),
        file: flag('file'),
        at,
        expect: flag('expect'),
        preview: dry,
        writer,
      });
    case 'note':
      return note(p, writer, item(1), body(), yes('replace'), flag('expect'));
    case 'claim':
    case 'publish':
    case 'release':
      return board(p, writer, op, item(1), need('by'), op === 'release' ? '' : body());
    case 'job':
      return job(p, writer, item(1), item(2), body(), flag('check'));
    case 'chats': {
      const n = num('set-limit');
      return n === undefined ? chats(p) : setLimit(p, writer, n);
    }
    case 'retire':
      return retire(p, writer, item(1));
    case 'chat':
    case 'run':
    case 'distill': {
      const options: RunOptions =
        op === 'distill'
          ? {
              ...memoryRequest(p, writer, positionals.slice(1), flag('engine') ?? 'claude', flag('model')),
              on: flag('on'),
              request: flag('request'),
            }
          : {
              writer,
              task: body(),
              on: flag('on'),
              retrySafe: yes('retry-safe'),
              request: flag('request'),
              chat: op === 'chat' ? item(1) : flag('chat'),
              owns: flag('owns'),
              restart: yes('restart'),
              recover: yes('recover'),
              include: flag('include'),
              engine: flag('engine'),
              model: flag('model'),
              effort: flag('effort'),
              mode: flag('mode'),
              from: flag('from'),
              input: inputs ?? many('input'),
              tools: flag('tools'),
              collect: many('collect'),
              publish: flag('publish'),
              artifact: flag('artifact'),
              at,
              timeout: num('timeout'),
            };
      return dry ? preview(p, options) : start(p, options, yes('wait'));
    }
    case 'promote':
      return promote(p, writer, item(1));
    case 'research':
      return startResearch(
        p,
        {
          writer,
          task: body(),
          engines: need('engines').split(','),
          rounds: num('rounds'),
          judge: flag('judge'),
          grader: flag('grader'),
          coordinator: flag('coordinator'),
          concurrency: num('concurrency'),
          budget: num('budget'),
          fresh: num('fresh'),
          from: flag('from'),
          input: inputs ?? many('input'),
          on: flag('on'),
          request: flag('request'),
          tools: flag('tools'),
          candidate: flag('candidate'),
          direction: flag('direction'),
          target: num('target'),
          samples: num('samples'),
          stall: num('stall'),
          timeout: num('timeout'),
          turnTimeout: num('turn-timeout'),
        },
        yes('wait'),
        dry
      );
    case 'runs':
      return listRuns(p, bounded(num('limit') ?? 20, 1, 500, 'Limit'), flag('chat'));
    case 'show':
      return show(p, resolveTurn(p, item(1)), flag('artifact'), yes('prompt'));
    case 'wait': {
      const id = resolveTurn(p, item(1));
      await waitFor(p, id, seconds(num('timeout'), 300));
      return show(p, id);
    }
    case 'stop':
      return stop(p, writer, item(1));
    case 'reconcile':
      return reconcile(p, writer);
    case '_work':
      if (worker(item(1))) await work(p, item(1));
      else await research(p, item(1));
      return;
    case 'link':
      return link(p, writer, source(item(1))!);
    case 'capture': {
      if (flag('transcript') && flag('session')) throw Error('Select one transcript or session.');
      const transcript = flag('session') ? localSession(flag('session')) : flag('transcript');
      return capture(p, { writer, transcript, dryRun: dry, rescan: yes('rescan'), assets: yes('assets') });
    }
    case 'coverage':
      return coverage(p);
    case 'messages':
    case 'threads':
    case 'files':
      return archive(p, op, {
        at,
        channel: flag('channel'),
        offset: num('offset'),
        limit: num('limit'),
        thread: flag('thread'),
        query: flag('query'),
      });
    case 'legacy':
      return legacy(p, writer, item(1), yes('assets'), dry);
    case 'handoff':
      return handoff(p, writer, need('to'), body(true), dry);
    case 'accept':
      return transfer(p, need('at'), { owner: need('owner'), channel: source(flag('channel')) });
    case 'cancel':
      return transfer(p, need('at'), { cancel: true, writer: need('writer') });
    case 'export':
      return exportProject(p, item(1), flag('scope'), dry);
    case 'mcp': {
      const { serve } = await import('./mcp.ts');
      return serve(p, writer, flag('allow-engines')?.split(',') ?? []);
    }
  }
}
export async function main(args: string[]) {
  catchSignals();
  try {
    const result = await executeCommand(args);
    if (result === undefined) return;
    console.log(typeof result === 'string' ? result : JSON.stringify(result, null, 2));
    const state = (result as { status?: string })?.status ?? '';
    if (
      ['wait', 'chat', 'run', 'distill', 'research'].includes(args[0] === 'on' ? args[2]! : args[0]!) &&
      ['failed', 'cancelled', 'interrupted'].includes(state)
    )
      process.exitCode = 1;
    if ((args[0] === 'wait' || (args[0] === 'on' && args[2] === 'wait')) && state === 'running') process.exitCode = 124;
  } catch (e) {
    console.error(JSON.stringify({ error: redact(e instanceof Error ? e.message : String(e)) }));
    process.exitCode = 1;
  }
}
if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url))
  await main(process.argv.slice(2));
