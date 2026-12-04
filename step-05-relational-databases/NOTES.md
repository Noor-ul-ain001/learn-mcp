# Step 05 Notes: Relational databases on Neon

**Live MCP URL:** https://learn-mcp-step-05.awaismudasir10.workers.dev/mcp

## How I set it up

I made a Neon project called `step5` with three branches: `production`, then `step-05` (the graded branch, where I never experiment), then `dev` for experiments. I use the `pg` driver (node-postgres) in `src/db.ts`, opening one connection per request and closing it afterwards. Step 6 puts Hyperdrive in front of it without changing this code. The `DATABASE_URL` secret lives in `.dev.vars` locally (ignored by git) and in `wrangler secret put` for production. D1 stays for auth only, shared with step 4.

```bash
npm run migrate                    # apply db/migrations/*.sql in order (dev branch from .dev.vars)
npm run sql -- db/queries/anomalies.sql
npm run seed -- <orgId>            # copy the demo company's data into my own company
```

My migration runner prints the database host first, runs each file in its own transaction, and records it in `schema_migrations`. The primary key there is `filename`, so a file can never be recorded twice.

## The flat spreadsheet (`0001_staging_flat_sales.sql`)

`staging.flat_sales` holds a year of sales, from December 2025 to November 2026: 605 rows, 305 orders and 9 customers. Each row is one order line and repeats the customer's name, email and city and the product's name, category and price. A few cells even hold lists, such as `"Basmati Rice 5kg, Cooking Oil 1L"`.

`db/queries/anomalies.sql` shows the problems this causes. Its changes run inside `BEGIN … ROLLBACK`, so nothing is kept.

| Anomaly | What happened |
|---|---|
| Update | Karachi Foods appears with two cities (63 rows say Karachi and 21 say Hyderabad), because someone changed only some rows. Fixing it means updating 84 rows. Islamabad Grocers has two emails because of a typo in one row. |
| Insert | I cannot add a new product (Olive Oil) until someone buys it: `null value in column "order_no"`. |
| Delete | Deleting Sukkur Traders' only order also deletes the only record of that customer and of the product Saffron. |

## How I normalized it

### 1NF (`0002_first_normal_form.sql`)
**The rule:** one value per cell and no repeating groups.
**What broke it:** `product_name`, `category`, `unit_price` and `quantity` held comma lists in 3 rows.
**My fix:** in `staging.sales_1nf` each item gets its own row with a `line_no`, and the key is `(order_no, line_no)`. Text became real types (`numeric`, `integer`). The 605 rows became 608 lines.

### 2NF (`0003_second_normal_form.sql`)
**The rule:** with a composite key, every non key column depends on the whole key.
**What broke it:** `order_date`, `customer_name`, `customer_email` and `customer_city` depend only on `order_no`, which is just part of the key.
**My fix:** `staging.orders_2nf` has one row per order, and `staging.order_lines_2nf` holds the product, price and quantity for each line.

### 3NF (`0004_third_normal_form.sql`)
**The rule:** no non key column depends on another non key column.
**What broke it:** in orders, `customer_email` and `customer_city` depend on `customer_name`, and in lines, `category` depends on `product_name`.
**My fix:** the tables `customers`, `categories`, `products`, `orders` and `order_items`, with each fact stored once.

I settled the spreadsheet's conflicts once, in the migration, and the client still needs to confirm them. A customer's city and email take the value found on most rows (so Karachi Foods is in Karachi), and a product's `list_price` is its latest sale price (so Cooking Oil is 560).

### The copy I keep on purpose
`order_items.unit_price` copies the product's price at the time of sale, which breaks 3NF on purpose. Cooking Oil went from 520 to 560 on 1 July 2026. June's sales must stay at 520, otherwise past revenue would change every time the catalog changed. To check this, I confirmed that revenue is 1,960,330 in both the flat table and the normalized tables.

### Multi tenancy in the keys (book lesson 19.7)
Every business row has `org_id` (the company from step 4), and `org_id` is part of every primary key and every foreign key, for example `orders (org_id, order_id)` and `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`. This means a row can never point at another company's row. I tested it: an order in my company that points at the demo company's Karachi Foods customer fails with `violates foreign key constraint "orders_org_id_customer_id_fkey"`.

My constraints are `NOT NULL` everywhere, `CHECK` rules (positive prices and quantities, a valid email shape, name lengths and sensible dates), `UNIQUE (org_id, name)`, `(org_id, email)` and `(org_id, order_no)`, and indexes on the foreign keys.

The migrations load a demo company, `org_demo`. Running `npm run seed -- <orgId>` copies it into my own company, matching rows by their natural keys (name, email and order_no), so it is safe to run again.

## My ER diagram

```mermaid
erDiagram
    categories ||--o{ products : "groups"
    customers  ||--o{ orders : "places"
    orders     ||--|{ order_items : "contains"
    products   ||--o{ order_items : "sold as"

    categories {
        text org_id PK
        int category_id PK
        text name "UNIQUE per org"
    }
    products {
        text org_id PK
        int product_id PK
        int category_id FK
        text name "UNIQUE per org"
        numeric list_price "today's price"
    }
    customers {
        text org_id PK
        int customer_id PK
        text name "UNIQUE per org"
        text email "UNIQUE per org"
        text city
    }
    orders {
        text org_id PK
        int order_id PK
        text order_no "UNIQUE per org"
        int customer_id FK
        date order_date
    }
    order_items {
        text org_id PK
        int order_id PK
        int line_no PK
        int product_id FK
        int quantity
        numeric unit_price "copy on purpose"
    }
```

Every foreign key includes `org_id`.

## My tools (`src/sales.ts`, `src/index.ts`)

I removed the KV notes tools, resource and prompt from steps 2 to 4, along with the `NOTES` binding, and kept `list_company_members` for admins. I added three read only tools (`readOnlyHint: true`). Each one reads only the signed in user's company (`org_id = $1`), which comes from the verified token and never from tool input.

| Tool | Input | What it does |
|---|---|---|
| `describe_schema` | none | Lists the tables, columns, types and PK, FK, UNIQUE and CHECK constraints, and how many rows my company has in each |
| `answer_business_question` | `question` (one of 10), `limit` (1 to 50, ranked questions only) | Answers `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `orders_per_customer`, `slow_moving_products`, `price_changes` or `inactive_customers`, each with a fixed, parameterized query |
| `compare_designs` | `comparison` (one of 4) | Asks `customer_cities`, `customer_emails`, `product_prices` or `revenue_total` of both `staging.flat_sales` and the normalized tables, and lists the anomalies found |

The model never sends SQL, it can only pick a name from a list. `staging.flat_sales` is the shared sample spreadsheet that all demo data is seeded from, so it holds no company's own data, while the normalized side is always my company only. Database errors give the model a short message it can recover from, and the details go to the log.

## What my tests prove (`test/step05.test.ts`, 14 tests)

These include step 4's auth, security and role tests. On top of those, they show that only the 3 sales tools and the admin tool are listed, all read only. `describe_schema` returns the 5 tables, with `org_id` in every primary key. A question that is not on the list (`"SELECT * FROM customers"`) is refused. `compare_designs` finds Karachi Foods' two cities, and a new company's normalized side is empty. For **cross tenant** safety, Ali's company gets its one sale back, while Sara's company sees no rows from Ali or the demo company in any question and 0 rows in every table. The database also refuses an order in Sara's company that points at Ali's customer, thanks to the composite foreign key.

The tests use the Neon `dev` branch from `.dev.vars` and delete the data they create.

## What I fixed after testing in the clients

**Future dates.** Claude noticed that the last orders were dated 30 November 2026, "two days from now". I wrote migration `0005_no_future_orders.sql` to move orders after 27 November to 27 November. It had to be a new migration, because 0001 had already run on both branches and I never edit applied migrations.

**Currency.** ChatGPT labelled amounts as PKR while Claude said "no currency is stored". Now the tool description and summary say amounts are in PKR, so both clients agree.

**A schema portability warning.** The Inspector warned about `answer_business_question` and `compare_designs`, because `z.record` emits `propertyNames`, which some clients do not support. Rows now use `z.object({}).catchall(...)`, which emits only `additionalProperties`.

**Sign in failed after deploying.** Step 4's deployed `BETTER_AUTH_SECRET` did not match `.dev.vars`, so step 5 could not decrypt the shared signing key (`Failed to decrypt private key` in `wrangler tail`). I set the same secret on both, cleared the old key (`DELETE FROM jwks`) and reconnected.

## My screenshots

`claude.png` and `claude-schema-keys.png` show Claude explaining the schema and keys. `claude-monthly-revenue.png`, `claude-monthly-revenue-table.png`, `claude-top-customers.png` and `claude-price-changes.png` show business questions in Claude, and `claude-two-cities.png` and `claude-two-cities-answer.png` show why the spreadsheet gave Karachi Foods two cities. `chatgpt.png` and the `chatgpt-schema-*.png` files show ChatGPT explaining the schema, and `chatgpt-monthly-revenue*.png`, `chatgpt-top-customers.png`, `chatgpt-price-changes.png` and `chatgpt-two-cities.png` show the same questions in ChatGPT. `inspector-connected.png`, `inspector-describe-schema.png`, `inspector-compare-emails.png` and `inspector-list-members.png` show my deployed server in the MCP Inspector.

My reflection for this step is in [REFLECTION.md](REFLECTION.md).
