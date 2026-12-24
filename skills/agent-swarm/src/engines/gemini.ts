import { execFile, spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { promisify } from 'node:util';
import { type Chat, MOST, hasWords, oneLine } from './chats.ts';
import { newest } from './newest.ts';
import { SessionLostError, type TurnRequest } from './types.ts';

type Json = Record<string, any>;

// what an agy subcommand prints
async function agyLines(...args: string[]): Promise<string[]> {
  const { stdout } = await promisify(execFile)('agy', args, { timeout: 30_000 }).catch((err: Error & { killed?: boolean }) => {
    throw new Error(`can't run agy ${args[0]}: ${err.killed ? 'no answer in 30s' : err.message}`);
  });
  return stdout.split('\n');
}

// Said in the member's own chat after a tool was denied. The user's prompt itself is never touched
const DENIED = 'A tool you called needs a permission this session cannot grant, so it did not run. This session is read-only: no shell commands and no edits. Answer my last message without them, from what you can read or search.';

// denied = agy's own words on why the turn produced nothing
type Outcome = { session: string; reply: string; denied?: string };

// One `agy --print`: a single prompt in a new or resumed conversation
function agy(req: TurnRequest, session: string | null, prompt: string): Promise<Outcome> {
  const args = [
    '--model', req.model,
    '--output-format', 'stream-json',
    // plan mode makes edits and shell commands need a permission, and headless agy denies those.
    // --disable-slash-commands keeps the plan persona out, with it on a plain question comes back as a plan file
    '--mode', 'plan', '--disable-slash-commands', '--sandbox',
    ...(session ? ['--conversation', session] : []),
    // ponytail: agy takes the prompt only as an argument, so a huge pasted prompt hits the OS limit
    // (~1MB on macOS, 128KB per argument on linux) and this member alone fails with E2BIG
    `--print=${prompt}`,
  ];
  return new Promise((resolve, reject) => {
    const child = spawn('agy', args, { cwd: req.cwd, stdio: ['ignore', 'pipe', 'pipe'] });
    let result: Json | null = null;
    let id = session ?? '';
    const errors: string[] = [];  // stderr, the only place agy says why a turn produced nothing
    createInterface({ input: child.stdout }).on('line', (line) => {
      let event: Json;
      try { event = JSON.parse(line) as Json; } catch { return; }
      if (event['event'] === 'init') { id = String(event['conversation_id']); req.onSession(id); }
      else if (event['event'] === 'result') result = event['result'] as Json;
      else if (event['event'] === 'step_update') {
        const step = event['step_update'] as Json;
        if (step['step_type'] === 'tool' && step['state'] === 'ACTIVE') {
          req.onLog(`${step['tool_name']} ${Object.values(step['tool_info']?.parameters ?? {})[0] ?? ''}`.trim());
        }
      }
    });
    createInterface({ input: child.stderr }).on('line', (line) => { if (line.trim()) errors.push(line.trim()); });
    child.on('error', (err) => reject(new Error(`can't run agy: ${err.message}`)));
    child.on('close', (code) => {
      const reply = String(result?.['response'] ?? '').trim();
      if (result?.['status'] === 'SUCCESS' && reply) { resolve({ session: id, reply }); return; }
      // a denied tool ends the turn as SUCCESS with no text. Any stderr line can be the one, agy may print more after it
      const denied = errors.find((line) => /auto-denied/.test(line));
      if (result?.['status'] === 'SUCCESS' && denied) { resolve({ session: id, reply: '', denied }); return; }
      const message = String(result?.['error'] || errors.at(-1) || `agy exited ${code}`);
      reject(session && /conversation .* not found/i.test(message) ? new SessionLostError(message) : new Error(message));
    });
  });
}

// One turn on the Antigravity CLI, the only place Gemini Neon runs. Advisor turns only: a worker
// would need --dangerously-skip-permissions
export async function geminiTurn(request: TurnRequest): Promise<string> {
  // one model per line: ID <tab> NAME. The effort is part of the id: gemini-4-neon-xhigh
  const offered = async () => (await agyLines('models')).map((line) => line.split('\t')[0]!).filter(Boolean);
  const req = { ...request, model: await newest(request.model, 'gemini', offered, `-${request.effort}`) };
  req.onModel(req.model);
  let outcome = await agy(req, req.session, req.prompt);
  // headless agy cant ask, so a denied tool ends the turn with nothing said. Tell it, twice at most
  for (let i = 0; i < 2 && outcome.denied; i++) {
    req.onLog(`denied, asking it to answer without the tool: ${outcome.denied}`);
    outcome = await agy(req, outcome.session, DENIED);
  }
  if (outcome.denied) throw new Error(outcome.denied);
  return outcome.reply;
}

// The user's own antigravity conversations, last used first, whose title contains every word. No words matches all
export async function geminiChats(words: string[]): Promise<Chat[]> {
  // agy has no json for this. One row each, oldest first: ID  SIZE  MODIFIED  STATUS  TITLE.
  // It cuts a long title short, so only a title's first words can be searched
  const rows = await agyLines('conversations', 'list', '--limit', '0', '--sort', 'age');
  const found: Chat[] = [];
  for (const row of rows.reverse()) {
    // held by the id and the time, the two columns with a fixed shape
    const [, id, used, title] = /^([0-9a-f-]{36})\s.*?\s(\d{4}-\d\d-\d\d \d\d:\d\d)\s+\S+\s*(.*)$/.exec(row.trimEnd()) ?? [];
    if (!id || !hasWords(title!, words)) continue;
    found.push({ id, title: oneLine(title!), updatedAt: Date.parse(used!.replace(' ', 'T')) / 1000, cwd: '' });
  }
  return found.slice(0, MOST);
}
