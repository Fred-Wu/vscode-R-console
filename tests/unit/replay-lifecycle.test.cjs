const assert = require('node:assert/strict');
const { test } = require('node:test');
const { ReplayLifecycle, DEACTIVATION_BUDGET_MS } = require('../helpers/load-source.cjs')('src/Runtime/sessions/replayLifecycle.ts');
const entry = (id = 'a', line = 'old') => ({ terminal: { runtime: { sessionId: id }, ui: { replay: { lines: [line] } } } });

test('each eligible lifecycle captures and saves only its requested snapshot', async () => {
  const saves = [], errors = [];
  const life = new ReplayLifecycle(record => !record.dead, () => errors.push('error'));
  const save = async rows => { saves.push(rows); return true; };
  const a = entry();
  life.capture(a); a.terminal.ui.replay.lines[0] = 'new';
  assert.equal(saves.length, 0);
  await life.flush(save);
  assert.deepEqual(saves, [[entry()]]);
  life.capture(entry()); await life.flush(save);
  assert.equal(saves.length, 2);
  life.capture(a); await life.flush(save);
  assert.deepEqual(saves[2], [entry('a', 'new')]);
  assert.deepEqual(errors, []);
});

test('failed lifecycle saves are discarded and never retried by a later flush', async () => {
  const life = new ReplayLifecycle(record => !record.dead, () => {});
  life.capture(entry());
  let calls = 0;
  await life.flush(async () => { calls++; return false; });
  await life.flush(async () => { calls++; return true; });
  assert.equal(calls, 1);
  life.capture(entry('b')); life.forget('b');
  await life.flush(async () => { calls++; return true; });
  assert.equal(calls, 1);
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

test('overlapping lifecycle requests each retain their captured snapshot', async () => {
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

test('one absolute deadline covers capture and saving without phase reserves', async () => {
  assert.ok(DEACTIVATION_BUDGET_MS < 5000);
  const errors = [];
  const life = new ReplayLifecycle(() => true, () => errors.push('expired'));
  life.capture(entry());
  const deadline = Date.now() + 1000;
  await life.flush(async (_rows, canContinue) => {
    assert.equal(canContinue.deadline, deadline);
    assert.ok(canContinue());
    return false;
  }, deadline);
  life.capture(entry());
  await life.flush(async () => { throw new Error('expired capture must not start saving'); }, Date.now() - 1);
  assert.deepEqual(errors, ['expired']);
});

test('a confirmed close suppresses timeout and late rejection for a cancelled replay', async () => {
  const errors = [], write = Promise.withResolvers(), started = Promise.withResolvers();
  const life = new ReplayLifecycle(() => true, () => errors.push('error'), 80);
  life.capture(entry('closing'));
  life.capture(entry('peer'));
  const flushing = life.flush((_entries, check) => {
    check.settled('peer');
    started.resolve();
    return write.promise;
  });
  await started.promise;
  life.cancelSave('closing');
  await flushing;
  write.reject(Error('cancelled write'));
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(errors, []);
});
