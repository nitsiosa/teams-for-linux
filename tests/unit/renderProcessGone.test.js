"use strict";
// Execute the production handler, including its actual relaunch arguments.
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const source = fs.readFileSync(path.join(__dirname, "../../app/index.js"), "utf8");
const start = source.indexOf("const RENDERER_CRASH_MAX_RECOVERIES =");
const end = source.indexOf("function onAppTerminated()", start);
assert.ok(start >= 0 && end > start, "production recovery block must be found");
const block = source.slice(start, end);
function generation(argv, { now = 100000, id = 1, reason = "crashed", profiles = [] } = {}) {
  const actions = [];
  const context = {
    process: { argv }, Date: { now: () => now },
    console: { error() {}, warn() {} },
    mainAppWindow: { getWindow: () => ({ isDestroyed: () => false, webContents: { id: 1 } }) },
    profileViewManager: { isPrimaryProfileSurface: (event) => profiles.includes(event.sender.id) },
    app: {
      quit: () => actions.push({ type: "quit" }),
      exit: (code) => actions.push({ type: "exit", code }),
      relaunch: (options) => actions.push({ type: "relaunch", args: [...options.args] }),
    },
  };
  vm.runInNewContext(block + ";onRenderProcessGone({}, {id:" + id + "}, {reason:" + JSON.stringify(reason) + "});", context);
  return actions;
}
test("production budget survives three process generations and caps relaunches", () => {
  let argv = ["electron", "app/index.js"];
  let restarts = 0;
  let last;
  for (let i = 0; i < 3; i++) {
    last = generation(argv, { now: 100000 + i * 1000 });
    const next = last.find((action) => action.type === "relaunch");
    if (next) { restarts++; argv = ["electron", ...next.args]; }
  }
  assert.equal(restarts, 2);
  assert.deepEqual(last, [{ type: "quit" }]);
});
test("expired restart window starts a fresh budget", () => {
  const result = generation(["electron", "--renderer-crash-count=2", "--renderer-crash-window-start=100000"], { now: 200000 });
  assert.ok(result.find((action) => action.type === "relaunch").args.includes("--renderer-crash-count=1"));
});
test("invalid markers do not prevent recovery", () => {
  const result = generation(["electron", "--renderer-crash-count=-1", "--renderer-crash-window-start=bad"]);
  assert.ok(result.some((action) => action.type === "relaunch"));
});
test("clean exit does not restart", () => assert.deepEqual(generation(["electron"], { reason: "clean-exit" }), []));
test("helper loss does not quit the Teams window", () => assert.deepEqual(generation(["electron"], { id: 3 }), []));
test("active profile loss is recovered as a Teams surface", () => {
  assert.ok(generation(["electron"], { id: 2, profiles: [2] }).some((action) => action.type === "relaunch"));
});
test("inactive profile loss is also recovered", () => {
  assert.ok(generation(["electron"], { id: 4, profiles: [2, 4] }).some((action) => action.type === "relaunch"));
});
test("relaunch retains existing arguments and replaces old markers", () => {
  const result = generation(["electron", "app/index.js", "--example-option", "--renderer-crash-count=1", "--renderer-crash-window-start=100000"]);
  const args = result.find((action) => action.type === "relaunch").args;
  assert.ok(args.includes("--example-option"));
  assert.equal(args.filter((arg) => arg.startsWith("--renderer-crash-count=")).length, 1);
  assert.ok(args.includes("--renderer-crash-count=2"));
});
test("exhausted budget quits without another relaunch", () => {
  assert.deepEqual(generation(["electron", "--renderer-crash-count=2", "--renderer-crash-window-start=100000"], { now: 101000 }), [{ type: "quit" }]);
});
