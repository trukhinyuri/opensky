const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { page, script } = require("./renderer-fixture");

function preload(file) {
  const channels = new Map();
  const sent = [];
  let api;
  const electron = {
    contextBridge: {
      exposeInMainWorld: (_, surface) => {
        api = surface;
      },
    },
    ipcRenderer: {
      on: (key, fn) => channels.set(key, fn),
      send: (...args) => sent.push(args),
      invoke: async (...args) => args,
    },
  };
  const context = vm.createContext({
    require(name) {
      assert.equal(name, "electron");
      return electron;
    },
  });
  script(context, file);
  return { api, channels, sent };
}

test("preload uses separate allowlists for events, requests and one-way messages", async () => {
  const { api, channels, sent } = preload("preload.js");
  const received = [];
  api.on("settings", () => assert.fail("settings is not a renderer event"));
  api.on("ui", (...args) => received.push(args));
  assert.deepEqual([...channels.keys()], ["ui"]);
  channels.get("ui")({ sender: {} }, "status", "Done");
  assert.deepEqual(received, [["status", "Done"]]);
  api.send("command", "text");
  api.send("settings");
  api.send("arbitrary");
  assert.deepEqual(sent, [["command", "text"]]);
  assert.equal(api.invoke("command", "other"), undefined);
  assert.deepEqual(await api.invoke("settings"), ["settings"]);
  assert.equal(api.invoke("unknown"), undefined);
});

test("annotation bridge never passes native events and normalizes hover and dismissal", () => {
  const { api, channels, sent } = preload("overlay-preload.js");
  const observed = [];
  for (const key of ["clear", "mark", "ui"]) {
    api.on(key, (...args) => observed.push(args));
  }
  assert.deepEqual([...channels.keys()], ["clear", "mark"]);
  channels.get("mark")({ sender: {} }, { x: 1 });
  channels.get("clear")({ sender: {} });
  assert.deepEqual(observed, [[{ x: 1 }], []]);
  api.hover(1);
  api.hover(true);
  api.dismiss("true");
  api.dismiss(true);
  assert.deepEqual(sent, [
    ["markHover", false],
    ["markHover", true],
    ["markDismiss", false],
    ["markDismiss", true],
  ]);
});

test("annotations keep labels within the screen and dismiss only the selected mark", () => {
  const { document, window } = page();
  const create = document.createElement;
  document.createElement = (tag) => {
    const node = create(tag);
    node.offsetWidth = 120;
    node.offsetHeight = 20;
    return node;
  };
  const events = {},
    hover = [],
    empty = [];
  const context = vm.createContext({
    document,
    window,
    innerWidth: 1000,
    innerHeight: 500,
    marks: {
      on: (name, fn) => {
        events[name] = fn;
      },
      hover: (value) => hover.push(value),
      dismiss: (value) => empty.push(value),
    },
  });
  script(context, "label.js");
  script(context, "overlay.js");
  events.mark({ action: "label", x: 0, y: 0, text: "<b>literal</b>" });
  const label = document.body.children[0];
  assert.equal(label.classList.contains("below"), true);
  assert.equal(label.querySelector("span").textContent, "<b>literal</b>");
  assert.equal(label.querySelector("span").style.left, "8px");
  events.mark({ action: "label", x: 1000, y: 1000, text: "bottom" });
  assert.equal(
    document.body.children[1].querySelector("span").style.left,
    "-128px",
  );
  events.mark({ action: "line", x: 10, y: 20, w: 10, h: 5 });
  const line = document.body.children[2];
  assert.equal(line.querySelector("svg").getAttribute("width"), "100%");
  const close = line.querySelector("button");
  close.emit("mouseenter");
  close.emit("mouseleave");
  window.emit("blur");
  assert.deepEqual(hover, [true, false, false]);
  close.emit("click");
  assert.deepEqual(empty, [false]);
  assert.equal(document.body.children.length, 2);
  events.clear();
  events.mark({ action: "box", x: 40, y: 100, text: "right" });
  const last = document.body.children[0];
  assert.equal(last.querySelector("span").style.left, "0px");
  last.querySelector("button").emit("click");
  assert.deepEqual(empty, [false, true]);
});

test("the audio worklet clips samples and emits exactly one 20 ms block at a time", () => {
  for (const rate of [16000, 24000, 48000]) {
    const chunks = [];
    let Processor;
    const context = vm.createContext({
      sampleRate: rate,
      AudioWorkletProcessor: class {
        port = { postMessage: (b) => chunks.push(new Int16Array(b).slice()) };
      },
      registerProcessor(name, constructor) {
        assert.equal(name, "pcm");
        Processor = constructor;
      },
    });
    script(context, "audio.js");
    const worklet = new Processor();
    const size = rate / 50;
    assert.equal(worklet.process([[]]), true);
    worklet.process([[[-2, 2]]]);
    worklet.process([[new Float32Array(size - 3)]]);
    assert.equal(chunks.length, 0);
    worklet.process([[[0.5]]]);
    assert.equal(chunks.length, 1);
    assert.equal(chunks[0].length, size);
    assert.equal(chunks[0][0], -32767);
    assert.equal(chunks[0][1], 32767);
    assert.equal(chunks[0].at(-1), 16383);
    worklet.process([[new Float32Array(size)]]);
    assert.equal(chunks.length, 2);
    assert.ok(chunks[1].every((v) => v === 0));
  }
});

test("the control worker suppresses stale presses and closes its private adapter", async () => {
  let message,
    closed = 0,
    disposed = 0;
  const replies = [];
  const parentPort = {
    on(name, handler) {
      assert.equal(name, "message");
      message = handler;
    },
    postMessage: (event) => replies.push(event),
    close: () => closed++,
  };
  const adapter = {
    press: ({ beforePress }) => beforePress(),
    error() {
      throw Error("unavailable");
    },
    dispose: () => disposed++,
  };
  const context = vm.createContext({
    require(name) {
      if (name === "node:worker_threads") return { parentPort };
      assert.equal(name, "./mac");
      return adapter;
    },
  });
  script(context, "controls/worker.js");
  const aborted = new Int32Array(new SharedArrayBuffer(8));
  Atomics.store(aborted, 1, 1);
  await message({ method: "press", aborted });
  await message({ method: "error", aborted });
  Atomics.store(aborted, 0, 1);
  await message({ method: "press", aborted });
  await message({ method: "close" });
  assert.deepEqual(replies, ["beforePress", true, null, false]);
  assert.deepEqual([disposed, closed], [1, 1]);
});
