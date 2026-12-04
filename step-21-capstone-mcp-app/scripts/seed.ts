// npm run seed -- <orgId> [profile]: ek company ko demo data (departments, vendors, products, opening stock, technicians,
// settings). Company ka id: sign up karo, phir list_my_companies ya D1 (member.organizationId).
//   profile "solar" (default): Sunrise Solar, Lahore. "cool": CoolBreeze AC, Karachi. Do alag profiles = do sample
//   companies jin ka data bilkul alag, cross-tenant demo ke liye.
// OWNER_DATABASE_URL (.env) se: dev branch. Production ke liye: OWNER_DATABASE_URL=<main branch owner URL> npm run seed -- ...
// Dobara chalao to kuch dobara nahi banta (ON CONFLICT DO NOTHING; stock sirf pehli dafa).
import pg from "pg";

const [orgId, profile = "solar"] = process.argv.slice(2);
const url = process.env.OWNER_DATABASE_URL;
if (!orgId || !url) {
  console.error("Usage: npm run seed -- <orgId> [solar|cool]   (OWNER_DATABASE_URL in .env or the shell)");
  process.exit(1);
}

const PROFILES = {
  solar: {
    departments: [["Installations", 3_000_000], ["Retail Counter", 800_000], ["Service", 400_000]] as const,
    vendors: [
      ["Jinko Solar Distributor", "jinko@example.com", "China", 21, "Payment 30% advance, 70% on bill of lading."],
      ["Growatt Pakistan", "sales@example.com", "Pakistan", 5, null],
      ["Karachi Cables & Co", null, "Pakistan", 2, "Prices valid for 15 days."],
    ] as const,
    products: [
      // sku, name, category, unit cost, reorder point, opening stock, preferred vendor (vendors ki list mein index)
      ["SP-550", "Jinko 550W Mono Panel", "solar_panel", 28_000, 40, 120, 0],
      ["SP-585", "Longi 585W Bifacial Panel", "solar_panel", 32_500, 30, 18, 0],
      ["INV-6K", "Growatt 6kW Hybrid Inverter", "inverter", 165_000, 4, 6, 1],
      ["INV-10K", "Growatt 10kW On-Grid Inverter", "inverter", 240_000, 3, 2, 1],
      ["BAT-5", "Pylontech 5kWh Lithium Battery", "battery", 310_000, 3, 5, 1],
      ["CBL-6", "6mm DC Cable (100m)", "accessory", 15_000, 10, 25, 2],
      ["STR-R", "Rooftop Mounting Structure (per kW)", "accessory", 9_000, 20, 14, 2],
    ] as const,
    technicians: [["Bilal Ahmed", "solar"], ["Sana Tariq", "both"], ["Usman Ali", "solar"], ["Hamza Khan", "ac"]] as const,
    settings: { finance: 250_000, approvalHours: 24, slaHours: 72 },
  },
  cool: {
    departments: [["Field Service", 1_500_000], ["Showroom", 600_000]] as const,
    vendors: [
      ["Gree Pakistan", "trade@example.com", "Pakistan", 4, null],
      ["Haier Wholesale", null, "Pakistan", 7, "Free delivery above 10 units."],
    ] as const,
    products: [
      ["AC-1T", "Gree 1 Ton Inverter AC", "ac_unit", 145_000, 6, 9, 0],
      ["AC-15T", "Haier 1.5 Ton Inverter AC", "ac_unit", 175_000, 6, 4, 1],
      ["KIT-CU", "Copper Pipe Kit (3m)", "accessory", 6_500, 15, 40, 0],
      ["STB-1", "Voltage Stabilizer 5kVA", "accessory", 18_000, 8, 7, 1],
    ] as const,
    technicians: [["Asif Raza", "ac"], ["Nadia Shah", "ac"]] as const,
    settings: { finance: 150_000, approvalHours: 48, slaHours: 48 },
  },
};

const p = PROFILES[profile as keyof typeof PROFILES];
if (!p) {
  console.error(`Unknown profile "${profile}". Use solar or cool.`);
  process.exit(1);
}

const db = new pg.Client({ connectionString: url });
await db.connect();
console.log(`Database: ${new URL(url).hostname}${new URL(url).pathname} · company ${orgId} · profile ${profile}`);
try {
  await db.query("BEGIN");
  await db.query(
    `INSERT INTO company_settings (org_id, finance_threshold, approval_hours, sla_hours) VALUES ($1, $2, $3, $4) ON CONFLICT (org_id) DO NOTHING`,
    [orgId, p.settings.finance, p.settings.approvalHours, p.settings.slaHours],
  );
  for (const [name, budget] of p.departments) await db.query(`INSERT INTO departments (org_id, name, monthly_budget) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [orgId, name, budget]);
  for (const [name, email, country, lead, notes] of p.vendors) {
    await db.query(`INSERT INTO vendors (org_id, name, email, country, lead_time_days, notes) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING`, [orgId, name, email, country, lead, notes]);
  }
  for (const [sku, name, category, cost, reorder, opening, vendorIndex] of p.products) {
    const r = await db.query<{ product_id: number }>(
      `INSERT INTO products (org_id, sku, name, category, unit_cost, reorder_point) VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING RETURNING product_id`,
      [orgId, sku, name, category, cost, reorder],
    );
    if (r.rows[0]) await db.query(`INSERT INTO stock_movements (org_id, product_id, qty_delta, reason) VALUES ($1, $2, $3, 'opening')`, [orgId, r.rows[0].product_id, opening]);
    // Preferred vendor (suggest_reorders isi se groups banata hai). Pehle se seeded company par bhi lagta hai.
    await db.query(
      `UPDATE products SET preferred_vendor_id = (SELECT vendor_id FROM vendors WHERE org_id = $1 AND name = $3) WHERE org_id = $1 AND sku = $2 AND preferred_vendor_id IS NULL`,
      [orgId, sku, p.vendors[vendorIndex][0]],
    );
  }
  for (const [name, skill] of p.technicians) await db.query(`INSERT INTO technicians (org_id, name, skill) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [orgId, name, skill]);

  // Demo history (sirf pehli dafa, ref "DEMO-..." se pehchani jati hai): pichhle 60 din ki installations, taake stock
  // forecast ke paas roz ka use ho. Har install ke liye utna hi maal pehle "opening" mein, taake aaj ka stock wahi rahe.
  const seeded = await db.query(`SELECT 1 FROM stock_movements WHERE org_id = $1 AND ref LIKE 'DEMO-%' LIMIT 1`, [orgId]);
  if (!seeded.rows[0]) {
    const products = await db.query<{ product_id: number; reorder_point: number }>(`SELECT product_id, reorder_point FROM products WHERE org_id = $1`, [orgId]);
    for (const pr of products.rows) {
      // Roz ka use reorder point ke hisaab se (bara reorder point = tez chalne wala product), har 3 din ek install.
      const perInstall = Math.max(1, Math.round(pr.reorder_point / 6));
      let total = 0;
      for (let day = 57; day >= 3; day -= 3) {
        total += perInstall;
        await db.query(
          `INSERT INTO stock_movements (org_id, product_id, qty_delta, reason, ref, at) VALUES ($1, $2, $3, 'installation', $4, now() - make_interval(days => $5))`,
          [orgId, pr.product_id, -perInstall, `DEMO-${day}`, day],
        );
      }
      await db.query(`INSERT INTO stock_movements (org_id, product_id, qty_delta, reason, at) VALUES ($1, $2, $3, 'opening', now() - interval '60 days')`, [orgId, pr.product_id, total]);
    }
    console.log("✓ Added 60 days of demo installation history (for the stock forecast).");
  }
  await db.query("COMMIT");
  console.log(`✓ Seeded ${p.departments.length} departments, ${p.vendors.length} vendors, ${p.products.length} products (with opening stock), ${p.technicians.length} technicians.`);
} catch (err) {
  await db.query("ROLLBACK");
  throw err;
} finally {
  await db.end();
}
