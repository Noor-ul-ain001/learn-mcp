// Builds each widget into ONE self-contained HTML file in dist/widgets/,
// which src/widgets/resources.ts imports as text and serves as a ui://
// resource. Everything is inlined (React, the ext-apps App class, the CSS):
// the host's sandbox blocks scripts from other origins by default, and an
// inlined file needs no CSP exceptions (book lesson 20.6).
//
//   npm run build:widgets
//
// Runs before dev, test, typecheck and deploy (see package.json).
import { build, type Plugin } from "esbuild";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "..", "dist", "widgets");

/** The widgets: entry file → output name (the ui:// URI's last part). */
const WIDGETS = { "orders-table": "orders-table.tsx", "sales-chart": "sales-chart.tsx", "order-form": "order-form.tsx", "task-status": "task-status.tsx", dashboard: "dashboard.tsx", "my-plan": "my-plan.tsx" } as const;

/** A widget is loaded once per conversation. React, React DOM, the ext-apps
 * client and Zod come to about 630 KB minified (about 170 KB gzipped, which is
 * what travels): this budget fails the build if a widget grows past that by much. */
const MAX_BYTES = 750_000;

/**
 * Zod re-exports every one of its ~45 translations of its error messages
 * (z.locales), which esbuild can't drop because z is one namespace object.
 * That is most of a widget's size. The widgets only need English, so the
 * locales index is replaced with English alone: about 400 KB less per widget.
 */
const englishOnlyZod: Plugin = {
  name: "zod-english-only",
  setup(b) {
    b.onResolve({ filter: /^\.\.\/locales\/index\.js$/ }, (args) =>
      args.importer.includes(`${"node_modules"}`) && args.importer.includes("zod")
        ? { path: join(dirname(args.importer), "..", "locales", "en.js").replaceAll("\\", "/"), namespace: "zod-en" }
        : undefined,
    );
    b.onLoad({ filter: /.*/, namespace: "zod-en" }, (args) => ({
      contents: `export { default as en } from ${JSON.stringify(args.path)};`,
      resolveDir: dirname(args.path),
    }));
  },
};

const css = await readFile(join(here, "shared", "styles.css"), "utf8");
await mkdir(out, { recursive: true });

const built: Record<string, string> = {};
for (const [name, entry] of Object.entries(WIDGETS)) {
  const result = await build({
    entryPoints: [join(here, entry)],
    bundle: true,
    minify: true,
    format: "esm",
    target: "es2022",
    write: false,
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"' },
    // One Zod, as in the Worker (wrangler.jsonc "alias").
    alias: { "zod/v4": "zod" },
    legalComments: "none",
    plugins: [englishOnlyZod],
  });
  // "</script" inside the code would end the inline script early.
  const js = result.outputFiles[0]!.text.replaceAll("</script", "<\\/script");
  const html =
    `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
    `<title>${name}</title><style>${css}</style></head><body><div id="root"></div><script type="module">${js}</script></body></html>`;
  const bytes = Buffer.byteLength(html);
  if (bytes > MAX_BYTES) throw new Error(`${name} is ${bytes} bytes, over the ${MAX_BYTES}-byte budget.`);
  await writeFile(join(out, `${name}.html`), html);
  built[name] = html;
  console.log(`dist/widgets/${name}.html  ${(bytes / 1024).toFixed(0)} KB`);
}

// The preview host (widgets/preview/): a test page that renders each widget
// with sample results, for checking every state before trying a real client.
// Not served by the Worker; open dist/widgets/preview.html in a browser.
const host = await build({
  entryPoints: [join(here, "preview", "host.ts")],
  bundle: true,
  format: "esm",
  target: "es2022",
  write: false,
  alias: { "zod/v4": "zod" },
  plugins: [englishOnlyZod],
  // The widgets' HTML, embedded so the page works when opened from disk.
  define: { WIDGET_HTML: JSON.stringify(built) },
});
const page = (await readFile(join(here, "preview", "preview.html"), "utf8")).replace(
  "/*__HOST__*/",
  () => host.outputFiles[0]!.text.replaceAll("</script", "<\\/script"),
);
await writeFile(join(out, "preview.html"), page);
console.log("dist/widgets/preview.html  (open it in a browser to check every widget and state)");
