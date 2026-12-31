// A provider owns its authentication and conversation format. Only explicit input crosses this boundary.
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { accessSync, constants, existsSync, lstatSync, unlinkSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join, resolve } from 'node:path';
import { HOME } from '../store.ts';
import { terminateGroup } from '../process-group.ts';
import { atomic, digest, key, readText, redact, uid } from './storage.ts';

export const engines = ['claude', 'codex', 'agy', 'grok'];
export type Tools = 'none' | 'files' | 'web';
export interface Engine {
  engine: string;
  model?: string;
  effort?: string;
  tools: Tools;
}
export interface Response {
  answer: string;
  session?: string;
  titled?: boolean;
  model?: string;
  usage?: Record<string, number>;
}
type Json = Record<string, any>;
type Program = { command: string; args: string[] };
type Input = { command: string; args: string[]; stdin: string; cwd: string; env?: NodeJS.ProcessEnv };
export interface Control {
  deadline: number;
  cancelled: () => boolean;
  started?: (pid: number) => void;
}
const file = resolve(HOME, 'providers.json');
const builtin = (name: string) => engines.includes(name);
const allowed = /^[a-zA-Z0-9][a-zA-Z0-9._:/+-]{0,180}$/;
export function providerConfig() {
  const data = existsSync(file) ? JSON.parse(readText(file, 256 * 1024)) : {};
  if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Invalid providers.json');
  function parse(section: 'providers' | 'graders') {
    const map = new Map<string, Program>();
    for (const [k, v] of Object.entries(data[section] || {}) as [string, Program][]) {
      key(k, 'provider or grader');
      if (section === 'providers' && builtin(k)) throw Error('Built-in provider names are reserved.');
      if (
        !v ||
        typeof v.command !== 'string' ||
        !isAbsolute(v.command) ||
        !Array.isArray(v.args) ||
        v.args.some((s) => typeof s !== 'string' || s.includes('\0'))
      )
        throw Error('Use an absolute command and an array of string args in ' + file);
      map.set(k, { command: v.command, args: v.args });
    }
    return map;
  }
  return { file, providers: parse('providers'), graders: parse('graders') };
}
export function normalize(name: string) {
  return name === 'antigravity' || name === 'gemini' ? 'agy' : key(name, 'engine');
}
export function validateEngine(e: Engine) {
  key(e.engine, 'engine');
  if (e.model !== undefined && !allowed.test(e.model)) throw Error('Invalid model ID.');
  if (e.effort !== undefined && !allowed.test(e.effort)) throw Error('Invalid effort.');
  if (!['none', 'web', 'files'].includes(e.tools)) throw Error('Expected tools none, web or files.');
  if (!builtin(e.engine)) {
    const prog = providerConfig().providers.get(e.engine);
    if (!prog) throw Error('Unknown provider ' + e.engine + '. Configure it in ' + file);
    if (e.tools === 'web' || e.model || e.effort)
      throw Error('Configure search, model and effort in the local provider definition.');
    return digest(JSON.stringify(prog));
  }
  if (e.engine === 'grok' && (e.tools !== 'none' || e.effort))
    throw Error('Grok supports text-only workers without an effort override.');
  if (e.tools === 'web' && !['claude', 'codex'].includes(e.engine)) throw Error('Web search requires Claude or Codex.');
  return 'builtin';
}
function childEnv() {
  const env: NodeJS.ProcessEnv = {
    SWARM_CHILD: '1',
    NO_COLOR: '1',
    TERM: 'dumb',
    CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1',
    CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1',
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
    GROK_AGENT_DASHBOARD: '0',
  };
  for (const name of [
    'HOME',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'TMPDIR',
    'XDG_CONFIG_HOME',
    'XDG_DATA_HOME',
    'XDG_STATE_HOME',
    'CLAUDE_CONFIG_DIR',
    'CODEX_HOME',
    'GROK_HOME',
    'SSL_CERT_FILE',
    'NODE_EXTRA_CA_CERTS',
  ]) {
    if (process.env[name]) env[name] = process.env[name];
  }
  // Reject relative PATH entries so an input file named after a CLI can never be invoked.
  env.PATH = [
    ...(process.env.PATH || '').split(delimiter).filter(isAbsolute),
    join(homedir(), '.local/bin'),
    join(homedir(), '.grok/bin'),
    '/opt/homebrew/bin',
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ].join(delimiter);
  return env;
}
function find(command: string) {
  for (const path of isAbsolute(command)
    ? [command]
    : childEnv()
        .PATH!.split(delimiter)
        .map((dir) => join(dir, command))) {
    try {
      accessSync(path, constants.X_OK);
      if (!lstatSync(path).isDirectory()) return path;
    } catch {
      /* try next */
    }
  }
  return null;
}
export function installedProviders() {
  return engines.filter((name) => find(name) !== null);
}
export function doctor() {
  const config = providerConfig();
  const providers = [...engines, ...config.providers.keys()].map((engine) => {
    const command = find(config.providers.get(engine)?.command ?? engine);
    const version =
      command && builtin(engine)
        ? spawnSync(command, ['--version'], { env: childEnv(), encoding: 'utf8', timeout: 4500 })
            .stdout?.trim()
            .split('\n')[0]
        : undefined;
    return {
      engine,
      command,
      version,
      available: !!command,
      nativeResume: builtin(engine),
      tools: [
        'none',
        ...(engine !== 'grok' ? ['files'] : []),
        ...(['claude', 'codex'].includes(engine) ? ['web'] : []),
      ],
    };
  });
  return {
    node: process.version,
    git: find('git'),
    providers,
    config: file,
    graders: [...config.graders.keys()],
    note: 'Checks local executables only. Each CLI handles its own sign-in, service availability, policies and usage.',
  };
}
export class Interrupted extends Error {}
export function check(c: Control) {
  if (c.cancelled()) throw new Interrupted('Cancelled.');
  if (Date.now() >= c.deadline) throw new Interrupted('Time limit reached.');
}
// A separate process group lets a timeout stop grandchildren too. Do not keep raw model event logs.
export function execute(input: Input, c: Control, max = 16 * 1024 * 1024): Promise<string> {
  check(c);
  const command = find(input.command);
  if (!command) throw Error('Cannot find an executable for ' + input.command + '. Run swarm-project doctor.');
  return new Promise((ok, fail) => {
    const child = spawn(command, input.args, {
      cwd: input.cwd,
      env: input.env ?? childEnv(),
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: true,
    });
    let stdout = '',
      stderr = '',
      failure: Error | undefined,
      killer: NodeJS.Timeout | undefined;
    let ended = false;
    function cleanup() {
      if (!child.pid || ended) return;
      ended = true;
      try {
        terminateGroup(child.pid);
      } catch (e) {
        failure = e as Error;
      }
    }
    function cancel(reason: Error) {
      if (failure) return;
      failure = reason;
      // Give only the CLI a chance to close. A group TERM could wake a tool's parent shell.
      try {
        child.kill('SIGTERM');
      } catch {
        /* already exiting */
      }
      killer = setTimeout(cleanup, 1500);
    }
    const timer = setInterval(() => {
      try {
        check(c);
      } catch (err) {
        cancel(err as Error);
      }
    }, 150);
    // A descendant can inherit the pipes, delaying 'close' long after the CLI has exited.
    child.once('exit', () => {
      if (failure) cleanup();
    });
    child.once('spawn', () => {
      try {
        c.started?.(child.pid!);
      } catch (e) {
        cancel(e as Error);
      }
    });
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (s: string) => {
      if (!failure) {
        stdout += s;
        if (stdout.length > max) cancel(Error('Provider output too large.'));
      }
    });
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (s: string) => {
      stderr = (stderr + s).slice(-4096);
    });
    child.stdin.on('error', () => {
      /* a child can decline the prompt and report a better error on stderr */
    });
    child.on('error', (e) => {
      failure ??= e;
    });
    child.once('close', (code, signalName) => {
      clearInterval(timer);
      clearTimeout(killer);
      if (failure) {
        cleanup();
        fail(failure);
        return;
      }
      if (code !== 0) {
        const error =
          parseFailure(stdout) || stderr.trim().split('\n').slice(-3).join('\n') || 'No diagnostic from CLI';
        fail(Error(redact(input.command + ' exited ' + (signalName ?? code) + ': ' + error.slice(-1200))));
      } else ok(stdout);
    });
    child.stdin.end(input.stdin);
  });
}
function parseFailure(stdout: string) {
  for (const line of stdout.trim().split('\n').slice(-8).reverse()) {
    try {
      const o = JSON.parse(line);
      const err =
        o.error?.message ||
        o.result?.error ||
        (o.is_error ? o.result : undefined) ||
        (o.type === 'error' ? o.message : null);
      if (typeof err === 'string') return err;
    } catch {
      /* ignore non-events */
    }
  }
  return '';
}
function tokenUsage(o: Json | undefined) {
  if (!o) return;
  return Object.fromEntries(
    Object.entries(o).filter(([k, v]) => /^[a-zA-Z_]*[Tt]okens$/.test(k) && typeof v === 'number')
  ) as Record<string, number>;
}
export function decode(engine: string, raw: string, expected?: string): Response {
  let answer = '',
    // Claude and Grok accept an ID from the caller. Codex and Antigravity must identify their saved thread.
    session = engine === 'grok' || engine === 'claude' ? expected : undefined,
    model: string | undefined,
    usage: Response['usage'],
    error = '',
    success = false;
  if (!builtin(engine) || engine === 'grok') {
    answer = raw;
    success = true;
  } else
    for (const line of raw.split('\n')) {
      let o: Json;
      try {
        o = JSON.parse(line);
      } catch {
        continue;
      }
      if (!o || typeof o !== 'object') continue;
      if (engine === 'codex') {
        if (o.type === 'thread.started') session = o.thread_id;
        if (o.type === 'item.completed' && o.item?.type === 'agent_message') answer = o.item.text;
        if (o.type === 'turn.completed') {
          usage = tokenUsage(o.usage);
          success = true;
        }
        if (o.type === 'turn.failed') error = o.error?.message || 'Turn failed.';
      } else if (engine === 'claude') {
        if (o.type === 'system' && o.subtype === 'init') model = o.model;
        if (o.type === 'result') {
          session = o.session_id || session;
          if (o.is_error || (o.subtype && o.subtype !== 'success'))
            error = o.result || o.errors?.join(', ') || 'Claude failed.';
          else {
            answer = o.result;
            usage = tokenUsage(o.usage);
            success = true;
          }
        }
      } else if (engine === 'agy') {
        if (o.event === 'init') session = o.conversation_id;
        if (o.event === 'result') {
          session = o.result?.conversation_id || session;
          if (o.result?.status !== 'SUCCESS') error = o.result?.error || 'Antigravity failed.';
          else {
            answer = o.result?.response;
            success = true;
          }
        }
      }
    }
  if (error) throw Error(redact(String(error).slice(-1200)));
  if (!success || typeof answer !== 'string' || !answer.trim())
    throw Error(
      redact(parseFailure(raw) || 'The CLI returned no completed answer. Check sign-in, tool permissions and model.')
    );
  if (answer.length > 2_000_000) throw Error('Final answer exceeds 2 million characters.');
  if (expected && !session) throw Error('The provider did not confirm the requested conversation ID.');
  if (expected && session !== expected) throw Error('Provider returned an unexpected conversation ID.');
  return {
    answer: redact(answer.trim()),
    session: typeof session === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9_-]{1,180}$/.test(session) ? session : undefined,
    usage,
    model: typeof model === 'string' ? model : undefined,
  };
}
export async function infer(
  e: Engine,
  prompt: string,
  cwd: string,
  control: Control,
  prior?: string,
  fingerprint?: string,
  conversation: { title?: string; disposable?: boolean } = {}
) {
  const current = validateEngine(e);
  if (fingerprint && current !== fingerprint) throw Error('The local provider definition changed.');
  const args: string[] = [];
  let command = e.engine,
    stdin = prompt,
    expected = prior,
    temp: string | undefined;
  if (e.model) args.push('--model', e.model);
  if (e.effort) args.push('--effort', e.effort);
  if (e.engine === 'claude') {
    expected = prior || randomUUID();
    const tools = e.tools === 'files' ? 'Read,Edit,Write,Glob,Grep' : e.tools === 'web' ? 'WebSearch,WebFetch' : '';
    args.push(
      '-p',
      '--output-format',
      'stream-json',
      '--verbose',
      '--safe-mode',
      '--restricted',
      '--no-chrome',
      '--disable-slash-commands',
      '--strict-mcp-config',
      '--permission-mode',
      e.tools === 'files' ? 'acceptEdits' : 'dontAsk',
      '--tools',
      tools,
      prior ? '--resume' : '--session-id',
      expected
    );
    if (e.tools === 'web') args.push('--allowedTools', tools);
    if (conversation.disposable) args.push('--no-session-persistence');
    else if (conversation.title) args.push('--name', conversation.title);
  } else if (e.engine === 'codex') {
    args.unshift('exec');
    args.push(
      '--json',
      '--skip-git-repo-check',
      '--ignore-user-config',
      ...(prior ? [] : ['--no-read-memories', '--no-subagents']),
      '--enable',
      'skip_host_skill_discovery',
      '-c',
      'project_doc_max_bytes=0',
      '-c',
      'skills.include_instructions=false',
      '--web-search',
      e.tools === 'web' ? 'live' : 'disabled',
      '--sandbox',
      e.tools === 'files' ? 'workspace-write' : 'read-only'
    );
    for (const feature of ['memories', 'plugins', 'apps', 'hooks', 'shell_tool', 'unified_exec'])
      args.push('--disable', feature);
    if (conversation.disposable) args.push('--ephemeral');
    if (prior) args.push('resume', prior);
    args.push('-');
  } else if (e.engine === 'agy') {
    const deny = ['command(*)', 'mcp(*)', 'read_url(*)', 'execute_url(*)', 'download_url(*)'];
    if (e.tools !== 'files') deny.push('read_file(*)', 'write_file(*)');
    args.push(
      '--no-server',
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
      '--disable-slash-commands',
      '--sandbox',
      '--mode',
      e.tools === 'files' ? 'accept-edits' : 'plan',
      '--settings',
      JSON.stringify({
        ...(e.tools === 'files' ? {} : { toolPermission: 'strict' }),
        allowNonWorkspaceAccess: false,
        permissions: { deny },
      })
    );
    if (prior) args.push('--conversation', prior);
    stdin = JSON.stringify({ event: 'user', message: { content: prompt } }) + '\n';
  } else if (e.engine === 'grok') {
    expected = prior || randomUUID();
    temp = join(cwd, '.prompt-' + uid());
    args.push(
      '--prompt-file',
      temp,
      '--output-format',
      'plain',
      '--no-subagents',
      '--disable-web-search',
      '--verbatim',
      '--tools',
      '',
      '--permission-mode',
      'dontAsk',
      prior ? '--resume' : '--session-id',
      expected
    );
    stdin = '';
    atomic(temp, prompt);
  } else {
    if (prior) throw Error('This provider cannot resume native sessions. Use relay.');
    const program = providerConfig().providers.get(e.engine)!;
    command = program.command;
    args.push(...program.args);
  }
  try {
    const output = await execute({ command, args, stdin, cwd }, control);
    const result = decode(e.engine, output, expected);
    if (conversation.title && !prior && result.session && e.engine === 'codex') {
      // Cosmetic metadata must never cost a successful turn or trigger a retry.
      const timeout = Math.min(3500, control.deadline - Date.now() - 1500);
      result.titled = false;
      if (timeout > 0) {
        try {
          const { nameCodexThread } = await import('../engines/codex.ts');
          await nameCodexThread(cwd, childEnv(), result.session, conversation.title, timeout);
          result.titled = true;
        } catch {
          /* Older app servers may not support thread/name/set. */
        }
      }
    }
    return result;
  } finally {
    if (temp && existsSync(temp)) unlinkSync(temp);
  }
}
export function grader(name: string) {
  const program = providerConfig().graders.get(key(name, 'grader'));
  if (!program) throw Error('Configure this trusted grader in ' + file + ' first.');
  return { program, fingerprint: digest(JSON.stringify(program)) };
}
export async function grade(name: string, fingerprint: string, answer: string, cwd: string, control: Control) {
  const g = grader(name);
  if (g.fingerprint !== fingerprint) throw Error('The grader definition changed.');
  const value = (
    await execute(
      { ...g.program, stdin: answer, cwd, env: { PATH: childEnv().PATH, LANG: 'C', SWARM_CHILD: '1' } },
      control,
      1024
    )
  ).trim();
  if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/.test(value) || !Number.isFinite(Number(value))) {
    throw Error('The grader must return one finite number.');
  }
  return Number(value);
}
