# Reflection: Step 08: Search by Meaning with pgvector

**What I learned:** I learned how search by meaning works: text becomes a list of 1,024 numbers, and similar text has similar numbers. The question and the passages must use the same model, or the numbers cannot be compared.

**What was hard, and how I got past it:** Choosing the threshold was hard. I tested every value from 0.40 to 0.70 and picked 0.55, in the middle of the safe range. I did not add an HNSW index, because with so few rows a plain scan is fast enough.

**What I will learn next on my own:** I want to learn about hybrid search, which mixes word search and meaning search.
