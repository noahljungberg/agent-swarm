const fs = require('node:fs');
const { join, basename } = require('node:path');
const { randomUUID } = require('node:crypto');
const args = process.argv.slice(2);
const value = (k) => (args.includes(k) ? args[args.indexOf(k) + 1] : null);
const engine = value('--fake') || basename(process.argv[1]);
if (args.includes('--version')) {
  console.log('test v1');
  process.exit(0);
}
const emit = (value) => console.log(JSON.stringify(value));
if (engine === 'codex' && args[0] === 'app-server') {
  const { createInterface } = require('node:readline');
  createInterface({ input: process.stdin }).on('line', (line) => {
    const m = JSON.parse(line);
    if (m.method === 'initialized') return;
    if (m.method === 'initialize') return emit({ id: m.id, result: {} });
    if (m.method !== 'thread/name/set') throw Error('Unexpected app-server call');
    const { threadId, name } = m.params;
    if (!fs.existsSync(join(process.env.HOME, 'session-' + threadId))) throw Error('Unknown test thread');
    if (name.endsWith(' · older')) return emit({ id: m.id, error: { message: 'unrecognized method' } });
    fs.writeFileSync(join(process.env.HOME, 'title-' + threadId), name);
    emit({ id: m.id, result: {} });
  });
  return;
}
let prompt = value('--prompt-file') ? fs.readFileSync(value('--prompt-file'), 'utf8') : fs.readFileSync(0, 'utf8');
if (engine === 'agy') prompt = JSON.parse(prompt).message.content;
const previous = value('--resume') || value('--conversation') || value('resume');
const session = previous || value('--session-id') || randomUUID();
if (['number', 'variance', 'invalid', 'sleepy'].includes(engine)) {
  if (engine === 'sleepy') setTimeout(() => console.log('0'), 9000);
  else if (engine === 'invalid') console.log('I give it ten points');
  else if (engine === 'variance') {
    const path = join(value('--fixture'), 'sample-count');
    const n = fs.existsSync(path) ? Number(fs.readFileSync(path, 'utf8')) : 0;
    fs.writeFileSync(path, String(n + 1));
    console.log([Number(prompt), Number(prompt) + 100, Number(prompt) - 1][n % 3]);
  } else console.log(Number(prompt));
  return;
}
if (process.env.UNRELATED_PARENT_SECRET || process.env.AGENT_SWARM_HOME || process.env.CLAUDE_CODE_SESSION_ID)
  throw Error('Parent context leaked.');
if (!process.env.SWARM_CHILD) throw Error('Missing child marker');
const home = process.env.HOME;
const sessionPath = join(home, 'session-' + session);
if (previous && !fs.existsSync(sessionPath)) throw Error('Missing native conversation');
if (engine === 'codex' && previous && (args.includes('--no-subagents') || args.includes('--no-read-memories')))
  throw Error('Fresh flags on resume');
if (
  engine === 'agy' &&
  value('--mode') === 'accept-edits' &&
  JSON.parse(value('--settings')).toolPermission === 'strict'
)
  throw Error('Strict permission setting prevents scoped edits');
if (engine === 'claude' && !args.includes('--safe-mode')) throw Error('Missing safe mode');
const cwd = fs.realpathSync(process.cwd());
const input = fs.existsSync('inputs/sample.txt') ? fs.readFileSync('inputs/sample.txt', 'utf8') : null;
const received = { engine, prompt, cwd, files: fs.readdirSync('.'), input, args, previous, session };
fs.writeFileSync(join(home, 'calls', randomUUID()), JSON.stringify(received));
let prior = previous ? fs.readFileSync(sessionPath, 'utf8') : '';
if (!args.includes('--ephemeral') && !args.includes('--no-session-persistence'))
  fs.writeFileSync(sessionPath, prior + prompt);
if (prompt.includes('SLOW-FIRST')) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 550);
if (prompt === 'helper') {
  const script = `const fs=require('node:fs');const file=process.env.HOME+'/test-helper';
    process.on('SIGTERM',()=>fs.writeFileSync(file+'-unexpected','woken'));
    fs.writeFileSync(file+'-started',String(process.pid));
    setTimeout(()=>fs.writeFileSync(file+'-unexpected','late'),1400);`;
  require('node:child_process').spawn(process.execPath, ['-e', script], { stdio: ['ignore', 'inherit', 'inherit'] });
}
if (engine === 'slow' || prompt === 'sleep') {
  setTimeout(() => console.log('delayed'), 20000);
  return;
}
if (engine === 'flaky' || prompt === 'fail') {
  console.error('failure: sk-ant-abcdef123456789xyz');
  process.exit(2);
}
if (prompt.startsWith('collect')) fs.writeFileSync('output.txt', 'chosen file');
if (prompt.startsWith('optimize file')) {
  const priorScore = fs.existsSync('relay/candidate.txt') ? Number(fs.readFileSync('relay/candidate.txt', 'utf8')) : 0;
  fs.writeFileSync('candidate.txt', String(priorScore + Number(input)));
}
if (prompt.startsWith('escape')) fs.symlinkSync(join(home, 'session-' + session), 'output.txt');
let answer = previous ? 'resumed ' + prior : 'answer ' + prompt.split('\n')[0];
if (engine === 'inspector') answer = JSON.stringify(received);
if (['one', 'two', 'three'].includes(engine)) {
  const n = 1 + ['one', 'two', 'three'].indexOf(engine);
  const match = prompt.match(/"path":"relay\/answer.md","body":"(\d+)"/);
  answer = String(match ? n + Number(match[1]) : n);
}
if (engine === 'judge') answer = '{"winner":"C1","reason":"preferred"}';
if (engine === 'coord') answer = '{"paths":["fresh","fresh"]}';
if (engine === 'broken') answer = 'not JSON';
if (engine === 'writer') answer = 'Proposed concise memory.';
if (engine === 'codex') {
  if (prompt !== 'NO-SESSION')
    emit({ type: 'thread.started', thread_id: prompt === 'WRONG-SESSION' ? randomUUID() : session });
  emit({ type: 'item.completed', item: { type: 'reasoning', text: 'not a final answer' } });
  emit({ type: 'item.completed', item: { type: 'agent_message', text: answer } });
  emit({ type: 'turn.completed', usage: { input_tokens: 4, output_tokens: 8 } });
} else if (engine === 'claude') {
  emit({ type: 'system', subtype: 'init', model: 'test-1' });
  emit({ type: 'result', session_id: session, subtype: 'success', result: answer });
} else if (engine === 'agy') {
  emit({ event: 'init', conversation_id: session });
  emit({ event: 'result', result: { status: 'SUCCESS', response: answer } });
} else console.log(answer);
