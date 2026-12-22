// One-off, safe to repeat: GST paid on purchases is claimed back, so it must never sit inside an item's cost.
// Earlier versions added it to the cost whenever the purchase screen's "can't claim this GST back" box was ticked
// (it was ticked by default). This finds those purchases, takes the GST out of their landed costs and re-works each
// affected product's average cost by replaying its cost history, so profit is worked out on the real cost.
// A backup copy of the database is made first; with no backup nothing is changed.
const { computePurchaseTotals } = require('./purchaseMath');

function fixGstInCost(db, backupDir) {
  const affected = db.prepare('SELECT * FROM purchases WHERE gst_in_cost = 1').all();
  if (affected.length === 0) return null;

  const fs = require('fs');
  const path = require('path');
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    const file = path.join(backupDir, `shop-before-gst-cost-fix-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  } catch (e) {
    return null; // no backup, no change - it will be tried again next start
  }

  const getLines = db.prepare('SELECT quantity, landed_unit_cost, unit_cost FROM purchase_items WHERE purchase_id = ? AND product_id = ?');
  const getHistory = db.prepare('SELECT * FROM cost_price_history WHERE product_id = ? ORDER BY changed_at, id');
  const getProduct = db.prepare('SELECT cost_price FROM products WHERE id = ?');

  // Re-run a product's cost history with the purchase lines' landed costs as they are in the database right now.
  // Returns the new rows and the final cost, or null when the history can't be trusted.
  const replay = (productId) => {
    const hist = getHistory.all(productId);
    if (hist.length === 0) return null;
    let cost = null;
    const rows = [];
    for (const h of hist) {
      if (h.source === 'purchase' && h.purchase_id) {
        if (h.stock_before == null) return null;
        const lines = getLines.all(h.purchase_id, productId);
        const qty = lines.reduce((t, l) => t + l.quantity, 0);
        if (!lines.length || qty <= 0) return null;
        const batch = lines.reduce((t, l) => t + l.quantity * (l.landed_unit_cost ?? l.unit_cost), 0) / qty;
        const before = cost ?? h.old_cost_price ?? 0;
        const stockAfter = h.stock_before + h.quantity;
        const after = stockAfter > 0 ? (h.stock_before * before + h.quantity * batch) / stockAfter : before;
        rows.push({ id: h.id, old: before, now: after, unit: batch, recorded: h.new_cost_price });
        cost = after;
      } else if (h.old_cost_price != null && Math.abs(h.new_cost_price - h.old_cost_price) <= 0.02) {
        // saving a product rounds its cost to 2 decimals (8214.2857 -> 8214.29), which the app logged as a "manual"
        // change. That is not a cost anyone chose, so it must not freeze the cost: carry the running cost through.
        const carried = cost ?? h.new_cost_price;
        rows.push({ id: h.id, old: carried, now: carried, unit: h.unit_cost, recorded: h.new_cost_price });
        cost = carried;
      } else {
        // a cost typed in by hand stands as it was
        rows.push({ id: h.id, old: cost ?? h.old_cost_price, now: h.new_cost_price, unit: h.unit_cost, recorded: h.new_cost_price });
        cost = h.new_cost_price;
      }
    }
    return { rows, cost };
  };

  const report = { purchases: affected.length, products: 0, skipped: [] };
  db.transaction(() => {
    const received = affected.filter(p => p.status === 'received');
    const productIds = new Set();
    for (const p of received) {
      for (const i of db.prepare('SELECT product_id FROM purchase_items WHERE purchase_id = ?').all(p.id)) productIds.add(i.product_id);
    }

    // 1. only products whose history reproduces today's recorded costs can be re-worked reliably
    const trusted = [];
    for (const productId of productIds) {
      const check = replay(productId);
      const current = getProduct.get(productId);
      const consistent = check && current && Math.abs(check.cost - current.cost_price) < 0.05
        && check.rows.every(r => Math.abs(r.now - r.recorded) < 0.05);
      if (consistent) trusted.push(productId); else report.skipped.push(productId);
    }

    // 2. take the GST out of the purchases' landed costs
    for (const p of affected) {
      const items = db.prepare('SELECT * FROM purchase_items WHERE purchase_id = ? ORDER BY id').all(p.id);
      const totals = computePurchaseTotals({
        items: items.map(i => ({ quantity: i.quantity, unit_cost: i.unit_cost })),
        discount: p.discount_amount, gstRate: p.gst_rate, transport: p.transport_cost, gstInCost: false
      });
      items.forEach((it, idx) => {
        db.prepare('UPDATE purchase_items SET landed_unit_cost = ? WHERE id = ?').run(totals.landed[idx], it.id);
      });
      db.prepare('UPDATE purchases SET gst_in_cost = 0 WHERE id = ?').run(p.id);
    }

    // 3. re-work each trusted product's average cost
    const updHist = db.prepare('UPDATE cost_price_history SET old_cost_price = ?, new_cost_price = ?, unit_cost = ? WHERE id = ?');
    for (const productId of trusted) {
      const result = replay(productId);
      for (const r of result.rows) updHist.run(r.old, r.now, r.unit, r.id);
      db.prepare('UPDATE products SET cost_price = ? WHERE id = ?').run(result.cost, productId);
      report.products++;
    }
  })();

  try {
    db.prepare(`INSERT INTO activity_log (username, category, action, reference, summary) VALUES ('System', 'purchase', 'Purchase costs corrected', NULL, ?)`)
      .run(`GST paid on purchases is no longer part of item cost: ${report.purchases} purchase(s) fixed, ${report.products} product cost(s) re-worked${report.skipped.length ? `, ${report.skipped.length} product(s) left as they were (their cost was set by hand, or their history is incomplete)` : ''}. A backup was saved first.`);
  } catch (e) { /* the log is best effort */ }
  return report;
}

// Repair for databases that already went through the first version of the correction above (app 1.0.29).
// That version mistook a rounding-only "manual" cost (8214.2857 saved as 8214.29 when a product was re-saved) for a cost
// typed by hand, and left the product at its old GST-inclusive cost. Those rows are recognisable: the cost they hold
// equals what the history gives WITH the GST in it, but not what it gives without. They are made to carry the true
// running cost instead, and the product's later purchases are re-worked on top. Costs typed by hand are never touched.
// Safe to repeat (nothing matches once repaired); a backup is made first, and without one nothing changes.
function repairStuckCosts(db, backupDir) {
  const TOL = 0.02;
  const ids = db.prepare("SELECT DISTINCT product_id FROM cost_price_history").all().map(r => r.product_id);
  if (ids.length === 0) return null;

  const getHistory = db.prepare('SELECT * FROM cost_price_history WHERE product_id = ? ORDER BY changed_at, id');
  const getLines = db.prepare(`
    SELECT pi.quantity, COALESCE(pi.landed_unit_cost, pi.unit_cost) AS landed,
           COALESCE(pu.gst_amount, 0) * pi.unit_cost / NULLIF((SELECT SUM(x.quantity * x.unit_cost) FROM purchase_items x WHERE x.purchase_id = pu.id), 0) AS gst_unit
      FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
     WHERE pi.purchase_id = ? AND pi.product_id = ?`);
  const getProduct = db.prepare('SELECT cost_price FROM products WHERE id = ?');

  // Walks a product's cost history on two bases at once: cs = with the GST taken out of the purchases (the true cost),
  // ci = with it left in (what the old version recorded). A cost typed by hand sets both.
  // detect = true: a typed cost that equals ci but not cs is a rounded copy of the old GST-inclusive cost, so the
  // true running cost is carried through it instead.
  const walk = (productId, detect) => {
    const hist = getHistory.all(productId);
    if (hist.length === 0) return null;
    let cs = null, ci = null;
    let seenPurchase = false;
    const rows = [], stuck = [];
    for (const h of hist) {
      if (h.source === 'purchase' && h.purchase_id) {
        // very old rows have no "stock before": for a product's first purchase that means there was none
        // (a later purchase bought at the very cost the product already had leaves the average where it was, whatever the stock)
        const unchanged = h.old_cost_price != null && h.unit_cost != null
          && Math.abs(h.new_cost_price - h.old_cost_price) <= 0.05 && Math.abs(h.unit_cost - h.old_cost_price) <= 0.05;
        const stockBefore = h.stock_before ?? (!seenPurchase || unchanged ? 0 : null);
        if (stockBefore == null) return null;
        seenPurchase = true;
        const lines = getLines.all(h.purchase_id, productId);
        const qty = lines.reduce((t, l) => t + l.quantity, 0);
        if (!lines.length || qty <= 0) return null;
        const batchC = lines.reduce((t, l) => t + l.quantity * l.landed, 0) / qty;
        const batchI = lines.reduce((t, l) => t + l.quantity * (l.landed + (l.gst_unit || 0)), 0) / qty;
        const stockAfter = stockBefore + h.quantity;
        const mix = (before, batch) => stockAfter > 0 ? (stockBefore * before + h.quantity * batch) / stockAfter : before;
        const beforeC = cs ?? h.old_cost_price ?? 0, beforeI = ci ?? h.old_cost_price ?? 0;
        const afterC = mix(beforeC, batchC), afterI = mix(beforeI, batchI);
        rows.push({ id: h.id, old: beforeC, now: afterC, nowI: afterI, unit: batchC, recorded: h.new_cost_price, purchase: true });
        cs = afterC; ci = afterI;
      } else if (detect && cs != null && ci != null && Math.abs(h.new_cost_price - ci) <= TOL && Math.abs(h.new_cost_price - cs) > TOL) {
        rows.push({ id: h.id, old: cs, now: cs, unit: h.unit_cost, recorded: h.new_cost_price });
        stuck.push(h.id);
      } else {
        rows.push({ id: h.id, old: cs ?? h.old_cost_price, now: h.new_cost_price, unit: h.unit_cost, recorded: h.new_cost_price });
        cs = ci = h.new_cost_price;
      }
    }
    return { rows, cost: cs, costI: ci, stuck };
  };

  // A history can be trusted when it reproduces what is recorded - either on the corrected basis (already worked
  // over by the first correction) or on the GST-inclusive basis (the first correction skipped the product).
  const matches = (w, current, key) => {
    const finalCost = key === 'now' ? w.cost : w.costI;
    return Math.abs(finalCost - current.cost_price) <= 0.05
      && w.rows.every(r => !r.purchase || Math.abs(r[key] - r.recorded) <= 0.05);
  };

  const fixes = [];
  for (const productId of ids) {
    const current = getProduct.get(productId);
    const plain = walk(productId, false);
    if (!current || !plain) continue;
    // the stored costs are on the corrected basis, or on the GST-inclusive one (typed costs set both bases, so
    // a product whose last typed cost is the final cost fits either way and is left alone below)
    if (!(matches(plain, current, 'now') || matches(plain, current, 'nowI'))) continue;
    const repaired = walk(productId, true);
    if (repaired && Math.abs(repaired.cost - current.cost_price) > 0.02) fixes.push({ productId, ...repaired });
  }
  if (fixes.length === 0) return null;

  const fs = require('fs');
  const path = require('path');
  try {
    fs.mkdirSync(backupDir, { recursive: true });
    const file = path.join(backupDir, `shop-before-cost-repair-${new Date().toISOString().replace(/[:.]/g, '-')}.db`);
    db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  } catch (e) {
    return null;
  }

  const updHist = db.prepare('UPDATE cost_price_history SET old_cost_price = ?, new_cost_price = ?, unit_cost = ? WHERE id = ?');
  db.transaction(() => {
    for (const f of fixes) {
      for (const r of f.rows) updHist.run(r.old, r.now, r.unit, r.id);
      db.prepare('UPDATE products SET cost_price = ? WHERE id = ?').run(f.cost, f.productId);
    }
  })();
  try {
    db.prepare(`INSERT INTO activity_log (username, category, action, reference, summary) VALUES ('System', 'purchase', 'Purchase costs corrected', NULL, ?)`)
      .run(`${fixes.length} product cost(s) that were still holding their old GST-inclusive cost were corrected. A backup was saved first.`);
  } catch (e) { /* the log is best effort */ }
  return { products: fixes.length };
}

module.exports = { fixGstInCost, repairStuckCosts };
