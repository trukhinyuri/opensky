const test = require("node:test");
const assert = require("node:assert/strict");
const { renderer, tick } = require("./renderer-fixture");

test("typed requests preserve the draft across composition, history and dismissal", async () => {
  const r = await renderer({ language: "ru" });
  const prompt = r.el("prompt");
  assert.equal(prompt.lang, "ru");
  assert.match(prompt.placeholder, /Открой файл/);
  prompt.value = "я";
  prompt.oninput();
  assert.equal(r.messages("warm").length, 1);
  r.press("Enter", { isComposing: true });
  assert.equal(r.messages("command").length, 0);
  r.press("Enter");
  assert.deepEqual(r.messages("command"), [["command", "я"]]);
  prompt.value = "черновик";
  r.press("ArrowUp");
  assert.equal(prompt.value, "я");
  r.press("ArrowDown");
  assert.equal(prompt.value, "черновик");
  r.press("Escape");
  assert.equal(prompt.value, "");
  prompt.value = "я".repeat(4097);
  r.press("Enter");
  assert.equal(r.messages("command").length, 1);
  assert.match(r.el("answer").textContent, /8 KB/);
  assert.equal(prompt.value.length, 4097);
  prompt.value = "я".repeat(4096);
  r.press("Enter");
  assert.equal(r.messages("command").length, 2);
  await r.ui("status", "Done");
  assert.equal(r.el("response").hidden, false);
  await r.advance(1400);
  assert.equal(r.el("response").hidden, true);
  await r.ui("busy", true);
  r.press("Escape");
  assert.deepEqual(r.messages("stop").at(-1), ["stop"]);
  await r.ui("reset");
  r.press("Escape");
  assert.deepEqual(r.messages("hide"), [["hide"]]);
});

test("drag uses the initiating pointer and never starts on text being edited", async () => {
  const r = await renderer();
  const target = r.el("prompt");
  const form = r.el("command");
  const p = { target, button: 0, pointerId: 2, screenX: 50, screenY: 30 };
  target.value = "in progress";
  form.emit("pointerdown", p);
  assert.equal(r.messages("drag").length, 0);
  target.value = "";
  form.emit("pointerdown", p);
  form.emit("pointermove", { ...p, screenX: 200, pointerId: 3 });
  form.emit("pointermove", { ...p, screenX: 54 });
  form.emit("lostpointercapture", p);
  assert.deepEqual(r.messages("drag"), [
    ["drag", "begin"],
    ["drag", "cancel"],
  ]);
  form.emit("pointerdown", p);
  form.emit("pointermove", { ...p, screenX: 55 });
  form.emit("lostpointercapture", p);
  assert.deepEqual(r.messages("drag").slice(-2), [
    ["drag", "move"],
    ["drag", "end"],
  ]);
  target.scrollHeight = 151;
  r.window.emit("resize");
  assert.equal(target.style.height, "108px");
  assert.equal(target.style.overflowY, "auto");
});

test("reset while awaiting microphone access closes the late stream exactly once", async () => {
  const r = await renderer({}, { voice: () => ({ rate: 24000 }) });
  let accept;
  const result = new Promise((resolve) => {
    accept = resolve;
  });
  let stops = 0;
  r.mediaDevices.getUserMedia = () => result;
  const begin = r.ui("autoListen");
  await tick();
  assert.equal(r.el("go").disabled, true);
  await r.ui("reset");
  accept({ getTracks: () => [{ stop: () => stops++ }] });
  await begin;
  assert.equal(stops, 1);
  assert.equal(r.el("go").disabled, false);
  assert.equal(r.el("listening").hidden, true);
  assert.equal(r.messages("audio").length, 0);
});

test("mute, Stop and reset suppress late audio and release the active input", async () => {
  const r = await renderer({}, { voice: () => ({ rate: 24000 }) });
  let closed = 0,
    stopped = 0,
    port;
  const track = { enabled: true, stop: () => stopped++ };
  r.mediaDevices.getUserMedia = async () => ({
    getTracks: () => [track],
    getAudioTracks: () => [track],
  });
  r.context.AudioContext = class {
    audioWorklet = {
      addModule: async (name) => assert.equal(name, "audio.js"),
    };
    createMediaStreamSource() {
      return { connect: (node) => node };
    }
    async resume() {}
    close() {
      closed++;
    }
  };
  r.context.AudioWorkletNode = class {
    constructor() {
      this.port = port = {};
    }
    connect() {}
  };
  await r.ui("autoListen");
  assert.equal(r.el("go").getAttribute("aria-pressed"), "true");
  assert.equal(r.el("entry").hidden, true);
  const level = () => r.el("expand").style["--energy"];
  assert.equal(level(), undefined);
  port.onmessage({ data: new Int16Array(4).buffer });
  assert.equal(level(), "0");
  port.onmessage({ data: new Int16Array([32767, 0, 0, 0]).buffer });
  assert.equal(level(), "1");
  const chunk = { data: new Int16Array([300, 0, 0, 0]).buffer };
  port.onmessage(chunk);
  assert.equal(r.messages("audio").length, 3);
  assert.equal(level(), "0.05");
  r.el("expand").click();
  assert.equal(r.el("entry").hidden, false);
  r.el("go").click();
  assert.equal(track.enabled, false);
  port.onmessage(chunk);
  assert.equal(r.messages("audio").length, 3);
  assert.equal(level(), "0.05");
  assert.equal(r.messages("mute").length, 1);
  track.onended();
  assert.equal(r.messages("stop").length, 1);
  await r.ui("reset");
  await r.ui("reset");
  port.onmessage(chunk);
  assert.deepEqual([stopped, closed, r.messages("audio").length], [1, 1, 3]);
  assert.equal(r.el("expand").style["--energy"], undefined);
});

test("capture requests reuse a stream, crop in source pixels and release on cancellation", async () => {
  const r = await renderer();
  let acquisitions = 0,
    stopped = 0;
  const track = { stop: () => stopped++ };
  const frames = r.frames;
  r.mediaDevices.getDisplayMedia = async () => {
    acquisitions++;
    return { getVideoTracks: () => [track], getTracks: () => [track] };
  };
  await r.ui("media", { id: 1, kind: "frame" });
  await r.ui("media", {
    id: 2,
    kind: "crop",
    arg: { x: 250, y: 0, w: 500, h: 500 },
  });
  assert.equal(acquisitions, 1);
  assert.deepEqual(frames[0], [0, 0, 1920, 1080, 0, 0, 1440, 810]);
  assert.deepEqual(frames[1], [480, 0, 960, 540, 0, 0, 960, 540]);
  assert.deepEqual(r.messages("result"), [
    ["result", 1, "image/jpeg"],
    ["result", 2, "crop"],
  ]);
  track.onended();
  assert.equal(r.messages("stop").length, 1);
  await r.ui("release");
  assert.equal(stopped, 1);
  r.mediaDevices.getDisplayMedia = async () => {
    throw Error("unavailable");
  };
  await r.ui("media", { id: 3, kind: "frame" });
  assert.deepEqual(r.messages("result").at(-1), [
    "result",
    3,
    null,
    "unavailable",
  ]);
});

test("a failed voice request survives reset but is displayed only once", async () => {
  const r = await renderer(
    {},
    {
      voice: () => {
        throw Error(
          "Error invoking remote method 'voice': Error: test unavailable",
        );
      },
    },
  );
  await r.ui("autoListen");
  await r.ui("reset");
  await r.ui("status", "");
  assert.equal(r.el("answer").textContent, "test unavailable");
  await r.ui("status", "");
  assert.equal(r.el("answer").textContent, "");
});
