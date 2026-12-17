const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { setImmediate: next } = require("node:timers/promises");
const { liveModels } = require("../app/providers");
const { Gemini } = require("../app/gemini");
const { router } = require("../app/gemini-wire");
const LocalVision = require("../app/local-vision");
const MiniCPM = require("../app/minicpm");
const Live = require("../app/realtime");
const { catalog } = require("../app/openrouter");
const {
  studioModel,
  verifyOllama,
  transcribe,
} = require("../app/local-services");

class Socket extends EventEmitter {
  readyState = 1;
  bufferedAmount = 0;
  frames = [];
  close() {
    this.readyState = 3;
  }
  send(payload) {
    this.frames.push(JSON.parse(payload));
  }
  respond(data) {
    this.emit("message", JSON.stringify(data));
  }
}

function fixture(overrides = {}) {
  const calls = { failures: [], answers: [], cancelled: 0, actions: [] };
  const options = {
    arm() {},
    status() {},
    cancel() {
      calls.cancelled++;
    },
    done: (message) => calls.answers.push(message),
    error: (message) => calls.failures.push(message),
    act: async (steps) => {
      calls.actions.push(steps);
    },
    frame: async () => "data:image/jpeg;base64,AQ==",
    ...overrides,
  };
  return { calls, options };
}

function model(provider) {
  return { model: liveModels[provider][0], provider };
}

test("local discovery, transcription and model requests report unavailable services without fallback", async () => {
  const unavailable = async () => {
    throw Error("fetch failed");
  };
  await assert.rejects(studioModel(unavailable), /Load a vision model/);
  await assert.rejects(verifyOllama("vision", unavailable), /Start Ollama/);
  const signal = new AbortController().signal;
  await assert.rejects(
    transcribe("data:audio/wav;base64,AA==", unavailable, signal, "en"),
    /Whisper disconnected/,
  );
  for (const provider of ["studio", "ollama"]) {
    const { options } = fixture({ provider, model: "vision" });
    const client = new LocalVision(
      null,
      options,
      async () => new Response(null, { status: 503 }),
    );
    await assert.rejects(client.complete([], false, signal), /returned 503/);
    await assert.rejects(client.voiceReady(), /whisper-server/);
    client.close();
  }
});

test("local model rejects invalid action JSON and enforces the 20-step ceiling", async () => {
  for (const valid of [false, true]) {
    const { calls, options } = fixture({ provider: "ollama", model: "vision" });
    const client = new LocalVision(null, options, async (url) => {
      if (url.endsWith("/api/show"))
        return Response.json({ capabilities: ["vision"] });
      assert.match(url, /\/api\/chat$/);
      const content = valid
        ? JSON.stringify({ answer: "", steps: [{ action: "scroll", dy: 120 }] })
        : "{";
      return Response.json({ message: { content } });
    });
    await client.ask("Inspect the fixture");
    assert.equal(calls.failures.length, 1);
    assert.match(calls.failures[0], valid ? /20 steps/ : /valid JSON/);
    assert.equal(calls.actions.length, valid ? 20 : 0);
    client.close();
  }
});

test("the catalog only accepts image and tool capable models and rejects upstream redirects", async () => {
  const ready = {
    id: "test",
    architecture: { input_modalities: ["image", "audio"] },
    supported_parameters: ["tools"],
  };
  const result = await catalog(async (_url, options) => {
    assert.equal(options.redirect, "error");
    assert.equal(options.signal.aborted, false);
    return Response.json({
      data: [ready, { ...ready, id: "text", architecture: {} }],
    });
  });
  assert.deepEqual(result, [{ id: "test", audio: true }]);
  await assert.rejects(
    catalog(async () => new Response(null, { status: 302 })),
    /list unavailable/,
  );
});

test("MiniCPM refuses bad handshake data, malformed events, and stale audio", async () => {
  const healthy = async () =>
    Response.json({ status: "ok", engine: "comni", opensky_local: true });
  for (const event of [
    "{",
    "null",
    '{"type":"session.closed"}',
    '{"type":"error"}',
  ]) {
    const { options } = fixture();
    const c = new MiniCPM(null, options, Socket, healthy);
    const outcome = assert.rejects(c.voiceReady(), /Unexpected|session ended/);
    await next();
    c.ws.emit("message", event);
    await outcome;
    assert.ok(c.controller.signal.aborted);
  }
  const { calls, options } = fixture();
  const c = new MiniCPM(null, options, Socket, healthy);
  const connected = c.voiceReady();
  await next();
  c.ws.respond({ type: "session.created", mode: "full_duplex" });
  await connected;
  await c.ask("text");
  assert.match(calls.answers.at(-1), /voice/);
  c.interrupt();
  assert.equal(calls.cancelled, 1);
  c.ws.bufferedAmount = 600000;
  for (let i = 0; i < 50; i++) c.audio(Buffer.alloc(640));
  assert.match(calls.failures.at(-1), /falling behind/);
  assert.equal(c.ws.frames.length, 0);
  assert.equal(c.connected, false);
});

test("Gemini handshake failures preserve the actual failure and permit at most one 503 retry", async () => {
  const { options } = fixture(model("gemini"));
  assert.throws(() => new Gemini("", options, Socket), /Google Gemini API/);
  assert.throws(
    () => new Gemini("", model("routerlive"), Socket),
    /OpenRouter API/,
  );
  for (const [status, error] of [
    [401, /key/],
    [402, /credits/],
    [403, /access/],
    [429, /rate limit/],
    [503, /temporarily/],
    [500, /500/],
  ]) {
    const connections = [];
    class Probe extends Socket {
      constructor() {
        super();
        connections.push(this);
        queueMicrotask(() =>
          this.emit("unexpected-response", null, {
            statusCode: status,
            resume() {},
          }),
        );
      }
    }
    const client = new Gemini("fixture", options, Probe);
    await assert.rejects(client.voiceReady(), error);
    assert.equal(connections.length, status === 503 ? 2 : 1);
    assert.ok(
      connections.every(
        (socket) => socket.frames.length === 0 && socket.readyState === 3,
      ),
    );
    client.close();
  }
  for (const raw of ["{", '{"error":{"message":"ignored"}}']) {
    const client = new Gemini("fixture", options, Socket);
    const result = assert.rejects(
      client.voiceReady(),
      /Invalid|request failed/,
    );
    client.ws.emit("message", raw);
    await result;
    client.close();
  }
});

test("a failed frame or stale action never produces a successful response", async () => {
  const { calls, options } = fixture({
    ...model("gemini"),
    frame: async () => {
      throw Error("no frame");
    },
    act: async () => {
      throw Error("action refused");
    },
  });
  const c = new Gemini("fixture", options, Socket);
  const ready = c.voiceReady();
  c.ws.respond({ setupComplete: {} });
  await ready;
  const turn = c.begin();
  c.screen.previous = "data:image/jpeg;base64,AA==";
  await assert.rejects(
    c.execute(turn, [
      {
        id: "request",
        name: "desktop",
        args: { steps: [{ action: "scroll", dy: 100 }] },
      },
    ]),
    /action refused/,
  );
  assert.equal(await c.readWords("", turn.controller.signal), null);
  c.startVideo();
  await next();
  assert.deepEqual(calls.failures, ["no frame"]);
  assert.equal(c.closed, true);
  assert.equal(calls.answers.length, 0);
});

test("a new utterance cancels the current routed turn before any further actions", async () => {
  const provider = model("routerlive");
  const wire = router("fixture", provider.model, "");
  assert.equal(
    wire.read({ type: "input_audio_buffer.speech_started" }).started,
    true,
  );
  assert.equal(wire.read({ type: "error" }).error, true);
  assert.equal(
    wire.read({ type: "openrouter.session.cost", cost_dollars: 0.01 }).cost,
    0.01,
  );
  const { calls, options } = fixture(provider);
  const c = new Gemini(["sk", "or", "fixture"].join("-"), options, Socket);
  const connected = c.voiceReady();
  c.ws.respond({ type: "session.updated" });
  await connected;
  const turn = c.begin();
  try {
    c.audio(Buffer.alloc(c.rate / 25));
    const loud = Buffer.alloc(c.rate / 25, 7);
    for (let i = 0; i < 4; i++) c.audio(loud);
    assert.equal(turn.controller.signal.aborted, true);
    assert.equal(calls.cancelled, 1);
    assert.equal(calls.answers.at(-1), "Listening…");
  } finally {
    c.close();
  }
});

test("a current turn deadline closes the connection and cannot be repeated", (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, options } = fixture(model("gemini"));
  const session = new Gemini("fixture", options, Socket);
  session.begin();
  t.mock.timers.tick(30001);
  assert.match(calls.failures[0], /timed out/);
  assert.equal(session.closed, true);
  t.mock.timers.tick(30001);
  assert.equal(calls.failures.length, 1);
});

test("Realtime rejects a full queue and propagates failure only to its owning turn", async () => {
  const { calls, options } = fixture();
  const stalled = new Live("fixture", options, Socket);
  stalled.ws.readyState = 0;
  for (let i = 0; i <= 500; i++) stalled.send("test");
  assert.equal(stalled.closed, true);
  assert.match(calls.failures.at(-1), /timed out/);
  const c = new Live("fixture", options, Socket);
  for (const message of [undefined, "fixture failure"]) {
    c.pending = true;
    const response = {
      metadata: { turn: String(c.generation) },
      status: "failed",
    };
    if (message) response.status_details = { error: { message } };
    await assert.rejects(
      c.receive({ type: "response.done", response }),
      message ? /fixture failure/ : /Response interrupted/,
    );
  }
  c.pending = true;
  c.id = "r";
  c.perform = async () => {
    throw Error("interrupted invocation");
  };
  await c.receive({
    type: "response.output_item.done",
    response_id: "r",
    item: { type: "function_call", call_id: "t", status: "completed" },
  });
  await next();
  assert.equal(c.closed, true);
  assert.equal(calls.failures.at(-1), "interrupted invocation");
});

test("the live catalog sorts voice-capable entries before eligible text variants", async () => {
  const models = ["b", "a", "voice"].map((id) => ({
    id,
    architecture: {
      input_modalities: id === "voice" ? ["image", "audio"] : ["image"],
    },
    supported_parameters: ["tools"],
  }));
  const answer = await catalog(async () => Response.json({ data: models }));
  assert.deepEqual(
    answer.map((m) => m.id),
    ["voice", "a", "b"],
  );
});

test("the MiniCPM load deadline and connection errors end the pending request", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const health = async () =>
    Response.json({ status: "ok", engine: "comni", opensky_local: true });
  for (const timeout of [true, false]) {
    const { options } = fixture();
    const c = new MiniCPM(null, options, Socket, health);
    const result = assert.rejects(
      c.voiceReady(),
      timeout ? /too long/ : /connection failed/,
    );
    await next();
    if (timeout) t.mock.timers.tick(90001);
    else c.ws.emit("error", Error("test disconnect"));
    await result;
    assert.ok(c.controller.signal.aborted);
  }
  const { options, calls } = fixture({ frame: async () => "" });
  const c = new MiniCPM(null, options, Socket, health);
  const connected = c.voiceReady();
  await next();
  c.ws.respond({ type: "session.created", mode: "full_duplex" });
  await connected;
  for (let i = 0; i < 50; i++) c.audio(Buffer.alloc(640));
  await next();
  assert.deepEqual(calls.failures, ["MiniCPM needs a screen image."]);
});

test("Realtime socket errors and clean disconnects are reported just once", () => {
  for (const event of ["error", "close"]) {
    const { calls, options } = fixture();
    const c = new Live("sample", options, Socket);
    c.ws.emit(event, Error("transport failure"));
    c.ws.emit("close");
    assert.equal(calls.failures.length, 1);
    assert.match(
      calls.failures[0],
      event === "close" ? /Disconnected/ : /transport failure/,
    );
    assert.equal(c.closed, true);
  }
});

test("Gemini clears a stalled connection and reports a later frame failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { options, calls } = fixture(model("gemini"));
  const cold = new Gemini("fixture", options, Socket);
  const failure = assert.rejects(cold.voiceReady(), /timed out/);
  t.mock.timers.tick(15001);
  await failure;
  assert.equal(cold.ws, null);
  const live = new Gemini("fixture", options, Socket);
  let frame = 0;
  live.frame = async () => {
    if (frame++) throw Error("frame no longer available");
    return "data:image/jpeg;base64,AA==";
  };
  const ready = live.voiceReady();
  live.ws.respond({ setupComplete: {} });
  await ready;
  live.startVideo();
  await next();
  t.mock.timers.tick(1001);
  await next();
  assert.equal(live.closed, true);
  assert.deepEqual(calls.failures, ["frame no longer available"]);
});

test("interrupting while streaming rejects a failed reconnect without replay", async () => {
  const { calls, options } = fixture(model("gemini"));
  const client = new Gemini("fixture", options, Socket);
  const ready = client.voiceReady();
  client.ws.respond({ setupComplete: {} });
  await ready;
  client.streaming = true;
  client.begin();
  client.interrupt();
  client.ws.emit("error", Error("unreachable"));
  await next();
  assert.equal(client.closed, true);
  assert.equal(calls.actions.length, 0);
  assert.equal(calls.failures.length, 1);
});

test("a model stream preserves the cancellation even if the reader rejects cleanup", async () => {
  const { readMessage } = require("../app/chat-stream");
  const channel = new AbortController();
  let released = 0;
  let cancellations = 0;
  const reader = {
    async read() {
      channel.abort(Error("explicit stop"));
      return { done: true };
    },
    async cancel() {
      cancellations++;
      throw Error("transport already closed");
    },
    releaseLock() {
      released++;
    },
  };
  await assert.rejects(
    readMessage(
      {
        headers: { get: () => "text/event-stream; charset=utf-8" },
        body: { getReader: () => reader },
      },
      channel.signal,
      () => assert.fail("unexpected text"),
    ),
    /explicit stop/,
  );
  await next();
  assert.ok(cancellations > 0);
  assert.equal(released, 1);
});

test("an aborted Gemini screen interval cannot send a stale frame", async () => {
  const { calls, options } = fixture(model("gemini"));
  const client = new Gemini("fixture", options, Socket);
  const ready = client.voiceReady();
  client.ws.respond({ setupComplete: {} });
  await ready;
  const screen = client.screen;
  assert.ok(screen);
  screen.lastSent = performance.now();
  screen.previous = null;
  let requests = 0;
  screen.frame = async () => {
    requests++;
    return "data:image/jpeg;base64,AQ==";
  };
  const controller = new AbortController();
  const before = client.ws.frames.length;
  const waiting = screen.capture(controller.signal, false);
  await next();
  controller.abort();
  await waiting;
  assert.equal(requests, 1);
  assert.equal(client.ws.frames.length, before);
  assert.deepEqual(calls.failures, []);
  client.close();
});

test("a failed idle renewal reports once and never retries an active Gemini turn", async () => {
  const { calls, options } = fixture(model("gemini"));
  const client = new Gemini("fixture", options, Socket);
  const ready = client.voiceReady();
  client.ws.respond({ setupComplete: {} });
  await ready;
  let attempts = 0;
  client.connect = async () => {
    attempts++;
    throw Error("renewal failed");
  };
  client.renew = true;
  client.speaking = true;
  client.renewIfIdle();
  assert.equal(attempts, 0);
  client.speaking = false;
  client.renewIfIdle();
  await next();
  assert.equal(attempts, 1);
  assert.equal(client.closed, true);
  assert.deepEqual(calls.failures, ["renewal failed"]);
});

test("Realtime terminates an active utterance on a failed refresh without another upload", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { calls, options } = fixture();
  const client = new Live("fixture", options, Socket);
  const generation = 7;
  client.speaking = generation;
  const images = [];
  let captures = 0;
  client.sendImage = (image) => images.push(image);
  client.frame = async () => {
    if (captures++) throw Error("refresh unavailable");
    return "data:image/jpeg;base64,AQ==";
  };
  await client.prefetch(generation);
  t.mock.timers.tick(351);
  await next();
  assert.equal(images.length, 1);
  assert.equal(captures, 2);
  assert.equal(client.closed, true);
  assert.deepEqual(calls.failures, ["refresh unavailable"]);
});

test("a late Realtime capture error from the previous utterance cannot close its successor", async () => {
  const { calls, options } = fixture();
  const live = new Live("fixture", options, Socket);
  let rejectFrame;
  live.speaking = 1;
  live.frame = () =>
    new Promise((_, reject) => {
      rejectFrame = reject;
    });
  const stale = live.prefetch(1);
  live.speaking = 2;
  rejectFrame(Error("previous capture"));
  await stale;
  assert.equal(!!live.closed, false);
  assert.equal(live.speaking, 2);
  assert.equal(live.preview == null, true);
  assert.deepEqual(calls.failures, []);
  live.close();
});

test("LocalVision cancellation at each asynchronous boundary keeps replies and pending actions stale", async () => {
  for (const stopped of [
    "transcription",
    "shortcut",
    "point",
    "model",
    "frame",
    "observe",
    "reply",
    "action",
  ]) {
    const controller = new AbortController();
    const visited = [];
    const reached = (stage) => {
      visited.push(stage);
      if (stage === stopped) controller.abort();
    };
    const { calls, options } = fixture({
      provider: "ollama",
      model: "vision",
      point: async () => {
        reached("point");
        return false;
      },
      shortcuts: {
        match: () =>
          stopped === "shortcut" ? { action: "scroll", dy: 120 } : null,
        completed: () => assert.fail("a stale shortcut may not be recorded"),
      },
      frame: async () => {
        reached("frame");
        return "data:image/png;base64,AQ==";
      },
      observe: async () => {
        reached("observe");
        return "location";
      },
      act: async () => {
        reached(stopped === "shortcut" ? "shortcut" : "action");
        return "done";
      },
    });
    const client = new LocalVision(null, options, async (url) => {
      assert.match(url, /\/api\/show$/);
      reached("model");
      return Response.json({ capabilities: ["vision"] });
    });
    client.speech.transcript = async () => {
      reached("transcription");
      return "Inspect";
    };
    client.complete = async () => {
      reached("reply");
      return JSON.stringify({
        answer: "",
        steps: [{ action: "scroll", dy: 120 }],
      });
    };
    await client.ask(null, Buffer.alloc(4), { controller });
    assert.equal(visited.at(-1), stopped, stopped);
    assert.deepEqual(calls.answers, [], stopped);
    assert.deepEqual(calls.failures, [], stopped);
    assert.deepEqual(client.history, [], stopped);
    client.close();
  }
});

test("empty local speech and malformed replies never become desktop actions", async () => {
  for (const response of [
    "silence",
    "null",
    '{"answer":2,"steps":[]}',
    "offline",
  ]) {
    const { calls, options } = fixture({ provider: "ollama", model: "vision" });
    const client = new LocalVision(null, options, async () =>
      Response.json({ capabilities: ["vision"] }),
    );
    client.speech.transcript = async () =>
      response === "silence" ? "" : "Inspect";
    client.shortcuts = { match: () => null };
    client.complete = async () => {
      if (response === "offline") throw Error("fetch failed");
      return response;
    };
    await client.ask(null, Buffer.alloc(4));
    assert.deepEqual(calls.actions, []);
    assert.deepEqual(client.history, []);
    if (response === "silence") {
      assert.deepEqual(calls.answers, ["Listening…"]);
      assert.deepEqual(calls.failures, []);
    } else {
      assert.equal(calls.failures.length, 1);
      assert.match(
        calls.failures[0],
        response === "offline" ? /local server/ : /Invalid model response/,
      );
    }
    client.close();
  }
});

test("typed chat discards a cancelled frame, hint, response or completed action", async () => {
  const Chat = require("../app/chat-completions");
  const operation = {
    id: "one",
    function: {
      name: "desktop",
      arguments: JSON.stringify({ steps: [{ action: "scroll", dy: 40 }] }),
    },
  };
  for (const stop of ["frame", "hint", "response", "action"]) {
    const controller = new AbortController();
    const seen = [];
    const at = (name) => {
      seen.push(name);
      if (stop === name) controller.abort();
    };
    const { options, calls } = fixture({
      frame: async () => {
        at("frame");
        return "mock";
      },
      observe: async () => {
        at("hint");
        return "target";
      },
      act: async () => {
        at("action");
        return "done";
      },
    });
    const client = new Chat(null, options, async () => {
      const reply = { tool_calls: [operation] };
      if (stop === "response") {
        return {
          ok: true,
          json: () => {
            const parsed = Promise.resolve({ choices: [{ message: reply }] });
            parsed.then(() => queueMicrotask(() => at("response")));
            return parsed;
          },
        };
      }
      return Response.json({ choices: [{ message: reply }] });
    });
    await client.ask("Read this", null, { controller });
    assert.equal(seen.at(-1), stop, stop);
    assert.deepEqual(calls.failures, [], stop);
    assert.deepEqual(calls.answers, [], stop);
    assert.equal(client.history.length, 0);
    client.close();
  }
});

test("a malformed or replayed tool request cannot repeat a desktop action", async () => {
  const Chat = require("../app/chat-completions");
  const call = {
    id: "step-1",
    function: {
      name: "desktop",
      arguments: JSON.stringify({ steps: [{ action: "scroll", dy: 40 }] }),
    },
  };
  for (const [requests, expected, actions] of [
    [[{ ...call, id: "" }], /Unsupported/, 0],
    [
      [{ ...call, function: { ...call.function, name: "other" } }],
      /Unsupported/,
      0,
    ],
    [[call, call], /Unsupported/, 0],
    [[{ ...call, id: 42 }], /Duplicate/, 0],
    [[call], /Duplicate/, 1],
  ]) {
    const { calls, options } = fixture();
    const client = new Chat(null, options, async () =>
      Response.json({ choices: [{ message: { tool_calls: requests } }] }),
    );
    await client.ask("Do it once");
    assert.equal(calls.actions.length, actions);
    assert.equal(calls.failures.length, 1);
    assert.match(calls.failures[0], expected);
  }
});

test("the SSE decoder rejects malformed metadata and accepts split calls without inventing fields", async () => {
  const { readMessage } = require("../app/chat-stream");
  const read = (rows) =>
    readMessage(
      new Response(
        rows.map((v) => "data:" + JSON.stringify(v) + "\n\n").join(""),
        {
          headers: { "content-type": "text/event-stream" },
        },
      ),
    );
  const choice = (delta, finish_reason) => ({
    choices: [{ delta, finish_reason }],
  });
  const invalid = /invalid response/i;
  await assert.rejects(
    readMessage({ headers: { get: () => "text/event-stream" } }),
    invalid,
  );
  for (const row of [
    null,
    {},
    choice({ content: false }),
    choice({ reasoning: [] }),
    choice({ reasoning_details: "text" }),
    choice({ tool_calls: [{ function: [] }] }),
    choice({ tool_calls: [{ function: { name: 5 } }] }),
  ]) {
    await assert.rejects(read([row]), invalid);
  }
  const result = await read([
    { choices: [{}] },
    choice({ tool_calls: [{ id: "a" }] }),
    choice({ tool_calls: [{ function: { name: "desktop" } }] }),
    choice({ tool_calls: [{ function: { arguments: "{}" } }] }, "tool_calls"),
  ]);
  assert.equal(result.tool_calls.length, 1);
  assert.equal(result.tool_calls[0].function.name, "desktop");
  assert.equal(result.tool_calls[0].function.arguments, "{}");
});

test("provider preferences reject invalid local targets before touching key storage", () => {
  const { saveConfig, defaults, codexModels } = require("../app/providers");
  const save = (provider, model) =>
    saveConfig(
      {},
      { provider, model, preferences: "", shareControls: true },
      null,
      {},
    );
  assert.throws(() => save("unknown", "id"), /Unknown connection/);
  assert.throws(() => save("studio", null), /Choose a model/);
  assert.throws(() => save("studio", "bad\nid"), /Choose a model/);
  assert.throws(() => save("ollama", "example:cloud"), /locally installed/);
  assert.throws(() => save("minicpm", "another"), /Choose a model/);
  assert.equal(
    save("studio", "Model (vision)").models.studio,
    "Model (vision)",
  );
  assert.equal(save("minicpm", defaults.minicpm).shareControls, false);
  const models = [
    { model: "first", inputModalities: ["image"] },
    { model: "second", inputModalities: ["image"], isDefault: true },
  ];
  assert.deepEqual(
    codexModels(models).map((x) => x.id),
    ["second", "first"],
  );
});

test("speech recognition suppresses empty frames, echoed hints and silence markers", async () => {
  const { Speech } = require("../app/speech");
  const s = new Speech(
    () => assert.fail("bad frame"),
    () => assert.fail("no utterance"),
    () => {},
    16000,
  );
  s.push(Buffer.alloc(639));
  assert.equal(s.parts.length, 0);
  for (const [locale, value] of [
    ["ja", "prompt"],
    ["en", "Thank you!"],
    ["en", "[silence]"],
  ]) {
    const out = await transcribe(
      "data:audio/wav;base64,AAAA",
      async (_url, o) => {
        const text = value === "prompt" ? o.body.get("prompt") : value;
        assert.ok(text);
        return Response.json({ text });
      },
      new AbortController().signal,
      locale,
    );
    assert.equal(out, "");
  }
});

test("local discovery can avoid speech requests and failed remote listings stay failures", async () => {
  const { discover } = require("../app/local-services");
  const { OpenRouter } = require("../app/openrouter");
  const { gatewayModels } = require("../app/vercel");
  const seen = [];
  await assert.rejects(
    discover("unknown", () => assert.fail("network")),
    /Unknown local provider/,
  );
  const info = await discover(
    "ollama",
    async (url) => {
      seen.push(url);
      return Response.json({ models: [{ name: "image" }] });
    },
    false,
  );
  assert.equal(info.speech, false);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /api\/tags$/);
  await assert.rejects(
    gatewayModels(async () => ({ ok: false })),
    /unavailable/,
  );
  const { options } = fixture({
    model: "google/gemini-3.5-flash",
    audioEnabled: false,
  });
  const router = new OpenRouter(null, options, () => assert.fail("network"));
  assert.deepEqual(router.options(), { reasoning: { effort: "low" } });
  await assert.rejects(router.voiceReady(), /audio input/);
  router.close();
});

test("Realtime validates every completed call before a tool can run", async () => {
  for (const mode of ["changed", "partial", "rounds", "empty"]) {
    const { calls, options } = fixture();
    const c = new Live("fixture", options, Socket);
    const call = {
      type: "function_call",
      name: "desktop",
      call_id: "a",
      arguments: JSON.stringify({ steps: [{ action: "scroll", dy: 60 }] }),
    };
    c.requestResponse(0);
    if (mode === "changed")
      c.started = { id: "different", args: call.arguments };
    if (mode === "partial") call.status = "in_progress";
    if (mode === "rounds") c.rounds = 20;
    const event = {
      type: "response.done",
      response: {
        metadata: { turn: "0" },
        status: "completed",
        output: mode === "empty" ? [] : [call],
      },
    };
    if (mode === "empty") {
      await c.receive(event);
      assert.deepEqual(calls.answers, ["Done"]);
    } else {
      const reason = {
        changed: /completed call changed/,
        partial: /Invalid Realtime/,
        rounds: /20 steps/,
      };
      await assert.rejects(c.receive(event), reason[mode]);
    }
    assert.deepEqual(calls.actions, []);
    c.close();
  }
});

test("Realtime stops delivery when the generation changes during an action", async () => {
  for (const step of ["resolve", "reject", "current", "invalid", "duplicate"]) {
    const { calls, options } = fixture();
    const c = new Live("fixture", options, Socket);
    const call = {
      name: "desktop",
      call_id: "id",
      arguments: JSON.stringify({ steps: [{ action: "scroll", dy: 70 }] }),
    };
    c.seen = new Set();
    if (step === "invalid") {
      await assert.rejects(
        c.perform({ ...call, name: "other" }, 0),
        /Unknown tool/,
      );
      await assert.rejects(
        c.perform({ ...call, call_id: null }, 0),
        /missing tool/,
      );
    } else if (step === "duplicate") {
      await c.perform(call, 0);
      assert.equal(c.ws.frames.at(-1).item.output, "Executed");
      await assert.rejects(c.perform(call, 0), /Duplicate/);
      assert.equal(calls.actions.length, 1);
    } else {
      c.act = async () => {
        if (step !== "current") c.interrupt();
        if (step !== "resolve") throw Error("action failed");
      };
      if (step === "current")
        await assert.rejects(c.perform(call, 0), /action failed/);
      else await c.perform(call, 0);
      assert.equal(c.ws.frames.length, 0);
    }
    c.close();
    const sent = c.ws.frames.length;
    c.send("late");
    assert.equal(c.ws.frames.length, sent);
  }
});

test("Realtime will not publish a frame that lost its turn before the hint arrived", async () => {
  const { options, calls } = fixture({ model: "older-model", arm: undefined });
  const c = new Live("fixture", options, Socket);
  c.ws.emit("open");
  assert.equal(c.ws.frames[0].session.reasoning, undefined);
  c.observe = async () => {
    c.interrupt();
    return "stale";
  };
  const before = c.ws.frames.length;
  await c.respond(0, "check");
  assert.equal(c.ws.frames.length, before);
  c.ws.respond(null);
  assert.equal(c.closed, true);
  assert.deepEqual(calls.failures, ["Invalid OpenAI Realtime message."]);
});

test("MiniCPM stops during discovery and rejects incompatible session modes", async () => {
  const health = () =>
    Response.json({ status: "ok", engine: "comni", opensky_local: true });
  const { options, calls } = fixture();
  const pending = Promise.withResolvers();
  const interrupted = new MiniCPM(null, options, Socket, () => pending.promise);
  const waiting = interrupted.voiceReady();
  interrupted.close();
  pending.resolve(health());
  await waiting;
  assert.equal(interrupted.ws, undefined);
  interrupted.fail("late");
  assert.deepEqual(calls.failures, []);
  const invalid = new MiniCPM(null, options, Socket, async () => health());
  const failure = assert.rejects(invalid.voiceReady(), /doesn’t support/);
  await next();
  invalid.ws.respond({ type: "session.created", mode: "other" });
  await failure;
  assert.equal(invalid.connected, false);
});

test("MiniCPM ignores out-of-band messages, empty captions and mismatched audio packets", async () => {
  const { calls, options } = fixture();
  const client = new MiniCPM(null, options, Socket, async () =>
    Response.json({ status: "ok", engine: "comni", opensky_local: true }),
  );
  const waiting = client.voiceReady();
  await next();
  client.ws.respond({ type: "session.created", mode: "full_duplex" });
  await waiting;
  client.ws.respond({ type: "heartbeat", text: "ignored" });
  client.ws.respond({ type: "response.done", text: " " });
  client.ws.respond({ type: "response.output.delta", text: null });
  client.audio(Buffer.alloc(638));
  assert.equal(client.parts.length, 0);
  assert.deepEqual(calls.answers, []);
  assert.deepEqual(calls.actions, []);
  client.close();
});

async function readyGemini(overrides = {}) {
  const { options, calls } = fixture({ ...model("gemini"), ...overrides });
  const client = new Gemini("fixture", options, Socket);
  const waiting = client.voiceReady();
  client.ws.respond({ setupComplete: {} });
  await waiting;
  return { client, calls };
}

test("invalid models, obsolete handshakes and forbidden upgrades never become a connection", async () => {
  const { options } = fixture(model("gemini"));
  assert.throws(
    () => new Gemini("fixture", { ...options, model: "unknown" }, Socket),
    /Choose a Gemini/,
  );
  const client = new Gemini("fixture", options, Socket);
  const failure = assert.rejects(client.voiceReady(), /access to/);
  const old = client.ws;
  old.emit("close", 1008);
  await failure;
  let resumed = 0;
  old.emit("unexpected-response", null, {
    statusCode: 401,
    resume() {
      resumed++;
    },
  });
  assert.equal(resumed, 1);
  assert.equal(client.ws, null);
  client.close();
  await client.connect();
  client.fail("obsolete");
  assert.equal(client.ws, null);
});

test("closing during a temporary server refusal prevents the scheduled retry", async () => {
  const { options, calls } = fixture(model("gemini"));
  const client = new Gemini("fixture", options, Socket);
  const ready = client.voiceReady();
  client.ws.emit("unexpected-response", null, { statusCode: 503, resume() {} });
  client.close();
  await ready;
  assert.equal(client.ws, null);
  assert.deepEqual(calls.failures, []);
});

test("Gemini rejects malformed frames and exits promptly after an interrupted request", async () => {
  const { client, calls } = await readyGemini();
  const screen = client.screen;
  screen.frame = async () => "not-an-image";
  await assert.rejects(screen.update(false), /JPEG/);
  screen.previous = null;
  screen.update = async () => undefined;
  await assert.rejects(client.ask("inspect"), /JPEG/);
  const delayed = Promise.withResolvers();
  screen.update = () => delayed.promise;
  const obsolete = client.ask("cancel after connection");
  await next();
  client.barge();
  delayed.resolve("");
  await obsolete;
  assert.equal(client.turn, null);
  assert.deepEqual(calls.actions, []);
  const opening = client.ask("cancel before connection");
  client.barge();
  await opening;
  client.barge();
  client.interrupt();
  client.close();
});

test("a closed capture cancels queued updates before a second frame is requested", async () => {
  const { client } = await readyGemini();
  const screen = client.screen;
  const pending = Promise.withResolvers();
  let reads = 0;
  screen.frame = () => {
    reads++;
    return pending.promise;
  };
  const first = screen.update();
  const following = screen.update();
  screen.close();
  pending.resolve("data:image/jpeg;base64,AQ==");
  await Promise.all([first, following]);
  assert.equal(reads, 1);
  assert.equal(screen.previous, null);
  client.close();
});

test("a stalled Gemini upload closes once and an invalid audio frame starts no video", async () => {
  const { client, calls } = await readyGemini();
  client.audio(Buffer.alloc(1));
  assert.equal(!!client.streaming, false);
  client.streaming = true;
  client.ws.bufferedAmount = 1024 * 1024 + 1;
  client.audio(Buffer.alloc(client.rate / 25));
  assert.equal(client.closed, true);
  assert.match(calls.failures[0], /upload stalled/);
  client.fail("duplicate");
  assert.equal(calls.failures.length, 1);
});

test("resume handles, costs and empty replies stay bound to the current Gemini turn", async () => {
  let cost,
    preparations = 0;
  const { client, calls } = await readyGemini({
    cost: (v) => {
      cost = v;
    },
    prepare: () => {
      preparations++;
    },
  });
  await client.receive({
    resume: { resumable: true, newHandle: "first" },
    cost: 0,
  });
  assert.equal(client.handle, "first");
  assert.equal(cost, 0);
  await client.receive({ resume: { resumable: false } });
  assert.equal(client.handle, null);
  await client.receive({ started: true });
  assert.equal(client.speaking, true);
  client.speaking = false;
  const old = client.begin();
  const replacement = client.begin();
  assert.equal(old.controller.signal.aborted, true);
  assert.equal(preparations, 2);
  client.expect(replacement, null);
  replacement.pending = new Set(["in-progress"]);
  await client.receive({ done: true });
  assert.equal(client.turn, replacement);
  replacement.pending = null;
  await client.receive({ done: true });
  assert.deepEqual(calls.answers, ["Done"]);
  assert.equal(client.turn, null);
  client.close();
});

test("Gemini action lists require a valid unique identity, an available image and an idle turn", async () => {
  const { client, calls } = await readyGemini();
  const turn = client.begin();
  const step = {
    name: "desktop",
    id: "one",
    args: { steps: [{ action: "scroll", dy: 100 }] },
  };
  for (const malformed of [
    [{ ...step, name: "unknown" }],
    [{ ...step, id: 2 }],
    [{ ...step, id: "" }],
    [step, step],
  ])
    await assert.rejects(client.execute(turn, malformed), /Invalid Gemini/);
  assert.deepEqual(calls.actions, []);
  turn.pending = new Set(["older"]);
  turn.builtin = step.args.steps[0];
  await client.execute(turn, [step]);
  assert.deepEqual(calls.actions, []);
  turn.builtin = null;
  await assert.rejects(client.execute(turn, [step]), /Ask to continue/);
  turn.pending = null;
  turn.rounds = 20;
  await assert.rejects(client.execute(turn, [step]), /Ask to continue/);
  turn.rounds = 0;
  client.screen.previous = null;
  await assert.rejects(
    client.execute(turn, [step]),
    /Waiting for a screen image/,
  );
  assert.equal(client.seen.size, 0);
  client.close();
});

test("a completed local action cannot dispatch a stale Gemini observation", async () => {
  for (const phase of ["frame", "hint"]) {
    const { client, calls } = await readyGemini();
    const turn = client.begin();
    turn.observed = true;
    const screen = client.screen;
    screen.previous = "data:image/jpeg;base64,AQ==";
    const late = Promise.withResolvers();
    const started = Promise.withResolvers();
    const block = () => {
      started.resolve();
      return late.promise;
    };
    screen.update = phase === "frame" ? block : async () => "AQ==";
    client.observe = block;
    client.act = async (steps) => {
      calls.actions.push(steps);
      return "";
    };
    const received = client.execute(turn, [
      {
        id: "one",
        name: "desktop",
        args: { steps: [{ action: "scroll", dy: 120 }] },
      },
    ]);
    await started.promise;
    client.barge();
    late.resolve("obsolete");
    await received;
    assert.equal(calls.actions.length, 1);
    assert.equal(client.ws.frames.length, 0);
    client.close();
  }
});

test("the gateway decoder never parses an unfinished function call", () => {
  const wire = router("fixture", "fixture", "keep this brief");
  const settings = wire.setup();
  assert.match(JSON.stringify(settings), /keep this brief/);
  const response = wire.read({
    type: "response.done",
    response: {
      status: "completed",
      output: [
        {
          type: "function_call",
          call_id: "unready",
          status: "incomplete",
          arguments: "{",
        },
      ],
    },
  });
  assert.equal(response.calls[0].args, null);
});

test("the local MiniCPM health check does not ask for a separate speech service", async () => {
  const { discover } = require("../app/local-services");
  const urls = [];
  const listed = await discover("minicpm", async (url) => {
    urls.push(url);
    return Response.json({
      status: "ok",
      engine: "comni",
      opensky_local: true,
    });
  });
  assert.equal(listed.error, "");
  assert.equal(listed.speech, true);
  assert.equal(urls.length, 1);
  assert.match(urls[0], /:9060/);
});

test("an empty preference and a cancelled Live response cannot produce instructions to the desktop", () => {
  const wire = router("fixture", "fixture", "");
  assert.doesNotThrow(() => wire.setup());
  assert.deepEqual(
    wire.read({ type: "response.done", response: { status: "cancelled" } }),
    { interrupted: true },
  );
  assert.deepEqual(
    wire.read({ type: "response.done", response: { status: "failed" } }),
    { error: true },
  );
});

test("Realtime ignores a delayed frame after Stop and leaves the optional input monitor unused", async () => {
  const { options } = fixture();
  delete options.arm;
  const waiting = Promise.withResolvers();
  const entered = Promise.withResolvers();
  options.frame = () => {
    entered.resolve();
    return waiting.promise;
  };
  const c = new Live("fixture", options, Socket);
  const action = c.respond(0, "target");
  await entered.promise;
  c.close();
  waiting.resolve("stale");
  await action;
  assert.deepEqual(c.ws.frames, []);
});

test("a resampled Gemini frame that disappeared or reverted is not uploaded", async () => {
  for (const result of [null, "data:image/jpeg;base64,AQ=="]) {
    const { client } = await readyGemini();
    const screen = client.screen;
    screen.previous = "data:image/jpeg;base64,AQ==";
    screen.lastSent = performance.now() - 850;
    let reads = 0;
    screen.frame = async () =>
      reads++ ? result : "data:image/jpeg;base64,Ag==";
    const sent = client.ws.frames.length;
    await screen.update(false);
    assert.equal(reads, 2);
    assert.equal(client.ws.frames.length, sent);
    client.close();
  }
});

test("a fresh Realtime response succeeds both with and without an optional input monitor", async () => {
  for (const monitor of [false, true]) {
    let armed = 0;
    const { options } = fixture({
      arm: monitor
        ? () => {
            armed++;
          }
        : null,
    });
    const c = new Live("fixture", options, Socket);
    await c.respond(0, "read the mock");
    assert.equal(armed, monitor ? 1 : 0);
    assert.equal(c.ws.frames.at(-1).type, "response.create");
    c.close();
  }
});

test("a cancelled capture inside the second Gemini sample cannot upload an image", async () => {
  const { client } = await readyGemini();
  const screen = client.screen;
  const cancellation = new AbortController();
  screen.lastSent = performance.now() - 800;
  let reads = 0;
  const sent = client.ws.frames.length;
  screen.frame = async () => {
    if (++reads === 2) cancellation.abort();
    return "data:image/jpeg;base64,Ag==";
  };
  await screen.capture(cancellation.signal, false);
  assert.equal(reads, 2);
  assert.equal(client.ws.frames.length, sent);
  client.close();
});

test("local discovery reports transcription readiness separately from model availability", async () => {
  const { discover } = require("../app/local-services");
  for (const healthy of [true, false]) {
    const requests = [];
    const answer = await discover(
      "ollama",
      async (url) => {
        const path = new URL(url).pathname;
        requests.push(path);
        if (path === "/health")
          return Response.json({ status: healthy ? "ok" : "loading" });
        if (path === "/api/tags")
          return Response.json({ models: [{ name: "vision" }] });
        throw Error("Unexpected endpoint");
      },
      true,
    );
    assert.deepEqual(requests.sort(), ["/api/tags", "/health"]);
    assert.equal(answer.speech, healthy);
    assert.deepEqual(answer.models, ["vision"]);
    assert.equal(answer.error, "");
  }
});

for (const outcome of [
  "silence",
  "spoken shortcut",
  "cancelled shortcut",
  "point",
  "cancelled point",
  "cancelled miss",
]) {
  test(
    "local chat recognition handles " +
      outcome +
      " without another screen or request",
    async () => {
      const Chat = require("../app/chat-completions");
      const trace = [];
      const controller = new AbortController();
      const step = { action: "scroll", dy: 40 };
      const shortcut = outcome.endsWith("shortcut");
      const { calls, options } = fixture({
        shortcuts: {
          match(text) {
            trace.push(["match", text]);
            return shortcut ? step : null;
          },
          completed(action) {
            trace.push(["completed", action]);
          },
        },
        async act(steps, localOnly) {
          trace.push(["act", steps[0].action, localOnly]);
          if (outcome === "cancelled shortcut") controller.abort();
          return "Scrolled";
        },
        async point(text) {
          trace.push(["point", text]);
          if (outcome.startsWith("cancelled")) controller.abort();
          return outcome !== "cancelled miss";
        },
        async frame() {
          trace.push("forbidden capture");
          throw new Error("unexpected frame");
        },
      });
      const chat = new Chat(null, options, async () => {
        trace.push("forbidden request");
        throw new Error("unexpected request");
      });
      chat.speech.useLocalTranscription(async () => {
        trace.push("transcript");
        return outcome === "silence" ? "" : "fixture";
      });
      await chat.ask(null, "data:audio/wav;base64,AA==", { controller });
      const expected = ["transcript"];
      if (outcome !== "silence") expected.push(["match", "fixture"]);
      if (shortcut) expected.push(["act", "scroll", true]);
      if (outcome === "spoken shortcut") expected.push(["completed", step]);
      if (!shortcut && outcome !== "silence")
        expected.push(["point", "fixture"]);
      assert.deepEqual(trace, expected);
      const messages = {
        silence: ["Listening…"],
        "spoken shortcut": ["Scrolled"],
        point: ["Marked"],
      };
      assert.deepEqual(calls.answers, messages[outcome] || []);
      assert.deepEqual(calls.failures, []);
      assert.deepEqual(chat.history, []);
      assert.equal(controller.signal.aborted, outcome.startsWith("cancelled"));
      chat.close();
    },
  );
}
