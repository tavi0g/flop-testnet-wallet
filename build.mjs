// Builds the unpacked extension into ./dist and a zip beside it. Run `npm install` first.
// wallet.html is the full page (first import, managing wallets); popup.html is the same page in its compact form,
// opened by the toolbar icon.
import { execSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.dirname(fileURLToPath(import.meta.url));
for (const dep of ["@polkadot/api", "@polkadot/keyring", "@polkadot/util-crypto", "esbuild"]) {
  if (!fs.existsSync(path.join(ROOT, "node_modules", dep))) {
    console.error(`missing ${dep}: run \`npm install\` in ${ROOT} first`);
    process.exit(1);
  }
}
const { build } = createRequire(path.join(ROOT, "package.json"))("esbuild");
const OUT = path.join(ROOT, "dist");
fs.rmSync(OUT, { recursive: true, force: true });
fs.mkdirSync(OUT, { recursive: true });

await build({
  entryPoints: [path.join(ROOT, "src", "wallet.js")],
  outfile: path.join(OUT, "wallet.js"),
  bundle: true,
  minify: true,
  platform: "browser",
  format: "iife",
  target: "chrome110",
  define: { "process.env.NODE_ENV": '"production"', global: "globalThis" },
  logLevel: "warning",
});
const page = fs.readFileSync(path.join(ROOT, "src", "wallet.html"), "utf8");
if (!page.includes("<body>")) throw new Error("src/wallet.html: <body> not found");
fs.writeFileSync(path.join(OUT, "wallet.html"), page);
fs.writeFileSync(path.join(OUT, "popup.html"), page.replace("<body>", '<body class="popup">'));
for (const f of ["wallet.css", "background.js"]) fs.copyFileSync(path.join(ROOT, "src", f), path.join(OUT, f));
for (const f of ["manifest.json", "LICENSE"]) fs.copyFileSync(path.join(ROOT, f), path.join(OUT, f));
for (const f of fs.readdirSync(path.join(ROOT, "icons"))) fs.copyFileSync(path.join(ROOT, "icons", f), path.join(OUT, f));

const version = JSON.parse(fs.readFileSync(path.join(ROOT, "manifest.json"), "utf8")).version;
const zip = path.join(ROOT, `flop-testnet-wallet-${version}.zip`);
fs.rmSync(zip, { force: true });
execSync(`cd "${OUT}" && zip -qr "${zip}" . -x "*.DS_Store"`);
const kb = (f) => `${(fs.statSync(f).size / 1024).toFixed(0)} KB`;
console.log(`dist/ → wallet.js ${kb(path.join(OUT, "wallet.js"))} · zip ${kb(zip)}`);
