// The whole tool through its real surface: the CLI, a detached runner, and fake claude/codex/agy on PATH

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
const STUBS = fileURLToPath(new URL('./stubs', import.meta.url));

const homes: string[] = [];
after(() => { for (const home of homes) rmSync(home, { recursive: true, force: true }); });

function sandbox(extraEnv: Record<string, string> = {}) {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'swarm-')));
  homes.push(home);
  const env = { ...process.env, AGENT_SWARM_HOME: join(home, 'state'), FAKE_ENGINE_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude-config'), PATH: `${STUBS}:${process.env['PATH']}`, ...extraEnv };
  // input = the task or prompt on stdin
  const swarm = (args: string[], cwd = home, input = '') => spawnSync(process.execPath, [CLI, ...args], { env, cwd, encoding: 'utf8', input });
  return { home, swarm };
}

function until(what: string, condition: () => boolean): void {
  for (const deadline = Date.now() + 15_000; !condition();) {
    if (Date.now() > deadline) assert.fail(`timed out waiting until ${what}`);
  }
}

function repo(dir: string): string {
  mkdirSync(dir);
  execFileSync('git', ['init', '-q'], { cwd: dir });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'init'], { cwd: dir });
  return dir;
}

for (const engine of ['codex', 'claude']) {
  test(`${engine}: a second task continues the same conversation`, () => {
    const { home, swarm } = sandbox();
    assert.match(swarm(['run', 'a', '--engine', engine, '--', 'hello there']).stdout, /a: working/);
    let waited = swarm(['wait', 'a']);
    assert.equal(waited.status, 0);
    assert.match(waited.stdout, /== a: done, turn 1/);
    assert.match(waited.stdout, /turn 1: hello there/);

    swarm(['run', 'a', '--', 'again']);
    waited = swarm(['wait', 'a']);
    assert.match(waited.stdout, /turn 2: again/);  // the fake counts turns per session, so 2 = it was resumed
    assert.match(swarm(['log', 'a']).stdout, /\$ echo hi/);

    const sent = readFileSync(join(home, `${engine}-args.json`), 'utf8');
    assert.match(sent, engine === 'codex' ? /"gpt-6\.10-astra"/ : /"opus"/);
    assert.match(sent, /You are a worker agent/);
  });

  test(`${engine}: a task for a busy worker queues behind the turn`, () => {
    const { swarm } = sandbox();
    swarm(['run', 'a', '--engine', engine, '--', 'sleep 400 one']);
    assert.match(swarm(['run', 'a', '--', 'two']).stdout, /queued behind/);
    // one reply back per task given, then only the last one again
    assert.match(swarm(['wait']).stdout, /== a: done, turn 1[^]*turn 1: sleep 400 one[^]*== a: done, turn 2[^]*turn 2: two/);
    const again = swarm(['wait', 'a']).stdout;
    assert.match(again, /turn 2: two/);
    assert.doesNotMatch(again, /turn 1: sleep/);
  });

  test(`${engine}: a failed turn fails the wait`, () => {
    const { swarm } = sandbox();
    swarm(['run', 'a', '--engine', engine, '--', 'FAIL']);
    const waited = swarm(['wait', 'a']);
    assert.equal(waited.status, 1);
    assert.match(waited.stdout, /== a: failed, turn 1[^]*boom/);
  });

  test(`${engine}: stop cuts the turn, the next task still resumes`, () => {
    const { swarm } = sandbox();
    swarm(['run', 'a', '--engine', engine, '--', 'sleep 60000 forever']);
    until('the turn is running', () => /echo hi/.test(swarm(['log', 'a']).stdout));
    assert.equal(swarm(['wait', 'a', '--timeout', '1']).status, 124);
    assert.match(swarm(['stop', 'a']).stdout, /a: stopped/);
    assert.match(swarm(['list']).stdout, /a\s+stopped/);
    swarm(['run', 'a', '--', 'back']);
    const waited = swarm(['wait', 'a']);
    assert.match(waited.stdout, /turn 2: back/);
    assert.equal(waited.status, 0);  // our own stop is not reported back as a failure
  });

  test(`${engine}: a lost session starts fresh and says so`, () => {
    const { home, swarm } = sandbox();
    swarm(['run', 'a', '--engine', engine, '--', 'one']);
    swarm(['wait', 'a']);
    for (const f of readdirSync(home)) if (f.startsWith(`${engine}-`)) rmSync(join(home, f));
    swarm(['run', 'a', '--', 'two']);
    assert.match(swarm(['wait', 'a']).stdout, /earlier conversation is gone[^]*turn 1: two/);
  });
}

test('wait with no names still returns a turn that finished before it was called', () => {
  const { swarm } = sandbox();
  swarm(['run', 'a', '--engine', 'claude', '--', 'FAIL']);
  until('a has failed', () => /a\s+failed/.test(swarm(['list']).stdout));
  const waited = swarm(['wait']);
  assert.match(waited.stdout, /== a: failed, turn 1/);
  assert.equal(waited.status, 1);
  assert.match(swarm(['wait']).stdout, /nothing to wait for/);
});

test('a timed out wait does not repeat the previous task\'s reply', () => {
  const { swarm } = sandbox();
  swarm(['run', 'a', '--engine', 'claude', '--', 'one']);
  swarm(['wait', 'a']);
  swarm(['run', 'a', '--', 'sleep 60000 two']);
  const timedOut = swarm(['wait', 'a', '--timeout', '1']);
  assert.equal(timedOut.status, 124);
  assert.doesNotMatch(timedOut.stdout, /turn 1: one/);
  swarm(['stop', 'a']);
});

test('stop keeps the replies that were not printed yet', () => {
  const { swarm } = sandbox();
  swarm(['run', 'a', '--engine', 'claude', '--', 'one']);
  until('turn 1 is done', () => /a\s+done/.test(swarm(['list']).stdout));
  swarm(['run', 'a', '--', 'sleep 60000 two']);
  until('turn 2 is running', () => /turn 2 started[^]*echo hi/.test(swarm(['log', 'a']).stdout));
  swarm(['stop', 'a']);
  assert.match(swarm(['wait', 'a']).stdout, /turn 1: one/);
});

test('stop also kills a tool process that ignores TERM', () => {
  const { home, swarm } = sandbox();
  swarm(['run', 'a', '--engine', 'claude', '--', 'stubborn late.txt sleep 60000']);
  until('the turn is running', () => /echo hi/.test(swarm(['log', 'a']).stdout));
  swarm(['stop', 'a']);
  spawnSync('sleep', ['4.5']);  // past the moment the child would have written
  assert.ok(!existsSync(join(home, 'late.txt')));
});

test('a live runner is not called dead when ps is unusable', () => {
  // /usr/bin has env and git but, on macOS, no ps
  const { swarm } = sandbox({ PATH: `${STUBS}:${dirname(process.execPath)}:/usr/bin` });
  swarm(['run', 'a', '--engine', 'claude', '--', 'sleep 3000 x']);
  until('the turn is running', () => /echo hi/.test(swarm(['log', 'a']).stdout));
  assert.match(swarm(['list']).stdout, /a\s+busy/);
  assert.match(swarm(['wait', 'a']).stdout, /== a: done, turn 1/);
});

test('a name only resolves inside its own project', () => {
  const { home, swarm } = sandbox();
  const [one, two] = [join(home, 'one'), join(home, 'two')];
  mkdirSync(one);
  mkdirSync(two);
  swarm(['run', 'a', '--engine', 'claude', '--', 'x'], one);
  until('a is done', () => /a\s+done/.test(swarm(['list']).stdout));

  const other = swarm(['run', 'a', '--', 'y'], two);
  assert.equal(other.status, 2);
  assert.match(other.stderr, /belongs to another project/);
  for (const command of ['wait', 'stop', 'log', 'rm']) assert.equal(swarm([command, 'a'], two).status, 2, command);
  assert.match(swarm(['wait'], two).stdout, /nothing to wait for/);  // and does not eat a's unread reply

  assert.match(swarm(['wait'], one).stdout, /turn 1: x/);
  assert.match(swarm(['run', 'a', '--cwd', one, '--', 'y'], two).stdout, /a: working/);
  swarm(['wait', 'a'], one);
});

test('--worktree hires into its own worktree, wait lists what is uncommitted', () => {
  const { home, swarm } = sandbox();
  const main = repo(join(home, 'repo'));
  const tree = join(home, 'state', 'worktrees', 'repo-w');

  assert.match(swarm(['run', 'w', '--engine', 'claude', '--worktree', '--', 'touch made.txt'], main).stdout, /on new branch agent\/w/);
  assert.match(swarm(['wait', 'w'], main).stdout, /uncommitted in .*repo-w:\n\?\? made\.txt/);
  assert.ok(existsSync(join(tree, 'made.txt')));
  assert.ok(!existsSync(join(main, 'made.txt')));

  // from the main checkout the same name reaches the same worker, and repeating the hiring flags is fine
  swarm(['run', 'w', '--worktree', '--', 'more'], main);
  assert.match(swarm(['wait', 'w'], main).stdout, /turn 2: more/);

  // uncommitted is read live: once the orchestrator commits, wait stops listing it
  execFileSync('git', ['add', '-A'], { cwd: tree });
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '-m', 'made'], { cwd: tree });
  assert.doesNotMatch(swarm(['wait', 'w'], main).stdout, /uncommitted/);

  assert.equal(swarm(['wait', 'w', '--timeout', '10m'], main).status, 2);
  assert.equal(swarm(['rm', '../..'], main).status, 2);
  assert.match(swarm(['rm', 'w'], main).stdout, /worktree stays at/);
  assert.ok(existsSync(tree));

  // hired again under the same name, it gets its old worktree back with a fresh conversation
  assert.match(swarm(['run', 'w', '--engine', 'claude', '--worktree', '--', 'again'], main).stdout, /back in its worktree/);
  assert.match(swarm(['wait', 'w'], main).stdout, /turn 1: again/);
});

test('hiring flags an existing worker cannot honour are refused', () => {
  const { home, swarm } = sandbox();
  const main = repo(join(home, 'repo'));
  mkdirSync(join(main, 'sub'));
  swarm(['run', 'h', '--engine', 'claude', '--', 'x'], main);
  swarm(['wait', 'h'], main);
  const worktree = swarm(['run', 'h', '--worktree', '--', 'y'], main);
  assert.equal(worktree.status, 2);
  assert.match(worktree.stderr, /without a worktree/);
  assert.equal(swarm(['run', 'h', '--cwd', join(main, 'sub'), '--', 'y'], main).status, 2);
  assert.equal(swarm(['run', 'h', '--engine', 'codex', '--', 'y'], main).status, 2);
});

test('a claude turn started from inside the desktop app does not inherit its entrypoint', () => {
  const { home, swarm } = sandbox({ CLAUDE_CODE_ENTRYPOINT: 'claude-desktop' });
  swarm(['run', 'a', '--engine', 'claude', '--', 'x']);
  swarm(['wait', 'a']);
  assert.equal(readFileSync(join(home, 'claude-entrypoint.txt'), 'utf8'), 'unset');
});

// --- the council ---

const SEATS = [['fable', 'claude'], ['astra', 'codex'], ['neon', 'gemini']] as const;
const PROMPT = `Why is "x" != 'y'?\n  $HOME \`ls\` --flag ünïcödé\n\n- the last line`;

test('ask gives every council member the prompt unchanged, read-only, and prints each answer', () => {
  const { home, swarm } = sandbox();
  const asked = swarm(['ask', 'q'], home, PROMPT);
  assert.equal(asked.status, 0);
  assert.match(asked.stdout, /q: asking fable, astra, neon \(new chats\)/);
  for (const [member, engine] of SEATS) {
    assert.equal(readFileSync(join(home, `${engine}-prompt.txt`), 'utf8'), PROMPT, engine);
    assert.ok(asked.stdout.includes(`== q-${member}: done, turn 1`), member);
  }
  assert.equal(asked.stdout.split(`turn 1: ${PROMPT}`).length - 1, 3);

  const READ_ONLY = ['--safe-mode', '--disable-slash-commands', '--tools', 'Read,Grep,Glob,WebSearch,WebFetch', 'dontAsk'];
  const claude = JSON.parse(readFileSync(join(home, 'claude-args.json'), 'utf8')) as string[];
  assert.deepEqual([...READ_ONLY, 'fable', 'xhigh'].filter((a) => !claude.includes(a)), []);
  assert.ok(!claude.includes('--append-system-prompt') && !claude.includes('auto'));
  const codex = JSON.parse(readFileSync(join(home, 'codex-args.json'), 'utf8'));
  assert.deepEqual([codex.model, codex.sandbox, codex.developerInstructions, codex.config], ['gpt-6.10-astra', 'read-only', undefined, { web_search: 'live' }]);
  assert.deepEqual(codex.argv, ['app-server', '--disable', 'hooks', '--disable', 'plugins']);
  assert.equal(readFileSync(join(home, 'codex-effort.txt'), 'utf8'), 'xhigh');
  const gemini = JSON.parse(readFileSync(join(home, 'gemini-args.json'), 'utf8')) as string[];
  assert.deepEqual(['gemini-4.5-neon-xhigh', 'plan', '--disable-slash-commands', '--sandbox'].filter((a) => !gemini.includes(a)), []);
  assert.match(swarm(['log', 'q-neon']).stdout, /read_file note\.txt/);

  // the same thread continues each member's own chat, --to picks who is asked (once each)
  const again = swarm(['ask', 'q', '--to', 'astra,neon,astra'], home, 'and then?');
  assert.match(again.stdout, /q: asking astra, neon \(continuing their chats, 1 turn so far\)/);
  assert.match(again.stdout, /== q-astra: done, turn 2[^]*turn 2: and then\?[^]*== q-neon: done, turn 2[^]*turn 2: and then\?/);
  assert.doesNotMatch(again.stdout, /q-fable|turn 3/);
  assert.match(swarm(['ask', 'q', '--to', 'fable'], home, 'and you?').stdout, /== q-fable: done, turn 2/);

  // a resumed turn is still read-only
  const resumedClaude = JSON.parse(readFileSync(join(home, 'claude-args.json'), 'utf8')) as string[];
  assert.deepEqual([...READ_ONLY, '--resume'].filter((a) => !resumedClaude.includes(a)), []);
  const resumedCodex = JSON.parse(readFileSync(join(home, 'codex-resume.json'), 'utf8'));
  assert.deepEqual([resumedCodex.sandbox, resumedCodex.config], ['read-only', { web_search: 'live' }]);
  const resumedGemini = JSON.parse(readFileSync(join(home, 'gemini-args.json'), 'utf8')) as string[];
  assert.deepEqual(['--conversation', 'plan', '--disable-slash-commands', '--sandbox'].filter((a) => !resumedGemini.includes(a)), []);
});

test('ask takes the prompt on stdin only, so a stray argument can never replace it', () => {
  const { home, swarm } = sandbox();
  // a space instead of a comma: "neon" must not become the prompt
  const stray = swarm(['ask', 'q', '--to', 'astra', 'neon'], home, 'the real prompt');
  assert.equal(stray.status, 2);
  assert.match(stray.stderr, /prompt goes on stdin/);
  // a forgotten thread name must not eat the first word
  assert.equal(swarm(['ask', '--', 'hello', 'world'], home).status, 2);
  assert.equal(swarm(['ask'], home, 'a prompt').status, 2);
  assert.equal(swarm(['ask', 'q', '--to', ''], home, 'x').status, 2);
  assert.equal(swarm(['ask', 'q', '--to', 'toString'], home, 'x').status, 2);
  assert.equal(swarm(['run', 'w', '--engine', 'toString', '--', 'x'], home).status, 2);
  assert.match(swarm(['list'], home).stdout, /no workers/);  // nothing was asked or hired
});

test('--new refuses a thread that already exists, before anyone is asked', () => {
  const { home, swarm } = sandbox();
  assert.equal(swarm(['ask', 'q', '--new', '--to', 'astra'], home, 'one').status, 0);
  const clash = swarm(['ask', 'q', '--new', '--to', 'astra,neon'], home, 'two');
  assert.equal(clash.status, 2);
  assert.match(clash.stderr, /already exists/);
  assert.doesNotMatch(swarm(['list'], home).stdout, /q-neon|turn 2/);
});

test('stdin that arrives late is still read', () => {
  const { home } = sandbox();
  const env = { ...process.env, AGENT_SWARM_HOME: join(home, 'state'), FAKE_ENGINE_HOME: home, CLAUDE_CONFIG_DIR: join(home, 'claude-config'), PATH: `${STUBS}:${process.env['PATH']}` };
  const out = execFileSync('sh', ['-c', `(sleep 0.4; printf 'late prompt') | "${process.execPath}" "${CLI}" ask q --to astra`], { env, cwd: home, encoding: 'utf8' });
  assert.match(out, /turn 1: late prompt/);
});

test('wait with no names leaves council members to ask', () => {
  const { home, swarm } = sandbox();
  assert.equal(swarm(['ask', 'q', '--to', 'astra', '--timeout', '1'], home, 'FAIL-codex sleep 1500').status, 124);
  swarm(['run', 'w', '--engine', 'claude', '--', 'work']);
  const waited = swarm(['wait']);
  assert.equal(waited.status, 0);  // the member's failure is not the worker's
  assert.doesNotMatch(waited.stdout, /q-astra/);
  assert.match(swarm(['wait', 'q-astra']).stdout, /== q-astra: failed, turn 1/);
});

test('one council member failing does not hide the others', () => {
  const { home, swarm } = sandbox();
  for (const [member, engine] of SEATS) {
    const asked = swarm(['ask', `f-${engine}`], home, `FAIL-${engine} please`);
    assert.equal(asked.status, 1, engine);
    assert.match(asked.stdout, new RegExp(`== f-${engine}-${member}: failed, turn 1[^]*boom`), engine);
    assert.equal(asked.stdout.split(': done, turn 1').length - 1, 2, engine);
  }
});

test('a timed out ask says how to collect, and wait then returns the answers', () => {
  const { home, swarm } = sandbox();
  const asked = swarm(['ask', 'slow', '--timeout', '1'], home, 'sleep 2500 think');
  assert.equal(asked.status, 124);
  assert.match(asked.stdout, /still working: slow-fable slow-astra slow-neon\. Nothing is lost, collect with: agent-swarm wait slow-fable slow-astra slow-neon/);
  const waited = swarm(['wait', 'slow-fable', 'slow-astra', 'slow-neon']);
  assert.equal(waited.status, 0);
  assert.equal(waited.stdout.split('turn 1: sleep 2500 think').length - 1, 3);
});

test('gemini: a lost conversation starts fresh and says so', () => {
  const { home, swarm } = sandbox();
  swarm(['ask', 'q', '--to', 'neon'], home, 'one');
  for (const f of readdirSync(home)) if (/^gemini-[0-9a-f-]{36}$/.test(f)) rmSync(join(home, f));
  assert.match(swarm(['ask', 'q', '--to', 'neon'], home, 'two').stdout, /earlier conversation is gone[^]*turn 1: two/);
});

test('gemini: a denied tool is answered in the same chat, the prompt itself stays untouched', () => {
  const { home, swarm } = sandbox();
  const asked = swarm(['ask', 'q', '--to', 'neon'], home, 'deny-once count the commits');
  assert.equal(asked.status, 0);
  assert.equal(JSON.parse(readFileSync(join(home, 'gemini-args.json'), 'utf8')).includes('--conversation'), true);
  assert.match(asked.stdout, /== q-neon: done, turn 1[^]*turn 2: A tool you called needs a permission/);  // the fake's 2nd turn = same conversation
  assert.match(swarm(['log', 'q-neon']).stdout, /denied, asking it to answer without the tool/);

  const other = sandbox();
  const stuck = other.swarm(['ask', 'stuck', '--to', 'neon'], other.home, 'deny-always');
  assert.equal(stuck.status, 1);
  assert.match(stuck.stdout, /== stuck-neon: failed, turn 1[^]*auto-denied/);
  // told twice, then given up on: the user's prompt + 2 follow-ups in one conversation
  const [chat] = readdirSync(other.home).filter((f) => /^gemini-[0-9a-f-]{36}$/.test(f));
  assert.equal(readFileSync(join(other.home, chat!), 'utf8'), '3');
});

test('council members and workers do not mix', () => {
  const { home, swarm } = sandbox();
  const main = repo(join(home, 'repo'));
  execFileSync('touch', ['dirty.txt'], { cwd: main });
  const asked = swarm(['ask', 'q', '--to', 'astra'], main, 'x');
  assert.doesNotMatch(asked.stdout, /uncommitted/);  // an advisor cant edit, the dirty file is not its own

  const run = swarm(['run', 'q-astra', '--', 'y'], main);
  assert.equal(run.status, 2);
  assert.match(run.stderr, /council member/);

  swarm(['run', 't-astra', '--engine', 'claude', '--', 'x'], main);
  swarm(['wait', 't-astra'], main);
  const clash = swarm(['ask', 't'], main, 'y');
  assert.equal(clash.status, 2);
  assert.match(clash.stderr, /already a worker/);
  assert.doesNotMatch(swarm(['list'], main).stdout, /t-fable/);  // nobody was asked

  assert.equal(swarm(['ask', 'q', '--to', 'gpt'], main, 'y').status, 2);
  assert.equal(swarm(['ask', 'q'], main).status, 2);  // no prompt
  assert.equal(swarm(['run', 'g', '--engine', 'gemini', '--', 'y'], main).status, 2);  // gemini only advises
});

// --- seating a member in a chat that already exists ---

const ZOO = '01a26d79-56fb-7fd3-8494-a4adf17fe36c';
// unix seconds the way agy prints a time: local, to the minute
const local = (seconds: number) => new Date(seconds * 1000).toLocaleString('sv-SE').slice(0, 16);

test('chats finds a codex thread by title, and --chat seats a member in it', () => {
  const { home, swarm } = sandbox();
  writeFileSync(join(home, `codex-${ZOO}`), '5');  // the user's own chat, 5 turns in
  writeFileSync(join(home, 'codex-threads.json'), JSON.stringify([
    { id: 'aaaaaaaa-0000-7000-8000-000000000003', name: null, preview: 'are zoo tickets deductible?', updatedAt: 1797133100, cwd: '/t' },
    { id: ZOO, name: 'Zoo logistics weekly', preview: 'This chat is about', updatedAt: 1797133200, cwd: '/zoo' },
    { id: 'aaaaaaaa-0000-7000-8000-000000000001', name: null, preview: '\n\rfix the \u001b[31mlogin bug\nplease', updatedAt: 1797133300, cwd: '/x' },
  ]));
  const found = swarm(['chats', 'ZOO']);  // any case, title or first message, across pages
  assert.match(found.stdout, new RegExp(`^astra=${ZOO}  \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d  Zoo logistics weekly  \\(/zoo\\)`));
  assert.match(found.stdout, /000000000003 .* are zoo tickets deductible\?/);
  // no claude folder in this sandbox: that member says so, the others are still listed
  assert.match(found.stderr, /^fable: can't list its chats: .*\n$/);
  assert.doesNotMatch(found.stdout, /login bug/);
  assert.match(swarm(['chats', 'weekly', 'zoo']).stdout, /Zoo logistics weekly/);  // every word, in any order
  assert.match(swarm(['chats', 'weekly', 'tickets']).stdout, /^no chat matches/);  // no single chat has both
  // no query lists them last used first, one clean line each: the first line with text, no control characters
  const all = swarm(['chats']).stdout.trimEnd().split('\n');
  assert.deepEqual(all.map((line) => line.slice(0, 42)), ['astra=aaaaaaaa-0000-7000-8000-000000000001', `astra=${ZOO}`, 'astra=aaaaaaaa-0000-7000-8000-000000000003']);
  assert.match(all[0]!, /  fix the \[31mlogin bug  \(\/x\)$/);
  assert.doesNotMatch(all.join(''), /[\r\u001b]/);
  assert.match(swarm(['chats', 'nothing-like-this']).stdout, /no chat matches/);

  const asked = swarm(['ask', 'zoo', '--new', '--to', 'astra,neon', '--chat', `astra=${ZOO}`], home, 'status?');
  assert.equal(asked.status, 0);
  assert.match(asked.stdout, new RegExp(`zoo-astra: continuing the existing chat ${ZOO}`));
  assert.match(asked.stdout, /== zoo-astra: done, turn 1[^]*turn 6: status\?/);  // 6 = the fake's count for that chat went on
  assert.match(asked.stdout, /== zoo-neon: done, turn 1[^]*turn 1: status\?/);
  // the user's chat stays in its own folder: nothing moves it to where the council was called
  const resumed = JSON.parse(readFileSync(join(home, 'codex-resume.json'), 'utf8'));
  assert.deepEqual([resumed.threadId, resumed.sandbox, resumed.cwd], [ZOO, 'read-only', undefined]);
  assert.equal(readFileSync(join(home, 'codex-turn-cwd.txt'), 'utf8'), 'undefined');

  // later prompts on the thread stay in that chat without saying so again
  assert.match(swarm(['ask', 'zoo', '--to', 'astra'], home, 'more').stdout, /turn 7: more/);
  assert.equal(swarm(['ask', 'zoo', '--to', 'astra', '--chat', `astra=${ZOO}`], home, 'again').status, 0);

  // a chat whose folder is gone (it came from another machine) works from where the council was called
  writeFileSync(join(home, `codex-${ZOO}.cwd`), '/no/such/folder/anymore');
  swarm(['ask', 'zoo', '--to', 'astra'], home, 'still there?');
  assert.equal(readFileSync(join(home, 'codex-turn-cwd.txt'), 'utf8'), home);

  // a reply that does not say where the chat lives is not a reason to move it
  writeFileSync(join(home, `codex-${ZOO}.cwd`), 'OMIT');
  swarm(['ask', 'zoo', '--to', 'astra'], home, 'and now?');
  assert.equal(readFileSync(join(home, 'codex-turn-cwd.txt'), 'utf8'), 'undefined');

  // the chat disappears later on: the seat fails, it does not move to an empty chat
  rmSync(join(home, `codex-${ZOO}`));
  const lost = swarm(['ask', 'zoo', '--to', 'astra'], home, 'hello?');
  assert.equal(lost.status, 1);
  assert.match(lost.stdout, /== zoo-astra: failed[^]*no rollout found/);

  // a chat we started ourselves is still pinned to its folder on every resume
  swarm(['ask', 'own', '--to', 'astra'], home, 'one');
  swarm(['ask', 'own', '--to', 'astra'], home, 'two');
  assert.equal(JSON.parse(readFileSync(join(home, 'codex-resume.json'), 'utf8')).cwd, home);
});

test('--chat refuses what it cannot honour, and a missing chat fails instead of starting fresh', () => {
  const { home, swarm } = sandbox();
  const gone = swarm(['ask', 'g', '--new', '--to', 'astra', '--chat', `astra=${ZOO}`], home, 'hello');
  assert.equal(gone.status, 1);
  assert.match(gone.stdout, /== g-astra: failed, turn 1[^]*no rollout found/);
  assert.doesNotMatch(gone.stdout, /turn 1: hello/);

  // the way out of a wrong id is to forget that one seat, and the refusal says so
  const retry = swarm(['ask', 'g', '--to', 'astra', '--chat', 'astra=aaaaaaaa-0000-7000-8000-000000000009'], home, 'hello');
  assert.equal(retry.status, 2);
  assert.match(retry.stderr, /agent-swarm rm g-astra/);

  const refuse = (args: string[], message: RegExp) => {
    const result = swarm(['ask', 'b', '--new', ...args], home, 'x');
    assert.equal(result.status, 2, args.join(' '));
    assert.match(result.stderr, message, args.join(' '));
  };
  for (const spec of ['astra', 'astra=', 'astra=--model', `astra=${ZOO} extra`, `astra=${ZOO}=--junk`, `astra=${ZOO.toUpperCase()}`, 'astra=abcdef12']) {
    refuse(['--to', 'astra', '--chat', spec], /--chat takes MEMBER=ID/);
  }
  refuse(['--to', 'neon', '--chat', `astra=${ZOO}`], /not being asked/);
  refuse(['--to', 'astra', '--chat', `astra=${ZOO}`, '--chat', 'astra=aaaaaaaa-0000-7000-8000-000000000009'], /one chat per member/);

  swarm(['ask', 'own', '--to', 'astra'], home, 'x');
  const taken = swarm(['ask', 'own', '--to', 'astra', '--chat', `astra=${ZOO}`], home, 'y');
  assert.equal(taken.status, 2);
  assert.match(taken.stderr, /agent-swarm rm own-astra/);
  assert.doesNotMatch(swarm(['list'], home).stdout, /b-astra/);
});

test('chats lists every member\'s chats, and --chat seats fable and neon in theirs', () => {
  const { home, swarm } = sandbox();
  const HERON = 'bbbbbbbb-1111-4111-8111-000000000001';
  const EGRET = 'cccccccc-2222-4222-8222-000000000002';
  // a claude code session: one transcript per session under projects/FOLDER, the title is re-recorded as it changes
  const project = join(home, 'claude-config', 'projects', '-zoo');
  mkdirSync(project, { recursive: true });
  const record = (r: object) => `${JSON.stringify(r)}\n`;
  writeFileSync(join(project, `${HERON}.jsonl`),
    record({ type: 'custom-title', customTitle: 'Untitled', sessionId: HERON })
    + record({ type: 'user', cwd: '/zoo/herons', message: { content: 'the "cwd":"/in/a/prompt" stays a prompt' } })
    + record({ type: 'custom-title', customTitle: 'Zoo heron census', sessionId: HERON })
    + record({ type: 'last-prompt', lastPrompt: 'count them again', sessionId: HERON })
    // a tool call can carry the same field names. Only a record's own fields count
    + record({ type: 'assistant', message: { content: [{ type: 'tool_use', input: { cwd: '/nested', customTitle: 'nested', lastPrompt: 'nested' } }] } }));
  utimesSync(join(project, `${HERON}.jsonl`), 1797133250, 1797133250);
  // the same session also lives on in an older folder: it is one chat, listed as last used
  mkdirSync(join(project, '..', '-old'));
  writeFileSync(join(project, '..', '-old', `${HERON}.jsonl`), record({ type: 'custom-title', customTitle: 'zoo before the move' }));
  utimesSync(join(project, '..', '-old', `${HERON}.jsonl`), 1797130000, 1797130000);
  // a transcript that cannot be read does not cost the others their place
  symlinkSync(join(home, 'gone'), join(project, 'eeeeeeee-4444-4444-8444-000000000004.jsonl'));
  // an untitled one is known by its last prompt, and a subagent transcript is not a chat
  writeFileSync(join(project, 'dddddddd-3333-4333-8333-000000000003.jsonl'), record({ type: 'last-prompt', lastPrompt: 'zoo budget\nfor next year' }));
  utimesSync(join(project, 'dddddddd-3333-4333-8333-000000000003.jsonl'), 1797133000, 1797133000);
  writeFileSync(join(project, 'agent-zoo.jsonl'), record({ type: 'custom-title', customTitle: 'zoo subagent' }));
  writeFileSync(join(home, 'gemini-chats.json'), JSON.stringify([
    { id: 'cccccccc-2222-4222-8222-000000000009', modified: local(1790000000), title: 'Enable Remote Login SSH' },
    { id: 'cccccccc-2222-4222-8222-000000000008', modified: local(1790000100), title: '' },
    { id: EGRET, modified: local(1797133300), title: 'Zoo Egret Feeding Plan' },
  ]));
  writeFileSync(join(home, 'codex-threads.json'), JSON.stringify([{ id: ZOO, name: 'Zoo logistics weekly', preview: '', updatedAt: 1797133200, cwd: '/zoo' }]));

  // each line starts with what --chat takes, and the three engines are merged last used first
  const found = swarm(['chats', 'zoo']);
  assert.equal(found.stderr, '');
  const lines = found.stdout.trimEnd().split('\n');
  assert.deepEqual(lines.map((line) => line.split('  ')[0]), [`neon=${EGRET}`, `fable=${HERON}`, `astra=${ZOO}`, 'fable=dddddddd-3333-4333-8333-000000000003']);
  assert.ok(lines[0]!.endsWith(`  ${local(1797133300)}  Zoo Egret Feeding Plan`));  // agy does not say where a chat works
  assert.match(lines[1]!, /  Zoo heron census  \(\/zoo\/herons\)$/);
  assert.match(lines[3]!, /  zoo budget$/);
  assert.match(swarm(['chats', 'census', 'HERON']).stdout, new RegExp(`^fable=${HERON} .*\\n$`));
  assert.match(swarm(['chats']).stdout, /^neon=cccccccc-2222-4222-8222-000000000008  \S+ \S+  \(no title\)$/m);

  // a claude code host cannot seat fable in the very chat it is running in
  const own = sandbox({ CLAUDE_CODE_SESSION_ID: HERON });
  const self = own.swarm(['ask', 'me', '--new', '--to', 'fable', '--chat', `fable=${HERON}`], own.home, 'x');
  assert.equal(self.status, 2);
  assert.match(self.stderr, /the chat you are running in/);

  writeFileSync(join(home, `claude-${HERON}`), '3');  // the user's own chats, some turns in
  writeFileSync(join(home, `gemini-${EGRET}`), '8');
  const asked = swarm(['ask', 'zoo', '--new', '--chat', `fable=${HERON}`, '--chat', `neon=${EGRET}`], home, 'status?');
  assert.equal(asked.status, 0);
  assert.match(asked.stdout, new RegExp(`zoo-fable: continuing the existing chat ${HERON}`));
  assert.match(asked.stdout, /== zoo-fable: done, turn 1[^]*turn 4: status\?/);
  assert.match(asked.stdout, /== zoo-neon: done, turn 1[^]*turn 9: status\?/);
  assert.match(asked.stdout, /== zoo-astra: done, turn 1[^]*turn 1: status\?/);  // not named, so a chat of its own
  // still read-only, in the chat that was named
  const claude = JSON.parse(readFileSync(join(home, 'claude-args.json'), 'utf8')) as string[];
  assert.equal(claude[claude.indexOf('--resume') + 1], HERON);
  assert.ok(claude.includes('--safe-mode'));
  const agy = JSON.parse(readFileSync(join(home, 'gemini-args.json'), 'utf8')) as string[];
  assert.deepEqual([agy[agy.indexOf('--conversation') + 1], agy[agy.indexOf('--mode') + 1]], [EGRET, 'plan']);
  assert.match(swarm(['ask', 'zoo', '--to', 'fable,neon'], home, 'more').stdout, /turn 5: more[^]*turn 10: more/);

  // the chats disappear later on: each seat fails, neither moves to an empty chat
  rmSync(join(home, `claude-${HERON}`));
  rmSync(join(home, `gemini-${EGRET}`));
  const lost = swarm(['ask', 'zoo', '--to', 'fable,neon'], home, 'hello?');
  assert.equal(lost.status, 1);
  assert.match(lost.stdout, /== zoo-fable: failed[^]*No conversation found/);
  assert.match(lost.stdout, /== zoo-neon: failed[^]*not found/);
  assert.doesNotMatch(lost.stdout, /turn 1: hello\?/);
});

test('chats lists each member\'s most recently used chats, however many there are', () => {
  const { home, swarm } = sandbox();
  const project = join(home, 'claude-config', 'projects', '-many');
  mkdirSync(project, { recursive: true });
  const id = (n: number) => `aaaaaaaa-0000-4000-8000-${String(n).padStart(12, '0')}`;
  // the higher the number the older the chat, so name order is the wrong order
  for (let n = 1; n <= 25; n++) {
    writeFileSync(join(project, `${id(n)}.jsonl`), `${JSON.stringify({ type: 'custom-title', customTitle: `claude chat ${n}` })}\n`);
    utimesSync(join(project, `${id(n)}.jsonl`), 1797000000 - n * 60, 1797000000 - n * 60);
  }
  writeFileSync(join(home, 'gemini-chats.json'), JSON.stringify(
    Array.from({ length: 25 }, (_, i) => ({ id: id(100 + 25 - i), modified: local(1796000000 - (25 - i) * 60), title: `gemini chat ${25 - i}` }))));
  const lines = swarm(['chats']).stdout.trimEnd().split('\n');
  assert.deepEqual(lines.map((line) => line.split('  ')[2]), [
    ...Array.from({ length: 20 }, (_, i) => `claude chat ${i + 1}`),
    ...Array.from({ length: 20 }, (_, i) => `gemini chat ${i + 1}`),
  ]);
});

test('every turn runs on the newest model of its family, and says which', () => {
  const { home, swarm } = sandbox();
  const model = () => JSON.parse(readFileSync(join(home, 'codex-resume.json'), 'utf8')).model;
  // versions are numbers (6.10 is after 6.9), and a preview or another family is not the newest astra
  const asked = swarm(['ask', 'q', '--new'], home, 'hello').stdout;
  assert.match(asked, /^== q-fable: done, turn 1, \d+s, claude-fable-9$/m);
  assert.match(asked, /^== q-astra: done, turn 1, \d+s, gpt-6\.10-astra$/m);
  assert.match(asked, /^== q-neon: done, turn 1, \d+s, gemini-4\.5-neon-xhigh$/m);

  // a model released later is picked up by a conversation that already exists
  writeFileSync(join(home, 'codex-models.json'), JSON.stringify(['gpt-7-astra', 'gpt-6.10-astra']));
  assert.match(swarm(['ask', 'q', '--to', 'astra'], home, 'more').stdout, /^== q-astra: done, turn 2, \d+s, gpt-7-astra$/m);
  assert.equal(model(), 'gpt-7-astra');
  assert.match(swarm(['list'], home).stdout, /q-astra .*codex gpt-7-astra/);

  // anything but a bare family name is a pin: used as it is, and it works with no list to look in
  writeFileSync(join(home, 'codex-models.json'), 'null');
  writeFileSync(join(home, 'gemini-models-broken'), '');
  for (const id of ['gpt-6.9-astra', 'codex-auto-review', 'o3']) {
    const name = `pin-${id.replace('.', '-')}`;
    swarm(['run', name, '--model', id, '--', 'x'], home);
    assert.match(swarm(['wait', name], home).stdout, new RegExp(`^== ${name}: done, turn 1, \\d+s, ${id}$`, 'm'));
    assert.equal(JSON.parse(readFileSync(join(home, 'codex-args.json'), 'utf8')).model, id);
  }
  const seat = join(home, 'state', 'workers', 'q-neon', 'worker.json');
  const before = readFileSync(seat, 'utf8');
  writeFileSync(seat, JSON.stringify({ ...JSON.parse(before), model: 'gemini-4-neon-xhigh', effort: undefined }));
  assert.match(swarm(['ask', 'q', '--to', 'neon'], home, 'pinned').stdout, /^== q-neon: done, turn 2, \d+s, gemini-4-neon-xhigh$/m);

  // a family does need the list. Without it the turn fails and says what could not be run
  writeFileSync(seat, before);
  assert.match(swarm(['ask', 'q', '--to', 'neon'], home, 'x').stdout, /== q-neon: failed[^]*can't run agy models: /);

  // the family is gone: say so, dont fall back to something else
  writeFileSync(join(home, 'codex-models.json'), JSON.stringify(['gpt-8-nova']));
  const gone = swarm(['ask', 'q', '--to', 'astra'], home, 'still there?');
  assert.equal(gone.status, 1);
  assert.match(gone.stdout, /== q-astra: failed[^]*no "astra" model[^]*gpt-8-nova/);
});
