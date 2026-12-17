const $ = (id) => document.getElementById(id);
const input = $("prompt");
const defaultPrompt = input.placeholder;
let wording;
function applyLanguage(settings) {
  const entry = settings.languages.find((l) => l.id === settings.language);
  wording = entry?.status;
  input.lang = $("answer").lang = entry?.id || "";
  input.placeholder =
    entry?.examples && entry.id !== "en"
      ? "“" + entry.examples[0] + "”"
      : tr(defaultPrompt);
  refresh();
}
let voice = false,
  busy = false,
  stream,
  context,
  recorder,
  display,
  opening,
  version = 0;
const video = document.createElement("video");
video.muted = true;
const panel = document.querySelector("main");
const draftHistory = new Composer.History();
let muted = false,
  expanded = false,
  requesting = false,
  indicator = "",
  hideTimer;
let progress = false,
  drag;
function resizeBar() {
  const settingsOpen = !$("settings").hidden;
  const voiceOnly = !$("listening").hidden && $("response").hidden;
  const surfaces = ["entry", "response", "voicePill", "settings"].map((id) => {
    const el = $(id);
    const { x, y, width, height } = el.getBoundingClientRect();
    if (!width || !height) return null;
    const radius = parseFloat(getComputedStyle(el).borderTopLeftRadius);
    return [x, y, width, height, Math.min(height / 2, radius)];
  });
  sky.send("resize", panel.offsetHeight, settingsOpen, voiceOnly, surfaces);
}
const watcher = new ResizeObserver(resizeBar);
for (const el of [
  panel,
  $("entry"),
  $("response"),
  $("voicePill"),
  $("settings"),
])
  watcher.observe(el);
window.addEventListener("resize", () => {
  fitDraft();
  resizeBar();
});

function fitDraft() {
  if (!input.clientWidth) return;
  input.style.height = "18px";
  const height = Math.min(input.scrollHeight, 108);
  input.style.height = height + "px";
  input.style.overflowY = input.scrollHeight > 108 ? "auto" : "hidden";
}
function refresh() {
  const compact = voice && !expanded && !muted && !input.value;
  $("entry").hidden = compact;
  $("listening").hidden = !compact;
  $("go").classList.toggle("muted", muted);
  $("go").classList.toggle("active", voice && !muted);
  $("go").title = tr(
    muted
      ? "Unmute microphone"
      : voice
        ? "Mute microphone"
        : "Speak to Opensky",
  );
  $("go").setAttribute("aria-label", $("go").title);
  $("go").setAttribute("aria-pressed", String(voice && !muted));
  $("go").disabled = requesting;
  $("stop").hidden = !busy && !voice && !requesting;
  $("state").textContent =
    busy && progress && indicator
      ? indicator
      : wording?.listening || tr("Listening");
  $("state").title =
    prefs?.liveModels?.[prefs.provider] || prefs?.provider === "minicpm"
      ? tr("Sharing mic + screen")
      : tr("Listening");
  const reply = $("answer");
  $("response").hidden =
    !reply.textContent ||
    (progress && compact) ||
    (voice && (indicator === "Listening…" || indicator === tr("Listening…")));
  $("response").classList.toggle("progress", progress);
  fitDraft();
  resizeBar();
}
function status(text) {
  clearTimeout(hideTimer);
  indicator = text || "";
  const done = ["Done", tr("Done"), "Marked", tr("Marked")].includes(indicator);
  progress = done || Composer.isProgress(indicator);
  $("answer").textContent =
    wording && indicator === "Done" ? wording.done : indicator;
  refresh();
  $("answer").scrollTop = $("answer").scrollHeight;
  if (done) hideTimer = setTimeout(() => status(""), 1400);
}
function fail(e) {
  status(
    tr(e.message.replace(/^Error invoking remote method '[^']+': Error: /, "")),
  );
}
input.oninput = () => {
  draftHistory.clearSelection();
  refresh();
  if (input.value.length === 1 && $("settings").hidden) sky.send("warm");
};
$("dismiss").onclick = () => status("");
$("hide").onclick = () => sky.send("hide");
function release() {
  version++;
  if (recorder?.state === "recording") recorder.stop();
  display?.getTracks().forEach((t) => t.stop());
  display = null;
  video.srcObject = null;
  frameCanvas.width = 0;
  opening = null;
}
function reset() {
  release();
  context?.close();
  context = null;
  stream?.getTracks().forEach((t) => t.stop());
  stream = null;
  muted = expanded = requesting = voice = busy = false;
  $("expand").style.removeProperty("--energy");
  refresh();
}
async function startVoice(automatic) {
  const v = version;
  const session = await sky.invoke("voice", automatic);
  if (v !== version || !session) return;
  voice = true;
  expanded = !!input.value;
  refresh();
  const mic = await navigator.mediaDevices.getUserMedia({
    audio: { channelCount: 1, echoCancellation: true, noiseSuppression: true },
  });
  if (v !== version) {
    mic.getTracks().forEach((t) => t.stop());
    return;
  }
  stream = mic;
  stream.getAudioTracks()[0].onended = () => {
    if (stream === mic) sky.send("stop");
  };
  context = new AudioContext({ sampleRate: session.rate || 24000 });
  await context.audioWorklet.addModule("audio.js");
  if (v !== version) return;
  const processor = new AudioWorkletNode(context, "pcm");
  processor.port.onmessage = (e) => {
    if (!voice || muted || v !== version) return;
    sky.send("audio", e.data);
    const samples = new Int16Array(e.data);
    let sum = 0;
    for (let i = 0; i < samples.length; i += 4) sum += samples[i] ** 2;
    const energy = Math.min(1, Math.sqrt((sum * 4) / samples.length) / 6000);
    $("expand").style.setProperty("--energy", String(energy));
  };
  context
    .createMediaStreamSource(stream)
    .connect(processor)
    .connect(context.destination);
  await context.resume();
  if (v === version && session.capture) await capture();
}
$("command").onsubmit = (e) => {
  e.preventDefault();
  if (!$("settings").hidden || !input.value.trim() || requesting) return;
  if (new TextEncoder().encode(input.value).length > 8192) {
    status(tr("Shorten your request to 8 KB."));
    return;
  }
  const value = input.value;
  draftHistory.submit(value);
  input.value = "";
  status("");
  sky.send("command", value);
};
async function beginVoice(automatic = false) {
  if (requesting || voice) return;
  const requested = version;
  if (!prefs?.onboarded) return openSettings();
  requesting = true;
  muted = false;
  status(tr("Connecting…"));
  try {
    await startVoice(automatic);
    if (requested === version) status("");
  } catch (e) {
    if (requested !== version) return;
    sky.send("stop");
    // Deliver the failure with the reset, not from a stale timer.
    pendingError = e;
  } finally {
    if (requested === version) {
      requesting = false;
      refresh();
    }
  }
}
let pendingError;
function expandInput() {
  expanded = true;
  refresh();
  input.focus();
}
function toggleMute() {
  if (requesting) return;
  if (!voice) return beginVoice();
  muted = true;
  for (const track of stream?.getAudioTracks() || []) track.enabled = false;
  sky.send("mute");
}
$("go").onclick = toggleMute;
$("expand").onclick = $("voiceText").onclick = expandInput;
$("stop").onclick = $("voiceStop").onclick = () => sky.send("stop");
function keyDown(e) {
  const action = Composer.keyAction(e, {
    settings: !$("settings").hidden,
    draft: !!input.value,
    active: voice || busy || requesting,
    input: document.activeElement === input,
    reply: !$("response").hidden,
    multiline: input.value.includes("\n") || input.clientHeight > 18,
    selected: input.selectionStart !== input.selectionEnd,
  });
  if (!action) return;
  e.preventDefault();
  if (e.repeat && !["previous", "next"].includes(action)) return;
  switch (action) {
    case "voice":
      return toggleMute();
    case "back":
      return $("back").click();
    case "stop":
      return sky.send("stop");
    case "settings":
      return openSettings();
    case "send":
      return $("command").requestSubmit();
    case "dismiss":
      return status("");
    case "hide":
      return sky.send("hide");
    case "clear":
      input.value = "";
      draftHistory.clearSelection();
      return refresh();
    case "previous":
    case "next":
      input.value = draftHistory.step(
        action === "previous" ? 1 : -1,
        input.value,
      );
      input.setSelectionRange(input.value.length, input.value.length);
      refresh();
  }
}
document.addEventListener("keydown", keyDown);
const form = $("command");
form.addEventListener("pointerdown", (e) => {
  if (
    e.button !== 0 ||
    e.target.closest("button,#answer") ||
    (e.target === input && input.value)
  )
    return;
  drag = { id: e.pointerId, x: e.screenX, y: e.screenY, moved: false };
  form.setPointerCapture(e.pointerId);
  sky.send("drag", "begin");
});
form.addEventListener("pointermove", (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  if (Math.hypot(e.screenX - drag.x, e.screenY - drag.y) > 4) drag.moved = true;
  if (drag.moved) sky.send("drag", "move");
});
form.addEventListener("lostpointercapture", (e) => {
  if (!drag || e.pointerId !== drag.id) return;
  sky.send("drag", drag.moved ? "end" : "cancel");
  if (!drag.moved) input.focus();
  drag = null;
});
function capture() {
  if (opening) return opening;
  const v = version;
  opening = (async () => {
    const s = await navigator.mediaDevices.getDisplayMedia({
      video: { frameRate: 24 },
      audio: false,
    });
    if (v !== version) {
      s.getTracks().forEach((t) => t.stop());
      throw Error("Cancelled");
    }
    display = s;
    s.getVideoTracks()[0].onended = () => {
      if (s === display) sky.send("stop");
    };
    video.srcObject = s;
    await video.play();
  })();
  return opening;
}
const frameCanvas = document.createElement("canvas");
async function media(kind, arg) {
  await capture();
  if (kind === "record") {
    const parts = [];
    const blob = await new Promise((resolve, reject) => {
      recorder = new MediaRecorder(display, { mimeType: "video/webm" });
      const current = recorder;
      current.ondataavailable = (e) => parts.push(e.data);
      current.onerror = () => reject(Error("Recording failed"));
      current.onstop = () => resolve(new Blob(parts));
      current.start();
      setTimeout(() => {
        if (current.state === "recording") current.stop();
      }, arg * 1000);
    });
    return blob.arrayBuffer();
  }
  const { videoWidth: w, videoHeight: h } = video;
  const c = kind === "crop" ? document.createElement("canvas") : frameCanvas;
  const r = kind === "crop" ? arg : { x: 0, y: 0, w: 1000, h: 1000 };
  const scale = kind === "crop" ? 1 : Math.min(1, 1440 / Math.max(w, h));
  const width = Math.max(1, Math.round(((w * r.w) / 1000) * scale));
  const height = Math.max(1, Math.round(((h * r.h) / 1000) * scale));
  if (c.width !== width) c.width = width;
  if (c.height !== height) c.height = height;
  c.getContext("2d").drawImage(
    video,
    (w * r.x) / 1000,
    (h * r.y) / 1000,
    (w * r.w) / 1000,
    (h * r.h) / 1000,
    0,
    0,
    c.width,
    c.height,
  );
  return kind === "crop" ? c.toDataURL() : c.toDataURL("image/jpeg", 0.78);
}
sky.on("ui", async (name, data) => {
  switch (name) {
    case "voiceMode":
      toggleMute();
      break;
    case "autoListen":
      if ($("settings").hidden && !input.value) await beginVoice(true);
      break;
    case "muted":
      muted = true;
      expandInput();
      break;
    case "portable":
      document.documentElement.classList.remove("native");
      break;
    case "tooLong":
      input.value = data;
      status(tr("Shorten your request to 8 KB."));
      break;
    case "back":
      closeSettings();
      break;
    case "escape":
      keyDown(new KeyboardEvent("keydown", { key: "Escape" }));
      break;
    case "settings":
      if ($("settings").hidden) await openSettings();
      break;
    case "setup":
      input.value = data;
      refresh();
      if ($("settings").hidden) await openSettings();
      break;
    case "reconnect":
      if ($("settings").hidden) openSettings(null, true);
      break;
    case "model":
      displayModel(prefs.provider, data);
      break;
    case "focus":
      if ($("settings").hidden) {
        if (voice) expandInput();
        else input.focus();
      }
      break;
    case "status":
      if (pendingError && !data) {
        fail(pendingError);
        pendingError = null;
      } else status(data);
      break;
    case "busy":
      busy = data;
      refresh();
      break;
    case "reset":
      reset();
      break;
    case "release":
      release();
      break;
    case "cancel":
      if (recorder?.state === "recording") recorder.stop();
      break;
    case "media":
      try {
        sky.send("result", data.id, await media(data.kind, data.arg));
      } catch (e) {
        sky.send("result", data.id, null, e.message);
      }
  }
});
input.focus();
