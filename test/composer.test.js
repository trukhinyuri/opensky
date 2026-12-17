const test = require("node:test");
const assert = require("node:assert/strict");
const { History, keyAction, isProgress } = require("../app/composer");
const { local } = require("../app/commands");
const { barChannels, ownsFrame } = require("../app/channels");
const {
  validShortcut,
  ShortcutBinding,
  writePreferences,
  actionSpeed,
} = require("../app/preferences");
const { saveConfig } = require("../app/providers");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

test("composing CJK text, Shift+Return and a Return outside the field never send", () => {
  const enter = { key: "Enter" };
  assert.equal(keyAction(enter, { input: true }), "send");
  for (const mod of [
    { isComposing: true },
    { keyCode: 229 },
    { shiftKey: true },
    { defaultPrevented: true },
  ]) {
    assert.equal(keyAction({ ...enter, ...mod }, { input: true }), undefined);
  }
  assert.equal(keyAction(enter, {}), undefined);
  assert.equal(keyAction(enter, { input: true, settings: true }), undefined);
});
test("Escape acts on the focused draft before stopping or hiding", () => {
  const esc = (s) => keyAction({ key: "Escape" }, s);
  assert.equal(esc({ input: true, draft: true, active: true }), "clear");
  assert.equal(esc({ input: true, active: true }), "stop");
  assert.equal(esc({ settings: true }), "back");
  assert.equal(esc({ reply: true }), "dismiss");
  assert.equal(esc({}), "hide");
});
test("voice, stop and settings work on Latin and Cyrillic keyboard layouts", () => {
  for (const metaKey of [true, false]) {
    const cmd = { metaKey, ctrlKey: !metaKey };
    for (const key of ["d", "D", "в"])
      assert.equal(keyAction({ ...cmd, key, code: "KeyD" }, {}), "voice");
    assert.equal(
      keyAction(
        { ...cmd, key: "ю", code: "Period", shiftKey: true },
        { active: true },
      ),
      "stop",
    );
    assert.equal(
      keyAction({ ...cmd, key: "б", code: "Comma" }, {}),
      "settings",
    );
    assert.equal(
      keyAction({ ...cmd, key: "d" }, { settings: true }),
      undefined,
    );
  }
});
test("Up and Down restore a draft without duplicating identical commands", () => {
  const history = new History();
  history.submit("Синий");
  history.submit("Groen");
  history.submit("Groen");
  let value = "not sent";
  for (const [move, expected] of [
    [1, "Groen"],
    [1, "Синий"],
    [1, "Синий"],
    [-1, "Groen"],
    [-1, "not sent"],
  ]) {
    value = history.step(move, value);
    assert.equal(value, expected);
  }
  assert.equal(
    keyAction({ key: "ArrowUp" }, { input: true, multiline: true }),
    undefined,
  );
  assert.equal(
    keyAction({ key: "ArrowDown" }, { input: true, selected: true }),
    undefined,
  );
  for (let i = 0; i < 32; i++) history.submit(String(i));
  assert.equal(history.items.length, 30);
});
test("a short progress message is not confused with an actual reply", () => {
  for (const text of [
    "Thinking…",
    "Checking local Whisper…",
    "Listening…",
    "double click…",
  ])
    assert(isProgress(text), text);
  for (const text of [
    "Thinking… more",
    "Still working.",
    "Click here",
    "Done with notes",
  ])
    assert(!isProgress(text), text);
});
test("clear only matches a direct instruction to remove app annotations", () => {
  for (const command of [
    "clear annotations",
    "clear all drawings",
    "убери метки",
    "очисти метки",
    "wis alle markeringen",
  ])
    assert.deepEqual(local(command), { action: "clear" });
  for (const command of [
    "clear files",
    "clear annotations and open mail",
    "удали всё",
    "wis alles",
  ])
    assert.equal(local(command), undefined);
});
test("the annotation window, iframes and stale windows cannot invoke composer channels", async () => {
  const frame = {},
    sender = { mainFrame: frame },
    win = { webContents: sender, isDestroyed: () => false };
  const calls = {};
  const ipc = {
    on: (name, fn) => {
      calls[name] = fn;
    },
    handle: (name, fn) => {
      calls[name] = fn;
    },
  };
  const channels = barChannels(ipc, () => win);
  const output = [];
  channels.on("command", (_, message) => output.push(message));
  channels.handle("settings", () => true);
  for (const event of [
    null,
    {},
    { sender, senderFrame: {} },
    { sender: {}, senderFrame: frame },
  ]) {
    calls.command(event, "blocked");
    assert.throws(() => calls.settings(event));
  }
  const event = { sender, senderFrame: frame };
  assert.equal(calls.settings(event), true);
  calls.command(event, "ok");
  win.isDestroyed = () => true;
  assert(!ownsFrame(win, event));
  calls.command(event, "late");
  assert.deepEqual(output, ["ok"]);
});
test("shortcut fallback leaves a busy combination to its original owner", () => {
  const owned = new Set(),
    driver = {
      register(s) {
        if (s === "Control+Space") return false;
        owned.add(s);
        return true;
      },
      unregister(s) {
        assert(owned.has(s));
        owned.delete(s);
      },
    };
  const binding = new ShortcutBinding(driver, () => {});
  assert.equal(binding.start("Control+Space"), "Alt+Space");
  assert.throws(() => binding.change("Control+Space"), /already in use/);
  assert.deepEqual([...owned], ["Alt+Space"]);
  assert.throws(
    () =>
      binding.change("Control+Shift+O", () => {
        throw Error("storage");
      }),
    /storage/,
  );
  assert.deepEqual([...owned], ["Alt+Space"]);
  binding.change("Control+Shift+O", () => {});
  assert.deepEqual([...owned], ["Control+Shift+O"]);
  for (const value of [
    "Shift+Q",
    "Space",
    "Escape",
    "CommandOrControl+Q",
    "Alt+Alt+K",
    "Ctrl+;",
    null,
  ])
    assert(!validShortcut(value));
});
test("action speed is independent of model speed and legacy slow preferences", () => {
  assert.equal(actionSpeed({ slow: true }), "deliberate");
  assert.equal(actionSpeed({}), "balanced");
  assert.equal(actionSpeed({ actionSpeed: "constructor" }), "balanced");
  const next = saveConfig(
    { speed: "priority", slow: true },
    {
      provider: "ollama",
      model: "local",
      actionSpeed: "fast",
      preferences: "",
    },
    {},
    {},
  );
  assert.equal(next.speed, "priority");
  assert.equal(next.actionSpeed, "fast");
  assert.equal(next.slow, false);
});
test("atomic preference replacement preserves existing data on failed serialization", (t) => {
  const dir = fs.mkdtempSync(
    path.join(os.tmpdir(), "opensky-preference-test-"),
  );
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "preferences.json");
  const data = {
    provider: "custom",
    models: { custom: "fixture" },
    preferences: "Nederlands",
  };
  writePreferences(file, data);
  assert.throws(() => writePreferences(file, { bad: 1n }));
  assert.deepEqual(JSON.parse(fs.readFileSync(file)), data);
  assert.deepEqual(fs.readdirSync(dir), ["preferences.json"]);
  if (process.platform !== "win32")
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
});
