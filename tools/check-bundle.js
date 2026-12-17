// Verify the mounted artifact, then run the input and cancellation regressions
// against its packaged modules in a private directory. No application profile,
// desktop driver or live model is accessed by this check.
const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const asar = require("@electron/asar");
const { createHash } = require("node:crypto");

const regressions = [
  "composer",
  "control-guard",
  "dispatch",
  "input-guard",
  "mac-controls",
  "realtime",
  "window-lifecycle",
];
const read = (file) => fs.readFileSync(file);
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
function tree(root) {
  return fs.readdirSync(root).flatMap((entry) => {
    const file = path.join(root, entry);
    return fs.statSync(file).isDirectory() ? tree(file) : [file];
  });
}
function validateBundle(bundle, out) {
  const info = path.join(bundle, "Contents", "Info.plist");
  const resources = path.join(bundle, "Contents", "Resources");
  const archive = path.join(resources, "app.asar");
  const pkg = JSON.parse(read("package.json"));
  const plist = (key) =>
    execFileSync("/usr/bin/plutil", ["-extract", key, "raw", info], {
      encoding: "utf8",
    }).trim();
  assert.equal(plist("CFBundleIdentifier"), pkg.build.appId);
  assert.equal(plist("CFBundleShortVersionString"), pkg.version);
  assert(
    plist("NSMicrophoneUsageDescription") &&
      plist("NSScreenCaptureUsageDescription"),
  );
  execFileSync("/usr/bin/codesign", ["--verify", "--deep", "--strict", bundle]);
  for (const file of [
    bundle,
    ...["Opensky Helper", "Opensky Helper (Renderer)"].map((name) =>
      path.join(bundle, "Contents/Frameworks", name + ".app"),
    ),
  ]) {
    const entitlements = execFileSync(
      "/usr/bin/codesign",
      ["--display", "--entitlements", "-", "--xml", file],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    const json = execFileSync(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", "-"],
      { input: entitlements },
    );
    assert.equal(
      JSON.parse(json)["com.apple.security.device.audio-input"],
      true,
    );
  }
  assert(fs.existsSync(path.join(resources, "OpenSkyGlass.dylib")));
  for (const file of ["default_app.asar", "app-update.yml"])
    assert(!fs.existsSync(path.join(resources, file)), file);
  const manifest = JSON.parse(asar.extractFile(archive, "package.json"));
  assert.equal(manifest.main, "app/main.js");
  assert.equal(manifest.version, pkg.version);
  assert(!manifest.scripts && !manifest.devDependencies && !manifest.build);
  const expected = [...tree("app"), ...tree("assets")].sort();
  const entries = asar
    .listPackage(archive)
    .map((name) => name.replace(/^\//, ""));
  assert(
    !entries.some((f) =>
      /^(?:scripts|test|tools|\.codex|\.idea)\/|(?:^|\/)(?:preferences\.json|\.env|review\.html|review-preload\.js)$/.test(
        f,
      ),
    ),
  );
  const actual = entries
    .filter(
      (f) => /^(?:app|assets)\//.test(f) && !asar.statFile(archive, f).files,
    )
    .sort();
  assert.deepEqual(actual, expected);
  asar.extractAll(archive, out);
  for (const file of expected) {
    const bytes = read(path.join(out, file));
    assert.equal(hash(bytes), hash(read(file)), file);
  }
  console.log(
    "Signature, identifiers, entitlements, entry point and " +
      expected.length +
      " source files verified",
  );
  console.log("app.asar SHA-256 " + hash(read(archive)));
}
function verify(input) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-bundle-"));
  try {
    let bundle = path.resolve(input);
    if (input.endsWith(".zip")) {
      execFileSync("/usr/bin/ditto", ["-xk", bundle, root]);
      bundle = path.join(root, "Opensky.app");
    }
    validateBundle(bundle, root);
    const tests = regressions.map((name) => "test/" + name + ".test.js");
    fs.mkdirSync(path.join(root, "test"));
    for (const file of tests) fs.copyFileSync(file, path.join(root, file));
    execFileSync(process.execPath, ["--test", ...tests], {
      cwd: root,
      stdio: "inherit",
      env: { PATH: process.env.PATH, HOME: root, TMPDIR: root },
    });
  } finally {
    fs.rmSync(root, { force: true, recursive: true });
  }
}
if (require.main === module) verify(process.argv[2]);
module.exports = { validateBundle };
