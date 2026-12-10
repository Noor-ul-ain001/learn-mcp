-- Better Auth rate-limit counters (rateLimit: { storage: "database" }).
-- Generated with npx auth generate; only the table new since 0001.
create table "rateLimit" ("id" text not null primary key, "key" text not null unique, "count" integer not null, "lastRequest" bigint not null);
