# Reflection: Step 20: Billing and Distribution

**What I learned:** I learned how to add plans and usage limits with Stripe. Stripe webhooks are the only source of truth for a plan, and a Durable Object counts usage per company.

**What was hard, and how I got past it:** It was hard to make sure 20 calls at the same time are counted correctly. The meter checks and counts in one step, and my test showed exactly 10 allowed and 10 limited at 290 of 300.

**What I will learn next on my own:** I want to learn how to price a real product and list it in a directory.
