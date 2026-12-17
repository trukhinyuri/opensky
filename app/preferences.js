const fs = require("node:fs");
const { randomUUID } = require("node:crypto");

const speeds = {
  deliberate: {
    frames: 16,
    interval: 12,
    pause: 250,
    textChunk: 16,
    typePause: 40,
  },
  balanced: {
    frames: 6,
    interval: 10,
    pause: 80,
    textChunk: 42,
    typePause: 22,
  },
  fast: { frames: 1, interval: 0, pause: 55, textChunk: 60, typePause: 12 },
};
function actionSpeed(config) {
  return Object.hasOwn(speeds, config.actionSpeed)
    ? config.actionSpeed
    : config.slow
      ? "deliberate"
      : "balanced";
}
function writePreferences(file, data) {
  const staging = file + "." + randomUUID() + ".tmp";
  try {
    fs.writeFileSync(staging, JSON.stringify(data), {
      flag: "wx",
      mode: 0o600,
      flush: true,
    });
    fs.renameSync(staging, file);
  } finally {
    fs.rmSync(staging, { force: true });
  }
}
function validShortcut(value) {
  if (typeof value !== "string" || value.length > 58) return false;
  const parts = value.split("+");
  const key = parts.pop();
  if (!/^(Space|[A-Z0-9]|F(?:[1-9]|1[0-9]|2[0-4]))$/.test(key)) return false;
  if (
    !parts.length ||
    new Set(parts).size !== parts.length ||
    !parts.every((m) =>
      ["CommandOrControl", "Control", "Shift", "Alt"].includes(m),
    )
  )
    return false;
  if (
    parts.length === 1 &&
    (parts[0] === "Shift" ||
      (parts[0] === "CommandOrControl" && key !== "Space"))
  )
    return false;
  return true;
}

class ShortcutBinding {
  constructor(driver, onToggle) {
    this.driver = driver;
    this.toggle = onToggle;
  }
  change(next, commit) {
    if (!validShortcut(next))
      throw Error(
        "Choose a shortcut with a modifier and a letter, number or Space.",
      );
    if (next === this.active) return commit?.();
    if (!this.driver.register(next, this.toggle))
      throw Error("This shortcut is already in use.");
    try {
      commit?.();
    } catch (e) {
      this.driver.unregister(next);
      throw e;
    }
    if (this.active) this.driver.unregister(this.active);
    this.active = next;
  }
  start(saved) {
    for (const value of new Set([
      saved,
      "Control+Space",
      "Alt+Space",
      "CommandOrControl+Shift+Space",
    ])) {
      if (!validShortcut(value)) continue;
      try {
        this.change(value);
        return this.active;
      } catch {
        /* Try the next free combination. */
      }
    }
    return "";
  }
}
module.exports = {
  actionSpeed,
  speeds,
  validShortcut,
  ShortcutBinding,
  writePreferences,
};
