const assert = require('node:assert/strict');
const {test} = require('node:test');
const fs = require('node:fs'), path = require('node:path'), net = require('node:net'), os = require('node:os');
const {randomUUID} = require('node:crypto');
const {EventEmitter} = require('node:events');
const loadSource = require('../helpers/load-source.cjs');
const {session} = require('../helpers/persistent-session.cjs');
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
  await registry.discover();
  assert.equal(registry.failure,undefined);
});

test('concurrent runtime starts share one denied OS launch', async t => {
  const cp = require('node:child_process');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'r-console-launch-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  let launches = 0;
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts', { child_process: {
    ...cp, spawn() {
      launches++;
      const child = Object.assign(new EventEmitter(), { unref() {} });
      queueMicrotask(() => child.emit('error', Object.assign(new Error('missing host'), { code: 'ENOENT' })));
      return child;
    },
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
    spawn(_file, args) {
      if (args[0] !== 'discovery') { spawns++; throw new Error('cancelled startup must not spawn'); }
      const child = new EventEmitter();
      finish = () => child.emit('spawn');
      return child;
    },
  } });
  const { RustSidecarRuntimeBackend } = loadSource('src/Runtime/backend/runtimeBackend.ts', { '../sessions/sessionFailure': native });
  const first = new Promise(resolve => native.spawnNativeHost('/host', ['discovery'], {}, 'discovery').once('spawn', resolve));
  const backend = new RustSidecarRuntimeBackend('/host'), handle = backend.start([], {});
  backend.close(handle); finish(); await first;
  await assert.rejects(backend.sessionStates.get(handle).startup, /cancelled/);
  assert.equal(spawns, 0);
  assert.equal(backend.isAlive(handle), false);
});
