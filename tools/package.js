// A local, offline release. Work only with Bazel's declared inputs. In
// particular, electron-builder must never look for .env, credentials, a
// signing identity, or a remote release in the developer's working tree.
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const { execFileSync } = require("node:child_process");
const { verifyRuntime } = require("./runtime");
const [runtime, glass, output] = process.argv
  .slice(2)
  .map((file) => path.resolve(file));

function command(program, args, options = {}) {
  execFileSync(program, args, { stdio: "inherit", ...options });
}

function main() {
  if (process.platform !== "darwin")
    throw Error("This release requires macOS.");
  verifyRuntime(runtime);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-package-"));
  try {
    // Materialize runfile symlinks before building the asar. A link to an
    // input tree must never point back to the source checkout from a bundle.
    for (const entry of [
      "app",
      "packaging",
      "assets",
      "node_modules",
      "scripts/verify-package.js",
      "package.json",
      "package-lock.json",
      "LICENSE",
    ]) {
      fs.cpSync(entry, path.join(dir, entry), {
        recursive: true,
        dereference: true,
      });
    }
    const into = (name) => path.join(dir, name);
    const pkg = JSON.parse(fs.readFileSync(into("package.json")));
    pkg.build.publish = null;
    pkg.build.electronDist = runtime;
    pkg.build.mac.identity = "-";
    pkg.build.mac.notarize = false;
    pkg.build.extraResources.push("OpenSkyGlass.dylib");
    fs.copyFileSync(glass, into("OpenSkyGlass.dylib"));
    fs.mkdirSync(into("Opensky.iconset"));
    for (const size of [16, 32, 128, 256, 512]) {
      for (const scale of [1, 2]) {
        command(
          "/usr/bin/sips",
          [
            "-z",
            String(size * scale),
            String(size * scale),
            "assets/icon.png",
            "--out",
            into(
              "Opensky.iconset/icon_" +
                size +
                "x" +
                size +
                (scale === 1 ? "" : "@2x") +
                ".png",
            ),
          ],
          { stdio: "pipe" },
        );
      }
    }
    command("/usr/bin/iconutil", ["-c", "icns", into("Opensky.iconset")]);
    pkg.build.mac.icon = "Opensky.icns";
    fs.writeFileSync(into("package.json"), JSON.stringify(pkg));
    const env = {
      HOME: dir,
      PATH: process.env.PATH,
      TMPDIR: dir,
      LANG: "en_US.UTF-8",
      CSC_IDENTITY_AUTO_DISCOVERY: "false",
      npm_config_offline: "true",
      npm_config_audit: "false",
      npm_config_fund: "false",
    };
    command(
      process.execPath,
      [
        "node_modules/electron-builder/cli.js",
        "--mac",
        "--dir",
        "--publish",
        "never",
      ],
      { cwd: dir, env },
    );
    const built = fs
      .readdirSync(into("dist"))
      .find((s) => /^mac(-arm64|-x64)?$/.test(s));
    const bundle = into("dist/" + built + "/Opensky.app");
    command("/usr/bin/codesign", ["--verify", "--strict", "--deep", bundle]);
    command("/usr/bin/ditto", [
      "-c",
      "-k",
      "--sequesterRsrc",
      "--keepParent",
      bundle,
      output,
    ]);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
main();
