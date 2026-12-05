# Reflection: Step 07: Multi-Tenant MCP Server

**What I learned:** I learned how to serve many companies from one server. The tenant module finds the company from the token once per request, and the tenant router sends shared companies to one database and enterprise companies to their own.

**What was hard, and how I got past it:** My `describe_schema` test failed once. I looked at why, fixed it and ran the tests again until they all passed.

**What I will learn next on my own:** I want to learn how big SaaS companies move a customer from a shared database to a dedicated one.
