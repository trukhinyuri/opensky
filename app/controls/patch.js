const { nativeImage } = require("electron");

// Compare the same patch of the proposed and current view. This catches a
// moving target even when the app offers no usable accessibility metadata.
function region(image, step) {
  const { width, height } = image.getSize();
  if (!width || !height) throw Error("Cannot check the current screen.");
  if (!step.action.includes("click")) return image;
  const w = Math.min(240, width),
    h = Math.min(108, height);
  const x = Math.min(
    width - w,
    Math.max(0, Math.round((step.x * width) / 1000 - w / 2)),
  );
  const y = Math.min(
    height - h,
    Math.max(0, Math.round((step.y * height) / 1000 - h / 2)),
  );
  return image.crop({ x, y, width: w, height: h });
}
function patchMatches(old, current, step) {
  if (!old || !current) return false;
  if (old === current) return !nativeImage.createFromDataURL(old).isEmpty();
  const before = nativeImage.createFromDataURL(old);
  const after = nativeImage.createFromDataURL(current);
  if (before.isEmpty() || after.isEmpty()) return false;
  // A crop alone discards the display geometry used to map the target.
  const size = before.getSize(),
    other = after.getSize();
  if (size.width !== other.width || size.height !== other.height) return false;
  const first = region(before, step).toBitmap(),
    second = region(after, step).toBitmap();
  if (!first.length || first.length !== second.length) return false;
  // Ignore small JPEG fluctuations and a blinking caret, not a new button.
  let different = 0;
  const limit = Math.min(320, Math.ceil((first.length / 4) * 0.003));
  for (let i = 0; i < first.length; i += 4) {
    if (
      Math.abs(first[i] - second[i]) +
        Math.abs(first[i + 1] - second[i + 1]) +
        Math.abs(first[i + 2] - second[i + 2]) >
        84 &&
      ++different > limit
    )
      return false;
  }
  return true;
}

module.exports = { patchMatches };
