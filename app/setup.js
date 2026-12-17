const names = {
  chatgpt: "ChatGPT",
  api: "OpenAI",
  gemini: "Google Gemini",
  routerlive: "OpenRouter",
  openrouter: "OpenRouter",
  vercel: "Vercel AI Gateway",
  custom: "OpenAI-compatible API",
  ollama: "Ollama",
  studio: "MonstarX Studio",
  minicpm: "Local live",
};
const descriptions = {
  chatgpt:
    "Uses your Codex sign-in and ChatGPT plan limits. Selected screen images and voice clips go to ChatGPT.",
  api: "OpenAI bills Realtime separately from ChatGPT. While listening, audio streams to OpenAI along with selected screen images.",
  gemini:
    "While listening, Google receives mic audio and your selected screen at up to 1 frame/sec, even during silence. Free-tier data may be used to improve Google products.",
  routerlive:
    "While listening, OpenRouter and Google receive mic audio and your selected screen at up to 1 frame/sec, even during silence. Uses your OpenRouter key and credits. Realtime is in alpha.",
  vercel:
    "Gemini 4 Neon Fast uses Vercel’s higher-priced Fast tier. Vercel and the model provider receive prompts and screenshots on demand. Voice uses local Whisper.",
  custom:
    "Choose a model that accepts images and tool calls. Your server receives prompts and screenshots on demand. Whisper keeps microphone audio on this computer.",
  openrouter:
    "OpenRouter bills your API account. Your prompts, screen images and voice clips may go to third-party model providers.",
  ollama:
    "Choose a local vision model. Turn off Ollama cloud features. Whisper runs on this computer for voice commands.",
  studio:
    "Load a vision model in MonstarX Studio, then refresh. Whisper handles spoken commands locally. No API key needed.",
  minicpm:
    "While listening, MiniCPM receives your mic and a screen image every second, even in silence. It writes temporary files on this computer. Replies are read-only. Type built-in commands to act.",
};
const localProviders = ["studio", "minicpm", "ollama"];
let localSpeech = false;
let prefs,
  page,
  generation = 0,
  choices = [],
  remove = false,
  first = false,
  checking = false;
const tested = new Set();
const selected = () => $("provider").value;
const modelId = () =>
  $("model").hidden ? $("modelList").value : $("model").value.trim();
const chatWhisper = () => selected() === "chatgpt" && $("localVoice").checked;
const usesWhisper = () =>
  chatWhisper() ||
  ["studio", "ollama", "vercel", "custom"].includes(selected());
const languageEntry = () =>
  prefs.languages.find(({ id }) => id === $("language").value);
const speechBlocked = () => usesWhisper() && languageEntry()?.whisper === false;
const canSpeak = () => {
  if (speechBlocked()) return false;
  if (usesWhisper()) {
    if (!localSpeech) return false;
    return !chatWhisper() || choices.some((m) => m.id === modelId());
  }
  return (
    selected() === "api" || choices.some((m) => m.id === modelId() && m.audio)
  );
};

let languageNames;
function loadLanguages() {
  languageNames = uiLanguage.startsWith("zh-")
    ? new Intl.DisplayNames(uiLanguage, { type: "language", fallback: "none" })
    : null;
  $("language").replaceChildren(
    new Option(tr("Automatic · Match my request"), "auto"),
    ...prefs.languages.map(({ id, label, native }) => {
      const name = languageNames?.of(id) || label;
      const text = !native || name === native ? name : name + " · " + native;
      return new Option(text, id);
    }),
  );
  $("language").value = prefs.language;
}

function updateLanguage() {
  const entry = languageEntry();
  $("languageHint").hidden = !entry && !usesWhisper();
  $("languageHint").textContent =
    selected() === "minicpm"
      ? tr(
          "MiniCPM handles spoken language itself. This setting applies to built-in text commands.",
        )
      : speechBlocked()
        ? tr(
            "Text only. Whisper can’t transcribe {language}. To speak, choose a connection that supports it.",
            { language: languageNames?.of(entry.id) || entry.label },
          )
        : usesWhisper()
          ? tr(
              "Use multilingual Whisper for speech. Older base.en installs only recognize English.",
            )
          : tr(
              "Applies to commands and replies. Voice support depends on the model.",
            );
  const examples = $("languageExamples");
  examples.hidden = !entry?.examples;
  examples.replaceChildren();
  if (entry?.examples) {
    examples.append(tr("Try "));
    for (const text of entry.examples.slice(0, 2)) {
      const example = document.createElement("bdi");
      example.lang = entry.id;
      example.textContent = "“" + text + "”";
      if (examples.childElementCount) examples.append(tr(" or "));
      examples.append(example);
    }
  }
}
const message = (e) =>
  e.message.replace(/^Error invoking remote method '[^']+': Error: /, "");
function warning(text = "") {
  $("setupError").hidden = !text;
  $("setupError").textContent = text;
  if (text) $("setupError").scrollIntoView({ block: "nearest" });
}
function displayModel(provider, id) {
  const description =
    tr(names[provider]) + " · " + (id || tr("Automatic model"));
  input.setAttribute("aria-description", description);
  $("subtitle").textContent = description;
}
function buttons() {
  const next = first && page !== "Permissions";
  $("save").textContent = next
    ? tr("Continue")
    : first && canSpeak()
      ? tr("Start listening")
      : tr("Save changes");
  $("secondary").textContent = next
    ? tr("Skip for now")
    : first && canSpeak()
      ? tr("Use text only")
      : tr("Cancel");
  $("save").disabled =
    checking ||
    (!choices.length &&
      ["chatgpt", "openrouter", "vercel", "studio", "minicpm"].includes(
        selected(),
      ));
  $("secondary").disabled = checking;
}
function tabs(name) {
  page = name;
  $("guidePage").hidden = name !== "Guide";
  if (name !== "Options") cancelRecording();
  $("settingsTabs").hidden = $("settingsActions").hidden = name === "Guide";
  for (const tab of ["Connection", "Permissions", "Options"]) {
    $(
      tab === "Connection"
        ? "connectionPage"
        : tab === "Permissions"
          ? "permissionPage"
          : "optionsPage",
    ).hidden = name !== tab;
    $("tab" + tab).setAttribute("aria-pressed", String(name === tab));
  }
  $("pages").scrollTop = 0;
  warning();
  buttons();
  if (page === "Permissions") refreshPermissions();
  if (page === "Connection") $("pages").scrollTop = 0;
}
for (const tab of ["Connection", "Permissions", "Options"])
  $("tab" + tab).onclick = () => tabs(tab);
function capabilities() {
  const tiers =
    selected() === "chatgpt" && choices.find((m) => m.id === modelId())?.tiers;
  $("speedOptions").hidden = !tiers?.length;
  $("speed").replaceChildren(
    new Option(tr("Use Codex settings"), ""),
    ...(tiers || []).map((t) => new Option(t.name, t.id)),
  );
  if (tiers && tiers.some((t) => t.id === prefs.speed))
    $("speed").value = prefs.speed;
  refreshVoice();
}
let customRoot = "";
function updateCustomRoot() {
  const cred = prefs.credentials.custom;
  let root = "";
  let hint = tr("Use HTTPS or a local server. Opensky adds /chat/completions.");
  try {
    root = normalizeBaseUrl($("baseUrl").value);
  } catch (error) {
    if ($("baseUrl").value.trim()) hint = tr(error.message);
  }
  // Never carry a freshly typed key across a change of destination either.
  if (customRoot !== root) $("key").value = "";
  customRoot = root;
  const changed = !!prefs.customBaseUrl && root !== prefs.customBaseUrl;
  const fromEnv = !!root && root === cred.envBaseUrl;
  const saved = cred.saved && !changed && !remove;
  if (changed && root)
    hint = tr(
      "Saving a new URL clears the previous key and turns off automatic listening.",
    );
  $("baseHint").textContent = hint;
  $("key").disabled = !root || fromEnv;
  $("key").placeholder = fromEnv
    ? tr("Using {variable}", { variable: "OPENSKY_CUSTOM_API_KEY" })
    : saved
      ? tr("Saved in your key store")
      : remove
        ? tr("Key will be removed on save")
        : tr("Leave blank if no key is required");
  $("remove").hidden = !saved || fromEnv;
  $("autoListen").disabled = changed;
  if (changed) $("autoListen").checked = false;
}
$("baseUrl").oninput = () => {
  warning();
  updateCustomRoot();
  refreshVoice();
};
function refreshVoice() {
  updateLanguage();
  const live = prefs.liveModels[selected()] || selected() === "minicpm";
  $("capability").textContent = live
    ? tr("Live audio + video")
    : canSpeak()
      ? tr("Voice + screen")
      : tr("Text + screen");
  $("voiceOptions").hidden = !canSpeak();
  $("micDetail").textContent = canSpeak()
    ? tr("Allow voice commands. Optional for typing.")
    : tr(
        "You can check access now. Choose a voice model or enable local speech to listen.",
      );
  $("voiceNote").textContent = $("autoListen").disabled
    ? tr(
        "Save the new API URL first. You can then turn on automatic listening here.",
      )
    : selected() === "minicpm"
      ? tr(
          "Starts streaming mic audio and screen images to the local MiniCPM server when Opensky opens.",
        )
      : usesWhisper()
        ? tr(
            "Starts the microphone on launch. Whisper transcribes speech locally. Your selected vision model gets text and screen images as needed.",
          )
        : live
          ? tr(
              "Opening Opensky will stream your mic and selected screen to {provider} until you stop. API charges may apply.",
              {
                provider:
                  selected() === "gemini"
                    ? "Google"
                    : tr("OpenRouter and Google"),
              },
            )
          : selected() === "api"
            ? tr(
                "Starts streaming microphone audio to OpenAI when Opensky opens.",
              )
            : tr(
                "Starts the microphone when Opensky opens. Spoken commands and screen images go to {provider}.",
                { provider: names[selected()] },
              );
  buttons();
}
function populate(list, custom = false, saved = prefs.models[selected()]) {
  choices = list;
  const menu = $("modelList");
  const manual = selected() === "custom";
  $("modelLabel").htmlFor = manual ? "model" : "modelList";
  menu.replaceChildren(
    ...list.map(
      (m) =>
        new Option(
          m.id +
            (m.audio && (!usesWhisper() || chatWhisper())
              ? tr(" · Voice")
              : ""),
          m.id,
        ),
    ),
  );
  if (custom) menu.add(new Option(tr("Custom model…"), "custom"));
  menu.hidden = manual;
  if (list.some((m) => m.id === saved)) menu.value = saved;
  else if (
    custom &&
    saved &&
    (selected() !== "ollama" || !list.length || saved !== prefs.models.ollama)
  )
    menu.value = "custom";
  $("model").value = saved || "";
  $("model").hidden = !manual && menu.value !== "custom";
  capabilities();
}
$("modelList").onchange = () => {
  $("model").hidden = $("modelList").value !== "custom";
  if (!$("model").hidden) $("model").focus();
  capabilities();
};
$("model").oninput = capabilities;
$("language").onchange = refreshVoice;
let speechCheck = 0;
async function checkChatSpeech() {
  const ticket = ++speechCheck;
  const providerTicket = generation;
  localSpeech = false;
  $("localPanel").hidden = !chatWhisper();
  $("notice").textContent = chatWhisper()
    ? tr(
        "Audio stays on this computer. If Whisper stops, you can still type. ChatGPT plan limits apply to model requests.",
      )
    : tr(descriptions.chatgpt);
  refreshVoice();
  if (!chatWhisper()) return;
  $("localState").textContent = tr("Checking local Whisper…");
  const result = await sky
    .invoke("gatewayModels", "chatgpt")
    .catch(() => ({ speech: false }));
  if (ticket !== speechCheck || providerTicket !== generation) return;
  localSpeech = result.speech;
  $("localState").textContent = localSpeech
    ? tr("Whisper ready")
    : tr("Text only · Start Whisper to use voice");
  refreshVoice();
}
$("localVoice").onchange = () => {
  $("autoListen").checked = false;
  return checkChatSpeech();
};
async function loadProvider(login = false, detect = false, refresh = false) {
  const ticket = ++generation;
  $("chooseSetup").disabled = login;
  const id = selected();
  const cred = prefs.credentials[id];
  // Switching providers must never opt someone into sharing their screen on launch.
  if (!refresh)
    $("autoListen").checked =
      prefs.provider === id &&
      prefs.autoListen &&
      (id !== "chatgpt" || chatWhisper() === !!prefs.localVoice);
  $("controlOptions").hidden = id === "minicpm" || prefs.hypr;
  if (!refresh)
    $("shareControls").checked = prefs.provider === id && !!prefs.shareControls;
  $("getKey").hidden = !cred || !!cred.env || id === "custom";
  if (!refresh) {
    remove = false;
    $("key").value = "";
    $("autoListen").disabled = false;
    if (id === "custom") {
      $("baseUrl").value = prefs.customBaseUrl || cred.envBaseUrl;
      updateCustomRoot();
    }
  }
  warning();
  $("customBase").hidden = id !== "custom";
  $("api").hidden = !cred;
  $("plan").hidden = id !== "chatgpt";
  $("chatVoice").hidden = id !== "chatgpt";
  $("localPanel").hidden = !localProviders.includes(id) && !usesWhisper();
  $("localHelp").hidden = true;
  $("localGuide").setAttribute("aria-expanded", "false");
  localSpeech = false;
  $("notice").textContent = tr(descriptions[id]);
  $("fallback").hidden = true;
  $("login").hidden = true;
  $("account").textContent = login
    ? tr("Finish signing in in your browser…")
    : tr("Checking ChatGPT…");
  if (cred)
    $("keyLabel").textContent =
      id === "custom"
        ? tr("API key (optional)")
        : tr("{provider} API key", { provider: names[id] });
  if (cred && id !== "custom" && !refresh) {
    $("key").disabled = !!cred.env;
    $("key").placeholder = cred.env
      ? tr("Using {variable}", { variable: cred.env })
      : cred.saved
        ? tr("Saved in your key store")
        : id === "vercel"
          ? tr("Paste your AI Gateway key")
          : id === "gemini"
            ? tr("Paste your Google AI Studio key")
            : id === "openrouter" || id === "routerlive"
              ? "sk-or-…"
              : "sk-…";
    $("remove").hidden = !cred.saved || !!cred.env;
  }
  if (prefs.liveModels[id]) {
    populate(prefs.liveModels[id].map((id) => ({ id, audio: true })));
    return;
  }
  if (id === "api") {
    populate(
      [
        { id: "gpt-realtime-2.1", audio: true },
        { id: "gpt-realtime-2.1-mini", audio: true },
        { id: "gpt-realtime", audio: true },
      ],
      true,
    );
    return;
  }
  if (id === "vercel" || id === "custom") {
    $("localState").textContent = tr("Checking local Whisper…");
    if (id === "vercel" || !refresh) populate([]);
    if (id === "vercel")
      $("modelList").replaceChildren(
        new Option(tr("Loading vision models…"), ""),
      );
    const result = await sky.invoke("gatewayModels", id);
    if (ticket !== generation) return;
    localSpeech = result.speech;
    $("localState").textContent = localSpeech
      ? tr("Whisper ready")
      : tr("Text only · Start Whisper to use voice");
    if (id === "custom") {
      refreshVoice();
      return;
    }
    if (!result.models.length) {
      warning(
        tr("Couldn’t load the gateway catalog. Check the model ID or refresh."),
      );
    }
    populate(
      result.models.length ? result.models : [{ id: prefs.models.vercel }],
      true,
    );
    return;
  }
  if (localProviders.includes(id)) {
    $("localState").textContent = tr("Checking local services…");
    const keepModel = refresh && id === "ollama";
    if (!keepModel) {
      populate([]);
      $("modelList").replaceChildren(new Option(tr("Looking for models…"), ""));
    }
    const result = await sky.invoke("localModels", id);
    if (ticket !== generation) return;
    localSpeech = result.speech;
    const mini = id === "minicpm";
    const models =
      mini && !result.error ? [prefs.models.minicpm] : result.models;
    $("localState").textContent =
      tr(result.error) ||
      (mini
        ? tr("Live server ready · On this computer")
        : result.speech
          ? tr("Whisper ready")
          : tr("Text only · Start Whisper to use voice"));
    // Read the draft after discovery so edits made during Refresh survive.
    const picked = keepModel && modelId();
    populate(
      models.map((id) => ({ id, audio: mini || localSpeech })),
      id === "ollama",
      picked || undefined,
    );
    if (!models.length && id !== "ollama")
      $("modelList").replaceChildren(new Option(tr("No model connected"), ""));
    return;
  }
  populate([]);
  $("modelList").add(new Option(tr("Checking available models…"), ""));
  if (id === "chatgpt") checkChatSpeech();
  let list = [],
    reason = "";
  try {
    list =
      id === "chatgpt"
        ? await sky.invoke("account", login)
        : await sky.invoke("routerModels");
  } catch (e) {
    reason = tr(message(e));
  }
  if (ticket !== generation) return;
  if (id === "chatgpt") {
    $("chooseSetup").disabled = false;
    if (!list.length && detect) {
      $("provider").value = prefs.fallbackProvider;
      const loading = loadProvider();
      $("fallback").hidden = false;
      $("fallback").textContent = tr(
        "No usable ChatGPT session detected. Enter a key above or select ChatGPT to sign in.",
      );
      await loading;
      return;
    }
    $("account").textContent = list.length
      ? tr("Connected to ChatGPT")
      : reason || tr("Sign in to load your models.");
    $("login").hidden = !!list.length;
    if (!list.length) {
      $("modelList").replaceChildren(new Option(tr("No available models"), ""));
      return;
    }
  }
  if (id === "openrouter" && !list.length) {
    list = [{ id: prefs.defaults.openrouter, audio: true }];
    warning(
      tr("Could not load the OpenRouter catalog. Showing the default model."),
    );
  }
  populate(list);
}
$("rescan").onclick = () =>
  chatWhisper() ? checkChatSpeech() : loadProvider(false, false, true);
$("localGuide").onclick = () => {
  $("localHelp").hidden = !$("localHelp").hidden;
  $("localGuide").setAttribute("aria-expanded", String(!$("localHelp").hidden));
  if (!$("localHelp").hidden)
    $("localHelp").scrollIntoView({ block: "nearest" });
};
$("login").onclick = () => loadProvider(true);
$("getKey").onclick = () =>
  sky.invoke("getKey", selected()).catch((e) => warning(message(e)));
$("provider").onchange = () => loadProvider();
$("remove").onclick = () => {
  remove = true;
  $("key").value = "";
  $("key").placeholder = tr("Key will be removed on save");
  $("remove").hidden = true;
};
function isReady(name, state) {
  // Never let an old successful media test mask a macOS grant that was revoked.
  return state === "ready" || (state === "test" && tested.has(name));
}
async function refreshPermissions() {
  const p = await sky.invoke("permissions");
  prefs.permissions = p;
  $("inputName").textContent =
    prefs.platform === "darwin" ? tr("Accessibility") : tr("Desktop control");
  $("inputDetail").textContent = tr(p.detail);
  $("screenDetail").textContent = tr(
    p.screenDetail || "Read your screen to locate controls.",
  );
  for (const name of ["input", "screen", "mic"]) {
    const ready = isReady(name, p[name]);
    const button = $(name + "Perm");
    button.disabled = ready || checking || p[name] === "restricted";
    button.textContent = ready
      ? tr("✓ Ready")
      : p[name] === "settings"
        ? tr("Settings ↗")
        : p[name] === "restricted"
          ? tr("Restricted")
          : p[name] === "help"
            ? tr("Setup ↗")
            : p[name] === "allow"
              ? tr("Allow ↗")
              : tr("Test");
  }
}
async function checkPermission(name) {
  if (prefs.permissions[name] === "help") {
    await sky.invoke("permissions", "help");
    return;
  }
  if (name === "mic" && prefs.platform === "darwin") {
    await sky.invoke("permissions", "mic");
    return;
  }
  if (name === "input") {
    await sky.invoke("permissions", "input");
    return;
  }
  try {
    if (name === "screen" && (await sky.invoke("testScreen"))) {
      tested.add(name);
      return;
    }
    const sample =
      name === "mic"
        ? await navigator.mediaDevices.getUserMedia({ audio: true })
        : await navigator.mediaDevices.getDisplayMedia({
            video: true,
            audio: false,
          });
    sample.getTracks().forEach((t) => t.stop());
    tested.add(name);
  } catch (e) {
    if (
      prefs.platform === "darwin" ||
      (name === "mic" && prefs.platform === "win32")
    )
      await sky.invoke("permissions", name);
    throw Error(
      tr("{permission} access failed. {error}", {
        permission: tr(name === "mic" ? "Microphone" : "Screen"),
        error: message(e),
      }) +
        (prefs.platform === "darwin"
          ? tr(" After granting access, quit and reopen Opensky.")
          : ""),
    );
  }
}
async function checkAccess(names) {
  if (checking) return;
  checking = true;
  buttons();
  warning();
  $("checkAll").disabled = true;
  for (const tab of ["Connection", "Permissions", "Options"])
    $("tab" + tab).disabled = true;
  const errors = [];
  try {
    await refreshPermissions();
    for (const name of names) {
      if ($("settings").hidden) break;
      if (isReady(name, prefs.permissions[name])) continue;
      if (prefs.permissions[name] === "help" && names.length > 1) {
        errors.push(
          tr(
            name === "input"
              ? prefs.permissions.detail
              : prefs.permissions.screenDetail,
          ),
        );
        continue;
      }
      try {
        await checkPermission(name);
      } catch (e) {
        errors.push(tr(message(e)));
      }
    }
  } finally {
    checking = false;
    $("checkAll").disabled = false;
    for (const tab of ["Connection", "Permissions", "Options"])
      $("tab" + tab).disabled = false;
    buttons();
    await refreshPermissions();
    if (errors.length) warning(errors.join(" "));
  }
}
for (const name of ["input", "screen", "mic"])
  $(name + "Perm").onclick = () => checkAccess([name]);
$("checkAll").onclick = () => checkAccess(["input", "screen", "mic"]);
window.addEventListener("focus", () => {
  if (!$("settings").hidden) updateSpeechHealth();
  if (page === "Permissions" && !$("settings").hidden && !checking) {
    tested.clear();
    refreshPermissions();
  }
});
function closeSettings() {
  generation++;
  $("settings").hidden = true;
  clearInterval(healthTimer);
  $("command").hidden = false;
  cancelRecording();
  refresh();
  $("key").value = "";
  resizeBar();
  input.focus();
}
let healthTimer;
let checkingSpeech = false;
async function updateSpeechHealth() {
  if (
    checkingSpeech ||
    $("settings").hidden ||
    !usesWhisper() ||
    (page !== "Connection" && page !== "Permissions")
  )
    return;
  const ticket = generation;
  checkingSpeech = true;
  try {
    const ready = await sky.invoke("speechReady").catch(() => false);
    if (ticket !== generation || $("settings").hidden || !usesWhisper()) return;
    if (ready === localSpeech) return;
    localSpeech = ready;
    $("localState").textContent = tr(
      ready ? "Whisper ready" : "Text only · Start Whisper to use voice",
    );
    refreshVoice();
  } finally {
    checkingSpeech = false;
  }
}
async function openSettings(saved, reconnect = false) {
  sky.send("stop");
  prefs = saved || (await sky.invoke("settings"));
  tested.clear();
  first = !prefs.onboarded;
  $("chooseSetup").hidden = !first;
  $("title").textContent = first
    ? tr("Welcome to Opensky")
    : tr("Opensky settings");
  $("subtitle").textContent = first
    ? tr("Choose a connection, then check access.")
    : tr("Manage your connection and desktop access.");
  $("command").hidden = true;
  $("settings").hidden = false;
  shortcutDraft = prefs.shortcut;
  cancelRecording();
  $("displayRow").hidden = prefs.displays.length < 2;
  $("display").replaceChildren(
    ...prefs.displays.map(
      ({ name, id, size }) =>
        new Option(name + " · " + size.width + " × " + size.height, String(id)),
    ),
  );
  $("display").value = String(prefs.displayId);
  $("actionSpeed").value = prefs.actionSpeed;
  $("preferences").hidden = true;
  $("editPreferences").setAttribute("aria-expanded", "false");
  $("editPreferences").textContent = tr("Edit");
  $("pointerMode").value = prefs.pointerMode;
  $("appVersion").textContent = "Opensky " + prefs.version;
  $("provider").value = prefs.provider;
  $("localVoice").checked = !!prefs.localVoice;
  loadLanguages();
  $("preferences").value = prefs.preferences;
  $("autoListen").checked = prefs.autoListen;
  if (!first) displayModel(prefs.provider, prefs.models[prefs.provider]);
  tabs(first || reconnect ? "Connection" : "Options");
  resizeBar();
  $("tab" + page).focus({ focusVisible: false });
  clearInterval(healthTimer);
  healthTimer = setInterval(updateSpeechHealth, 5000);
  await loadProvider(false, first || reconnect);
}
$("back").onclick = closeSettings;
let recordingShortcut = false,
  shortcutDraft;
function shortcutLabel(value) {
  if (!value) return tr("Choose shortcut");
  return value
    .replace("CommandOrControl", prefs.platform === "darwin" ? "⌘" : "Ctrl")
    .replace("Control", prefs.platform === "darwin" ? "⌃" : "Ctrl")
    .replace("Alt", prefs.platform === "darwin" ? "⌥" : "Alt")
    .replace("Shift", prefs.platform === "darwin" ? "⇧" : "Shift")
    .replaceAll("+", " ");
}
function cancelRecording() {
  recordingShortcut = false;
  $("shortcut").textContent = shortcutLabel(shortcutDraft);
  $("shortcut").setAttribute("aria-pressed", "false");
}
$("shortcut").onclick = () => {
  if (recordingShortcut) return cancelRecording();
  recordingShortcut = true;
  $("shortcut").textContent = tr("Press shortcut…");
  $("shortcut").setAttribute("aria-pressed", "true");
};
$("shortcut").onblur = cancelRecording;
$("shortcut").onkeydown = (e) => {
  if (!recordingShortcut || e.key === "Tab") return;
  e.stopPropagation();
  e.preventDefault();
  if (e.key === "Escape") return cancelRecording();
  const key = e.code.replace(/^(?:Key|Digit)/, "");
  if (!/^(Space|[A-Z0-9]|F\d{1,2})$/.test(key)) return;
  if (!e.metaKey && !e.ctrlKey && !e.altKey) return;
  shortcutDraft = [
    e.metaKey && "CommandOrControl",
    e.ctrlKey && "Control",
    e.altKey && "Alt",
    e.shiftKey && "Shift",
    key,
  ]
    .filter(Boolean)
    .join("+");
  cancelRecording();
};
$("editPreferences").onclick = () => {
  const field = $("preferences");
  field.hidden = !field.hidden;
  $("editPreferences").setAttribute("aria-expanded", String(!field.hidden));
  $("editPreferences").textContent = tr(field.hidden ? "Edit" : "Done");
  if (!field.hidden) field.focus();
};
async function save(listen) {
  if (page === "Guide" || checking || $("save").disabled) return;
  const id = selected();
  const cred = prefs.credentials[id];
  if (
    id !== "custom" &&
    cred &&
    !cred.env &&
    !cred.saved &&
    !$("key").value.trim()
  ) {
    tabs("Connection");
    warning(
      tr("Enter your {provider} API key or choose another connection.", {
        provider: names[id],
      }),
    );
    $("key").focus();
    return;
  }
  if (id === "custom") {
    updateCustomRoot();
    if (!customRoot) {
      tabs("Connection");
      $("baseUrl").focus();
      warning(
        $("baseUrl").value.trim()
          ? $("baseHint").textContent
          : tr("Enter the API base URL."),
      );
      return;
    }
  }
  if (!modelId()) {
    tabs("Connection");
    warning(tr("Choose a model first."));
    return;
  }
  if (first && page !== "Permissions") {
    tabs("Permissions");
    return;
  }
  const start = listen && canSpeak() && (!remove || !!$("key").value.trim());
  if (start) {
    await checkAccess(["input", "screen", "mic"]);
    if ($("settings").hidden || !$("setupError").hidden) return;
  }
  try {
    $("save").disabled = true;
    prefs = await sky.invoke("save", {
      provider: id,
      model: modelId(),
      baseUrl: id === "custom" ? customRoot : undefined,
      language: $("language").value,
      speed: $("speed").value,
      localVoice: chatWhisper(),
      key: cred ? $("key").value.trim() : "",
      remove,
      preferences: $("preferences").value,
      actionSpeed: $("actionSpeed").value,
      shortcut: shortcutDraft,
      displayId: Number($("display").value),
      shareControls: !$("controlOptions").hidden && $("shareControls").checked,
      autoListen: canSpeak() && $("autoListen").checked && (!first || start),
    });
    applyLanguage(prefs);
    closeSettings();
    displayModel(id, prefs.models[id]);
    if (start) await beginVoice();
  } catch (e) {
    tabs(/shortcut/i.test(e.message) ? "Options" : "Connection");
    warning(tr(message(e)));
  } finally {
    buttons();
  }
}
$("settings").onsubmit = (e) => {
  e.preventDefault();
  save(first);
};
$("secondary").onclick = () =>
  first && page === "Permissions" && canSpeak() ? save(false) : closeSettings();
sky
  .invoke("settings")
  .then(async (saved) => {
    prefs = saved;
    document.documentElement.classList.toggle("native", saved.glass);
    setUiLanguage(saved.locale);
    applyLanguage(saved);
    if (!saved.onboarded) {
      await openSettings(saved);
      return;
    }
    displayModel(saved.provider, saved.models[saved.provider]);
    sky.send("initialized");
  })
  .catch(fail);

$("pointerMode").onchange = async () => {
  const select = $("pointerMode");
  select.disabled = true;
  try {
    await sky.invoke("pointerMode", select.value);
    prefs.pointerMode = select.value;
  } catch (e) {
    select.value = prefs.pointerMode;
    warning(message(e));
  } finally {
    select.disabled = false;
  }
};
