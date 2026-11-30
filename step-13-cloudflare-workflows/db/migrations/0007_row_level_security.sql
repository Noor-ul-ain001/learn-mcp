-- 0007: ROW-LEVEL SECURITY (book lessons 19.8 aur 19.9)
-- Ab tak har query khud "WHERE org_id = $1" likhti thi. Ek query bhi woh bhool jaye to doosri company ka
-- data nikal jata. RLS yeh zimmedari database ko de deta hai: har row ke saath policy check hoti hai,
-- chahe query mein WHERE ho ya na ho.
--
-- Company har transaction mein set hoti hai: SELECT set_config('app.tenant_id', <org>, true)
-- (true = sirf is transaction ke liye; src/db.ts ka forTenant() yahi karta hai).
-- current_setting('app.tenant_id', true): setting na ho to NULL deta hai (error nahi), aur
-- org_id = NULL kabhi sach nahi hota, is liye company set kiye baghair query ko KUCH nahi milta.
--
--   USING      -> kaun si maujooda rows dikhein / update ya delete ho sakein
--   WITH CHECK -> kaun si nayi ya badli hui rows likhi ja sakein (iske baghair koi doosri company ki row INSERT kar sakta)
--   FORCE      -> table ka owner bhi policy ke neeche (neondb_owner ke paas phir bhi BYPASSRLS hai,
--                 isi liye Worker kabhi owner nahi, hamesha stockroom_app hota hai)

DO $$
DECLARE
  t text;
BEGIN
  FOREACH t IN ARRAY ARRAY['categories', 'products', 'customers', 'orders', 'order_items'] LOOP
    EXECUTE format('ALTER TABLE %I ENABLE ROW LEVEL SECURITY', t);
    EXECUTE format('ALTER TABLE %I FORCE ROW LEVEL SECURITY', t);
    EXECUTE format(
      'CREATE POLICY tenant_isolation ON %I FOR ALL TO stockroom_app
         USING (org_id = current_setting(''app.tenant_id'', true))
         WITH CHECK (org_id = current_setting(''app.tenant_id'', true))', t);
    -- RLS TRUNCATE par nahi lagta (TRUNCATE rows dekhta hi nahi), is liye kisi role ke paas yeh haq na ho.
    EXECUTE format('REVOKE TRUNCATE ON %I FROM PUBLIC, stockroom_app, neondb_owner', t);
  END LOOP;
END
$$;

-- staging.flat_sales: purani sample spreadsheet, org_id nahi, kisi company ka apna data nahi.
-- Connector sirf parh sakta hai (0006). Is par RLS ki zaroorat nahi.
