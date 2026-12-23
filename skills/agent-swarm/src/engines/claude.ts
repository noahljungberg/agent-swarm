import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface } from 'node:readline';
import { type Chat, MOST, hasWords, oneLine } from './chats.ts';
import { SessionLostError, type TurnRequest } from './types.ts';

type Json = Record<string, any>;

function toolLine(name: string, input: Json): string {
  if (name === 'Bash') return `$ ${input['command']}`;
  return `${name} ${input['file_path'] ?? input['path'] ?? input['pattern'] ?? input['description'] ?? ''}`.trim();
}

const READ_TOOLS = 'Read,Grep,Glob,WebSearch,WebFetch';

// One `claude -p` per turn. The conversation lives in claude's own store, --resume picks it up
export function claudeTurn(req: TurnRequest): Promise<string> {
  const fresh = req.session === null;
  const session = req.session ?? randomUUID();
  const args = [
    '-p', '--output-format', 'stream-json', '--verbose',
    '--model', req.model,  // claude knows its families itself: opus = the newest opus
    ...(req.effort ? ['--effort', req.effort] : []),
    fresh ? '--session-id' : '--resume', session,
    ...(req.advisor
      // safe-mode = no hooks, plugins, skills or CLAUDE.md, so the answer is the model's own.
      // no slash commands either: a prompt that starts with "/" is still just a prompt
      ? ['--safe-mode', '--disable-slash-commands', '--tools', READ_TOOLS, '--allowedTools', READ_TOOLS, '--permission-mode', 'dontAsk']
      : ['--append-system-prompt', req.rules, '--permission-mode', 'auto']),  // plain -p declines file writes
  ];
  // the desktop app sets this for its own session. Inherited, the child waits for the app to log it in
  // and answers "Not logged in"
  const { CLAUDE_CODE_ENTRYPOINT: _, ...env } = process.env;
  return new Promise((resolve, reject) => {
    const child = spawn('claude', args, { cwd: req.cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    child.stdin.on('error', () => {});  // it may exit before reading it all, its output says why
    child.stdin.end(req.prompt);        // stdin, not argv: a prompt can outgrow the argv limit
    let result: Json | null = null;
    let tail = '';
    createInterface({ input: child.stdout }).on('line', (line) => {
      let event: Json;
      try { event = JSON.parse(line) as Json; } catch { tail = line; return; }
      if (event['type'] === 'system' && event['subtype'] === 'init') { req.onSession(String(event['session_id'])); req.onModel(String(event['model'])); }
      else if (event['type'] === 'result') result = event;
      else if (event['type'] === 'assistant') {
        for (const block of (event['message']?.content ?? []) as Json[]) {
          if (block['type'] === 'text' && block['text'].trim()) req.onLog(`says: ${block['text']}`);
          if (block['type'] === 'tool_use') req.onLog(toolLine(block['name'], block['input'] ?? {}));
        }
      }
    });
    createInterface({ input: child.stderr }).on('line', (line) => { if (line.trim()) tail = line; });
    child.on('error', (err) => reject(new Error(`can't run claude: ${err.message}`)));
    child.on('close', (code) => {
      if (result && !result['is_error']) { resolve(String(result['result'] ?? '')); return; }
      // a failed --resume reports in `errors`, not `result`
      const message = [result?.['result'], ...(result?.['errors'] ?? [])].filter(Boolean).join(' ') || tail || `claude exited ${code}`;
      reject(!fresh && /no conversation found/i.test(message) ? new SessionLostError(message) : new Error(message));
    });
  });
}

// A record's own field, from the last record of a transcript that has it. A transcript runs to 100s of
// MB, so it is searched as bytes and only the lines that mention the field are parsed
function lastField(transcript: Buffer, field: string): string {
  let end = transcript.length;
  while (end > 0) {
    const at = transcript.lastIndexOf(`"${field}":"`, end - 1);
    if (at < 0) break;
    const start = transcript.lastIndexOf('\n', at) + 1;
    const stop = transcript.indexOf('\n', at);
    try {
      const value = (JSON.parse(transcript.subarray(start, stop < 0 ? transcript.length : stop).toString()) as Json)[field];
      if (typeof value === 'string') return value;
    } catch { /* a line cut short mid-write */ }
    end = start;  // it was a tool call's field of the same name, look further back
  }
  return '';
}

// what could be read of dir, a folder that cannot be read has nothing
function entries(dir: string): string[] {
  try { return readdirSync(dir); } catch { return []; }
}

// The user's own claude code sessions (the desktop app keeps its sessions here too), last used first,
// whose title or last prompt contains every word. No words matches all
export function claudeChats(words: string[]): Chat[] {
  const root = join(process.env['CLAUDE_CONFIG_DIR'] ?? join(homedir(), '.claude'), 'projects');
  // one transcript per session: projects/FOLDER/SESSION.jsonl
  const transcripts = readdirSync(root).flatMap((folder) => entries(join(root, folder)).filter((file) => /^[0-9a-f-]{36}\.jsonl$/.test(file)).map((file) => {
    const path = join(root, folder, file);
    return { id: file.slice(0, 36), path, usedAt: statSync(path, { throwIfNoEntry: false })?.mtimeMs ?? 0 };
  })).sort((a, b) => b.usedAt - a.usedAt);
  const found: Chat[] = [];
  // ponytail: reads the 1000 most recently used transcripts whole until MOST match, about a second when
  // little matches. Keep an index if that gets slow
  for (const { id, path, usedAt } of transcripts.slice(0, 1000)) {
    if (found.length === MOST) break;
    if (found.some((chat) => chat.id === id)) continue;  // a session can have a transcript in two folders, the newer one is it
    let transcript: Buffer;
    try { transcript = readFileSync(path); } catch { continue; }  // gone since it was listed, or not ours to read
    const name = lastField(transcript, 'customTitle');
    const prompt = lastField(transcript, 'lastPrompt');
    if (!hasWords(`${name}\n${prompt}`, words)) continue;
    found.push({ id, title: oneLine(name || prompt), updatedAt: Math.floor(usedAt / 1000), cwd: lastField(transcript, 'cwd') });
  }
  return found;
}
