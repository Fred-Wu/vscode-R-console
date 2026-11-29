const { buildSync } = require("esbuild");
const Module = require("node:module");
const path = require("node:path");

// Bundle in memory so Node can test TS without VS Code or generated test files.
module.exports = function loadSource(source, mocks = {}, define = {}, expose = []) {
  const filename = path.resolve(__dirname, "../..", source);
  const { outputFiles } = buildSync({
    ...(expose.length ? { stdin: { contents: require("node:fs").readFileSync(filename, "utf8") + `\nexport { ${expose.join(", ")} };`, resolveDir: path.dirname(filename), sourcefile: filename, loader: "ts" } } : { entryPoints: [filename] }),
    bundle: true,
    platform: "node",
    format: "cjs",
    external: ["vscode", ...Object.keys(mocks)],
    write: false,
    define,
  });
  const loaded = new Module(filename, module);
  loaded.filename = filename;
  loaded.paths = Module._nodeModulePaths(path.dirname(filename));
  const originalRequire = loaded.require.bind(loaded);
  loaded.require = (id) => Object.hasOwn(mocks, id) ? mocks[id] : originalRequire(id);
  loaded._compile(outputFiles[0].text, filename);
  return loaded.exports;
};
