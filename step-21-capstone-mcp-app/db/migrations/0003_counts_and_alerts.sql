-- 0003: stock counts aur write-offs (adjust_stock), aur roz ka low-stock alert (stock.low event).
--
-- 1. Movement ki do nayi wajahein: 'count' (cycle count: gina hua maal system se alag nikla) aur 'write_off'
--    (toota, chori, expire). Purani 'adjustment' wajah purane data ke liye rehti hai.
-- 2. Har movement par kis ne (recorded_by) aur kyun (note, untrusted text). Purani rows par NULL. Movements ab bhi
--    sirf INSERT hote hain (grant badla nahi): galti ka ilaaj ek naya ulta movement hai, purana mitana nahi.
-- 3. events.name mein 'stock.low' (scheduled scan, service identity se).
ALTER TABLE stock_movements DROP CONSTRAINT stock_movements_reason_check;
ALTER TABLE stock_movements ADD CONSTRAINT stock_movements_reason_check
  CHECK (reason IN ('opening', 'delivery', 'installation', 'adjustment', 'count', 'write_off'));
ALTER TABLE stock_movements ADD COLUMN recorded_by text CHECK (recorded_by IS NULL OR length(recorded_by) <= 100);
ALTER TABLE stock_movements ADD COLUMN note text CHECK (note IS NULL OR length(note) <= 500);

-- Forecast har product ke pichhle 90 din ke installation movements parhta hai: is index se woh tez rehta hai.
CREATE INDEX stock_movements_usage_idx ON stock_movements (org_id, product_id, at) WHERE reason = 'installation';

ALTER TABLE events DROP CONSTRAINT events_name_check;
ALTER TABLE events ADD CONSTRAINT events_name_check
  CHECK (name IN ('po.approved', 'shipment.delayed', 'delivery.received', 'job.completed', 'approval.overdue', 'stock.low'));
