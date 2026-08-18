// Copies build artifacts into the development vault so Obsidian can load them.
import { copyFileSync, mkdirSync, existsSync } from "fs";
import { join, dirname } from "path";
import { fileURLToPath } from "url";

const root = dirname(dirname(fileURLToPath(import.meta.url)));
const vaultPluginDir = join(root, "..", "my-wiki", ".obsidian", "plugins", "pagesync-translate");

if (!existsSync(vaultPluginDir)) {
  mkdirSync(vaultPluginDir, { recursive: true });
}

for (const f of ["main.js", "manifest.json", "styles.css"]) {
  copyFileSync(join(root, f), join(vaultPluginDir, f));
  console.log(`deployed ${f} -> ${vaultPluginDir}`);
}
