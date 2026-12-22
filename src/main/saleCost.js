// What an item cost us when it is sold, for profit reports.
//  - Tax invoice: the GST paid on the purchase is claimed back, so the cost is the landed cost without GST: the
//    "Landed" shown in Inventory (landed cost of the item's latest received purchase).
//  - Plain (non-tax) invoice: no GST is claimed on that sale, so the GST paid on the purchase is a real cost.
//    The item's cost then is exactly the "Landing Cost + GST" shown in Inventory: the landed cost of its latest
//    received purchase + its share of the GST on that purchase.
// Both are SQL fragments, to be used inside a query that has the products table and the invoices table aliased.

// GST paid per piece on the item's latest received purchase (0 when it has never been bought through a purchase)
const gstPerUnitSql = (p = 'p') => `COALESCE((
  SELECT COALESCE(pu.gst_amount, 0) * pi.unit_cost / NULLIF((SELECT SUM(x.quantity * x.unit_cost) FROM purchase_items x WHERE x.purchase_id = pu.id), 0)
    FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
   WHERE pi.product_id = ${p}.id AND pu.status = 'received' AND pi.landed_unit_cost IS NOT NULL
   ORDER BY pu.id DESC, pi.id DESC LIMIT 1), 0)`;

// The Inventory list's "Landed" for the item (null when it has no received purchase)
const landedSql = (p = 'p') => `(
  SELECT COALESCE(pi.landed_unit_cost, pi.unit_cost)
    FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
   WHERE pi.product_id = ${p}.id AND pu.status = 'received' AND pi.landed_unit_cost IS NOT NULL
   ORDER BY pu.id DESC, pi.id DESC LIMIT 1)`;

// The Inventory list's "Landing Cost + GST" for the item (null when it has no received purchase)
const costWithGstSql = (p = 'p') => `(
  SELECT COALESCE(pi.landed_unit_cost, pi.unit_cost)
         + COALESCE(pu.gst_amount, 0) * pi.unit_cost / NULLIF((SELECT SUM(x.quantity * x.unit_cost) FROM purchase_items x WHERE x.purchase_id = pu.id), 0)
    FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
   WHERE pi.product_id = ${p}.id AND pu.status = 'received' AND pi.landed_unit_cost IS NOT NULL
   ORDER BY pu.id DESC, pi.id DESC LIMIT 1)`;

// 1 when the invoice is a plain (non-tax) one
const isPlainSql = (i = 'i') => `(COALESCE(${i}.invoice_type, CASE WHEN COALESCE(${i}.gst_amount, 0) > 0 THEN 'tax' ELSE 'plain' END) = 'plain')`;

// Cost of one piece of this product when sold on this invoice
const saleUnitCostSql = (p = 'p', i = 'i') => `(CASE WHEN ${isPlainSql(i)} THEN COALESCE(${costWithGstSql(p)}, ${p}.cost_price) ELSE COALESCE(${landedSql(p)}, ${p}.cost_price) END)`;

module.exports = { gstPerUnitSql, landedSql, costWithGstSql, isPlainSql, saleUnitCostSql };
