const { Worker } = require("node:worker_threads");

function macAdapter(WorkerClass = Worker) {
  let worker;
  function close() {
    const old = worker;
    if (!old) return;
    worker = null;
    old.postMessage({ method: "close" });
    const timeout = setTimeout(() => old.terminate(), 500);
    timeout.unref();
    old.once("exit", () => clearTimeout(timeout));
  }
  function invoke(method, { signal, check, ...target }) {
    if (signal.aborted || (!worker && method !== "snapshot")) return null;
    if (!worker) {
      worker = new WorkerClass(require.resolve("./worker"), {
        env: {},
        stdout: true,
        stderr: true,
      });
      const created = worker;
      const reset = () => {
        if (created === worker) worker = null;
      };
      worker.on("error", reset).once("exit", reset);
    }
    const current = worker;
    const aborted = new Int32Array(new SharedArrayBuffer(8));
    return new Promise((resolve) => {
      const finish = (value) => {
        current.off("message", receive).off("error", abort).off("exit", abort);
        signal.removeEventListener("abort", abort);
        resolve(value);
      };
      const abort = () => {
        Atomics.store(aborted, 0, 1);
        Atomics.store(aborted, 1, -1);
        Atomics.notify(aborted, 1);
        if (current === worker) close();
        finish(null);
      };
      const receive = async (value) => {
        if (method !== "press" || value !== "beforePress") return finish(value);
        // AX validation runs in a worker. Ask the main process to recheck
        // user input *after* that validation, before the irreversible call.
        try {
          if (!check || signal.aborted || current !== worker)
            throw Error("Cancelled");
          await check();
          if (signal.aborted || current !== worker) return;
          Atomics.compareExchange(aborted, 1, 0, 1);
          Atomics.notify(aborted, 1);
        } catch {
          abort();
        }
      };
      signal.addEventListener("abort", abort, { once: true });
      current.on("message", receive).once("error", abort).once("exit", abort);
      current.postMessage({ method, target, aborted });
    });
  }
  return {
    close,
    snapshot: (options) => invoke("snapshot", options),
    matches: (options) => invoke("matches", options),
    press: (options) => invoke("press", options),
  };
}

// Exactly one operation can access the active snapshot. A timeout invalidates
// subsequent targeting. Never replay input if the outcome is uncertain.
class Access {
  constructor(adapter, limit) {
    this.adapter = adapter;
    this.limit = limit;
  }
  close() {
    this.pending?.abort();
    this.adapter?.close?.();
  }
  async run(method, target = {}) {
    if (!this.adapter || (this.pending && method !== "snapshot")) return null;
    this.pending?.abort();
    const controller = (this.pending = new AbortController());
    const { signal } = controller;
    const timer = setTimeout(
      () => controller.abort(),
      this.limit ?? (method === "snapshot" ? 310 : 520),
    );
    let outcome;
    try {
      const result = await this.adapter[method]({ ...target, signal });
      outcome = signal.aborted ? null : result;
    } catch {
      outcome = null;
    } finally {
      clearTimeout(timer);
      if (this.pending === controller) this.pending = null;
    }
    return outcome;
  }
}

function platformAccess() {
  switch (process.platform) {
    case "darwin":
      return new Access(macAdapter());
    case "win32":
      return new Access(require("./windows"), 2000);
    case "linux":
      return new Access(require("./linux"), 900);
    default:
      return new Access(null);
  }
}
module.exports = { Access, platformAccess, macAdapter };
