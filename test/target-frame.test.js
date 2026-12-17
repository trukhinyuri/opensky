// Pixel-level assertions supplement the nativeImage checks in Electron.
// This standalone harness uses no OS display or decoded customer images.
const test = require("node:test");
const assert = require("node:assert/strict");
const inputs = new Map();
const electron = require.resolve("electron");
const cached = require.cache[electron];
require.cache[electron] = {
  exports: { nativeImage: { createFromDataURL: (id) => inputs.get(id) } },
  loaded: true,
};
const { patchMatches } = require("../app/controls/patch");
if (cached) require.cache[electron] = cached;
else delete require.cache[electron];

function image(name, width, height, value = 255, modify = () => {}) {
  const bytes = Buffer.alloc(width * height * 4, value);
  modify((x, y, color) =>
    bytes.fill(color, 4 * (x + y * width), 4 * (x + y * width + 1)),
  );
  inputs.set(name, {
    getSize: () => ({ width, height }),
    toBitmap: () => bytes,
    isEmpty: () => !width || !height,
    crop({ x, y, width: w, height: h }) {
      assert(x >= 0 && y >= 0 && x + w <= width && y + h <= height);
      const pixels = Buffer.alloc(w * h * 4);
      for (let row = 0; row < h; row++) {
        const start = 4 * ((y + row) * width + x);
        bytes.copy(pixels, row * w * 4, start, start + 4 * w);
      }
      return {
        getSize: () => ({ width: w, height: h }),
        toBitmap: () => pixels,
      };
    },
  });
  return name;
}
const center = { action: "click", x: 500, y: 500 };
const a = image("one", 480, 216);
test("a stale frame with a new resolution is rejected even on a flat background", () => {
  const b = image("two", 500, 216);
  assert.equal(patchMatches(a, b, center), false);
});
test("a small target change at a corner is clipped to the display and blocks the click", () => {
  for (const x of [0, 1000])
    for (const y of [0, 1000]) {
      const b = image("edge", 480, 216, 255, (set) => {
        for (let r = 0; r < 18; r++)
          for (let c = 0; c < 18; c++) set(x ? 479 - c : c, y ? 215 - r : r, 0);
      });
      assert(!patchMatches(a, b, { action: "right_click", x, y }));
      assert(patchMatches(a, b, center));
      assert(!patchMatches(a, b, { action: "type", text: "sample" }));
    }
});
test("the same image, JPEG noise and a blinking caret are tolerated", () => {
  assert(patchMatches(a, a, center));
  assert(patchMatches(a, image("noise", 480, 216, 247), center));
  const caret = image("caret", 480, 216, 255, (set) => {
    for (let i = 0; i < 16; i++) set(240, 108 + i, 0);
  });
  assert(patchMatches(a, caret, center));
});
test("an empty screen never validates a target", () => {
  assert(!patchMatches("", a, center));
  const empty = image("empty", 0, 0);
  assert(!patchMatches(empty, empty, center));
  assert(!patchMatches(empty, a, center));
});
