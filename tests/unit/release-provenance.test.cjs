const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { spawnSync } = require("node:child_process");
const { test } = require("node:test");
const vm = require("node:vm");
// Mocha, used by @vscode/test-cli, supplies the YAML parser.
const yaml = require("js-yaml");

const root = path.resolve(__dirname, "../..");
// Match Actions' Windows bash shell, avoiding the unrelated WSL launcher.
const bash = process.platform === "win32"
  ? path.join(process.env.ProgramFiles || "C:\\Program Files", "Git/bin/bash.exe")
  : "bash";
const workflow = yaml.load(fs.readFileSync(path.join(root, ".github/workflows/release.yml"), "utf8"));
const development = yaml.load(fs.readFileSync(path.join(root, ".github/workflows/development-release.yml"), "utf8"));
const job = workflow.jobs.package;
const step = (name) => job.steps.find((entry) => entry.name === name);

// These workflow conditions use operators shared with JavaScript. actionlint
// separately validates the GitHub Actions expression syntax.
function evaluate(expression, context) {
  return vm.runInNewContext(expression.replace(/^\$\{\{\s*|\s*\}\}$/g, "")
    .replaceAll("steps.restore-sidecar.outputs.restored", "restored"), {
    startsWith: (value, prefix) => value.startsWith(prefix), ...context,
  });
}

test("attestation follows every existing publication path and preserves runtime provenance on reuse", () => {
  for (const event_name of ["push", "workflow_dispatch"]) {
    for (const ref of ["refs/heads/main", "refs/heads/dev", "refs/heads/feature", "refs/tags/v0.6.1"]) {
      for (const restored of ["true", "false"]) {
        const context = {
          github: { event_name, ref }, restored,
          inputs: { publish_marketplace: false, publish_open_vsx: false },
        };
        const mainPush = event_name === "push" && development.on.push.branches.some(branch => ref === `refs/heads/${branch}`);
        const publishes = mainPush || Object.entries(workflow.jobs)
          .filter(([name]) => name === "publish" || name.startsWith("publish-"))
          .some(([, publish]) => evaluate(publish.if, context));
        context.env = { ATTEST_ARTIFACTS: String(evaluate(job.env.ATTEST_ARTIFACTS, context)) };
        const label = `${event_name} ${ref} restored=${restored}`;
        assert.equal(evaluate(step("Attest VSIX build provenance").if, context), publishes, label);
        assert.equal(evaluate(step("Attest sidecar build provenance").if, context), publishes && restored === "false", label);
        assert.equal(evaluate(step("Verify restored sidecar provenance").if, context), publishes && restored === "true", label);
      }
    }
  }
  const names = job.steps.map((entry) => entry.name);
  assert.ok(names.indexOf("Verify restored sidecar provenance") < names.indexOf("Package extension"));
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

test("restored binary verification uses the original release identity and propagates verifier failures", () => {
  const verify = step("Verify restored sidecar provenance");
  for (const target of job.strategy.matrix.include) {
    const binary = evaluate(verify.env.SIDECAR_PATH.match(/\$\{\{.*\}\}/)[0], { matrix: target });
    const subject = `bundled/bin/${binary}`;
    for (const status of [0, 1]) {
      const result = spawnSync(bash, ["-eu", "-c", `
        gh() { printf '%s\\n' "$@"; return "$VERIFY_STATUS"; }
        ${verify.run}
      `], {
        encoding: "utf8",
        env: { ...process.env, GITHUB_REPOSITORY: "Fred-Wu/vscode-R-console",
          SIDECAR_PATH: subject, VERIFY_STATUS: String(status) },
      });
      assert.equal(result.status, status, result.error?.message ?? result.stderr);
      assert.deepEqual(result.stdout.trim().split(/\r?\n/), [
        "attestation", "verify", subject,
        "--repo", "Fred-Wu/vscode-R-console",
        "--signer-workflow", "Fred-Wu/vscode-R-console/.github/workflows/release.yml",
        "--deny-self-hosted-runners",
      ]);
    }
  }
});
