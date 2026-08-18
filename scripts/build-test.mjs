// Bundles the core-logic test for Node with an obsidian stub.
import esbuild from "esbuild";

await esbuild.build({
  entryPoints: ["test/core.test.ts"],
  bundle: true,
  platform: "node",
  format: "cjs",
  outfile: "test/core.test.js",
  alias: { obsidian: "./test/obsidian-stub.js" },
  logLevel: "warning",
});
console.log("test bundle written to test/core.test.js");
