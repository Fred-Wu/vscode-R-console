const loadSource = require('./load-source.cjs');
const unix = loadSource('src/Runtime/sessions/sessionRegistryKey.ts');
const { WindowsHelper } = loadSource('src/Runtime/sessions/windowsHelper.ts');

async function read(binary, identity, stage) {
  const helper = new WindowsHelper(binary, 'attach');
  try { return await helper.request(0, 0, identity, stage, Date.now() + 3500); }
  finally { helper.dispose(); }
}

exports.readSessionRegistryKey = process.platform === 'win32'
  ? (identity, binary) => read(binary, identity, 3) : identity => unix.readSessionRegistryKey(identity);
exports.readSessionConnection = process.platform === 'win32'
  ? async (sessionId, binary, pid) => JSON.parse((await read(binary, { sessionId, pid }, 1)).toString())
  : (id, _binary, pid) => unix.readSessionConnection(id, pid);
