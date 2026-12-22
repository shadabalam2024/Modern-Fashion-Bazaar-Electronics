// What an item cost us when it is sold, for profit reports. FIRST IN, FIRST OUT: the oldest stock is sold first, so
// a sale costs what was paid for the oldest pieces still on the shelf (their landed cost: price + transport -
// supplier discount share, without GST). The cost is worked out at the moment of the sale and saved on the bill
// line (invoice_items.cost_landed / cost_gst), so a purchase made later never changes an old bill's profit.
//  - Tax invoice: the GST paid on the purchase is claimed back, so the cost is the landed cost.
//  - Plain (non-tax) invoice: no GST is claimed on that sale, so the GST paid on those pieces is a real cost too:
//    landed cost + its GST.
// The SQL fragments below are used inside queries that have the invoice_items, invoices and products tables aliased.

// GST as a share of landed cost on the item's latest received purchase (e.g. 0.18), 0 when it has never been bought
// through a purchase. Only used for a bill line that has no saved cost.
const gstRatioSql = (p = 'p') => `COALESCE((
  SELECT COALESCE(pu.gst_amount, 0) / NULLIF((SELECT SUM(x.quantity * COALESCE(x.landed_unit_cost, x.unit_cost)) FROM purchase_items x WHERE x.purchase_id = pu.id), 0)
    FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
   WHERE pi.product_id = ${p}.id AND pu.status = 'received' AND pi.landed_unit_cost IS NOT NULL
   ORDER BY pu.id DESC, pi.id DESC LIMIT 1), 0)`;

// GST per piece for a bill line that has no saved cost: the item's average landed cost x that GST share
const gstPerUnitSql = (p = 'p') => `(${p}.cost_price * ${gstRatioSql(p)})`;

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

// Cost of one piece of this product when sold on this invoice line (ii = the invoice_items alias).
// The cost is saved on the line the moment it is sold (invoice_items.cost_landed / cost_gst), so a purchase made
// later never changes an old bill's profit. A line without a saved cost (should not happen once the one-time fill
// below has run) falls back to the item's current average cost.
const saleUnitCostSql = (p = 'p', i = 'i', ii = 'ii') => `(CASE
  WHEN ${ii}.cost_landed IS NOT NULL THEN ${ii}.cost_landed + CASE WHEN ${isPlainSql(i)} THEN COALESCE(${ii}.cost_gst, 0) ELSE 0 END
  ELSE ${p}.cost_price + CASE WHEN ${isPlainSql(i)} THEN ${gstPerUnitSql(p)} ELSE 0 END END)`;

// ---- First in, first out ------------------------------------------------------------------------------------------
// The pieces of an item that were bought, oldest first: [{ qty, landed, gst, itemId }] (per piece, GST = that purchase's
// GST share of its landed cost). Pieces sent back to the supplier are left out.
function purchaseLayers(db, productId) {
  return db.prepare(`
    SELECT pi.id AS itemId, (pi.quantity - COALESCE(pi.returned_qty, 0)) AS qty,
           COALESCE(pi.landed_unit_cost, pi.unit_cost) AS landed,
           COALESCE(pu.gst_amount, 0) / NULLIF((SELECT SUM(x.quantity * COALESCE(x.landed_unit_cost, x.unit_cost)) FROM purchase_items x WHERE x.purchase_id = pu.id), 0) AS ratio
    FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
    WHERE pi.product_id = ? AND pu.status = 'received' AND pi.landed_unit_cost IS NOT NULL
    ORDER BY datetime(COALESCE(pu.received_at, pu.purchase_date)), pu.id, pi.id`).all(productId)
    .filter(l => l.qty > 0)
    .map(l => ({ itemId: l.itemId, qty: l.qty, landed: l.landed, gst: l.landed * (l.ratio || 0) }));
}

// Blend of `qty` pieces taken from the layers after the first `skip` pieces; pieces the layers can't cover cost `fallback`
function takeFromLayers(layers, skip, qty, fallback) {
  let landed = 0, gst = 0, left = qty, pos = skip;
  for (const l of layers) {
    if (left <= 0) break;
    if (pos >= l.qty) { pos -= l.qty; continue; }
    const n = Math.min(l.qty - pos, left);
    landed += n * l.landed; gst += n * l.gst; left -= n; pos = 0;
  }
  landed += left * fallback;
  return { landed, gst };
}

// What `qty` pieces cost when sold now, per piece: { landed, gst }. The pieces still in stock are the newest ones bought
// (the oldest are gone), and the sale takes the oldest of those. Stock that came without a purchase (opening stock) is
// sold first, at the item's cost price. Call it BEFORE the stock is reduced.
function currentSaleCost(db, productId, qty = 1) {
  const p = db.prepare('SELECT current_stock, cost_price, is_custom FROM products WHERE id = ?').get(productId);
  if (!p) return { landed: 0, gst: 0 };
  const fallback = p.cost_price || 0;
  if (p.is_custom || !(qty > 0)) return { landed: fallback, gst: 0 };
  const layers = purchaseLayers(db, productId);
  const bought = layers.reduce((t, l) => t + l.qty, 0);
  const stock = Math.max(0, p.current_stock || 0);
  const opening = Math.max(0, stock - bought);          // in stock but never bought through a purchase
  const used = Math.max(0, bought - stock);             // bought pieces that have already gone
  const fromOpening = Math.min(qty, opening);
  const rest = qty - fromOpening;
  const t = rest > 0 ? takeFromLayers(layers, used, rest, fallback) : { landed: 0, gst: 0 };
  return { landed: (fromOpening * fallback + t.landed) / qty, gst: t.gst / qty };
}

// What the next piece sold would cost (null when there is nothing in stock)
function nextPieceCost(db, productId) {
  const p = db.prepare('SELECT current_stock, is_custom FROM products WHERE id = ?').get(productId);
  if (!p || p.is_custom || !(p.current_stock > 0)) return null;
  return currentSaleCost(db, productId, 1);
}

// Replays one item's history in time order (purchases in, supplier returns out, sales out, returned-and-restocked
// pieces back in) with the oldest stock sold first. Returns the cost of every bill line: [{ id, landed, gst }].
function replayFifo(db, productId, state = {}) {
  const p = db.prepare('SELECT current_stock, cost_price, is_custom FROM products WHERE id = ?').get(productId);
  const costBefore = db.prepare(`SELECT new_cost_price AS c FROM cost_price_history
    WHERE product_id = ? AND datetime(changed_at) <= datetime(?) ORDER BY datetime(changed_at) DESC, id DESC LIMIT 1`);
  const firstOld = db.prepare('SELECT old_cost_price AS c FROM cost_price_history WHERE product_id = ? ORDER BY datetime(changed_at), id LIMIT 1')
    .get(productId)?.c;
  const lines = db.prepare(`SELECT ii.id, ii.quantity AS qty, ii.cost_landed, ii.cost_gst, datetime(i.invoice_date) AS at
    FROM invoice_items ii JOIN invoices i ON i.id = ii.invoice_id WHERE ii.product_id = ?`).all(productId);
  if (p.is_custom) return lines.map(l => ({ id: l.id, landed: p.cost_price || 0, gst: 0 }));

  const events = [];
  const buys = db.prepare(`
    SELECT pi.id AS itemId, pi.quantity AS qty, COALESCE(pi.landed_unit_cost, pi.unit_cost) AS landed,
           COALESCE(pu.gst_amount, 0) / NULLIF((SELECT SUM(x.quantity * COALESCE(x.landed_unit_cost, x.unit_cost)) FROM purchase_items x WHERE x.purchase_id = pu.id), 0) AS ratio,
           datetime(COALESCE(pu.received_at, pu.purchase_date)) AS at
    FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
    WHERE pi.product_id = ? AND pu.status = 'received' AND pi.landed_unit_cost IS NOT NULL
    ORDER BY datetime(COALESCE(pu.received_at, pu.purchase_date)), pu.id, pi.id`).all(productId);
  for (const b of buys) events.push({ at: b.at, rank: 0, kind: 'buy', ...b, gst: b.landed * (b.ratio || 0) });
  const supRet = db.prepare(`SELECT pri.purchase_item_id AS itemId, pri.quantity AS qty, datetime(pr.return_date) AS at
    FROM purchase_return_items pri JOIN purchase_returns pr ON pr.id = pri.return_id WHERE pri.product_id = ?`).all(productId);
  for (const r of supRet) events.push({ at: r.at, rank: 1, kind: 'supplier_return', ...r });
  for (const l of lines) events.push({ at: l.at, rank: 2, kind: 'sale', ...l });
  const restocks = db.prepare(`SELECT ri.invoice_item_id AS lineId, ri.quantity AS qty, datetime(r.return_date) AS at
    FROM return_items ri JOIN returns r ON r.id = ri.return_id WHERE ri.product_id = ? AND ri.restocked = 1`).all(productId);
  for (const r of restocks) events.push({ at: r.at, rank: 3, kind: 'restock', ...r });
  events.sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : a.rank - b.rank));

  // stock the item must have started with, so that it ends at today's stock
  const net = events.reduce((t, e) => t + (e.kind === 'buy' ? e.qty : e.kind === 'restock' ? e.qty : -e.qty), 0);
  const opening = Math.max(0, (p.current_stock || 0) - net);
  const queue = [];
  if (opening > 0) queue.push({ qty: opening, opening: true, landed: firstOld ?? p.cost_price ?? 0, gst: 0 });

  // which pieces each sale took: lineId -> [{ itemId, opening, qty, landed, gst }]; batch numbers 1, 2, 3 ... follow the order bought
  const parts = new Map();
  const partsLeft = new Map();   // the same, minus pieces that came back
  const batchOf = new Map();
  for (const e of events) if (e.kind === 'buy' && !batchOf.has(e.itemId)) batchOf.set(e.itemId, batchOf.size + 1);
  const costOfLine = new Map();
  for (const e of events) {
    if (e.kind === 'buy') queue.push({ itemId: e.itemId, qty: e.qty, landed: e.landed, gst: e.gst });
    else if (e.kind === 'supplier_return') {
      const layer = queue.find(l => l.itemId === e.itemId);
      if (layer) layer.qty = Math.max(0, layer.qty - e.qty);
    } else if (e.kind === 'sale') {
      let left = e.qty, landed = 0, gst = 0;
      const taken = [];
      while (left > 0 && queue.length > 0) {
        const l = queue[0];
        const n = Math.min(l.qty, left);
        landed += n * l.landed; gst += n * l.gst; left -= n; l.qty -= n;
        taken.push({ itemId: l.itemId ?? null, opening: !!l.opening, qty: n, landed: l.landed, gst: l.gst });
        if (l.qty <= 0) queue.shift();
      }
      if (left > 0) {                                                   // more sold than was ever bought
        const c = costBefore.get(productId, e.at)?.c ?? p.cost_price ?? 0;
        landed += left * c;
        taken.push({ itemId: null, opening: false, qty: left, landed: c, gst: 0 });
      }
      costOfLine.set(e.id, { landed: landed / e.qty, gst: gst / e.qty });
      parts.set(e.id, taken);
      partsLeft.set(e.id, taken.map(t => ({ ...t })));
    } else if (e.kind === 'restock') {
      // the pieces go back on the shelf at the cost they were sold at, newest taken first
      let back = e.qty;
      const mine = partsLeft.get(e.lineId) || [];
      for (let k = mine.length - 1; k >= 0 && back > 0; k--) {
        const n = Math.min(mine[k].qty, back);
        if (n <= 0) continue;
        mine[k].qty -= n; back -= n;
        queue.unshift({ itemId: mine[k].itemId ?? undefined, opening: mine[k].opening, qty: n, landed: mine[k].landed, gst: mine[k].gst });
      }
    }
  }
  state.parts = parts;
  state.batchOf = batchOf;
  state.queue = queue;   // what is left on the shelf, oldest first (for checks)
  return lines.map(l => ({ id: l.id, ...(costOfLine.get(l.id) || { landed: p.cost_price || 0, gst: 0 }) }));
}

// One-time (safe to repeat): give every bill line that has no saved cost the cost it had on the day it was sold, found
// by replaying the item's purchases and sales with the oldest stock sold first. Lines that already have a cost are never
// touched. A backup copy is made first when backupDir is given. Returns the number of lines filled.
function backfillSaleCosts(db, backupDir) {
  const products = db.prepare('SELECT DISTINCT product_id FROM invoice_items WHERE cost_landed IS NULL').all().map(r => r.product_id);
  if (products.length === 0) return 0;

  if (backupDir) {
    try {
      const fs = require('fs');
      const path = require('path');
      fs.mkdirSync(backupDir, { recursive: true });
      const file = path.join(backupDir, `shop-before-sale-cost-fill-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
      db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
    } catch (e) {
      return 0; // no backup, no change - it will be tried again next start
    }
  }

  const save = db.prepare('UPDATE invoice_items SET cost_landed = ?, cost_gst = ? WHERE id = ? AND cost_landed IS NULL');
  let filled = 0;
  db.transaction(() => {
    for (const productId of products) {
      for (const c of replayFifo(db, productId)) {
        filled += save.run(c.landed, c.gst, c.id).changes;
      }
    }
    try {
      db.prepare("INSERT INTO activity_log (category, action, summary) VALUES ('system', 'Sale costs saved', ?)")
        .run(`The cost of ${filled} bill line(s) was saved as it was on the day of the sale (oldest stock sold first), so later purchases no longer change an old bill's profit`);
    } catch (e) { /* the log is optional */ }
  })();
  return filled;
}

module.exports = { gstPerUnitSql, landedSql, costWithGstSql, isPlainSql, saleUnitCostSql, currentSaleCost, nextPieceCost, replayFifo, purchaseLayers, backfillSaleCosts };
