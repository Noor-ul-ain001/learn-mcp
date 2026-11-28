# Step 05 Notes: Relational databases on Neon

**Live MCP URL:** https://learn-mcp-step-05.awaismudasir10.workers.dev/mcp

## Setup

- Neon project `step5`, branches: `production` → `step-05` (graded, don't experiment here) → `dev` (experiments).
- Driver: `pg` (node-postgres) in `src/db.ts`: one connection per request, closed after. Step 6 puts Hyperdrive in front of it without changing the code.
- Secret: `DATABASE_URL`, in `.dev.vars` locally (git-ignored) and `wrangler secret put` for production. D1 stays for auth only (shared with step 4).

```bash
npm run migrate                    # apply db/migrations/*.sql in order (dev branch from .dev.vars)
npm run sql -- db/queries/anomalies.sql
npm run seed -- <orgId>            # copy the demo company's data into my own company
```

The migration runner prints the database host first, runs each file in one transaction, and records it in `schema_migrations` (primary key `filename`, so a file can never be recorded twice).

## The flat spreadsheet (`0001_staging_flat_sales.sql`)

`staging.flat_sales`: a year of sales (Dec 2025 to Nov 2026), 605 rows, 305 orders, 9 customers. Each row is one order line and repeats the customer's name, email and city and the product's name, category and price. A few cells hold lists (`"Basmati Rice 5kg, Cooking Oil 1L"`).

Anomalies, shown by `db/queries/anomalies.sql` (changes run inside `BEGIN … ROLLBACK`):

| Anomaly | What happened |
|---|---|
| Update | Karachi Foods appears with two cities (63 rows Karachi, 21 rows Hyderabad), because someone changed only some rows. Fixing it means updating 84 rows. Islamabad Grocers has two emails because of a typo in one row. |
| Insert | A new product (Olive Oil) can't be added before someone buys it: `null value in column "order_no"`. |
| Delete | Deleting Sukkur Traders' only order also deletes the only record of the customer and of the product Saffron. |

## Normalization walkthrough

### 1NF (`0002_first_normal_form.sql`)
**Rule:** one value per cell, no repeating groups.
**Breaks it:** `product_name`, `category`, `unit_price`, `quantity` hold comma lists in 3 rows.
**Fix:** `staging.sales_1nf`: each item gets its own row with `line_no`; key `(order_no, line_no)`. Text becomes real types (`numeric`, `integer`). 605 rows → 608 lines.

### 2NF (`0003_second_normal_form.sql`)
**Rule:** with a composite key, every non-key column depends on the whole key.
**Breaks it:** `order_date`, `customer_name`, `customer_email`, `customer_city` depend only on `order_no` (part of the key).
**Fix:** `staging.orders_2nf` (one row per order) and `staging.order_lines_2nf` (product, price, quantity per line).

### 3NF (`0004_third_normal_form.sql`)
**Rule:** no non-key column depends on another non-key column.
**Breaks it:** in orders, `customer_email` and `customer_city` depend on `customer_name`; in lines, `category` depends on `product_name`.
**Fix:** `customers`, `categories`, `products`, `orders`, `order_items`, each fact stored once.

Conflicts from the spreadsheet were settled once, in the migration, and need the client's confirmation: a customer's city and email take the value found on most rows (Karachi Foods = Karachi), and a product's `list_price` is its latest sale price (Cooking Oil = 560).

### The copy we keep on purpose
`order_items.unit_price` copies the product's price at the time of sale, which breaks 3NF on purpose. Cooking Oil went from 520 to 560 on 1 July 2026; June's sales must stay at 520, or past revenue would change every time the catalog changes. Check: revenue is 1,960,330 in both the flat table and the normalized tables.

### Multi-tenancy in the keys (book lesson 19.7)
Every business row has `org_id` (the company from step 4), and `org_id` is part of every primary key and every foreign key, for example `orders (org_id, order_id)` and `FOREIGN KEY (org_id, customer_id) REFERENCES customers (org_id, customer_id)`. So a row can never point at another company's row. Tested: an order in my company that points at the demo company's Karachi Foods customer fails with `violates foreign key constraint "orders_org_id_customer_id_fkey"`.

Constraints: `NOT NULL` everywhere, `CHECK` (positive prices and quantities, email shape, name lengths, sane dates), `UNIQUE (org_id, name)` / `(org_id, email)` / `(org_id, order_no)`, plus indexes on the foreign keys.

Data: migrations load the demo company `org_demo`; `npm run seed -- <orgId>` copies it into my own company, matching rows by natural keys (name, email, order_no), safe to re-run.

## ER diagram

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

## Tools (`src/sales.ts`, `src/index.ts`)

The KV notes tools, resource and prompt from steps 2 to 4 are gone (and the `NOTES` binding); `list_company_members` (admin only) stays. Three new read-only tools (`readOnlyHint: true`), each reading only the signed-in user's company (`org_id = $1`, from the verified token, never from tool input):

| Tool | Input | What it does |
|---|---|---|
| `describe_schema` | none | Tables, columns, types, PK/FK/UNIQUE/CHECK constraints, and how many rows my company has in each |
| `answer_business_question` | `question` (enum of 10), `limit` (1-50, ranked questions only) | `monthly_revenue`, `top_products`, `best_customers`, `revenue_by_category`, `revenue_by_city`, `average_order_value`, `orders_per_customer`, `slow_moving_products`, `price_changes`, `inactive_customers`, each a fixed, parameterized query |
| `compare_designs` | `comparison` (enum of 4) | `customer_cities`, `customer_emails`, `product_prices`, `revenue_total`: the same question on `staging.flat_sales` and the normalized tables, plus the anomalies found |

The model never sends SQL: it can only pick a name from an enum. `staging.flat_sales` is the shared sample spreadsheet all demo data is seeded from, so it holds no company's own data; the normalized side is always my company only. Database errors return a short, recoverable message to the model, and the details go to the log.

## Tests (`test/step05.test.ts`, 14 tests)

Step 4's auth, security and role tests, plus:
- only the 3 sales tools and the admin tool are listed, all read-only
- `describe_schema` returns the 5 tables, with `org_id` in every primary key
- a question that isn't on the list (`"SELECT * FROM customers"`) is refused
- `compare_designs` finds Karachi Foods' two cities, and a new company's normalized side is empty
- **cross-tenant:** Ali's company gets its one sale back; Sara's company sees no rows from Ali or the demo company in any question, and 0 rows in every table
- **cross-tenant:** the database refuses an order in Sara's company that points at Ali's customer (composite foreign key)

Tests use the Neon `dev` branch from `.dev.vars` and delete the data they create.

## Fixes after testing in the clients

- **Future dates:** Claude noticed the last orders were dated 30 November 2026, "two days from now". Migration `0005_no_future_orders.sql` moves orders after 27 November to 27 November (a new migration, because 0001 had already run on both branches and applied migrations are never edited).
- **Currency:** ChatGPT labelled amounts PKR and Claude said "no currency is stored". The tool description and summary now say amounts are in PKR, so both clients agree.
- **Schema portability warning:** the Inspector warned on `answer_business_question` and `compare_designs`, because `z.record` emits `propertyNames`, which some clients don't support. Rows now use `z.object({}).catchall(...)`, which emits only `additionalProperties`.
- **Login failed after deploy:** step 4's deployed `BETTER_AUTH_SECRET` didn't match `.dev.vars`, so step 5 couldn't decrypt the shared signing key (`Failed to decrypt private key` in `wrangler tail`). Set the same secret on both, cleared the old key (`DELETE FROM jwks`), and reconnected.

## Screenshots

- `claude.png`, `claude-schema-keys.png`: Claude explains the schema and keys
- `claude-monthly-revenue.png`, `claude-monthly-revenue-table.png`, `claude-top-customers.png`, `claude-price-changes.png`: business questions in Claude
- `claude-two-cities.png`, `claude-two-cities-answer.png`: why the spreadsheet gave Karachi Foods two cities
- `chatgpt.png`, `chatgpt-schema-*.png`: ChatGPT explains the schema
- `chatgpt-monthly-revenue*.png`, `chatgpt-top-customers.png`, `chatgpt-price-changes.png`, `chatgpt-two-cities.png`: the same questions in ChatGPT
- `inspector-connected.png`, `inspector-describe-schema.png`, `inspector-compare-emails.png`, `inspector-list-members.png`: the deployed server in the MCP Inspector
