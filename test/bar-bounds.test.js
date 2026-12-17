const test = require("node:test");
const assert = require("node:assert/strict");
const { compact, BarBounds, nearestAnchor } = require("../app/bar-bounds");
const area = { x: -1440, y: 30, width: 1440, height: 850 };

test("the 240 by 36 capsule stays 12 points below the menu bar", () => {
  const bar = new BarBounds();
  const initial = bar.place(area, null, 0);
  assert.deepEqual(initial, { x: -854, y: 30, width: 268, height: 60 });
  assert.equal(initial.x + initial.width / 2, -720);
  assert.deepEqual(bar.place(area, initial, 235.2), {
    ...initial,
    height: 236,
  });
  assert.deepEqual(bar.place(area, initial, 62, true), {
    x: -990,
    y: 158,
    width: 540,
    height: 594,
  });
  assert.deepEqual(bar.place(area, initial, 60), initial);
});
test("a detached panel snaps to the nearest top stop, not an arbitrary y", () => {
  const bar = new BarBounds();
  const initial = bar.place(area, null, 60);
  bar.begin(initial, { x: -710, y: 50 });
  assert.deepEqual(bar.move({ x: -60, y: 280 }), { x: -204, y: 260 });
  const dragged = { ...initial, x: -261, y: 260 };
  assert.deepEqual(bar.place(area, dragged, 60), dragged);
  assert.equal(bar.snap(area, dragged), "right");
  const right = { x: -268, y: 30, ...compact };
  assert.deepEqual(bar.place(area, dragged, 60), right);
  const modal = bar.place(area, right, 594, true);
  assert.deepEqual(bar.place(area, modal, 60), right);
  assert.equal(bar.move({ x: 0, y: 0 }), null);
});
test("each anchor survives display and voice transitions", () => {
  const other = { x: 0, y: -900, width: 1600, height: 900 };
  for (const [anchor, x] of [
    ["left", 0],
    ["center", 666],
    ["right", 1332],
  ]) {
    const bar = new BarBounds(anchor);
    const initial = bar.place(other, null, 60);
    const listening = bar.place(other, initial, 103, false, true);
    assert.equal(initial.x, x);
    assert.equal(listening.width, 206);
    assert.equal(
      nearestAnchor(other, listening.x + listening.width / 2),
      anchor,
    );
    assert.equal(listening.y, -900);
    assert.deepEqual(bar.place(other, listening, 60), initial);
  }
});
test("clamp every surface to small displays with a negative origin", () => {
  const small = { x: -213, y: 22, width: 213, height: 332 };
  for (const anchor of ["left", "right", "center", "invalid"]) {
    const bar = new BarBounds(anchor);
    assert.deepEqual(bar.place(small, null, 800, true), small);
    assert.deepEqual(bar.place(small, null, 800), small);
  }
});
