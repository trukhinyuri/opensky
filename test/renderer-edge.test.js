const test = require("node:test");
const assert = require("node:assert/strict");
const { renderer, tick } = require("./renderer-fixture");

test("UI events preserve the draft while switching settings and reconnecting", async () => {
  const r = await renderer({ glass: true });
  const prompt = r.el("prompt");
  assert.equal(r.document.documentElement.classList.contains("native"), true);
  await r.ui("portable");
  assert.equal(r.document.documentElement.classList.contains("native"), false);
  await r.ui("tooLong", "retained");
  assert.equal(prompt.value, "retained");
  await r.ui("escape");
  assert.equal(prompt.value, "");
  await r.ui("escape");
  assert.equal(r.el("response").hidden, true);
  await r.press(",", { metaKey: true });
  assert.equal(r.el("optionsPage").hidden, false);
  await r.ui("escape");
  assert.equal(r.el("settings").hidden, true);
  await r.ui("setup", "pending");
  assert.equal(prompt.value, "pending");
  await r.ui("back");
  await r.ui("reconnect");
  await tick();
  assert.equal(r.el("connectionPage").hidden, false);
  await r.ui("back");
  await r.ui("model", "test-model");
  assert.match(prompt.getAttribute("aria-description"), /test-model/);
  await r.ui("focus");
  assert.equal(r.document.activeElement, prompt);
  await r.ui("muted");
  assert.equal(r.el("entry").hidden, false);
  await r.ui("voiceMode");
  await tick();
  await r.press("d", { ctrlKey: true });
  assert.equal(r.requests("voice").length, 2);
});

test("recording cancellation, timer expiry and recorder errors produce exactly one result each", async () => {
  const r = await renderer();
  const input = { getVideoTracks: () => [{}], getTracks: () => [] };
  r.mediaDevices.getDisplayMedia = async () => input;
  let latest;
  r.context.MediaRecorder = class {
    constructor(source, options) {
      assert.equal(source, input);
      assert.equal(options.mimeType, "video/webm");
      latest = this;
    }
    start() {
      this.state = "recording";
    }
    stop() {
      assert.equal(this.state, "recording");
      this.state = "inactive";
      this.ondataavailable({ data: new Uint8Array([9, 7]) });
      this.onstop();
    }
  };
  const record = (id) => r.ui("media", { id, kind: "record", arg: 1 });
  const a = record(5);
  await tick();
  await r.ui("cancel");
  await a;
  await r.advance(1000);
  const b = record(6);
  await tick();
  await r.advance(1000);
  await b;
  const c = record(7);
  await tick();
  latest.onerror();
  await c;
  const results = r.messages("result");
  assert.equal(results.length, 3);
  for (const entry of results.slice(0, 2)) {
    assert.deepEqual(Array.from(new Uint8Array(entry[2])), [9, 7]);
  }
  assert.deepEqual(results[2], ["result", 7, null, "Recording failed"]);
});

test("Stop rejects a late display stream before reading a pixel", async () => {
  const r = await renderer();
  const waiting = Promise.withResolvers();
  let stops = 0;
  r.mediaDevices.getDisplayMedia = () => waiting.promise;
  const capture = r.ui("media", { id: 9, kind: "frame" });
  await r.ui("release");
  waiting.resolve({ getTracks: () => [{ stop: () => stops++ }] });
  await capture;
  assert.equal(stops, 1);
  assert.equal(r.frames.length, 0);
  assert.deepEqual(r.messages("result").at(-1), [
    "result",
    9,
    null,
    "Cancelled",
  ]);
});

test("first-use approval checks all devices before starting an opted-in session", async () => {
  const r = await renderer(
    { onboarded: false, platform: "linux" },
    {
      permissions: () => ({ input: "allow", screen: "test", mic: "test" }),
      testScreen: () => false,
    },
  );
  let releases = 0;
  const sample = async () => ({
    getTracks: () => [{ stop: () => releases++ }],
  });
  r.mediaDevices.getUserMedia = sample;
  r.mediaDevices.getDisplayMedia = sample;
  r.el("actionSpeed").value = "fast";
  r.el("pointerMode").value = "step";
  await r.el("pointerMode").onchange();
  assert.equal(r.prefs.pointerMode, "step");
  r.el("settings").requestSubmit();
  await tick();
  r.el("settings").requestSubmit();
  await tick();
  assert.deepEqual(
    r.requests("permissions").filter((v) => v.length === 2),
    [["permissions", "input"]],
  );
  assert.equal(releases, 2);
  assert.equal(r.requests("save").length, 1);
  assert.equal(r.requests("voice").length, 1);
  assert.ok(
    r.calls.findIndex((x) => x[0] === "save") <
      r.calls.findIndex((x) => x[0] === "voice"),
  );
});

test("no automatic sign-in follows provider errors or stale account data", async () => {
  const r = await renderer(
    { onboarded: false },
    {
      account: () => {
        throw Error("fixture session unavailable");
      },
      gatewayModels: () => ({ models: [], speech: false }),
      permissions: () => ({ input: "help", screen: "ready", mic: "ready" }),
    },
  );
  await r.select("vercel");
  assert.match(r.el("setupError").textContent, /gateway catalog/);
  assert.equal(r.el("modelList").value, "vision");
  await r.select("chatgpt");
  assert.equal(r.el("account").textContent, "fixture session unavailable");
  assert.equal(r.el("login").hidden, false);
  r.el("tabPermissions").click();
  await tick();
  await r.el("inputPerm").click();
  assert.ok(r.requests("permissions").some((call) => call[1] === "help"));
  assert.ok(r.requests("account").every((call) => call[1] === false));
  assert.equal(r.requests("voice").length, 0);
});

test("an unsupported language and an unavailable local model remain visible in the guide", async () => {
  const r = await renderer(
    { onboarded: false, language: "xx" },
    {
      localSetup: () => ({}),
    },
  );
  r.el("chooseSetup").click();
  await r
    .el("guideChoices")
    .children.find((button) => button.dataset.route === "local")
    .click();
  r.el("guideProvider").value = "studio";
  await r.el("guideProvider").onchange();
  assert.match(r.el("guideStatus").textContent, /Studio/);
  assert.match(r.el("guideStatus").textContent, /Text only in this language/);
  r.service.localModels = () => {
    throw Error("model disappeared");
  };
  await r.el("useSetup").click();
  assert.equal(r.el("setupError").textContent, "model disappeared");
  assert.equal(r.requests("save").length, 0);
});

test("visible controls dispatch one Stop per click, keep the reply dismissible and request a hide", async () => {
  const r = await renderer();
  await r.ui("status", "response");
  r.el("dismiss").click();
  assert.equal(r.el("response").hidden, true);
  await r.ui("busy", true);
  r.el("stop").click();
  r.el("voiceStop").click();
  r.el("hide").click();
  assert.equal(r.messages("stop").length, 2);
  assert.deepEqual(r.messages("hide"), [["hide"]]);
});

test("failed speech probes and unavailable accounts leave a text-only recovery path", async () => {
  const r = await renderer(
    { onboarded: false },
    {
      speechReady: () => {
        throw Error("unavailable");
      },
      account: () => {
        throw Error("signed out");
      },
    },
  );
  assert.equal(r.el("voiceOptions").hidden, false);
  await r.advance(5000);
  assert.equal(r.el("voiceOptions").hidden, true);
  r.el("chooseSetup").click();
  await r
    .el("guideChoices")
    .children.find((button) => button.dataset.route === "chat")
    .click();
  assert.match(r.el("guideStatus").textContent, /Sign in/);
  assert.equal(r.requests("voice").length, 0);
});

test("a hidden display and an empty draft do not generate requests or invalid resize geometry", async () => {
  const r = await renderer({ language: "auto" });
  const input = r.el("prompt");
  assert.equal(input.lang, "");
  input.clientWidth = 0;
  input.style.height = "37px";
  r.el("entry").getBoundingClientRect = () => ({
    x: 0,
    y: 0,
    width: 0,
    height: 50,
  });
  r.window.emit("resize");
  assert.equal(input.style.height, "37px");
  assert.equal(r.messages("resize").at(-1)[4][0], null);
  input.value = " ";
  r.el("command").requestSubmit();
  input.value = "retained";
  await r.ui("settings");
  r.el("command").requestSubmit();
  assert.equal(r.messages("command").length, 0);
  assert.equal(input.value, "retained");
  await r.ui("back");
  await r.press("Enter", { repeat: true });
  assert.equal(r.messages("command").length, 0);
  r.el("command").emit("lostpointercapture", { pointerId: 51 });
  assert.equal(r.messages("drag").length, 0);
});

test("the listening pill shows localized status and clears only temporary completion text", async () => {
  const r = await renderer({
    provider: "gemini",
    languages: [
      {
        id: "en",
        label: "English",
        status: { done: "Completed locally", listening: "Ready here" },
      },
    ],
  });
  assert.equal(r.el("state").title, "Sharing mic + screen");
  await r.ui("busy", true);
  await r.ui("status", "Done");
  assert.equal(r.el("answer").textContent, "Completed locally");
  assert.equal(r.el("state").textContent, "Done");
  await r.advance(1400);
  assert.equal(r.el("answer").textContent, "");
  assert.equal(r.el("state").textContent, "Ready here");
  await r.ui("model", "");
  assert.match(r.el("subtitle").textContent, /Automatic model/);
});

test("voice setup ignores a repeated request and a Stop during worklet initialization", async () => {
  const start = Promise.withResolvers();
  const worklet = Promise.withResolvers();
  const r = await renderer({}, { voice: () => start.promise });
  let rate = 0,
    closes = 0,
    stops = 0,
    processorCreated = false;
  r.context.AudioContext = class {
    constructor(options) {
      rate = options.sampleRate;
    }
    audioWorklet = { addModule: () => worklet.promise };
    close() {
      closes++;
    }
  };
  r.context.AudioWorkletNode = class {
    constructor() {
      processorCreated = true;
    }
  };
  const track = {
    stop() {
      stops++;
    },
  };
  r.mediaDevices.getUserMedia = async () => ({
    getTracks: () => [track],
    getAudioTracks: () => [track],
  });
  const waiting = r.ui("autoListen");
  await tick();
  await r.ui("voiceMode");
  await r.ui("autoListen");
  r.el("prompt").value = "do not send while opening";
  r.el("command").requestSubmit();
  assert.equal(r.messages("command").length, 0);
  assert.equal(r.requests("voice").length, 1);
  start.resolve({ capture: true });
  await tick();
  assert.equal(rate, 24000);
  await r.ui("reset");
  worklet.resolve();
  await waiting;
  assert.equal(stops, 1);
  assert.equal(closes, 1);
  assert.equal(processorCreated, false);
  assert.equal(r.messages("audio").length, 0);
});

test("an unfinished onboarding never records a microphone request from the voice shortcut", async () => {
  const r = await renderer({ onboarded: false });
  await r.ui("back");
  await r.ui("voiceMode");
  await tick();
  assert.equal(r.el("settings").hidden, false);
  assert.equal(r.requests("voice").length, 0);
});

test("a capture released by Stop settles exactly once even if the recording timer also fires", async () => {
  const r = await renderer();
  const input = { getVideoTracks: () => [{}], getTracks: () => [] };
  r.mediaDevices.getDisplayMedia = async () => input;
  let ends = 0;
  r.context.MediaRecorder = class {
    start() {
      this.state = "recording";
    }
    stop() {
      this.state = "inactive";
      ends++;
      this.ondataavailable({ data: new Uint8Array([4]) });
      this.onstop();
    }
  };
  const capture = r.ui("media", { id: 18, kind: "record", arg: 1 });
  await tick();
  await r.ui("release");
  await capture;
  await r.advance(1000);
  assert.equal(ends, 1);
  assert.equal(r.messages("result").length, 1);
  assert.equal(r.messages("result")[0][1], 18);
});

test("a second voice press after denied microphone access is harmless before the reset arrives", async () => {
  const r = await renderer(
    {},
    { voice: () => ({ rate: 16000, capture: false }) },
  );
  r.mediaDevices.getUserMedia = async () => {
    throw Error("microphone denied");
  };
  await r.ui("autoListen");
  assert.equal(r.messages("stop").length, 1);
  await r.ui("voiceMode");
  await r.ui("reset");
  assert.equal(r.requests("voice").length, 1);
  assert.equal(r.messages("audio").length, 0);
  assert.equal(r.el("go").getAttribute("aria-pressed"), "false");
});
