const { setTimeout: wait } = require("node:timers/promises");
const { movedDuringAction, alignWindowsPointer } = require("../input-guard");
const { validate } = require("../commands");

// The only loop that emits desktop input. Never take a new baseline after
// an asynchronous check. Stop, a different window, a key or a moved pointer
// must win over an old step even if it was valid when it was proposed.
async function executeBatch(
  steps,
  {
    localOnly = false,
    bounds,
    driver,
    guard,
    cursor,
    screen,
    visibility,
    mode,
    pace,
    active,
    focused,
    canControl,
    status,
    tr,
    mark,
    clearOverlay,
    media,
    openProgram,
    copy,
    record,
    press,
    delay = wait,
    platform = process.platform,
  },
) {
  validate(steps);
  const mac = platform === "darwin",
    linux = platform === "linux";
  const ensureActive = () => {
    if (!active()) throw Error("Cancelled");
  };
  ensureActive();
  const owner = guard.owner();
  let lastKey = driver.keyCount?.();
  let last = await cursor(),
    result = "";
  const check = async () => {
    ensureActive();
    const current = await cursor();
    ensureActive();
    if (
      (owner != null && owner !== guard.owner()) ||
      (lastKey != null && lastKey !== driver.keyCount()) ||
      movedDuringAction(mode, last, current) ||
      focused() ||
      driver.typing()
    )
      throw Error("Paused · You took control");
    return current;
  };
  for (const [index, step] of steps.entries()) {
    let s = step;
    const a = s.action;
    ensureActive();
    const pointerInput = a.includes("click") || a === "scroll";
    let observed;
    if (!["label", "line", "box", "record"].includes(a))
      observed = await check();
    status(a.replaceAll("_", " ") + "…");
    // Snapshot the current position for a model click with no coordinates.
    if (!localOnly && a.includes("click") && s.x == null) {
      const x = ((last.x - bounds.x) * 1000) / bounds.width,
        y = ((last.y - bounds.y) * 1000) / bounds.height;
      if (!(x >= 0 && y >= 0 && x < 1000 && y < 1000))
        throw Error("Pointer outside the primary display.");
      s = { ...s, x, y };
    }
    const before = localOnly ? {} : await guard.before(s, check);
    ensureActive();
    const verify = async () => {
      if (localOnly) return;
      ensureActive();
      const feedback = await guard.after(s, index < steps.length - 1);
      if (feedback) result = [result, feedback].filter(Boolean).join(" ");
    };
    if (before.pressed) {
      await delay(55);
      await verify();
      if (guard.unverified) break;
      continue;
    }
    if (a === "clear") {
      clearOverlay();
      continue;
    }
    if (["label", "box", "line"].includes(a)) {
      mark(s);
      continue;
    }
    if (a === "copy_region") {
      const data = await media("crop", s);
      await check();
      const prefix = "data:image/png;base64,";
      if (!data.startsWith(prefix)) throw Error("Expected a PNG screenshot");
      const image = new Blob(
        [Buffer.from(data.slice(prefix.length), "base64")],
        {
          type: "image/png",
        },
      );
      await copy(image);
      result = localOnly ? tr("Screenshot copied") : "Screenshot copied";
      continue;
    }
    if (a === "record") {
      const data = await media("record", s.seconds);
      ensureActive();
      result = await record(data);
      continue;
    }
    if (a === "open") {
      await check();
      await openProgram(s.text);
      if (!localOnly) await delay(220);
      await verify();
      if (guard.unverified) break;
      continue;
    }
    if (a === "wait") {
      await delay(400);
      continue;
    }
    if (!canControl())
      throw Error("Allow Accessibility in Settings to control apps.");
    if (s.x != null && (a === "move" || pointerInput)) {
      const p = {
        x:
          bounds.x +
          Math.min(bounds.width - 1, Math.round((s.x * bounds.width) / 1000)),
        y:
          bounds.y +
          Math.min(bounds.height - 1, Math.round((s.y * bounds.height) / 1000)),
      };
      const start = last;
      const { frames } = pace;
      for (let i = 1; i <= frames; i++) {
        await check();
        last = {
          x: Math.round(start.x + ((p.x - start.x) * i) / frames),
          y: Math.round(start.y + ((p.y - start.y) * i) / frames),
        };
        await driver.move(
          mac || driver.hypr ? last : screen.dipToScreenPoint(last),
        );
        if (frames > 1) await delay(pace.interval);
      }
      if (a.includes("click")) await delay(15);
      if (a.includes("click") || (a === "scroll" && platform === "win32"))
        observed = await check();
    }
    if (pointerInput) {
      if (visibility.park(last)) {
        await delay(35);
        observed = await check();
      }
      if (platform === "win32")
        alignWindowsPointer(last, observed, screen, driver.move, mode);
    }
    if (a.includes("click")) {
      if (localOnly) await check();
      if (!localOnly) {
        await guard.recheck(before, s, check);
        const current = await check();
        if (platform === "win32")
          alignWindowsPointer(last, current, screen, driver.move, mode);
      }
      await driver.click(
        last,
        a === "right_click" ? "right" : "left",
        a === "double_click" ? 2 : 1,
      );
    }
    if (a === "scroll") {
      await check();
      await driver.scroll(s.dy);
    }
    if (a === "press") {
      await check();
      await press(s.text);
      lastKey = driver.keyCount?.();
    }
    if (a === "type") {
      for (const chunk of linux
        ? [s.text]
        : s.text.match(new RegExp(".{1," + pace.textChunk + "}", "gsu"))) {
        await check();
        await driver.type(chunk);
        lastKey = driver.keyCount?.();
        await delay(pace.typePause);
      }
    }
    if (!localOnly) await delay(pace.pause);
    await verify();
    if (guard.unverified) break;
  }
  ensureActive();
  return result;
}

module.exports = { executeBatch };
