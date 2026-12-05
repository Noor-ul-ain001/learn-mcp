# Reflection: Step 06: Neon in Production

**What I learned:** I learned row level security: the database itself hides other companies' rows. I also learned how Hyperdrive keeps connections warm, and why I turn its caching off, because the cache cannot see which company is asking.

**What was hard, and how I got past it:** Planting three bugs on purpose and watching which test caught each one was hard but very useful. My account also hit the limit of 10 Hyperdrive configs, so I reused an old config with the same name.

**What I will learn next on my own:** I want to learn more about Postgres indexes and query plans.
