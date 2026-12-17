// Exercise the production main process, IPC checks and CustomGateway together.
// The Electron shell, desktop and transport are synthetic. No tools, prompts,
// profiles, system permissions, network or user input are shared with the host.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter, once } = require("node:events");
const { setImmediate: tick } = require("node:timers/promises");
const os = require("node:os"),
  path = require("node:path"),
  fs = require("node:fs");
const custom = {
  provider: "custom",
  models: { custom: "fixture" },
  customBaseUrl: "http://127.0.0.1:9/v1",
  onboarded: true,
};
const picture = "data:image/jpeg;base64,AA==";
const response = (content) =>
  Response.json({
    choices: [
      {
        index: 0,
        finish_reason: "stop",
        message: { content, role: "assistant" },
      },
    ],
  });
async function boot(t, profile = custom) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "opensky-session-"));
  const file = path.join(directory, "preferences.json");
  fs.writeFileSync(file, JSON.stringify(profile), { mode: 0o600 });
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    getVersion: () => "test",
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    getPreferredSystemLanguages: () => ["en-US"],
    getPath: () => directory,
    quit() {},
  });
  const media = new EventEmitter();
  const state = {
    nextFrame: () =>
      once(media, "frame", { signal: AbortSignal.timeout(5000) }).then(
        ([frame]) => frame,
      ),
    requests: [],
    keys: 0,
    windows: {},
    events: [],
    shortcuts: new Map(),
    input: [],
    point: { x: 80, y: 60 },
    file,
    respond: () => response("Answer"),
    speech: true,
    screen: "granted",
    mic: "granted",
  };
  const displays = [
    { id: 1, x: 0 },
    { id: 2, x: -1440 },
  ].map(({ id, x }) => ({
    id,
    scaleFactor: 1,
    size: { width: 1440, height: 900 },
    bounds: { x, y: 0, width: 1440, height: 900 },
    workArea: { x, y: 30, width: 1440, height: 800 },
  }));
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => displays,
    getPrimaryDisplay: () => displays[0],
    getDisplayMatching: (b) => displays[b.x < 0 ? 1 : 0],
    getCursorScreenPoint: () => state.point,
    dipToScreenRect: (_, r) => r,
    dipToScreenPoint: (p) => p,
  });
  const ipcMain = new EventEmitter(),
    handlers = new Map();
  ipcMain.handle = (name, fn) => handlers.set(name, fn);
  function event(window = state.windows.bar) {
    return {
      sender: window.webContents,
      senderFrame: window.webContents.mainFrame,
    };
  }
  const send = (name, ...args) => ipcMain.listeners(name)[0](event(), ...args);
  const invoke = (name, ...args) => handlers.get(name)(event(), ...args);
  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.options = options;
      this.visible = false;
      this.focused = false;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {},
        setWindowOpenHandler: (fn) => (this.newWindow = fn),
        send: (channel, kind, data) => {
          if (channel !== "ui") return;
          state.events.push({ kind, data });
          if (kind === "media") {
            media.emit("frame", data);
            if (!state.holdFrame)
              queueMicrotask(() => send("result", data.id, picture));
          }
        },
      });
    }
    loadFile(f) {
      state.windows[path.basename(f, ".html")] = this;
    }
    setBounds(b) {
      this.bounds = { ...b };
    }
    getBounds() {
      return this.bounds;
    }
    setPosition(x, y) {
      this.bounds = { ...this.bounds, x, y };
    }
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents(value) {
      this.ignoresMouse = value;
    }
    show() {
      this.visible = true;
    }
    showInactive() {
      this.visible = true;
      this.focused = false;
    }
    focus() {
      this.focused = true;
    }
    hide() {
      this.visible = this.focused = false;
    }
    blur() {
      this.focused = false;
    }
    isFocused() {
      return this.focused;
    }
    isVisible() {
      return this.visible;
    }
    isDestroyed() {
      return false;
    }
    reload() {
      this.reloaded = true;
    }
  }
  class Tray extends EventEmitter {
    setToolTip() {}
    setContextMenu(menu) {
      state.tray = menu;
    }
  }
  const driver = {
    // Windows polls the foreground owner while the synthetic bar is hidden.
    active: () => null,
    typing: () => false,
    keyCount: () => state.keys,
    click: () => state.input.push("click"),
    move: (p) => (state.point = p),
    press: (key) => state.input.push(key),
    scroll: (y) => state.input.push(y),
    type: (text) => state.input.push(text),
  };
  const stubs = {
    electron: {
      app,
      ipcMain,
      screen,
      systemPreferences: {
        isTrustedAccessibilityClient: () => true,
        getMediaAccessStatus: (kind) =>
          kind === "microphone" ? state.mic : state.screen,
        getAnimationSettings: () => ({ prefersReducedMotion: true }),
        askForMediaAccess: () => assert.fail("unexpected system prompt"),
      },
      Menu: {
        setApplicationMenu: (m) => (state.menu = m),
        buildFromTemplate: (items) => items,
      },
      BrowserWindow: Window,
      Tray,
      globalShortcut: {
        isRegistered: (key) => state.shortcuts.has(key),
        register: (key, fn) => {
          state.shortcuts.set(key, fn);
          return true;
        },
        unregister: (key) => state.shortcuts.delete(key),
        unregisterAll: () => state.shortcuts.clear(),
      },
      nativeImage: {
        createFromPath: () => ({ resize: () => ({}) }),
        createFromDataURL: () => ({ isEmpty: () => false }),
      },
      session: {
        defaultSession: {
          setDisplayMediaRequestHandler: (fn) => (state.capture = fn),
        },
      },
      desktopCapturer: {
        getSources: async () =>
          displays.map((d) => ({ display_id: String(d.id) })),
      },
    },
    "../app/glass": { makeGlass: () => null },
    "../app/native": driver,
    "../app/linux": { linux: () => driver },
    "../app/controls/platform": {
      platformAccess: () => ({ close() {}, run: async () => null }),
    },
  };
  const cache = new Map();
  for (const [name, exports] of Object.entries(stubs)) {
    const id = require.resolve(name);
    cache.set(id, require.cache[id]);
    require.cache[id] = { exports, loaded: true };
  }
  const original = global.fetch;
  global.fetch = async (url, init) => {
    const dest = new URL(url);
    assert.equal(dest.hostname, "127.0.0.1");
    if (dest.pathname === "/health")
      return Response.json({ status: state.speech ? "ok" : "offline" });
    assert.equal(url, custom.customBaseUrl + "/chat/completions");
    assert.equal(init.redirect, "error");
    assert.equal(init.headers.Authorization, undefined);
    state.requests.push(JSON.parse(init.body));
    return state.respond(init);
  };
  t.after(() => {
    app.emit("will-quit");
    global.fetch = original;
    delete require.cache[require.resolve("../app/main")];
    delete require.cache[require.resolve("../app/controls/patch")];
    for (const [id, value] of cache)
      if (value) require.cache[id] = value;
      else delete require.cache[id];
    fs.rmSync(directory, { recursive: true, force: true });
  });
  require("../app/main");
  await tick();
  const { bar, overlay } = state.windows;
  bar.emit("ready-to-show");
  const ui = (kind) => state.events.filter((e) => e.kind === kind);
  return Object.assign(state, {
    app,
    screen,
    bar,
    overlay,
    send,
    invoke,
    ui,
    event,
    ipcMain,
  });
}

test("a real typed IPC request pairs only the selected frame, then releases capture and Stop keys", async (t) => {
  const s = await boot(t);
  await s.send("command", "Read the sample number");
  assert.equal(s.requests.length, 1);
  assert.deepEqual(s.requests[0].messages.at(-1).content, [
    { type: "text", text: "Read the sample number" },
    { type: "image_url", image_url: { url: picture } },
  ]);
  assert.equal(s.ui("status").at(-1).data, "Answer");
  assert.equal(s.ui("release").length, 1);
  assert(!s.shortcuts.has("Escape"));
  assert.equal(s.windows.bar.newWindow().action, "deny");
  assert(
    s.bar.options.webPreferences.sandbox &&
      s.bar.options.webPreferences.contextIsolation,
  );
  assert.notEqual(
    s.bar.options.webPreferences.preload,
    s.overlay.options.webPreferences.preload,
  );
});
test("Stop cancels a pending capture and rejects a delayed result from that frame", async (t) => {
  const s = await boot(t);
  s.holdFrame = true;
  // Non-macOS capture waits for the panel to disappear. Synchronize with IPC.
  const next = s.nextFrame();
  const command = s.send("command", "Look at the sample");
  const { id } = await next;
  assert.equal(id, s.ui("media").at(-1).data.id);
  s.send("stop");
  await command;
  s.send("result", id, picture);
  assert.deepEqual(s.requests, []);
  assert.deepEqual(s.input, []);
  assert.equal(s.ui("status").at(-1).data, "");
  s.holdFrame = false;
  await s.send("command", "Try once more");
  assert.equal(s.requests.length, 1);
});
test("two Escapes, the dedicated stop key and display removal cancel a live gateway request", async (t) => {
  const s = await boot(t);
  for (const action of ["escape", "shortcut", "display"]) {
    const started = Promise.withResolvers();
    let signal;
    s.respond = async (init) => {
      signal = init.signal;
      started.resolve();
      return new Promise((_, reject) =>
        signal.addEventListener("abort", () => reject(Error("stopped"))),
      );
    };
    const command = s.send("command", "Read sample " + action);
    await started.promise;
    if (action === "escape") {
      s.shortcuts.get("Escape")();
      assert(!signal.aborted);
      s.shortcuts.get("Escape")();
    } else if (action === "shortcut")
      s.shortcuts.get("CommandOrControl+Shift+.")();
    else s.screen.emit("display-removed");
    await command;
    assert(signal.aborted);
    assert(!s.shortcuts.has("Escape"));
    assert.equal(s.ui("busy").at(-1).data, true);
    assert.equal(
      s.ui("reset").length,
      ["escape", "shortcut", "display"].indexOf(action) + 1,
    );
    assert.deepEqual(s.input, []);
  }
});
test("a single keyboard event while waiting cancels the model before its tool is accepted", async (t) => {
  const s = await boot(t);
  const started = Promise.withResolvers();
  s.respond = async (init) => {
    started.resolve();
    await new Promise((resolve) =>
      init.signal.addEventListener("abort", resolve),
    );
    return response("stale");
  };
  const request = s.send("command", "Read the sample");
  await started.promise;
  s.keys++;
  await request;
  assert.equal(s.ui("status").at(-1).data, "Paused · You took control");
  assert.deepEqual(s.input, []);
});
test("opening settings, dragging and choosing a display keep capture and overlay on the same screen", async (t) => {
  const s = await boot(t);
  s.send("resize", 620, true, false, []);
  assert.equal(s.bar.getBounds().width, 540);
  s.send("resize", 60, false, false, []);
  s.send("drag", "begin");
  s.point = { x: -1440, y: 40 };
  s.send("drag", "move");
  s.send("drag", "end");
  assert.equal(s.invoke("settings").displayId, 2);
  assert.equal(JSON.parse(fs.readFileSync(s.file)).provider, "custom");
  const capture = (frame) => new Promise((r) => s.capture({ frame }, r));
  assert.deepEqual(await capture(s.overlay.webContents.mainFrame), {});
  assert.equal(
    (await capture(s.bar.webContents.mainFrame)).video.display_id,
    "2",
  );
  await s.send("command", "label Demo");
  assert(s.overlay.visible);
  assert.equal(s.overlay.bounds.x, -1440);
  s.ipcMain.emit("markDismiss", s.event(s.bar), true);
  assert(s.overlay.visible);
  s.ipcMain.emit("markDismiss", s.event(s.overlay), true);
  assert(!s.overlay.visible);
  s.invoke("save", {
    provider: "custom",
    baseUrl: custom.customBaseUrl,
    model: "fixture",
    preferences: "",
    displayId: 1,
    shortcut: "Alt+Shift+O",
  });
  assert.equal(s.invoke("settings").displayId, 1);
  assert(s.shortcuts.has("Alt+Shift+O"));
  assert(!s.shortcuts.has("Control+Space"));
});
test("voice availability is checked on demand, mute ends capture, recovery does not auto-listen", async (t) => {
  const s = await boot(t, { ...custom, autoListen: true });
  s.send("initialized");
  assert.equal(s.ui("autoListen").length, 1);
  s.speech = false;
  assert.equal(await s.invoke("speechReady"), false);
  await assert.rejects(s.invoke("voice"), /Start local Whisper/);
  s.speech = true;
  assert.deepEqual(await s.invoke("voice"), { capture: false, rate: 16000 });
  s.send("audio", new ArrayBuffer(640));
  s.send("mute");
  assert.equal(s.ui("muted").length, 1);
  s.send("hide");
  assert(!s.bar.visible);
  s.bar.webContents.emit("render-process-gone");
  s.send("initialized");
  assert(s.bar.reloaded);
  assert.equal(s.ui("autoListen").length, 1);
  assert.equal(await s.invoke("voice", true), undefined);
  assert.deepEqual(s.requests, []);
});
test("the shortcut toggles visibility and an oversized or empty draft never starts a model", async (t) => {
  const s = await boot(t);
  const toggle = s.shortcuts.get("Control+Space");
  toggle();
  assert(!s.bar.visible);
  toggle();
  assert(s.bar.visible);
  await s.send("command", " ");
  await s.send("command", "я".repeat(4100));
  assert.equal(s.ui("tooLong").length, 1);
  assert.deepEqual(s.requests, []);
  s.app.emit("second-instance", {}, ["--stop"]);
  assert(!s.bar.visible);
  s.app.emit("activate");
  assert(s.bar.visible);
});

test("local commands produce no gateway traffic, even with an active custom provider", async (t) => {
  const s = await boot(t);
  for (const text of [
    "label Demo",
    "clear annotations",
    "scroll down",
    "press escape",
    "type Example",
  ]) {
    await s.send("command", text);
    assert.equal(s.ui("status").at(-1).data, "Done");
  }
  assert.deepEqual(s.input, [600, "escape", "Example"]);
  assert.deepEqual(s.requests, []);
  assert(!s.overlay.visible);
});
test("one gateway tool response is applied once and followed with the observed frame", async (t) => {
  const s = await boot(t);
  s.respond = () =>
    s.requests.length === 1
      ? Response.json({
          choices: [
            {
              index: 0,
              finish_reason: "tool_calls",
              message: {
                role: "assistant",
                content: null,
                tool_calls: [
                  {
                    id: "sample",
                    type: "function",
                    function: {
                      name: "desktop",
                      arguments: JSON.stringify({
                        steps: [{ action: "click", x: 440, y: 530 }],
                      }),
                    },
                  },
                ],
              },
            },
          ],
        })
      : response("Complete");
  await s.send("command", "Choose the single matching target");
  assert.deepEqual(s.input, ["click"]);
  assert.equal(s.requests.length, 2);
  assert.equal(s.requests[1].messages.at(-2).tool_call_id, "sample");
  assert.match(s.requests[1].messages.at(-2).content, /No visible change/);
  assert.match(s.ui("status").at(-1).data, /No visible change/);
});
test("Stop remains effective while a screen update is awaited and a shortcut is registered", async (t) => {
  const s = await boot(t);
  s.holdFrame = true;
  const next = s.nextFrame();
  const pending = s.send("command", "Read the sample");
  const { id } = await next;
  assert.equal(id, s.ui("media").at(-1).data.id);
  s.bar.focus();
  s.shortcuts.get("Escape")();
  assert.equal(s.ui("escape").length, 1);
  s.tray.find((item) => item.label === "Stop").click();
  await pending;
  assert.equal(s.ui("status").at(-1).data, "");
  assert.deepEqual(s.requests, []);
  assert(!s.shortcuts.has("Escape"));
});
test("a denying gateway has no transport fallback and does not echo its response body", async (t) => {
  const s = await boot(t);
  s.respond = () => new Response("sensitive upstream field", { status: 401 });
  await s.send("command", "Read the designated example");
  assert.equal(s.requests.length, 1);
  assert.equal(
    s.ui("status").at(-1).data,
    "Check your Custom gateway API key.",
  );
  assert(!JSON.stringify(s.events).includes("sensitive upstream"));
  assert(!s.shortcuts.has("Escape"));
});
test("a settings round trip does not enable auto-listen or send a screen during discovery", async (t) => {
  const s = await boot(t);
  const fromDisk = () => JSON.parse(fs.readFileSync(s.file));
  assert.throws(() => s.invoke("pointerMode", "invalid"), /tolerance/);
  s.invoke("pointerMode", "standard");
  assert.equal(fromDisk().pointerMode, "standard");
  s.invoke("save", {
    provider: "custom",
    baseUrl: "http://127.0.0.1:2020/v1",
    model: "vision",
    preferences: "Use concise answers",
    autoListen: true,
    shareControls: true,
  });
  assert.equal(fromDisk().autoListen, false);
  assert.equal(fromDisk().shareControls, false);
  const summary = s.invoke("settings");
  assert(!summary.autoListen && !summary.shareControls);
  assert(!("customSecret" in summary));
  assert.deepEqual(await s.invoke("gatewayModels", "custom"), {
    speech: true,
    models: [],
  });
  s.speech = false;
  assert.deepEqual(await s.invoke("gatewayModels", "custom"), {
    speech: false,
    models: [],
  });
  assert.equal(s.ui("media").length, 0);
  assert.deepEqual(s.requests, []);
});
test(
  "the desktop can withdraw screen or microphone access without prompting on launch",
  { skip: process.platform !== "darwin" },
  async (t) => {
    const s = await boot(t, { ...custom, autoListen: true });
    s.screen = "denied";
    s.mic = "denied";
    assert.equal(await s.invoke("voice", true), undefined);
    const limits = await s.invoke("permissions");
    assert.equal(limits.mic, "settings");
    assert.equal(limits.screen, "allow");
    await s.send("command", "Describe the sample");
    assert.equal(s.ui("media").length, 0);
    assert.deepEqual(s.requests, []);
    assert.match(s.ui("status").at(-1).data, /screen access/);
    assert(!s.shortcuts.has("Escape"));
  },
);
test("only the isolated overlay can claim and release the annotation close target", async (t) => {
  const s = await boot(t);
  await s.send("command", "label Demo");
  s.ipcMain.emit("markHover", s.event(s.bar), true);
  assert(s.overlay.ignoresMouse);
  s.ipcMain.emit("markHover", s.event(s.overlay), true);
  assert(!s.overlay.ignoresMouse);
  s.ipcMain.emit("markHover", s.event(s.overlay), false);
  assert(s.overlay.ignoresMouse);
  s.ipcMain.emit("markDismiss", s.event(s.overlay), false);
  assert(s.overlay.visible);
  s.send("stop");
  assert(!s.overlay.visible);
});
