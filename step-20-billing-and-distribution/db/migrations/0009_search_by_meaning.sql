-- 0009: search by meaning with pgvector (book lessons 19.13 to 19.16).
--
-- An embeddings model (bge-m3 on Workers AI) turns a piece of text into 1,024
-- numbers, so that texts with similar meaning get similar numbers. pgvector
-- stores those numbers in a `vector(1024)` column and finds the nearest ones
-- by cosine distance (`<=>`). The vectors live in the same Postgres, under
-- the same forced row-level security as every other business row, so search
-- by meaning adds no new way for one company to see another's documents.
--
-- Runs on every tenant database (npm run db:migrate -- --all), like every
-- other migration: the dedicated database gets pgvector and the same tables.

create extension if not exists vector;

-- One row per policy document per company: "discounts", "returns",
-- "credit-terms". Adding a new version replaces it (add_policy_document).
create table if not exists policy_documents (
  org_id      text not null,
  -- A short slug the citation names: lowercase letters, digits and dashes.
  document_id text not null check (document_id ~ '^[a-z0-9][a-z0-9-]{0,62}$'),
  title       text not null check (length(title) between 1 and 200),
  version     integer not null default 1 check (version >= 1),
  updated_at  timestamptz not null default now(),
  -- The user who loaded this version (from the verified token), or "embed-script".
  updated_by  text not null,
  primary key (org_id, document_id)
);

-- One passage per numbered rule, so a citation points at exactly one rule:
-- (document, line). The company leads every key, as in every other table.
create table if not exists policy_passages (
  org_id      text not null,
  document_id text not null,
  -- The rule's number in the document ("3." is line 3): what a person checks.
  line        integer not null check (line between 1 and 1000),
  content     text not null check (length(content) between 1 and 1000),
  -- Must match the model: bge-m3 gives 1,024 numbers. A vector of any other
  -- length is refused here, as well as in src/retrieval/embed.ts.
  embedding   vector(1024) not null,
  primary key (org_id, document_id, line),
  foreign key (org_id, document_id) references policy_documents (org_id, document_id) on delete cascade
);

-- Products get a plain description and its embedding, so find_products can
-- find "something to cook with" without the word "oil". The sku is a code
-- people type exactly ("OIL-1L"): embeddings are poor at codes, which is
-- why find_products also matches by words (see NOTES.md, hybrid search).
alter table products add column if not exists sku text check (sku ~ '^[A-Z0-9-]{2,20}$');
alter table products add column if not exists description text check (length(description) between 1 and 500);
alter table products add column if not exists description_embedding vector(1024);
create unique index if not exists products_sku_idx on products (org_id, sku);

-- The demo company's products, one plain sentence each. Row-level security is
-- forced on products (0007), so even this migration must set the company.
-- The embeddings are filled by `npm run embed`, which needs the model; the
-- seed script then copies both into each company.
select set_config('app.tenant_id', 'org_demo', true);
update products p
set sku = d.sku, description = d.description
from (values
  ('Basmati Rice 5kg',    'RICE-5KG', 'Long-grain aromatic rice in a 5 kg bag, for biryani, pulao and everyday cooking.'),
  ('Black Tea 950g',      'TEA-950G', 'Strong loose black tea leaves for brewing doodh patti and everyday chai.'),
  ('Chickpeas 1kg',       'CHK-1KG',  'Dried white chickpeas (chana) for curries, chaat and hummus; soak overnight before cooking.'),
  ('Cooking Oil 1L',      'OIL-1L',   'Refined vegetable oil in a one-litre bottle for frying and everyday cooking.'),
  ('Dishwash Bar',        'DISH-BAR', 'A lemon dishwashing bar that cuts grease on plates, pots and pans.'),
  ('Ghee 1kg',            'GHEE-1KG', 'Clarified butter for tadka, parathas and sweets, in a 1 kg tin.'),
  ('Iodized Salt 800g',   'SALT-800', 'Fine table salt with added iodine, in an 800 g pack.'),
  ('Mango Juice 1L',      'JUICE-1L', 'A sweet mango fruit drink in a one-litre carton, best served chilled.'),
  ('Red Lentils 1kg',     'DAL-1KG',  'Split red lentils (masoor dal) that cook quickly into a soft daal.'),
  ('Saffron 1g',          'SAF-1G',   'Pure saffron threads for colour and aroma in biryani, kheer and desserts; a premium spice.'),
  ('Sugar 1kg',           'SUG-1KG',  'Refined white sugar for tea, baking and sweets, in a 1 kg pack.'),
  ('Washing Powder 1kg',  'WASH-1KG', 'Laundry detergent powder for washing clothes by hand or in a machine.'),
  ('Wheat Flour 10kg',    'ATTA-10KG','Whole-wheat flour (atta) in a 10 kg bag for rotis, chapatis and parathas.')
) as d(name, sku, description)
where p.org_id = 'org_demo' and p.name = d.name;

-- Row-level security on both new tables, exactly as 0007: FORCE so the owner
-- obeys it too, one policy for every role, the same rule for reads and writes.
do $$
declare
  t text;
begin
  foreach t in array array['policy_documents', 'policy_passages'] loop
    execute format('alter table %I enable row level security', t);
    execute format('alter table %I force row level security', t);
    execute format('drop policy if exists tenant_isolation on %I', t);
    execute format(
      $p$create policy tenant_isolation on %I
           using (org_id = current_setting('app.tenant_id', true))
           with check (org_id = current_setting('app.tenant_id', true))$p$,
      t);
  end loop;
end
$$;

-- The connector role reads both, and add_policy_document replaces a
-- document's passages (delete then insert, in one transaction). Never
-- TRUNCATE: row-level security doesn't apply to it.
revoke all on policy_documents, policy_passages from stockroom_app;
grant select, insert, update, delete on policy_documents, policy_passages to stockroom_app;
revoke truncate on policy_documents, policy_passages from current_user;
