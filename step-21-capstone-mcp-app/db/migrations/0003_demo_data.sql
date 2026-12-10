-- 0003: the demo company's sample data (org_demo), the source that
-- scripts/seed-my-company.ts and the tests copy into a real company
-- (db/seed-steps.ts). A small Pakistani FMCG distributor: five suppliers,
-- sixteen products, 90 days of stock history, one received purchase order and
-- one sent and awaiting delivery. Several products end below their reorder
-- point on purpose, so the reorder screens have something to show.
--
-- Row-level security is forced even for the owner, so the company is set first
-- (local to this migration's transaction).
select set_config('app.tenant_id', 'org_demo', true);

insert into suppliers (org_id, name, email, lead_time_days, terms) values
  ('org_demo', 'Punjab Oil Mills',        'orders@punjaboil.example',   5, 'Net 30. Free delivery over PKR 100,000. Damaged bottles credited if reported within 48 hours.'),
  ('org_demo', 'Sindh Rice Traders',      'sales@sindhrice.example',    7, 'Net 15. 2% discount for payment within 7 days. Minimum order 20 bags.'),
  ('org_demo', 'Karachi FMCG Wholesale',  'po@karachifmcg.example',     3, 'Cash on delivery. Returns accepted for unopened cartons within 14 days.'),
  ('org_demo', 'Lahore Household Supply', 'orders@lhrhousehold.example', 10, 'Net 45. Delivery charge PKR 2,500 below PKR 50,000.'),
  ('org_demo', 'Northern Tea Co',         'trade@northerntea.example', 14, 'Net 30. Prices fixed for the season; order in full cartons of 24.');

create temp table demo_products (sku text, name text, unit text, unit_cost numeric, reorder_point int, reorder_qty int, supplier text, opening int, rate int, every int) on commit drop;
insert into demo_products values
  ('OIL-1L',     'Cooking Oil 1L',            'bottle', 560,  60, 240, 'Punjab Oil Mills',        300, 4, 1),
  ('OIL-5L',     'Cooking Oil 5L',            'can',    2650, 20,  60, 'Punjab Oil Mills',         80, 1, 1),
  ('RICE-5KG',   'Basmati Rice 5kg',          'bag',    1850, 40, 120, 'Sindh Rice Traders',      200, 3, 1),
  ('RICE-25KG',  'Sella Rice 25kg',           'sack',   8200, 10,  30, 'Sindh Rice Traders',       45, 1, 2),
  ('DAAL-1KG',   'Masoor Daal 1kg',           'pack',   420,  40, 150, 'Sindh Rice Traders',      160, 2, 1),
  ('SUGAR-1KG',  'Sugar 1kg',                 'pack',   165, 100, 400, 'Karachi FMCG Wholesale',  500, 7, 1),
  ('ATTA-10KG',  'Chakki Atta 10kg',          'bag',    1300, 30, 100, 'Karachi FMCG Wholesale',  150, 2, 1),
  ('BISC-CTN',   'Biscuits Carton (24)',      'carton', 1150, 15,  40, 'Karachi FMCG Wholesale',   60, 1, 1),
  ('WATER-6PK',  'Mineral Water 1.5L x6',     'pack',   540,  50, 200, 'Karachi FMCG Wholesale',  400, 5, 1),
  ('SALT-800G',  'Iodised Salt 800g',         'pack',   70,   50, 200, 'Karachi FMCG Wholesale',  260, 3, 1),
  ('KETCH-800G', 'Tomato Ketchup 800g',       'bottle', 640,  20,  60, 'Karachi FMCG Wholesale',   70, 1, 1),
  ('MILK-400G',  'Milk Powder 400g',          'tin',    1250, 20,  60, 'Karachi FMCG Wholesale',   90, 1, 1),
  ('SOAP-DISH',  'Dish Soap 500ml',           'bottle', 290,  30, 120, 'Lahore Household Supply', 150, 1, 1),
  ('POWDER-1KG', 'Laundry Powder 1kg',        'pack',   520,  25, 100, 'Lahore Household Supply',  90, 1, 1),
  ('TEA-900G',   'Black Tea 900g',            'pack',   1450, 25,  80, 'Northern Tea Co',         120, 1, 1),
  ('TEA-GREEN',  'Green Tea 25 bags',         'box',    380,  15,  60, 'Northern Tea Co',          40, 1, 2);

insert into products (org_id, sku, name, unit, unit_cost, reorder_point, reorder_qty, supplier_id)
select 'org_demo', d.sku, d.name, d.unit, d.unit_cost, d.reorder_point, d.reorder_qty, s.supplier_id
from demo_products d join suppliers s on s.org_id = 'org_demo' and s.name = d.supplier
order by d.sku;

-- The opening stock count, 90 days ago.
insert into stock_movements (org_id, product_id, quantity, kind, note, recorded_by, recorded_at)
select 'org_demo', p.product_id, d.opening, 'count', 'Opening stock count', 'demo', now() - interval '90 days'
from demo_products d join products p on p.org_id = 'org_demo' and p.sku = d.sku;

-- Sales over the last 60 days.
insert into stock_movements (org_id, product_id, quantity, kind, recorded_by, recorded_at)
select 'org_demo', p.product_id, -d.rate, 'sale', 'demo', now() - make_interval(days => 61 - day) + interval '10 hours'
from demo_products d
join products p on p.org_id = 'org_demo' and p.sku = d.sku
cross join generate_series(1, 60) as day
where day % d.every = 0;

-- PO-0001: oil, approved, sent and received 30 days ago.
insert into purchase_orders (org_id, po_number, supplier_id, status, request_key, created_by, created_at, decided_by, decided_at, sent_at, expected_on, received_by, received_at)
select 'org_demo', 'PO-0001', s.supplier_id, 'received', '00000000-0000-4000-8000-000000000001', 'demo', now() - interval '38 days', 'demo', now() - interval '37 days', now() - interval '37 days', (now() - interval '32 days')::date, 'demo', now() - interval '30 days'
from suppliers s where s.org_id = 'org_demo' and s.name = 'Punjab Oil Mills';
-- PO-0002: sugar and biscuits, sent 3 days ago, due in 2 days.
insert into purchase_orders (org_id, po_number, supplier_id, status, request_key, created_by, created_at, decided_by, decided_at, sent_at, expected_on)
select 'org_demo', 'PO-0002', s.supplier_id, 'sent', '00000000-0000-4000-8000-000000000002', 'demo', now() - interval '4 days', 'demo', now() - interval '3 days', now() - interval '3 days', (now() + interval '2 days')::date
from suppliers s where s.org_id = 'org_demo' and s.name = 'Karachi FMCG Wholesale';

insert into purchase_order_lines (org_id, po_id, line_no, product_id, quantity, unit_cost)
select 'org_demo', po.po_id, l.line_no, p.product_id, l.quantity, p.unit_cost
from (values ('PO-0001', 1, 'OIL-1L', 120), ('PO-0002', 1, 'SUGAR-1KG', 400), ('PO-0002', 2, 'BISC-CTN', 40)) as l(po_number, line_no, sku, quantity)
join purchase_orders po on po.org_id = 'org_demo' and po.po_number = l.po_number
join products p on p.org_id = 'org_demo' and p.sku = l.sku;

insert into stock_movements (org_id, product_id, quantity, kind, note, po_id, recorded_by, recorded_at)
select 'org_demo', l.product_id, l.quantity, 'receipt', 'Delivery for PO-0001', l.po_id, 'demo', now() - interval '30 days'
from purchase_order_lines l join purchase_orders po on po.org_id = l.org_id and po.po_id = l.po_id
where l.org_id = 'org_demo' and po.po_number = 'PO-0001';
