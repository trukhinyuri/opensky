// Prime an *empty* Bazel user root from existing, hash-locked registry
// metadata. Do not run npm, contact a service or copy a developer's profile.
const fs = require("node:fs");
const path = require("node:path");
const { createHash } = require("node:crypto");
const { execFileSync } = require("node:child_process");
const digest = (data) => createHash("sha256").update(data).digest("hex");

function metadata(lock, cache) {
  const entries = new Map();
  for (const [url, hash] of Object.entries(lock.registryFileHashes)) {
    if (
      !url.startsWith("https://bcr.bazel.build/") ||
      !/^[a-f0-9]{64}$/.test(hash)
    ) {
      throw Error("Invalid registry entry in MODULE.bazel.lock");
    }
    const key = path.join("content_addressable", "sha256", hash, "file");
    const from = path.join(cache, key);
    if (!fs.existsSync(from) || digest(fs.readFileSync(from)) !== hash) {
      throw Error("Missing or invalid local manifest for " + url);
    }
    entries.set(key, from);
  }
  return entries;
}

function checkNodeTree(root, lock) {
  for (const [file, spec] of Object.entries(lock.packages)) {
    if (!file) continue;
    if (!file.startsWith("node_modules/") || file.split("/").includes(".."))
      throw Error("Invalid package path");
    const manifest = path.join(root, file, "package.json");
    if (!fs.existsSync(manifest) && spec.optional) continue;
    if (
      !fs.existsSync(manifest) ||
      JSON.parse(fs.readFileSync(manifest)).version !== spec.version
    ) {
      throw Error("Missing or mismatched installed dependency: " + file);
    }
  }
}

function prepare(destination, source, cache) {
  if (!destination || !source || !cache)
    throw Error(
      "Usage: node tools/prepare-offline.js NEW_BAZEL_ROOT EXISTING_CHECKOUT [REPOSITORY_CACHE]",
    );
  const root = path.resolve(destination);
  if (fs.existsSync(root)) throw Error("Choose a new, unused Bazel user root.");
  const read = (file) => JSON.parse(fs.readFileSync(file));
  const files = metadata(read("MODULE.bazel.lock"), cache);
  const modules = path.resolve("node_modules");
  const lock = read("package-lock.json");
  const existing = fs.existsSync(modules);
  checkNodeTree(existing ? process.cwd() : source, lock);
  const from = fs.realpathSync(
    path.join(existing ? process.cwd() : source, "node_modules"),
  );
  fs.mkdirSync(root, { mode: 0o700 });
  for (const [key, file] of files) {
    const output = path.join(root, "cache/repos/v1", key);
    fs.mkdirSync(path.dirname(output), { recursive: true });
    fs.copyFileSync(file, output, fs.constants.COPYFILE_EXCL);
  }
  if (!existing) fs.symlinkSync(from, modules, "dir");
  console.log(
    "Verified " +
      Object.keys(read("MODULE.bazel.lock").registryFileHashes).length +
      " registry entries. Prepared " +
      files.size +
      " unique manifests and verified installed package versions.",
  );
}

if (require.main === module) {
  const [dest, source, cache] = process.argv.slice(2);
  prepare(
    dest,
    source,
    cache ||
      execFileSync("bazel", ["info", "repository_cache"], {
        encoding: "utf8",
      }).trim(),
  );
}
module.exports = { metadata, checkNodeTree };
