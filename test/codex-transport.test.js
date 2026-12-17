// Resolver and protocol fixtures. No real launcher, session, account, or transport.
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const path = require("node:path");
const vm = require("node:vm");
const { script, tick } = require("./renderer-fixture");
const { Subscription } = require("../app/codex");

function protocol(platform, install) {
  const lines = new EventEmitter(),
    sent = [],
    launches = [],
    timeouts = new Set();
  const fake = {
    "../package.json": { version: "0.0.0" },
    "node:os": { homedir: () => "home", tmpdir: () => "scratch" },
    "node:path": path,
    "node:crypto": require("node:crypto"),
    "node:readline": { createInterface: () => lines },
    "node:fs": {
      existsSync: (name) =>
        install === "bundled"
          ? name.endsWith("codex") || name.endsWith("node")
          : install === "unix"
            ? name.endsWith("codex")
            : install === "npm" && name.endsWith("codex.js"),
      realpathSync: () => "bundle/entry.js",
    },
    "node:child_process": {
      spawn(program, args) {
        launches.push({ program, args });
        const stdin = Object.assign(new EventEmitter(), {
          write(raw) {
            sent.push(JSON.parse(raw));
          },
          end() {},
        });
        return Object.assign(new EventEmitter(), { stdin, kill() {} });
      },
    },
    "./commands": {},
    "./local-services": {},
    "./realtime": {},
    "./speech": {},
  };
  const module = { exports: {} };
  const context = vm.createContext({
    module,
    process: { platform, env: {} },
    setTimeout(fn, ms) {
      assert.equal(ms, 30000);
      timeouts.add(fn);
      return fn;
    },
    clearTimeout(fn) {
      timeouts.delete(fn);
    },
    require(id) {
      assert.ok(Object.hasOwn(fake, id));
      return fake[id];
    },
  });
  script(context, "codex.js");
  return { Server: module.exports.Server, sent, lines, timeouts, launches };
}

test("CLI detection handles missing installs, symlinked scripts and the npm layout", () => {
  const missing = protocol("darwin", "missing");
  assert.throws(() => new missing.Server(), /Install Codex CLI/);
  assert.deepEqual(missing.launches, []);
  for (const [os, kind, expected] of [
    ["linux", "unix", "node"],
    ["win32", "npm", "node.exe"],
  ]) {
    const f = protocol(os, kind);
    const server = new f.Server();
    assert.equal(f.launches[0].program, expected);
    assert.match(f.launches[0].args[0], /\.js$/);
    assert.equal(f.launches[0].args[1], "app-server");
    server.close();
  }
});

test("unknown requests and garbage never resolve the wrong outstanding request", async () => {
  const f = protocol("darwin", "unix");
  const server = new f.Server();
  const completed = [];
  server.onEvent = (event) => completed.push(event.method);
  f.lines.emit("line", "{");
  f.lines.emit("line", "null");
  f.lines.emit("line", JSON.stringify({ id: 9, method: "other" }));
  assert.equal(f.sent.at(-1).error.code, -32601);
  f.lines.emit("line", JSON.stringify({ method: "turn/started" }));
  assert.deepEqual(completed, ["turn/started"]);
  const failure = assert.rejects(
    server.request("model/list"),
    /timed out during model\/list/,
  );
  for (const expire of f.timeouts) expire();
  await failure;
  assert.equal(server.pending.size, 0);
  server.close();
});

test("cancelling a pending subscription interrupts the late turn and ignores duplicate callbacks", async () => {
  const pending = Promise.withResolvers();
  const stops = [],
    failures = [];
  class Transport {
    async account() {
      return true;
    }
    async request(method, args) {
      if (method === "model/list")
        return { data: [{ model: "sample", inputModalities: ["image"] }] };
      if (method === "thread/start") return { thread: { id: "thread" } };
      if (method === "turn/start") return pending.promise;
      if (method === "turn/interrupt") {
        stops.push(args.turnId);
        return {};
      }
      throw Error("Unexpected method");
    }
    send() {}
    close() {}
  }
  const c = new Subscription(
    null,
    {
      model: "sample",
      cancel() {},
      status() {},
      arm() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      error: (msg) => failures.push(msg),
    },
    Transport,
  );
  await assert.rejects(c.voiceReady(), /local Whisper/);
  const response = c.ask("fixture");
  await tick();
  c.interrupt();
  pending.resolve({ turn: { id: "late" } });
  await response;
  assert.deepEqual(stops, ["late"]);
  assert.equal(c.current, null);
  c.server.onEvent({ method: "turn/completed", params: { threadId: "old" } });
  await tick();
  assert.deepEqual(failures, []);
  c.close();
});

test("only errors from the current Codex generation end a subscription", async () => {
  class Channel {
    async account() {
      return true;
    }
    async request(method) {
      if (method === "model/list") {
        return {
          data: [{ model: "vision", inputModalities: ["image", "audio"] }],
        };
      }
      if (method === "thread/start") return { thread: { id: "t" } };
      if (method === "turn/start") return { turn: { id: "v" } };
      throw Error("unexpected request");
    }
    close() {
      this.closed = true;
    }
  }
  for (const stale of [true, false]) {
    const errors = [];
    const c = new Subscription(
      null,
      {
        model: "vision",
        status() {},
        cancel() {},
        arm() {},
        error: (message) => errors.push(message),
        frame: async () => "data:image/jpeg;base64,AA==",
      },
      Channel,
    );
    await c.voiceReady();
    await c.ask("synthetic frame only");
    c.server.onEvent({
      method: "turn/completed",
      params: {
        threadId: "t",
        turn: {
          id: "v",
          status: "failed",
          error: { message: "provider unavailable" },
        },
      },
    });
    if (stale) c.interrupt();
    await tick();
    assert.deepEqual(errors, stale ? [] : ["provider unavailable"]);
    assert.equal(!!c.server.closed, !stale);
    c.close();
  }
});

test("transport failures end only the waiting connection and release its listeners", async () => {
  for (const [where, reason] of [
    ["spawn", /launch Codex/],
    ["exit", /stopped/],
    ["pipe", /Lost the connection/],
  ]) {
    const f = protocol("linux", "unix");
    const server = new f.Server();
    const failure = assert.rejects(server.request("model/list"), reason);
    if (where === "pipe") server.child.stdin.emit("error", Error("closed"));
    else server.child.emit(where === "spawn" ? "error" : "exit", 3);
    await failure;
    assert.equal(server.closed, true);
    assert.equal(server.pending.size, 0);
    assert.equal(f.timeouts.size, 0);
  }
});

test("interrupt errors are contained but transport loss closes a subscription", async () => {
  const errors = [];
  class Channel {
    async account() {
      return true;
    }
    async request(method) {
      if (method === "model/list")
        return { data: [{ model: "m", inputModalities: ["image"] }] };
      if (method === "thread/start") return { thread: { id: "t" } };
      if (method === "turn/interrupt") throw Error("already closed");
      throw Error("unexpected");
    }
    close() {}
  }
  const c = new Subscription(
    null,
    {
      model: "m",
      cancel() {},
      error: (message) => errors.push(message),
    },
    Channel,
  );
  await c.ready;
  c.abort("previous");
  await tick();
  assert.deepEqual(errors, []);
  c.server.onError("transport closed");
  c.server.onError("duplicate event");
  assert.equal(c.closed, true);
  assert.deepEqual(errors, ["transport closed"]);
});

test("the injected launcher uses the sibling runtime and ignores all traffic after closure", async () => {
  for (const account of [null, {}, { account: { type: "chatgpt" } }]) {
    const f = protocol("darwin", "bundled");
    const s = new f.Server();
    assert.equal(
      f.launches[0].program,
      path.join("home", ".local", "bin", "node"),
    );
    const ready = s.account();
    assert.equal(f.sent[0].method, "initialize");
    f.lines.emit("line", JSON.stringify({ id: f.sent[0].id, result: {} }));
    await tick();
    assert.equal(f.sent.at(-1).method, "account/read");
    assert.equal(f.sent.at(-1).params.refreshToken, false);
    f.lines.emit(
      "line",
      JSON.stringify({ id: f.sent.at(-1).id, result: account }),
    );
    assert.equal(await ready, account?.account?.type === "chatgpt");
    s.close();
    s.close("late failure");
    s.onEvent = () => assert.fail("closed connection");
    f.lines.emit("line", JSON.stringify({ method: "late notice" }));
    await assert.rejects(s.request("model/list"), /disconnected/);
    assert.equal(f.timeouts.size, 0);
  }
});

function ephemeralChannel(overrides = {}) {
  const log = { requests: [], answers: [], errors: [], selected: [] };
  class FakeTransport {
    async account() {
      return true;
    }
    async request(name) {
      log.requests.push(name);
      if (name === "model/list")
        return { data: [{ model: "fixture", inputModalities: ["image"] }] };
      if (name === "thread/start") return { thread: { id: "thread" } };
      if (name === "turn/start") return { turn: { id: "active" } };
      if (name === "turn/interrupt") return {};
      throw Error("unplanned request");
    }
    close() {
      log.closed = true;
    }
  }
  const c = new Subscription(
    null,
    {
      selected: (id) => log.selected.push(id),
      status() {},
      arm() {},
      cancel() {},
      frame: async () => "data:image/jpeg;base64,AA==",
      done: (msg) => log.answers.push(msg),
      error: (message) => log.errors.push(message),
      ...overrides,
    },
    FakeTransport,
  );
  return { c, log };
}

test("unavailable vision models cannot start a chat and the successful selection is reported", async () => {
  const invalid = ephemeralChannel({ model: "removed" });
  await assert.rejects(invalid.c.ready, /available ChatGPT vision model/);
  assert.deepEqual(invalid.log.requests, ["model/list"]);
  assert.equal(invalid.log.closed, true);
  const { c, log } = ephemeralChannel();
  await c.ready;
  assert.deepEqual(log.selected, ["fixture"]);
  c.close();
});

test("a full assistant item replaces deltas and a pending action prevents premature completion", async () => {
  const { c, log } = ephemeralChannel();
  await c.ready;
  await c.ask("read");
  const msg = (method, fields) => ({
    method,
    params: { threadId: "thread", turnId: "active", ...fields },
  });
  await c.receive(msg("item/agentMessage/delta", { delta: "partial" }));
  await c.receive(
    msg("item/completed", { item: { type: "agentMessage", text: "final" } }),
  );
  const done = msg("turn/completed", {
    turn: { id: "active", status: "completed" },
  });
  c.current.pending = true;
  await assert.rejects(c.receive(done), /during an action/);
  assert.deepEqual(log.answers, []);
  c.current.pending = false;
  await c.receive(done);
  assert.deepEqual(log.answers, ["final"]);
  c.close();
});

test("a cancellation between the catalog, frame and turn cannot create a new remote request", async () => {
  for (const when of ["ready", "frame"]) {
    const deferred = Promise.withResolvers();
    const { c, log } = ephemeralChannel({ frame: () => deferred.promise });
    if (when === "frame") await c.ready;
    const active = c.ask("cancel");
    if (when === "frame") await tick();
    c.interrupt();
    deferred.resolve("unused");
    await active;
    await c.ready;
    assert.equal(log.requests.includes("turn/start"), false);
    assert.deepEqual(log.errors, []);
    c.close();
  }
});

test("audio submission reports a failed capture only in the active generation", async () => {
  const { c, log } = ephemeralChannel({
    frame: async () => {
      throw Error("no capture");
    },
  });
  await c.ready;
  c.speech.submit("data:audio/wav;base64,AA==");
  await tick();
  assert.deepEqual(log.errors, ["no capture"]);
  assert.equal(log.closed, true);
});
