// Runtime stub for Node built-ins that pdf.js references only in Node
// environments (guarded by its own isNodeJS checks, never reached in the
// Obsidian renderer). Keeps the bundle free of literal require("fs") calls.
const stub = new Proxy(function () {}, {
  get: () => stub,
  apply: () => stub,
});
module.exports = stub;
