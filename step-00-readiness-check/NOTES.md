# Step 00: Readiness check notes

## Tool versions

- node: v26.13.1
- npm: 11.4.2
- git: 2.44.0
- wrangler: 4.171.1

## Results

| Check | Passed? | What I read |
| --- | --- | --- |
| 1. Git and GitHub | Pending (doing now) | |
| 2. The terminal | Passed | |
| 3. Reading TypeScript | Passed after review | 14.4 Zod schemas, 14.8 async/await |
| 4. HTTP, JSON and APIs | Passed | |
| 5. SQL basics | Passed after review | 19.3 JOIN and GROUP BY |
| 6. Keeping secrets safe | Passed after review | Field guide F0, 17.8 |
| 7. Working with Claude in a Claude project | Passed (used the Code tab for the local folder, as Step 00 allows) | |

## Reflection

- What I learned: An environment variable only lives in the terminal session where I set it, and if a real key is ever pushed to my public fork, I must rotate it first, because deleting the commit is not enough.
- What was hard and how I got past it: The project thread ran in Claude's cloud, so it showed the wrong Node version and couldn't see my folder; I ran the checks in my own terminal and used the Code tab to create NOTES.md locally.
- What I will learn next on my own: I will read book sections 14.4 (Zod schemas), 19.3 (SQL JOIN and GROUP BY) and field guide F0 (secrets), because those were the checks I passed only after review.
