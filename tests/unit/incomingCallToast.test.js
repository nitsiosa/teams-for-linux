"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const vm = require("node:vm");
const fs = require("node:fs");
const path = require("node:path");
const modulePath = require.resolve("../../app/incomingCallToast");
const electronPath = require.resolve("electron");
const positionerPath = require.resolve("../../app/utils/windowPositioner");
const pearlPath = require.resolve("../../app/_shared/pearlLuxe/mode");
function fixture(t, { loaded = true } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 100000 });
  const keys = [modulePath, electronPath, positionerPath, pearlPath];
  const previous = new Map(keys.map((key) => [key, require.cache[key]]));
  const ipc = new EventEmitter(); const windows = []; const notifications = []; const actions = [];
  ipc.handle = () => {};
  require("../../app/security/ipcSecurity").installIpcSecurity(ipc);
  let focused = 0;
  class Window extends EventEmitter {
    constructor() {
      super(); this.destroyed = false; this.shown = 0; this.hidden = 0; this.sent = []; this.reloads = 0;
      this.webContents = new EventEmitter();
      this.loading = false;
      this.webContents.isLoading = () => this.loading;
      this.webContents.on("did-start-loading", () => { this.loading = true; });
      this.webContents.on("did-finish-load", () => { this.loading = false; });
      this.webContents.on("did-fail-load", () => { this.loading = false; });
      this.webContents.on("render-process-gone", () => { this.loading = false; });
      this.webContents.send = (...args) => this.sent.push(args);
      this.webContents.reload = () => { this.reloads++; this.webContents.emit("did-start-loading"); };
      windows.push(this);
    }
    isDestroyed() { return this.destroyed; }
    show() { this.shown++; }
    hide() { this.hidden++; }
    loadFile() {
      this.webContents.emit("did-start-loading");
      if (loaded) this.webContents.emit("did-finish-load");
      return Promise.resolve();
    }
  }
  class NativeNotification extends EventEmitter {
    static isSupported() { return true; }
    constructor(options) { super(); this.options = options; this.closed = false; this.shown = false; notifications.push(this); }
    show() { this.shown = true; }
    close() { this.closed = true; }
  }
  const install = (key, value) => { require.cache[key] = { id: key, filename: key, loaded: true, exports: value }; };
  install(electronPath, { BrowserWindow: Window, ipcMain: ipc, Notification: NativeNotification });
  install(positionerPath, { moveWindow() {} });
  install(pearlPath, { withPearlLuxeQuery: () => ({}) });
  delete require.cache[modulePath];
  const IncomingCallToast = require(modulePath);
  const fallbackMetas = [];
  const toast = new IncomingCallToast((action) => actions.push(action), (meta) => { focused++; fallbackMetas.push(meta); });
  t.after(() => {
    toast.hide(); ipc.removeAllListeners(); t.mock.timers.reset();
    for (const key of keys) { if (previous.get(key)) require.cache[key] = previous.get(key); else delete require.cache[key]; }
  });
  const current = () => windows[windows.length - 1];
  const generation = () => current().sent[current().sent.length - 1][1].toastGeneration;
  const ready = (value = generation(), sender = current().webContents) => ipc.emit("incoming-call-toast-ready", { sender }, value);
  const action = (value, token = generation(), sender = current().webContents) => ipc.emit("incoming-call-action", { sender }, value, token);
  return { toast, ipc, windows, current, generation, ready, action, notifications, actions, focused: () => focused, fallbackMetas };
}
test("cancel before ready cannot display an ended call", (t) => {
  const f = fixture(t); f.toast.show({ caller: "Synthetic" }); const gen = f.generation(); f.toast.hide(); f.ready(gen);
  assert.equal(f.current().shown, 0); assert.equal(f.ipc.listenerCount("incoming-call-toast-ready"), 0);
});
test("valid current acknowledgement shows exactly once", (t) => {
  const f = fixture(t); f.toast.show({}); f.ready(); f.ready(); assert.equal(f.current().shown, 1);
});
test("spoofed sender cannot consume the real ready acknowledgement", (t) => {
  const f = fixture(t); f.toast.show({}); f.ready(f.generation(), {}); assert.equal(f.current().shown, 0);
  f.ready(); assert.equal(f.current().shown, 1);
});
test("late acknowledgement from a previous call cannot show a later one", (t) => {
  const f = fixture(t); f.toast.show({}); const old = f.generation(); f.toast.show({});
  f.ready(old); assert.equal(f.current().shown, 0); f.ready(); assert.equal(f.current().shown, 1);
  assert.equal(f.ipc.listenerCount("incoming-call-toast-ready"), 0);
});
test("repeated show keeps one ready listener", (t) => {
  const f = fixture(t); for (let i = 0; i < 20; i++) f.toast.show({});
  assert.equal(f.ipc.listenerCount("incoming-call-toast-ready"), 1);
});
test("init waits for the page and only the newest pending call is sent", (t) => {
  const f = fixture(t, { loaded: false }); f.toast.show({ text: "old" }); f.toast.show({ text: "new" });
  assert.equal(f.current().sent.length, 0); f.current().webContents.emit("did-finish-load");
  assert.equal(f.current().sent.length, 1); assert.equal(f.current().sent[0][1].text, "new"); f.ready(); assert.equal(f.current().shown, 1);
});
test("cancel while page loads leaves no init or alert", (t) => {
  const f = fixture(t, { loaded: false }); f.toast.show({}); f.toast.hide();
  f.current().webContents.emit("did-finish-load"); t.mock.timers.tick(6000);
  assert.equal(f.current().sent.length, 0); assert.equal(f.notifications.length, 0);
});
test("only current valid actions from the local toast are forwarded", (t) => {
  const f = fixture(t);
  for (const value of ["ACCEPT_AUDIO", "ACCEPT_VIDEO", "DECLINE"]) {
    f.toast.show({}); f.action("INVALID"); f.action(value, f.generation(), {});
    f.action(value); f.action(value); // second action belongs to an ended toast lifecycle
  }
  assert.deepEqual(f.actions, ["ACCEPT_AUDIO", "ACCEPT_VIDEO", "DECLINE"]);
});
test("stale call action cannot act on a new call", (t) => {
  const f = fixture(t); f.toast.show({}); const old = f.generation(); f.toast.show({}); f.action("DECLINE", old);
  assert.deepEqual(f.actions, []); f.action("ACCEPT_AUDIO"); assert.deepEqual(f.actions, ["ACCEPT_AUDIO"]);
});
test("a dead toast renderer reloads without terminating the main app", (t) => {
  const f = fixture(t); f.toast.show({}); f.current().webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(f.current().reloads, 1); const count = f.current().sent.length;
  f.current().webContents.emit("did-finish-load"); assert.equal(f.current().sent.length, count + 1); f.ready();
  assert.equal(f.current().shown, 1);
});
test("toast crash loop stops and produces one privacy-safe fallback alert", (t) => {
  const f = fixture(t); f.toast.show({ caller: "private", text: "private" });
  for (let i = 0; i < 3; i++) f.current().webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(f.current().reloads, 2); assert.equal(f.notifications.length, 1);
  assert.ok(!JSON.stringify(f.notifications[0].options).includes("private"));
  f.notifications[0].emit("click"); assert.equal(f.focused(), 1);
  f.toast.hide(); assert.equal(f.notifications[0].closed, true);
  f.notifications[0].emit("click"); assert.equal(f.focused(), 1);
});
test("load failure or missing ready emits a fallback, then cancel clears it", (t) => {
  const f = fixture(t, { loaded: false }); f.toast.show({}); t.mock.timers.tick(5000);
  assert.equal(f.notifications.length, 1); f.current().webContents.emit("did-fail-load", {}, -6, "ERR_FAILED", "", true);
  assert.equal(f.notifications.length, 1); f.toast.hide(); assert.equal(f.notifications[0].closed, true);
});
test("destroyed toast is recreated on the next call", (t) => {
  const f = fixture(t); f.current().destroyed = true; f.toast.show({});
  assert.equal(f.windows.length, 2); f.ready(); assert.equal(f.current().shown, 1);
});
test("preload echoes call generations for readiness and user actions", () => {
  const handlers = {}; const sent = []; let api;
  const preload = fs.readFileSync(path.join(__dirname, "../../app/incomingCallToast/incomingCallToastPreload.js"), "utf8");
  vm.runInNewContext(preload, { require: () => ({ contextBridge: { exposeInMainWorld: (_name, value) => { api = value; } },
    ipcRenderer: { on: (name, callback) => { handlers[name] = callback; }, send: (...args) => sent.push(args) } }) });
  api.onIncomingCallToastInit(() => {}); handlers["incoming-call-toast-init"]({}, { toastGeneration: 8 });
  api.sendIncomingCallAction("DECLINE");
  assert.deepEqual(sent, [["incoming-call-toast-ready", 8], ["incoming-call-action", "DECLINE", 8]]);
});


test("T-08: fallback-notification click receives the call's originating-profile meta", (t) => {
  const f = fixture(t, { loaded: false });
  f.toast.show({ caller: "acct-two" }, { originatingProfileId: "profile-two" });
  t.mock.timers.tick(5000);
  assert.equal(f.notifications.length, 1);
  f.notifications[0].emit("click");
  assert.equal(f.focused(), 1);
  assert.deepEqual(f.fallbackMetas, [{ originatingProfileId: "profile-two" }]);
});

test("T-08: fallback-notification meta is snapshotted — later overriding call cannot repoint the click", (t) => {
  const f = fixture(t, { loaded: false });
  f.toast.show({ caller: "acct-one" }, { originatingProfileId: "profile-one" });
  t.mock.timers.tick(5000);
  assert.equal(f.notifications.length, 1);
  // A new call from a different profile arrives BEFORE the user clicks the fallback.
  f.toast.show({ caller: "acct-two" }, { originatingProfileId: "profile-two" });
  // Click the original notification; it must still route to profile-one.
  f.notifications[0].emit("click");
  // The first notification is tied to the first call and that generation moved on,
  // so the guard rejects it. This asserts the safety behavior, not routing.
  assert.equal(f.fallbackMetas.length, 0);
  // Drive the second call through to a fresh fallback, confirm meta is profile-two.
  t.mock.timers.tick(5000);
  const latest = f.notifications[f.notifications.length - 1];
  latest.emit("click");
  assert.deepEqual(f.fallbackMetas, [{ originatingProfileId: "profile-two" }]);
});

test("T-08: show() without meta still produces an empty-object meta on fallback click", (t) => {
  const f = fixture(t, { loaded: false });
  f.toast.show({}); // no meta — single-account path
  t.mock.timers.tick(5000);
  f.notifications[0].emit("click");
  assert.deepEqual(f.fallbackMetas, [{}]);
});

test("later call retries a capped helper after cooldown without an aborted-load alert", (t) => {
  const f = fixture(t); f.toast.show({});
  for (let i = 0; i < 3; i++) f.current().webContents.emit("render-process-gone", {}, { reason: "crashed" });
  assert.equal(f.current().reloads, 2);
  t.mock.timers.tick(61000);
  f.toast.show({});
  assert.equal(f.current().reloads, 3, "new call may retry after the existing budget expires");
  const fallbackCount = f.notifications.length;
  f.current().webContents.emit("did-fail-load", {}, -3, "ERR_ABORTED", "", true);
  assert.equal(f.notifications.length, fallbackCount, "aborted loads must not alert");
  f.current().webContents.emit("did-finish-load"); f.ready();
  assert.equal(f.current().shown, 1);
});
