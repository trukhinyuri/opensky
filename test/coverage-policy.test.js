const test = require("node:test");
const assert = require("node:assert/strict");
const {
  assess,
  exitCode,
  matrix: evaluateMatrix,
  scoped,
  supported,
} = require("./helpers/coverage-policy");

const checkout = {
  node: process.version,
  sources: ["app/demo.js"],
  tests: ["test/a.test.js", ...scoped.keys()],
};
const matrix = (reports, fingerprint) =>
  evaluateMatrix(reports, fingerprint, checkout);
const pin = "c".repeat(64);
const full = () => ({ covered: 10001, total: 10001 });
function input(platform, simulateSkips = true) {
  const [os, arch] = platform.split("-");
  const nativeCases = [...scoped].map(([file, v]) => ({
    file,
    name: v.name,
    skipped: simulateSkips && v.os !== os,
  }));
  const skipped = nativeCases.filter((v) => v.skipped).map((v) => v.name);
  const data = { line: full(), branch: full(), function: full() };
  return {
    summary: {
      os,
      arch,
      mode: "coverage",
      node: process.version,
      passed: true,
      complete: !skipped.length,
      countersComplete: true,
      exitCode: skipped.length ? 2 : 0,
      fingerprint: pin,
      unchanged: true,
      runnerSuccess: true,
      allTestsFinished: true,
      consistent: true,
      testFiles: 3,
      finishedFiles: 3,
      sourceFiles: 1,
      reportedFiles: 1,
      counts: {
        tests: 5,
        passed: 5 - skipped.length,
        failed: 0,
        skipped: skipped.length,
        todo: 0,
        cancelled: 0,
      },
      totals: structuredClone(data),
    },
    results: [
      {
        file: "app/demo.js",
        ...data,
        missed: [],
        missedFunctions: [],
        missedBranches: [],
      },
    ],
    testInventory: checkout.tests.slice(),
    nativeCases,
    skipped,
    missing: [],
    failures: [],
  };
}

test("zero is reserved for the selected gate, not rounded coverage", () => {
  const report = input("darwin-arm64", false);
  assert.equal(exitCode(assess(report), "coverage"), 0);
  for (const metric of ["line", "branch", "function"]) {
    const incomplete = structuredClone(report);
    incomplete.summary.totals[metric].covered--;
    incomplete.results[0][metric].covered--;
    const verdict = assess(incomplete);
    assert.equal(verdict.passed, true);
    assert.equal(verdict.complete, false);
    assert.equal(exitCode(verdict, "coverage"), 2);
    assert.equal(exitCode(verdict, "unit"), 0);
  }
});

test("a platform exception needs a passed counterpart on each native architecture", () => {
  const rows = supported.map((target) => input(target));
  const one = assess(rows[0]);
  assert.equal(exitCode(one, "unit"), 0);
  assert.equal(exitCode(one, "coverage"), 2);
  assert.equal(exitCode(matrix(rows, pin), "matrix"), 0);
  assert.equal(exitCode(matrix(rows.slice(1), pin), "matrix"), 2);
  assert.equal(matrix([...rows, rows[0]], pin).complete, false);
  assert.equal(matrix(rows, "a".repeat(64)).complete, false);
  const wrongMode = structuredClone(rows);
  wrongMode[0].summary.mode = "unit";
  assert.equal(matrix(wrongMode, pin).complete, false);
  const windows = rows.find((r) => r.summary.os === "win32");
  windows.nativeCases.find((r) => r.file.includes("windows")).skipped = true;
  assert.equal(matrix(rows, pin).complete, false);
});

test("missing files, skipped checks, failed runs and inconsistent counters cannot pass", () => {
  const corruptions = [
    (r) => {
      r.summary.unchanged = false;
    },
    (r) => {
      r.summary.runnerSuccess = false;
    },
    (r) => {
      r.summary.counts.cancelled = 1;
    },
    (r) => {
      r.failures.push("failed");
    },
    (r) => {
      r.skipped[0] = "unexpected skip";
    },
    (r) => {
      r.missing.push("app/unloaded.js");
    },
    (r) => {
      r.summary.finishedFiles = 0;
    },
    (r) => {
      r.results[0].branch.total = 0;
    },
    (r) => {
      r.summary.totals.line.covered = 0;
    },
    (r) => {
      r.summary.counts.todo = 1;
    },
    (r) => {
      r.summary.testFiles = -1;
    },
    (r) => {
      r.summary.passed = r.summary.complete = true;
      r.nativeCases.length = 0;
    },
    (r) => {
      r.summary.arch = "unknown";
    },
  ];
  for (const corrupt of corruptions) {
    const report = input("linux-x64");
    corrupt(report);
    assert.equal(exitCode(assess(report), "coverage"), 1);
    assert.equal(exitCode(assess(report), "unit"), 1);
  }
});

test("even unanimous reports must match the checkout, runtime and measured verdict", () => {
  for (const mutate of [
    (r) => {
      r.testInventory[0] = "test/foreign.test.js";
    },
    (r) => {
      r.testInventory[0] = r.testInventory[1];
    },
    (r) => {
      r.results[0].file = "app/other.js";
    },
    (r) => {
      r.summary.node = "other";
    },
    (r) => {
      r.summary.complete = true;
    },
    (r) => {
      r.summary.exitCode = 0;
    },
    (r) => {
      r.results[0].missedBranches.push(3);
    },
    (r) => {
      delete r.results[0].missed;
    },
  ]) {
    const reports = supported.map((name) => input(name));
    for (const report of reports) mutate(report);
    assert.equal(exitCode(matrix(reports, pin), "matrix"), 2);
  }
});
