const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const vm = require("node:vm");
const path = require("node:path");
const { script, tick } = require("./renderer-fixture");
const { Updates } = require("../app/updates");
const { ShortcutBinding } = require("../app/preferences");
const { Guard } = require("../app/controls/guard");

function isolated(file, deps, globals = {}) {
  const module = { exports: {} };
  function lookup(name) {
    assert.ok(Object.hasOwn(deps, name), "Unexpected dependency: " + name);
    return deps[name];
  }
  lookup.resolve = (name) => {
    assert.equal(name, "./label-worker");
    return "fixture-worker";
  };
  script(vm.createContext({ module, require: lookup, ...globals }), file);
  return module.exports;
}

test("permission reporting distinguishes policy restrictions, missing tools and empty search paths", () => {
  const env = { PATH: ["", "/mock/a", "/mock/b"].join(path.delimiter) };
  const deps = {
    "node:path": path,
    "node:fs": {
      constants: { X_OK: 1 },
      accessSync(name, mode) {
        assert.equal(mode, 1);
        if (name !== path.join("/mock/b", "xdotool"))
          throw Error("not present");
      },
    },
  };
  const { permissions } = isolated("permissions.js", deps, {
    process: { env },
  });
  assert.equal(permissions("linux", {}, false).input, "ready");
  env.PATH = "";
  assert.equal(permissions("linux", {}, false).input, "help");
  const system = {
    getMediaAccessStatus: () => "restricted",
    isTrustedAccessibilityClient: () => true,
  };
  assert.equal(permissions("darwin", system, false).mic, "restricted");
});

test("platform access falls back to no adapter on an unsupported system", async () => {
  const deps = { "node:worker_threads": {}, "./windows": {}, "./linux": {} };
  for (const platform of ["linux", "win32", "darwin", "unsupported"]) {
    const { platformAccess } = isolated("controls/platform.js", deps, {
      process: { platform },
      setTimeout,
      clearTimeout,
      AbortController,
    });
    const access = platformAccess();
    if (platform === "unsupported") {
      assert.equal(await access.run("press"), null);
    } else if (platform === "darwin") {
      assert.equal(typeof access.adapter.snapshot, "function");
    } else {
      assert.equal(access.limit, platform === "win32" ? 2000 : 900);
    }
    access.close();
  }
  const windows = require("../app/controls/windows").createAdapter(() => {
    throw Error("helper unavailable");
  });
  assert.equal(await windows.snapshot({}), null);
});

test("no shortcut remains active if every binding is unavailable", () => {
  let attempts = 0;
  const binding = new ShortcutBinding(
    {
      register() {
        attempts++;
        return false;
      },
    },
    () => {},
  );
  assert.throws(() => binding.change("Space"), /modifier/);
  assert.equal(attempts, 0);
  assert.equal(binding.start("Control+Space"), "");
  assert.equal(attempts, 3);
});

test("a takeover during a slow native press prevents any retry", async () => {
  const taken = Promise.withResolvers();
  let pending = false,
    checks = 0,
    presses = 0;
  const access = {
    close() {
      if (pending) taken.resolve(false);
    },
    async run(method) {
      if (method === "snapshot")
        return {
          window: "mock-window",
          controls: [
            {
              id: "mock",
              role: "button",
              name: "Apply",
              x: 400,
              y: 480,
              width: 200,
              height: 40,
            },
          ],
        };
      assert.equal(method, "press");
      presses++;
      pending = true;
      return taken.promise;
    },
  };
  const guard = new Guard({
    access,
    bounds: () => ({ x: 0, y: 0, width: 1000, height: 1000 }),
    read: async () => "before",
    patchMatches: (a, b) => a === b,
  });
  await guard.observe("before", true);
  try {
    await assert.rejects(
      guard.before({ action: "click", x: 500, y: 500 }, () => {
        checks++;
        if (pending) throw Error("user takeover");
      }),
      /user takeover/,
    );
    assert.equal(presses, 1);
    assert.ok(checks >= 3);
  } finally {
    taken.resolve(false);
    guard.reset();
  }
  assert.equal(await guard.observe("", true), "");
  assert.equal(guard.observation, null);
});

test("OCR rejects oversized input and releases a worker on completion or cancellation", async () => {
  let worker,
    count = 0;
  class Worker extends EventEmitter {
    constructor(id, options) {
      super();
      assert.equal(id, "fixture-worker");
      assert.equal(Object.keys(options.env).length, 0);
      count++;
      worker = this;
    }
    terminate() {
      this.done = true;
    }
  }
  let size = { width: 3000, height: 2000 };
  const image = {
    getSize: () => size,
    toBitmap: () => new Uint8Array(4),
  };
  const deps = {
    "node:worker_threads": { Worker },
    electron: { nativeImage: { createFromDataURL: () => image } },
  };
  const { readWords, readLabel } = isolated("pointing.js", deps, {
    setTimeout,
    clearTimeout,
  });
  assert.equal(await readWords("large"), null);
  assert.equal(count, 0);
  size = { width: 100, height: 100 };
  const lookup = readLabel("small", "apply button");
  const glyph = { top: 20, bottom: 40, left: 10, right: 30 };
  worker.emit("message", [
    { text: "ii", confidence: 0.4, flags: 0, rect: glyph },
    { text: "apply", confidence: 0.9, flags: 2, rect: glyph },
  ]);
  assert.deepEqual({ ...(await lookup) }, { x: 200, y: 300 });
  assert.ok(worker.done);
  const stop = new AbortController();
  const canceled = readWords("small", stop.signal);
  stop.abort();
  assert.equal(await canceled, null);
  assert.ok(worker.done);
  image.toBitmap = () => {
    throw Error("invalid image");
  };
  assert.equal(await readWords("broken"), null);
});

test("an active session blocks a restart and update errors never trigger an installation", async () => {
  const notes = [],
    urls = [];
  const engine = Object.assign(new EventEmitter(), {
    setFeedURL() {},
    checkForUpdates: async () => ({ isUpdateAvailable: false }),
    quitAndInstall() {
      assert.fail("no install allowed");
    },
  });
  const updates = new Updates({
    app: { getVersion: () => "1.0.0", isPackaged: true },
    dialog: {
      async showMessageBox({ message }) {
        notes.push(message);
        return { response: 0 };
      },
    },
    shell: { openExternal: async (url) => urls.push(url) },
    engine: () => engine,
    busy: () => true,
    platform: "darwin",
    arch: "arm64",
    request: async () => Response.json([]),
  });
  await updates.check();
  assert.ok(notes.at(-1).includes("up to date"));
  updates.ready = { version: "1.1.0" };
  await updates.check();
  assert.equal(notes.at(-1), "Update downloaded");
  await assert.rejects(updates.download(updates.ready), /unavailable/);
  engine.emit("error", Error("delayed rejection"));
  await tick();
  assert.equal(updates.ready, null);
  assert.equal(urls.length, 1);
  updates.request = async () => {
    throw Error("offline");
  };
  await updates.check();
  assert.equal(updates.checking, false);
  assert.equal(urls.length, 2);
  assert.ok(urls.every((s) => new URL(s).hostname === "github.com"));
});

test("scheduled update checks stop cleanly and a notice click requests a manual review", async () => {
  const timers = [];
  const start = (fn, ms) => {
    const item = {
      fn,
      ms,
      unref() {
        this.unreferenced = true;
      },
    };
    timers.push(item);
    return item;
  };
  const cancel = (job) => {
    if (job) job.stopped = true;
  };
  const { Updates: Manager } = isolated(
    "updates.js",
    {
      "./i18n": { translate: (_lang, value) => value },
    },
    {
      setTimeout: start,
      setInterval: start,
      clearTimeout: cancel,
      clearInterval: cancel,
    },
  );
  let notice;
  class Notification extends EventEmitter {
    static isSupported() {
      return true;
    }
    show() {
      notice = this;
    }
  }
  const tx = new Manager({
    app: { getVersion: () => "0.8.0", isPackaged: true },
    Notification,
    platform: "darwin",
    arch: "arm64",
    request: async () => {
      throw Error("unexpected remote lookup");
    },
  });
  tx.ready = { version: "0.9.0" };
  tx.schedule(true);
  assert.deepEqual(
    timers.map((t) => t.ms),
    [30000, 86400000],
  );
  assert.ok(timers.every((t) => t.unreferenced));
  await timers[0].fn();
  const first = notice;
  assert.ok(first);
  await timers[1].fn();
  assert.equal(notice, first);
  const modes = [];
  tx.check = (manual = true) => modes.push(manual);
  notice.emit("click");
  assert.deepEqual(modes, [true]);
  tx.schedule(false);
  assert.ok(timers.every((t) => t.stopped));
  assert.equal(tx.enabled, false);
});

test("a late rejected update invalidates the pending version even when the error dialog fails", async () => {
  const engine = new EventEmitter();
  engine.setFeedURL = () => {};
  engine.checkForUpdates = async () => null;
  const { Updates: Manager } = isolated("updates.js", {
    "./i18n": { translate: (_lang, value) => value },
    "electron-updater": { autoUpdater: engine },
  });
  const updates = new Manager({
    app: { getVersion: () => "0.8.0" },
    platform: "linux",
    arch: "x64",
    request: async () => {
      throw Error("unexpected remote lookup");
    },
  });
  await assert.rejects(updates.download({ version: "0.9.0" }), /unavailable/);
  assert.equal(engine.autoDownload, false);
  assert.equal(engine.autoInstallOnAppQuit, false);
  let shown = 0;
  updates.failure = async () => {
    shown++;
    throw Error("dialog closed");
  };
  updates.ready = { version: "0.9.0" };
  engine.emit("error", Error("unverified"));
  engine.emit("error", Error("duplicate"));
  await tick();
  assert.equal(updates.ready, null);
  assert.equal(shown, 1);
});

test("an unavailable OCR module returns no targets and never reads a model", async () => {
  const results = [];
  isolated("label-worker.js", {
    "node:worker_threads": {
      parentPort: { postMessage: (words) => results.push(Array.from(words)) },
      workerData: {},
    },
    "node:fs": { readFileSync: () => assert.fail("must not read a model") },
    "node:path": path,
    "node:zlib": { gunzipSync: () => assert.fail("must not unpack a model") },
  });
  await tick();
  assert.deepEqual(results, [[]]);
});

test("concurrent manual update checks share one attempt and recover after an unavailable catalog", async () => {
  const { findUpdate } = require("../app/updates");
  const { muteSession } = require("../app/voice-lifecycle");
  assert.doesNotThrow(() => muteSession(null));
  assert.throws(
    () => findUpdate(null, "0.8.0", "linux", "x64"),
    /Unexpected release/,
  );
  assert.throws(
    () => findUpdate([], "bad", "linux", "x64"),
    /Unexpected release/,
  );
  let entered = 0,
    dialogs = 0;
  const updates = new Updates({
    app: { getVersion: () => "0.8.0" },
    dialog: {
      showMessageBox: async () => {
        dialogs++;
        return { response: 1 };
      },
    },
    request: async () => {
      entered++;
      return { ok: false };
    },
  });
  await Promise.all([updates.check(), updates.check()]);
  assert.equal(entered, 1);
  assert.equal(dialogs, 1);
  assert.equal(updates.checking, false);
  await assert.rejects(updates.latest(), /Cannot reach/);
  assert.equal(entered, 2);
});

test("unknown display geometry and inconsistent bitmaps never authorize an action", () => {
  let size = { width: 0, height: 0 };
  const bytes = { a: Buffer.alloc(0), b: Buffer.alloc(0) };
  const { patchMatches } = isolated("controls/patch.js", {
    electron: {
      nativeImage: {
        createFromDataURL: (id) => ({
          isEmpty: () => false,
          getSize: () => size,
          toBitmap: () => bytes[id],
        }),
      },
    },
  });
  const step = { action: "scroll", dy: 80 };
  assert.throws(() => patchMatches("a", "b", step), /Cannot check/);
  size = { width: 1, height: 1 };
  assert.equal(patchMatches("a", "b", step), false);
  bytes.a = Buffer.alloc(4);
  assert.equal(patchMatches("a", "b", step), false);
  bytes.b = Buffer.alloc(4);
  assert.equal(patchMatches("a", "b", step), true);
});

test("no-op input preserves drafts, installation state and controller position", () => {
  const { History } = require("../app/composer");
  const { watchMovement } = require("../app/input-guard");
  const { translate } = require("../app/i18n");
  const { pointTarget, hints } = require("../app/controls/map");
  const { matchLabel } = require("../app/pointing");
  const h = new History();
  h.submit("a previous entry");
  assert.equal(h.step(-1, "draft"), "draft");
  const unchanged = watchMovement("controller");
  assert.equal(unchanged({ x: 0, y: 0 }, 0), false);
  assert.equal(unchanged({ x: 0, y: 0 }, 55), false);
  assert.equal(unchanged({ x: 100, y: 0 }, 66), true);
  assert.equal(
    translate("en", "value {present} {absent}", { present: 42 }),
    "value 42 {absent}",
  );
  assert.equal(pointTarget(false), undefined);
  assert.equal(hints([]), "");
  assert.equal(matchLabel([], "x button", 500, 500), null);
  assert.equal(matchLabel([], "非表示", 500, 500), null);
  const events = [];
  const binding = new ShortcutBinding(
    {
      register: (key) => {
        events.push(key);
        return true;
      },
      unregister: () => assert.fail("unchanged key"),
    },
    () => {},
  );
  const key = "Control+Shift+B";
  binding.change(key);
  binding.change(key, () => events.push("committed"));
  binding.change(key);
  assert.deepEqual(events, [key, "committed"]);
});

test("an indeterminate microphone or absent screenshot utility stays actionable", () => {
  const { permissions } = require("../app/permissions");
  const system = {
    isTrustedAccessibilityClient: () => false,
    getMediaAccessStatus: () => "not-determined",
  };
  assert.equal(permissions("darwin", system, false, {}).mic, "allow");
  const status = permissions("linux", {}, true, {}, (name) => name !== "grim");
  assert.equal(status.screen, "help");
  assert.equal(status.input, "ready");
  assert.match(status.screenDetail, /grim/);
});

test("missing capture data or a changed window never authorizes a target", async () => {
  const frames = [];
  const owner = { name: "window" };
  const guard = new Guard({
    access: {
      close() {},
      run() {
        assert.fail("no bounds available");
      },
    },
    owner: () => owner,
    bounds: () => null,
    read: async () => frames.shift(),
    patchMatches: (a, b) => a === b,
  });
  assert.deepEqual(await guard.map(), []);
  const step = { action: "type", text: "fixture" };
  assert.equal(await guard.after(step, false), "");
  await assert.rejects(
    guard.before(step, async () => {}),
    /target changed/,
  );
  frames.push("captured", "captured");
  const ready = await guard.before(step, async () => {});
  assert.equal(ready.frame, "captured");
  assert.equal(ready.baseline.owner, owner);
  await assert.rejects(guard.after(step, false), /No current screen/);
  guard.reset();
});

test("worker cancellation before confirmation sends no permission request", async () => {
  const port = new EventEmitter();
  const messages = [];
  port.postMessage = (value) => messages.push(value);
  const aborted = new Int32Array(new SharedArrayBuffer(8));
  isolated("controls/worker.js", {
    "node:worker_threads": { parentPort: port },
    "./mac": {
      press: ({ beforePress }) => {
        Atomics.store(aborted, 0, 1);
        return beforePress();
      },
    },
  });
  port.emit("message", { method: "press", target: {}, aborted });
  await tick();
  assert.deepEqual(messages, [false]);
});

test("the accessibility adapter rejects an activation without its final input check", async () => {
  const { Access, macAdapter } = require("../app/controls/platform");
  let instance;
  class FakeWorker extends EventEmitter {
    constructor() {
      super();
      instance = this;
    }
    postMessage({ method }) {
      if (method === "close") return this.emit("exit", 0);
      queueMicrotask(() =>
        this.emit(
          "message",
          method === "press" ? "beforePress" : { controls: [] },
        ),
      );
    }
    terminate() {}
  }
  const raw = macAdapter(FakeWorker);
  const { signal } = new AbortController();
  await raw.snapshot({ signal });
  assert.equal(await raw.press({ signal }), null);
  instance.emit("exit", 0);
  assert.equal(await raw.matches({ signal }), null);
  const next = macAdapter(FakeWorker);
  await next.snapshot({ signal });
  instance.emit("error", Error("closed"));
  assert.equal(await next.matches({ signal }), null);
  const access = new Access({
    snapshot: async () => {
      throw Error("not available");
    },
  });
  assert.equal(await access.run("snapshot"), null);
});

test("Windows input requires a valid control, a successful helper exit and a live final check", async () => {
  const { createAdapter } = require("../app/controls/windows");
  const { PassThrough } = require("node:stream");
  const window = "a".repeat(64);
  const control = {
    id: "b".repeat(64),
    name: "Continue",
    role: "button",
    x: 10,
    y: 10,
    width: 60,
    height: 18,
  };
  for (const phase of ["missing", "declined", "late", "failed"]) {
    const child = Object.assign(new EventEmitter(), {
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      exitCode: null,
      kill() {},
    });
    const writes = [];
    child.stdin.on("data", (chunk) => writes.push(String(chunk)));
    const adapter = createAdapter(() => child);
    const wait = Promise.withResolvers();
    const request = adapter.press({
      window,
      control: phase === "missing" ? null : control,
      check: () => (phase === "declined" ? false : wait.promise),
    });
    if (phase !== "missing") {
      child.stdout.write(
        JSON.stringify({ window, controls: [control] }) + "\n",
      );
      if (phase === "late") child.emit("close", 1);
      wait.resolve(true);
      await tick();
      if (phase === "failed") {
        child.stdout.write("true\n");
        child.emit("close", 2);
      }
    }
    assert.equal(await request, false);
    if (phase !== "failed")
      assert.equal(
        writes.some((x) => x.includes("invoke")),
        false,
      );
    if (phase === "missing") assert.deepEqual(writes, []);
  }
});

test("a local Linux selection is checked before clicking and sends each text step as a single unit", async () => {
  const { executeBatch } = require("../app/controls/execute");
  const received = [];
  let point = { x: 0, y: 0 },
    checks = 0;
  const driver = {
    hypr: true,
    typing: () => false,
    move: (next) => {
      point = next;
    },
    click: () => received.push("selected"),
    type: (text) => received.push(text),
  };
  const options = {
    localOnly: true,
    platform: "linux",
    bounds: { x: 0, y: 0, width: 100, height: 100 },
    driver,
    guard: { owner: () => null },
    cursor: async () => {
      checks++;
      return point;
    },
    visibility: { park: () => false },
    mode: "mouse",
    pace: { frames: 1, textChunk: 1, typePause: 0 },
    active: () => true,
    focused: () => false,
    canControl: () => true,
    status() {},
    tr: (s) => s,
    clearOverlay() {},
    delay: async () => {},
  };
  const message = "One local line";
  await executeBatch(
    [
      { action: "click", x: 200, y: 200 },
      { action: "type", text: message },
    ],
    options,
  );
  assert.deepEqual(received, ["selected", message]);
  assert.ok(checks > 4);
});

test("missing language labels fall back to codes and conflicting local commands fail validation", () => {
  const noNames = {
    DisplayNames: class {
      of() {
        return undefined;
      }
    },
  };
  const { languageInstructions } = isolated(
    "languages.js",
    { "./phrases.json": {} },
    { Intl: noNames },
  );
  assert.match(languageInstructions("en"), /\ben\b/);
  assert.throws(
    () =>
      isolated("languages.js", {
        "./phrases.json": {
          en: {
            up: "test collision",
            down: "test collision",
            calculator: "calculator",
            browser: "browser",
          },
        },
      }),
    /Conflicting shortcut/,
  );
});

test("the platform adapter drops a superseded lookup without discarding its replacement", async () => {
  const { Access } = require("../app/controls/platform");
  const first = Promise.withResolvers(),
    second = Promise.withResolvers();
  let calls = 0;
  const api = new Access({
    snapshot: () => (++calls === 1 ? first.promise : second.promise),
  });
  const old = api.run("snapshot");
  const latest = api.run("snapshot");
  first.resolve("expired");
  assert.equal(await old, null);
  assert.ok(api.pending);
  second.resolve("current");
  assert.equal(await latest, "current");
  assert.equal(api.pending, null);
});

test("the platform prompt follows the simulated runtime and the helper retains no reference to a real socket", () => {
  for (const [platform, title] of [
    ["darwin", "macOS"],
    ["linux", "Linux"],
    ["win32", "Windows"],
  ]) {
    const api = isolated(
      "realtime.js",
      { ws: class {}, "./commands": { tool: {}, validate: () => [] } },
      { process: { platform } },
    );
    assert.ok(api.instructions.includes("on " + title + "."));
  }
});

test("a label above the first display row is moved down into view", () => {
  const { page } = require("./renderer-fixture");
  const view = page();
  const listeners = {};
  const make = view.document.createElement;
  view.document.createElement = (tag) => {
    const element = make(tag);
    if (tag === "span") {
      const bounds = element.getBoundingClientRect.bind(element);
      element.getBoundingClientRect = () => ({ ...bounds(), top: -18, y: -18 });
    }
    return element;
  };
  const run = vm.createContext({
    ...view,
    innerWidth: 800,
    innerHeight: 600,
    marks: {
      on: (key, fn) => {
        listeners[key] = fn;
      },
      hover() {},
      dismiss() {},
    },
  });
  script(run, "overlay.js");
  listeners.mark({ action: "box", x: 0, y: 0, w: 50, h: 30, text: "Above" });
  assert.equal(
    view.document.body.children[0].querySelector("span").style.top,
    "26px",
  );
});

test("a Windows response that arrives after the deadline cannot request invocation", async () => {
  const { PassThrough } = require("node:stream");
  const child = Object.assign(new EventEmitter(), {
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    exitCode: null,
    kill() {},
  });
  let now = 0;
  const api = isolated(
    "controls/windows.js",
    {
      "node:path": path,
      "node:child_process": { spawn: () => child },
      "./map": require("../app/controls/map"),
    },
    {
      process: { pid: 44, platform: "win32", env: {} },
      setTimeout,
      clearTimeout,
      performance: { now: () => now },
      Buffer,
    },
  );
  const writes = [];
  child.stdin.on("data", (bytes) => writes.push(bytes.toString()));
  const control = {
    id: "a".repeat(64),
    role: "button",
    name: "Cancel",
    x: 1,
    y: 2,
    width: 90,
    height: 29,
  };
  const window = "b".repeat(64);
  const request = new AbortController();
  const action = api.createAdapter().press({
    window,
    control,
    signal: request.signal,
    check: async () => {
      assert.equal(request.signal.aborted, false);
      now = 2100;
      return true;
    },
  });
  child.stdout.write(JSON.stringify({ window, controls: [control] }) + "\n");
  assert.equal(await action, false);
  assert.equal(writes.length, 1);
  assert.equal(writes[0].includes("invoke"), false);
});
