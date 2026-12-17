const { createHash } = require("node:crypto");
const { readFileSync } = require("node:fs");
const lock = require("../package-lock.json");
const checksums = require("../node_modules/electron/checksums.json");
const { version } = require("../node_modules/electron/package.json");

function verifyRuntime(file) {
  const name =
    "electron-v" +
    version +
    "-" +
    process.platform +
    "-" +
    process.arch +
    ".zip";
  if (
    lock.packages["node_modules/electron"].version !== version ||
    createHash("sha256").update(readFileSync(file)).digest("hex") !==
      checksums[name]
  ) {
    throw new Error("Local runtime does not match the locked " + name);
  }
}
if (require.main === module) verifyRuntime(process.argv[2]);
module.exports = { verifyRuntime };
