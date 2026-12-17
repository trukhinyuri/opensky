const path = require("node:path");
const fs = require("node:fs");

// Only the main process owns the native handle. Renderers supply bounded
// rectangles in CSS pixels, never class names, native calls or pointers.
function makeGlass(win, packaged) {
  if (process.platform !== "darwin") return null;
  const file = path.join(
    packaged
      ? process.resourcesPath
      : process.env.OPENSKY_BUILD_DIR ||
          path.resolve(__dirname, "..", "bazel-bin"),
    "OpenSkyGlass.dylib",
  );
  if (!fs.existsSync(file)) return null;
  try {
    const ffi = require("koffi");
    const lib = ffi.load(file);
    const set = lib.func(
      "bool OSKSetSurface(void *, int, double, double, double, double, double)",
    );
    const handle = ffi.decode(win.getNativeWindowHandle(), "void *");
    const setSurfaces = (rects) => {
      if (win.isDestroyed() || !Array.isArray(rects)) return false;
      const { width, height } = win.getContentBounds();
      for (let i = 0; i < 4; i++) {
        const r = rects[i];
        if (
          !r ||
          !Array.isArray(r) ||
          r.length !== 5 ||
          !r.every(Number.isFinite) ||
          r[0] < 0 ||
          r[1] < 0 ||
          r[2] <= 0 ||
          r[3] <= 0 ||
          r[0] + r[2] > width + 1 ||
          r[1] + r[3] > height + 1 ||
          r[4] < 0 ||
          r[4] > 64
        ) {
          set(handle, i, 0, 0, 0, 0, 0);
        } else if (!set(handle, i, ...r)) return false;
      }
      return true;
    };
    setSurfaces.frontmost = lib.func("int OSKFrontmostPID(void)");
    return setSurfaces;
  } catch {
    console.warn("Native material unavailable. Using the portable surface.");
    return null;
  }
}
module.exports = { makeGlass };
