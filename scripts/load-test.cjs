// Simulates Obsidian requiring main.js to surface module-load errors.
const Module = require("module");
const path = require("path");
const origResolve = Module._resolveFilename;

Module._resolveFilename = function (request, ...args) {
  if (request === "obsidian") {
    return path.resolve(__dirname, "..", "test", "obsidian-stub.js");
  }
  return origResolve.call(this, request, ...args);
};

// Minimal browser-ish globals for module-scope code.
globalThis.window = globalThis;
globalThis.self = globalThis;
globalThis.navigator = globalThis.navigator ?? { userAgent: "node-test", language: "en" };
globalThis.location = globalThis.location ?? { href: "app://obsidian.md/", origin: "app://obsidian.md", protocol: "app:" };
globalThis.document = globalThis.document ?? {
  currentScript: null,
  createElement: () => ({ style: {}, getContext: () => null, addEventListener() {} }),
  createElementNS: () => ({ style: {} }),
  addEventListener() {},
  removeEventListener() {},
  querySelector: () => null,
  querySelectorAll: () => [],
  body: { appendChild() {}, removeChild() {}, createDiv: () => ({}) },
};

try {
  const m = require(path.resolve(__dirname, "..", "main.js"));
  console.log("MODULE LOADED OK");
  console.log("exports:", Object.keys(m));
  const Plugin = m.default ?? m.ParallelReaderPlugin;
  if (Plugin) {
    console.log("instantiating plugin with stub app...");
    const fakeApp = { vault: {}, workspace: { on: () => () => {}, getLeavesOfType: () => [] } };
    const p = new Plugin(fakeApp, { id: "parallel-reader", name: "test", version: "1.0.0" });
    p.load = async () => {};
    p.onload = p.onload.bind(p);
    Promise.resolve(p.onload())
      .then(() => console.log("ONLOAD OK"))
      .catch((e) => console.error("ONLOAD ERROR:", e && e.stack ? e.stack.split("\n").slice(0, 6).join("\n") : e));
  }
} catch (e) {
  console.error("LOAD ERROR:");
  console.error(e && e.stack ? e.stack.split("\n").slice(0, 12).join("\n") : e);
  process.exit(1);
}
