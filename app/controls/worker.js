// AX calls can block on an unresponsive application. Keep them off the UI
// thread, and retain native references only for the current observation.
const { parentPort } = require("node:worker_threads");
const adapter = require("./mac");
parentPort.on("message", async ({ method, target, aborted }) => {
  if (method === "close") {
    adapter.dispose?.();
    parentPort.close();
    return;
  }
  try {
    const signal = {
      get aborted() {
        return Atomics.load(aborted, 0) !== 0;
      },
    };
    const beforePress = () => {
      if (signal.aborted) return false;
      parentPort.postMessage("beforePress");
      // Only this worker waits. Stop wakes it without scheduling another
      // message, even if the frontmost app is slow or the main loop is busy.
      Atomics.wait(aborted, 1, 0, 150);
      return !signal.aborted && Atomics.load(aborted, 1) === 1;
    };
    const result =
      !signal.aborted &&
      (await adapter[method]({ ...target, signal, beforePress }));
    parentPort.postMessage(result);
  } catch {
    parentPort.postMessage(null);
  }
});
