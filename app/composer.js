// Pure keyboard and presentation rules shared by Electron and node tests.
const Composer = (() => {
  class History {
    constructor() {
      this.items = [];
      this.clearSelection();
    }
    clearSelection() {
      this.index = -1;
      this.draft = "";
    }
    submit(text) {
      if (text.trim() && text !== this.items[0]) this.items.unshift(text);
      this.items.length = Math.min(30, this.items.length);
      this.clearSelection();
    }
    step(direction, text) {
      if (!this.items.length || (direction < 0 && this.index < 0)) return text;
      if (this.index < 0) this.draft = text;
      this.index = Math.max(
        -1,
        Math.min(this.index + direction, this.items.length - 1),
      );
      return this.index < 0 ? this.draft : this.items[this.index];
    }
  }
  function keyAction(e, state) {
    if (e.isComposing || e.keyCode === 229 || e.defaultPrevented) return;
    const command = e.metaKey || e.ctrlKey;
    const key = e.key.toLowerCase();
    if (command && e.shiftKey && (key === "." || e.code === "Period"))
      return "stop";
    if (command && !e.shiftKey && (key === "," || e.code === "Comma"))
      return "settings";
    if (e.key === "Escape") {
      if (state.settings) return "back";
      if (state.input && state.draft) return "clear";
      if (state.active) return "stop";
      if (state.reply) return "dismiss";
      return "hide";
    }
    if (state.settings) return;
    if (
      command &&
      !e.shiftKey &&
      !e.altKey &&
      (key === "d" || e.code === "KeyD")
    )
      return "voice";
    if (!state.input || e.altKey || e.shiftKey || command) return;
    if (key === "enter") return "send";
    if (state.multiline || state.selected) return;
    if (key === "arrowup") return "previous";
    if (key === "arrowdown") return "next";
  }
  function isProgress(text) {
    return /^(?:Connecting|Looking|Thinking(?: locally)?|Checking(?: local Whisper)?|Transcribing locally|Listening|Working|Loading MiniCPM Live|Preparing OpenRouter|Connecting to (?:Gemini Live|ChatGPT)|(?:double |right )?click|press|scroll|type|open|move|wait|record|box|line|label|copy region)…$/i.test(
      text,
    );
  }
  return { History, keyAction, isProgress };
})();
if (typeof module !== "undefined") module.exports = Composer;
