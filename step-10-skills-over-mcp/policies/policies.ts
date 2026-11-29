// Do companies ki sales policies (sample, made-up). Har document numbered rules ki list: ek rule = ek passage.
// "north" ki discount limit 10%, "south" ki 5% (step ka ask: ek company ki limit kam).
// npm run embed inhein companies.ts ke hisaab se asli companies mein load karta hai; eval aur tests bhi yahi use karte hain.

export type PolicyDoc = { documentId: string; title: string; text: string };
export type PolicySet = "north" | "south";

export const POLICIES: Record<PolicySet, PolicyDoc[]> = {
  north: [
    {
      documentId: "discounts",
      title: "Discount policy",
      text: `# Discount policy
1. Sales reps may give a discount of up to 10% on any single order without approval.
2. Discounts above 10% need written approval from the sales manager before the order is placed.
3. Orders above PKR 100,000 get an automatic 3% volume discount, which counts towards the 10% limit.
4. Discounts never apply to Saffron or other premium spices.
5. A discount, once invoiced, cannot be added later to an order that was already delivered.`,
    },
    {
      documentId: "returns",
      title: "Returns policy",
      text: `# Returns policy
1. Customers may return unopened goods within 14 days of delivery for a full refund.
2. Damaged or broken goods must be reported within 48 hours of delivery, with a photo.
3. Goods past their expiry date at delivery are replaced free of charge.
4. Opened food items cannot be returned unless they are damaged or expired.
5. Refunds are paid as credit on the customer's next invoice, not in cash.`,
    },
    {
      documentId: "credit-terms",
      title: "Credit terms",
      text: `# Credit terms
1. New customers pay cash on delivery for their first three orders.
2. Approved customers get 30 days of credit from the invoice date.
3. The credit limit for a retailer is PKR 250,000 of unpaid invoices.
4. A customer with an invoice more than 15 days overdue gets no new orders until it is paid.
5. Late payments over 60 days are passed to the finance team for collection.`,
    },
  ],
  south: [
    {
      documentId: "discounts",
      title: "Discount policy",
      text: `# Discount policy
1. Sales reps may give a discount of up to 5% on any single order without approval.
2. Discounts above 5% need approval from the regional director by email.
3. Festival season orders (Ramadan and Eid) may get an extra 2% discount on rice, flour and oil.
4. Discounts never apply to orders below PKR 5,000.`,
    },
    {
      documentId: "returns",
      title: "Returns policy",
      text: `# Returns policy
1. Customers may return unopened goods within 7 days of delivery.
2. Damaged goods must be reported on the day of delivery to the driver.
3. A 10% restocking fee is charged on returns that are not damaged.
4. Refunds are paid by bank transfer within 10 working days.`,
    },
    {
      documentId: "credit-terms",
      title: "Credit terms",
      text: `# Credit terms
1. All customers pay within 15 days of the invoice date.
2. The credit limit for any customer is PKR 100,000 of unpaid invoices.
3. Invoices paid within 5 days get a 1% early payment discount.
4. Customers with an overdue invoice must pay cash on delivery until it is cleared.`,
    },
  ],
};

/** Product descriptions, naam se (har company ke products ke naam demo data jaise hain). */
export const PRODUCT_DESCRIPTIONS: Record<string, string> = {
  "Black Tea 950g": "Strong loose black tea leaves for brewing doodh patti and chai with milk.",
  "Mango Juice 1L": "Sweet ready-to-drink mango fruit juice in a carton, served chilled.",
  "Iodized Salt 800g": "Fine table salt with added iodine for everyday cooking and seasoning.",
  "Sugar 1kg": "White refined sugar for sweetening tea, desserts and baking.",
  "Basmati Rice 5kg": "Long grain aromatic rice for biryani, pulao and plain boiled rice.",
  "Wheat Flour 10kg": "Whole wheat atta for making roti, chapati and paratha dough.",
  "Dishwash Bar": "Soap bar for washing dishes, pots and pans, cuts through grease.",
  "Washing Powder 1kg": "Laundry detergent powder for washing clothes by hand or in a machine.",
  "Cooking Oil 1L": "Vegetable cooking oil for frying, sauteing and deep frying.",
  "Ghee 1kg": "Clarified butter fat for rich curries, halwa and frying parathas.",
  "Chickpeas 1kg": "Dried white chickpeas (chana) for chole, salads and hummus.",
  "Red Lentils 1kg": "Split red lentils (masoor daal) that cook quickly into a soft daal.",
  "Saffron 1g": "Premium saffron threads that give colour and aroma to biryani and desserts.",
};
