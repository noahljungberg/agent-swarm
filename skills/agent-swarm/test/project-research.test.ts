import { calls, home, invoke } from './project-testkit.ts';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
const { Project } = await import('../src/projects/storage.ts');
const { answer, enqueue, start } = await import('../src/projects/runs.ts');
const { activityOf, active, stop, waitFor } = await import('../src/projects/lifecycle.ts');
const { startResearch, researchPlan, research } = await import('../src/projects/research.ts');
const { note } = await import('../src/projects/notes.ts');
const { handoff } = await import('../src/projects/handoff.ts');
const p = new Project('rounds');
p.init('Rounds');
note(p, undefined, 'memory', 'Private architecture advice.');
const basic = { task: 'Maximize', engines: ['one', 'two'], rounds: 2, grader: 'number' };
test('one request key cannot reserve both a worker and a research batch', () => {
  const q = new Project('requests');
  q.init('Requests');
  const run = (request: string) => enqueue(q, { request, engine: 'one', task: basic.task });
  const batch = (request: string) => researchPlan(q, { ...basic, request });
  const first = run('first');
  assert.throws(() => batch('first'), /Request ID already used/);
  assert.equal(run('first').id, first.id);
  const second = batch('second');
  assert.throws(() => run('second'), /Request ID already used/);
  assert.equal(batch('second').id, second.id);
  assert.equal(active(q).length, 2);
});
test('fresh and relay slots never inherit the project, peer answers or earlier coordinator conversations', async () => {
  const input = join(home, 'material.txt');
  writeFileSync(input, 'Data for researchers only.');
  const r = (await startResearch(
    p,
    { ...basic, coordinator: 'coord', input: [input], concurrency: 2, samples: 3, grader: 'variance' },
    true
  )) as any;
  assert.equal(r.status, 'succeeded', r.error);
  assert.equal(r.used, 6);
  assert.equal(r.history.length, 2);
  assert.equal(r.history[0].best.score, 2);
  assert.deepEqual(r.history[0].paths, ['fresh', 'fresh']);
  assert.deepEqual(r.history[1].paths, ['relay', 'fresh']);
  assert.equal(r.best.score, 3);
  assert.deepEqual(r.history[1].attempts[0].samples, [3, 103, 2]);
  assert.match(r.history[1].warnings[0], /fixed allocation/);
  const logs = calls();
  const c = logs.filter((l) => l.engine === 'coord');
  assert.equal(c.length, 2);
  assert.notEqual(c[0].cwd, c[1].cwd);
  for (const entry of c) {
    assert.equal(entry.previous, null);
    assert.doesNotMatch(entry.prompt, /architecture|researchers only|relay\/answer.md/);
  }
  const workers = logs.filter((l) => ['one', 'two'].includes(l.engine));
  assert.equal(workers.length, 4);
  assert.equal(new Set(workers.map((l) => l.cwd)).size, 4);
  assert.ok(workers.every((w) => !w.prompt.includes('Private architecture') && w.prompt.includes('researchers only')));
  assert.equal(workers.filter((w) => w.prompt.includes('relay/answer.md')).length, 1);
  assert.equal(answer(p, r.best.id), '3');
  assert.equal(activityOf<any>(p, r.best.id).resumable, false);
  assert.match(p.read('EXPERIMENTS.md'), /measured by variance/);
  assert.deepEqual(active(p), []);
});
test('file relays are scored on the selected artifact and inputs stay pinned across rounds', async () => {
  const path = join(home, 'sample.txt');
  writeFileSync(path, '4');
  const r = researchPlan(p, {
    task: 'optimize file',
    engines: ['one'],
    grader: 'number',
    candidate: 'candidate.txt',
    rounds: 2,
    input: [path],
  });
  writeFileSync(path, '99');
  const result = await research(p, r.id);
  assert.equal(result.status, 'succeeded', result.error ?? 'research failed');
  assert.equal(result.history[0]?.best?.score, 4);
  assert.equal(result.best?.score, 8);
  assert.equal(answer(p, result.best!.id), '1');
  const second = calls().find((l) => l.prompt.startsWith('optimize file') && l.prompt.includes('relay/candidate.txt'));
  assert.equal(second.input, '4');
  assert.doesNotMatch(second.prompt, /relay\/answer.md/);
  assert.throws(() => researchPlan(p, { ...basic, candidate: '../bad' }), /Unsafe/);
  assert.throws(() => researchPlan(p, { ...basic, candidate: 'answer.txt', tools: 'none' }), /file tools/);
});
test('budget, target, minimization, tie retention and stagnation stop safely', async () => {
  for (const [extra, reason, score, turns] of [
    [{ budget: 3 }, 'budget', 2, 2],
    [{ target: 2 }, 'target', 2, 2],
    [{ direction: 'min', stall: 1 }, 'stalled', 1, 4],
    [{ fresh: 2, stall: 1 }, 'stalled', 2, 4],
  ] as const) {
    const r = (await startResearch(p, { ...basic, rounds: 4, ...extra }, true)) as any;
    assert.equal(r.status, 'succeeded', r.error);
    assert.equal(r.reason, reason);
    assert.equal(r.best.score, score);
    assert.equal(r.used, turns);
    assert.equal(r.best.id, r.history[0].best.id);
  }
});
test('one-round blind batch, grader failures, and judge preferences remain distinguishable', async () => {
  const batch = (await startResearch(p, { task: 'blind', engines: ['flaky', 'one'] }, true)) as any;
  assert.equal(batch.status, 'succeeded', batch.error);
  assert.equal(batch.reason, 'manual selection');
  assert.equal(batch.best, undefined);
  assert.equal(batch.history[0].attempts[0].status, 'failed');
  const err = (await startResearch(p, { ...basic, grader: 'invalid' }, true)) as any;
  assert.equal(err.status, 'failed');
  assert.match(err.error, /valid measurements/);
  const judged = (await startResearch(p, { task: 'rank these', engines: ['one', 'two'], judge: 'judge' }, true)) as any;
  assert.equal(judged.status, 'succeeded', judged.error);
  assert.ok(judged.best.id);
  assert.equal(judged.best.score, undefined);
  const prompt = calls().find((l) => l.engine === 'judge').prompt;
  assert.doesNotMatch(prompt, /"engine"|w-[a-f0-9]{16}|Private architecture/);
  assert.match(prompt, /"label":"C2"/);
  const broken = (await startResearch(p, { task: 'bad judge', engines: ['one'], judge: 'broken' }, true)) as any;
  assert.equal(broken.status, 'failed');
  assert.equal(broken.best, undefined);
});
test('resuming a benchmark remeasures the selected candidate', async () => {
  const chosen = await start(p, { task: 'candidate', engine: 'three' }, true);
  const r = (await startResearch(p, { ...basic, from: chosen.id, target: 3 }, true)) as any;
  assert.equal(r.reason, 'target');
  assert.equal(r.used, 0);
  assert.equal(r.best.id, chosen.id);
});
test('invalid plans and previews never dispatch', async () => {
  const hash = p.head;
  assert.throws(() => researchPlan(p, { ...basic, grader: undefined }), /grader/);
  assert.throws(() => researchPlan(p, { ...basic, judge: 'judge' }), /grader or/);
  assert.throws(() => researchPlan(p, { ...basic, grader: '/bin/sh' }), /Invalid/);
  assert.throws(() => researchPlan(p, { ...basic, budget: 1 }), /at least one/);
  assert.throws(() => researchPlan(p, { ...basic, concurrency: -1 }), /Concurrency/);
  const preview = (await startResearch(p, basic, false, true)) as any;
  assert.equal(preview.maximumModelCalls, 4);
  assert.equal(p.head, hash);
});
test('cancelling a detached batch drains all children before returning', async () => {
  const r = (await startResearch(p, { task: 'delay', engines: ['slow', 'slow'] })) as any;
  const until = Date.now() + 15000;
  while (active(p).length < 3 && Date.now() < until) await new Promise((resolve) => setTimeout(resolve, 80));
  assert.throws(() => handoff(p, undefined, 'next'), /active/);
  stop(p, undefined, r.id);
  assert.equal((await waitFor(p, r.id, 15)).status, 'cancelled');
  assert.deepEqual(active(p), []);
  assert.equal(readdirSync(join(home, 'tmp')).filter((x) => x.startsWith('swarm-grade-')).length, 0);
});
test('CLI validates custom programs, numeric settings and detached round lifecycle', () => {
  assert.equal(
    invoke([
      'research',
      'rounds',
      '--engines',
      'one,two',
      '--rounds',
      '2',
      '--grader',
      'number',
      '--preview',
      '--',
      'go',
    ]).maximumModelCalls,
    4
  );
  assert.match(
    invoke(['research', 'rounds', '--engines', 'one', '--budget', '-1', '--', 'go'], '', 1).error,
    /budget/i
  );
  const started = invoke(['research', 'rounds', '--engines', 'one', '--grader', 'number', '--', 'go']);
  const result = invoke(['wait', 'rounds', started.id, '--timeout', '15']);
  assert.equal(result.best.score, 1);
});
