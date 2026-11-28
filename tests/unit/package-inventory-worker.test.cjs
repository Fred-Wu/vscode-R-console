const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Worker } = require("node:worker_threads");
const { test } = require("node:test");
const loadSource = require("../helpers/load-source.cjs");
const { PackageInventoryCoordinator } = loadSource("src/Language/packageInventoryCoordinator.ts");

async function until(check, description = "condition") {
  const deadline = Date.now() + 10000;
  while (!check()) {
    assert.ok(Date.now() < deadline, description);
    await new Promise(resolve => setTimeout(resolve, 20));
  }
}
function fixture(t, options = {}) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "rconsole-workers-")));
  const libraries = ["first", "second"].map(name => path.join(root, name));
  for (const library of libraries) fs.mkdirSync(library);
  const changes = [], logs = [], reviews = [], workers = [];
  const inventory = new PackageInventoryCoordinator(async change => {
    const verified = await change.revalidate();
    if (verified.isCurrent()) changes.push(verified);
  }, message => logs.push(message), review => reviews.push(review), {
    workerPath: path.resolve(__dirname, "../../dist/packageInventoryWorker.js"), waitMs: 150,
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

for (const operation of ["lstatSync", "watch"]) {
  test(`a blocked ${operation} keeps the extension thread and healthy library responsive`, async t => {
    const gate = new SharedArrayBuffer(4), flags = new Int32Array(gate);
    // Real synchronous worker call, not a delayed promise on the host thread.
    const f = fixture(t, { createWorker(file, options) {
      return new Worker(`
        const fs = require('node:fs'), { workerData } = require('node:worker_threads');
        const original = fs[workerData.operation];
        fs[workerData.operation] = function(file, ...args) {
          if (String(file) === workerData.library && file.endsWith('first')) {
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
    f.install(healthy, "healthy");
    f.inventory.setLibraryPaths([healthy, slow]);
    await until(() => Atomics.load(flags, 0) === 1, "synchronous operation started");
    await until(() => f.inventory.packages.has("healthy"), "healthy worker publishes");
    let ticks = 0;
    const timer = setInterval(() => ticks++, 5);
    try {
      f.install(healthy, "newPackage");
      await until(() => f.inventory.packages.has("newPackage"), "healthy worker updates while sibling is blocked");
      assert.ok(ticks > 5, "host event loop continues running");
      assert.equal(f.workers.length, 2, "retrying never creates extra workers");
      assert.ok(f.inventory.libraries.find(row => row.path === slow).unavailable);
    } finally { clearInterval(timer); Atomics.store(flags, 0, 2); Atomics.notify(flags, 0); }
    await until(() => f.inventory.libraries.some(row => row.path === slow && !row.unavailable), "blocked library recovers");
  });
}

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
  const f = fixture(t, { createWorker(file, options) {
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
  t.after(() => inventory.dispose());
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
    const f = fixture(t, { createWorker(file, options) {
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
    await until(() => f.inventory.packages.has("existingOne") && f.inventory.packages.has("basePackage"));
    assert.ok(initialLogs.some(line => line.includes(renv) && line.includes("inventory not yet available")),
      "an unfinished inventory is not an empty library");
    assert.ok(!initialLogs.some(line => line.includes(renv + " - 0 packages")));
    assert.ok(initialLogs.some(line => line.includes("1 observed installations; inventory incomplete")));
    assert.ok(f.logs.some(line => line.includes(renv + " - 2 packages")), "the final counts replace the preliminary listing");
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
