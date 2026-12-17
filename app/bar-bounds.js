// Coordinates are in display points. Leave room outside the glass for its
// focus ring, shadow and hover controls. The capsule itself is 240 × 36.
const compact = { width: 268, height: 60 };
const settingsSize = { width: 540, height: 594 };
const anchors = ["left", "center", "right"];
const clamp = (n, lo, hi) => Math.max(lo, Math.min(n, hi));
function nearestAnchor(area, center) {
  const ratio = (center - area.x) / area.width;
  return ratio < 0.25 ? "left" : ratio > 0.75 ? "right" : "center";
}
class BarBounds {
  constructor(anchor = "center") {
    this.anchor = anchors.includes(anchor) ? anchor : "center";
  }
  place(area, current, height, settings = false, voice = false) {
    const width = Math.min(
      area.width,
      settings ? settingsSize.width : voice ? 206 : compact.width,
    );
    const h = Math.min(
      area.height,
      settings
        ? settingsSize.height
        : clamp(Math.ceil(height), compact.height, 550),
    );
    const side = settings ? "center" : this.anchor;
    const x = Math.round(
      area.x + ((area.width - width) * anchors.indexOf(side)) / 2,
    );
    const y = Math.round(area.y + (settings ? (area.height - h) / 2 : 0));
    if (this.dragging && current && !settings)
      return { ...current, width, height: h };
    return { x, y, width, height: h };
  }
  begin(bounds, point) {
    this.dragging = { x: bounds.x - point.x, y: bounds.y - point.y };
  }
  move(point) {
    if (!this.dragging) return null;
    return {
      x: Math.round(point.x + this.dragging.x),
      y: Math.round(point.y + this.dragging.y),
    };
  }
  snap(area, current) {
    this.dragging = null;
    this.anchor = nearestAnchor(area, current.x + current.width / 2);
    return this.anchor;
  }
}
module.exports = { compact, settingsSize, nearestAnchor, BarBounds };
