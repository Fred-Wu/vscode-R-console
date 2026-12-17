const fs = require("node:fs");
const path = require("node:path");
const { buffer } = require("node:stream/consumers");
const { crc32 } = require("node:zlib");
const yauzl = require("yauzl");
const { getPackageTargetInfo } = require("./sidecar-targets");

// The workflow verifies the VSIX before extraction and the candidate before staging.
async function extractSidecar(vsix, target) {
  const { executable } = getPackageTargetInfo(target);
  const manifest = "extension.vsixmanifest";
  const runtime = `extension/bundled/bin/${executable}`;
  const archive = await yauzl.openPromise(vsix, { autoClose: false, strictFileNames: true });
  try {
    const entries = new Map();
    for await (const entry of archive.eachEntry()) {
      if (entry.fileName !== manifest && entry.fileName !== runtime) continue;
      if (entries.has(entry.fileName)) throw new Error(`Duplicate VSIX entry: ${entry.fileName}`);
      entries.set(entry.fileName, entry);
    }
    async function read(name) {
      const entry = entries.get(name);
      if (!entry || !entry.uncompressedSize) throw new Error(`Missing or empty VSIX entry: ${name}`);
      const bytes = await buffer(await archive.openReadStreamPromise(entry));
      if (crc32(bytes) !== entry.crc32) throw new Error(`Invalid VSIX entry checksum: ${name}`);
      return bytes;
    }
    if (!(await read(manifest)).includes(`TargetPlatform="${target}"`)) {
      throw new Error(`Previous VSIX does not target ${target}.`);
    }
    fs.writeFileSync(path.join(path.dirname(vsix), executable), await read(runtime), { flag: "wx" });
    process.stdout.write(executable);
  } finally {
    archive.close();
  }
}

extractSidecar(process.argv[2], process.argv[3]).catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
