// Standalone, opt-in functional check. This file is deliberately outside
// app/. It has no access to the application's authorization or preferences.
// It can only use loopback with a generated phrase or a static test image.
const { mkdtempSync, rmSync, readFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const path = require("node:path");
const { validateBundle } = require("../tools/check-bundle");
const synthesize = require("./synthetic-speech");
const phrases = [
  ["ru", "Milena", "Какой номер написан на экране?"],
  ["en", "Samantha", "What number is on the screen?"],
  ["nl", "Xander", "Welk nummer staat er op het scherm?"],
];
const normalize = (text) =>
  text
    .toLowerCase()
    .replace(/[.,!?]/g, "")
    .replace(/\s+/g, " ")
    .trim();

async function checkSpeech(root) {
  const { transcribe, ready } = require(path.join(root, "app/local-services"));
  const { wave, Speech } = require(path.join(root, "app/speech"));
  await ready("whisper");
  let pass = true;
  for (const [id, voice, text] of phrases) {
    const samples = synthesize(16000, text, voice);
    const direct = await transcribe(
      wave(samples, 16000),
      fetch,
      new AbortController().signal,
      id,
    );
    const stream = [];
    const segmenter = new Speech(
      () => {},
      (audio, pending) => {
        stream.push(
          segmenter.transcript(audio, new AbortController().signal, pending),
        );
      },
      () => {},
      16000,
    );
    segmenter.useLocalTranscription((clip, signal) =>
      transcribe(clip, fetch, signal, "auto"),
    );
    const padded = Buffer.concat([samples, Buffer.alloc(640 * 20)]);
    for (let offset = 0; offset + 640 <= padded.length; offset += 640)
      segmenter.push(padded.subarray(offset, offset + 640));
    const automatic = (await Promise.all(stream)).join(" ");
    const explicitOK = normalize(direct) === normalize(text);
    const autoOK = normalize(automatic) === normalize(text);
    console.log(
      JSON.stringify({
        language: id,
        explicit: explicitOK,
        automatic: autoOK,
        segments: stream.length,
      }),
    );
    if (!explicitOK || !autoOK) pass = false;
  }
  return pass;
}

async function checkPicture(root, model, port) {
  if (
    !model ||
    !/^[A-Za-z0-9._+:/-]{1,160}$/.test(model) ||
    !/^\d{1,5}$/.test(port) ||
    +port > 65535
  )
    throw Error();
  const { CustomGateway } = require(path.join(root, "app/vercel"));
  let correct = false,
    status = 0,
    actions = 0;
  const image = readFileSync(
    path.resolve(__dirname, "../test/fixtures/circle-blue.jpg"),
  );
  const client = new CustomGateway(
    "",
    {
      baseUrl: "http://127.0.0.1:" + port + "/v1",
      model,
      language: "en",
      preferences: "",
      frame: async () => "data:image/jpeg;base64," + image.toString("base64"),
      arm() {},
      cancel() {},
      status() {},
      act() {
        actions++;
        throw Error("Input is disabled in this check");
      },
      done: (text) => {
        correct = /^blue[.!]?$/i.test(text.trim());
      },
      error() {},
    },
    async (url, init) => {
      if (
        new URL(url).hostname !== "127.0.0.1" ||
        init.headers.Authorization ||
        init.redirect !== "error"
      )
        throw Error();
      const res = await fetch(url, init);
      status = res.status;
      return res;
    },
  );
  try {
    await client.ask(
      "What color is the circle? Answer with one English color word. Do not use tools.",
    );
    console.log(
      JSON.stringify({
        picture: "circle",
        http: status,
        correct,
        actions,
        authenticated: false,
      }),
    );
    return correct && actions === 0;
  } finally {
    client.close();
  }
}
async function main() {
  const [bundle, model, port = "8000"] = process.argv.slice(2);
  if (!bundle) throw Error();
  const root = mkdtempSync(path.join(tmpdir(), "opensky-local-check-"));
  try {
    validateBundle(path.resolve(bundle), root);
    const speech = await checkSpeech(root).catch(() => {
      console.log("Whisper could not complete the fixture");
      return false;
    });
    const picture = model ? await checkPicture(root, model, port) : true;
    if (!speech || !picture) process.exitCode = 1;
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
}
if (require.main === module)
  main().catch(() => {
    console.error("Local verification failed. No provider data was recorded.");
    process.exitCode = 1;
  });
