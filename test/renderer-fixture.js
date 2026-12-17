// Only the shipped scripts run here. No Electron, native permissions or network.
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const assert = require("node:assert/strict");
const app = path.resolve(__dirname, "..", "app");
const tick = () => new Promise((resolve) => setImmediate(resolve));

class Surface {
  constructor(tag, doc) {
    this.tag = tag;
    this.doc = doc;
    this.value = this.textContent = this.placeholder = "";
    this.children = [];
    this.events = new Map();
    this.attributes = new Map();
    this.hidden = this.disabled = this.checked = false;
    this.clientWidth = 300;
    this.clientHeight = this.scrollHeight = 18;
    this.selectionStart = this.selectionEnd = 0;
    this.style = {
      setProperty(key, value) {
        this[key] = value;
      },
      removeProperty(key) {
        delete this[key];
      },
    };
    const classes = new Set();
    this.classList = {
      toggle(key, on) {
        if (on) classes.add(key);
        else classes.delete(key);
      },
      remove: (key) => classes.delete(key),
      contains: (key) => classes.has(key),
    };
  }
  addEventListener(key, fn) {
    this.events.set(key, fn);
  }
  emit(key, event = {}) {
    return this.events.get(key)?.(event);
  }
  setAttribute(name, value) {
    this.attributes.set(name, String(value));
  }
  getAttribute(name) {
    return this.attributes.get(name);
  }
  focus() {
    this.doc.activeElement = this;
  }
  requestSubmit() {
    return this.onsubmit({ preventDefault() {} });
  }
  click() {
    if (!this.disabled) return this.onclick?.();
  }
  get childElementCount() {
    return this.children.filter((c) => typeof c !== "string").length;
  }
  replaceChildren(...children) {
    this.children = [];
    this.append(...children);
    if (this.tag === "select") this.value = children[0]?.value ?? "";
  }
  append(...items) {
    for (const child of items) {
      this.children.push(child);
      if (typeof child === "object") child.parent = this;
    }
  }
  add(option) {
    if (!this.children.length) this.value = option.value;
    this.append(option);
  }
  remove() {
    this.parent.children = this.parent.children.filter((c) => c !== this);
  }
  querySelector(tag) {
    return this.children.find((c) => c.tag === tag);
  }
  querySelectorAll(tag) {
    return this.children.filter((c) => c.tag === tag);
  }
  setSelectionRange(from, to) {
    this.selectionStart = from;
    this.selectionEnd = to;
  }
  closest(selector) {
    return selector.includes(this.tag) ? this : null;
  }
  setPointerCapture(id) {
    this.captured = id;
  }
  scrollIntoView() {}
  getBoundingClientRect() {
    return {
      x: 8,
      y: 8,
      top: 8,
      right: 260,
      bottom: 56,
      width: 252,
      height: 48,
    };
  }
}

function script(context, name) {
  const filename = path.join(app, name);
  return vm.runInContext(fs.readFileSync(filename, "utf8"), context, {
    filename,
    timeout: 1500,
  });
}

function page() {
  const document = new Surface("document");
  document.createElement = (tag) => new Surface(tag, document);
  document.createElementNS = (_, tag) => document.createElement(tag);
  document.documentElement = document.createElement("html");
  document.body = document.createElement("body");
  document.createTreeWalker = (root, mask) => {
    assert.equal(root, document.body);
    assert.equal(mask, 4);
    const text = [];
    const walk = (element) => {
      for (const child of element.children || []) {
        if (typeof child === "string")
          text.push({ data: child, parentElement: element });
        else walk(child);
      }
    };
    walk(root);
    const nodes = text.values();
    return { nextNode: () => nodes.next().value ?? null };
  };
  const main = document.createElement("main");
  main.offsetHeight = 48;
  document.querySelector = (tag) => (tag === "main" ? main : null);
  const window = document.createElement("window");
  return { document, window };
}

function profile(extra = {}) {
  return {
    provider: "ollama",
    models: {
      ollama: "local-vision",
      api: "gpt-realtime",
      chatgpt: "test-chat",
      custom: "local-vl",
      vercel: "vision",
      minicpm: "mini",
    },
    liveModels: { gemini: ["live-g"], routerlive: ["live-r"] },
    language: "en",
    languages: [
      { id: "en", label: "English", whisper: true },
      {
        id: "ru",
        label: "Russian",
        native: "Русский",
        examples: ["Открой файл", "Покажи меню"],
        whisper: true,
      },
      { id: "xx", label: "Unsupported", whisper: false },
    ],
    defaults: { openrouter: "vision-default" },
    credentials: {
      gemini: { saved: false },
      api: { saved: false },
      routerlive: { saved: true },
      openrouter: { saved: true },
      custom: { saved: true, envBaseUrl: "" },
      vercel: { saved: true },
    },
    locale: "en",
    shortcut: "CommandOrControl+Shift+Space",
    platform: "darwin",
    onboarded: true,
    preferences: "short answers",
    fallbackProvider: "api",
    autoListen: false,
    customBaseUrl: "https://example.invalid/v1",
    version: "test",
    displays: [
      { name: "Screen A", id: 10, size: { width: 800, height: 600 } },
      { name: "Screen B", id: 20, size: { width: 1440, height: 900 } },
    ],
    displayId: 20,
    pointerMode: "mouse",
    ...extra,
  };
}

async function renderer(changes = {}, handlers = {}) {
  const { document, window } = page();
  const html = fs.readFileSync(path.join(app, "bar.html"), "utf8");
  const ids = new Map();
  for (const [, tag, attrs, id] of html.matchAll(
    /<(\w+)([^>]*?\bid="([^"]+)"[^>]*)>/g,
  )) {
    const el = document.createElement(tag);
    el.hidden = /\bhidden\b/.test(attrs);
    el.placeholder = attrs.match(/placeholder="([^"]+)"/)?.[1] || "";
    ids.set(id, el);
  }
  const el = (id) => {
    assert.ok(ids.has(id), "bar.html has no element " + id);
    return ids.get(id);
  };
  document.getElementById = el;
  el("guideResult").append(document.createElement("label"));
  for (const [, route] of html.matchAll(/data-route="([^"]+)"/g)) {
    const button = document.createElement("button");
    button.dataset = { route };
    el("guideChoices").append(button);
  }
  const prefs = profile(changes);
  const calls = [];
  const sent = [];
  const service = {
    settings: () => prefs,
    localModels: () => ({ models: ["local-vision"], speech: true }),
    gatewayModels: () => ({ models: [], speech: true }),
    permissions: () => ({ input: "ready", mic: "ready", screen: "ready" }),
    account: () => [{ id: "test-chat", audio: true }],
    localSetup: () => ({ ollama: "local-vision", speech: true }),
    speechReady: () => true,
    pointerMode: () => true,
    save: (values) => ({ ...prefs, ...values, onboarded: true }),
    voice: () => null,
    ...handlers,
  };
  const timers = new Map();
  const timer = (fn, ms) => {
    const handle = { ms };
    timers.set(handle, fn);
    return handle;
  };
  const stopTimer = (handle) => timers.delete(handle);
  const ui = {};
  const frames = [];
  const create = document.createElement;
  document.createElement = (tag) => {
    const surface = create(tag);
    if (tag === "video") {
      surface.videoWidth = 1920;
      surface.videoHeight = 1080;
      surface.play = async () => {};
    }
    if (tag === "canvas") {
      surface.getContext = () => ({
        drawImage: (_, ...args) => frames.push(args),
      });
      surface.toDataURL = (format) => format || "crop";
    }
    return surface;
  };
  const mediaDevices = {};
  const context = vm.createContext({
    document,
    window,
    URL,
    TextEncoder,
    Blob,
    navigator: { mediaDevices },
    setTimeout: timer,
    setInterval: timer,
    clearTimeout: stopTimer,
    clearInterval: stopTimer,
    getComputedStyle: () => ({ borderTopLeftRadius: "6px" }),
    ResizeObserver: class {
      observe() {}
    },
    KeyboardEvent: class {
      constructor(_, args) {
        Object.assign(this, args);
      }
      preventDefault() {}
    },
    Option: class {
      constructor(text, value) {
        this.text = text;
        this.value = value;
      }
    },
    sky: {
      on: (name, fn) => {
        ui[name] = fn;
      },
      send: (...args) => sent.push(args),
      invoke: async (name, ...args) => {
        calls.push([name, ...args]);
        if (!service[name]) throw new Error("Unexpected bridge call: " + name);
        return service[name](...args);
      },
    },
  });
  for (const [, name] of html.matchAll(/<script src="([^"]+)"/g)) {
    assert.match(name, /^[\w-]+\.js$/);
    script(context, name);
  }
  await tick();
  const select = async (id) => {
    el("provider").value = id;
    await el("provider").onchange();
  };
  const press = (key, mods = {}) =>
    document.emit("keydown", { key, preventDefault() {}, ...mods });
  return {
    context,
    document,
    window,
    el,
    press,
    sent,
    calls,
    service,
    select,
    prefs,
    ui: ui.ui,
    mediaDevices,
    frames,
    messages: (name) => sent.filter(([key]) => key === name),
    requests: (name) => calls.filter(([key]) => key === name),
    advance: async (ms) => {
      for (const [handle, fn] of [...timers]) {
        if (handle.ms === ms) await fn();
      }
    },
  };
}

module.exports = { renderer, page, script, tick };
