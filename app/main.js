const {
  app,
  BrowserWindow,
  globalShortcut,
  ipcMain,
  screen,
  desktopCapturer,
  session,
  systemPreferences,
  safeStorage,
  clipboard,
  ClipboardItem,
  nativeImage,
  shell,
  Menu,
  Tray,
} = require("electron");
const fs = require("node:fs");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const { setTimeout: delay } = require("node:timers/promises");
const {
  languageCatalog,
  languageCode,
  languageInstructions,
  whisperLanguage,
} = require("./languages");
const { LocalCommands, folders, programs, validate } = require("./commands");
const Live = require("./realtime");
const { Gemini } = require("./gemini");
const LocalVision = require("./local-vision");
const MiniCPM = require("./minicpm");
const { Vercel, CustomGateway, gatewayModels } = require("./vercel");
const { ready, discover, localSetup } = require("./local-services");
const { Subscription, Server } = require("./codex");
const { OpenRouter, catalog } = require("./openrouter");
const {
  availableKey,
  modelSettings,
  credentials,
  readKey,
  saveConfig,
  codexModels,
  liveModels,
  defaults,
} = require("./providers");
const { permissions, requestMicrophone } = require("./permissions");
const {
  actionSpeed,
  speeds,
  ShortcutBinding,
  writePreferences,
} = require("./preferences");
const { makeGlass } = require("./glass");
const { LaunchVoice, muteSession } = require("./voice-lifecycle");
const { compact, BarBounds } = require("./bar-bounds");
const { Visibility, watchActiveWindow } = require("./visibility");
const { Guard, requiresSnapshot } = require("./controls/guard");
const { platformAccess } = require("./controls/platform");
const { pointTarget } = require("./controls/map");
const { patchMatches } = require("./controls/patch");
const { pointerMode, watchMovement } = require("./input-guard");
const { executeBatch } = require("./controls/execute");
const { barChannels, ownsFrame } = require("./channels");
const barIPC = barChannels(ipcMain, () => bar);
const { language, translate } = require("./i18n");
let locale = "en";
const tr = (text, values) => translate(locale, text, values);
let visibility;
const provider = () => config.provider || availableKey(config) || "chatgpt";
let auth;
async function account(login) {
  auth?.close("Sign-in cancelled.");
  const client = (auth = new Server());
  try {
    const list = async () =>
      codexModels((await client.request("model/list")).data);
    if (await client.account()) return await list();
    if (!login) return [];
    const { authUrl, loginId } = await client.request("account/login/start", {
      type: "chatgpt",
    });
    const url = new URL(authUrl);
    if (url.origin !== "https://auth.openai.com")
      throw Error("Unexpected sign-in location.");
    await new Promise((resolve, reject) => {
      const timer = setTimeout(
        () => reject(Error("Sign-in timed out. Try again.")),
        180000,
      );
      client.onError = (message) => {
        clearTimeout(timer);
        reject(Error(message));
      };
      client.onEvent = ({ method, params }) => {
        if (method !== "account/login/completed" || params.loginId !== loginId)
          return;
        clearTimeout(timer);
        if (params.success) resolve(true);
        else reject(Error("Sign-in was cancelled."));
      };
      shell.openExternal(authUrl).catch((e) => {
        clearTimeout(timer);
        reject(e);
      });
    });
    return await list();
  } finally {
    client.close();
    if (auth === client) auth = null;
  }
}
barIPC.handle("account", (_, login) => account(login));
const shortcuts = new LocalCommands();
const linux = process.platform === "linux";
const driver = linux ? require("./linux").linux() : require("./native");
// Keep overlay bounds and input transparency under XWayland. Hyprland handles
// actual input and capture, including native Wayland clients.
if (driver.hypr) app.commandLine.appendSwitch("ozone-platform", "x11");
const mac = process.platform === "darwin";
let bar,
  overlay,
  tray,
  live,
  voice = false,
  busy = false,
  epoch = 0,
  previous,
  escapeTime = 0,
  escapeTimer,
  idleTimer,
  clearMarks,
  stopActiveWatch;
let config = {},
  configPath,
  shortcut,
  binding,
  glass,
  displayId,
  compactVoice = false;
const ui = (name, data) =>
  bar && !bar.isDestroyed() && bar.webContents.send("ui", name, data);
const status = (text) => ui("status", text);
const launchVoice = new LaunchVoice({
  enabled: () => config.onboarded && config.autoListen && !voice && !busy,
  visible: () => bar.isVisible() && !showingSettings,
  start: () => ui("autoListen"),
});
barIPC.on("initialized", () => launchVoice.ready("renderer"));
// Keep the window, capture, AX and pointer in the same coordinate space.
const primary = () =>
  screen.getAllDisplays().find((d) => d.id === displayId) ||
  screen.getPrimaryDisplay();
const apiKey = () => readKey(provider(), config, safeStorage);
const guard = new Guard({
  access: platformAccess(),
  owner: () => glass?.frontmost?.() ?? null,
  bounds: () => {
    if (
      driver.hypr ||
      (mac && !systemPreferences.isTrustedAccessibilityClient(false))
    )
      return null;
    const display = primary();
    if (mac) return display.bounds;
    if (linux && display.scaleFactor !== 1) return null;
    return linux
      ? display.bounds
      : screen.dipToScreenRect(null, display.bounds);
  },
  showLabel: mark,
  read: () => media("frame"),
  patchMatches,
});
const permissionState = () =>
  permissions(process.platform, systemPreferences, driver.hypr);
barIPC.handle("pointerMode", (_, mode) => {
  if (mode !== pointerMode(mode)) throw Error("Unknown pointer tolerance.");
  const next = { ...config, pointerMode: mode };
  writePreferences(configPath, next);
  config = next;
});
function settings() {
  return {
    version: app.getVersion(),
    packaged: app.isPackaged,
    provider: provider(),
    locale,
    fallbackProvider: availableKey(config) || "gemini",
    defaults,
    models: modelSettings(config),
    liveModels,
    credentials: credentials(config),
    customBaseUrl: config.customBaseUrl || "",
    language: languageCode(config.language),
    languages: languageCatalog(),
    preferences: config.preferences || "",
    actionSpeed: actionSpeed(config),
    glass: !!glass,
    displayId: primary().id,
    displays: screen.getAllDisplays().map(({ id, label, size }, i) => ({
      id,
      name: label || "Display " + (i + 1),
      size,
    })),
    shareControls: config.shareControls === true,
    pointerMode: pointerMode(config.pointerMode),
    speed: config.speed || "",
    shortcut,
    autoListen: !!config.autoListen,
    localVoice: !!config.localVoice,
    onboarded: !!config.onboarded,
    platform: process.platform,
    hypr: !!driver.hypr,
    permissions: permissionState(),
  };
}
barIPC.handle("gatewayModels", async (_, id) => {
  const [models, speech] = await Promise.all([
    id === "vercel" ? gatewayModels().catch(() => []) : [],
    ready("whisper").then(
      () => true,
      () => false,
    ),
  ]);
  return { models, speech };
});
let routerList;
barIPC.handle("routerModels", async () => {
  routerList = await catalog();
  return routerList;
});
const openMicrophone = () =>
  shell.openExternal(
    "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone",
  );
barIPC.handle("permissions", async (_, action) => {
  if (action === "input" && mac) {
    systemPreferences.isTrustedAccessibilityClient(true);
    if (!systemPreferences.isTrustedAccessibilityClient(false))
      shell.openExternal(
        "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility",
      );
  }
  if (action === "screen" && mac)
    shell.openExternal(
      "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture",
    );
  if (action === "mic" && mac)
    await requestMicrophone(systemPreferences, openMicrophone);
  if (action === "mic" && process.platform === "win32")
    shell.openExternal("ms-settings:privacy-microphone");

  return permissionState();
});
barIPC.handle("testScreen", async () => {
  if (driver.hypr) {
    const output = await driver.monitor();
    if (!(await driver.screenshot(output.name)).length)
      throw Error("No screen image from grim.");
    return true;
  }
  return false;
});
let layout = new BarBounds();
let showingSettings = false;
function position(height) {
  bar.setBounds(
    layout.place(
      primary().workArea,
      null,
      height,
      showingSettings,
      compactVoice,
    ),
  );
}
function show() {
  if (!bar || bar.isDestroyed()) return;
  if (visibility) visibility.parked = false;
  if (!bar.isFocused()) previous = driver.active?.();
  bar.show();
  bar.focus();
  ui("focus");
}
async function release() {
  if (!bar || bar.isDestroyed() || !bar.isFocused()) return;
  if (driver.hypr) {
    await driver.release();
    return;
  }
  if (linux) {
    bar.hide();
    bar.showInactive();
    return;
  }
  bar.blur();
  if (previous) driver.focus?.(previous);
}
const hardStop = "CommandOrControl+Shift+.";
const speakKey = "CommandOrControl+D";
function releaseStopKeys() {
  if (globalShortcut.isRegistered("Escape"))
    globalShortcut.unregister("Escape");
  if (globalShortcut.isRegistered(hardStop))
    globalShortcut.unregister(hardStop);
  if (globalShortcut.isRegistered(speakKey))
    globalShortcut.unregister(speakKey);
  escapeTime = 0;
}
function watchEscape() {
  if (voice && !globalShortcut.isRegistered(speakKey))
    globalShortcut.register(speakKey, () => {
      if (voice) ui("voiceMode");
    });
  if (!globalShortcut.isRegistered(hardStop))
    globalShortcut.register(hardStop, () => stop());
  if (!globalShortcut.isRegistered("Escape"))
    globalShortcut.register("Escape", () => {
      if (bar.isFocused()) {
        ui("escape");
        return;
      }
      const now = Date.now();
      if (now - escapeTime < 1000) {
        stop();
        return;
      }
      escapeTime = now;
      clearTimeout(escapeTimer);
      escapeTimer = setTimeout(() => {
        escapeTime = 0;
      }, 1000);
    });
}
function hide() {
  stop();
  if (bar && !bar.isDestroyed()) bar.hide();
}
function toggle() {
  if (bar.isVisible() && !showingSettings) hide();
  else if (showingSettings && bar.isVisible()) ui("back");
  else show();
}
function showSettings() {
  show();
  ui("settings");
}
function cancel() {
  guard.reset();
  disarm();
  epoch++;
  for (const pending of requests.values()) pending(null, "Cancelled");
  ui("cancel");
  clearOverlay();
}
function stop(message = "") {
  launchVoice.cancel();
  shortcuts.reset();
  clearTimeout(idleTimer);
  clearTimeout(escapeTimer);
  cancel();
  live?.close();
  live = null;
  voice = busy = false;
  visibility?.restore();
  tray?.setToolTip("Opensky");
  releaseStopKeys();
  ui("reset");
  status(message);
}
function listeningTip() {
  return liveModels[provider()] || provider() === "minicpm"
    ? tr("Opensky · Sharing screen and microphone")
    : tr("Opensky · Listening");
}
function finish(message) {
  if (guard.unverified)
    message = tr("No visible change. Check the result before continuing.");
  guard.reset();
  visibility?.restore();
  tray?.setToolTip(voice ? listeningTip() : "Opensky");
  disarm();
  busy = false;
  status(message);
  ui("busy", false);
  if (!voice) {
    releaseStopKeys();
    ui("release");
    clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      live?.close();
      live = null;
    }, 90000);
  }
}
// Only monitor physical input while a model is deciding what to do.
const cursor = () =>
  driver.hypr ? driver.cursor() : screen.getCursorScreenPoint();
let monitor;
function disarm() {
  clearInterval(monitor);
  monitor = null;
}
function arm() {
  disarm();
  const moved = watchMovement(config.pointerMode);
  const startKeys = driver.keyCount?.();
  let reading = false;
  const id = (monitor = setInterval(
    async () => {
      if (reading) return;
      reading = true;
      let current;
      try {
        current = await cursor();
      } catch (e) {
        if (id === monitor) stop(e.message);
        return;
      } finally {
        reading = false;
      }
      if (id !== monitor) return;
      if (bar.isDestroyed()) return disarm();
      if (
        moved(current) ||
        driver.typing() ||
        bar.isFocused() ||
        (startKeys != null && driver.keyCount() !== startKeys)
      ) {
        live?.interrupt();
        finish(tr("Paused · You took control"));
      }
    },
    driver.hypr ? 140 : 45,
  ));
}
let requestId = 0;
const requests = new Map();
barIPC.on("result", (_, id, value, error) => requests.get(id)?.(value, error));
async function media(kind, arg) {
  if (mac && systemPreferences.getMediaAccessStatus("screen") === "denied")
    throw Error(tr("Allow screen access in Settings to use the display."));
  if (driver.hypr && kind !== "record") {
    const output = await driver.monitor();
    let img = nativeImage.createFromBuffer(
      await driver.screenshot(output.name),
    );
    if (img.isEmpty()) throw Error("No screen image from grim.");
    const { width, height } = img.getSize();
    if (kind === "crop") {
      const x = Math.floor((width * arg.x) / 1000),
        y = Math.floor((height * arg.y) / 1000);
      return img
        .crop({
          x,
          y,
          width: Math.max(1, Math.floor((width * arg.w) / 1000)),
          height: Math.max(1, Math.floor((height * arg.h) / 1000)),
        })
        .toDataURL();
    }
    if (Math.max(width, height) > 1440)
      img = img.resize(width >= height ? { width: 1440 } : { height: 1440 });
    return "data:image/jpeg;base64," + img.toJPEG(78).toString("base64");
  }
  return new Promise((resolve, reject) => {
    const id = ++requestId;
    const timer = setTimeout(
      () => requests.get(id)?.(null, "Screen capture timed out."),
      25000,
    );
    requests.set(id, (value, error) => {
      clearTimeout(timer);
      requests.delete(id);
      if (error) reject(Error(error));
      else resolve(value);
    });
    ui("media", { id, kind, arg });
  });
}
function ignoreOverlay() {
  if (!overlay || overlay.isDestroyed()) return;
  overlay.setIgnoreMouseEvents(true, linux ? {} : { forward: true });
}
function clearOverlay() {
  clearTimeout(clearMarks);
  if (!overlay || overlay.isDestroyed()) return;
  ignoreOverlay();
  overlay.hide();
  overlay.webContents.send("clear");
}
ipcMain.on("markHover", (event, active) => {
  if (!ownsFrame(overlay, event) || !overlay.isVisible()) return;
  if (active === true) overlay.setIgnoreMouseEvents(false);
  else ignoreOverlay();
});
ipcMain.on("markDismiss", (event, empty) => {
  if (!ownsFrame(overlay, event)) return;
  if (empty === true) clearOverlay();
  else ignoreOverlay();
});
function mark(s) {
  if (!overlay || overlay.isDestroyed()) return;
  if (!overlay.isVisible()) overlay.setBounds(primary().bounds);
  overlay.showInactive();
  overlay.webContents.send("mark", s);
  clearTimeout(clearMarks);
  clearMarks = setTimeout(clearOverlay, 15000);
}
async function openProgram(name) {
  if (folders.includes(name)) {
    const error = await shell.openPath(app.getPath(name));
    if (error) throw Error("Could not open the " + name + " folder.");
    return;
  }
  if (linux) return driver.launch(name);
  const target = programs[name][mac ? 0 : 1];
  if (mac) await promisify(execFile)("/usr/bin/open", ["-a", target]);
  else if (target.endsWith(".exe"))
    await new Promise((resolve, reject) => {
      const child = require("node:child_process").spawn(target, [], {
        detached: true,
        stdio: "ignore",
      });
      child.once("error", reject);
      child.once("spawn", () => {
        child.unref();
        resolve();
      });
    });
  else await shell.openExternal(target);
}
let executing;
async function act(steps, localOnly = false) {
  validate(steps);
  if (executing === epoch) throw Error("Paused · Another action is pending.");
  const token = (executing = epoch);
  try {
    return await execute(steps, localOnly);
  } finally {
    if (executing === token) executing = undefined;
  }
}
async function execute(steps, localOnly) {
  disarm();
  if (!localOnly) shortcuts.reset();
  const token = epoch;
  const bounds = driver.hypr ? await driver.monitor() : primary().bounds;
  return executeBatch(steps, {
    localOnly,
    bounds,
    driver,
    guard,
    cursor,
    screen,
    visibility,
    clearOverlay,
    mode: pointerMode(config.pointerMode),
    pace: speeds[actionSpeed(config)],
    active: () => token === epoch,
    focused: () => bar.isFocused(),
    canControl: () =>
      !mac || systemPreferences.isTrustedAccessibilityClient(false),
    status: (text) => status(tr(text)),
    tr,
    mark,
    media,
    openProgram,
    copy: (image) =>
      clipboard.write([new ClipboardItem({ "image/png": image })]),
    record: async (data) => {
      const file = path.join(
        app.getPath("videos"),
        "Opensky-" + Date.now() + ".webm",
      );
      await fs.promises.writeFile(file, Buffer.from(data));
      return localOnly
        ? tr("Saved {file}", { file })
        : "Saved " + path.basename(file);
    },
    press: async (text) => {
      // A model Escape goes to the active app and never eats the Stop key.
      const sendEscape =
        text.trim().toLowerCase() === "escape" &&
        globalShortcut.isRegistered("Escape");
      if (sendEscape) globalShortcut.unregister("Escape");
      try {
        await driver.press(text);
      } finally {
        if (sendEscape && token === epoch && (busy || voice)) watchEscape();
      }
    },
  });
}
function configured() {
  return Boolean(config.provider || availableKey(config));
}
function connect() {
  if (!configured())
    throw Error(
      tr(
        "Choose a connection in Settings and save before sharing your screen.",
      ),
    );
  clearTimeout(idleTimer);
  if (live) return live;
  const mode = provider();
  const key = apiKey();
  if (mode === "vercel" && !key)
    throw Error(tr("Add your Vercel AI Gateway API key in Settings."));
  if (mode === "openrouter" && !key)
    throw Error(tr("Add your OpenRouter API key in Settings."));
  if (mode === "api" && !key)
    throw Error(
      tr("Add an OpenAI API key in Settings for voice and screen requests."),
    );
  const Client = {
    chatgpt: Subscription,
    api: Live,
    gemini: Gemini,
    routerlive: Gemini,
    ollama: LocalVision,
    studio: LocalVision,
    minicpm: MiniCPM,
    openrouter: OpenRouter,
    vercel: Vercel,
    custom: CustomGateway,
  }[mode];
  let settled;
  function prepare() {
    if (!mac && visibility.park()) {
      tray.setToolTip(voice ? listeningTip() : tr("Opensky · Working"));
      settled = delay(55);
    }
  }
  return (live = new Client(key, {
    prepare,
    provider: mode,
    model: modelSettings(config)[mode],
    ...(mode === "custom" ? { baseUrl: config.customBaseUrl } : {}),
    speed: config.speed,
    selected: (model) => ui("model", model),
    audioEnabled: !!config.routerAudio,
    localVoice: mode === "chatgpt" && !!config.localVoice,
    language: languageCode(config.language),
    preferences: [languageInstructions(config.language), config.preferences]
      .filter(Boolean)
      .join("\n"),
    cancel,
    shortcuts,
    observe: (frame, share = true) =>
      guard.observe(frame, share && config.shareControls === true),
    point: (text) => guard.point(text, config.language),
    act: (steps, localOnly) =>
      act(steps, !!localOnly && !steps.some((s) => requiresSnapshot(s))),
    done: finish,
    preview: () => visibility?.restore(),
    error: (message) => {
      stop(message);
      if (
        mode === "chatgpt" &&
        /Sign in with ChatGPT|available ChatGPT vision model|Codex CLI/.test(
          message,
        )
      )
        ui("reconnect");
    },
    status: (text) => {
      busy = true;
      ui("busy", true);
      watchEscape();
      status(text);
    },
    frame: async (background = false) => {
      const token = epoch;
      // Keep the sharing indicator and Stop button visible between commands.
      if (background !== true) prepare();
      await settled;
      if (token !== epoch) return "";
      const frame =
        (background !== true && guard.takeFrame()) || (await media("frame"));
      return token === epoch ? frame : "";
    },
    arm,
  }));
}
barIPC.handle("settings", settings);
barIPC.handle("localModels", (_, id) => discover(id));
barIPC.handle("localSetup", () => localSetup());
barIPC.handle("speechReady", () =>
  ready("whisper").then(
    () => true,
    () => false,
  ),
);
barIPC.handle("getKey", (_, id) => {
  if (id === "vercel")
    return shell.openExternal(
      "https://vercel.com/d?to=%2F%5Bteam%5D%2F%7E%2Fai-gateway%2Fapi-keys&title=AI+Gateway+API+Keys",
    );
  if (id === "gemini")
    return shell.openExternal("https://aistudio.google.com/apikey");
  if (id === "routerlive" || id === "openrouter")
    return shell.openExternal("https://openrouter.ai/settings/keys");
  if (id === "api")
    return shell.openExternal("https://platform.openai.com/api-keys");
});
barIPC.handle("save", (_, prefs) => {
  const next = saveConfig(config, prefs, safeStorage);
  if (prefs.provider === "openrouter") {
    const entry = routerList?.find((m) => m.id === prefs.model);
    next.routerAudio = entry?.audio ?? prefs.model === defaults.openrouter;
    if (!next.routerAudio) next.autoListen = false;
  }
  const nextDisplay = screen
    .getAllDisplays()
    .find((d) => d.id === prefs.displayId);
  if (nextDisplay) next.displayId = nextDisplay.id;
  if (prefs.shortcut && prefs.shortcut !== shortcut) {
    next.shortcut = prefs.shortcut;
    binding.change(prefs.shortcut, () => writePreferences(configPath, next));
    shortcut = binding.active;
  } else writePreferences(configPath, next);
  config = next;
  stop();
  if (nextDisplay && nextDisplay.id !== displayId) {
    displayId = nextDisplay.id;
    position(bar.getBounds().height);
  }
  return settings();
});
barIPC.on("resize", (event, height, settings, voiceOnly, surfaces) => {
  if (
    !bar ||
    bar.isDestroyed() ||
    event.sender !== bar.webContents ||
    !Number.isFinite(height) ||
    typeof settings !== "boolean"
  )
    return;
  showingSettings = settings;
  compactVoice = voiceOnly === true;
  const bounds = bar.getBounds();
  const next = layout.place(
    primary().workArea,
    bounds,
    height,
    settings,
    compactVoice,
  );
  if (Object.keys(next).some((key) => next[key] !== bounds[key]))
    bar.setBounds(next);
  if (glass && !glass(surfaces)) {
    glass = null;
    ui("portable");
  }
});
barIPC.on("drag", (event, phase) => {
  if (event.sender !== bar?.webContents || showingSettings || bar.isDestroyed())
    return;
  const point = screen.getCursorScreenPoint();
  if (phase === "cancel") {
    layout.dragging = null;
    return;
  }
  if (phase === "begin") layout.begin(bar.getBounds(), point);
  else if (phase === "move") {
    const next = layout.move(point);
    if (next) bar.setPosition(next.x, next.y);
  } else if (phase === "end" && layout.dragging) {
    const current = bar.getBounds();
    const display = screen.getDisplayMatching(current);
    if (display.id !== displayId && (busy || voice)) stop();
    displayId = display.id;
    const anchor = layout.snap(display.workArea, current);
    const nextBounds = layout.place(
      display.workArea,
      null,
      current.height,
      false,
      compactVoice,
    );
    bar.setBounds(
      nextBounds,
      mac && !systemPreferences.getAnimationSettings().prefersReducedMotion,
    );
    try {
      const next = { ...config, anchor, displayId };
      writePreferences(configPath, next);
      config = next;
    } catch {
      status(tr("Could not save the panel position."));
    }
  }
});
barIPC.on("stop", () => stop());
barIPC.on("hide", hide);
barIPC.on("mute", () => {
  if (!voice) return;
  const client = live;
  live = null;
  muteSession(client);
  stop();
  ui("muted");
});
barIPC.on("audio", (_, bytes) => {
  if (voice && bytes instanceof ArrayBuffer && bytes.byteLength <= 8192)
    live?.audio(bytes);
});
barIPC.handle("voice", async (_, automatic = false) => {
  const requested = epoch;
  const localSpeech =
    ["studio", "ollama", "vercel", "custom"].includes(provider()) ||
    (provider() === "chatgpt" && config.localVoice);
  if (localSpeech && !whisperLanguage(config.language))
    throw Error(
      "Whisper cannot transcribe this language. Use text or change your connection or language.",
    );
  if (provider() === "api" && !apiKey())
    throw Error("Add an OpenAI API key in Settings first.");
  if (
    automatic &&
    (!bar.isVisible() ||
      (mac &&
        systemPreferences.getMediaAccessStatus("microphone") !== "granted"))
  )
    return;
  // A voice attempt always probes the service afresh. Do not ask macOS
  // for a microphone when a necessary local recognizer is unavailable.
  if (localSpeech) {
    await ready("whisper").catch(() => {
      throw Error(tr("Start local Whisper, then try the microphone again."));
    });
  }
  if (requested !== epoch) return;
  if (mac) await requestMicrophone(systemPreferences, null);
  if (requested !== epoch) return;
  let client;
  try {
    client = connect();
  } catch (e) {
    if (provider() === "chatgpt") ui("reconnect");
    throw e;
  }
  if (requested !== epoch) return;
  if (client.voiceReady && (!localSpeech || provider() === "chatgpt")) {
    watchEscape();
    ui("busy", true);
    status(
      provider() === "chatgpt" && !config.localVoice
        ? tr("Connecting to ChatGPT…")
        : liveModels[provider()]
          ? tr("Connecting to Gemini Live…")
          : provider() === "openrouter"
            ? tr("Preparing OpenRouter…")
            : provider() === "minicpm"
              ? tr("Loading MiniCPM Live…")
              : tr("Checking local Whisper…"),
    );
    await client.voiceReady();
  }
  if (requested !== epoch) return;
  await release();
  if (requested !== epoch) return;
  voice = true;
  ui("busy", false);
  tray.setToolTip(listeningTip());
  watchEscape();
  status(tr("Listening…"));
  return {
    capture:
      !driver.hypr && (!!liveModels[provider()] || provider() === "minicpm"),
    rate: client.rate || 24000,
  };
});
// Prepare the local CLI during typing. No microphone, frames or prompt are sent.
barIPC.on("warm", () => {
  if (!configured() || provider() !== "chatgpt" || live || busy || voice)
    return;
  try {
    const candidate = connect();
    const report = candidate.error;
    candidate.error = (message) => {
      if (busy || voice) report(message);
      else if (live === candidate) {
        live = null;
        if (
          /Sign in with ChatGPT|available ChatGPT vision model|Codex CLI/.test(
            message,
          )
        )
          ui("reconnect");
      }
    };
    idleTimer = setTimeout(() => {
      if (live === candidate) {
        candidate.close();
        live = null;
      }
    }, 90000);
  } catch (e) {
    if (/Codex CLI/.test(e.message)) ui("reconnect");
  }
});
barIPC.on("command", async (_, input) => {
  if (typeof input !== "string" || !input.trim()) return;
  if (Buffer.byteLength(input) > 8192) return ui("tooLong", input);
  const step = shortcuts.match(input, config.language);
  const target = !step && pointTarget(input, config.language);
  if (!step && !configured() && !target) {
    ui("setup", input);
    return;
  }
  if (live) live.interrupt();
  else cancel();
  watchEscape();
  clearTimeout(idleTimer);
  const token = epoch;
  busy = true;
  ui("busy", true);
  try {
    await release();
    if (token !== epoch) return;

    if (step) {
      if (!["label", "record"].includes(step.action)) await delay(35);
      if (token !== epoch) return;
      const result = await act([step], true);
      if (token === epoch) {
        shortcuts.completed(step);
        finish(result || tr("Done"));
      }
    } else {
      if (target) {
        arm();
        status(tr("Looking…"));
      }
      if (await guard.point(input, config.language)) {
        if (token === epoch) finish(tr("Marked"));
        return;
      }
      if (token !== epoch) return;
      if (!configured()) {
        finish(tr("Couldn’t match a control in the active window."));
        ui("setup", input);
        return;
      }
      const client = connect();
      const request = client.ask(input);
      // Realtime starts its own epoch synchronously inside ask().
      const requestEpoch = epoch;
      await request.catch((e) => {
        if (requestEpoch === epoch) client.fail(e.message);
      });
    }
  } catch (e) {
    if (token === epoch) stop(e.message);
  }
});
function createMenus() {
  const settingsItem = {
    label: tr("Settings…"),
    accelerator: "CommandOrControl+,",
    click: showSettings,
  };
  const stopItem = { label: tr("Stop Opensky"), click: () => stop() };
  const items = [
    {
      label: "Opensky",
      submenu: [
        { role: "about" },
        { type: "separator" },
        settingsItem,
        { type: "separator" },
        ...(mac
          ? [
              { role: "services" },
              { type: "separator" },
              { role: "hideOthers" },
              { role: "unhide" },
            ]
          : []),
        { role: "quit" },
      ],
    },
    { role: "editMenu" },
    {
      label: "View",
      submenu: [
        { label: tr("Show Opensky"), click: show },
        { label: tr("Hide Opensky"), click: hide },
      ],
    },
    {
      label: "Session",
      submenu: [
        { label: tr("Stop Opensky and Hide Composer"), click: hide },
        {
          label: tr("Stop Voice"),
          click: () => {
            if (voice) stop();
          },
        },
        stopItem,
      ],
    },
    { role: "windowMenu" },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(items));
  if (mac)
    app.dock?.setMenu(
      Menu.buildFromTemplate([
        { label: tr("Show Opensky"), click: show },
        settingsItem,
        stopItem,
      ]),
    );
}
function windowFor(file, options) {
  const win = new BrowserWindow({
    frame: false,
    transparent: true,
    resizable: false,
    hasShadow: false,
    show: false,
    alwaysOnTop: true,
    skipTaskbar: true,
    webPreferences: {
      preload: path.join(
        __dirname,
        file === "overlay" ? "overlay-preload.js" : "preload.js",
      ),
      sandbox: true,
      contextIsolation: true,
      backgroundThrottling: false,
    },
    ...options,
  });
  if (mac) win.setContentProtection(true);
  win.setAlwaysOnTop(true, "floating");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  win.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  win.webContents.on("will-navigate", (e) => e.preventDefault());
  win.loadFile(path.join(__dirname, file + ".html"));
  return win;
}
function cleanup() {
  guard.reset();
  epoch++;
  disarm();
  stopActiveWatch?.();
  stopActiveWatch = null;
  clearTimeout(idleTimer);
  clearTimeout(escapeTimer);
  clearTimeout(clearMarks);
  live?.close();
  live = null;
  auth?.close();
  auth = null;
}
if (!app.requestSingleInstanceLock() || process.argv.includes("--stop"))
  app.quit();
else
  app.whenReady().then(() => {
    locale = language(app.getPreferredSystemLanguages()[0] || app.getLocale());
    configPath = path.join(app.getPath("userData"), "preferences.json");
    if (fs.existsSync(configPath)) {
      try {
        const saved = JSON.parse(fs.readFileSync(configPath, "utf8"));
        if (saved && typeof saved === "object") config = saved;
      } catch {
        console.warn("Could not read preferences. Using defaults.");
      }
    }
    session.defaultSession.setDisplayMediaRequestHandler(
      async (req, callback) => {
        if (req.frame !== bar.webContents.mainFrame) return callback({});
        try {
          const sources = await desktopCapturer.getSources({
            types: ["screen"],
            thumbnailSize: { width: 0, height: 0 },
          });
          const video =
            sources.find((s) => s.display_id === String(primary().id)) ||
            (sources.length === 1 ? sources[0] : null);
          callback(video ? { video } : {});
        } catch {
          callback({});
        }
      },
    );
    layout = new BarBounds(config.anchor);
    displayId =
      screen.getAllDisplays().find((d) => d.id === config.displayId)?.id ||
      screen.getPrimaryDisplay().id;
    overlay = windowFor("overlay", { focusable: false, ...primary().bounds });
    ignoreOverlay();
    bar = windowFor("bar", {
      ...compact,
      ...(mac ? { type: "panel" } : {}),
    });
    visibility = new Visibility(bar);
    glass = makeGlass(bar, app.isPackaged);
    bar.webContents.on("context-menu", (_, params) => {
      if (
        params.isEditable &&
        showingSettings &&
        params.inputFieldType === "password"
      )
        return;
      Menu.buildFromTemplate([
        ...(params.isEditable
          ? [
              { role: "cut" },
              { role: "copy" },
              { role: "paste" },
              { role: "selectAll" },
              { type: "separator" },
            ]
          : []),
        {
          label: tr("Settings…"),
          click: showSettings,
          accelerator: "CommandOrControl+,",
        },
        { label: tr("Stop"), click: () => stop(), enabled: voice || busy },
        { label: tr("Hide Opensky"), click: hide },
      ]).popup({ window: bar });
    });
    position(compact.height);
    if (process.platform === "win32")
      stopActiveWatch = watchActiveWindow(bar, () => {
        previous = driver.active();
      });
    binding = new ShortcutBinding(globalShortcut, toggle);
    shortcut = binding.start(config.shortcut);
    createMenus();
    tray = new Tray(
      nativeImage
        .createFromPath(path.join(__dirname, "../assets/tray.png"))
        .resize({ width: 18, height: 18 }),
    );
    tray.setToolTip("Opensky");
    tray.setContextMenu(
      Menu.buildFromTemplate([
        { label: tr("Show Opensky"), click: show },
        { label: tr("Settings…"), click: showSettings },
        { label: tr("Stop"), click: () => stop() },
        { type: "separator" },
        { label: tr("Quit Opensky"), click: () => app.quit() },
      ]),
    );
    tray.on("click", show);
    app.on("activate", show);
    app.on("second-instance", (_, argv) => {
      if (argv.includes("--stop")) {
        stop();
        if (!bar.isDestroyed()) bar.hide();
      } else show();
    });
    const displayChanged = () => {
      if (bar.isDestroyed()) return;
      if (busy || voice) stop(tr("Display changed. Ask again."));
      displayId = primary().id;
      position(bar.getBounds().height);
    };
    screen.on("display-metrics-changed", displayChanged);
    screen.on("display-removed", displayChanged);
    bar.webContents.on("render-process-gone", () => {
      stop();
      if (!bar.isDestroyed()) bar.reload();
    });
    bar.once("ready-to-show", () => {
      show();
      launchVoice.ready("window");
    });
    bar.on("closed", () => {
      cleanup();
      app.quit();
    });
  });
app.on("will-quit", () => {
  cleanup();
  globalShortcut.unregisterAll();
});
