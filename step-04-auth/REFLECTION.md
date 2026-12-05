# Reflection: Step 04: Authorization with Better Auth and D1

**What I learned:** I learned how OAuth sign in works: the client gets a code, swaps it (with PKCE) for a token, and my server checks the token on every call. I also learned to check the user's current role in the database each time, so a removed user is blocked straight away.

**What was hard, and how I got past it:** In my security review I found two problems. Sign in had no rate limit, so I added one stored in D1. Browser clients could not connect because of CORS, so I made OPTIONS return 204 and allowed the right routes.

**What I will learn next on my own:** I want to learn about single sign on (OIDC and SAML) for enterprise clients.
