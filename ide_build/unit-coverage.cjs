// Native Node test run for IntelliJ IDEA. No app launch, global shortcuts or credentials.
const { run } = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");

const root = path.resolve(__dirname, "..");
const policy = require("../test/helpers/coverage-policy");
const mode = process.argv[2] || "coverage";
const relative = (file) => path.relative(root, file).split(path.sep).join("/");
function list(folder, extension) {
  return fs
    .readdirSync(folder, { withFileTypes: true })
    .flatMap((item) => {
      const file = path.join(folder, item.name);
      if (item.isDirectory()) return list(file, extension);
      return item.isFile() && file.endsWith(extension) ? [file] : [];
    })
    .sort();
}
function snapshot(files) {
  const hash = createHash("sha256");
  for (const file of files) {
    hash.update(relative(file) + "\0");
    hash.update(createHash("sha256").update(fs.readFileSync(file)).digest());
  }
  return hash.digest("hex");
}
const metrics = ["Line", "Branch", "Function"];
function counters(item) {
  return Object.fromEntries(
    metrics.map((metric) => [
      metric.toLowerCase(),
      {
        covered: item["covered" + metric + "Count"],
        total: item["total" + metric + "Count"],
      },
    ]),
  );
}

// Retain only the positions behind an unresolved branch. The Node test
// runner reports a line number, but can associate multiple ranges with it.
function positions(directory, reports) {
  const { fileURLToPath } = require("node:url");
  const targets = new Map();
  for (const result of reports) {
    if (!result.missedBranches.length) continue;
    const name = path.resolve(root, result.file);
    const source = fs.readFileSync(name, "utf8");
    const starts = [0];
    for (let i = 0; i < source.length; i++) {
      if (source[i] === "\n") starts.push(i + 1);
    }
    const missed = new Map(
      result.missedBranches.map((line) => [
        line,
        [starts[line - 1], starts[line] ?? source.length],
      ]),
    );
    targets.set(name, { result, missed, spans: new Map() });
  }
  for (const file of fs.readdirSync(directory)) {
    if (!/^coverage-.*\.json$/.test(file)) continue;
    const payload = JSON.parse(
      fs.readFileSync(path.join(directory, file), "utf8"),
    );
    for (const script of payload.result ?? []) {
      const full = script.url.startsWith("file:")
        ? fileURLToPath(script.url)
        : script.url;
      const target = targets.get(full);
      if (!target) continue;
      for (const fn of script.functions) {
        if (!fn.isBlockCoverage) continue;
        for (const block of fn.ranges) {
          for (const [line, [start, end]] of target.missed) {
            if (block.startOffset < start || block.startOffset >= end) continue;
            const key = block.startOffset + "-" + block.endOffset;
            const row = target.spans.get(key) ?? {
              line,
              column: block.startOffset - start + 1,
              length: block.endOffset - block.startOffset,
              hits: 0,
              observations: 0,
            };
            row.hits += block.count;
            row.observations++;
            target.spans.set(key, row);
          }
        }
      }
    }
  }
  for (const { result, spans } of targets.values()) {
    result.branchPositions = [...spans.values()].sort(
      (a, b) => a.line - b.line || a.column - b.column,
    );
  }
}

async function main(rawDirectory) {
  const files = list(path.join(root, "test"), ".test.js");
  const sources = list(path.join(root, "app"), ".js");
  if (!files.length || !sources.length)
    throw new Error("No tests or application modules found");
  const inputs = () => [
    ...list(path.join(root, "test"), ".js"),
    ...list(path.join(root, "app"), "").filter((file) =>
      /\.(?:html|js|css|json)$/.test(file),
    ),
    ...list(path.join(root, "scripts"), ".js"),
    __filename,
    path.join(root, "package.json"),
    path.join(root, "package-lock.json"),
  ];
  const fingerprint = snapshot(inputs());
  if (mode === "matrix") {
    const base = path.join(root, "dist", "coverage", "matrix");
    const reports = [];
    for (const target of policy.supported) {
      const file = path.join(base, target + ".json");
      if (fs.existsSync(file)) {
        const entry = JSON.parse(fs.readFileSync(file, "utf8"));
        if (entry.summary.os + "-" + entry.summary.arch !== target)
          throw new Error("Incorrect platform in " + target);
        reports.push(entry);
        continue;
      }
      if (target !== process.platform + "-" + process.arch) continue;
      const local = path.dirname(base);
      if (!fs.existsSync(local)) continue;
      // Only the latest matching strict run may supply local evidence.
      const candidates = fs
        .readdirSync(local, { withFileTypes: true })
        .filter((e) => e.isDirectory() && /^unit-[a-z0-9]{6}$/i.test(e.name))
        .map((e) => path.join(local, e.name, "report.json"))
        .filter((p) => fs.existsSync(p) && fs.lstatSync(p).isFile())
        .sort((a, b) => fs.statSync(b).mtimeMs - fs.statSync(a).mtimeMs);
      for (const candidate of candidates) {
        const entry = JSON.parse(fs.readFileSync(candidate, "utf8"));
        const s = entry.summary;
        if (
          s.mode !== "coverage" ||
          s.fingerprint !== fingerprint ||
          s.os + "-" + s.arch !== target
        )
          continue;
        reports.push(entry);
        break;
      }
    }
    const decision = policy.matrix(reports, fingerprint, {
      node: process.version,
      sources: sources.map(relative),
      tests: files.map(relative),
    });
    console.log(
      JSON.stringify({
        mode,
        fingerprint,
        collected: reports.map((r) => r.summary.os + "-" + r.summary.arch),
        ...decision,
      }),
    );
    process.exitCode = policy.exitCode(decision, mode);
    return;
  }
  if (!["unit", "coverage"].includes(mode))
    throw new Error("Unsupported validation mode");
  const failures = [];
  const skipped = [];
  const nativeCases = [];
  const summaries = new Set();
  let final;
  let coverage;
  const stream = run({
    cwd: root,
    files,
    concurrency: 1,
    isolation: "process",
    watch: false,
    coverage: true,
    coverageIncludeAll: true,
    coverageIncludeGlobs: ["app/**/*.js", "app/*.js"],
  });
  for await (const { type, data } of stream) {
    if (type === "test:fail") {
      const code = data.details?.error?.code || "failure";
      failures.push({
        name: data.name,
        code,
        file: data.file && relative(data.file),
        line: data.line,
      });
    }
    if (type === "test:pass") {
      if (data.skip || data.todo) skipped.push(data.name);
      const file = data.file && relative(data.file);
      if (file && policy.scoped.get(file)?.name === data.name) {
        nativeCases.push({ file, name: data.name, skipped: !!data.skip });
      }
    }
    if (type === "test:summary") {
      if (data.file) summaries.add(relative(data.file));
      else final = data;
    }
    if (type === "test:coverage") coverage = data.summary;
  }
  const counts = final?.counts;
  const results = (coverage?.files || [])
    .filter((f) => sources.includes(path.resolve(f.path)))
    .map((f) => ({
      file: relative(f.path),
      ...counters(f),
      missed: [
        ...new Set(
          f.lines.filter((line) => !line.count).map((line) => line.line),
        ),
      ],
      missedFunctions: f.functions
        .filter((fn) => !fn.count)
        .map(({ name, line }) => ({ name, line })),
      missedBranches: f.branches
        .filter((branch) => !branch.count)
        .map((branch) => branch.line),
    }));
  if (rawDirectory) positions(rawDirectory, results);
  const missing = sources
    .map(relative)
    .filter((file) => !results.some((r) => r.file === file));
  const totals = coverage && counters(coverage.totals);
  const consistent =
    totals &&
    Object.entries(totals).every(([type, counts]) =>
      ["covered", "total"].every(
        (key) =>
          counts[key] ===
          results.reduce((sum, file) => sum + file[type][key], 0),
      ),
    );
  const unchanged = fingerprint === snapshot(inputs());
  const summary = {
    node: process.version,
    os: process.platform,
    arch: process.arch,
    mode,
    scope: "test/**/*.test.js against app/**/*.js",
    fingerprint,
    unchanged,
    testFiles: files.length,
    finishedFiles: summaries.size,
    sourceFiles: sources.length,
    reportedFiles: results.length,
    counts,
    totals,
    consistent: !!consistent,
    runnerSuccess: !!final?.success,
    allTestsFinished: files.every((f) => summaries.has(relative(f))),
  };
  const report = {
    summary,
    skipped,
    failures,
    missing,
    results,
    nativeCases,
    testInventory: [...summaries].map(relative).sort(),
  };
  const evaluation = policy.assess(report);
  Object.assign(summary, evaluation);
  summary.exitCode = policy.exitCode(evaluation, mode);
  const out =
    process.env.TEST_UNDECLARED_OUTPUTS_DIR ||
    path.join(root, "dist", "coverage");
  fs.mkdirSync(out, { recursive: true });
  const folder = fs.mkdtempSync(path.join(out, "unit-"));
  const dest = path.join(folder, "report.json");
  fs.writeFileSync(dest, JSON.stringify(report, null, 2) + "\n", {
    flag: "wx",
    mode: 0o600,
  });
  console.log(JSON.stringify({ ...summary, report: relative(dest) }));
  for (const failure of failures.slice(0, 12))
    console.error(JSON.stringify(failure));
  if (mode === "coverage" && !evaluation.complete) {
    console.error(
      "Coverage gate failed",
      ...evaluation.errors,
      ...evaluation.gaps,
    );
    if (skipped.length) console.error("Skipped:", skipped.join(", "));
  }
  process.exitCode = summary.exitCode;
}
async function measure() {
  if (mode !== "coverage" || process.env.NODE_V8_COVERAGE) return main();
  const scratch = fs.mkdtempSync(
    path.join(require("node:os").tmpdir(), "opensky-branches-"),
  );
  try {
    process.env.NODE_V8_COVERAGE = scratch;
    return await main(scratch);
  } finally {
    delete process.env.NODE_V8_COVERAGE;
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

measure().catch((error) => {
  console.error(error.name, error.message);
  process.exitCode = 1;
});
