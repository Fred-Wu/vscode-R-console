const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { PackageInventoryCoordinator } = loadSource("src/Language/packageInventory/coordinator.ts");

async function until(check, description = "condition") {
  const deadline = Date.now() + 10000;
  while (!check()) {
    assert.ok(Date.now() < deadline, description);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
// Ordinary worker operations use the coordinator's production deadline.
// Only tests that intentionally stall a worker need a short deadline.
const stallDeadlineMs = 150;
function fixture(t, options = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "rconsole-workers-")));
  const libraries = ["first", "second"].map(name => path.join(root, name));
  for (const library of libraries) fs.mkdirSync(library);
  const changes = [], logs = [], reviews = [], workers = [];
  const inventory = new PackageInventoryCoordinator(async change => {
    const verified = await change.revalidate();
    if (verified.isCurrent()) changes.push(verified);
  }, message => logs.push(message), review => reviews.push(review), {
    workerPath: path.resolve(__dirname, "../../dist/packageInventoryWorker.js"),
    ...options,
    createWorker(file, workerOptions) {
      const worker = options.createWorker ? options.createWorker(file, workerOptions) : new Worker(file, workerOptions);
      workers.push(worker); return worker;
    },
  });
  t.after(async () => {
    inventory.dispose();
    await Promise.all(workers.map(worker => worker.terminate()));
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });
  const install = (library, name, version = "1") => {
    const dir = path.join(library, name); fs.mkdirSync(path.join(dir, "Meta"), { recursive: true });
    fs.writeFileSync(path.join(dir, "DESCRIPTION"), `Package: ${name}\nVersion: ${version}\n`);
    fs.writeFileSync(path.join(dir, "Meta", "package.rds"), version);
    return dir;
  };
  return { root, libraries, inventory, changes, logs, reviews, workers, install };
}

for (const operation of ["lstatSync", "watch", "opendirSync", "metadata"]) {
  test(`a blocked ${operation} keeps the extension thread and healthy library responsive`, async t => {
    const gate = new SharedArrayBuffer(4), flags = new Int32Array(gate);
    // Real synchronous worker call, not a delayed promise on the host thread.
    const f = fixture(t, { waitMs: stallDeadlineMs, createWorker(file, options) {
      return new Worker(`
        const fs = require('node:fs'), { workerData } = require('node:worker_threads');
        const method = workerData.operation === 'metadata' ? 'lstatSync' : workerData.operation;
        const original = fs[method];
        fs[method] = function(file, ...args) {
          const target = workerData.operation === 'metadata' ? require('path').join(workerData.library, 'blocked', 'DESCRIPTION') : workerData.library;
          if (String(file) === target && workerData.library.endsWith('first')) {
            const gate = new Int32Array(workerData.gate);
            if (Atomics.load(gate, 0) === 0) Atomics.store(gate, 0, 1);
            while (Atomics.load(gate, 0) === 1) Atomics.wait(gate, 0, 1);
          }
          return original.call(fs, file, ...args);
        };
        require(workerData.file);
      `, { eval: true, workerData: { ...options.workerData, operation, file, gate } });
    } });
    t.after(() => { Atomics.store(flags, 0, 2); Atomics.notify(flags, 0); });
    const [slow, healthy] = f.libraries;
    f.install(slow, "blocked");
    f.install(healthy, "healthy");
    f.inventory.setLibraryPaths([healthy, slow]);
    await until(() => Atomics.load(flags, 0) === 1, "synchronous operation started");
    await until(() => f.inventory.packages.has("healthy"), "healthy worker publishes");
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    try {
      await fs.promises.stat(healthy); // The host's async filesystem pool remains usable.
      f.install(healthy, "newPackage");
      await until(() => f.inventory.packages.has("newPackage"), "healthy worker updates while sibling is blocked");
      assert.ok(ticks > 5, "host event loop continues running");
      assert.equal(f.workers.length, 2, "retrying never creates extra workers");
      assert.ok(f.inventory.libraries.find(row => row.path === slow).unavailable);
    } finally { clearInterval(timer); Atomics.store(flags, 0, 2); Atomics.notify(flags, 0); }
    await until(() => f.inventory.libraries.some(row => row.path === slow && !row.unavailable), "blocked library recovers");
  });
}

test("worker enumeration and metadata inspection never use the shared async filesystem pool", async t => {
  const f = fixture(t, { createWorker(file, options) {
    return new Worker(`
      const fs = require('node:fs'), {workerData} = require('node:worker_threads');
      for (const method of ['lstat', 'stat', 'opendir', 'readdir', 'open']) {
        fs.promises[method] = () => { throw new Error('Shared filesystem pool used: ' + method); };
      }
      require(workerData.file);
    `, { eval: true, workerData: { ...options.workerData, file } });
  } });
  const [first] = f.libraries;
  f.install(first, "existing");
  f.inventory.setLibraryPaths([first]);
  await until(() => f.inventory.packages.has("existing"));
  f.install(first, "added");
  await until(() => f.inventory.packages.has("added"));
  assert.ok(!f.logs.some(line => line.includes("Shared filesystem pool used")), f.logs.join("\n"));
});

test("a failed initial scan reports its unknown count and later recovery", async t => {
  const gate = new SharedArrayBuffer(4), flags = new Int32Array(gate);
  t.after(() => { Atomics.store(flags, 0, 1); Atomics.notify(flags, 0); });
  const f = fixture(t, { waitMs: stallDeadlineMs, createWorker(file, options) {
    return new Worker(`
      const {workerData} = require('node:worker_threads');
      const flags = new Int32Array(workerData.gate);
      while (!Atomics.load(flags, 0)) Atomics.wait(flags, 0, 0);
      require(workerData.file);
    `, { eval: true, workerData: { ...options.workerData, file, gate } });
  } });
  const [first] = f.libraries; f.install(first, "existing");
  f.inventory.setLibraryPaths([first]);
  await until(() => f.logs.some(line => line.includes("package count unknown (monitoring unavailable)")));
  const failures = f.logs.filter(line => line.includes("[Libraries] Search order:")).length;
  assert.equal(failures, 1);
  Atomics.store(flags, 0, 1); Atomics.notify(flags, 0);
  await until(() => f.inventory.packages.has("existing") && f.logs.some(line => line.includes(first + " - 1 package")));
  assert.equal(f.logs.filter(line => line.includes("[Libraries] Search order:")).length, 2);
  assert.ok(!f.logs.some(line => line.includes("[Packages] Added:")));
});

test("worker inventories preserve search order, removal, and runtime pause", async t => {
  const f = fixture(t), [first, second] = f.libraries;
  f.install(first, "example", "1"); f.install(second, "example", "2");
  f.inventory.setLibraryPaths(f.libraries);
  await until(() => f.inventory.packages.get("example")?.path === path.join(first, "example"));
  f.inventory.setLibraryPaths([second, first]);
  await until(() => f.inventory.packages.get("example")?.path === path.join(second, "example"));
  f.inventory.setRuntimeBusy(true);
  f.install(second, "added");
  await new Promise(resolve => setTimeout(resolve, 400));
  assert.equal(f.inventory.packages.has("added"), false);
  f.inventory.setRuntimeBusy(false);
  await until(() => f.inventory.packages.has("added"));
  f.inventory.setLibraryPaths([first]);
  await until(() => f.inventory.packages.get("example")?.path === path.join(first, "example"));
  assert.equal(f.inventory.packages.has("added"), false);
});

test("evaluation changes one library while keeping a quiet sibling verified without rescanning", async t => {
  const reads = new Int32Array(new SharedArrayBuffer(8));
  const f = fixture(t, { waitMs: 1000, createWorker(file, options) {
    return new Worker(`
      const fs = require('node:fs'), {workerData} = require('node:worker_threads');
      const reads = new Int32Array(workerData.reads), open = fs.opendirSync;
      fs.opendirSync = function(directory, ...args) {
        if (String(directory) === workerData.library) Atomics.add(reads, workerData.library.endsWith('first') ? 0 : 1, 1);
        return open.call(fs, directory, ...args);
      };
      require(workerData.file);
    `, { eval: true, workerData: { ...options.workerData, file, reads: reads.buffer } });
  } });
  const [changed, quiet] = f.libraries;
  f.install(changed, "original"); f.install(quiet, "unchanged");
  f.inventory.setLibraryPaths(f.libraries);
  const settled = () => !f.inventory.pending && !f.inventory.timer &&
    [...f.inventory.slots.values()].every(slot => !slot.request && slot.controlFlight === undefined && !slot.workPending);
  await until(() => f.inventory.packages.has("unchanged") && f.inventory.packages.has("original") && settled());
  await new Promise(resolve => setTimeout(resolve, 300));
  const before = f.changes.length;
  Atomics.store(reads, 1, 0);
  f.inventory.setRuntimeBusy(true);
  await until(() => [...f.inventory.slots.values()].every(slot => slot.controlFlight === undefined));
  f.install(changed, "added");
  await new Promise(resolve => setTimeout(resolve, 300));
  f.inventory.setRuntimeBusy(false);
  await until(() => f.inventory.packages.has("added") && settled() && f.inventory.libraries.every(row => !row.unavailable));
  assert.ok(f.changes.slice(before).every(change => !change.libraries.find(row => row.path === quiet).unavailable),
    "an unchanged library remains eligible throughout reconciliation");
  assert.equal(Atomics.load(reads, 1), 0, "a quiet library needs pin validation, not another enumeration");
});

test("a worker suspends a retargeted alias until the reviewed location is approved", async t => {
  const f = fixture(t), [first, second] = f.libraries;
  f.install(first, "original"); f.install(second, "replacement");
  const alias = path.join(f.root, "alias");
  fs.symlinkSync(first, alias, process.platform === "win32" ? "junction" : "dir");
  f.inventory.setLibraryPaths([alias]);
  await until(() => f.inventory.packages.has("original"));
  fs.unlinkSync(alias); fs.symlinkSync(second, alias, process.platform === "win32" ? "junction" : "dir");
  await until(() => f.reviews.length && f.inventory.libraries[0]?.suspended, "alias suspension");
  assert.equal(f.inventory.packages.has("replacement"), false);
  const review = f.reviews.at(-1), proposal = await review.review();
  assert.equal(proposal.root, second);
  assert.equal(await review.approve(proposal), true);
  await until(() => f.inventory.packages.has("replacement"), "approved replacement published");
  assert.equal(f.inventory.packages.has("original"), false);
});

test("a stalled validation excludes only its library and keeps its command queue bounded", async t => {
  const gate = new SharedArrayBuffer(4), flags = new Int32Array(gate);
  t.after(() => { Atomics.store(flags, 0, 3); Atomics.notify(flags, 0); });
  const f = fixture(t, { waitMs: stallDeadlineMs, createWorker(file, options) {
    return new Worker(`
      const fs = require('node:fs'), {workerData} = require('node:worker_threads');
      const original = fs.lstatSync, gate = new Int32Array(workerData.gate);
      fs.lstatSync = function(file, ...args) {
        if (String(file) === workerData.library && file.endsWith('first') && Atomics.load(gate, 0) === 1) {
          Atomics.store(gate, 0, 2);
          while (Atomics.load(gate, 0) === 2) Atomics.wait(gate, 0, 2);
        }
        return original.call(fs, file, ...args);
      };
      require(workerData.file);
    `, { eval: true, workerData: { ...options.workerData, file, gate } });
  } });
  const [slow, healthy] = f.libraries;
  const original = f.install(slow, "slow"); f.install(healthy, "healthy");
  f.inventory.setLibraryPaths(f.libraries);
  await until(() => f.inventory.packages.has("slow") && f.inventory.packages.has("healthy"));
  const verified = f.inventory.packages.get("slow").identity;
  Atomics.store(flags, 0, 1);
  fs.appendFileSync(path.join(original, "DESCRIPTION"), "Title: updated\n");
  await until(() => Atomics.load(flags, 0) === 2);
  for (let i = 0; i < 20; i++) { f.inventory.setRuntimeBusy(true); f.inventory.setRuntimeBusy(false); }
  f.install(healthy, "added");
  await until(() => f.inventory.packages.has("added"), "healthy changes publish through the worker deadline");
  assert.equal(f.inventory.packages.get("slow").identity, verified);
  assert.ok(f.inventory.libraries.find(row => row.path === slow).unavailable);
  const slot = f.inventory.slots.get(slow);
  assert.ok(slot.controls.size <= 4);
  assert.equal(f.workers.length, 2);
  Atomics.store(flags, 0, 3); Atomics.notify(flags, 0);
  await until(() => f.inventory.packages.get("slow").identity !== verified, "deferred updates recover after validation returns");
});

test("configuration churn cannot accumulate unbounded workers blocked in OS calls", t => {
  const { EventEmitter } = require("node:events");
  const workers = [];
  const inventory = new PackageInventoryCoordinator(async () => {}, () => {}, () => {}, {
    createWorker() {
      const worker = new EventEmitter();
      worker.postMessage = () => {};
      worker.unref = () => {};
      worker.terminate = () => new Promise(() => {}); // OS operation has not returned.
      workers.push(worker); return worker;
    },
  });
  t.after(() => { inventory.dispose(); workers.forEach(worker => worker.emit("exit", 0)); });
  for (let index = 0; index < 30; index++) inventory.setLibraryPaths([`/offline-${index}`]);
  assert.ok(workers.length <= 5, "one configured path plus four retired slots");
  workers[0].emit("exit", 0);
  assert.equal(workers.length, 6, "an exited retired worker permits one pending path to start");
  assert.equal(inventory.slots.size, 5);
});

test("a crashed worker becomes unavailable and can be reconfigured without losing its sibling", async t => {
  const f = fixture(t), [first, second] = f.libraries;
  f.install(first, "first"); f.install(second, "second");
  f.inventory.setLibraryPaths(f.libraries);
  await until(() => f.inventory.packages.has("first") && f.inventory.packages.has("second"));
  await f.workers[0].terminate();
  await until(() => f.inventory.libraries.find(row => row.path === first).unavailable, "crashed root excluded");
  assert.ok(f.inventory.packages.has("second"));
  assert.equal(f.workers.length, 2, "crashes do not cause automatic restart loops");
  f.inventory.setLibraryPaths([second]);
  f.inventory.setLibraryPaths(f.libraries);
  await until(() => f.inventory.libraries.some(row => row.path === first && !row.unavailable), "reconfigured worker recovers");
  assert.equal(f.workers.length, 3);
});

test("unchanged failed reconciliation exhausts its retry budget and logs once", async t => {
  const f = fixture(t), [first] = f.libraries;
  f.install(first, "original");
  f.inventory.setLibraryPaths([first]);
  await until(() => f.inventory.packages.has("original"));
  let calls = 0;
  f.inventory.onChange = async () => { calls++; throw new Error("unresponsive language server"); };
  f.install(first, "added");
  await until(() => calls > 0 && !f.inventory.pending);
  while (calls < 5) await f.inventory.refresh(false);
  assert.equal(f.inventory.timer, undefined);
  for (let attempt = 0; attempt < 4; attempt++) await f.inventory.refresh(false);
  assert.equal(calls, 5, "unchanged worker offers cannot reopen the exhausted retry budget");
  assert.equal(f.logs.filter(line => line.includes("Automatic reconciliation retries stopped")).length, 1);
  await until(() => f.logs.some(line => line.includes("Recovery retry scheduled") && line.includes(first)),
    "a rejected LSP reconciliation retains bounded failure recovery in its worker");
  f.inventory.onChange = async change => { await change.revalidate(); };
  await f.inventory.refresh(); // Explicit rescan permits recovery.
  await until(() => f.inventory.packages.has("added"));
  assert.equal(f.inventory.failure, undefined);
});

test("stopping monitoring prevents a timed-out approval from reactivating the location", async t => {
  const gate = new SharedArrayBuffer(4), flags = new Int32Array(gate);
  t.after(() => { Atomics.store(flags, 0, 3); Atomics.notify(flags, 0); });
  const f = fixture(t, { createWorker(file, options) {
    return new Worker(`
      const fs = require('node:fs'), {workerData} = require('node:worker_threads');
      const original = fs.realpathSync.native, gate = new Int32Array(workerData.gate);
      fs.realpathSync.native = function(file, ...args) {
        if (String(file) === workerData.library && Atomics.load(gate, 0) === 1) {
          Atomics.store(gate, 0, 2);
          while (Atomics.load(gate, 0) === 2) Atomics.wait(gate, 0, 2);
        }
        return original.call(fs.realpathSync, file, ...args);
      };
      require(workerData.file);
    `, { eval: true, workerData: { ...options.workerData, file, gate } });
  } });
  const [first, second] = f.libraries;
  f.install(first, "original"); f.install(second, "replacement");
  const alias = path.join(f.root, "alias");
  fs.symlinkSync(first, alias, process.platform === "win32" ? "junction" : "dir");
  f.inventory.setLibraryPaths([alias]);
  await until(() => f.inventory.packages.has("original"));
  fs.unlinkSync(alias); fs.symlinkSync(second, alias, process.platform === "win32" ? "junction" : "dir");
  await until(() => f.reviews.length && f.inventory.libraries[0].suspended);
  const review = f.reviews.at(-1), proposal = await review.review();
  Atomics.store(flags, 0, 1);
  assert.equal(await review.approve(proposal), false, "approval timed out while checking the proposed location");
  assert.equal(Atomics.load(flags, 0), 2);
  review.reject();
  Atomics.store(flags, 0, 3); Atomics.notify(flags, 0);
  await until(() => f.inventory.slots.get(alias).exited);
  assert.equal(review.isCurrent(), false);
  assert.equal(f.inventory.packages.has("replacement"), false);
  assert.ok(f.inventory.libraries[0].suspended);
});

for (const layout of ["ordinary", "linked"]) {
  test(`late initial discovery reports ${layout} package counts without logging existing packages as additions`, async t => {
    const gate = new SharedArrayBuffer(4), flags = new Int32Array(gate);
    t.after(() => { Atomics.store(flags, 0, 1); Atomics.notify(flags, 0); });
    const f = fixture(t, { waitMs: 10000, createWorker(file, options) {
      return new Worker(`
        const {workerData} = require('node:worker_threads');
        if (workerData.library.endsWith('first')) {
          const gate = new Int32Array(workerData.gate);
          while (!Atomics.load(gate, 0)) Atomics.wait(gate, 0, 0);
        }
        require(workerData.file);
      `, { eval: true, workerData: { ...options.workerData, file, gate } });
    } });
    const [renv, sandbox] = f.libraries;
    const cache = path.join(f.root, "cache"); fs.mkdirSync(cache);
    const install = name => {
      if (layout === "ordinary") return f.install(renv, name);
      const target = f.install(cache, name);
      fs.symlinkSync(target, path.join(renv, name), process.platform === "win32" ? "junction" : "dir");
    };
    install("existingOne"); install("existingTwo"); f.install(sandbox, "basePackage");
    f.inventory.setLibraryPaths([renv, sandbox]);
    await until(() => f.inventory.initialized && f.inventory.libraries[1]?.packages.size === 1);
    const initialLogs = [...f.logs];
    Atomics.store(flags, 0, 1); Atomics.notify(flags, 0);
    await until(() => f.inventory.packages.has("existingOne") && f.inventory.packages.has("basePackage") &&
      f.inventory.libraries.every(row => !row.initializing && !row.unavailable));
    assert.ok(!initialLogs.some(line => /Search order:|inventory incomplete|observed installations/.test(line)),
      "ordinary startup waits for both baselines before reporting inventory");
    assert.ok(!initialLogs.some(line => line.includes(renv + " - 0 packages")));
    assert.ok(f.logs.some(line => line.includes(renv + " - 2 packages")), "the first listing contains the completed counts");
    assert.equal(f.logs.filter(line => line.includes("[Libraries] Search order:")).length, 1);
    assert.ok(f.logs.some(line => line.includes("3 installations; 3 unique package names")));
    assert.equal(f.logs.filter(line => line.includes("[Packages] Added:")).length, 0,
      "initial discovery remains a per-library baseline even after another worker has published");
    if (layout === "linked") assert.equal(f.inventory.packages.get("existingOne").linked, true);
    const listings = f.logs.filter(line => line.includes("[Libraries] Search order:")).length;
    install("newPackage");
    await until(() => f.inventory.packages.has("newPackage"));
    assert.equal(f.logs.filter(line => line.includes("[Packages] Added: newPackage -")).length, 1);
    assert.ok(f.logs.some(line => line.includes("4 installations; 4 unique package names")));
    const original = f.inventory.packages.get("existingOne").identity;
    if (layout === "ordinary") fs.appendFileSync(path.join(renv, "existingOne", "DESCRIPTION"), "Title: updated\n");
    else {
      const nextCache = path.join(f.root, "next-cache"); fs.mkdirSync(nextCache);
      const target = f.install(nextCache, "existingOne", "2");
      fs.unlinkSync(path.join(renv, "existingOne"));
      fs.symlinkSync(target, path.join(renv, "existingOne"), process.platform === "win32" ? "junction" : "dir");
    }
    await until(() => f.inventory.packages.get("existingOne")?.identity !== original);
    assert.equal(f.logs.filter(line => line.includes("[Packages] Updated: existingOne -")).length, 1);
    fs.rmSync(path.join(renv, "newPackage"), { recursive: true, force: true });
    await until(() => !f.inventory.packages.has("newPackage"));
    assert.ok(f.logs.some(line => line.includes("[Packages] Removed copy: newPackage -")));
    assert.equal(f.logs.filter(line => line.includes("[Packages] Added:")).length, 1);
    assert.ok(!f.logs.some(line => line.startsWith("[Packages]") && line.includes("existingTwo")),
      "unchanged existing packages never appear in package-level delta logs");
    assert.equal(f.logs.filter(line => line.includes("[Libraries] Search order:")).length, listings,
      "ordinary package changes preserve the existing concise delta logging");
  });
}

test("ready worker observations advance the startup deadline without later offers postponing it", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"] });
  const { EventEmitter } = require("node:events");
  const worker = new EventEmitter();
  worker.unref = () => {};
  worker.postMessage = () => {};
  worker.terminate = async () => { worker.emit("exit", 0); return 0; };
  let publications = 0;
  const inventory = new PackageInventoryCoordinator(async () => { publications++; }, () => {}, () => {},
    { createWorker: () => worker });
  t.after(() => inventory.dispose());
  const library = path.resolve("ready-library");
  inventory.setLibraryPaths([library]);
  t.mock.timers.tick(10);
  const offer = id => worker.emit("message", { type: "offer", id, epoch: 0,
    library: { path: library, packages: new Map() } });
  offer(1);
  t.mock.timers.tick(20); offer(2);
  t.mock.timers.tick(29);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(publications, 0);
  t.mock.timers.tick(1);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(publications, 1, "ready inventories publish at the first offer's 50ms deadline, before the 250ms startup fallback");
  assert.equal(inventory.initialized, true);
});

test("a superseded worker publication resumes normally without claiming failure recovery", async t => {
  const f = fixture(t);
  const [library] = f.libraries;
  f.install(library, "existing");
  let entered = false, release;
  const gate = new Promise(resolve => { release = resolve; });
  t.after(() => release());
  const original = f.inventory.onChange;
  f.inventory.onChange = async change => {
    if (!entered) { entered = true; await gate; }
    await original(change);
  };
  f.inventory.setLibraryPaths([library]);
  await until(() => entered);
  f.inventory.setRuntimeBusy(true);
  release();
  await until(() => !f.inventory.pending);
  f.inventory.setRuntimeBusy(false);
  await until(() => f.inventory.packages.has("existing") && !f.inventory.libraries[0].unavailable);
  assert.ok(!f.logs.some(line => /Recovery|Could not refresh package inventory/.test(line)), f.logs.join("\n"));
  assert.ok(!f.logs.some(line => line.includes("[Packages] Added:")));
});

test("combined reports keep routine verification silent and retain genuine package deltas", () => {
  const { packageInventoryPublication, reportPackageInventory } = loadSource("src/Language/packageInventory/inventory.ts");
  const library = path.resolve("sandbox"), renv = path.resolve("renv");
  const pkg = { name: "existing", path: path.join(library, "existing"), target: path.join(library, "existing"), identity: "one" };
  const pending = { path: library, packages: new Map([[pkg.name, pkg]]), unavailable: true, revalidating: true };
  const healthy = { path: renv, packages: new Map() };
  const logs = [];
  let state = {};
  const publish = (libraries, previous, initialized) => {
    const selected = new Map([[pkg.name, pkg]]);
    const change = packageInventoryPublication(libraries, previous, selected, initialized, () => true, async () => {});
    reportPackageInventory(change, previous, selected, initialized, line => logs.push(line), state);
  };
  publish([healthy, pending], [], false);
  assert.deepEqual(logs, [], "routine partial inventories remain internal");
  const verified = { ...pending, unavailable: false, revalidating: false };
  publish([healthy, verified], [healthy, pending], true);
  assert.ok(logs.includes(`  2. ${library} - 1 package`));
  assert.ok(logs.includes("[Libraries] 1 installations; 1 unique package names"));
  assert.ok(!logs.some(line => /\[Packages\]|Recovery|verification|incomplete/.test(line)));
  logs.length = 0;
  publish([healthy, pending], [healthy, verified], true);
  publish([healthy, verified], [healthy, pending], true);
  assert.deepEqual(logs, [], "routine revalidation does not repeat unchanged inventories");
  const added = { ...pkg, name: "added", path: path.join(renv, "added"), target: path.join(renv, "added"), identity: "two" };
  const updated = { ...healthy, packages: new Map([[added.name, added]]) };
  publish([updated, pending], [healthy, verified], true);
  assert.deepEqual(logs, [`[Packages] Added: added - ${added.path}`]);
  logs.length = 0;
  publish([updated, verified], [updated, pending], true);
  assert.deepEqual(logs, ["[Libraries] 2 installations; 2 unique package names"],
    "deferred totals follow verification without repeating the package delta");
  logs.length = 0;
  state = {};
  publish([healthy, { ...pending, revalidating: false }], [], false);
  assert.ok(logs.some(line => line.includes(library) && line.includes("monitoring unavailable")));
  assert.ok(logs.some(line => line.includes("some libraries are not currently monitored")));
  logs.length = 0;
  publish([healthy, verified], [healthy, { ...pending, revalidating: false }], true);
  assert.ok(logs.some(line => line.includes(library) && !line.includes("monitoring unavailable")));
  assert.ok(logs.includes("[Libraries] 1 installations; 1 unique package names"));
  logs.length = 0;
  publish([healthy, verified], [healthy, verified], true);
  assert.deepEqual(logs, [], "unchanged healthy status stays quiet");
});

test("late baselines preserve completion while concurrent installs and later updates invalidate it", () => {
  const { packageInventoryPublication } = loadSource("src/Language/packageInventory/inventory.ts");
  const installed = (root, identity) => ({ name: "example", path: `${root}/example`, target: `${root}/example`, identity });
  const existing = installed("/late", "existing"), added = installed("/ready", "added");
  const ready = { path: "/ready", packages: new Map() };
  const pending = { path: "/late", packages: new Map(), initializing: true, unavailable: true };
  const baseline = { path: "/late", packages: new Map([["example", existing]]) };
  const publish = (next, previous, selected) => packageInventoryPublication(next, previous, selected, true, () => true, async () => {});
  const initial = publish([ready, baseline], [ready, pending], new Map());
  assert.deepEqual(initial.changed, [], "first discovery leaves in-flight completion intact");
  const concurrent = publish([{ ...ready, packages: new Map([["example", added]]) }, baseline], [ready, pending], new Map());
  assert.deepEqual(concurrent.changed, ["example"], "a real install in an observed library still invalidates completion");
  const updated = { ...baseline, packages: new Map([["example", installed("/late", "updated")]]) };
  assert.deepEqual(publish([ready, updated], [ready, baseline], initial.packages).changed, ["example"]);
});

test("late higher-priority discovery preserves the baseline of an already observed later library", () => {
  const { packageInventoryPublication } = loadSource("src/Language/packageInventory/inventory.ts");
  const item = { name: "existing", path: "/later/existing", target: "/later/existing", identity: "verified" };
  const later = { path: "/later", root: "/later", packages: new Map([[item.name, item]]) };
  const pending = { path: "/first", packages: new Map(), unavailable: true, initializing: true };
  const first = { path: "/first", root: "/first", packages: new Map() };
  const publication = packageInventoryPublication([first, later], [pending, later], new Map(), true,
    () => true, async () => publication);
  assert.ok(publication.packages.has("existing"));
  assert.deepEqual(publication.changed, [], "finishing discovery must not cancel completion for an unchanged installation");
});

test("an isolated library detects a post-discovery stall and recovers its retained inventory", async t => {
  const gate = new SharedArrayBuffer(4), flags = new Int32Array(gate);
  t.after(() => { Atomics.store(flags, 0, 3); Atomics.notify(flags, 0); });
  const f = fixture(t, { waitMs: stallDeadlineMs, createWorker(file, options) {
    return new Worker(`
      const fs = require('node:fs'), path = require('node:path'), {workerData} = require('node:worker_threads');
      const original = fs.lstatSync, gate = new Int32Array(workerData.gate);
      fs.lstatSync = function(file, ...args) {
        if (String(file) === path.join(workerData.library, 'slow', 'DESCRIPTION') && Atomics.load(gate, 0) === 1) {
          Atomics.store(gate, 0, 2);
          while (Atomics.load(gate, 0) === 2) Atomics.wait(gate, 0, 2);
        }
        return original.call(fs, file, ...args);
      };
      require(workerData.file);
    `, { eval: true, workerData: { ...options.workerData, file, gate } });
  } });
  const [slow] = f.libraries;
  const original = f.install(slow, "slow");
  f.inventory.setLibraryPaths([slow]);
  await until(() => {
    const library = f.inventory.libraries.find(row => row.path === slow);
    const slot = f.inventory.slots.get(slow);
    return f.inventory.packages.has("slow") && library && !library.initializing && !library.unavailable &&
      !library.suspended && slot?.active && !slot.exited && !slot.stopped && !slot.unresponsive &&
      !slot.observationPending && !slot.workPending && !slot.request &&
      !f.inventory.pending && !f.inventory.timer;
  }, "worker is available with a verified baseline and no pending observation before the stall");
  const verified = f.inventory.packages.get("slow").identity;
  const slot = f.inventory.slots.get(slow);
  const verifiedEpoch = slot.epoch;
  // Metadata inspection follows invalidation. Blocking a root identity check
  // can instead intercept watcher maintenance before any invalidation exists.
  Atomics.store(flags, 0, 1);
  fs.appendFileSync(path.join(original, "DESCRIPTION"), "Title: updated\n");
  await until(() => Atomics.load(flags, 0) === 2);
  await until(() => f.inventory.libraries[0].unavailable, "isolated stall is published");
  assert.ok(slot.epoch > verifiedEpoch, 'invalidation reached coordinator');
  assert.equal(!!f.inventory.libraries[0].unavailable, true);
  assert.equal(!!slot.unresponsive, true);

  assert.equal(f.inventory.packages.get('slow').identity, verified);
  assert.equal(f.workers.length, 1);
  const outstanding = slot.request;
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(slot.request, outstanding, "deadlines do not queue repeated filesystem checks");
  assert.equal(f.workers.length, 1);
  Atomics.store(flags, 0, 3); Atomics.notify(flags, 0);
  await until(() => f.inventory.packages.get("slow").identity !== verified, "deferred updates recover after validation returns");
});

test("a timed-out approval stays suspended until a fresh confirmation", async t => {
  const gate = new SharedArrayBuffer(4), flags = new Int32Array(gate);
  t.after(() => { Atomics.store(flags, 0, 3); Atomics.notify(flags, 0); });
  const f = fixture(t, { createWorker(file, options) {
    return new Worker(`
      const fs = require('node:fs'), {workerData} = require('node:worker_threads');
      const original = fs.realpathSync.native, gate = new Int32Array(workerData.gate);
      fs.realpathSync.native = function(file, ...args) {
        if (String(file) === workerData.library && Atomics.load(gate, 0) === 1) {
          Atomics.store(gate, 0, 2);
          while (Atomics.load(gate, 0) === 2) Atomics.wait(gate, 0, 2);
        }
        return original.call(fs.realpathSync, file, ...args);
      };
      require(workerData.file);
    `, { eval: true, workerData: { ...options.workerData, file, gate } });
  } });
  const [first, second] = f.libraries;
  f.install(first, "original"); f.install(second, "replacement");
  const alias = path.join(f.root, "alias");
  fs.symlinkSync(first, alias, process.platform === "win32" ? "junction" : "dir");
  f.inventory.setLibraryPaths([alias]);
  await until(() => f.inventory.packages.has("original"));
  fs.unlinkSync(alias); fs.symlinkSync(second, alias, process.platform === "win32" ? "junction" : "dir");
  await until(() => f.reviews.length && f.inventory.libraries[0].suspended);
  const review = f.reviews.at(-1);
  const { LibraryMonitoringNotices } = loadSource('src/Language/packageInventory/monitoring/libraryMonitoringNotice.ts');
  let followup = false, finishNotice, confirmations = 0;
  const notices = new LibraryMonitoringNotices(async (message, detail, actions) => {
    if (actions.includes('Trust and Resume')) {
      if (++confirmations === 1) Atomics.store(flags, 0, 1);
      return 'Trust and Resume';
    }
    if (detail?.includes('Monitoring remains suspended. Review the current location')) {
      followup = true;
      return await new Promise(resolve => { finishNotice = resolve; });
    }
    return 'Review New Location';
  });
  t.after(() => finishNotice?.('Stop Monitoring'));
  notices.enqueue(review);
  await until(() => followup, 'timeout notice shown');
  assert.equal(Atomics.load(flags, 0), 2);
  Atomics.store(flags, 0, 3); Atomics.notify(flags, 0);
  await until(() => !f.inventory.slots.get(alias).request, 'late preparation returns');
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(f.inventory.packages.has('replacement'), false);
  assert.ok(f.inventory.libraries[0].suspended);
  assert.ok(review.isCurrent());
  // The unanswered notice has not authorized resumption. A fresh decision can.
  finishNotice('Review New Location');
  await until(() => f.inventory.packages.has('replacement') && !f.inventory.libraries[0].suspended);
  assert.equal(confirmations, 2);

});

test("the default worker budget is shared across consoles and includes workers awaiting exit", async t => {
  const { EventEmitter } = require("node:events");
  const workers = [];
  const create = () => new PackageInventoryCoordinator(async () => {}, () => {}, () => {}, {
    createWorker() {
      const worker = new EventEmitter();
      worker.postMessage = () => {};
      worker.unref = () => {};
      worker.terminate = () => new Promise(() => {});
      workers.push(worker);
      return worker;
    },
  });
  const first = create(), second = create();
  t.after(() => { first.dispose(); second.dispose(); workers.forEach(worker => worker.emit("exit", 0)); });
  const limit = first.workerBudget.limit;
  const paths = Array.from({ length: limit + 2 }, (_, i) => `/budget-${i}`);
  first.setLibraryPaths(paths);
  second.setLibraryPaths(["/other-console"]);
  assert.equal(workers.length, limit);
  assert.deepEqual(first.paths, paths, "resource limits preserve the complete search order");
  first.dispose();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(workers.length, limit, "termination requests do not release reservations");
  workers[0].emit("exit", 0);
  await until(() => workers.length === limit + 1, "another console resumes on actual exit");
  assert.ok(second.slots.has("/other-console"));
  assert.equal(first.slots.size, limit - 1, "disposed consoles never resume deferred work");
});

test("budget deferral publishes unavailable roots and starts them when capacity returns", async t => {
  const { PackageInventoryWorkerBudget } = loadSource("src/Language/packageInventory/workers/workerBudget.ts");
  const budget = new PackageInventoryWorkerBudget(1);
  const f = fixture(t, { workerBudget: budget, waitMs: 1000 });
  const [first, second] = f.libraries;
  f.install(first, "first"); f.install(second, "second");
  f.inventory.setLibraryPaths(f.libraries);
  await until(() => f.inventory.packages.has("first"));
  assert.equal(f.workers.length, 1);
  assert.ok(f.inventory.libraries.find(row => row.path === second).unavailable);
  f.inventory.setLibraryPaths([second]);
  await until(() => f.inventory.packages.has("second") && !f.inventory.libraries[0].unavailable);
  assert.equal(f.workers.length, 2);
  assert.deepEqual(f.inventory.libraries.map(row => row.path), [second]);
});

test("a quiet runtime pause does not create an outstanding filesystem observation", async t => {
  const f = fixture(t, { waitMs: 1000 });
  const [first] = f.libraries;
  f.install(first, "existing");
  f.inventory.setLibraryPaths([first]);
  await until(() => f.inventory.packages.has("existing") && !f.inventory.pending && !f.inventory.timer);
  f.inventory.setRuntimeBusy(true);
  await new Promise(resolve => setTimeout(resolve, 1200));
  f.inventory.setRuntimeBusy(false);
  await new Promise(resolve => setTimeout(resolve, 1200));
  assert.ok(!f.inventory.libraries[0].unavailable);
  assert.ok(!f.logs.some(line => line.includes("deadline exceeded")), f.logs.join("\n"));
});

test("an ancestor notification detects a stalled identity check before inventory invalidation", async t => {
  const gate = new SharedArrayBuffer(4), flags = new Int32Array(gate);
  t.after(() => { Atomics.store(flags, 0, 3); Atomics.notify(flags, 0); });
  const f = fixture(t, { waitMs: stallDeadlineMs, createWorker(file, options) {
    return new Worker(`
      const fs = require('node:fs'), path = require('node:path'), {workerData, parentPort} = require('node:worker_threads');
      let ancestorEvent;
      const watch = fs.watch;
      fs.watch = function(file, options, callback) {
        if (String(file) === path.dirname(workerData.library)) ancestorEvent = callback;
        return watch.call(fs, file, options, callback);
      };
      parentPort.on('message', message => {
        if (message.type === 'testAncestorEvent') ancestorEvent('rename', path.basename(workerData.library));
      });
      const original = fs.lstatSync, gate = new Int32Array(workerData.gate);
      fs.lstatSync = function(file, ...args) {
        if (String(file) === workerData.library && file.endsWith('first') && Atomics.load(gate, 0) === 1) {
          Atomics.store(gate, 0, 2);
          while (Atomics.load(gate, 0) === 2) Atomics.wait(gate, 0, 2);
        }
        return original.call(fs, file, ...args);
      };
      require(workerData.file);
    `, { eval: true, workerData: { ...options.workerData, file, gate } });
  } });
  const [slow] = f.libraries;
  f.install(slow, "slow");
  f.inventory.setLibraryPaths([slow]);
  await until(() => f.inventory.packages.has("slow") && !f.inventory.pending && !f.inventory.timer);
  const verified = f.inventory.packages.get("slow").identity;
  Atomics.store(flags, 0, 1);
  f.workers[0].postMessage({ type: "testAncestorEvent" });
  await until(() => Atomics.load(flags, 0) === 2);
  await until(() => f.inventory.libraries[0].unavailable, "ancestor identity check deadline");
  const slot = f.inventory.slots.get(slow);
  assert.equal(!!f.inventory.libraries[0].unavailable, true);
  assert.equal(!!slot.unresponsive, true);
  assert.equal(f.inventory.packages.get('slow').identity, verified);
  assert.equal(f.workers.length, 1);
  const outstanding = slot.request;
  await new Promise(resolve => setTimeout(resolve, 500));
  assert.equal(slot.request, outstanding, "deadlines do not queue repeated filesystem checks");
  assert.equal(f.workers.length, 1);
  Atomics.store(flags, 0, 3); Atomics.notify(flags, 0);
  await until(() => !f.inventory.libraries[0].unavailable, "identity check returns and monitoring recovers");
  assert.equal(f.inventory.packages.get("slow").identity, verified);
});
