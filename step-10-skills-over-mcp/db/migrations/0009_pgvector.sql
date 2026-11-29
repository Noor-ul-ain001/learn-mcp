-- 0009: search by meaning (book lessons 19.13-19.16). pgvector usi database mein, usi RLS ke neeche:
-- koi alag vector database nahi. Embeddings bge-m3 (Workers AI) se, 1,024 numbers har ek.

CREATE EXTENSION IF NOT EXISTS vector;

-- Ek company ki ek policy (jaise "discounts"). Naya version purane ko poora badal deta hai (add_policy_document).
CREATE TABLE policy_documents (
  org_id      text NOT NULL,
  document_id text NOT NULL CHECK (document_id ~ '^[a-z0-9][a-z0-9-]{0,63}$'),
  title       text NOT NULL CHECK (length(title) BETWEEN 1 AND 200),
  updated_at  timestamptz NOT NULL DEFAULT now(),
  updated_by  text,
  PRIMARY KEY (org_id, document_id)
);

-- Har numbered rule ek passage: chhota, apne aap mein mukammal, aur "document + line" se cite ho sakta hai.
CREATE TABLE policy_passages (
  org_id      text NOT NULL,
  document_id text NOT NULL,
  line        smallint NOT NULL CHECK (line BETWEEN 1 AND 500),
  content     text NOT NULL CHECK (length(content) BETWEEN 1 AND 2000),
  embedding   vector(1024) NOT NULL,
  PRIMARY KEY (org_id, document_id, line),
  -- Company key ka hissa: passage kabhi doosri company ke document se nahi jur sakta.
  FOREIGN KEY (org_id, document_id) REFERENCES policy_documents (org_id, document_id) ON DELETE CASCADE
);

-- Products ko description se dhoondna ("something for frying").
ALTER TABLE products ADD COLUMN description text CHECK (description IS NULL OR length(description) <= 1000);
ALTER TABLE products ADD COLUMN description_embedding vector(1024);

-- Wahi hifazat jo baqi business tables par hai (step 6).
ALTER TABLE policy_documents ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_documents FORCE ROW LEVEL SECURITY;
ALTER TABLE policy_passages  ENABLE ROW LEVEL SECURITY;
ALTER TABLE policy_passages  FORCE ROW LEVEL SECURITY;

CREATE POLICY tenant_isolation ON policy_documents
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

CREATE POLICY tenant_isolation ON policy_passages
  FOR ALL TO stockroom_app
  USING (org_id = current_setting('app.tenant_id', true))
  WITH CHECK (org_id = current_setting('app.tenant_id', true));

GRANT SELECT, INSERT, UPDATE, DELETE ON policy_documents, policy_passages TO stockroom_app;
-- products par pehle se SELECT/INSERT/UPDATE/DELETE hai; naye columns usi mein aa jaate hain.
