// Exercise dispatch boundaries with recording objects. No native module is loaded.
const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const path = require("node:path");
const { EventEmitter, once } = require("node:events");
const { Worker } = require("node:worker_threads");
const { script } = require("./renderer-fixture");

function loadAdapter(file, platform, imports, globals = {}) {
  const module = { exports: {} };
  const context = vm.createContext({
    ...globals,
    module,
    __dirname: path.resolve(__dirname, "..", "app"),
    Buffer,
    performance,
    process: {
      platform,
      pid: 1500,
      env: {},
      resourcesPath: "/example",
      ...globals.process,
    },
    require(name) {
      assert.ok(Object.hasOwn(imports, name), "Disallowed module: " + name);
      return imports[name];
    },
  });
  script(context, file);
  return module.exports;
}

test("macOS input releases each event and keeps complete Unicode code points together", () => {
  const posted = [],
    released = [],
    typed = [],
    masks = [];
  const symbols = {
    CGEventCreateKeyboardEvent: (_, key, down) => ({ key, down }),
    CGEventKeyboardSetUnicodeString: (event, size, buffer) => {
      assert.equal(buffer.length, size * 2);
      if (event.down) typed.push(buffer.toString("utf16le"));
    },
    CGEventCreateMouseEvent: (_, kind, at, button) => ({ kind, at, button }),
    CGEventSetIntegerValueField: (event, _, count) => {
      event.count = count;
    },
    CGEventCreateScrollWheelEvent: (...args) => ({ wheel: args.at(-1) }),
    CGEventSetFlags: (_, flag) => masks.push(flag),
    CGEventPost: (_, event) => posted.push(event),
    CFRelease: (event) => released.push(event),
    CGEventSourceCounterForEventType: () => 42,
    CGEventSourceSecondsSinceLastEventType: () => 0.01,
  };
  const lib = {
    func(signature) {
      const name = signature.match(/(?:CGEvent|CFRelease)\w*/)[0];
      assert.equal(typeof symbols[name], "function");
      return symbols[name];
    },
  };
  const driver = loadAdapter("native.js", "darwin", {
    koffi: { load: () => lib, struct: () => ({}) },
    "./input-guard": {},
  });
  assert.equal(driver.keyCount(), 42);
  assert.equal(driver.typing(), true);
  const sentence = "abcdefghijk🚀Пример\nтекста";
  driver.type("");
  assert.equal(typed.length, 0);
  assert.throws(() => driver.press("not-a-shortcut"), /Unsupported shortcut/);
  driver.type(sentence);
  assert.equal(typed.join(""), sentence);
  assert.ok(
    typed.every((part) => [...part].length <= 12 && part.isWellFormed()),
  );
  driver.press("primary+shift+a");
  assert.deepEqual(
    masks.slice(-6),
    [1048576, 1179648, 1179648, 1179648, 1048576, 0],
  );
  driver.move({ x: -3, y: 12 });
  driver.click({ x: 20, y: 5 }, "right", 2);
  driver.click({ x: 3, y: -5 }, "left", 1);
  driver.scroll(-40);
  assert.deepEqual(
    posted.slice(-8).map((e) => e.kind ?? e.wheel),
    [5, 3, 4, 3, 4, 1, 2, 40],
  );
  assert.deepEqual(
    posted.slice(-7, -3).map((e) => e.count),
    [1, 1, 2, 2],
  );
  assert.deepEqual(posted, released);
});

test("Windows propagates denied moves and emits matched mouse button pairs", () => {
  const flags = [];
  const lib = {
    func(name) {
      if (name.includes("SetCursorPos")) return () => 0;
      if (name.includes("mouse_event")) return (flag) => flags.push(flag);
      if (name.includes("SendInput")) return () => 0;
      return () => 1;
    },
  };
  const driver = loadAdapter("native.js", "win32", {
    koffi: { load: () => lib },
    "./input-guard": { windowsTyping: (held) => !!held(13) },
  });
  assert.throws(() => driver.move({ x: 3, y: 4 }), /could not move/);
  assert.throws(() => driver.type("x"), /blocked input/);
  assert.equal(driver.typing(), true);
  driver.click(null, "left", 2);
  driver.click(null, "right", 1);
  driver.scroll(-20);
  assert.deepEqual(flags, [2, 4, 2, 4, 8, 16, 2048]);
});

test("macOS material rejects invalid geometry before crossing the native boundary", () => {
  const sets = [];
  let present = true;
  let rejectSurface = false;
  const deps = {
    "node:path": path,
    "node:fs": { existsSync: () => present },
    koffi: {
      decode: () => "fixture",
      load: () => ({
        func: (signature) =>
          signature.includes("PID")
            ? () => 45
            : (...args) => {
                sets.push(args);
                return !rejectSurface;
              },
      }),
    },
  };
  const win = {
    getNativeWindowHandle: () => Buffer.alloc(8),
    isDestroyed: () => false,
    getContentBounds: () => ({ width: 60, height: 30 }),
  };
  assert.equal(
    loadAdapter("glass.js", "linux", deps).makeGlass(win, false),
    null,
  );
  const { makeGlass } = loadAdapter("glass.js", "darwin", deps);
  const set = makeGlass(win, true);
  assert.equal(set.frontmost(), 45);
  assert.equal(set(null), false);
  assert.equal(
    set([
      [0, 0, 40, 28, 8],
      [0, 0, 100, 30, 5],
      [0, NaN, 1, 1, 0],
    ]),
    true,
  );
  assert.deepEqual(sets[0], ["fixture", 0, 0, 0, 40, 28, 8]);
  for (const row of sets.slice(1))
    assert.deepEqual(row.slice(2), [0, 0, 0, 0, 0]);
  rejectSurface = true;
  assert.equal(set([[0, 0, 22, 18, 2]]), false);
  win.isDestroyed = () => true;
  assert.equal(set([]), false);
  present = false;
  assert.equal(makeGlass(win, false), null);
});

test("Linux text goes only to stdin and a failed display tool is surfaced", async () => {
  const events = [];
  let failure;
  const child = {
    execFile(file, args, options, callback) {
      assert.equal(options.timeout, 6000);
      return {
        stdin: {
          on() {},
          end(input) {
            events.push([file, Array.from(args), input]);
            callback(failure, Buffer.from("ok"));
          },
        },
      };
    },
    spawn(file, args, options) {
      assert.equal(options.detached, true);
      const proc = new EventEmitter();
      proc.unref = () => {};
      queueMicrotask(() =>
        proc.emit(file === "gnome-calculator" ? "spawn" : "error"),
      );
      return proc;
    },
  };
  const { linux } = loadAdapter("linux.js", "linux", {
    "node:os": { homedir: () => "/fixture" },
    "node:child_process": child,
  });
  const adapter = linux({});
  await adapter.type("только текст");
  assert.equal(events[0][2], "только текст");
  assert.ok(!events[0][1].includes("только текст"));
  await adapter.move({ x: -3, y: 20 });
  await adapter.click(null, "right", 2);
  await adapter.scroll(-110);
  assert.equal(events.at(-1)[1].at(-1), "4");
  await adapter.launch("calculator");
  await assert.rejects(adapter.launch("notes"), /Could not open/);
  assert.throws(() => adapter.launch("unknown"), /Unknown/);
  failure = { code: "ENOENT" };
  await assert.rejects(adapter.scroll(120), /Install/);
  failure = { code: "EPERM" };
  await assert.rejects(adapter.click(null, "left", 1), /permissions/);
  const display = linux(
    { HYPRLAND_INSTANCE_SIGNATURE: "mock" },
    async (_, args) =>
      args.includes("cursorpos") ? '{"x":-35,"y":19}' : Buffer.from("ok"),
  );
  assert.equal((await display.cursor()).x, -35);
  assert.equal((await display.screenshot("mock")).toString(), "ok");
  await display.release();
});

test(
  "OCR worker alters only the synthetic image plane and returns a word list",
  {
    timeout: 20000,
  },
  async (t) => {
    const width = 64,
      height = 48;
    const data = new Uint8ClampedArray(
      new SharedArrayBuffer(width * height * 4),
    );
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    const center = 4 * (width * 20 + 24);
    data.fill(255, center, center + 3);
    const worker = new Worker(require.resolve("../app/label-worker"), {
      workerData: { width, height, data },
    });
    t.after(() => worker.terminate());
    const [words] = await once(worker, "message");
    assert.ok(Array.isArray(words));
    assert.deepEqual(Array.from(data.slice(0, 4)), [255, 255, 255, 255]);
    assert.deepEqual(
      Array.from(data.slice(center, center + 4)),
      [0, 0, 0, 255],
    );
  },
);

test("a broken native material library leaves the portable panel available", () => {
  const { makeGlass } = loadAdapter("glass.js", "darwin", {
    "node:path": path,
    "node:fs": { existsSync: () => true },
    koffi: {
      load() {
        throw Error("bad library");
      },
    },
  });
  assert.equal(makeGlass({}, false), null);
});

function accessibilityFixture(faults = {}) {
  const processID = 1234;
  const group = {
    pid: processID,
    AXRole: "AXGroup",
    AXChildren: [],
    AXTitle: "private",
  };
  const hidden = {
    pid: processID,
    AXRole: "AXGroup",
    AXHidden: true,
    AXChildren: [],
  };
  const win = {
    pid: processID,
    AXRole: "AXWindow",
    AXChildren: [group, hidden],
    AXPosition: [0, 0],
    AXSize: [100, 80],
  };
  const app = {
    pid: processID,
    AXFrontmost: true,
    AXHidden: false,
    AXFocusedWindow: win,
  };
  const desktop = { AXFocusedApplication: app };
  const visited = [];
  const put = (out, value) => {
    if (value == null) return -1;
    out[0] = value;
    return 0;
  };
  let hitElement,
    presses = 0;
  const api = {
    AXUIElementCopyElementAtPosition: (_system, _x, _y, out) =>
      put(out, faults.miss ? null : (faults.hit?.() ?? hitElement)),
    AXIsProcessTrusted: () => true,
    AXUIElementCopyActionNames: (_button, out) =>
      put(out, faults.oversized ? Array(65).fill("AXPress") : ["AXPress"]),
    AXUIElementPerformAction: () => {
      presses++;
      return 0;
    },
    AXUIElementCreateSystemWide: () => (faults.noDesktop ? null : desktop),
    AXUIElementSetMessagingTimeout: (el) => (el?.slow ? 1 : 0),
    AXUIElementGetPid: (el, out) => put(out, el.pid),
    AXUIElementCopyAttributeValue: (el, name, out) => {
      faults.beforeRead?.();
      return put(out, el[name]);
    },
    AXUIElementCopyMultipleAttributeValues: (el, keys, _, out) => {
      if (faults.badTuple) return put(out, []);
      assert.ok(!keys.includes("AXValue"));
      if (el === group) assert.ok(!keys.includes("AXTitle"));
      return put(
        out,
        keys.map((k) => el[k]),
      );
    },
    AXUIElementCopyAttributeValues: (el, name, _, limit, out) => {
      visited.push(el);
      if (faults.lostFocus) app.AXFrontmost = false;
      if (faults.badChildren) return put(out, "invalid-list");
      return put(out, el[name]?.slice(0, limit));
    },
    AXUIElementGetTypeID: () => "object",
    CFArrayGetTypeID: () => "array",
    CFStringGetTypeID: () => "string",
    CFBooleanGetTypeID: () => "boolean",
    AXValueGetTypeID: () => "point",
    CFGetTypeID: (value) => {
      if (
        Array.isArray(value) &&
        value.length === 2 &&
        value.every(Number.isFinite)
      )
        return "point";
      if (
        value === win.AXPosition ||
        value === win.AXSize ||
        value === hitElement?.AXPosition ||
        value === hitElement?.AXSize
      )
        return "point";
      return Array.isArray(value) ? "array" : typeof value;
    },
    CFBooleanGetValue: (v) => v,
    CFStringGetLength: (s) => s.length,
    CFStringCreateWithCString: (_, s) => s,
    CFStringGetCString: (s, b) =>
      s !== "missing" && b.write(s === "short" ? "x" : s) > 0,
    CFArrayCreate: (_, keys) => keys,
    CFArrayGetCount: (v) => v.length,
    CFArrayGetValueAtIndex: (v, index) => v[index],
    CFEqual: (a, b) => a === b,
    CFRetain: (r) => r,
    CFRelease(value) {
      faults.onRelease?.(value);
    },
    AXValueGetValue: (pair, _, out) => {
      out.set(pair);
      return true;
    },
  };
  const library = {
    func: (signature) => api[signature.match(/(\w+)\(/)[1]],
  };
  const dependencies = {
    "node:crypto": require("node:crypto"),
    "./map": require("../app/controls/map"),
  };
  const adapter = faults.lifecycle
    ? loadAdapter(
        "controls/mac.js",
        "darwin",
        { ...dependencies, koffi: { load: () => library } },
        { process: faults.lifecycle },
      )
    : loadAdapter("controls/mac.js", "mock", dependencies).createAdapter(
        library,
      );
  return {
    processID,
    app,
    desktop,
    group,
    win,
    hidden,
    adapter,
    visited,
    setHit(value) {
      hitElement = value;
    },
    presses: () => presses,
  };
}

test("macOS traverses visible groups but never reads the group's label or field contents", () => {
  const { processID, group, win, hidden, adapter, visited, setHit } =
    accessibilityFixture();
  try {
    const snapshot = adapter.snapshot();
    assert.equal(snapshot.controls.length, 0);
    assert.ok(visited.includes(group));
    assert.ok(!visited.includes(hidden));
    const button = {
      pid: processID,
      AXRole: "AXButton",
      AXEnabled: true,
      AXTitle: "Review",
      AXPosition: [4, 5],
      AXSize: [50, 20],
      AXWindow: win,
    };
    const duplicate = { ...button, AXHidden: true };
    const field = { ...button, AXSubrole: "AXSecureTextField" };
    win.AXChildren.push(button, button, field, duplicate);
    setHit(button);
    const withAction = adapter.snapshot();
    assert.equal(withAction.controls.length, 1);
    assert.equal(withAction.controls[0].name, "Review");
    const again = adapter.snapshot();
    assert.equal(again.controls[0].id, withAction.controls[0].id);
    setHit(hidden);
    assert.equal(adapter.snapshot().controls.length, 0);
  } finally {
    adapter.dispose();
  }
});

test("a missing stdin reader cannot turn a failed Linux request into a successful click", async () => {
  let errors = 0;
  const exec = (_file, _args, _options, done) => {
    const stdin = new EventEmitter();
    stdin.end = () => {
      assert.equal(stdin.listenerCount("error"), 1);
      stdin.emit("error", Error("closed"));
      errors++;
      done(Error("peer exited"));
    };
    return { stdin };
  };
  const child = { execFile: exec };
  const { linux } = loadAdapter("linux.js", "linux", {
    "node:os": { homedir: () => "/fixture" },
    "node:child_process": child,
  });
  const input = linux({});
  assert.equal(input.typing(), false);
  await assert.rejects(input.type("fixture"), /failed/);
  const { createAdapter } = loadAdapter("controls/linux.js", "linux", {
    "node:child_process": child,
  });
  const adapter = createAdapter({
    platform: "linux",
    env: { DISPLAY: ":test", DBUS_SESSION_BUS_ADDRESS: "fixture" },
    exec,
  });
  assert.equal(await adapter.snapshot(), null);
  assert.equal(await adapter.matches(), false);
  assert.equal(await adapter.press({ window: "bad", control: {} }), false);
  assert.equal(errors, 2);
});

test("a nonresponsive accessibility worker is retired and cannot satisfy a later match", async (t) => {
  const { macAdapter } = require("../app/controls/platform");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const methods = [];
  let retired = 0;
  class WorkerFixture extends EventEmitter {
    postMessage({ method }) {
      methods.push(method);
      if (method !== "close")
        queueMicrotask(() =>
          this.emit("message", method === "matches" ? true : { controls: [] }),
        );
    }
    terminate() {
      retired++;
      this.emit("exit", 0);
    }
  }
  const api = macAdapter(WorkerFixture);
  const { signal } = new AbortController();
  assert.equal(await api.matches({ signal }), null);
  assert.deepEqual(await api.snapshot({ signal }), { controls: [] });
  assert.equal(await api.matches({ signal }), true);
  api.close();
  api.close();
  assert.equal(retired, 0);
  t.mock.timers.tick(501);
  assert.equal(retired, 1);
  assert.equal(await api.matches({ signal }), null);
  assert.deepEqual(methods, ["snapshot", "matches", "close"]);
});

test("Hyprland handles scale, rotation, rejected actions and a stationary scroll", async () => {
  const { linux } = require("../app/linux");
  const seen = [];
  let transform = 0;
  const input = linux(
    { HYPRLAND_INSTANCE_SIGNATURE: "unit" },
    async (name, args) => {
      seen.push([name, args]);
      if (args[0] === "dispatch") return "rejected";
      if (args[1] === "cursorpos") return "{}";
      assert.equal(args[1], "monitors");
      return JSON.stringify([
        {
          name: "screen",
          x: 0,
          y: 0,
          width: 1800,
          height: 1200,
          scale: 1.5,
          transform,
        },
      ]);
    },
  );
  await input.scroll(0);
  assert.equal(seen.length, 0);
  await assert.rejects(input.release(), /rejected/);
  await assert.rejects(input.cursor(), /Cannot read/);
  for (const angle of [0, 1]) {
    transform = angle;
    const monitor = await input.monitor();
    assert.deepEqual(
      [monitor.width, monitor.height],
      angle ? [800, 1200] : [1200, 800],
    );
  }
});

test("malformed Linux accessibility responses do not form a snapshot", async () => {
  const { createAdapter } = require("../app/controls/linux");
  for (const value of [
    null,
    { window: "bad", controls: [] },
    { window: "a".repeat(32), controls: "bad" },
  ]) {
    const fixture = createAdapter({
      platform: "linux",
      env: { DISPLAY: "test", DBUS_SESSION_BUS_ADDRESS: "test" },
      exec: (_file, _args, _options, done) => ({
        stdin: {
          on() {},
          end() {
            done(null, JSON.stringify(value));
          },
        },
      }),
    });
    assert.equal(await fixture.snapshot(), null);
  }
});

test("invalid accessibility records and a lost focus invalidate the whole observation", () => {
  for (const faults of [
    { noDesktop: true },
    { badTuple: true },
    { lostFocus: true },
  ]) {
    const { adapter } = accessibilityFixture(faults);
    assert.equal(adapter.snapshot(), null);
    assert.equal(adapter.matches(), false);
    assert.equal(adapter.press(), false);
    adapter.dispose();
  }
  const invalid = accessibilityFixture({ badChildren: true });
  assert.equal(invalid.adapter.snapshot().controls.length, 0);
  invalid.adapter.dispose();
  const empty = accessibilityFixture();
  empty.win.AXSize = [0, 60];
  assert.equal(empty.adapter.snapshot(), null);
  empty.adapter.dispose();
});

test("switches, tabs and accessible descriptions cannot become unrelated buttons", () => {
  for (const [subrole, role] of [
    ["AXSwitch", "switch"],
    ["AXTabButton", "tab"],
    [undefined, "button"],
  ]) {
    const f = accessibilityFixture();
    const control = {
      pid: f.processID,
      AXRole: "AXButton",
      AXEnabled: true,
      AXPosition: [10, 10],
      AXSize: [20, 20],
      AXWindow: f.win,
      AXSubrole: subrole,
      AXDescription: "Save copy",
    };
    f.win.AXChildren = [control];
    f.setHit(control);
    const actual = f.adapter.snapshot();
    assert.equal(actual.controls.length, 1);
    assert.equal(actual.controls[0].role, role);
    assert.equal(actual.controls[0].name, "Save copy");
    const request = { window: actual.window, control: actual.controls[0] };
    assert.equal(f.adapter.matches(request), true);
    assert.equal(f.adapter.press(request), role === "button");
    assert.equal(f.adapter.press(request), false);
    assert.equal(f.presses(), role === "button" ? 1 : 0);
    f.adapter.dispose();
  }
});

test("a missing, blocked or cross-process hit and invalid text cannot produce a control", () => {
  for (const fault of [
    "missing",
    "short",
    "off-window",
    "untrusted",
    "foreign",
    "unavailable",
    "slow",
    "unowned",
  ]) {
    const f = accessibilityFixture({ miss: fault === "unavailable" });
    const item = {
      pid: f.processID,
      AXRole: "AXButton",
      AXTitle: fault,
      AXEnabled: true,
      AXPosition: [10, 10],
      AXSize: [12, 12],
      AXWindow: f.win,
    };
    f.win.AXChildren = [item];
    if (fault === "off-window") item.AXPosition = [99, 77];
    if (fault === "untrusted") item.pid = 9999;
    if (fault === "unowned") item.AXWindow = null;
    if (fault === "slow") item.slow = true;
    f.setHit(
      fault === "foreign"
        ? { pid: 9999, AXRole: "AXStaticText", AXParent: item }
        : item,
    );
    assert.equal(f.adapter.snapshot().controls.length, 0, fault);
    assert.equal(f.presses(), 0);
    f.adapter.dispose();
  }
});

test("a full accessibility queue refuses to traverse beyond the bounded snapshot", () => {
  const f = accessibilityFixture();
  const group = { pid: f.processID, AXRole: "AXGroup", AXChildren: [] };
  f.win.AXChildren = Array(300).fill(group);
  assert.equal(f.adapter.snapshot().controls.length, 0);
  assert.equal(f.visited.filter((x) => x === group).length, 0);
  f.adapter.dispose();
});

test("accessibility rejects missing geometry, excess actions and oversized snapshots", () => {
  const failures = { oversized: true };
  const f = accessibilityFixture(failures);
  const make = (i) => ({
    pid: f.processID,
    AXRole: "AXButton",
    AXEnabled: true,
    AXTitle: "Item " + i,
    AXPosition: [4, 5],
    AXSize: [30, 22],
    AXWindow: f.win,
  });
  const button = make(1);
  f.win.AXChildren = [button];
  f.setHit(button);
  const snap = f.adapter.snapshot();
  assert.equal(snap.controls.length, 1);
  assert.equal(
    f.adapter.press({ window: snap.window, control: snap.controls[0] }),
    false,
  );
  assert.equal(f.presses(), 0);
  const noBox = make(2);
  noBox.AXPosition = null;
  f.win.AXChildren = [noBox];
  assert.equal(f.adapter.snapshot().controls.length, 0);
  const many = Array.from({ length: 70 }, (_, i) => make(i + 1));
  let index = 0;
  failures.hit = () => many[index++];
  f.win.AXChildren = many;
  f.setHit(many[0]);
  assert.equal(f.adapter.snapshot().controls.length, 64);
  assert.equal(index, 64);
  f.adapter.dispose();
});

test("the Windows helper adapter can be initialized in a Windows-only runtime without launching it", () => {
  const api = loadAdapter("controls/windows.js", "win32", {
    "node:child_process": { spawn: () => assert.fail("must not start") },
    "node:path": path,
    "./map": require("../app/controls/map"),
  });
  assert.equal(typeof api.createAdapter().snapshot, "function");
});

test(
  "the scalar OCR path really processes pixels on a host without SIMD",
  { timeout: 20000 },
  async (t) => {
    const width = 64,
      height = 48;
    const data = new Uint8ClampedArray(
      new SharedArrayBuffer(width * height * 4),
    );
    for (let i = 3; i < data.length; i += 4) data[i] = 255;
    const origin = Array.from(data.slice(0, 4));
    const center = 4 * (width * 20 + 24);
    data.fill(255, center, center + 3);
    const worker = new Worker(require.resolve("./helpers/ocr-no-simd"), {
      workerData: { width, height, data },
    });
    t.after(() => worker.terminate());
    const [words] = await once(worker, "message");
    assert.ok(Array.isArray(words));
    assert.notDeepEqual(Array.from(data.slice(0, 4)), origin);
    assert.deepEqual(
      Array.from(data.slice(center, center + 4)),
      [0, 0, 0, 255],
    );
  },
);

// These controls exercise the original implementation and the candidate using
// the same host objects. No native window, worker or real timer is involved.
for (const mode of [
  "success",
  "throw",
  "reject",
  "abort",
  "abort-then-reject",
]) {
  for (const failCleanup of [false, true]) {
    test(
      "Access " +
        mode +
        " with " +
        (failCleanup ? "throwing" : "normal") +
        " timer cleanup",
      async () => {
        const cleanup = new Error("timer teardown");
        const operation = new Error("adapter failed");
        const value = { result: 53 };
        const trace = [];
        const timer = {};
        let cancel, cleared, signal;
        const { Access } = loadAdapter(
          "controls/platform.js",
          "mock",
          {
            "node:worker_threads": { Worker },
          },
          {
            AbortController,
            setTimeout(fn) {
              trace.push("timer");
              cancel = fn;
              return timer;
            },
            clearTimeout(handle) {
              trace.push("clear");
              cleared = handle;
              if (failCleanup) throw cleanup;
            },
          },
        );
        const access = new Access({
          snapshot(input) {
            trace.push("adapter");
            signal = input.signal;
            if (mode.startsWith("abort")) cancel();
            if (mode === "throw") throw operation;
            if (mode.endsWith("reject")) return Promise.reject(operation);
            return value;
          },
        });
        const pending = access.run("snapshot");
        if (failCleanup) {
          await assert.rejects(pending, (error) => error === cleanup);
          // A throwing clearTimeout interrupts the following assignment.
          assert.equal(access.pending.signal, signal);
        } else {
          assert.equal(await pending, mode === "success" ? value : null);
          assert.equal(access.pending, null);
        }
        assert.deepEqual(trace, ["timer", "adapter", "clear"]);
        assert.equal(cleared, timer);
        assert.equal(signal.aborted, mode.startsWith("abort"));
      },
    );
  }
}

test("a snapshot result is selected before timer cleanup, even if cleanup cancels", async () => {
  let cancel;
  const value = Object.freeze({ ready: true });
  const { Access } = loadAdapter(
    "controls/platform.js",
    "mock",
    {
      "node:worker_threads": { Worker },
    },
    {
      AbortController,
      setTimeout(fn) {
        cancel = fn;
        return 42;
      },
      clearTimeout() {
        cancel();
      },
    },
  );
  const access = new Access({ snapshot: () => value });
  assert.equal(await access.run("snapshot"), value);
  assert.equal(access.pending, null);
});

test("the superseded snapshot cannot clear the controller of its successor", async () => {
  const { Access } = require("../app/controls/platform");
  const events = [];
  const access = new Access(
    {
      snapshot: ({ signal }) =>
        new Promise((done) => events.push({ signal, done })),
    },
    5000,
  );
  const older = access.run("snapshot");
  const newer = access.run("snapshot");
  events[0].done("stale");
  assert.equal(await older, null);
  assert.equal(events[0].signal.aborted, true);
  assert.equal(access.pending.signal, events[1].signal);
  events[1].done("current");
  assert.equal(await newer, "current");
  assert.equal(events[1].signal.aborted, false);
  assert.equal(access.pending, null);
});

for (const mode of ["success", "throw", "abort"]) {
  for (const failCleanup of [false, true]) {
    test(
      "AX " +
        mode +
        " with " +
        (failCleanup ? "throwing" : "normal") +
        " reference cleanup",
      () => {
        const controller = new AbortController();
        const cleanup = new Error("release failed");
        const operation = new Error("observation failed");
        const released = [];
        let observed = 0;
        const faults = {
          beforeRead() {
            observed++;
            if (mode === "throw") throw operation;
            if (mode === "abort") controller.abort();
          },
          onRelease(ref) {
            released.push(ref);
            if (failCleanup) throw cleanup;
          },
        };
        const f = accessibilityFixture(faults);
        const run = () => f.adapter.snapshot({ signal: controller.signal });
        try {
          if (failCleanup) {
            assert.throws(run, (error) => error === cleanup);
            assert.equal(released.length, 1);
          } else if (mode === "success") {
            const snapshot = run();
            assert.ok(snapshot.window);
            assert.equal(snapshot.controls.length, 0);
            assert.ok(released.length > 3);
          } else {
            assert.equal(run(), null);
            const tail = ["AXFocusedApplication", f.desktop];
            if (mode === "throw") {
              assert.deepEqual(released, tail);
            } else {
              // Building the array of attribute names precedes the cancellation
              // checkpoint in copy(). Release that array first, then its keys.
              const keys = ["AXFrontmost", "AXHidden", "AXFocusedWindow"];
              assert.deepEqual(Array.from(released[0]), keys);
              assert.deepEqual(released.slice(1), [
                ...keys.reverse(),
                f.app,
                ...tail,
              ]);
            }
          }
          assert.ok(observed > 0);
          assert.equal(controller.signal.aborted, mode === "abort");
          assert.equal(f.presses(), 0);
        } finally {
          delete faults.onRelease;
          f.adapter.dispose();
        }
      },
    );
  }
}

test("AX cleanup of an old snapshot takes priority over the previous disposal exception", () => {
  const faults = {};
  const f = accessibilityFixture(faults);
  const first = new Error("initial disposal");
  const last = new Error("final disposal");
  const releases = [];
  try {
    assert.ok(f.adapter.snapshot().window);
    faults.onRelease = (ref) => {
      releases.push(ref);
      throw releases.length === 1 ? first : last;
    };
    assert.throws(
      () => f.adapter.snapshot(),
      (error) => error === last,
    );
    assert.deepEqual(releases, [f.win, f.win]);
  } finally {
    delete faults.onRelease;
    f.adapter.dispose();
  }
});

test("a failed AX match and a cancelled press return false without replaying input", () => {
  const faults = {};
  const f = accessibilityFixture(faults);
  const controller = new AbortController();
  const error = new Error("release on cancelled press");
  try {
    const snapshot = f.adapter.snapshot();
    faults.beforeRead = () => {
      throw new Error("no match");
    };
    assert.equal(f.adapter.matches(snapshot), false);
    faults.beforeRead = () => controller.abort();
    assert.equal(
      f.adapter.press({ ...snapshot, signal: controller.signal }),
      false,
    );
    const retry = new AbortController();
    faults.beforeRead = () => retry.abort();
    faults.onRelease = () => {
      throw error;
    };
    assert.throws(
      () => f.adapter.press({ ...snapshot, signal: retry.signal }),
      (reason) => reason === error,
    );
    assert.equal(f.presses(), 0);
  } finally {
    delete faults.onRelease;
    f.adapter.dispose();
  }
});

test("Darwin binding registers one exit listener and disposes its retained window once", () => {
  const events = new EventEmitter();
  const releases = [];
  const f = accessibilityFixture({
    lifecycle: { once: events.once.bind(events) },
    onRelease: (ref) => releases.push(ref),
  });
  assert.equal(events.listenerCount("exit"), 1);
  assert.ok(f.adapter.snapshot().window);
  const n = releases.length;
  events.emit("exit");
  events.emit("exit");
  assert.equal(events.listenerCount("exit"), 0);
  assert.equal(releases.length, n + 1);
  assert.equal(releases.at(-1), f.win);
  assert.equal(f.presses(), 0);
});
