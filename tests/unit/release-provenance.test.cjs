const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { pipeline } = require("node:stream/promises");
const { test } = require("node:test");
const vm = require("node:vm");
const { ZipFile } = require("yazl");
// Mocha, used by @vscode/test-cli, supplies the YAML parser.
const yaml = require("js-yaml");

const root = path.resolve(__dirname, "../..");
// Match Actions' Windows bash shell, avoiding the unrelated WSL launcher.
const bash = process.platform === "win32"
  ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git/bin/bash.exe")
  : "bash";
const workflow = yaml.load(fs.readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8"));
const development = yaml.load(fs.readFileSync(path.join(root, ".github/workflows/development-release.yml"), "utf8"));
const publication = yaml.load(fs.readFileSync(path.join(root, ".github/workflows/publish-development.yml"), "utf8"));
const job = workflow.jobs.package;
const step = (name) => job.steps.find((entry) => entry.name === name);

test("development release notes use the first nonempty section regardless of its heading", () => {
  const extraction = publication.jobs.publish.steps.find(entry => entry.name === "Extract development release notes");
  const source = /node <<'NODE'\r?\n([\s\S]*?)\r?\nNODE/.exec(extraction.run)?.[1];
  assert.ok(source, "execute the extraction code used by CI");
  for (const [changelog, expected] of [
    ["# Changelog\n\n## [Unreleased]\n\nNew replay saving.\n\n## [0.6.1] - 2026-12-06\n\nPrevious release.\n", "New replay saving.\n"],
    ["## [Unreleased]\n\n## [0.6.1] - 2026-12-06\n\nPrevious release.\n", "Previous release.\n"],
    ["## Unreleased\n\nNew replay saving.\n", "New replay saving.\n"],
    ["## unreleased\n\nNew replay saving.\n", "New replay saving.\n"],
    ["## v0.6.1.9000\n\nDevelopment changes.\n\n## [Unreleased]\n\nOther notes.\n", "Development changes.\n"],
    ["## [0.6.1.9000]\n\nDevelopment changes.\n", "Development changes.\n"],
    ["## Next build\n\n\n## Preview\n\nPreview changes.\n", "Preview changes.\n"],
    ["## [0.6.1] - 2026-12-06\r\n\r\nPrevious release.\r\n", "Previous release.\n"],
    ["# Changelog\n\n## [Unreleased]\n", "Development build from main.\n"],
  ]) {
    let written;
    vm.runInNewContext(source, { require: name => {
      assert.equal(name, "node:fs");
      return {
        readFileSync(file) { assert.equal(file, "CHANGELOG.md"); return changelog; },
        writeFileSync(file, contents) { assert.equal(file, "development-release-notes.md"); written = contents; },
      };
    } });
    assert.equal(written, expected);
  }
});

// These workflow conditions use operators shared with JavaScript. actionlint
// separately validates the GitHub Actions expression syntax.
function evaluate(expression, context) {
  return vm.runInNewContext(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, "")
    .replaceAll("steps.restore-sidecar.outputs.restored", "restored"), {
    startsWith: (value, prefix) => value.startsWith(prefix), ...context,
  });
}

test("development builds isolate reruns and publish only after successful builds", () => {
  const ci = yaml.load(fs.readFileSync(path.join(root, ".github/workflows/ci.yml"), "utf8"));
  const runtime = yaml.load(fs.readFileSync(path.join(root, ".github/workflows/build-sidecar.yml"), "utf8"));
  const group = (expression, event_name, run_id, run_attempt) => expression.replace(/\$\{\{(.*?)\}\}/g,
    (_, value) => vm.runInNewContext(value, {
      github: { workflow: "Development VSIX", ref: "refs/heads/main", event_name, run_id, run_attempt },
      format: (template, argument) => template.replace("{0}", argument),
    }));
  assert.deepEqual(development.on.push.branches, ["main"]);
  assert.ok(Object.hasOwn(development.on, "workflow_dispatch"));
  assert.ok(!Object.hasOwn(workflow.on, "workflow_dispatch"));
  assert.deepEqual(workflow.on.push.tags, ["v*"]);
  assert.equal(development.jobs.build.uses, "./.github/workflows/release.yml");
  assert.equal(workflow.jobs.package.needs, "test");
  assert.equal(development.jobs.publish.needs, "build");
  assert.equal(development.jobs.publish.if, undefined);
  assert.equal(development.jobs.publish.uses, "./.github/workflows/publish-development.yml");
  assert.equal(development.jobs.build.concurrency["cancel-in-progress"], true);
  assert.equal(publication.jobs.publish.concurrency["cancel-in-progress"], false);
  assert.equal(publication.jobs.publish.concurrency.queue, "max");
  assert.notEqual(publication.jobs.publish.concurrency.group, development.jobs.build.concurrency.group);
  const buildGroup = development.jobs.build.concurrency.group;
  assert.equal(group(buildGroup, "push", 1, 1), group(buildGroup, "workflow_dispatch", 2, 1));
  for (const expression of [buildGroup, ci.concurrency.group, runtime.concurrency.group]) {
    for (const event of ["push", "workflow_dispatch", "pull_request"]) {
      assert.equal(group(expression, event, 1, 1), group(expression, event, 2, 1));
      assert.notEqual(group(expression, event, 1, 2), group(expression, event, 2, 1));
      assert.notEqual(group(expression, event, 1, 2), group(expression, event, 2, 2));
    }
  }
  for (const event_name of ["push", "workflow_dispatch"]) {
    for (const ref of ["refs/heads/main", "refs/heads/dev", "refs/tags/v0.6.1"]) {
      const context = { github: { event_name, ref } };
      assert.equal(evaluate(development.jobs.build.if, context), ref === "refs/heads/main");
      for (const name of ["publish-marketplace", "publish-open-vsx"]) {
        assert.equal(evaluate(workflow.jobs[name].if, context), event_name === "push" && ref === "refs/tags/v0.6.1");
      }
    }
  }
});

test("development publication requires all six VSIX packages before replacing the release", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-artifacts-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const artifacts = path.join(directory, "release-artifacts");
  fs.mkdirSync(artifacts);
  const metadata = { name: "vsc-r-console", version: "0.6.1" };
  fs.writeFileSync(path.join(directory, "package.json"), JSON.stringify(metadata));
  const packages = job.strategy.matrix.include.map(({ target }) => `${metadata.name}-${metadata.version}-${target}.vsix`);
  for (const file of packages) fs.writeFileSync(path.join(artifacts, file), "VSIX fixture");
  const steps = publication.jobs.publish.steps;
  const validation = steps.find(entry => entry.name === "Validate VSIX packages");
  const names = steps.map(entry => entry.name);
  assert.ok(names.indexOf(validation.name) > names.indexOf("Download VSIX artifacts"));
  assert.ok(names.indexOf(validation.name) < names.indexOf("Generate checksums"));
  assert.ok(names.indexOf(validation.name) < names.indexOf("Replace development release"));
  const run = () => spawnSync(bash, ["-e", "-o", "pipefail", "-c", validation.run], {
    cwd: directory, encoding: "utf8",
  });
  assert.equal(run().status, 0);
  for (const file of packages) {
    const filePath = path.join(artifacts, file);
    fs.unlinkSync(filePath);
    assert.notEqual(run().status, 0, `Missing ${file} must stop publication`);
    fs.writeFileSync(filePath, "");
    assert.notEqual(run().status, 0, `Empty ${file} must stop publication`);
    fs.writeFileSync(filePath, "VSIX fixture");
  }
  const extra = path.join(artifacts, "vsc-r-console-0.6.0-linux-x64.vsix");
  fs.writeFileSync(extra, "Unexpected package");
  assert.notEqual(run().status, 0);
  fs.unlinkSync(extra);
  const missing = path.join(artifacts, packages[0]);
  fs.unlinkSync(missing);
  fs.writeFileSync(extra, "Wrong version, still six files");
  assert.notEqual(run().status, 0);
});

test("development publication checks the live tag and allows documentation-only main updates", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-publication-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  const repository = path.join(directory, "checkout");
  const remote = path.join(directory, "origin.git");
  const git = (...args) => {
    const result = spawnSync("git", args, { cwd: fs.existsSync(repository) ? repository : directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  git("init", "--bare", remote);
  git("clone", remote, repository);
  git("config", "user.name", "Publication test");
  git("config", "user.email", "publication@example.invalid");
  git("checkout", "-b", "main");
  git("commit", "--allow-empty", "-m", "First build");
  const first = git("rev-parse", "HEAD");
  git("commit", "--allow-empty", "-m", "Second build");
  const second = git("rev-parse", "HEAD");
  fs.writeFileSync(path.join(repository, "README.md"), "Documentation update\n");
  git("add", "README.md");
  git("commit", "-m", "Documentation only");
  git("push", "origin", "main");

  const steps = publication.jobs.publish.steps;
  const check = steps.find(entry => entry.id === "publication");
  assert.equal(steps[0].with["fetch-depth"], 0);
  for (const entry of steps.slice(steps.indexOf(check) + 1)) {
    assert.equal(entry.if, "steps.publication.outputs.publish == 'true'");
  }
  const output = path.join(directory, "output");
  const run = (sha, expected) => {
    fs.writeFileSync(output, "");
    const result = spawnSync(bash, ["-e", "-o", "pipefail", "-c", check.run], {
      cwd: repository, encoding: "utf8",
      env: { ...process.env, GITHUB_SHA: sha, GITHUB_OUTPUT: output },
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(fs.readFileSync(output, "utf8").trim(), `publish=${expected}`);
  };
  run(first, true);
  git("tag", "development", first);
  git("push", "origin", "development");
  run(second, true);
  git("tag", "--force", "development", second);
  git("push", "--force", "origin", "development");
  git("tag", "--force", "development", first);
  run(first, false);
  run(second, true);
  git("remote", "set-url", "origin", path.join(directory, "missing.git"));
  fs.writeFileSync(output, "");
  const failure = spawnSync(bash, ["-e", "-o", "pipefail", "-c", check.run], {
    cwd: repository, env: { ...process.env, GITHUB_SHA: second, GITHUB_OUTPUT: output },
  });
  assert.notEqual(failure.status, 0);
  assert.equal(fs.readFileSync(output, "utf8"), "");
});

test("attestation follows every existing publication path and preserves runtime provenance on reuse", () => {
  for (const event_name of ["push", "workflow_dispatch"]) {
    for (const ref of ["refs/heads/main", "refs/heads/dev", "refs/heads/feature", "refs/tags/v0.6.1"]) {
      for (const restored of ["true", "false"]) {
        const context = {
          github: { event_name, ref }, restored,
        };
        const developmentRelease = evaluate(development.jobs.build.if, context);
        const publishes = developmentRelease || Object.entries(workflow.jobs)
          .filter(([name]) => name === "publish" || name.startsWith("publish-"))
          .some(([, publish]) => evaluate(publish.if, context));
        context.env = { ATTEST_ARTIFACTS: String(evaluate(job.env.ATTEST_ARTIFACTS, context)) };
        const label = `${event_name} ${ref} restored=${restored}`;
        assert.equal(evaluate(step("Attest VSIX build provenance").if, context), publishes, label);
        assert.equal(evaluate(step("Attest sidecar build provenance").if, context), publishes && restored === "false", label);
      }
    }
  }
  const names = job.steps.map((entry) => entry.name);
  assert.equal(step("Install dependencies").run, "npm ci --ignore-scripts");
  assert.ok(names.indexOf("Install dependencies") < names.indexOf("Restore sidecar from previous release"));
  assert.ok(names.indexOf("Restore sidecar from previous release") < names.indexOf("Package extension"));
  assert.ok(names.indexOf("Verify bundled sidecar") < names.indexOf("Attest sidecar build provenance"));
  assert.ok(names.indexOf("Package extension") < names.indexOf("Attest VSIX build provenance"));
  assert.ok(names.indexOf("Attest VSIX build provenance") < names.indexOf("Upload VSIX"));
});

test("runtime and PR validation workflows do not request signing permissions or attest artifacts", () => {
  for (const name of ["build-sidecar.yml", "ci.yml"]) {
    const validation = yaml.load(fs.readFileSync(path.join(root, ".github/workflows", name), "utf8"));
    for (const entry of [validation, ...Object.values(validation.jobs)]) {
      assert.notEqual(entry.permissions?.["id-token"], "write");
      assert.notEqual(entry.permissions?.attestations, "write");
      assert.ok(!(entry.steps ?? []).some((item) => item.uses?.startsWith("actions/attest")));
    }
  }
});

test("all six targets build fresh when the runtime version changes", (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-baseline-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.mkdirSync(path.join(directory, "sidecar/pty-host"), { recursive: true });
  const versions = require("../../sidecar/pty-host/runtime-versions.json");
  fs.writeFileSync(path.join(directory, "sidecar/pty-host/runtime-versions.json"), JSON.stringify(versions));
  const previous = Object.fromEntries(Object.keys(versions).map((target) => [target, "0.0.0"]));
  const script = `
    git() {
      case "$1" in
        fetch) return 0 ;;
        rev-parse) echo 0123456789abcdef0123456789abcdef01234567 ;;
        show) printf '%s' "$PREVIOUS_VERSIONS" ;;
        *) echo "Unexpected reuse command: git $*" >&2; return 90 ;;
      esac
    }
    gh() {
      if [[ "$1 $2" == "release list" ]]; then
        echo v0.0.0
      else
        echo "Unexpected reuse command: gh $*" >&2; return 91
      fi
    }
    ${step("Restore sidecar from previous release").run}
  `;
  for (const target of Object.keys(versions)) {
    const output = path.join(directory, `${target}.output`);
    const result = spawnSync(bash, ["-eu", "-c", script], {
      cwd: directory, encoding: "utf8",
      env: { ...process.env, TARGET: target, PREVIOUS_VERSIONS: JSON.stringify(previous),
        GITHUB_REF_NAME: "main", GITHUB_REF_TYPE: "branch", GITHUB_OUTPUT: output.replaceAll("\\", "/") },
    });
    assert.equal(result.status, 0, result.error?.message ?? result.stderr);
    assert.match(result.stdout, /building it/);
    assert.equal(fs.readFileSync(output, "utf8").trim(), "restored=false");
  }
});

const runtimeBytes = Buffer.from([0x4d, 0x5a, 0, 0xff, 0x0d, 0x0a, 0x1a]);

async function writeVsix(file, target, binary, mode) {
  const zip = new ZipFile();
  const platform = mode === "wrong-target" ? "other" : target;
  if (mode !== "manifest-failure") {
    zip.addBuffer(Buffer.from(`<Identity TargetPlatform="${platform}" />`), "extension.vsixmanifest");
  }
  const entry = `extension/bundled/bin/${binary}`;
  if (mode !== "extraction-failure") zip.addBuffer(runtimeBytes, entry);
  if (mode === "duplicate") zip.addBuffer(runtimeBytes, entry);
  zip.addBuffer(Buffer.from("unrelated"), `extension/other/${binary}`);
  const written = pipeline(zip.outputStream, fs.createWriteStream(file));
  zip.end();
  await written;
}

test("reuse verifies the selected release and target, then the original sidecar before staging", async (t) => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "r-console-reuse-"));
  t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
  fs.symlinkSync(path.join(root, "scripts"), path.join(directory, "scripts"), "junction");
  fs.mkdirSync(path.join(directory, "sidecar/pty-host"), { recursive: true });
  const versions = Object.fromEntries(job.strategy.matrix.include.map(({ target }) => [target, "0.2.13"]));
  fs.writeFileSync(path.join(directory, "sidecar/pty-host/runtime-versions.json"), JSON.stringify(versions));
  const commit = "0123456789abcdef0123456789abcdef01234567";
  const script = `
    git() {
      case "$1" in
        fetch) return 0 ;;
        rev-parse) [[ "$*" == "rev-parse --verify refs/tags/v0.6.2^{commit}" ]] || return 90
          [[ "$MODE" != ref-failure ]] || return 1
          echo "$PREVIOUS_COMMIT" ;;
        show) case "$2" in
          "$PREVIOUS_COMMIT:sidecar/pty-host/runtime-versions.json") printf '%s' "$PREVIOUS_VERSIONS" ;;
          "$PREVIOUS_COMMIT:.github/workflows/release.yml")
            [[ "$MODE" != workflow-failure ]] || return 1
            if [[ "$MODE" != legacy ]]; then echo 'uses: actions/attest@v4'; fi ;;
          *) return 90 ;;
        esac ;;
        diff) [[ "$3" == "$PREVIOUS_COMMIT" && "$4" == HEAD ]] || return 90
          if [[ "$MODE" == rust-change && "$6" == sidecar/pty-host/src ]]; then return 1; fi
          if [[ "$MODE" == build-change && "$6" == scripts/build-sidecar.js ]]; then return 1; fi ;;
        *) return 90 ;;
      esac
    }
    gh() {
      case "$1 $2" in
        'release list')
          if [[ "$MODE" == tag-reuse ]]; then printf 'v0.6.3\\n'; fi
          if [[ "$MODE" != no-release ]]; then printf 'v0.6.2\\n'; fi ;;
        'release download')
          [[ "$3" == v0.6.2 && "$4" == --pattern && "$5" == "vsc-r-console-0.6.2-$TARGET.vsix" ]] || return 91
          echo download >> "$TRACE"
          [[ "$MODE" != download-failure ]] || return 1
          cp fixture.vsix ".restore-sidecar/$5" ;;
        'attestation verify')
          case "$3" in
            *.vsix)
              [[ ! -e ".restore-sidecar/$EXECUTABLE" ]] || return 92
              [[ "$*" == "attestation verify .restore-sidecar/vsc-r-console-0.6.2-$TARGET.vsix --repo $GITHUB_REPOSITORY --signer-workflow $GITHUB_REPOSITORY/.github/workflows/release.yml --source-ref refs/tags/v0.6.2 --source-digest $PREVIOUS_COMMIT --deny-self-hosted-runners" ]] || return 92
              echo verify-vsix >> "$TRACE"
              [[ "$MODE" != vsix-failure ]] || return 1 ;;
            *)
              [[ "$*" == "attestation verify .restore-sidecar/$EXECUTABLE --repo $GITHUB_REPOSITORY --signer-workflow $GITHUB_REPOSITORY/.github/workflows/release.yml --deny-self-hosted-runners" ]] || return 92
              [[ -s "$3" && ! -e "bundled/bin/$EXECUTABLE" ]] || return 92
              echo verify-sidecar >> "$TRACE"
              [[ "$MODE" != sidecar-failure ]] || return 1 ;;
          esac ;;
        *) return 91 ;;
      esac
    }
    ${step("Restore sidecar from previous release").run}
  `;
  const verified = ["download", "verify-vsix", "verify-sidecar"];
  const modes = [
    ["reuse", 0, true, verified],
    ["tag-reuse", 0, true, verified],
    ["no-release", 0, false, []],
    ["legacy", 0, false, []],
    ["rust-change", 0, false, []],
    ["build-change", 1, false, []],
    ["ref-failure", 1, false, []],
    ["workflow-failure", 1, false, []],
    ["download-failure", 1, false, ["download"]],
    ["vsix-failure", 1, false, ["download", "verify-vsix"]],
    ["manifest-failure", 1, false, ["download", "verify-vsix"]],
    ["wrong-target", 1, false, ["download", "verify-vsix"]],
    ["extraction-failure", 1, false, ["download", "verify-vsix"]],
    ["duplicate", 1, false, ["download", "verify-vsix"]],
    ["sidecar-failure", 1, false, verified],
  ];
  for (const target of Object.keys(versions)) {
    const binary = target.startsWith("win32-") ? "R_CONSOLE_HOST.exe" : "R_CONSOLE_HOST";
    for (const [mode, status, restored, expectedTrace] of modes) {
      const output = path.join(directory, "output");
      const trace = path.join(directory, "trace");
      const staged = path.join(directory, "bundled/bin", binary);
      fs.rmSync(path.join(directory, "bundled"), { recursive: true, force: true });
      fs.rmSync(path.join(directory, ".restore-sidecar"), { recursive: true, force: true });
      fs.writeFileSync(output, "");
      fs.writeFileSync(trace, "");
      await writeVsix(path.join(directory, "fixture.vsix"), target, binary, mode);
      const result = spawnSync(bash, ["-e", "-o", "pipefail", "-c", script], {
        cwd: directory, encoding: "utf8",
        env: { ...process.env, MODE: mode, TARGET: target, EXECUTABLE: binary,
          PREVIOUS_COMMIT: commit, PREVIOUS_VERSIONS: JSON.stringify(versions),
          GITHUB_REF_NAME: mode === "tag-reuse" ? "v0.6.3" : "main",
          GITHUB_REF_TYPE: mode === "tag-reuse" ? "tag" : "branch", GITHUB_REPOSITORY: "Fred-Wu/vscode-R-console",
          GITHUB_OUTPUT: output.replaceAll("\\", "/"), TRACE: trace.replaceAll("\\", "/") },
      });
      const label = `${target} ${mode}`;
      assert.equal(result.status, status, `${label}: ${result.error?.message ?? result.stderr}`);
      assert.equal(fs.readFileSync(output, "utf8").trim(), `restored=${restored}`, label);
      assert.deepEqual(fs.readFileSync(trace, "utf8").trim().split(/\r?\n/).filter(Boolean), expectedTrace, label);
      assert.equal(fs.existsSync(staged), restored, label);
      assert.equal(fs.existsSync(path.join(directory, ".restore-sidecar", binary)), mode === "sidecar-failure", label);
      if (restored) assert.deepEqual(fs.readFileSync(staged), runtimeBytes, label);
    }
  }
});
