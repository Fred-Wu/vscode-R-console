const fs = require("node:fs");
const loadSource = require("./load-source.cjs");
const [file, gate] = process.argv.slice(2);
const { PersistentSessionRegistry } = loadSource("src/Runtime/sessions/persistentSessionRegistry.ts", { fs: {
  ...fs,
  promises: { ...fs.promises, async rename(from, to) {
    if (gate && to === file) {
      process.send({ type: "locked" });
      while (!fs.existsSync(gate)) await new Promise(resolve => setTimeout(resolve, 10));
    }
    return fs.promises.rename(from, to);
  } },
} });
const registry = new PersistentSessionRegistry(file, async () => Buffer.alloc(32, 7));
process.on("message", async message => {
  try {
    if (message.type === "load") {
      registry.retry();
      await registry.prepare();
      process.send({ type: "loaded" });
    } else if (message.type === "save") {
      const saved = await registry.save([message.record]);
      process.send({ type: "saved", saved });
    }
  } catch (error) { process.send({ type: "error", error: String(error) }); }
});
process.on("disconnect", () => { registry.dispose(); process.exit(); });
