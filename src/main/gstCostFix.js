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

module.exports = { fixGstInCost };
