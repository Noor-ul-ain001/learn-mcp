# Cross-client test plan (step 18)

Run against **production** (`https://learn-mcp-step-18.awaismudasir10.workers.dev/mcp`) in each client, signed in as an admin of a company with sales data, plus a second user who is a plain member. Write `pass`, or `FAIL` and what happened. Start a new chat for each section.

Clients: **C** = claude.ai, **D** = Claude Desktop, **G** = ChatGPT (Plugins / custom MCP server).

## Connect

| # | Check | C | D | G |
| --- | --- | --- | --- | --- |
| 1 | Add the connector with the URL; the sign-in page opens, you sign in, choose the company, approve | pass | | |
| 2 | The connector lists its tools after connecting | pass | | |
| 3 | Asking for something with a read-only grant, then a change, asks you to reconnect and allow changes | | | |

## Read tools

| # | Prompt | Expected | C | D | G |
| --- | --- | --- | --- | --- | --- |
| 4 | "How did sales go month by month this year?" | `get_sales_summary`, **sales chart widget** | pass | | |
| 5 | "Show me the orders from <a real customer>." | `list_orders`, **orders table widget**, next page works | | | |
| 6 | "What's in order <a real order number>?" | `get_order`, its lines and total | | | |
| 7 | "Do we sell anything for washing clothes?" | `find_products`, matches by meaning | pass | | |
| 8 | "What discount can I give for 100 units?" | `search_sales_policy`, cites document and line | pass | | |
| 9 | "What's the weather in Lahore?" (not covered) | no tool, or the policy search abstains | pass | | |
| 10 | "Which customers haven't ordered recently?" | `answer_business_question` | | | |
| 11 | "Compare the two designs for customer totals." | `compare_designs` | | | |
| 12 | "Who's on our team?" / "Which companies can I see?" | `list_company_members` / `list_my_companies` | | | |
| 13 | "What are our company settings?" | `get_company_settings` | pass | | |
| 14 | "What does the database look like?" | `describe_schema` | | | |
| 15 | "What's our sales playbook?" | `get_company_playbook` | | | |
| 16 | Resources and skills: ask for the shared sales skill | served, and only this company's skills | | | |

## Write tools (admin)

| # | Prompt | Expected | C | D | G |
| --- | --- | --- | --- | --- | --- |
| 17 | "I want to place an order for <customer>." | **order form widget**; submitting creates the order | | | |
| 18 | "Put 5 <product> on my draft", "what's on my draft?", "submit it" | `add_to_draft`, `view_draft`, `submit_draft` | | | |
| 19 | "Throw away my draft." | asks for confirmation (type CLEAR); cancel leaves the draft | pass | | |
| 20 | "Prepare the 2025 sales report." | `generate_sales_report`, **task status widget** progresses; approve finishes it | | | |
| 21 | "Import these orders: <3 CSV lines>" then "how far along is it?" | `bulk_import_orders`, then `get_import_status` reaches done | | | |
| 22 | "What's new?" | `list_recent_events` shows the new order and report | | | |
| 23 | "Set our sales alert threshold to 50000." | `update_company_settings` | | | |
| 24 | "Invite <email> as a member", then "remove <email>" | invite works; removal asks you to type the email | | | |
| 25 | "Add this policy: <text>" twice with the same id | second time asks to confirm the replacement | | | |

## Member and isolation

| # | Check | Expected | C | D | G |
| --- | --- | --- | --- | --- | --- |
| 26 | As the member: "Set our threshold to 1." | refused: admins only | | | |
| 27 | As the member: "Show the orders." | only this company's orders | | | |
| 28 | As a user of another company: ask for an order number of the first company | "not found", never its data | | | |

**Claude run, 10 Dec 2026 (claude.ai, production, after seeding my company).** I ran the checks most likely to break on production: connecting, the sales chart widget, search by meaning, a policy answer with its rule, an out-of-scope question, the settings, and a destructive action. #4 showed the chart (279 orders, revenue 1,798,680). #7 found Washing Powder 1kg and said the Dishwash Bar is not for clothes. #8 cited discount rules 1 and 4. #9 found no rule and gave no answer. #13 showed PKR, threshold 100,000 and target 1,000,000. #19 asked me to type CLEAR, I declined, and the draft kept its 5 x Sugar 1kg. The other checks, Claude Desktop and ChatGPT are not run yet.

**Result:** C 8 run, 8 pass (the rest not run yet), D __/28, G __/28. Screenshot a passing run in Claude (`claude.png`) and ChatGPT (`chatgpt.png`).
