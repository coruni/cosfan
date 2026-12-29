const { getDefaultConfig } = require("expo/metro-config");
const { buildSync } = require("esbuild");
const path = require("node:path");
const fs = require("node:fs");

// Bundle the site's existing worker unchanged, with no network access at runtime.
const worker = buildSync({
  entryPoints: [path.resolve(__dirname, "../src/scripts/download.worker.ts")],
  platform: "browser",
  bundle: true,
  minify: true,
  write: false,
}).outputFiles[0].text;
const target = path.join(__dirname, "src/downloadWorker.generated.js");
const code = "module.exports = " + JSON.stringify(worker) + ";\n";
if (!fs.existsSync(target) || fs.readFileSync(target, "utf8") !== code)
  fs.writeFileSync(target, code);
module.exports = getDefaultConfig(__dirname);
