const test = require("node:test");
const assert = require("node:assert/strict");
const { executeBatch } = require("../app/controls/execute");
const { Guard } = require("../app/controls/guard");
const { Access } = require("../app/controls/platform");
const { speeds } = require("../app/preferences");

const click = { action: "click", x: 500, y: 500 };
const press = { action: "press", text: "enter" };
const noDelay = async () => {};

// Exercise the production dispatcher. All inputs and outputs are local
// fixtures. A negative test must prove that the driver's last call was safe.
async function setup({ native = false, named = false } = {}) {
  const state = {
    pressed: [],
    moves: [],
    keys: [],
    typed: [],
    marks: [],
    reads: 0,
    current: { x: 180, y: 220 },
    owner: 100,
    screen: "A",
    running: true,
    matches: true,
    keyboard: false,
    focused: false,
    canControl: true,
  };
  const bounds = { x: -100, y: 10, width: 1000, height: 800 };
  const item = {
    id: "one",
    role: native ? "button" : "checkbox",
    name: "Preview",
    x: 350,
    y: 390,
    width: 100,
    height: 40,
  };
  const guard = new Guard({
    bounds: () => bounds,
    owner: () => state.owner,
    access: new Access({
      snapshot: async () => ({
        window: "app",
        controls: native || named ? [item] : [],
      }),
      matches: async () => state.matches,
      press: async ({ signal, check }) => {
        await state.beforeNative?.();
        await check();
        if (signal.aborted || !state.matches) return false;
        state.pressed.push("AXPress");
        state.screen = "B";
        return true;
      },
    }),
    read: async () => {
      const n = ++state.reads;
      await state.onRead?.(n);
      return state.screen;
    },
    patchMatches: (a, b) => a === b,
    delay: noDelay,
    showLabel: (x) => state.marks.push(x),
  });
  const env = {
    driver: {
      typing: () => state.keyboard,
      move: (p) => {
        state.current = p;
        state.moves.push(p);
        state.onMove?.(p);
      },
      click: (p, button, count) => {
        state.pressed.push({ p, button, count });
        state.screen = "B";
      },
      type: (text) => {
        state.typed.push(text);
        state.onType?.();
        state.screen = "B";
      },
      scroll: (dy) => {
        state.keys.push(dy);
        state.screen = "B";
      },
    },
    guard,
    bounds,
    platform: "darwin",
    mode: "sensitive",
    pace: speeds.balanced,
    cursor: () => state.current,
    focused: () => state.focused,
    canControl: () => state.canControl,
    visibility: { park: () => false },
    active: () => state.running,
    mark: (s) => state.marks.push(s),
    press: (key) => state.keys.push(key),
    status: () => {},
    tr: (s) => s,
    delay: async (ms) => {
      await state.onDelay?.(ms);
    },
  };
  const stop = () => {
    state.running = false;
    guard.reset();
  };
  await guard.observe("A");
  return {
    env,
    state,
    guard,
    stop,
    run: (...steps) => executeBatch(steps, env),
  };
}

test("stable target receives one click in the selected display's coordinates", async () => {
  const { state, run } = await setup();
  await run(click);
  assert.deepEqual(state.pressed, [
    { p: { x: 400, y: 410 }, button: "left", count: 1 },
  ]);
  assert.equal(state.reads, 3);
});
test("pointer destination changes during travel, stopping this click and its dependent key", async () => {
  const { state, run } = await setup();
  state.onMove = () => {
    state.screen = "different target";
  };
  await assert.rejects(run(click, press), /target changed/);
  assert(state.moves.length > 0);
  assert.deepEqual(state.pressed, []);
  assert.deepEqual(state.keys, []);
});
test("replacing a native control with identical pixels cancels the raw click", async () => {
  const { state, run } = await setup({ named: true });
  state.onRead = (n) => {
    if (n === 2) state.matches = false;
  };
  await assert.rejects(run(click), /target changed/);
  assert.deepEqual(state.pressed, []);
});
test("switching apps behind an identical image cancels clicks and typing", async () => {
  for (const step of [click, press, { action: "type", text: "demo" }]) {
    const { state, run } = await setup();
    state.owner++;
    await assert.rejects(run(step), /target changed/);
    assert.deepEqual([state.pressed, state.typed, state.keys], [[], [], []]);
  }
});
test("Stop while a new frame is pending prevents input from the old session", async () => {
  for (const at of [1, 2]) {
    const { state, run, stop } = await setup();
    const pending = Promise.withResolvers();
    const reached = Promise.withResolvers();
    state.onRead = (n) => {
      if (n === at) {
        reached.resolve();
        return pending.promise;
      }
    };
    const action = run(click, press);
    await reached.promise;
    stop();
    pending.resolve();
    await assert.rejects(action, { name: "AbortError" });
    assert.deepEqual([state.pressed, state.keys], [[], []]);
  }
});
test("Stop at each point of travel cancels the remaining action sequence", async () => {
  for (const step of [1, 3, 6]) {
    const { state, run, stop } = await setup();
    state.onMove = () => {
      if (state.moves.length === step) stop();
    };
    await assert.rejects(run(click, press), /Cancelled/);
    assert.equal(state.moves.length, step);
    assert.deepEqual([state.pressed, state.keys], [[], []]);
  }
});
for (const [name, intervene] of [
  [
    "mouse movement",
    (s) => {
      s.current = { x: s.current.x + 12, y: s.current.y };
    },
  ],
  [
    "keyboard input",
    (s) => {
      s.keyboard = true;
    },
  ],
  [
    "return to the composer",
    (s) => {
      s.focused = true;
    },
  ],
])
  test(name + " takes precedence during the last target check", async () => {
    const { state, run } = await setup();
    state.onRead = (n) => {
      if (n === 2) intervene(state);
    };
    await assert.rejects(run(click, press), /took control/);
    assert.deepEqual([state.pressed, state.keys], [[], []]);
  });
test("Stop during native activation never replays a press as a pointer click", async () => {
  const { state, run, stop } = await setup({ native: true });
  const pending = Promise.withResolvers(),
    reached = Promise.withResolvers();
  state.beforeNative = () => {
    reached.resolve();
    return pending.promise;
  };
  const action = run(click, press);
  await reached.promise;
  stop();
  pending.resolve();
  await assert.rejects(action, /aborted|Cancelled/);
  assert.deepEqual([state.pressed, state.keys, state.moves], [[], [], []]);
});
test("a native target that stays valid gets just one activation", async () => {
  const { state, run } = await setup({ native: true });
  await run(click);
  assert.deepEqual(state.pressed, ["AXPress"]);
  assert.deepEqual(state.moves, []);
});
test("a takeover in the middle of a text paste drops the remaining chunks", async () => {
  const { state, run } = await setup();
  state.onType = () => {
    state.keyboard = true;
  };
  await assert.rejects(
    run({ action: "type", text: "Пример ".repeat(28) }, press),
    /took control/,
  );
  assert.equal(state.typed.length, 1);
  assert.deepEqual(state.keys, []);
});
test("Stop after dispatch cannot undo input, but discards dependent steps and cached results", async () => {
  const { guard, state, run, stop } = await setup();
  state.onRead = (n) => {
    if (n === 3) stop();
  };
  await assert.rejects(run(click, press), { name: "AbortError" });
  assert.equal(state.pressed.length, 1);
  assert.deepEqual(state.keys, []);
  assert.equal(guard.takeFrame(), null);
});
test("Stop during recording cannot save a partial file", async () => {
  const { env, state, run, stop } = await setup();
  env.media = async () => {
    stop();
    return Buffer.from("partial");
  };
  env.record = () => state.keys.push("saved");
  await assert.rejects(run({ action: "record", seconds: 2 }), /Cancelled/);
  assert.deepEqual(state.keys, []);
});
test("a newly selected valid frame cannot restore an invalidated observation", async () => {
  const { guard } = await setup();
  const original = await guard.before(click, noDelay);
  guard.reset();
  await guard.observe("A");
  await assert.rejects(guard.recheck(original, click), { name: "AbortError" });
});
test("an old frame completing after Stop does not become the next baseline", async () => {
  const { guard } = await setup();
  guard.reset();
  guard.read = async () => {
    guard.reset();
    return "stale";
  };
  await assert.rejects(guard.before(click, noDelay), { name: "AbortError" });
  assert.equal(guard.observation, null);
});

test("a process switch during long text never leaks the suffix to the next app", async () => {
  const { state, run } = await setup();
  state.onType = () => {
    state.owner++;
  };
  await assert.rejects(
    run({ action: "type", text: "Example ".repeat(28) }, press),
    /took control/,
  );
  assert.equal(state.typed.length, 1);
  assert.deepEqual(state.keys, []);
});
test("a new foreground app cannot inherit a pending follow-up key after a click", async () => {
  const { state, run } = await setup();
  state.onDelay = (ms) => {
    if (ms === speeds.balanced.pause) state.owner++;
  };
  await assert.rejects(run(click, press), /target changed|took control/);
  assert.equal(state.pressed.length, 1);
  assert.deepEqual(state.keys, []);
});
test("a complete key event between polls cancels input even if no key is held", async () => {
  const { env, state, run } = await setup();
  let count = 11;
  env.driver.keyCount = () => count;
  state.onRead = (n) => {
    if (n === 2) count++;
  };
  await assert.rejects(run(click), /took control/);
  assert.deepEqual(state.pressed, []);
});

test("missing click coordinates use the sampled pointer or reject a different display", async () => {
  for (const action of ["double_click", "right_click"]) {
    const { state, run } = await setup();
    await run({ action });
    assert.deepEqual(state.pressed, [
      {
        p: { x: 180, y: 220 },
        button: action === "right_click" ? "right" : "left",
        count: action === "double_click" ? 2 : 1,
      },
    ]);
  }
  const { state, run } = await setup();
  state.current = { x: 950, y: 220 };
  await assert.rejects(run({ action: "click" }), /display/);
  assert.deepEqual(state.pressed, []);
});
test("a covered destination is checked again after the composer moves aside", async () => {
  const { env, state, run } = await setup();
  env.visibility.park = () => {
    state.screen = "new";
    return true;
  };
  await assert.rejects(run(click), /target changed/);
  assert.deepEqual(state.pressed, []);
});
test("native control permission denial prevents pointer and key events", async () => {
  const { state, run } = await setup();
  state.canControl = false;
  for (const step of [
    press,
    click,
    { action: "scroll", dy: 300 },
    { action: "type", text: "sample" },
  ]) {
    await assert.rejects(run(step), /Accessibility/);
  }
  assert.deepEqual(
    [state.keys, state.typed, state.moves, state.pressed],
    [[], [], [], []],
  );
});
test("an interrupted screen crop never touches the clipboard", async () => {
  for (const fault of ["moved", "cancel", "invalid", "ok"]) {
    const { env, state, run, stop } = await setup();
    let image;
    env.media = async (kind) => {
      assert.equal(kind, "crop");
      if (fault === "cancel") stop();
      if (fault === "moved") state.current = { x: 10, y: 3 };
      return fault === "invalid"
        ? "data:text/html,hello"
        : "data:image/png;base64,AQID";
    };
    env.copy = (value) => {
      image = value;
    };
    const action = run({ action: "copy_region", x: 0, y: 0, w: 400, h: 200 });
    if (fault === "ok") {
      assert.equal(await action, "Screenshot copied");
      assert.equal(image.type, "image/png");
      assert.deepEqual(
        [...new Uint8Array(await image.arrayBuffer())],
        [1, 2, 3],
      );
    } else {
      await assert.rejects(action, /control|Cancelled|PNG/);
      assert.equal(image, undefined);
    }
  }
});
test("uninterrupted recording saves only the returned bytes", async () => {
  const { env, run } = await setup();
  const bytes = Buffer.from("safe fixture");
  env.media = async (kind, seconds) => {
    assert.equal(kind, "record");
    assert.equal(seconds, 2);
    return bytes;
  };
  env.record = async (value) => {
    assert.equal(value, bytes);
    return "saved";
  };
  assert.equal(await run({ action: "record", seconds: 2 }), "saved");
});
test("the model can label, draw and clear without moving the pointer", async () => {
  const { env, state, run } = await setup();
  env.clearOverlay = () => state.marks.push("cleared");
  const steps = [
    { action: "label", text: "Check", x: 0, y: 1000 },
    { action: "box", x: 10, y: 10, w: 10, h: 10 },
    { action: "line", x: 10, y: 10, w: 1, h: 1 },
  ];
  await run(...steps, { action: "clear" });
  assert.deepEqual(state.marks, [...steps, "cleared"]);
  assert.deepEqual(state.moves, []);
});
test("open, wait, positioning, scroll and press work in order on a stable desktop", async () => {
  const { env, state, run } = await setup();
  env.openProgram = async (value) => {
    state.keys.push(value);
    state.screen += " changed";
  };
  env.driver.scroll = async (amount) => {
    state.keys.push(amount);
    state.screen += " scrolled";
  };
  env.press = async (key) => {
    state.keys.push(key);
    state.screen += " pressed";
  };
  await run(
    { action: "open", text: "calculator" },
    { action: "wait" },
    { action: "move", x: 1000, y: 1000 },
    { action: "scroll", dy: 240 },
    press,
  );
  assert.deepEqual(state.keys, ["calculator", 240, "enter"]);
  assert.deepEqual(state.current, { x: 899, y: 809 });
});
test("invalid last step rejects the whole batch, even if its first click was valid", async () => {
  const { state, run } = await setup();
  await assert.rejects(
    run(click, { action: "open", text: "not-a-program" }),
    /Unsupported app/,
  );
  assert.deepEqual([state.keys, state.moves, state.pressed], [[], [], []]);
});
test("Windows realigns physical coordinates during a positioned scroll and a raw click", async () => {
  const { state, env, run } = await setup();
  env.platform = "win32";
  env.screen = {
    dipToScreenPoint: (p) => ({ x: p.x * 2, y: p.y * 2 }),
    getCursorScreenPoint: () => state.current,
  };
  env.driver.move = (p) => {
    state.moves.push(p);
    state.current = { x: p.x / 2, y: p.y / 2 };
  };
  await run({ action: "scroll", dy: 80, x: 400, y: 600 }, click);
  assert.deepEqual(state.keys, [80]);
  assert.deepEqual(state.moves.at(-1), { x: 800, y: 820 });
  assert.equal(state.pressed.length, 1);
});
