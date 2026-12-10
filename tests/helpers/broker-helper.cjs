const { EventEmitter } = require('node:events');
const { PassThrough, Writable } = require('node:stream');
const loadSource = require('./load-source.cjs');

function frame(index, stage, value, pid = process.pid, failed = false) {
  const bytes = Buffer.isBuffer(value) ? value : Buffer.from(typeof value === 'string' ? value : JSON.stringify(value));
  const header = Buffer.alloc(16);
  header.writeUInt32LE(index); header.writeUInt32LE(bytes.length, 4); header.writeUInt32LE(pid, 8);
  header[12] = stage; header[13] = failed ? 1 : 0;
  return Buffer.concat([header, bytes]);
}

function fixture(respond, launchError = () => undefined) {
  const launches = [];
  const native = loadSource('src/Runtime/sessions/sessionFailure.ts', { child_process: {
    execFile() { throw new Error('Unexpected separate helper'); },
    spawn(executable, args, options) {
      const child = new EventEmitter(), chunks = [];
      Object.assign(child, { exitCode: null, signalCode: null, stdout: new PassThrough(),
        kill() { this.signalCode = 'SIGTERM'; this.emit('close', null); return true; },
      });
      child.stdin = new Writable({
        write(chunk, _encoding, callback) { chunks.push(Buffer.from(chunk)); callback(); },
        final(callback) {
          const input = Buffer.concat(chunks);
          queueMicrotask(async () => {
            if (child.exitCode !== null) { input.fill(0); chunks.forEach(chunk => chunk.fill(0)); return; }
            try { await respond({ args, input, child, send: bytes => child.stdout.write(bytes) }); }
            catch (error) { child.emit('error', error); }
            finally { input.fill(0); chunks.forEach(chunk => chunk.fill(0)); }
          });
          callback();
        },
      });
      launches.push({ executable, args, options, child });
      queueMicrotask(() => {
        const error = launchError();
        if (error) { child.exitCode = -1; child.emit('error', error); child.emit('close', -1); }
        else child.emit('spawn');
      });
      return child;
    },
  } });
  const broker = loadSource('src/Runtime/sessions/sessionBroker.ts', { './sessionFailure': native });
  return { native, broker, launches };
}

function close(child, code = 0) { child.exitCode = code; child.emit('close', code); }
module.exports = { fixture, frame, close };
