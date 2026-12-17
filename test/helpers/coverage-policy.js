// The single-host gate never treats a skipped test as coverage. The matrix
// accepts only the two declared OS exclusions, backed by native test results.
const metrics = ["line", "branch", "function"];
const supported = [
  "darwin-arm64",
  "darwin-x64",
  "linux-arm64",
  "linux-x64",
  "win32-arm64",
  "win32-x64",
];
const scoped = new Map([
  [
    "test/main-session.test.js",
    {
      os: "darwin",
      name: "the desktop can withdraw screen or microphone access without prompting on launch",
    },
  ],
  [
    "test/windows-controls.test.js",
    { os: "win32", name: "Windows compiles the fixed UIA script offline" },
  ],
]);

function countOK(n) {
  return Number.isSafeInteger(n) && n >= 0;
}

function assess(report) {
  const {
    summary: s,
    results,
    skipped,
    failures,
    missing,
    nativeCases,
  } = report;
  const { counts, totals } = s;
  const errors = [];
  const gaps = [];
  const platform = s.os + "-" + s.arch;
  if (!supported.includes(platform))
    errors.push("Unsupported platform " + platform);
  if (!s.unchanged || !/^[0-9a-f]{64}$/.test(s.fingerprint))
    errors.push("Inputs changed or source fingerprint unavailable");
  if (
    !s.runnerSuccess ||
    !counts ||
    !["tests", "passed", "skipped", "failed", "cancelled", "todo"].every(
      (key) => countOK(counts[key]),
    ) ||
    !counts.passed ||
    counts.tests !== counts.passed + counts.skipped ||
    counts.failed ||
    counts.cancelled ||
    counts.todo ||
    failures.length ||
    skipped.length !== counts.skipped ||
    !s.allTestsFinished ||
    !countOK(s.testFiles) ||
    !s.testFiles ||
    s.finishedFiles !== s.testFiles
  )
    errors.push("Test execution incomplete or unsuccessful");

  const expected = [];
  for (const [file, rule] of scoped) {
    const events = nativeCases.filter(
      (e) => e.file === file && e.name === rule.name,
    );
    const applicable = rule.os === s.os;
    if (
      events.length !== 1 ||
      typeof events[0]?.skipped !== "boolean" ||
      (applicable && events[0].skipped)
    ) {
      errors.push(
        "Required native case absent or incorrectly skipped: " + file,
      );
    }
    if (!applicable && events[0]?.skipped) expected.push(rule.name);
  }
  if (
    skipped.length !== expected.length ||
    expected.some((test) => !skipped.includes(test))
  )
    errors.push("Unexpected skip list");

  if (
    !s.consistent ||
    !countOK(s.sourceFiles) ||
    !s.sourceFiles ||
    s.reportedFiles !== s.sourceFiles ||
    results.length !== s.sourceFiles ||
    new Set(results.map((r) => r.file)).size !== results.length ||
    missing.length
  )
    errors.push("Incomplete source inventory");

  for (const key of metrics) {
    let sum = 0,
      covered = 0;
    for (const file of results) {
      const item = file[key];
      if (
        !item ||
        !countOK(item.total) ||
        !countOK(item.covered) ||
        item.covered > item.total
      ) {
        errors.push("Invalid counters for " + file.file + " / " + key);
        continue;
      }
      sum += item.total;
      covered += item.covered;
    }
    if (
      !sum ||
      sum !== totals?.[key]?.total ||
      covered !== totals?.[key]?.covered
    )
      errors.push("Inconsistent total for " + key);
    if (sum !== covered) gaps.push(key + ": " + covered + "/" + sum);
  }

  const passed = errors.length === 0;
  const countersComplete = passed && gaps.length === 0;
  const complete = countersComplete && skipped.length === 0;
  return { passed, countersComplete, complete, errors, gaps };
}

function matrix(reports, fingerprint, expected) {
  const reasons = [];
  const same = (actual, files) =>
    Array.isArray(actual) &&
    actual.length === files.length &&
    new Set(actual).size === actual.length &&
    JSON.stringify([...actual].sort()) === JSON.stringify([...files].sort());
  for (const platform of supported) {
    const rows = reports.filter(
      (r) => r.summary.os + "-" + r.summary.arch === platform,
    );
    if (rows.length !== 1) {
      reasons.push(platform + ": expected one current report");
      continue;
    }
    const report = rows[0];
    if (
      report.summary.mode !== "coverage" ||
      report.summary.fingerprint !== fingerprint
    ) {
      reasons.push(platform + ": source mismatch");
      continue;
    }
    const verdict = assess(report);
    const { errors, gaps } = verdict;
    const s = report.summary;
    if (
      !expected ||
      s.node !== expected.node ||
      !same(report.testInventory, expected.tests) ||
      !same(
        report.results.map((f) => f.file),
        expected.sources,
      ) ||
      s.testFiles !== expected.tests.length
    )
      reasons.push(platform + ": inventory or runtime differs from checkout");
    if (
      s.exitCode !== exitCode(verdict, "coverage") ||
      s.passed !== verdict.passed ||
      s.countersComplete !== verdict.countersComplete ||
      s.complete !== verdict.complete
    )
      reasons.push(platform + ": inconsistent coverage verdict");
    if (
      report.results.some((r) =>
        [r.missed, r.missedFunctions, r.missedBranches].some(
          (v) => !Array.isArray(v) || v.length !== 0,
        ),
      )
    )
      reasons.push(platform + ": unresolved or missing coverage details");
    for (const issue of [...errors, ...gaps])
      reasons.push(platform + ": " + issue);
    const files = (r) =>
      r.results
        .map((v) => v.file)
        .sort()
        .join("\n");
    if (
      files(report) !== files(reports[0]) ||
      report.summary.testFiles !== reports[0].summary.testFiles
    ) {
      reasons.push(platform + ": file inventory differs");
    }
  }
  if (reports.length !== supported.length) reasons.push("Wrong matrix size");
  return { complete: reasons.length === 0, reasons };
}

function exitCode(assessment, mode) {
  if (mode === "matrix") return assessment.complete ? 0 : 2;
  if (!assessment.passed) return 1;
  if (mode === "unit") return 0;
  return mode === "coverage" && assessment.complete ? 0 : 2;
}

module.exports = { assess, matrix, exitCode, scoped, supported };
