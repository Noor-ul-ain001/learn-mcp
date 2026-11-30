-- 0006: Worker ke liye least-privilege "connector" role.
-- Do roles (book lesson 19.9):
--   neondb_owner  -> migrations aur seed chalata hai. Neon ka owner hai, BYPASSRLS ke saath, is liye Worker kabhi ise use nahi karta.
--   stockroom_app -> Worker (Hyperdrive ke zariye). Business rows parh/likh sakta hai, lekin schema nahi badal sakta,
--                    superuser nahi, aur BYPASSRLS nahi, is liye row-level security (0007) is par hamesha lagti hai.
-- Role SQL se banta hai, Neon console/CLI se nahi: wahan bane roles neon_superuser ke member hote hain.
-- Password yahan nahi (yeh file commit hoti hai): scripts/app-role-password.ts LOGIN aur password set karta hai.

DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'stockroom_app') THEN
    CREATE ROLE stockroom_app NOLOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOREPLICATION;
  END IF;
END
$$;

-- Schema ke andar ki cheezein use kar sakta hai, lekin naya table/function nahi bana sakta.
GRANT USAGE ON SCHEMA public TO stockroom_app;
REVOKE CREATE ON SCHEMA public FROM stockroom_app, PUBLIC;

-- Sirf business tables, sirf row ke kaam. TRUNCATE, REFERENCES, TRIGGER nahi.
GRANT SELECT, INSERT, UPDATE, DELETE ON categories, products, customers, orders, order_items TO stockroom_app;

-- compare_designs ke liye purani sample spreadsheet, sirf parhna. Is mein kisi company ka apna data nahi.
GRANT USAGE ON SCHEMA staging TO stockroom_app;
GRANT SELECT ON staging.flat_sales TO stockroom_app;

-- schema_migrations aur staging ki baaqi tables par koi haq nahi.
