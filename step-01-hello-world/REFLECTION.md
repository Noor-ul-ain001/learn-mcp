# Reflection: Step 01: Hello World MCP Server

**What I learned:** I learned how a small MCP server works on Cloudflare Workers. I also learned why I build a new server inside the factory on every request: if one server was shared, data from one call could leak into the next call.

**What was hard, and how I got past it:** `npm install` failed because of a peer dependency bug in npm. I read the error, and `npm install --legacy-peer-deps` fixed it.

**What I will learn next on my own:** I want to read more about how Workers run many copies at the same time.
