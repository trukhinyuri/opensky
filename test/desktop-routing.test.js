const assert = require("node:assert/strict");
const test = require("node:test");
const { desktop } = require("./desktop-fixture");
const { tick } = require("./renderer-fixture");

test("account discovery never signs in implicitly and ignores stale completions", async () => {
  const r = await desktop("darwin");
  const account = () => r.calls.logins.at(-1);
  const initial = await r.invoke("account", false);
  assert.ok(Array.isArray(initial));
  assert.equal(initial.length, 0);
  assert.ok(account().closed);
  assert.equal(r.calls.external.length, 0);
  const signingIn = r.invoke("account", true);
  await tick();
  assert.deepEqual(r.calls.external, [r.state.loginURL]);
  const done = (id) =>
    account().onEvent({
      method: "account/login/completed",
      params: { loginId: id, success: true },
    });
  done("old");
  await tick();
  assert.equal(account().closed, undefined);
  done("test-login");
  assert.equal((await signingIn)[0].id, "test");
  assert.ok(account().closed);
  r.state.granted = true;
  assert.equal((await r.invoke("account", false))[0].id, "test");
  assert.equal(r.calls.external.length, 1);
});

test("rejected and failed login attempts clean up their clients", async () => {
  const r = await desktop(
    "darwin",
    {},
    { loginURL: "https://example.invalid/" },
  );
  await assert.rejects(r.invoke("account", true), /Unexpected sign-in/);
  assert.equal(r.calls.external.length, 0);
  r.state.loginURL = "https://auth.openai.com/test-only";
  r.state.openError = true;
  await assert.rejects(r.invoke("account", true), /browser unavailable/);
  r.state.openError = false;
  const cancelled = assert.rejects(r.invoke("account", true), /cancelled/);
  await tick();
  r.calls.logins.at(-1).onEvent({
    method: "account/login/completed",
    params: { loginId: "test-login", success: false },
  });
  await cancelled;
  const disconnected = assert.rejects(r.invoke("account", true), /offline/);
  await tick();
  r.calls.logins.at(-1).onError("offline");
  await disconnected;
  const late = assert.rejects(r.invoke("account", true), /timed out/);
  await tick();
  await r.advance(180000);
  await late;
  assert.ok(r.calls.logins.every((session) => session.closed));
});

test("permission requests use platform-specific destinations and reject capture errors", async () => {
  const r = await desktop("darwin", {}, { screen: "denied", mic: "denied" });
  await r.invoke("permissions", "input");
  await r.invoke("permissions", "screen");
  await assert.rejects(r.invoke("permissions", "mic"), /Microphone/);
  assert.deepEqual(
    r.calls.external.map((url) => url.split("?")[1]),
    ["Privacy_Accessibility", "Privacy_ScreenCapture", "Privacy_Microphone"],
  );
  const selection = await new Promise((resolve) =>
    r.calls.requestFrame({ frame: r.bar.webContents.mainFrame }, resolve),
  );
  assert.equal(selection.video, undefined);
  assert.equal(r.calls.guard.bounds(), null);
  const windows = await desktop("win32");
  await windows.invoke("permissions", "mic");
  assert.deepEqual(windows.calls.external, ["ms-settings:privacy-microphone"]);
  windows.calls.activate();
  windows.bar.emit("closed");
  assert.equal(windows.calls.unwatched, true);
  assert.equal(windows.calls.closed, 1);
});

test("login warmup has bounded lifetime and an idle failure only requests reconnection", async () => {
  const r = await desktop("darwin");
  r.send("warm");
  r.send("warm");
  assert.equal(r.calls.clients.length, 1);
  await r.advance(90000);
  assert.equal(r.calls.clients[0].closed, true);
  r.send("warm");
  r.calls.clients.at(-1).error("Codex CLI missing in fixture");
  assert.equal(r.signals("reconnect").length, 1);
  r.state.connectionFailure = "Codex CLI missing in fixture";
  r.send("warm");
  assert.equal(r.signals("reconnect").length, 2);
  await assert.rejects(r.invoke("voice"), /Codex CLI/);
  assert.equal(r.signals("reconnect").length, 3);
  assert.equal(r.signals("media").length, 0);
});

test("voice readiness uses the selected provider and cancels stale work", async () => {
  for (const provider of ["chatgpt", "gemini", "minicpm", "openrouter"]) {
    const r = await desktop("darwin", { provider }, { synthetic: "test-only" });
    const voice = await r.invoke("voice");
    assert.equal(voice.rate, 24000);
    assert.equal(voice.capture, ["gemini", "minicpm"].includes(provider));
    const client = r.calls.clients[0];
    r.shortcuts.get("CommandOrControl+D")();
    assert.equal(r.signals("voiceMode").length, 1);
    client.selected("model");
    assert.equal(r.signals("model").at(-1), "model");
    client.status("ready");
    assert.equal(r.signals("busy").at(-1), true);
    r.send("audio", new ArrayBuffer(12));
    r.send("audio", new ArrayBuffer(8193));
    assert.equal(client.bytes.byteLength, 12);
    r.calls.menu.items.find((i) => i.label === "Session").submenu[1].click();
    assert.equal(client.closed, true);
    assert.equal(r.shortcuts.has("CommandOrControl+D"), false);
  }
  const api = await desktop("darwin", { provider: "api" });
  await assert.rejects(api.invoke("voice"), /API key/);
  const local = await desktop(
    "linux",
    { provider: "ollama" },
    { unsupported: true },
  );
  await assert.rejects(local.invoke("voice"), /Whisper cannot/);
});

test("local monitor errors and inactive-desktop coordinates are kept separate", async () => {
  const r = await desktop(
    "linux",
    {},
    {
      hypr: true,
      monitor: { name: "test", width: 2000, height: 1000 },
    },
  );
  assert.equal(await r.invoke("testScreen"), true);
  await r.context.release();
  assert.equal(r.calls.released, true);
  assert.match(await r.context.media("frame"), /^data:image\/jpeg/);
  assert.equal(r.calls.resized.width, 1440);
  await r.context.media("crop", { x: 100, y: 30, w: 250, h: 0 });
  assert.deepEqual(
    { ...r.calls.cropped },
    { x: 200, y: 30, width: 500, height: 1 },
  );
  r.state.frame = Buffer.alloc(0);
  await assert.rejects(r.invoke("testScreen"), /No screen image/);
  await assert.rejects(r.context.media("frame"), /No screen image/);
  r.state.cursorError = "pointer lost";
  r.context.arm();
  await r.advance(140);
  assert.equal(r.signals("status").at(-1), "pointer lost");
  const x11 = await desktop("linux");
  await x11.context.release();
  assert.equal(x11.bar.visible, true);
  assert.equal(x11.calls.guard.bounds().x, -1000);
});

test("preference and display errors keep the existing session usable", async () => {
  const r = await desktop("darwin", {}, { corrupt: true, readonly: true });
  assert.match(r.calls.errors[0], /preferences/);
  assert.equal(r.bar.linkHandler().action, "deny");
  r.send("resize", 100, true, false, []);
  assert.equal(r.signals("portable").length, 1);
  r.bar.webContents.emit(
    "context-menu",
    {},
    { isEditable: true, inputFieldType: "password" },
  );
  assert.equal(r.calls.menus.length, 0);
  r.bar.webContents.emit(
    "context-menu",
    {},
    { isEditable: true, inputFieldType: "text" },
  );
  assert.equal(r.calls.menus.length, 1);
  r.calls.menus[0].find((item) => item.label === "Settings…").click();
  assert.equal(r.signals("settings").length, 1);
  r.send("resize", 80, false, false, []);
  r.send("drag", "begin");
  r.send("drag", "cancel");
  r.send("drag", "begin");
  r.send("drag", "end");
  assert.match(r.signals("status").at(-1), /save the panel/);
  await r.send("command", "a synthetic request");
  assert.deepEqual(r.signals("setup"), ["a synthetic request"]);
  assert.equal(r.calls.clients.length, 0);
  await r.send("command", "find test");
  assert.match(r.signals("status").at(-1), /match a control/);
  r.state.found = true;
  await r.send("command", "find test");
  assert.equal(r.signals("status").at(-1), "Marked");
});

test("untrusted settings cannot silently enable voice for a text-only catalog entry", async () => {
  const r = await desktop("darwin");
  await r.invoke("routerModels");
  r.invoke("save", { provider: "openrouter", model: "text", autoListen: true });
  assert.equal(r.calls.preference.routerAudio, false);
  assert.equal(r.calls.preference.autoListen, false);
  assert.equal(r.calls.clients.length, 0);
  for (const id of ["vercel", "gemini", "openrouter", "api"])
    await r.invoke("getKey", id);
  assert.deepEqual(
    r.calls.external.map((value) => new URL(value).hostname),
    [
      "vercel.com",
      "aistudio.google.com",
      "openrouter.ai",
      "platform.openai.com",
    ],
  );
  await r.invoke("getKey", "unknown");
  assert.equal(r.calls.external.length, 4);
});

test("descriptor dispatch and media recording use only the intended destination", async () => {
  for (const os of ["linux", "darwin", "win32"]) {
    const r = await desktop(os);
    await r.context.openProgram("downloads");
    assert.deepEqual(r.calls.folder, ["/fixture/downloads"]);
    r.state.folderError = "cannot open";
    await assert.rejects(r.context.openProgram("pictures"), /folder/);
    await r.context.openProgram("calculator");
    assert.match(r.calls.launch.at(-1), /calc/i);
    if (os === "win32") {
      await r.context.openProgram("mail");
      assert.deepEqual(r.calls.external, ["mailto:"]);
    }
    await r.context.execute([], false);
    const receipt = await r.calls.batch.record(new Uint8Array([2, 3]));
    assert.match(receipt, /^Saved Opensky-\d+\.webm$/);
    assert.equal(r.calls.writes.length, 1);
    assert.deepEqual([...r.calls.writes[0].bytes], [2, 3]);
  }
});

test("missing connections, CLI expiry and denied API access never trigger a second provider", async () => {
  const empty = await desktop("darwin", { provider: null });
  assert.throws(() => empty.context.connect(), /Choose a connection/);
  assert.equal(await empty.invoke("testScreen"), false);
  const api = await desktop("darwin", { provider: "api" });
  assert.throws(() => api.context.connect(), /API key/);
  await api.send("command", "a synthetic request");
  assert.match(api.signals("status").at(-1), /API key/);
  assert.equal(api.calls.clients.length, 0);
  const r = await desktop("win32");
  await r.invoke("voice");
  const client = r.calls.clients[0];
  client.prepare();
  assert.equal(r.bar.visible, false);
  r.shortcuts.get("Escape")();
  await r.advance(1000);
  assert.equal(client.closed, undefined);
  client.error("No available ChatGPT vision model");
  assert.equal(client.closed, true);
  assert.equal(r.signals("reconnect").length, 1);
  r.context.connect();
  const warmed = r.calls.clients.at(-1);
  r.context.finish("finished");
  await r.advance(90000);
  assert.equal(warmed.closed, true);
});

test("a lost capture reply times out without retrying or reusing another request ID", async () => {
  const r = await desktop("darwin");
  const waiting = assert.rejects(r.context.media("frame"), /timed out/);
  await r.advance(25000);
  await waiting;
  assert.equal(r.signals("media").length, 1);
  const id = r.signals("media")[0].id;
  r.send("result", id, "stale");
  const next = r.context.media("frame");
  assert.notEqual(r.signals("media").at(-1).id, id);
  r.send("result", r.signals("media").at(-1).id, "new");
  assert.equal(await next, "new");
});

test("a catalog error never enables a model and the client uses the current selection", async () => {
  const r = await desktop("darwin", {}, { gatewayError: true, found: true });
  const status = await r.invoke("gatewayModels", "vercel");
  assert.equal(status.models.length, 0);
  assert.equal(status.speech, true);
  assert.equal(await r.invoke("speechReady"), true);
  assert.deepEqual(await r.invoke("localModels", "studio"), ["studio"]);
  assert.deepEqual(await r.invoke("localSetup"), {});
  const client = r.context.connect();
  assert.equal(client.point("fixture"), true);
  client.preview();
  await client.act([{ action: "wait" }], true);
  assert.equal(r.calls.batch.localOnly, true);
  const image = { data: new Uint8Array([1]) };
  r.calls.batch.copy(image);
  assert.equal(r.calls.clip[0].data["image/png"], image);
});

test("navigation, context-menu Stop and tray Quit stay bound to local windows", async () => {
  const r = await desktop("darwin");
  let denied = 0;
  for (const win of r.calls.windows) {
    win.webContents.emit("will-navigate", { preventDefault: () => denied++ });
  }
  assert.equal(denied, 2);
  r.bar.webContents.emit("context-menu", {}, { isEditable: false });
  r.calls.menus[0].find((entry) => entry.label === "Stop").click();
  r.calls.tray.items.find((entry) => entry.label === "Stop").click();
  r.calls.menu.items
    .find((entry) => entry.label === "Session")
    .submenu.at(-1)
    .click();
  assert.equal(r.signals("reset").length, 3);
  r.calls.tray.items.find((entry) => entry.label === "Quit Opensky").click();
  assert.equal(r.calls.closed, 1);
});

test("display selection uses the selected screen, permits a unique fallback and refuses ambiguity", async () => {
  const r = await desktop("darwin", { displayId: 8 }, { noPreferred: true });
  const choose = async (sources) => {
    r.state.sources = sources;
    let response;
    await r.calls.requestFrame(
      { frame: r.bar.webContents.mainFrame },
      (selected) => {
        response = selected;
      },
    );
    return response.video;
  };
  const current = { display_id: "8" },
    other = { display_id: "3" };
  assert.equal(await choose([other, current]), current);
  r.state.disconnected = true;
  assert.equal(await choose([other]), other);
  assert.equal(await choose([other, { display_id: "5" }]), undefined);
  assert.equal(await choose([]), undefined);
  assert.equal(r.calls.external.length, 0);
});

test("losing the display cancels a live client and a destroyed window ignores later geometry events", async () => {
  const r = await desktop("darwin");
  r.send("mute");
  assert.equal(r.signals("muted").length, 0);
  await r.invoke("voice");
  const active = r.calls.clients[0];
  r.screen.emit("display-removed");
  assert.equal(active.closed, true);
  const resets = r.signals("reset").length;
  r.bar.destroyed = true;
  r.screen.emit("display-metrics-changed");
  r.send("resize", 150, false, false, []);
  r.send("drag", "begin");
  assert.equal(r.signals("reset").length, resets);
  r.bar.destroyed = false;
  r.bar.hide();
  r.app.emit("second-instance", {}, ["mock"]);
  assert.equal(r.bar.isVisible(), true);
});

test("an expired local readiness result cannot resume voice or connect after Stop", async () => {
  for (const phase of ["speech", "provider"]) {
    const pending = Promise.withResolvers();
    const r = await desktop(
      "darwin",
      { provider: phase === "speech" ? "ollama" : "chatgpt" },
      {
        ready: phase === "speech" ? () => pending.promise : undefined,
        voiceReady: phase === "provider" ? () => pending.promise : undefined,
      },
    );
    const starting = r.invoke("voice");
    await tick();
    const resets = r.signals("reset").length;
    r.send("stop");
    const atStop = r.calls.ui.length;
    pending.resolve(true);
    assert.equal(await starting, undefined);
    assert.equal(r.calls.clients.length, phase === "speech" ? 0 : 1);
    if (phase === "provider") assert.equal(r.calls.clients[0].closed, true);
    assert.equal(r.signals("reset").length, resets + 1);
    assert.equal(r.calls.ui.length, atStop);
    assert.equal(r.calls.tip, "Opensky");
  }
});

test("a second desktop operation cannot overlap an unfinished first action", async () => {
  const r = await desktop("linux", { provider: "ollama" }, { hypr: true });
  const action = r.context.act([{ action: "wait", ms: 10 }], true);
  await assert.rejects(
    r.context.act([{ action: "wait", ms: 10 }], true),
    /Another action/,
  );
  await action;
  assert.equal(r.calls.batch.bounds.width, r.state.monitor.width);
  const file = await r.calls.batch.record(new Uint8Array([1, 2]));
  assert.match(file, /Saved .*\.webm/);
  assert.equal(r.calls.writes.length, 1);
  assert.equal(r.calls.external.length, 0);
});

test("an explicit gateway never falls through to a different provider", async () => {
  for (const [provider, message] of [
    ["openrouter", /OpenRouter/],
    ["vercel", /Vercel/],
  ]) {
    const r = await desktop("linux", { provider });
    assert.throws(() => r.context.connect(), message);
    assert.equal(r.calls.clients.length, 0);
  }
  const r = await desktop("win32");
  await r.invoke("save", {
    provider: "openrouter",
    model: "audio",
    autoListen: true,
  });
  assert.equal(r.calls.preference.routerAudio, true);
  await r.invoke("save", {
    provider: "openrouter",
    model: "unknown",
    autoListen: true,
  });
  assert.equal(r.calls.preference.routerAudio, false);
  assert.equal(r.calls.preference.autoListen, false);
});

test("a cancelled frame cannot escape the session that requested it", async () => {
  const r = await desktop("darwin");
  let client = r.context.connect();
  let pending = client.frame();
  r.send("stop");
  assert.equal(await pending, "");
  client = r.context.connect();
  pending = client.frame();
  await tick();
  const job = r.signals("media").at(-1);
  r.send("result", job.id, "no longer current");
  r.send("stop");
  assert.equal(await pending, "");
});

test("display scaling, unavailable desktop owners and tray interactions do not select a target", async () => {
  const linux = await desktop("linux", {}, { scaleFactor: 2 });
  assert.equal(linux.calls.guard.bounds(), null);
  const windows = await desktop("win32");
  assert.equal(windows.calls.guard.bounds().width, 1000);
  assert.equal(windows.calls.guard.owner(), null);
  const mac = await desktop("darwin");
  assert.ok(mac.calls.dock.items.length > 0);
  mac.send("resize", 200, true, false, []);
  mac.context.toggle();
  assert.equal(mac.signals("back").length, 1);
  mac.send("resize", Infinity, true, false, []);
  mac.send("drag", "begin");
  mac.calls.windows[0].destroyed = true;
  mac.context.ignoreOverlay();
  mac.context.clearOverlay();
  mac.context.mark({ action: "label", text: "fixture" });
  mac.bar.hide();
  mac.bar.destroyed = true;
  mac.context.show();
  assert.equal(mac.bar.isVisible(), false);
});

test("a pending communication can be stopped before handoff and on release", async () => {
  const first = await desktop("darwin");
  const voice = first.invoke("voice");
  first.send("stop");
  assert.equal(await voice, undefined);
  assert.equal(first.calls.clients.length, 0);
  const second = await desktop("darwin");
  second.state.onConnect = () => second.send("stop");
  assert.equal(await second.invoke("voice"), undefined);
  second.send("stop");
  for (const request of ["voice", "command"]) {
    const pending = Promise.withResolvers();
    const r = await desktop(
      "linux",
      { provider: "chatgpt" },
      { hypr: true, releasing: pending.promise },
    );
    const start =
      request === "voice" ? r.invoke("voice") : r.send("command", "fixture");
    await tick();
    r.send("stop");
    pending.resolve();
    assert.equal(await start, undefined);
    assert.equal(r.signals("status").includes("Listening…"), false);
    assert.equal(
      r.calls.clients.some((c) => c.text),
      false,
    );
  }
});

test("screens moving while voice is live stop delivery before storing a new anchor", async () => {
  const r = await desktop("darwin");
  await r.invoke("voice");
  const client = r.calls.clients[0];
  r.state.matchedDisplay = { ...r.screen.getPrimaryDisplay(), id: 9 };
  r.send("drag", "begin");
  r.send("drag", "end");
  assert.equal(client.closed, true);
  assert.equal(r.calls.preference.displayId, 9);
  assert.equal(r.calls.external.length, 0);
});

test("closing the account picker supersedes pending account resolution", async () => {
  const r = await desktop("darwin", { provider: null });
  r.state.providerFallback = "chatgpt";
  const first = r.invoke("account", false);
  const second = r.invoke("account", false);
  r.app.emit("will-quit");
  await Promise.all([first, second]);
  assert.equal(r.calls.logins.length, 2);
  assert.ok(r.calls.logins.every((c) => c.closed));
  assert.equal(r.calls.external.length, 0);
});

test("stale pointer polls cannot stop a newer session or run after the bar closes", async () => {
  const hold = Promise.withResolvers();
  const r = await desktop(
    "linux",
    {},
    { hypr: true, cursorPending: hold.promise },
  );
  r.context.arm();
  const poll = [...r.timers].find(([timer]) => timer.ms === 140)[1];
  const wait = poll();
  await poll();
  r.context.disarm();
  const before = r.calls.ui.length;
  hold.resolve({ x: 10, y: 8 });
  await wait;
  assert.equal(r.calls.ui.length, before);
  r.bar.destroyed = true;
  r.context.arm();
  await r.advance(140);
  assert.equal(r.calls.ui.length, before);
});

test("late lookup and active warmup failures cannot launch a second provider", async () => {
  const pending = Promise.withResolvers();
  const r = await desktop("darwin", {}, { pointWait: pending.promise });
  const asking = r.send("command", "find test");
  await tick();
  r.send("stop");
  pending.resolve(false);
  await asking;
  assert.equal(r.calls.clients.length, 0);
  const w = await desktop("darwin");
  w.send("warm");
  await w.invoke("voice");
  const c = w.calls.clients[0];
  c.done("ok");
  assert.match(w.calls.tip, /Listening/);
  c.error("test interruption");
  assert.equal(c.closed, true);
  assert.equal(w.calls.clients.length, 1);
});

test("the new connection defaults to chat only for an actual empty preference", async () => {
  const d = await desktop("darwin", { provider: null }, { owner: 112 });
  const s = await d.invoke("settings");
  assert.equal(s.provider, "chatgpt");
  assert.equal(d.calls.guard.owner(), 112);
  d.state.providerFallback = "openrouter";
  assert.equal((await d.invoke("settings")).provider, "openrouter");
  assert.equal(d.calls.clients.length, 0);
});

test("a cancelled Escape dispatch never re-registers a shortcut for a dead session", async () => {
  const d = await desktop("darwin");
  await d.invoke("voice");
  const client = d.calls.clients[0];
  await client.act([{ action: "wait" }], true);
  const press = d.calls.batch.press("escape");
  d.send("stop");
  await press;
  assert.equal(d.shortcuts.has("Escape"), false);
  assert.equal(d.calls.pressed, "escape");
});

test("an Escape dispatch re-arms Stop only while the same request remains active", async () => {
  for (const mode of ["voice", "busy"]) {
    const r = await desktop("darwin");
    if (mode === "voice") await r.invoke("voice");
    const client = r.context.connect();
    if (mode === "busy") client.status("in progress");
    await client.act([{ action: "wait" }], true);
    assert.equal(r.shortcuts.has("Escape"), true);
    await r.calls.batch.press("escape");
    assert.equal(r.calls.pressed, "escape");
    assert.equal(r.shortcuts.has("Escape"), true);
    r.send("stop");
    assert.equal(r.shortcuts.has("Escape"), false);
  }
});

test("macOS permissions are checked independently for bounds, input and each frame", async () => {
  const r = await desktop("darwin", {}, { trusted: true });
  const display = r.screen.getPrimaryDisplay();
  assert.deepEqual(r.calls.guard.bounds(), display.bounds);
  const client = r.context.connect();
  await client.act([{ action: "wait" }], true);
  assert.equal(r.calls.batch.canControl(), true);
  r.state.trusted = false;
  assert.equal(r.calls.batch.canControl(), false);
  assert.equal(r.calls.guard.bounds(), null);
  r.state.screen = "denied";
  await assert.rejects(r.calls.guard.read(), /screen access/i);
  assert.equal(r.signals("media").length, 0);
  r.state.screen = "granted";
  const frame = r.calls.guard.read();
  const request = r.signals("media").at(-1);
  assert.equal(request.kind, "frame");
  const cancelled = assert.rejects(frame, /Cancelled/);
  r.send("stop");
  await cancelled;
  r.send("result", request.id, "unused");
  assert.equal(r.signals("media").length, 1);
  r.app.emit("will-quit");
});
