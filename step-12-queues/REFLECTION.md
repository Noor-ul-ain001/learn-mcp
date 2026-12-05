# Reflection: Step 12: Queues

**What I learned:** I learned how to do big jobs in the background with a queue, so the tool answers straight away. Because a message can arrive twice, every row must be idempotent: a row that is already done is skipped.

**What was hard, and how I got past it:** It was hard to decide which errors to retry. Bad rows (like an unknown product) are not retried, because a retry will not fix them. Database or network errors are retried, and after 3 tries the message goes to the dead letter queue.

**What I will learn next on my own:** I want to learn how to import from uploaded files, not just pasted text.
