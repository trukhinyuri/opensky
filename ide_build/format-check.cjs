// Check the same source directories as the release pipeline. Never edit sources.
const fs = require("node:fs/promises");
const path = require("node:path");
const prettier = require("prettier");

async function files(root) {
  const found = [];
  for (const entry of await fs.readdir(root, { withFileTypes: true })) {
    const file = path.join(root, entry.name);
    if (entry.isFile()) found.push(file);
    if (entry.isDirectory()) found.push(...(await files(file)));
  }
  return found.sort();
}

async function main() {
  process.chdir(path.resolve(__dirname, ".."));
  const paths = ["package.json"];
  for (const folder of ["app", "scripts", "test"]) {
    paths.push(...(await files(folder)));
  }
  paths.push(...(await files("tools")).filter((file) =>
    /^tools[\\/][^\\/]+\.js$/.test(file),
  ));
  paths.push("ide_build/unit-coverage.cjs");
  await fs.mkdir("dist", { recursive: true });
  const output = await fs.mkdtemp(path.join("dist", "format-"));
  const failed = [];
  let checked = 0;
  for (const file of paths) {
    const info = await prettier.getFileInfo(file, {
      ignorePath: ".prettierignore",
    });
    if (info.ignored || !info.inferredParser) continue;
    const options = await prettier.resolveConfig(file, { editorconfig: true });
    const text = await fs.readFile(file, "utf8");
    const rendered = await prettier.format(text, { ...options, filepath: file });
    checked++;
    if (text !== rendered) {
      failed.push(file);
      const target = path.join(output, file);
      await fs.mkdir(path.dirname(target), { recursive: true });
      await fs.writeFile(target, rendered, { flag: "wx" });
    }
  }
  console.log(JSON.stringify({ checked, failed, output }));
  if (failed.length > 0 || checked === 0) process.exitCode = 1;
}

main().catch((e) => {
  console.error(e.name, e.message);
  process.exitCode = 1;
});
