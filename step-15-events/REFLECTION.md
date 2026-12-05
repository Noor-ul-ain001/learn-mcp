# Reflection: Step 15: Events

**What I learned:** I learned how a server can tell the model when something happens, with events by poll and by signed webhook. An event can lead the model to the next step, like starting a report.

**What was hard, and how I got past it:** My first test in Claude failed. I had applied the new migration only to `step-10-dev`, not to the `step-10` branch that production uses. After I applied it there, it worked. Now I always migrate production too.

**What I will learn next on my own:** I want to learn more about webhook security and signatures.
