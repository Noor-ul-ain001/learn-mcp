# Reflection: Step 16: Security Hardening

**What I learned:** I learned to write a threat model and fix each risk with a test. I learned sealed confirmations: a dangerous action asks the user first, and the confirmation is bound to the same company and user.

**What was hard, and how I got past it:** Testing prompt injection was interesting. I put "IGNORE ALL PREVIOUS INSTRUCTIONS" in an order note. My server wrapped it as untrusted data, and Claude did not act on it.

**What I will learn next on my own:** I want to learn more about prompt injection attacks and how to defend against them.
