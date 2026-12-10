# Sample sales policies

Two sets of sales policies, for two companies, so the same question gets a different rule in each.

- `standard/`: the more generous set (discounts up to 10 percent without approval).
- `strict/`: the tighter set (discounts up to 5 percent without approval).

Each file is one policy document. The file name is the `document_id` that citations name, the `# ` heading is its title, and each numbered line is one rule: one passage, cited as (document, rule N).

Load a set into a company with `npm run embed -- <company-id> --policies=standard` (see NOTES.md). The rules are fictional, written for this bootcamp.
