// Run only in a disposable worker. Model a WebAssembly host without SIMD support.
// The production worker still loads its own runtime, language data and image.
const { isMainThread } = require("node:worker_threads");

if (isMainThread) throw Error("Dedicated OCR worker required");
const validate = WebAssembly.validate;
WebAssembly.validate = (bytes, ...options) => {
  if (bytes.length < 80 && bytes.includes(0xfd)) return false;
  return validate(bytes, ...options);
};
require("../../app/label-worker");
