// Wrangler (and the Vitest plugin, which uses the same config) imports .html
// files as text modules: the default export is the file's contents.
declare module "*.html" {
  const html: string;
  export default html;
}
