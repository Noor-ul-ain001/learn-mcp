// npm run build:widgets: har widget ko EK self-contained HTML file mein bundle karta hai (React, CSS aur
// ext-apps sab andar), dist/widgets/<name>.html. Host ka iframe sandbox bahar se script nahi le sakta (CSP),
// is liye sab kuch inline hona zaroori hai. Worker yeh files text ki tarah import karke ui:// resources banata hai.
// vite-plugin-singlefile ek waqt mein ek entry sambhalta hai, is liye har widget ka alag build.
import react from "@vitejs/plugin-react";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const WIDGETS = ["stock-table", "approval-card", "shipment-timeline", "dispatch-board", "supply-dashboard", "reorder-planner", "purchase-board", "vendor-scorecard", "spend-analytics"];
// Resource ek dafa fetch hota hai (har tool result mein nahi), phir bhi chhota rakho: React + react-dom +
// ext-apps (zod ke saath) mil kar ~450 KB minified hain, gzip par ~130 KB. Is se bara ho to build fail.
const MAX_BYTES = 600_000;

for (const name of WIDGETS) {
  const root = resolve("widgets", name);
  await build({
    root,
    configFile: false,
    logLevel: "warn",
    plugins: [react(), viteSingleFile()],
    build: { outDir: resolve("dist/widgets", name), emptyOutDir: true, minify: true },
  });
  const file = resolve("dist/widgets", name, "index.html");
  const bytes = statSync(file).size;
  if (bytes > MAX_BYTES) throw new Error(`${name} is ${bytes} bytes; keep widgets under ${MAX_BYTES}.`);
  console.log(`✓ ${name}: ${(bytes / 1024).toFixed(0)} KB`);
}
