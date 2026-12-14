const assert = require('node:assert/strict');
const { test } = require('node:test');
const { randomUUID } = require('node:crypto');
const { fixture, frame, close } = require('../helpers/broker-helper.cjs');
const loadSource = require('../helpers/load-source.cjs');
const identity = () => ({ sessionId: randomUUID(), pid: process.pid, port: 12345, protocolVersion: 4 });
const scope = 'a'.repeat(64);

test('registration streams success before a later connection failure in one helper', async () => {
  const info = identity(), events = [];
  const f = fixture(({ args, input, send, child }) => {
    assert.deepEqual(args, ['--register-session', info.sessionId, String(info.pid)]);
    assert.ok(Number(input.readBigUInt64LE()) - Date.now() > 14000);
    assert.equal(input.subarray(8, 12).toString(), 'RCP3');
    send(frame(0, 0, Buffer.alloc(0))); events.push('after-reply');
    send(frame(0, 1, 'session key transfer timed out', info.pid, true)); close(child);
  });
  await assert.rejects(f.broker.registerSession('/helper', info, scope, { terminal: { runtime: info } }, () => events.push('registered')), /timed out/);
  assert.deepEqual(events, ['registered', 'after-reply']);
  assert.equal(f.launches.length, 1);
});

const tick = () => new Promise(resolve => setImmediate(resolve));

test('optional replay deadline cancels its reader and preserves completed runtime credentials', async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const info = identity();
  const f = fixture(({ stage, reply }) => reply(stage === 1 ? info : Buffer.alloc(32, stage)));
  let readerSignal;
  const pending = f.selection().prepare(info, undefined, async (read, signal) => {
    const key = await read(); key.fill(0);
    readerSignal = signal;
    await new Promise(resolve => signal.addEventListener('abort', resolve, { once: true }));
  });
  await tick();
  assert.equal(readerSignal.aborted, false);
  t.mock.timers.tick(15000);
  const prepared = await pending;
  assert.equal(readerSignal.aborted, true);
  assert.deepEqual(prepared.info, info);
  assert.equal(prepared.credential.toString(), '02'.repeat(32));
  prepared.credential.fill(0); prepared.release();
});

for (const count of [0, 1, 4, 5, 10, 256]) for (const mode of ['attach', 'shutdown']) {
  test(`one shared Windows ${mode} operation looks up ${count} sessions with mixed replay`, async () => {
    const entries = Array.from({ length: count }, identity), reads = [];
    const f = fixture(({ args, input, stage, worker, id, reply }) => {
      assert.deepEqual(args, ['--session-requests', mode]);
      assert.equal(input.length, 56);
      assert.equal(entries[id & 65535].sessionId, input.toString('ascii', 20));
      reads.push({ stage, worker, id, deadline: input.readBigUInt64LE() });
      reply(stage === 1 ? entries[id & 65535] : Buffer.alloc(32, stage));
    });
    const selection = f.selection(mode);
    const handles = await Promise.all(entries.map((entry, i) => selection.prepare(entry, undefined,
      mode === 'attach' && i % 2 ? async read => { const key = await read(); assert.equal(key[0], 3); key.fill(0); } : undefined)));
    handles.forEach(handle => { handle.credential.fill(0); handle.release(); });
    await tick();
    assert.equal(f.launches.length, count ? 1 : 0);
    assert.ok(f.launches.every(({ child }) => child.exitCode === 0));
    assert.equal(reads.filter(r => r.stage === 2).length, count);
    assert.equal(reads.filter(r => r.stage === 3).length, mode === 'attach' ? Math.floor(count / 2) : 0);
    assert.equal(reads.filter(r => r.stage === 1).length, count);
    assert.equal(new Set(reads.map(r => r.id)).size, reads.length);
    assert.ok(reads.every(r => r.worker < 4));
    for (let first = 0; first < count; first += 4) {
      const group = reads.filter(r => (r.id & 65535) >>> 2 === first >>> 2);
      assert.equal(new Set(group.map(r => r.deadline)).size, 1);
    }
  });
}

for (const expire of [true, false]) test(`earlier retry waits for a worker within its own cutoff (expire=${expire})`, async t => {
  const entries = Array.from({ length: 8 }, identity), stalled = [], requests = [];
  const f = fixture(({ id, stage, reply }) => {
    const index = id & 65535;
    if (stage === 1) return reply(entries[index]);
    requests.push(index);
    if (index >= 4) stalled.push(() => reply(Buffer.alloc(32)));
    else reply(Buffer.alloc(32));
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const selection = f.selection();
  const first = await Promise.all(entries.slice(0, 4).map(info => selection.prepare(info)));
  t.mock.timers.tick(500);
  const rest = Promise.all(entries.slice(4).map(info => selection.prepare(info)));
  await tick();
  const retry = first[0].retry();
  await tick();
  assert.equal(stalled.length, 4);
  assert.equal(requests.length, 8);
  if (expire) {
    t.mock.timers.tick(14500);
    await assert.rejects(retry, { stage: 'timeout' });
  } else {
    stalled.pop()();
    (await retry).credential.fill(0);
    assert.equal(requests.at(-1), 0);
  }
  stalled.forEach(resume => resume());
  for (const value of first.concat(await rest)) { value.credential.fill(0); value.release(); }
  assert.equal(requests.length, expire ? 8 : 9);
  assert.equal(f.launches.length, 1);
});

for (const fault of ['pid', 'uuid', 'credential length', 'duplicate', 'oversized', 'foreign user']) {
  test(`reattachment rejects invalid broker data: ${fault}`, async () => {
    const info = identity();
    const f = fixture(({ id, stage, reply, send }) => {
      if (stage === 2) return reply(Buffer.alloc(31));
      if (fault === 'pid') return send(frame(id, 1, info, info.pid + 1));
      if (fault === 'uuid') return reply(identity());
      if (fault === 'oversized') return reply(Buffer.alloc(4097));
      if (fault === 'foreign user') return reply('session key pipe belongs to a different user', true);
      const bytes = frame(id, 1, info);
      send(bytes.subarray(0, 5)); send(bytes.subarray(5));
      if (fault === 'duplicate') reply(info);
    });
    await assert.rejects(f.selection().prepare(info));
    assert.equal(f.launches.length, 1);
  });
}

test('a failed child retains completed data and cannot respawn for pending or later groups', async () => {
  const entries = Array.from({ length: 10 }, identity);
  const f = fixture(({ id, child, stage, reply }) => {
    if (stage === 1) return reply(entries[id & 65535]);
    if ((id & 65535) === 0) reply(Buffer.alloc(32, 1));
    else close(child, 1);
  });
  const selection = f.selection();
  const results = await Promise.allSettled(entries.map(entry => selection.prepare(entry)));
  assert.equal(results[0].value.credential.length, 64);
  results[0].value.credential.fill(0); results[0].value.release();
  assert.ok(results.slice(1).every(r => r.status === 'rejected'));
  assert.equal(f.launches.length, 1);
});

test('cancelled preparation cannot issue a delayed retry', async () => {
  const controller = new AbortController();
  let calls = 0;
  const f = fixture(({ reply }) => { calls++; reply('broken pipe (os error 109)', true); setImmediate(() => controller.abort()); });
  await assert.rejects(f.selection().prepare(identity(), controller.signal), /cancelled/);
  assert.equal(calls, 1);
});

for (const mode of ['attach', 'shutdown']) for (const stalledStage of mode === 'attach' ? [1, 2, 3] : [1, 2]) {
  test(`cancelled ${mode} stage ${stalledStage} reserves its native worker while the next group progresses`, async t => {
    const entries = Array.from({ length: 8 }, identity), requests = [];
    const controller = new AbortController();
    let stalled;
    const f = fixture(({ id, stage, worker, reply }) => {
      const index = id & 65535;
      requests.push({ index, stage, worker });
      if (index === 0 && stage === stalledStage) { stalled = { worker, reply }; return; }
      assert.notEqual(worker, stalled?.worker, 'a cancelled request still occupies its native worker');
      reply(stage === 1 ? entries[index] : Buffer.alloc(32, stage));
    });
    const selection = f.selection(mode);
    t.after(() => selection.helper.dispose());
    const cancelled = assert.rejects(selection.prepare(entries[0], controller.signal,
      stalledStage === 3 ? async read => { await read(); } : undefined), /cancelled/);
    const healthy = entries.slice(1).map(entry => selection.prepare(entry));
    // Consume rejections immediately even if the scheduling assertion fails.
    const completed = Promise.allSettled(healthy);
    await tick();
    assert.ok(stalled);
    assert.equal(requests.some(request => request.index >= 4), false);
    controller.abort();
    await cancelled;
    const results = await completed;
    assert.ok(results.every(result => result.status === 'fulfilled'));
    assert.equal(requests.filter(request => request.stage === 2 && request.index >= 4).length, 4);
    // Drain the cancelled reply and prove the same native worker can be used again.
    const retired = stalled; stalled = undefined;
    retired.reply(stalledStage === 1 ? entries[0] : Buffer.alloc(32));
    await tick();
    if (mode === 'attach') {
      const retry = await results[0].value.retry();
      retry.credential.fill(0);
      assert.equal(requests.at(-1).worker, retired.worker);
    }
    for (const result of results) { result.value.credential.fill(0); result.value.release(); }
    await tick();
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0].child.exitCode, 0);
  });
}

test('cancelling all native workers postpones the next group budget until a worker actually finishes', async t => {
  const entries = Array.from({ length: 5 }, identity), stalled = [];
  const controller = new AbortController();
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const f = fixture(({ id, stage, input, reply }) => {
    const index = id & 65535;
    if (index < 4) stalled.push(reply);
    else {
      assert.equal(Number(input.readBigUInt64LE()), 130000, 'the next group gets a fresh budget');
      reply(stage === 1 ? entries[index] : Buffer.alloc(32));
    }
  });
  const selection = f.selection();
  t.after(() => selection.helper.dispose());
  const cancelled = Promise.allSettled(entries.slice(0, 4).map(entry => selection.prepare(entry, controller.signal)));
  const healthy = selection.prepare(entries[4]);
  await tick();
  assert.equal(stalled.length, 4);
  controller.abort();
  assert.ok((await cancelled).every(result => result.reason.name === 'AbortError'));
  t.mock.timers.tick(15000);
  stalled[0](entries[0]);
  const result = await healthy;
  result.credential.fill(0); result.release();
  assert.equal(f.launches.length, 1);
});

test('helper exit releases cancelled worker reservations and fails queued sessions without respawning', async t => {
  const controller = new AbortController(), entries = Array.from({ length: 5 }, identity);
  const f = fixture(() => {}), selection = f.selection();
  t.after(() => selection.helper.dispose());
  const cancelled = Promise.allSettled(entries.slice(0, 4).map(entry => selection.prepare(entry, controller.signal)));
  const queued = assert.rejects(selection.prepare(entries[4]), { stage: 'helper' });
  await tick();
  controller.abort();
  assert.ok((await cancelled).every(result => result.reason.name === 'AbortError'));
  close(f.launches[0].child, 1);
  await queued;
  assert.equal(f.launches.length, 1);
});

for (const mode of ['attach', 'shutdown']) for (const completedCount of [0, 4]) for (const cancel of [false, true]) {
  test(`stalled ${mode} helper drains within a bound (completed=${completedCount}, cancelled=${cancel})`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
    const entries = Array.from({ length: completedCount + 5 }, identity), requests = [], results = [];
    const controller = new AbortController();
    const f = fixture(({ id, stage, reply }) => {
      const index = id & 65535;
      requests.push(index);
      if (index < completedCount) reply(stage === 1 ? entries[index] : Buffer.alloc(32, 1));
    });
    const selection = f.selection(mode);
    t.after(() => {
      selection.helper.dispose();
      for (const result of results) result?.value?.credential.fill(0);
    });
    const pending = Promise.all(entries.map((entry, index) => selection.prepare(entry,
      index >= completedCount && index < completedCount + 4 ? controller.signal : undefined).then(
      value => { results[index] = { status: 'fulfilled', value }; },
      reason => { results[index] = { status: 'rejected', reason }; },
    )));
    await tick();
    assert.equal(requests.filter(index => index >= completedCount).length, 4);
    assert.equal(f.launches.length, 1);
    const child = f.launches[0].child;
    t.mock.method(child, 'kill', () => { child.signalCode = 'SIGTERM'; return true; });
    if (cancel) {
      t.mock.timers.tick(500);
      controller.abort();
      await tick();
    }
    t.mock.timers.tick(cancel ? 14500 : 15000);
    await tick();
    for (let index = completedCount; index < completedCount + 4; index++) {
      assert.equal(results[index]?.status, 'rejected');
      if (cancel) assert.equal(results[index].reason.name, 'AbortError');
      else assert.equal(results[index].reason.stage, 'timeout');
    }
    assert.equal(results.at(completedCount + 4), undefined, 'the last session still waits for a worker');
    t.mock.timers.tick(249);
    await tick();
    assert.equal(child.signalCode, null, 'late replies can drain through the original deadline plus grace');
    assert.equal(child.exitCode, null);
    t.mock.timers.tick(1);
    await tick();
    assert.equal(child.signalCode, 'SIGTERM', 'a live but unresponsive helper is terminated');
    assert.equal(results[completedCount + 4]?.status, 'rejected', 'queued sessions settle without an exit reply');
    assert.equal(results[completedCount + 4].reason.stage, 'timeout');
    await pending;
    for (const result of results.slice(0, completedCount)) {
      assert.equal(result.status, 'fulfilled');
      assert.equal(result.value.credential.toString(), '01'.repeat(32), 'completed credentials remain usable');
      result.value.credential.fill(0); result.value.release();
    }
    t.mock.timers.tick(120000);
    await tick();
    assert.equal(requests.filter(index => index >= completedCount).length, 4, 'no work is sent to the failed helper');
    assert.equal(f.launches.length, 1, 'the failed selection cannot respawn');
  });
}

for (const drain of [false, true]) test(`retired request deadline bounds other pending work (drained=${drain})`, async t => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const replies = [], controller = new AbortController(), laterController = new AbortController();
  const f = fixture(({ reply }) => replies.push(reply));
  const helper = new f.security.WindowsHelper('/helper', 'attach');
  t.after(() => helper.dispose());
  const cancelled = assert.rejects(helper.request(0, 0, identity(), 2, 101000, controller.signal), { name: 'AbortError' });
  const laterCancelled = assert.rejects(helper.request(1, 1, identity(), 2, 102000, laterController.signal), { name: 'AbortError' });
  let result;
  const pending = helper.request(2, 2, identity(), 2, 105000).then(
    value => { result = { value }; }, reason => { result = { reason }; },
  );
  await tick();
  controller.abort();
  await cancelled;
  t.mock.timers.tick(500);
  laterController.abort();
  await laterCancelled;
  let workerReleased = false;
  const worker = helper.waitForWorker(0).then(() => { workerReleased = true; });
  await tick();
  assert.equal(workerReleased, false);
  t.mock.timers.tick(749);
  if (drain) replies[0](Buffer.alloc(32));
  t.mock.timers.tick(1);
  await tick();
  assert.equal(workerReleased, true, 'a reply or drain expiry releases the reserved worker');
  const child = f.launches[0].child;
  if (drain) {
    assert.equal(child.signalCode, null, 'draining clears the earlier deadline');
    assert.equal(result, undefined, 'pending work retains its original budget');
    t.mock.timers.tick(999);
    replies[1](Buffer.alloc(32));
    t.mock.timers.tick(1);
    await tick();
    assert.equal(child.signalCode, null, 'each retired request clears its own deadline');
    replies[2](Buffer.alloc(32, 1));
    await pending;
    assert.ok(result.value.equals(Buffer.alloc(32, 1)));
    result.value.fill(0);
  } else {
    assert.equal(child.signalCode, 'SIGTERM', 'later retirements cannot postpone the first drain deadline');
    assert.equal(result?.reason?.stage, 'timeout', 'pending requests fail before their own deadlines');
  }
  await Promise.all([pending, worker, helper.waitForWorker(1), helper.waitForWorker(2)]);
  helper.dispose();
  await tick();
  t.mock.timers.tick(10000);
  await tick();
  assert.equal(f.launches.length, 1);
});

test('stalled pipe requests cannot obstruct healthy requests before and after expiry', async t => {
  const stalled = [];
  const f = fixture(({ args, id, reply }) => {
    assert.deepEqual(args, ['--secure-session-pipes']);
    if ((id & 65535) < 4) stalled.push(reply);
    else reply(Buffer.alloc(0));
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const selection = new f.security.PipeSecuritySelection();
  const members = Array.from({ length: 6 }, () => selection.member());
  const secure = member => member.secure('/helper', '\\\\.\\pipe\\vscode-r-console-' + randomUUID().slice(-12));
  const pending = Promise.allSettled(members.slice(0, 4).map(secure));
  await secure(members[4]);
  assert.equal(stalled.length, 4);
  t.mock.timers.tick(3500);
  assert.ok((await pending).every(r => r.reason.stage === 'timeout'));
  t.mock.timers.tick(300);
  await tick();
  assert.equal(f.launches[0].child.signalCode, null, 'expired security requests do not terminate the shared helper');
  stalled[0](Buffer.alloc(0));
  await secure(members[5]);
  await tick();
  assert.equal(f.launches.length, 1);
  assert.equal(f.launches[0].child.exitCode, 0);
});

for (const cancelled of [false, true]) for (const lateReply of ['success', 'failure', 'missing']) {
  test(`security requests keep independent deadlines after an earlier request retires (cancelled=${cancelled}, late=${lateReply})`, async t => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
    const replies = new Map(), results = new Map(), controller = new AbortController();
    const f = fixture(({ args, id, reply }) => {
      assert.deepEqual(args, ['--secure-session-pipes']);
      replies.set(id & 65535, reply);
    });
    const selection = new f.security.PipeSecuritySelection();
    const members = [selection.member(controller.signal), selection.member(), selection.member(), selection.member()];
    t.after(() => members.forEach(member => member.finish()));
    const secure = index => members[index].secure('/helper', '\\\\.\\pipe\\vscode-r-console-' + randomUUID().slice(-12)).then(
      () => results.set(index, { status: 'fulfilled' }),
      reason => results.set(index, { status: 'rejected', reason }),
    );
    const first = secure(0);
    await tick();
    if (cancelled) {
      t.mock.timers.tick(500); controller.abort(); await first;
      t.mock.timers.tick(2900);
    } else t.mock.timers.tick(3400);
    const second = secure(1);
    await tick();
    t.mock.timers.tick(100);
    await first;
    assert.equal(results.get(0).status, 'rejected');
    if (cancelled) assert.equal(results.get(0).reason.name, 'AbortError');
    else assert.equal(results.get(0).reason.stage, 'timeout');
    t.mock.timers.tick(300);
    await tick();
    assert.equal(results.has(1), false, 'B still has its own deadline after A passes 3,750 ms');
    assert.equal(f.launches[0].child.signalCode, null);
    replies.get(1)(Buffer.alloc(0));
    await second;
    assert.equal(results.get(1).status, 'fulfilled', 'B accepts its successful reply at 3,800 ms');
    const third = secure(2), fourth = secure(3);
    await tick();
    assert.equal(replies.size, 4, 'later sessions are submitted to the same helper');
    if (lateReply !== 'missing') replies.get(0)(lateReply === 'success' ? Buffer.alloc(0) : 'access denied', lateReply === 'failure');
    await tick();
    assert.equal(results.has(2), false, 'a late reply cannot satisfy another session');
    assert.equal(results.has(3), false);
    t.mock.timers.tick(3499);
    await tick();
    assert.equal(results.has(2), false);
    assert.equal(results.has(3), false);
    replies.get(2)(Buffer.alloc(0));
    await third;
    assert.equal(results.get(2).status, 'fulfilled', 'C receives its full 3.5-second allowance');
    t.mock.timers.tick(1);
    await fourth;
    assert.equal(results.get(3).reason.stage, 'timeout', 'D expires at its own deadline');
    await tick();
    assert.equal(f.launches.length, 1);
    assert.equal(f.launches[0].child.exitCode, 0, 'the helper exits after the selection finishes');
  });
}

test('discovery batches ten runtimes in one helper without requesting secrets', async () => {
  const infos = Array.from({ length: 10 }, identity);
  infos[0].runtimeVersion = '0.2.13';
  const f = fixture(({ args, input, send, child }) => {
    assert.deepEqual(args, ['--discover-sessions']);
    assert.equal(input.readUInt32LE(32), 10); assert.equal(input.length, 396);
    assert.equal(input.subarray(0, 32).toString('hex'), scope);
    infos.forEach((info, index) => { send(frame(index, 1, info)); send(frame(index, 4, { terminal: { runtime: { ...info, port: 1, runtimeVersion: 'stale' } } })); });
    close(child);
  });
  const result = await f.broker.discoverSessions('/helper', infos.map(info => info.sessionId), scope);
  assert.equal(result.complete, true); assert.equal(result.records.length, 10);
  assert.ok(result.records.every(row => row.terminal.runtime.port === 12345));
  assert.equal(result.records[0].terminal.runtime.runtimeVersion, '0.2.13');
  assert.equal(result.records[1].terminal.runtime.runtimeVersion, undefined, 'old hosts cannot inherit a stored version');
  assert.equal(f.launches.length, 1);
});

test('discovery keeps healthy results and excludes foreign scopes and users independently', async () => {
  const infos = Array.from({ length: 4 }, identity);
  const f = fixture(({ send, child }) => {
    send(frame(0, 1, 'session key pipe belongs to a different user', 0, true));
    send(frame(1, 1, infos[1])); send(frame(1, 4, 'session record is unavailable in this scope', infos[1].pid, true));
    send(frame(2, 1, infos[2])); send(frame(2, 4, { terminal: { runtime: infos[2] } }));
    send(frame(3, 1, 'session key transfer timed out', 0, true)); close(child);
  });
  const result = await f.broker.discoverSessions('/helper', infos.map(info => info.sessionId), scope);
  assert.equal(result.complete, false); assert.equal(result.failure.stage, 'timeout');
  assert.deepEqual(result.records.map(row => row.terminal.runtime.sessionId), [infos[2].sessionId]);
});

test('native R and sess endpoints are silently excluded even after a helper launch failure', async () => {
  let enumerations = 0, launches = 0;
  const failures = loadSource('src/Runtime/sessions/sessionFailure.ts');
  const { RuntimeSessionReconnectStore } = loadSource('src/Runtime/sessions/sessionReconnectStore.ts', {
    fs: { promises: { readdir: async () => { enumerations++; return ['vscode-r-sess-123', 'sess-456', 'Rterm', 'r-console-key-not-a-uuid']; } } },
    './sessionFailure': { ...failures, nativeHostLaunchPaused: () => true, nativeHostLaunchFailure: () => new failures.SessionFailure('discovery', 'launch', 'EPERM') },
    './sessionBroker': { discoverSessions: () => { launches++; throw new Error('must not launch'); } },
  }, { 'process.platform': '"win32"' });
  assert.deepEqual(await new RuntimeSessionReconnectStore('/blocked-helper').load(scope), { records: [], complete: true });
  assert.equal(enumerations, 1); assert.equal(launches, 0);
});

test('one denied batch launch pauses automatic attempts and explicit Refresh can recover', async () => {
  const infos = Array.from({ length: 4 }, identity);
  let blocked = true;
  const f = fixture(({ send, child }) => {
    infos.forEach((info, index) => { send(frame(index, 1, info)); send(frame(index, 4, { terminal: { runtime: info } })); });
    close(child);
  }, () => blocked ? Object.assign(new Error('denied'), { code: 'EACCES' }) : undefined);
  const discover = () => f.broker.discoverSessions('/helper', infos.map(info => info.sessionId), scope);
  assert.equal((await discover()).failure.stage, 'launch');
  assert.equal((await discover()).failure.stage, 'launch');
  assert.equal(f.launches.length, 1);
  blocked = false;
  const result = await f.native.retryNativeHost('/helper', discover);
  assert.equal(result.complete, true); assert.equal(result.records.length, 4);
  assert.equal(f.launches.length, 2);
});

test('a missing helper is a launch failure while a missing runtime is a normal exclusion', async () => {
  const info = identity();
  const missing = fixture(() => assert.fail(), () => Object.assign(new Error('missing helper'), { code: 'ENOENT' }));
  const result = await missing.broker.discoverSessions('/helper', [info.sessionId], scope);
  assert.equal(result.complete, false); assert.equal(result.failure.stage, 'launch');
  const stale = fixture(({ send, child }) => { send(frame(0, 1, 'missing (os error 2)', 0, true)); close(child); });
  assert.deepEqual(await stale.broker.discoverSessions('/helper', [info.sessionId], scope), { records: [], complete: true });
});

for (const fault of ['reply', 'exit', 'timeout']) test(`replay ${fault} leaves credentials usable`, async t => {
  const info = identity();
  const f = fixture(({ stage, reply, child }) => {
    if (stage === 1) reply(info);
    else if (stage === 2) reply(Buffer.alloc(32));
    else if (fault === 'reply') reply('unavailable', true);
    else if (fault === 'exit') close(child, 1);
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const pending = f.selection().prepare(info, undefined, async read => { await assert.rejects(read()); });
  await tick();
  if (fault === 'timeout') t.mock.timers.tick(15000);
  const result = await pending;
  assert.equal(result.credential.length, 64);
  result.credential.fill(0); result.release();
  assert.equal(f.launches.length, 1);
});

test('discovery retains eight completed results if the helper reaches its total bound', async t => {
  const infos = Array.from({ length: 10 }, identity);
  const f = fixture(({ send }) => {
    infos.slice(0, 8).forEach((info, index) => {
      send(frame(index, 1, info)); send(frame(index, 4, { terminal: { runtime: info } }));
    });
  });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 100000 });
  const pending = f.broker.discoverSessions('/helper', infos.map(info => info.sessionId), scope);
  await new Promise(resolve => setImmediate(resolve));
  t.mock.timers.tick(31000);
  const result = await pending;
  assert.equal(result.records.length, 8); assert.equal(result.complete, false);
  assert.equal(result.failure.stage, 'timeout'); assert.equal(f.launches.length, 1);
});
