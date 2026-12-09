const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ReplayLifecycle, REPLAY_SAVE_BUDGET_MS, REPLAY_COMMIT_RESERVE_MS } = require('../helpers/load-source.cjs')('src/Runtime/sessions/replayLifecycle.ts');
const entry = (id = 'a', line = 'old') => ({ terminal: { runtime: { sessionId: id }, ui: { replay: { lines: [line] } } } });

test('lifecycle captures only the requested snapshot and does not save unchanged replay twice', async () => {
  const saves = [], errors = [];
  const life = new ReplayLifecycle(record => !record.dead, () => errors.push('error'));
  const save = async rows => { saves.push(rows); return true; };
  const a = entry();
  life.capture(a); a.terminal.ui.replay.lines[0] = 'new';
  assert.equal(saves.length, 0);
  await life.flush(save);
  assert.deepEqual(saves, [[entry()]]);
  life.capture(entry()); await life.flush(save);
  assert.equal(saves.length, 1);
  life.capture(a); await life.flush(save);
  assert.deepEqual(saves[1], [entry('a', 'new')]);
  assert.deepEqual(errors, []);
});

test('failed optional replay saves are retained only for a later explicit flush; confirmed exit retires them', async () => {
  const life = new ReplayLifecycle(record => !record.dead, () => {});
  const a = entry(), b = entry('b');
  life.capture(a); life.capture(b);
  let calls = 0;
  await life.flush(async () => { calls++; return false; });
  life.forget('a');
  await life.flush(async rows => { calls++; assert.deepEqual(rows, [b]); return true; });
  await life.flush(async () => { calls++; return true; });
  assert.equal(calls, 2);
});

test('a timed-out save cannot hold up detach/deactivation indefinitely', async () => {
  let report = 0, release, guard;
  const life = new ReplayLifecycle(() => true, () => { report++; }, 20);
  life.capture(entry());
  await life.flush((_rows, canContinue) => { guard = canContinue; return new Promise(resolve => { release = resolve; }); });
  assert.equal(guard(), false);
  assert.equal(report, 1);
  release(false);
});

test('overlapping lifecycle requests coalesce pending snapshots and preserve newer output', async () => {
  let release, began;
  const started = new Promise(resolve => { began = resolve; });
  const life = new ReplayLifecycle(() => true, () => {});
  const saves = [];
  life.capture(entry());
  const first = life.flush(async rows => { saves.push(rows); began(); await new Promise(resolve => { release = resolve; }); return true; });
  await started;
  life.capture(entry('a', 'new'));
  const second = life.flush(async rows => { saves.push(rows); return true; });
  release(); await Promise.all([first, second]);
  assert.deepEqual(saves, [[entry()], [entry('a', 'new')]]);
});

test('the absolute save deadline includes capture and reserves time for commit and disposal', async () => {
  assert.equal(REPLAY_SAVE_BUDGET_MS, 3500);
  assert.equal(REPLAY_COMMIT_RESERVE_MS, 1500);
  assert.ok(REPLAY_SAVE_BUDGET_MS < 5000);
  const errors = [];
  const life = new ReplayLifecycle(() => true, () => errors.push('expired'));
  life.capture(entry());
  const deadline = Date.now() + 1000;
  await life.flush(async (_rows, canContinue) => {
    assert.equal(canContinue.deadline, deadline);
    assert.ok(canContinue());
    return false;
  }, deadline);
  await life.flush(async () => { throw new Error('expired capture must not start saving'); }, Date.now() - 1);
  assert.deepEqual(errors, ['expired']);
});
