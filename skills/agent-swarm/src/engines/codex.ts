import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { SessionLostError, type TurnRequest } from './types.ts';

type Json = Record<string, any>;

// Newline JSON-RPC over a subprocess: the app-server wire format
class Rpc {
  private nextId = 0;
  private waiting = new Map<number, { resolve: (v: Json) => void; reject: (e: Error) => void }>();
  private child: ChildProcess;
  exited: Error | null = null;
  onNotify: (method: string, params: Json) => void = () => {};

  constructor(child: ChildProcess) {
    this.child = child;
    let tail = '';  // last stderr line, the only place codex says why it quit (not logged in, bad config)
    createInterface({ input: child.stderr! }).on('line', (line) => { if (line.trim()) tail = line.trim(); });
    createInterface({ input: child.stdout! }).on('line', (line) => {
      let msg: Json;
      try { msg = JSON.parse(line) as Json; } catch { return; }
      if ('method' in msg && 'id' in msg) {
        // Server asking us something. approvalPolicy=never means none should come, decline what does
        const reply = String(msg['method']).endsWith('requestApproval')
          ? { result: { decision: 'decline' } }
          : { error: { code: -32601, message: 'not supported by agent-swarm' } };
        this.send({ id: msg['id'], ...reply });
      } else if ('method' in msg) {
        this.onNotify(String(msg['method']), (msg['params'] as Json) ?? {});
      } else {
        const waiter = this.waiting.get(msg['id'] as number);
        if (!waiter) return;
        this.waiting.delete(msg['id'] as number);
        if (msg['error']) waiter.reject(new Error(String(msg['error'].message ?? JSON.stringify(msg['error']))));
        else waiter.resolve((msg['result'] as Json) ?? {});
      }
    });
    child.on('close', () => {
      this.exited = new Error(`codex app-server exited${tail ? `: ${tail}` : ''}`);
      for (const w of this.waiting.values()) w.reject(this.exited);
      this.waiting.clear();
      this.onNotify('_exit', {});
    });
  }

  send(msg: Json): void { this.child.stdin!.write(`${JSON.stringify(msg)}\n`); }

  request(method: string, params: Json = {}): Promise<Json> {
    if (this.exited) return Promise.reject(this.exited);  // nobody left to answer, dont hang
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      this.waiting.set(id, { resolve, reject });
      this.send({ id, method, params });
    });
  }
}

// Runs one turn on a started thread, resolves with the agent's last message. cwd moves the thread there first
async function runTurn(rpc: Rpc, threadId: string, req: TurnRequest, cwd?: string): Promise<string> {
  let reply = '';
  const done = new Promise<string>((resolve, reject) => {
    rpc.onNotify = (method, params) => {
      if (method === 'item/completed') {
        const item = (params['item'] ?? {}) as Json;
        if (item['type'] === 'agentMessage') { reply = String(item['text'] ?? reply); req.onLog(`says: ${reply}`); }
        else if (item['type'] === 'commandExecution') req.onLog(`$ ${item['command']} -> exit ${item['exitCode']}`);
        else if (item['type'] === 'fileChange') req.onLog(`edit ${(item['changes'] as Json[]).map((c) => c['path']).join(', ')}`);
      } else if (method === 'turn/completed') {
        const turn = (params['turn'] ?? {}) as Json;
        if (turn['status'] === 'completed') resolve(reply);
        else reject(new Error(`codex turn ${turn['status']}: ${turn['error']?.message ?? JSON.stringify(turn['error'] ?? {})}`));
      } else if (method === 'error' && !params['willRetry']) reject(new Error(String(params['error']?.message ?? 'codex error')));
      else if (method === '_exit') reject(rpc.exited!);
    };
  });
  done.catch(() => {});  // if turn/start itself fails that error is the one thrown, this one must not go unhandled
  await rpc.request('turn/start', { threadId, input: [{ type: 'text', text: req.prompt }], ...(req.effort ? { effort: req.effort } : {}), ...(cwd ? { cwd } : {}) });
  return await done;
}

// Starts an app-server and says hello. The caller kills the child when done
async function connect(flags: string[], cwd: string): Promise<{ rpc: Rpc; child: ChildProcess }> {
  const child = spawn('codex', ['app-server', ...flags], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  await new Promise<void>((resolve, reject) => {
    child.once('spawn', resolve);
    child.once('error', (err) => reject(new Error(`can't run codex: ${err.message}`)));
  });
  const rpc = new Rpc(child);
  await rpc.request('initialize', { clientInfo: { name: 'agent-swarm', version: '1' } }).catch((err) => { child.kill(); throw err; });
  rpc.send({ method: 'initialized' });
  return { rpc, child };
}

export interface CodexChat { id: string; title: string; updatedAt: number; cwd: string }

// The user's own codex threads (the ChatGPT app keeps its threads here too), last used first, whose
// title or first message contains every word. No words matches all
export async function codexChats(words: string[]): Promise<CodexChat[]> {
  const { rpc, child } = await connect([], process.cwd());
  try {
    const found: CodexChat[] = [];
    let cursor: string | null = null;
    // ponytail: looks through the 1000 most recently used threads and stops at 20 hits.
    // codex has its own searchTerm but it is case-sensitive, so we page and match here
    for (let page = 0; page < 10 && found.length < 20; page++) {
      const result: Json = await rpc.request('thread/list', { limit: 100, sortKey: 'updated_at', cursor });
      for (const thread of result['data'] as Json[]) {
        const text = `${thread['name'] ?? ''}\n${thread['preview'] ?? ''}`.toLowerCase();
        if (!words.every((word) => text.includes(word.toLowerCase()))) continue;
        // one printable line: the first with text in it, and no control characters to redraw the terminal with
        const title = String(thread['name'] || thread['preview'] || '').replace(/[\x00-\x09\x0b-\x1f\x7f]/g, '')
          .split('\n').find((line) => line.trim())?.trim().slice(0, 80) ?? '(no title)';
        found.push({ id: String(thread['id']), title, updatedAt: Number(thread['updatedAt']), cwd: String(thread['cwd']) });
      }
      cursor = result['nextCursor'] as string | null;
      if (!cursor) break;
    }
    return found.slice(0, 20);
  } finally {
    child.kill();
  }
}

// One `codex app-server` per turn: thread/resume picks the conversation up, and a fresh process can't carry stale state
export async function codexTurn(req: TurnRequest): Promise<string> {
  // an advisor runs without the user's hooks and plugins, they inject personas into the answer
  const { rpc, child } = await connect(req.advisor ? ['--disable', 'hooks', '--disable', 'plugins'] : [], req.cwd);
  try {
    const policy = req.advisor
      ? { model: req.model, sandbox: 'read-only', approvalPolicy: 'never', config: { web_search: 'live' } }
      // never-ask + workspace-write: unattended, can edit the cwd, cant write .git (codex protects it on purpose)
      : { model: req.model, sandbox: 'workspace-write', approvalPolicy: 'never', developerInstructions: req.rules };
    let started: Json;
    if (req.session) {
      // a chat the user already had stays in its own folder, one we started stays in ours
      const where = req.attached ? {} : { cwd: req.cwd };
      started = await rpc.request('thread/resume', { ...where, ...policy, threadId: req.session, excludeTurns: true }).catch((err: Error) => {
        throw /no rollout found/i.test(err.message) ? new SessionLostError(err.message) : err;
      });
    } else {
      started = await rpc.request('thread/start', { cwd: req.cwd, ...policy });
    }
    const threadId = String(started['thread']?.id);
    req.onSession(threadId);
    // its own folder is gone (the chat came from another machine) -> commands there fail, so work from ours
    const home = started['thread']?.cwd;
    const stranded = req.attached && typeof home === 'string' && !existsSync(home);
    return await runTurn(rpc, threadId, req, stranded ? req.cwd : undefined);
  } finally {
    child.kill();
  }
}
