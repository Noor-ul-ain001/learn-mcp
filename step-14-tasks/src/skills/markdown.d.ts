// Skill files are Markdown, imported as text (the "Text" rule for **/*.md
// in wrangler.jsonc), so they ship inside the Worker with no file system.
declare module "*.md" {
  const text: string;
  export default text;
}
