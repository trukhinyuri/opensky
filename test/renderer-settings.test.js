const test = require("node:test");
const assert = require("node:assert/strict");
const { renderer, tick } = require("./renderer-fixture");

async function firstRun(values, handlers) {
  const r = await renderer({ onboarded: false, ...values }, handlers);
  assert.equal(r.el("settings").hidden, false);
  assert.equal(r.el("connectionPage").hidden, false);
  assert.equal(r.el("display").value, "20");
  return r;
}

function route(r, name) {
  return r
    .el("guideChoices")
    .children.find((button) => button.dataset.route === name)
    .click();
}

test("the setup guide recommends a saved live provider without persisting or recording", async () => {
  const r = await firstRun();
  r.el("chooseSetup").click();
  assert.equal(r.el("guidePage").hidden, false);
  await route(r, "live");
  assert.equal(r.el("guideProvider").value, "routerlive");
  assert.equal(r.el("guideModel").textContent, "live-r");
  assert.match(r.el("guideStatus").textContent, /API key found/);
  r.el("guideProvider").value = "gemini";
  await r.el("guideProvider").onchange();
  assert.match(
    r.el("guideStatus").textContent,
    /Add your Google Gemini API key/,
  );
  await r.el("useSetup").click();
  assert.equal(r.el("provider").value, "gemini");
  assert.equal(r.el("autoListen").checked, false);
  assert.equal(r.document.activeElement, r.el("key"));
  r.el("settings").requestSubmit();
  assert.match(r.el("setupError").textContent, /Enter your/);
  assert.equal(r.requests("save").length, 0);
  assert.equal(r.requests("voice").length, 0);
});

test("local discovery cannot replace a later connection choice", async () => {
  let resolve;
  const pending = new Promise((done) => {
    resolve = done;
  });
  const r = await firstRun({}, { localSetup: () => pending });
  r.el("chooseSetup").click();
  const earlier = route(r, "local");
  r.el("guideBack").click();
  await route(r, "chat");
  assert.equal(r.el("guideModel").textContent, "test-chat");
  resolve({ ollama: "obsolete", speech: false });
  await earlier;
  assert.equal(r.el("guideModel").textContent, "test-chat");
  await r.el("useSetup").click();
  assert.equal(r.el("provider").value, "chatgpt");
  assert.equal(r.el("localVoice").checked, true);
  assert.equal(r.el("modelList").value, "test-chat");
  assert.equal(r.requests("save").length, 0);
});

test("the local guide rejects an unverified recommendation and can recover", async () => {
  const r = await firstRun(
    {},
    {
      localSetup: () => ({}),
      localModels: () => ({ models: [], speech: false }),
    },
  );
  r.el("chooseSetup").click();
  await route(r, "local");
  assert.equal(r.el("guideInstall").hidden, false);
  assert.match(r.el("guideStatus").textContent, /No verified/);
  await r.el("useSetup").click();
  assert.equal(r.el("modelList").value, "custom");
  assert.equal(r.el("model").value, "");
  assert.match(r.el("setupError").textContent, /vision model/);
  r.el("settings").requestSubmit();
  assert.match(r.el("setupError").textContent, /Choose a model/);
  r.el("chooseSetup").click();
  r.service.localSetup = () => {
    throw Error("service unavailable");
  };
  await route(r, "local");
  assert.equal(r.el("useSetup").disabled, true);
  assert.equal(r.el("setupError").textContent, "service unavailable");
  r.service.localSetup = () => ({ studio: "vision", speech: true });
  await route(r, "local");
  assert.equal(r.el("guideProvider").value, "studio");
  assert.match(r.el("guideStatus").textContent, /Whisper ready/);
  r.el("guideDocs").click();
  assert.equal(r.el("guidePrivacy").textContent, r.el("localHelp").textContent);
  r.el("guideBack").click();
  r.el("guideBack").click();
  assert.equal(r.document.activeElement, r.el("chooseSetup"));
});

test("changing a custom destination clears the draft key and disarms automatic listening", async () => {
  const r = await firstRun({ provider: "custom", autoListen: true });
  const url = r.el("baseUrl");
  assert.equal(r.el("key").disabled, false);
  r.el("key").value = "synthetic";
  url.value = "https://example.invalid/v1/chat/completions";
  url.oninput();
  assert.equal(r.el("key").value, "synthetic");
  url.value = "https://second.invalid/v1";
  url.oninput();
  assert.equal(r.el("key").value, "");
  assert.equal(r.el("autoListen").checked, false);
  assert.equal(r.el("autoListen").disabled, true);
  assert.match(r.el("baseHint").textContent, /clears the previous key/);
  url.value = "http://example.invalid";
  url.oninput();
  assert.equal(r.el("key").disabled, true);
  r.el("settings").requestSubmit();
  assert.match(r.el("setupError").textContent, /HTTPS/);
  assert.equal(r.requests("save").length, 0);
  assert.equal(r.document.activeElement, url);
  r.el("back").click();
  assert.equal(r.el("settings").hidden, true);
});

test("text-only onboarding stores the selected display without capturing input", async () => {
  const r = await firstRun({ autoListen: true });
  r.el("display").value = "10";
  r.el("settings").requestSubmit();
  await tick();
  assert.equal(r.el("permissionPage").hidden, false);
  assert.equal(r.el("save").textContent, "Start listening");
  assert.equal(r.el("secondary").textContent, "Use text only");
  await r.el("secondary").click();
  assert.equal(r.requests("save").length, 1);
  const values = r.requests("save")[0][1];
  assert.equal(values.autoListen, false);
  assert.equal(values.displayId, 10);
  assert.equal(values.provider, "ollama");
  assert.equal(values.model, "local-vision");
  assert.equal(r.el("settings").hidden, true);
  assert.equal(r.requests("voice").length, 0);
  assert.equal(r.requests("testScreen").length, 0);
  assert.equal(r.document.activeElement, r.el("prompt"));
});

test("language, model, and local speech health control voice availability", async () => {
  const r = await firstRun();
  const lang = r.el("language");
  lang.value = "ru";
  lang.onchange();
  assert.equal(r.el("languageExamples").childElementCount, 2);
  assert.equal(r.el("voiceOptions").hidden, false);
  lang.value = "xx";
  lang.onchange();
  assert.match(r.el("languageHint").textContent, /Whisper can’t/);
  assert.equal(r.el("voiceOptions").hidden, true);
  lang.value = "en";
  lang.onchange();
  r.service.speechReady = () => false;
  await r.advance(5000);
  assert.equal(r.el("voiceOptions").hidden, true);
  r.service.speechReady = () => true;
  r.window.emit("focus");
  await tick();
  assert.equal(r.el("voiceOptions").hidden, false);
  await r.select("studio");
  assert.equal(r.el("autoListen").checked, false);
  await r.select("minicpm");
  assert.equal(r.el("controlOptions").hidden, true);
  assert.match(r.el("capability").textContent, /Live/);
  r.el("localGuide").click();
  assert.equal(r.el("localGuide").getAttribute("aria-expanded"), "true");
});

test("provider fallback, login and model tiers do not retain input from other providers", async () => {
  const r = await firstRun({ provider: "chatgpt" }, { account: () => [] });
  assert.equal(r.el("provider").value, "api");
  assert.equal(r.el("fallback").hidden, false);
  r.el("key").value = "fixture";
  await r.select("chatgpt");
  assert.equal(r.el("key").value, "");
  assert.equal(r.el("login").hidden, false);
  assert.equal(r.el("save").disabled, true);
  r.service.account = () => [
    { id: "model-1", audio: true, tiers: [{ id: "fast", name: "Fast" }] },
  ];
  await r.el("login").click();
  assert.equal(r.el("login").hidden, true);
  assert.equal(r.el("speedOptions").hidden, false);
  assert.equal(r.el("speed").childElementCount, 2);
  r.el("localVoice").checked = true;
  await r.el("localVoice").onchange();
  assert.equal(r.el("autoListen").checked, false);
  r.service.gatewayModels = () => {
    throw Error("offline");
  };
  await r.el("rescan").click();
  assert.equal(r.el("voiceOptions").hidden, true);
  r.service.routerModels = () => [];
  await r.select("openrouter");
  assert.equal(r.el("modelList").value, "vision-default");
  assert.match(r.el("setupError").textContent, /default model/);
  r.el("remove").click();
  assert.match(r.el("key").placeholder, /removed/);
  r.service.getKey = () => {
    throw Error("not available");
  };
  await r.el("getKey").click();
  assert.equal(r.el("setupError").textContent, "not available");
});

test("settings restore access controls after denied permission and discard stale grants", async () => {
  let state = {
    input: "help",
    detail: "Desktop setup needed",
    screen: "test",
    mic: "restricted",
  };
  const r = await firstRun(
    {},
    { permissions: () => state, testScreen: () => true },
  );
  r.el("tabPermissions").click();
  await tick();
  assert.equal(r.el("micPerm").disabled, true);
  await r.el("screenPerm").click();
  assert.equal(r.el("screenPerm").disabled, true);
  state = { ...state, screen: "settings" };
  r.window.emit("focus");
  await tick();
  assert.match(r.el("screenPerm").textContent, /Settings/);
  r.service.testScreen = () => false;
  r.mediaDevices.getDisplayMedia = async () => {
    throw Error("denied");
  };
  await r.el("checkAll").click();
  assert.equal(r.el("checkAll").disabled, false);
  assert.equal(r.el("tabOptions").disabled, false);
  assert.match(r.el("setupError").textContent, /Desktop setup needed/);
  assert.match(r.el("setupError").textContent, /denied/);
  assert.equal(r.requests("save").length, 0);
});

test("options record a chord, cancel invalid edits, and restore failed pointer changes", async () => {
  const r = await renderer();
  await r.ui("settings");
  assert.equal(r.el("optionsPage").hidden, false);
  const shortcut = r.el("shortcut");
  shortcut.click();
  const key = {
    key: "a",
    code: "KeyA",
    preventDefault() {},
    stopPropagation() {},
  };
  shortcut.onkeydown(key);
  assert.equal(shortcut.getAttribute("aria-pressed"), "true");
  shortcut.onkeydown({ ...key, metaKey: true, shiftKey: true });
  assert.equal(shortcut.textContent, "⌘ ⇧ A");
  shortcut.click();
  shortcut.onkeydown({ ...key, key: "Escape" });
  assert.equal(shortcut.textContent, "⌘ ⇧ A");
  r.el("editPreferences").click();
  assert.equal(r.document.activeElement, r.el("preferences"));
  r.service.pointerMode = () => {
    throw Error("pointer unavailable");
  };
  const pointer = r.el("pointerMode");
  pointer.value = "trackpad";
  await pointer.onchange();
  assert.equal(pointer.value, "mouse");
  assert.equal(pointer.disabled, false);
  r.service.save = () => {
    throw Error("shortcut unavailable");
  };
  r.el("settings").requestSubmit();
  await tick();
  assert.equal(r.requests("save")[0][1].shortcut, "CommandOrControl+Shift+A");
  assert.equal(r.el("optionsPage").hidden, false);
  assert.equal(r.el("setupError").textContent, "shortcut unavailable");
  assert.equal(r.el("save").disabled, false);
});

test("a provider that finishes late cannot retarget the model or reopen an earlier account", async () => {
  for (const [previous, lookup] of [
    ["vercel", "gatewayModels"],
    ["studio", "localModels"],
    ["chatgpt", "account"],
  ]) {
    const r = await firstRun();
    let complete;
    r.service[lookup] = () =>
      new Promise((resolve) => {
        complete = resolve;
      });
    const waiting = r.select(previous);
    await tick();
    assert.equal(typeof complete, "function");
    await r.select("api");
    const current = r.el("modelList").value;
    complete(
      lookup === "account"
        ? [{ id: "late-model", audio: true }]
        : { models: [], speech: true },
    );
    await waiting;
    assert.equal(r.el("provider").value, "api");
    assert.equal(r.el("modelList").value, current);
    assert.equal(r.requests("voice").length, 0);
    assert.equal(r.requests("save").length, 0);
  }
});

test("retained service tier and late Whisper checks follow the active provider", async () => {
  const r = await firstRun(
    { provider: "chatgpt", speed: "fast" },
    {
      account: () => [
        { id: "test-chat", audio: true, tiers: [{ id: "fast", name: "Fast" }] },
      ],
    },
  );
  assert.equal(r.el("speed").value, "fast");
  let complete;
  r.service.gatewayModels = () =>
    new Promise((resolve) => {
      complete = resolve;
    });
  r.el("localVoice").checked = true;
  const waiting = r.el("localVoice").onchange();
  await tick();
  r.el("localVoice").checked = false;
  await r.el("localVoice").onchange();
  complete({ models: [], speech: true });
  await waiting;
  assert.equal(r.el("autoListen").checked, false);
  assert.equal(r.el("localVoice").checked, false);
  r.service.gatewayModels = () => ({ models: [], speech: false });
  r.el("localVoice").checked = true;
  await r.el("rescan").click();
  assert.equal(r.requests("gatewayModels").length, 2);
  assert.match(r.el("localState").textContent, /Text only/);
});

test("empty provider catalogs preserve a saved gateway ID and permit an explicit Ollama refresh", async () => {
  const r = await firstRun();
  await r.select("vercel");
  assert.match(r.el("setupError").textContent, /catalog/);
  r.service.gatewayModels = () => ({
    models: [{ id: "vision" }],
    speech: true,
  });
  await r.el("rescan").click();
  assert.equal(r.el("modelList").value, "vision");
  r.service.localModels = () => ({
    models: [],
    speech: false,
    error: "No models",
  });
  await r.select("studio");
  assert.equal(r.el("modelList").children[0].text, "No model connected");
  r.service.localModels = () => ({
    models: ["local-vision", "other-model"],
    speech: true,
  });
  await r.select("ollama");
  r.el("modelList").value = "other-model";
  await r.el("rescan").click();
  assert.equal(r.el("modelList").value, "other-model");
  assert.equal(r.requests("voice").length, 0);
});

test("recording a shortcut ignores Tab, modifier keys and closed editors", async () => {
  const r = await renderer({ shortcut: "", platform: "linux" });
  await r.ui("settings");
  const shortcut = r.el("shortcut");
  assert.match(shortcut.textContent, /Choose shortcut/);
  shortcut.onkeydown({ key: "q", code: "KeyQ" });
  shortcut.click();
  shortcut.onkeydown({ key: "Tab", code: "Tab" });
  shortcut.onkeydown({
    key: "Control",
    code: "ControlLeft",
    ctrlKey: true,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(shortcut.getAttribute("aria-pressed"), "true");
  shortcut.click();
  assert.equal(shortcut.getAttribute("aria-pressed"), "false");
  shortcut.click();
  shortcut.onkeydown({
    key: "b",
    code: "KeyB",
    ctrlKey: true,
    altKey: true,
    preventDefault() {},
    stopPropagation() {},
  });
  assert.equal(shortcut.getAttribute("aria-pressed"), "false");
  r.el("editPreferences").click();
  r.el("editPreferences").click();
  assert.equal(r.el("preferences").hidden, true);
  r.el("settings").requestSubmit();
  await tick();
  assert.equal(r.requests("save")[0][1].shortcut, "Control+Alt+B");
});

test("the custom endpoint preview can use an environment binding without exposing the secret", async () => {
  const r = await renderer();
  await r.ui("settings");
  r.prefs.credentials.custom.envBaseUrl = r.prefs.customBaseUrl;
  await r.select("custom");
  assert.equal(r.el("key").disabled, true);
  assert.match(r.el("key").placeholder, /OPENSKY_CUSTOM_API_KEY/);
  r.prefs.credentials.custom.envBaseUrl = "";
  r.el("baseUrl").oninput();
  r.el("remove").click();
  r.el("baseUrl").oninput();
  assert.match(r.el("key").placeholder, /removed/);
  r.el("settings").requestSubmit();
  await tick();
  const payload = r.requests("save")[0][1];
  assert.equal(payload.baseUrl, r.prefs.customBaseUrl);
  assert.equal(payload.remove, true);
  assert.equal(payload.key, "");
  assert.equal(r.requests("voice").length, 0);
});

test("repeated submission while saving produces only one local preference update", async () => {
  let finish;
  const r = await renderer(
    {},
    {
      save: () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    },
  );
  await r.ui("settings");
  r.el("settings").requestSubmit();
  r.el("settings").requestSubmit();
  await tick();
  assert.equal(r.requests("save").length, 1);
  finish(r.prefs);
  await tick();
  assert.equal(r.el("settings").hidden, true);
});

test("closing permissions during a pending check never starts another capture", async () => {
  const r = await firstRun();
  r.el("tabPermissions").click();
  await tick();
  const response = Promise.withResolvers();
  let requests = 0;
  r.service.permissions = async () => {
    if (requests++ === 0) return response.promise;
    return { input: "ready", screen: "ready", mic: "ready" };
  };
  const original = r.el("checkAll").click();
  await r.el("checkAll").onclick();
  await r.ui("back");
  response.resolve({ input: "allow", screen: "allow", mic: "allow" });
  await original;
  assert.equal(r.requests("testScreen").length, 0);
  assert.equal(r.requests("voice").length, 0);
  assert.equal(r.el("settings").hidden, true);
  assert.equal(r.el("checkAll").disabled, false);
});

test("a late speech health result is ignored once the settings window closes", async () => {
  const r = await firstRun();
  let finish;
  r.service.speechReady = () =>
    new Promise((resolve) => {
      finish = resolve;
    });
  const check = r.advance(5000);
  await tick();
  assert.equal(typeof finish, "function");
  await r.ui("back");
  finish(false);
  await check;
  assert.equal(r.el("settings").hidden, true);
  assert.equal(r.requests("voice").length, 0);
  assert.equal(r.requests("save").length, 0);
});

test("a configured provider environment only exposes its variable name", async () => {
  const r = await firstRun();
  r.prefs.credentials.api.env = "EXAMPLE_PROVIDER";
  await r.select("api");
  assert.equal(r.el("key").disabled, true);
  assert.equal(r.el("key").value, "");
  assert.match(r.el("key").placeholder, /EXAMPLE_PROVIDER/);
  assert.equal(r.el("remove").hidden, true);
  assert.equal(r.requests("getKey").length, 0);
});

test("a localized first run offers text when Whisper does not cover the selected language", async () => {
  const r = await firstRun({ locale: "zh-Hans", language: "xx" });
  assert.equal(r.document.documentElement.lang, "zh-Hans");
  assert.equal(r.el("title").textContent, "欢迎使用 Opensky");
  assert.equal(r.el("language").value, "xx");
  assert.equal(r.el("voiceOptions").hidden, true);
  assert.ok(r.el("languageHint").textContent.length > 0);
  assert.equal(r.requests("voice").length, 0);
});

test("the secondary option after a readiness check saves text-only setup", async () => {
  const r = await firstRun();
  r.el("tabPermissions").click();
  await tick();
  await r.el("checkAll").click();
  assert.equal(r.requests("testScreen").length, 0);
  await r.el("secondary").click();
  await tick();
  assert.equal(r.requests("save").length, 1);
  assert.equal(r.requests("voice").length, 0);
  assert.equal(r.el("settings").hidden, true);
});

test("a live suggestion respects the current draft without persisting it", async () => {
  const r = await firstRun({ provider: "gemini" });
  r.el("key").value = "test-only";
  r.el("chooseSetup").click();
  await route(r, "live");
  assert.equal(r.el("guideProvider").value, "gemini");
  assert.match(r.el("guideStatus").textContent, /API key found/);
  await r.el("useSetup").click();
  assert.equal(r.el("key").value, "test-only");
  r.el("provider").value = "api";
  await r.el("useSetup").onclick();
  assert.equal(r.el("provider").value, "api");
  assert.equal(r.requests("save").length, 0);
});

test("the active chat catalog is reused and no delayed suggestion can replace a newer provider", async () => {
  const r = await firstRun({ provider: "chatgpt" });
  const initial = r.requests("account").length;
  r.el("chooseSetup").click();
  await route(r, "chat");
  assert.equal(r.requests("account").length, initial);
  const hold = Promise.withResolvers();
  r.service.account = () => hold.promise;
  const accepting = r.el("useSetup").click();
  await tick();
  await r.select("api");
  hold.resolve([{ id: "late-result", audio: true }]);
  await accepting;
  assert.equal(r.el("provider").value, "api");
  assert.equal(r.requests("voice").length, 0);
});

test("a microphone pipeline with screen capture releases both streams when reset", async () => {
  const r = await renderer(
    {},
    { voice: () => ({ capture: true, rate: 16000 }) },
  );
  let stopped = 0;
  const audio = {
    enabled: true,
    stop() {
      stopped++;
    },
  };
  const video = {
    stop() {
      stopped++;
    },
  };
  const microphone = {
    getTracks: () => [audio],
    getAudioTracks: () => [audio],
  };
  r.mediaDevices.getUserMedia = async () => microphone;
  r.mediaDevices.getDisplayMedia = async () => ({
    getTracks: () => [video],
    getVideoTracks: () => [video],
  });
  r.context.AudioContext = class {
    audioWorklet = { addModule: async () => {} };
    createMediaStreamSource() {
      return { connect: (x) => x };
    }
    async resume() {}
    close() {}
  };
  r.context.AudioWorkletNode = class {
    port = {};
    connect() {}
  };
  await r.ui("autoListen");
  assert.equal(r.el("go").getAttribute("aria-pressed"), "true");
  await r.ui("voiceMode");
  assert.equal(audio.enabled, false);
  assert.equal(r.messages("mute").length, 1);
  await r.ui("reset");
  assert.equal(stopped, 2);
  assert.equal(r.messages("audio").length, 0);
});

test("a selected live provider respects explicit removal and a saved draft starts no recording", async () => {
  const r = await firstRun({ provider: "routerlive" });
  r.el("remove").click();
  r.el("chooseSetup").click();
  await route(r, "live");
  assert.equal(r.el("guideProvider").value, "gemini");
  assert.equal(r.requests("voice").length, 0);
  assert.equal(r.requests("save").length, 0);
});

test("an empty chat suggestion stays on sign-in when there is no session", async () => {
  const r = await firstRun({}, { account: () => [] });
  r.el("chooseSetup").click();
  await route(r, "chat");
  await r.el("useSetup").click();
  assert.equal(r.document.activeElement, r.el("login"));
  assert.equal(r.requests("voice").length, 0);
  assert.equal(r.requests("save").length, 0);
});

test("closed and duplicated speech probes leave permissions and preferences unchanged", async () => {
  const r = await firstRun();
  const response = Promise.withResolvers();
  r.service.speechReady = () => response.promise;
  const first = r.advance(5000);
  await tick();
  const calls = r.requests("speechReady").length;
  r.window.emit("focus");
  assert.equal(r.requests("speechReady").length, calls);
  response.resolve(true);
  await first;
  r.el("secondary").click();
  assert.equal(r.el("settings").hidden, true);
  assert.equal(r.requests("voice").length, 0);
});
