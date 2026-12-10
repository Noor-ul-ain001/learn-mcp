Live MCP URL: https://learn-mcp-step-05.awaismudasir10.workers.dev/mcp

# Step 05 notes: a relational sales database on Neon

The step 4 server (Better Auth on D1, companies and roles) now reads Stockroom's sales data from Neon Postgres. The KV notes tools are gone. The server has four tools, all read-only:

| Tool | What it does |
| --- | --- |
| `describe_schema` | Lists the five sales tables, their columns, primary, foreign, UNIQUE and CHECK keys (read live from Postgres's catalog), and how many rows the caller's company has in each |
| `answer_business_question` | Answers one of ten fixed business questions (monthly revenue, top products, best customers, revenue by category or city, average order value, price changes, slow products, inactive customers, recent orders), with an optional year and limit |
| `compare_designs` | Runs the same question against the old flat spreadsheet and the normalized tables, and shows where they disagree (customer cities, customer emails, product prices, totals) |
| `list_company_members` | Admin only, from step 4 |

How the tools stay safe:

- **The model never writes SQL.** Every query is fixed in the code (`src/sales/questions.ts`, `src/tools/*.ts`); the model only picks a question from an enum, and values reach Postgres as parameters (`$1`, `$2`).
- **Every query is filtered by `org_id = $1`**, and `$1` is the company in the verified access token (`callerFrom(ctx)`), never a tool input. No tool takes a company or user ID.
- **Read-only by construction.** `src/db.ts` opens one connection per tool call inside `BEGIN READ ONLY` with a 5 second `statement_timeout`, so even a wrong query can't change data or hang. Row-level security comes in step 6.
- **Clear errors.** If Neon can't be reached the tool says so and asks to try again, instead of throwing.

## From spreadsheet to third normal form

The starting point is Stockroom's sales spreadsheet: one row per sale, 605 rows, loaded unchanged into `staging.flat_sales` by migration `0001`.

| row_no | order_no | order_date | customer_name | customer_email | customer_city | product_name | category | unit_price | quantity |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |

Problems in that sheet, which the queries below find:

- **Update anomaly (city):** Karachi Foods is in Karachi on 31 orders and in Hyderabad on 11, because the city was typed on every row.
- **Update anomaly (email):** Islamabad Grocers has two emails, one mistyped (`isbgrocer.pk` vs `isbgrocers.pk`), so counting emails counts one customer twice.
- **Price stored with the sale only:** Cooking Oil 1L sold at 520 and then 560 from July 2026. The sheet can't say what it costs today.
- **Repeating groups:** rows 601 to 603 hold two products in one cell (`"Basmati Rice 5kg, Cooking Oil 1L"`, with prices `"2450, 560"` and quantities `"2, 6"`).

### 1NF: one value per cell (`0002_first_normal_form.sql`)

`staging.sales_1nf` splits each multi-value cell into one row per product with `unnest(...) with ordinality`, so the product, its price and its quantity stay paired, and numbers become numbers. 605 rows become **608** (the three multi-product rows become six). Now every cell holds one value and there are no repeating groups. The key is `(order_no, line_no)`.

### 2NF: every fact depends on the whole key (`0003_second_normal_form.sql`)

In `sales_1nf` the key is `(order_no, line_no)`, but the order date and the customer depend on `order_no` alone: a **partial dependency**, so they repeat on every line. 2NF splits them out:

- `staging.orders_2nf` (key `order_no`): 305 orders, with date and customer
- `staging.order_lines_2nf` (key `order_no, line_no`): 608 lines, with product, price and quantity

### 3NF: no fact depends on another non-key column (`0004_third_normal_form.sql`)

`orders_2nf` still has **transitive dependencies**: the customer's email and city depend on the customer, not on the order. `order_lines_2nf` has the category depending on the product. 3NF gives each fact one home:

- `categories`: one row per category
- `products`: name, category and **today's list price** (the latest sale price)
- `customers`: one email and one city each (the most common value from the sheet, so the typo and the old city are dropped)
- `orders`: order number, customer and date
- `order_items`: product, quantity and the **unit price actually charged**, so old sales keep their old price

Every table also has `org_id`, first in every primary and foreign key, so a row can only point at rows of the same company. The sample data is loaded as the demo company `org_demo`.

Migration `0005_no_future_orders.sql` removes orders dated after today.

## ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    products ||--o{ order_items : "sold as"
    customers ||--o{ orders : "places"
    orders ||--|{ order_items : "has lines"

    categories {
        text org_id PK
        int category_id PK
        text name "unique per company"
    }
    products {
        text org_id PK,FK
        int product_id PK
        int category_id FK
        text name "unique per company"
        numeric list_price "today's price"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name "unique per company"
        text email "unique per company"
        text city
    }
    orders {
        text org_id PK,FK
        int order_id PK
        text order_no "unique per company"
        int customer_id FK
        date order_date
    }
    order_items {
        text org_id PK,FK
        int order_id PK,FK
        int line_no PK
        int product_id FK
        int quantity
        numeric unit_price "price charged"
    }
```

## Queries that show the anomalies

Customers with more than one city in the spreadsheet (Karachi Foods):

```sql
select customer_name, string_agg(distinct customer_city, ' / ') as cities
from staging.flat_sales group by customer_name
having count(distinct customer_city) > 1;
```

The same question in the normalized design can only give one answer, because the city is stored once:

```sql
select name, city from customers where org_id = 'org_demo' and name = 'Karachi Foods';
```

The `compare_designs` tool runs these comparisons for you (and for emails, prices and totals).

## Running it

- **Neon:** one branch per step. This step uses the `step-05` branch; its connection string goes in `.dev.vars` as `DATABASE_URL` (see `.dev.vars.example`) and, deployed, in a Worker secret: `npx wrangler secret put DATABASE_URL`.
- **Migrations:** `npm run db:migrate` applies the files in `db/migrations/` in order, each in its own transaction, recorded in `public.schema_migrations` (`npm run db:migrate -- --status` lists them). On a fresh branch all five run cleanly.
- **Your company's data:** after signing in, find your company ID with `npx wrangler d1 execute learn-mcp-step-05-auth --remote --command "select id, name from organization"`, then `npm run db:seed -- <companyId>` copies the sample data from `org_demo` into it. Running it twice adds nothing.

## Tests

`npm test` runs in the Workers runtime against a **real Postgres** (PGlite, started by `test/global-setup.ts` and built by the same migration runner), not mocks:

- the tool contract: four read-only tools, no company or user input, structured content plus text
- every business question, `describe_schema` row counts and keys, and each `compare_designs` anomaly
- **tenant isolation:** a customer and order added to Bob's company never appear in Alice's answers, the counts differ by exactly those rows, and a company with no data gets empty answers
- the step 4 auth, OAuth and security tests

The same SQL was also run read-only against the live Neon database: all ten questions and four comparisons return the expected rows.

## Screenshots

- `claude.png`: Claude (10 Dec 2026) explaining the five tables and their keys with `describe_schema`.
- `claude-top-customers.png`: the same answer, ranking the top customers by 2026 revenue with `answer_business_question`.
- `chatgpt.png`: ChatGPT (10 Dec 2026) explaining the same schema.
- `chatgpt-monthly-revenue.png`: ChatGPT charting revenue by month for 2026; November was the strongest month.
- `inspector-*.png`: the tools in the MCP Inspector

## Reflection

- What I learned: A good database keeps each fact in only one place. I split one big sales sheet into five tables (categories, products, customers, orders and order items), and I put the company id in every key so one company can never see another company's data.
- What was hard and how I got past it: When I came back to take new screenshots, my new company had no sales, and the seed script failed because the database password in my .dev.vars was old. I copied the new connection string from Neon, ran the seed again, and then Claude and ChatGPT could answer real questions.
- What I will learn next on my own: I will practise reading SQL queries myself, so I can check that a query an AI writes for me gives the right answer.
