# Reflection: Step 05: Relational Databases on Neon

**What I learned:** I learned how to turn a messy spreadsheet into clean tables, step by step from 1NF to 3NF, so each fact is stored only once. I also learned to put `org_id` in every key so each company's data stays apart.

**What was hard, and how I got past it:** Two things were hard. Some orders had future dates, which I had to fix. And sign in failed after deploying because my `BETTER_AUTH_SECRET` did not match step 4. I found the error in `wrangler tail` and set the same secret on both.

**What I will learn next on my own:** I want to practise SQL joins and reports on my own.
