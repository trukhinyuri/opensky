// Verify native-image patch matching with a synthetic frame, including
// interruption while taking a second observation of the intended target.
const { BrowserWindow, nativeImage } = require("electron");
const assert = require("node:assert/strict");
const { patchMatches } = require("../app/controls/patch");
const { Guard } = require("../app/controls/guard");
module.exports = async function checkControls() {
  const step = { action: "click", x: 500, y: 500 };
  const image = (value) =>
    nativeImage
      .createFromBitmap(Buffer.alloc(320 * 140 * 4, value), {
        width: 320,
        height: 140,
      })
      .toDataURL();
  const frame = image(255);
  assert.equal(patchMatches(frame, frame, step), true);
  assert.equal(patchMatches(frame, image(0), step), false);
  assert.equal(patchMatches("", "", step), false);
  const resized = nativeImage
    .createFromBitmap(Buffer.alloc(480 * 140 * 4, 255), {
      width: 480,
      height: 140,
    })
    .toDataURL();
  assert.equal(patchMatches(frame, resized, step), false);
  assert.equal(patchMatches(frame, "data:image/jpeg;base64,AA==", step), false);
  let current = frame;
  const initial = BrowserWindow.getAllWindows();
  const guard = new Guard({
    access: { close() {} },
    bounds: () => null,
    read: async () => current,
    patchMatches,
  });
  await guard.observe(frame);
  const target = await guard.before(step, async () => {});
  await guard.recheck(target, step);
  current = image(0);
  await assert.rejects(guard.recheck(target, step), /target changed/);
  assert.deepEqual(BrowserWindow.getAllWindows(), initial);
  console.log(
    "Stable targets, changed targets and absence of review windows passed",
  );
};
