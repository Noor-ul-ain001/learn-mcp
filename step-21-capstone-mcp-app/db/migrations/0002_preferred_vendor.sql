-- 0002: har product ka "preferred vendor" (jis se aam taur par mangwaya jata hai). suggest_reorders isi se kam stock ko
-- vendor-war requests mein baant-ta hai. Nullable: purane products bina vendor ke bhi chalte hain (woh "vendor chuno" mein
-- aate hain). Composite foreign key: vendor usi company ka hona chahiye (doosri company ka vendor link nahi ho sakta).
ALTER TABLE products ADD COLUMN preferred_vendor_id int;
ALTER TABLE products ADD CONSTRAINT products_preferred_vendor_fk
  FOREIGN KEY (org_id, preferred_vendor_id) REFERENCES vendors (org_id, vendor_id);
