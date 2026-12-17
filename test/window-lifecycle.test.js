const test = require("node:test");
const assert = require("node:assert/strict");
const { setTimeout: delay } = require("node:timers/promises");
const { Visibility, watchActiveWindow } = require("../app/visibility");

function fakeWindow() {
  let destroyed = false;
  let visible = true;
  let focused = false;
  const assertAlive = () => {
    if (destroyed) throw new TypeError("Object has been destroyed");
  };
  return {
    isDestroyed: () => destroyed,
    isVisible: () => {
      assertAlive();
      return visible;
    },
    isFocused: () => {
      assertAlive();
      return focused;
    },
    getBounds: () => {
      assertAlive();
      return { x: 0, y: 0, width: 480, height: 94 };
    },
    hide: () => {
      assertAlive();
      visible = false;
    },
    showInactive: () => {
      assertAlive();
      visible = true;
    },
    setFocused: (value) => {
      focused = value;
    },
    destroy: () => {
      destroyed = true;
    },
  };
}

test("Visibility.park ignores a destroyed window instead of throwing", () => {
  const win = fakeWindow();
  const visibility = new Visibility(win);
  assert.equal(visibility.park(), true);
  visibility.restore();
  win.destroy();
  assert.equal(visibility.park(), false);
  assert.doesNotThrow(() => visibility.restore());
});

test("watchActiveWindow polls unfocused live windows and stops safely on destroy or stop()", async () => {
  const win = fakeWindow();
  let reads = 0;
  const stop = watchActiveWindow(
    win,
    () => {
      reads++;
    },
    10,
  );
  await delay(35);
  assert.ok(reads >= 1);

  win.setFocused(true);
  const whileFocused = reads;
  await delay(30);
  assert.equal(reads, whileFocused);

  win.setFocused(false);
  win.destroy();
  await delay(30);
  assert.equal(reads, whileFocused);
  stop();
});

test("watchActiveWindow cleanup stops polling immediately", async () => {
  const win = fakeWindow();
  let reads = 0;
  const stop = watchActiveWindow(
    win,
    () => {
      reads++;
    },
    10,
  );
  stop();
  await delay(30);
  assert.equal(reads, 0);
});

test("only a visible new launch may auto-listen, in either load order", () => {
  const { LaunchVoice } = require("../app/voice-lifecycle");
  for (const parts of [
    ["window", "renderer"],
    ["renderer", "window"],
  ]) {
    let attempts = 0;
    const launch = new LaunchVoice({
      visible: () => true,
      enabled: () => true,
      start: () => attempts++,
    });
    launch.ready(parts[0]);
    assert.equal(attempts, 0);
    launch.ready(parts[1]);
    assert.equal(attempts, 1);
    launch.ready("renderer");
    launch.ready("window");
    assert.equal(attempts, 1);
  }
});
test("Stop, Hide and revoked opt-in block voice on late renderer readiness", () => {
  const { LaunchVoice } = require("../app/voice-lifecycle");
  for (const reason of ["stop", "hidden", "off"]) {
    let visible = reason !== "hidden",
      enabled = reason !== "off";
    const launch = new LaunchVoice({
      visible: () => visible,
      enabled: () => enabled,
      start: () => assert.fail("unexpected recording"),
    });
    launch.ready("window");
    if (reason === "stop") launch.cancel();
    launch.ready("renderer");
    visible = enabled = true;
    launch.ready("renderer");
  }
});
