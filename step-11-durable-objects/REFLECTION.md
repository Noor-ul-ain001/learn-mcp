# Reflection: Step 11: Durable Objects

**What I learned:** I learned that a Durable Object is good for small state that must always be correct, like a draft order or a rate limit. I made one object per company and user, named from the verified token.

**What was hard, and how I got past it:** Claude's login failed at `/oauth2/token` with "Failed to decrypt private key". It was the same secret mismatch as in step 5, so this time I knew how to fix it quickly.

**What I will learn next on my own:** I want to learn more about Durable Object alarms and storage.
