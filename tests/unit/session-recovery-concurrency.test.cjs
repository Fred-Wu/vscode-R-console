const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs'), path = require('node:path'), net = require('node:net'), os = require('node:os');
const {randomUUID} = require('node:crypto');
const {EventEmitter} = require('node:events');
const loadSource = require('../helpers/load-source.cjs');
const {session} = require('../helpers/persistent-session.cjs');
function launcher() {
  let blocked = true, calls = 0;
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts', {child_process:{
    execFile(file,args,options,callback) {
      calls++; const child = new EventEmitter();
      queueMicrotask(() => {
        if(!blocked) child.emit('spawn');
        const error = blocked ? Object.assign(new Error('denied'),{code:'EACCES'}) : null;
        callback(error,Buffer.alloc(0),Buffer.alloc(0));
        if(error) child.emit('error',error);
      }); return child;
    }
  }});
  return {native, recover(){blocked=false;}, calls:()=>calls};
}

test('successful explicit discovery retry should clear the launch failure with multiple candidates', async () => {
  const l=launcher(), helper='/host', ids=[randomUUID(),randomUUID()];
  await assert.rejects(l.native.execNativeHost(helper,[],'discovery',4096));
  const {RuntimeSessionReconnectStore} = loadSource('src/Runtime/sessions/sessionReconnectStore.ts',{
    './sessionFailure':l.native,
    fs:{promises:{readdir:async()=>ids.map(id=>'r-console-key-'+id)}},
    './sessionRegistryKey':{
      SessionScopeUnavailableError:class extends Error{}, SessionForeignUserError:class extends Error{},
      readSessionConnection:async id=>{await l.native.execNativeHost(helper,[],'discovery',4096); return {sessionId:id,pid:process.pid,port:12345,protocolVersion:4};},
      exchangeSessionRecord:async identity=>({terminal:{runtime:identity}})
    }
  },{'process.platform':'"win32"'});
  const store=new RuntimeSessionReconnectStore(helper); l.recover();
  const result=await l.native.retryNativeHost(helper,()=>store.load('a'.repeat(64)));
  assert.equal(result.complete,true);
  assert.equal(result.records.length, 2);
  assert.equal(result.failure, undefined);
});

for (const fault of ['disconnect', 'timeout', 'invalid identity']) test(`Unix registration handles an actual broker ${fault}`, {skip: process.platform === 'win32'}, async t=>{
  const native=loadSource('src/Runtime/sessions/sessionFailure.ts');
  // macOS runner TMPDIR paths can exceed the Unix socket path limit on Node 24.
  const dir = fs.realpathSync.native(fs.mkdtempSync('/tmp/rck-'));
  t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const cp = require('node:child_process');
  const keys = loadSource('src/Runtime/sessions/sessionRegistryKey.ts', {
    './sessionFailure': native, child_process: { ...cp, execFileSync: () => dir },
  }, { 'process.platform': '"darwin"' });
  const info={sessionId:randomUUID(),pid:process.pid,port:12345,protocolVersion:4};
  const endpoint=keys.sessionRegistryKeyEndpoints(info)[0];
  fs.mkdirSync(path.dirname(endpoint),{recursive:true,mode:0o700});
  let connections=0;
  const server=net.createServer(socket=>{
    const attempt=++connections;socket.on('error',()=>{});
    socket.once('data',()=>{
      if (attempt === 1 && fault === 'disconnect') { socket.destroy(); return; }
      if (attempt === 1 && fault === 'timeout') return;
      const reply=Buffer.alloc(13);reply.write(fault === 'invalid identity' ? 'BAD!' : 'RCP3');reply.writeUInt32LE(process.pid,4);socket.end(reply);
    });
  });
  await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(endpoint,resolve);});fs.chmodSync(endpoint,0o600);
  t.after(()=>new Promise(resolve=>server.close(resolve)));
  const {PersistentSessionStorage}=loadSource('src/Runtime/sessions/persistentSessionRegistry.ts',{'./sessionFailure':native});
  const store={save:async(identity,scope,record)=>keys.exchangeSessionRecord(identity,scope,record)};
  const registry=new PersistentSessionStorage(path.join(dir,'registry.json'),undefined,undefined,'/host',store);t.after(()=>registry.dispose());
  const {RustSidecarRuntimeBackend}=loadSource('src/Runtime/backend/runtimeBackend.ts',{'../sessions/sessionFailure':native,'../sessions/sessionRegistryKey':{...keys,readSessionConnection:async()=>info}});
  const backend=new RustSidecarRuntimeBackend('/host'),handle=backend.reconnect(info),state=backend.sessionStates.get(handle);
  state.attachGeneration=1;state.startup=Promise.resolve({persistent:true,runtime:info});state.registerRuntime=runtime=>registry.registerRuntime(runtime,session().terminal.options);
  backend.connectSocket=async()=>({destroy(){}});backend.waitForRuntimeState=async socket=>socket;
  let failure;try{await backend.connectSocketWithRetry(state,1);}catch(e){failure=e;}
  if (fault === 'invalid identity') { assert.ok(failure); assert.equal(connections, 1); }
  else { assert.equal(failure, undefined); assert.equal(connections, 2); }
});

test('first discovery should coordinate launch availability instead of starting four denied processes',async()=>{
  const l=launcher(), ids=Array.from({length:4},()=>randomUUID()), helper='/host';
  const {RuntimeSessionReconnectStore}=loadSource('src/Runtime/sessions/sessionReconnectStore.ts',{
    './sessionFailure':l.native,fs:{promises:{readdir:async()=>ids.map(id=>'r-console-key-'+id)}},
    './sessionRegistryKey':{SessionScopeUnavailableError:class extends Error{}, SessionForeignUserError:class extends Error{},
      readSessionConnection:async()=>{await l.native.execNativeHost(helper,[],'discovery',4096);},exchangeSessionRecord:async()=>{}}
  },{'process.platform':'"win32"'});
  await new RuntimeSessionReconnectStore(helper).load('a'.repeat(64));
  assert.equal(l.calls(),1);
});

test('registration failure must expire after its unregistered runtime exits',async t=>{
  const {spawn}=require('node:child_process'),{once}=require('node:events');
  const child=spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});await once(child,'spawn');t.after(()=>child.kill());
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pr123-stale-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const {PersistentSessionStorage}=loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  const registry=new PersistentSessionStorage(path.join(dir,'registry.json'),undefined,undefined,undefined,{
    load:async()=>({records:[],complete:true}),save:async()=>{throw new Error('registration refused');}
  });t.after(()=>registry.dispose());
  const record=session({pid:child.pid});await assert.rejects(registry.registerRuntime(record.terminal.runtime,record.terminal.options));
  const exited=once(child,'exit');child.kill();await exited;
  await registry.discover();await registry.save([]);
  assert.equal(registry.failure,undefined);
});

test('a registration budget exhaustion should not notify once per queued session per heartbeat',async t=>{
  const dir=fs.mkdtempSync(path.join(os.tmpdir(),'pr123-budget-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
  const {PersistentSessionStorage}=loadSource('src/Runtime/sessions/persistentSessionRegistry.ts');
  let now=Date.now();const originalNow=Date.now;Date.now=()=>now;t.after(()=>Date.now=originalNow);
  let slow = true;
  const messages=[];const registry=new PersistentSessionStorage(path.join(dir,'registry.json'),async () => Buffer.alloc(32, 7),m=>messages.push(m),undefined,{
    save:async()=>{if (slow) now+=6000;}
  });t.after(()=>registry.dispose());
  const records=Array.from({length:6},()=>session());
  await registry.save(records); await registry.save(records);
  assert.equal(messages.length,1, JSON.stringify(messages));
  slow = false; await registry.save(records);
  slow = true; await registry.save(Array.from({length:6},()=>session()));
  assert.equal(messages.length,2, "a resolved budget failure may be reported if it occurs again");
});

test('an unrelated inaccessible Windows candidate must not freeze discovery of later healthy sessions',async()=>{
  const native=loadSource('src/Runtime/sessions/sessionFailure.ts');
  const ids=[randomUUID(),randomUUID()];let scans=0;
  const {RuntimeSessionReconnectStore}=loadSource('src/Runtime/sessions/sessionReconnectStore.ts',{
    './sessionFailure':native,fs:{promises:{readdir:async()=>{scans++;return ids.map(id=>'r-console-key-'+id);}}},
    './sessionRegistryKey':{SessionScopeUnavailableError:class extends Error{}, SessionForeignUserError:class extends Error{},
      readSessionConnection:async id=>{if(id===ids[0])throw new native.SessionFailure('discovery','helper',undefined,1);return {sessionId:id,pid:process.pid,port:12345,protocolVersion:4};},
      exchangeSessionRecord:async identity=>({terminal:{runtime:identity}})}
  },{'process.platform':'"win32"'});
  const store=new RuntimeSessionReconnectStore('/host');const first=await store.load('a'.repeat(64));
  ids.push(randomUUID());const second=await store.load('a'.repeat(64));
  assert.equal(second.records.length,2);
  assert.equal(second.complete, false, "an unverified access denial must remain visible");
  assert.equal(scans, 2);
});

test('concurrent runtime starts share one denied OS launch', async t => {
  const cp = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let launches = 0;
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts', { child_process: {
    ...cp, spawn(...args) { launches++; return cp.spawn(...args); },
  } });
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', { '../sessions/sessionFailure': native });
  const backend = new RustSidecarRuntimeBackend(path.join(dir, 'missing-host'));
  const handles = Array.from({ length: 4 }, () => backend.start([], {}));
  t.after(() => handles.forEach(handle => backend.close(handle)));
  const errors = await Promise.all(handles.map(handle => new Promise(resolve => backend.attach(handle, { onError: resolve }))));
  assert.equal(launches, 1);
  assert.ok(errors.every(error => error === errors[0] && error.stage === 'launch'));
});

test('closing a runtime queued behind another launch cancels its process creation', async () => {
  let finish, spawns = 0;
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts', { child_process: {
    execFile(_file, _args, _options, callback) {
      const child = new EventEmitter();
      finish = () => { child.emit('spawn'); callback(null, Buffer.alloc(0), Buffer.alloc(0)); };
      return child;
    },
    spawn() { spawns++; throw new Error('cancelled startup must not spawn'); },
  } });
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', { '../sessions/sessionFailure': native });
  const first = native.execNativeHost('/host', [], 'discovery', 4096);
  const backend = new RustSidecarRuntimeBackend('/host'), handle = backend.start([], {});
  backend.close(handle); finish(); await first;
  await assert.rejects(backend.sessionStates.get(handle).startup, /cancelled/);
  assert.equal(spawns, 0);
  assert.equal(backend.isAlive(handle), false);
});

test('a positively identified foreign-user broker is excluded without weakening authentication failures', async () => {
  const keys = loadSource('src/Runtime/sessions/sessionRegistryKey.ts');
  const ids = [randomUUID(), randomUUID()];
  const { RuntimeSessionReconnectStore } = loadSource('src/Runtime/sessions/sessionReconnectStore.ts', {
    fs: { promises: { readdir: async () => ids.map(id => 'r-console-key-' + id) } },
    './sessionRegistryKey': { ...keys,
      readSessionConnection: async id => {
        if (id === ids[0]) throw new keys.SessionForeignUserError('foreign user');
        return { sessionId: id, pid: process.pid, port: 12345, protocolVersion: 4 };
      },
      exchangeSessionRecord: async identity => ({ terminal: { runtime: identity } }),
    },
  }, { 'process.platform': '"win32"' });
  const result = await new RuntimeSessionReconnectStore('/host').load('a'.repeat(64));
  assert.equal(result.complete, true);
  assert.equal(result.records.length, 1);
});

test('temporary replay-key failures recover and deduplicate notifications across timer retries', async t => {
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts');
  const { PersistentSessionRegistry } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', { './sessionFailure': native });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-key-retry-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const messages = []; let blocked = false, now = Date.now();
  const originalNow = Date.now; Date.now = () => now; t.after(() => { Date.now = originalNow; });
  const registry = new PersistentSessionRegistry(path.join(dir, 'registry.json'), async () => {
    if (blocked) throw new native.SessionFailure('key', 'timeout');
    return Buffer.alloc(32, 7);
  }, message => messages.push(message));
  t.after(() => registry.dispose());
  const entry = session(); await registry.prepare(); assert.equal(await registry.save([entry]), true);
  blocked = true;
  for (let attempt = 0; attempt < 3; attempt++) {
    now += 5001; assert.equal(await registry.save([entry]), false);
  }
  assert.equal(messages.length, 1);
  blocked = false; now += 5001;
  assert.equal(await registry.save([entry]), true);
  assert.deepEqual(await registry.load(entry.terminal.runtime), [entry]);
  blocked = true; now += 5001; await registry.save([entry]);
  assert.equal(messages.length, 2, 'a later failure is a new notification after recovery');
});

for (const operation of ['load', 'save']) for (const retryable of [false, true]) {
  test(`${operation} respects broker authentication retryable=${retryable}`, async t => {
    const authentication = loadSource('src/Runtime/backend/backendAuthentication.ts');
    const { PersistentSessionRegistry } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
      '../backend/backendAuthentication': authentication,
    });
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-auth-retry-'));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, 'registry.json'), messages = [];
    let blocked = false, requests = 0, now = Date.now();
    const clock = Date.now; Date.now = () => now; t.after(() => { Date.now = clock; });
    const registry = new PersistentSessionRegistry(file, async () => {
      requests++;
      if (blocked) throw new authentication.BackendAuthenticationError('broker rejection', retryable);
      return Buffer.alloc(32, 7);
    }, message => messages.push(message));
    t.after(() => registry.dispose());
    const entry = session(); await registry.prepare(); await registry.save([entry]);
    const ciphertext = fs.readFileSync(file, 'utf8');
    blocked = true; requests = 0;
    if (operation === 'load') assert.deepEqual(await registry.load(entry.terminal.runtime), []);
    else assert.equal(await registry.save([entry]), false);
    for (let attempt = 0; attempt < 3; attempt++) {
      now += 5001;
      assert.equal(await registry.save([entry]), false);
    }
    assert.equal(requests, retryable ? 4 : 1, 'permanent rejection must stop automatic key requests');
    assert.equal(messages.length, 1, 'report the unresolved failure once');
    assert.equal(fs.readFileSync(file, 'utf8'), ciphertext);
    blocked = false; now += 5001;
    if (!retryable) {
      assert.deepEqual(await registry.load(entry.terminal.runtime), [], 'a reload also respects the permanent rejection');
      assert.equal(await registry.save([entry]), false);
      assert.equal(requests, 1);
      registry.retry();
    }
    entry.terminal.ui.replay.lines = ['current output'];
    assert.equal(await registry.save([entry]), true);
    assert.deepEqual(await registry.load(entry.terminal.runtime), [entry]);
  });
}

for (const discovered of [false, true]) test(`paused replay keys avoid unchanged registry writes (discovered=${discovered})`, async t => {
  const authentication = loadSource('src/Runtime/backend/backendAuthentication.ts');
  const cp = require('node:child_process');
  let launches = 0, writes = 0;
  const { PersistentSessionRegistry } = loadSource('src/Runtime/sessions/persistentSessionRegistry.ts', {
    '../backend/backendAuthentication': authentication,
    child_process: { ...cp, spawn(...args) { launches++; return cp.spawn(...args); } },
    fs: { ...fs, promises: { ...fs.promises, async writeFile(...args) { writes++; return fs.promises.writeFile(...args); } } },
  });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-paused-write-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'registry.json'), entry = session(), healthy = session();
  let blocked = false, requests = 0;
  const registry = new PersistentSessionRegistry(file, async identity => {
    if (identity.sessionId === entry.terminal.runtime.sessionId) {
      requests++;
      if (blocked) throw new authentication.BackendAuthenticationError('broker rejection');
    }
    return Buffer.alloc(32, 7);
  });
  t.after(() => registry.dispose());
  await registry.prepare(); await registry.save([entry]);
  const ciphertext = fs.readFileSync(file, 'utf8');
  blocked = true; requests = 0;
  if (!discovered) await registry.load(entry.terminal.runtime);
  launches = 0; writes = 0;
  const records = discovered ? [entry] : [];
  for (let attempt = 0; attempt < 3; attempt++) await registry.save(records);
  assert.equal(launches, 0, 'unchanged replay needs no native lock helper');
  assert.equal(writes, 0);
  assert.equal(requests, 1);
  assert.equal(fs.readFileSync(file, 'utf8'), ciphertext);
  fs.writeFileSync(file, ciphertext + '\n');
  assert.equal(await registry.save(records), false, 'even a no-op detects intervening writers');
  assert.equal(registry.failure?.stage, 'changed');
  assert.equal(launches, 0);
  assert.equal(fs.readFileSync(file, 'utf8'), ciphertext + '\n');
  registry.retry(); await registry.prepare();
  await registry.save([...records, healthy]);
  assert.equal(writes, 1, 'healthy sessions still save beside the paused record');
  const rows = JSON.parse(fs.readFileSync(file)).sessions;
  assert.deepEqual(rows.find(row => row.sessionId === entry.terminal.runtime.sessionId), JSON.parse(ciphertext).sessions[0]);
  assert.ok(rows.some(row => row.sessionId === healthy.terminal.runtime.sessionId));
  // No-op saves still detect intervening writers before any later replacement.
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8') + '\n');
  assert.equal(await registry.save(records), false);
  assert.equal(registry.failure?.stage, 'changed');
  assert.ok(fs.readFileSync(file, 'utf8').endsWith('\n'));
});
