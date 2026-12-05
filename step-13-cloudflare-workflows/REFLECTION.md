# Reflection: Step 13: Cloudflare Workflows

**What I learned:** I learned how a Workflow runs one job in ordered steps, with retries and waits. I learned to make each step safe to retry, and to use `waitForEvent` to pause until a person approves the report.

**What was hard, and how I got past it:** Making every step safe to run again took careful thinking. I wrote down for each step why a retry cannot cause harm, and tested a full run from start to approve.

**What I will learn next on my own:** I want to learn when to choose a Workflow and when to choose a Queue.
