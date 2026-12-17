// Only messages from the top frame of the owning local window may drive it.
// In particular the full-screen annotation window has no command capability.
function ownsFrame(win, event) {
  return (
    !!win &&
    !win.isDestroyed() &&
    !!event?.senderFrame &&
    event.sender === win.webContents &&
    event.senderFrame === win.webContents.mainFrame
  );
}
function barChannels(ipc, getBar) {
  return {
    on(name, fn) {
      ipc.on(name, (event, ...args) => {
        if (ownsFrame(getBar(), event)) return fn(event, ...args);
      });
    },
    handle(name, fn) {
      ipc.handle(name, (event, ...args) => {
        if (!ownsFrame(getBar(), event))
          throw Error("Window is no longer active.");
        return fn(event, ...args);
      });
    },
  };
}
module.exports = { barChannels, ownsFrame };
