// Private Electron facade for checking macOS, Linux and Windows event routing.
// Every module that could operate the computer is replaced before main.js loads.
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const vm = require("node:vm");
const path = require("node:path");
const { script, tick } = require("./renderer-fixture");

async function desktop(platform, config = {}, overrides = {}) {
  const saved = { provider: "chatgpt", onboarded: true, ...config };
  const calls = {
    external: [],
    folder: [],
    launch: [],
    windows: [],
    writes: [],
    ui: [],
    errors: [],
    clients: [],
    logins: [],
    menus: [],
    closed: 0,
  };
  const state = {
    loginURL: "https://auth.openai.com/test-only",
    granted: false,
    monitor: { name: "unit", width: 1024, height: 768 },
    frame: Buffer.from([0, 0, 0, 255]),
    trusted: false,
    screen: "granted",
    mic: "granted",
    ...overrides,
  };
  const bounds = { x: -1000, y: 0, width: 1000, height: 710 };
  const display = {
    id: 8,
    bounds,
    workArea: bounds,
    size: bounds,
    scaleFactor: state.scaleFactor ?? 1,
  };
  const shortcuts = new Map(),
    handlers = new Map();
  const ipcMain = new EventEmitter();
  ipcMain.handle = (name, handler) => handlers.set(name, handler);
  const app = Object.assign(new EventEmitter(), {
    isPackaged: true,
    commandLine: { appendSwitch: () => {} },
    requestSingleInstanceLock: () => true,
    whenReady: async () => {},
    getVersion: () => "1.0.0",
    getPreferredSystemLanguages: () => (state.noPreferred ? [] : ["en"]),
    getLocale: () => "en",
    dock: {
      setMenu(menu) {
        calls.dock = menu;
      },
    },
    getPath: (key) => "/fixture/" + key,
    quit: () => {
      calls.closed++;
    },
  });
  const timers = new Map();
  const schedule = (fn, ms) => {
    const ref = { ms };
    timers.set(ref, fn);
    return ref;
  };
  const unschedule = (ref) => timers.delete(ref);
  const advance = async (ms) => {
    for (const [id, fn] of [...timers]) {
      if (id.ms === ms && timers.delete(id)) await fn();
    }
    await tick();
  };

  class Window extends EventEmitter {
    constructor(options) {
      super();
      this.bounds = options;
      this.visible = false;
      this.webContents = Object.assign(new EventEmitter(), {
        mainFrame: {},
        setWindowOpenHandler: (handler) => {
          this.linkHandler = handler;
        },
        send: (channel, name, data) => calls.ui.push([channel, name, data]),
      });
      calls.windows.push(this);
    }
    setContentProtection() {}
    setAlwaysOnTop() {}
    setVisibleOnAllWorkspaces() {}
    setIgnoreMouseEvents() {}
    setBounds(rect) {
      this.bounds = rect;
    }
    getBounds() {
      return this.bounds;
    }
    setPosition(x, y) {
      Object.assign(this.bounds, { x, y });
    }
    loadFile() {}
    isDestroyed() {
      return !!this.destroyed;
    }
    isFocused() {
      return !!this.focused;
    }
    isVisible() {
      return this.visible;
    }
    show() {
      this.visible = true;
    }
    showInactive() {
      this.show();
    }
    hide() {
      this.visible = false;
    }
    focus() {
      this.focused = true;
    }
    blur() {
      this.focused = false;
    }
  }

  class Server {
    constructor() {
      calls.logins.push(this);
    }
    close() {
      this.closed = true;
    }
    async account() {
      return state.granted;
    }
    async request(method) {
      if (method === "model/list")
        return { data: [{ id: "test", vision: true }] };
      assert.equal(method, "account/login/start");
      return { authUrl: state.loginURL, loginId: "test-login" };
    }
  }
  class Provider {
    constructor(_, options) {
      if (state.connectionFailure) throw Error(state.connectionFailure);
      calls.clients.push(this);
      state.onConnect?.();
      Object.assign(this, options);
    }
    close() {
      this.closed = true;
    }
    interrupt() {
      this.interrupted = true;
    }
    voiceReady() {
      return state.voiceReady?.() ?? Promise.resolve();
    }
    ask(text) {
      this.text = text;
      return Promise.resolve();
    }
    audio(bytes) {
      this.bytes = bytes;
    }
    fail(msg) {
      this.error(msg);
    }
  }
  const executor = {
    hypr: !!state.hypr,
    monitor: async () => state.monitor,
    screenshot: async () => state.frame,
    cursor: async () => {
      if (state.cursorPending) return state.cursorPending;
      if (state.cursorError) throw Error(state.cursorError);
      return { x: 4, y: 6 };
    },
    active: () => "original",
    focus: (target) => {
      calls.focus = target;
    },
    release: async () => {
      calls.released = true;
      if (state.releasing) await state.releasing;
    },
    typing: () => false,
    launch: async (target) => calls.launch.push(target),
    press: async (key) => {
      calls.pressed = key;
    },
  };
  const image = {
    isEmpty: () => !state.frame.length,
    getSize: () => state.monitor,
    resize(size) {
      calls.resized = size;
      return this;
    },
    crop(rect) {
      calls.cropped = rect;
      return this;
    },
    toDataURL: () => "data:image/png;base64,AA==",
    toJPEG: () => Buffer.from("sample"),
  };
  const screen = Object.assign(new EventEmitter(), {
    getAllDisplays: () => (state.disconnected ? [] : [display]),
    getPrimaryDisplay: () => display,
    getDisplayMatching: () => state.matchedDisplay ?? display,
    dipToScreenRect: (_, rect) => rect,
    getCursorScreenPoint: () => ({ x: 4, y: 6 }),
  });
  const electron = {
    app,
    screen,
    ipcMain,
    BrowserWindow: Window,
    ClipboardItem: class {
      constructor(data) {
        this.data = data;
      }
    },
    clipboard: {
      write: (items) => {
        calls.clip = items;
      },
    },
    systemPreferences: {
      isTrustedAccessibilityClient: () => state.trusted,
      getMediaAccessStatus: (name) =>
        name === "screen" ? state.screen : state.mic,
      getAnimationSettings: () => ({ prefersReducedMotion: true }),
    },
    Tray: class extends EventEmitter {
      setToolTip(tip) {
        calls.tip = tip;
      }
      setContextMenu(menu) {
        calls.tray = menu;
      }
    },
    nativeImage: { createFromBuffer: () => image, createFromPath: () => image },
    session: {
      defaultSession: {
        setDisplayMediaRequestHandler(callback) {
          calls.requestFrame = callback;
        },
      },
    },
    desktopCapturer: {
      async getSources() {
        if (state.sources) return state.sources;
        throw Error("unavailable");
      },
    },
    shell: {
      openExternal: async (url) => {
        calls.external.push(url);
        if (state.openError) throw Error("browser unavailable");
      },
      openPath: async (folder) => {
        calls.folder.push(folder);
        return state.folderError || "";
      },
    },
    Menu: {
      setApplicationMenu: (menu) => {
        calls.menu = menu;
      },
      buildFromTemplate: (items) => ({
        items,
        popup: () => calls.menus.push(items),
      }),
    },
    globalShortcut: {
      register(key, fn) {
        shortcuts.set(key, fn);
        return true;
      },
      isRegistered: (key) => shortcuts.has(key),
      unregister: (key) => shortcuts.delete(key),
      unregisterAll: () => shortcuts.clear(),
    },
  };
  const modules = {
    electron,
    "node:fs": {
      existsSync: () => true,
      readFileSync: () => (state.corrupt ? "{" : JSON.stringify(saved)),
      promises: {
        writeFile: async (file, bytes) => calls.writes.push({ file, bytes }),
      },
    },
    "node:path": path,
    "node:util": require("node:util"),
    "node:timers/promises": { setTimeout: async () => {} },
    "node:child_process": {
      execFile(_program, args, done) {
        calls.launch.push(...args);
        done(null);
      },
      spawn(target) {
        calls.launch.push(target);
        const pending = Object.assign(new EventEmitter(), { unref() {} });
        queueMicrotask(() => pending.emit("spawn"));
        return pending;
      },
    },
    "./channels": require("../app/channels"),
    "./languages": {
      ...require("../app/languages"),
      whisperLanguage: () => !state.unsupported,
    },
    "./commands": require("../app/commands"),
    "./realtime": Provider,
    "./gemini": { Gemini: Provider },
    "./local-vision": Provider,
    "./minicpm": Provider,
    "./vercel": {
      Vercel: Provider,
      CustomGateway: Provider,
      gatewayModels: async () => {
        if (state.gatewayError) throw Error("unreachable");
        return [];
      },
    },
    "./openrouter": {
      OpenRouter: Provider,
      catalog: async () => [{ id: "text", audio: false }],
    },
    "./local-services": {
      ready: async () => state.ready?.(),
      discover: async (provider) => [provider],
      localSetup: async () => ({}),
    },
    "./codex": { Subscription: Provider, Server },
    "./providers": {
      availableKey: () => state.providerFallback,
      modelSettings: () => ({}),
      credentials: () => ({}),
      readKey: () => state.synthetic,
      saveConfig: (old, prefs) => ({ ...old, ...prefs }),
      codexModels: (models) => models,
      liveModels: { gemini: ["mock"] },
      defaults: { openrouter: "audio" },
    },
    "./preferences": {
      ...require("../app/preferences"),
      writePreferences: (_p, data) => {
        if (state.readonly) throw Error("read-only");
        calls.preference = data;
      },
    },
    "./glass": {
      makeGlass: () =>
        Object.assign(() => false, { frontmost: () => state.owner }),
    },
    "./permissions": require("../app/permissions"),
    "./voice-lifecycle": require("../app/voice-lifecycle"),
    "./bar-bounds": require("../app/bar-bounds"),
    "./visibility": {
      Visibility: require("../app/visibility").Visibility,
      watchActiveWindow(_window, changed) {
        calls.activate = changed;
        return () => {
          calls.unwatched = true;
        };
      },
    },
    "./controls/guard": {
      Guard: class {
        constructor(options) {
          calls.guard = options;
        }
        reset() {}
        takeFrame() {
          return null;
        }
        observe() {}
        point() {
          if (state.pointWait) return state.pointWait;
          return !!state.found;
        }
      },
      requiresSnapshot: () => false,
    },
    "./controls/platform": { platformAccess: () => ({}) },
    "./controls/map": { pointTarget: (text) => text === "find test" },
    "./controls/patch": { patchMatches: () => true },
    "./input-guard": require("../app/input-guard"),
    "./controls/execute": {
      executeBatch(steps, options) {
        calls.batch = options;
        return "ok";
      },
    },
    "./i18n": require("../app/i18n"),
    "./native": executor,
    "./linux": { linux: () => executor },
  };
  const context = vm.createContext({
    require: (id) => {
      assert.ok(Object.hasOwn(modules, id), "Unexpected module " + id);
      return modules[id];
    },
    __dirname: path.resolve(__dirname, "..", "app"),
    process: { argv: [], platform, env: {} },
    Buffer,
    ArrayBuffer,
    URL,
    console: { warn: (message) => calls.errors.push(message) },
    setTimeout: schedule,
    setInterval: schedule,
    clearTimeout: unschedule,
    clearInterval: unschedule,
  });
  script(context, "main.js");
  await tick();
  const bar = calls.windows[1];
  assert.ok(bar);
  bar.emit("ready-to-show");
  const event = {
    sender: bar.webContents,
    senderFrame: bar.webContents.mainFrame,
  };
  return {
    app,
    bar,
    screen,
    calls,
    state,
    context,
    shortcuts,
    advance,
    timers,
    invoke: (name, ...args) => handlers.get(name)(event, ...args),
    send: (name, ...args) => ipcMain.listeners(name)[0](event, ...args),
    signals: (key) =>
      calls.ui.filter(([, name]) => name === key).map((e) => e[2]),
  };
}

module.exports = { desktop };
