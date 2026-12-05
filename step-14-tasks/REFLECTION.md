# Reflection: Step 14: Long-Running Work with Tasks

**What I learned:** I learned how MCP Tasks let the model start long work, check its status later and answer questions in the middle. My step 13 Workflow is the engine behind each task.

**What was hard, and how I got past it:** The SDK checked every tool result and rejected a task result. I had to handle the `tasks/*` methods myself in the `/mcp` handler, before the SDK, after checking the token and the company.

**What I will learn next on my own:** I want to follow the Tasks extension as it changes, and update my server when the SDK supports it.
