// Only the first visible composer may consume an existing launch preference.
// A later renderer reload, Stop, Hide or revoked permission cannot arm it again.
class LaunchVoice {
  constructor({ enabled, visible, start }) {
    this.enabled = enabled;
    this.visible = visible;
    this.start = start;
  }
  cancel() {
    this.consumed = true;
  }
  ready(part) {
    if (this.consumed) return;
    if (part === "window") this.shown = true;
    if (part === "renderer") this.loaded = true;
    if (!this.shown || !this.loaded) return;
    this.consumed = true;
    if (this.enabled() && this.visible()) this.start();
  }
}
// A live wire can retain unfinished voice buffers and speculative video.
// Close it at the boundary and open a fresh wire only on explicit unmute.
function muteSession(client) {
  if (!client) return;
  client.speech?.reset();
  client.close();
}
module.exports = { LaunchVoice, muteSession };
