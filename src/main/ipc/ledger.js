const { dialog } = require('electron');
const { checkPermission } = require('../session');
const { saleUnitCostSql } = require('../saleCost');
const { openPdfPreview } = require('../printPreview');
const { buildLedgerHtml } = require('../ledgerPrint');
const { buildLedgerWorkbook } = require('../excelExport');

// Every money movement in one shape: source, ts (sort key), d (YYYY-MM-DD), description,
// mode, amt_in, amt_out. Credit sales are not money in until the customer pays
// (that shows up as a customer_payment). Purchases are treated as paid when created.
const MOVEMENTS_SQL = `
  SELECT 'sale' AS source, id AS ref_id, invoice_date AS ts, DATE(invoice_date) AS d,
         'Sale ' || bill_number AS description, payment_mode AS mode,
         total_amount AS amt_in, 0 AS amt_out
  FROM invoices WHERE payment_mode != 'credit'
  UNION ALL
  SELECT 'customer_payment', cp.id, cp.payment_date, DATE(cp.payment_date),
         'Payment received from ' || c.name, cp.payment_mode, cp.amount, 0
  FROM customer_payments cp JOIN customers c ON cp.customer_id = c.id
  UNION ALL
  SELECT 'purchase', p.id, p.purchase_date, DATE(p.purchase_date),
         'Purchase #' || p.id || ' - ' || s.name
           || CASE WHEN p.transport_cost > 0 THEN ' (incl. transport)' ELSE '' END,
         '-', 0, p.total_amount
  FROM purchases p JOIN suppliers s ON p.supplier_id = s.id
  UNION ALL
  SELECT 'purchase_return', pr.id, pr.return_date, DATE(pr.return_date),
         'Returned to supplier - purchase #' || pr.purchase_id || ' (' || s.name || ')', '-', pr.amount, 0
  FROM purchase_returns pr JOIN purchases p ON pr.purchase_id = p.id JOIN suppliers s ON p.supplier_id = s.id
  UNION ALL
  SELECT 'refund', id, return_date, DATE(return_date),
         'Cash refund ' || return_number, 'cash', 0, refund_amount
  FROM returns WHERE refund_mode = 'cash'
  UNION ALL
  SELECT type, id, entry_date || ' ' || SUBSTR(created_at, 12), entry_date,
         CASE type
           WHEN 'owner_in' THEN 'Owner added money'
           WHEN 'owner_out' THEN 'Owner withdrew money'
           ELSE category
         END || CASE WHEN notes IS NOT NULL AND notes != '' THEN ' - ' || notes ELSE '' END,
         payment_mode,
         CASE WHEN type = 'owner_in' THEN amount ELSE 0 END,
         CASE WHEN type = 'owner_in' THEN 0 ELSE amount END
  FROM ledger_entries
`;

// Which ledger sources each UI filter shows (kept in step with FILTERS in LedgerPage.jsx)
const FILTERS = {
  all: { label: 'All', sources: null },
  sale: { label: 'Sales', sources: ['sale'] },
  customer_payment: { label: 'Customer payments', sources: ['customer_payment'] },
  purchase: { label: 'Purchases', sources: ['purchase', 'purchase_return'] },
  expense: { label: 'Expenses', sources: ['expense'] },
  refund: { label: 'Refunds', sources: ['refund'] },
  owner: { label: 'Owner money', sources: ['owner_in', 'owner_out'] }
};

const SOURCE_LABELS = {
  sale: 'Sale', customer_payment: 'Customer payment', purchase: 'Purchase', purchase_return: 'Supplier refund',
  refund: 'Refund', owner_in: 'Owner money in', owner_out: 'Owner withdrawal', expense: 'Expense'
};

// Text search over a row's type, details, mode, date and amounts (same idea as the screen's search)
function rowMatches(row, search) {
  const q = String(search || '').trim().toLowerCase();
  if (!q) return true;
  const hay = [SOURCE_LABELS[row.source], row.description, row.mode, row.d, row.amt_in || '', row.amt_out || ''].join(' ').toLowerCase();
  return q.split(/\s+/).every(word => hay.includes(word));
}

const MANUAL_TYPES = ['owner_in', 'owner_out', 'expense'];
const isDate = (v) => /^\d{4}-\d{2}-\d{2}$/.test(String(v || ''));

// Ledger for a date range: opening balance, every movement with a running balance, and a
// profit summary.
function computeLedger(db, from, to) {
  try {
    if (!isDate(from) || !isDate(to)) return { success: false, message: 'Pick a valid date range' };

    const opening = db.prepare(`
      SELECT COALESCE(SUM(amt_in), 0) - COALESCE(SUM(amt_out), 0) AS bal
      FROM (${MOVEMENTS_SQL}) WHERE d < ?
    `).get(from).bal;

    const movements = db.prepare(`
      SELECT * FROM (${MOVEMENTS_SQL}) WHERE d BETWEEN ? AND ? ORDER BY ts ASC, ref_id ASC
    `).all(from, to);

    let balance = opening;
    const rows = movements.map(m => {
      balance += m.amt_in - m.amt_out;
      return { ...m, balance, deletable: MANUAL_TYPES.includes(m.source) };
    });

    const sum = (source, col) => movements.filter(m => m.source === source).reduce((t, m) => t + m[col], 0);

    const sales = db.prepare(`
      SELECT COALESCE(SUM(total_amount - COALESCE(gst_amount, 0)), 0) AS net
      FROM invoices WHERE DATE(invoice_date) BETWEEN ? AND ?
    `).get(from, to).net;
    // A return reverses its sale like a credit note: at the taxable value, without GST. Where the
    // invoice's prices already include GST the refund includes it too, so it is carved out the same
    // way the sale's GST was; where GST was added on top the refund gives the GST back too (recorded with it), so that is taken out; older
    // refunds on such bills gave back only the taxable value.
    const refunds = db.prepare(`
      SELECT COALESCE(SUM(CASE
        WHEN i.gst_inclusive = 1 THEN r.refund_amount / (1 + COALESCE(i.gst_rate, 0) / 100.0)
        ELSE r.refund_amount - COALESCE(r.gst_refunded, 0)
      END), 0) AS total
      FROM returns r JOIN invoices i ON i.id = r.invoice_id
      WHERE DATE(r.return_date) BETWEEN ? AND ?
    `).get(from, to).total;
    const soldCost = db.prepare(`
      SELECT COALESCE(SUM(ii.quantity * ${saleUnitCostSql('p', 'i')}), 0) AS cost
      FROM invoice_items ii
      JOIN invoices i ON ii.invoice_id = i.id
      JOIN products p ON ii.product_id = p.id
      WHERE DATE(i.invoice_date) BETWEEN ? AND ?
    `).get(from, to).cost;
    const restockedCost = db.prepare(`
      SELECT COALESCE(SUM(ri.quantity * ${saleUnitCostSql('p', 'i', 'ii')}), 0) AS cost
      FROM return_items ri
      JOIN invoice_items ii ON ii.id = ri.invoice_item_id
      JOIN returns r ON ri.return_id = r.id
      JOIN invoices i ON r.invoice_id = i.id
      JOIN products p ON ri.product_id = p.id
      WHERE ri.restocked = 1 AND DATE(r.return_date) BETWEEN ? AND ?
    `).get(from, to).cost;

    const netSales = sales - refunds;
    const costOfGoods = soldCost - restockedCost;
    const expenses = sum('expense', 'amt_out');
    const customersOwe = db.prepare('SELECT COALESCE(SUM(credit_balance), 0) AS total FROM customers').get().total;

    return {
      success: true,
      openingBalance: opening,
      closingBalance: balance,
      rows: rows.reverse(), // newest first; each row's balance was already computed oldest-first
      summary: {
        moneyIn: movements.reduce((t, m) => t + m.amt_in, 0),
        moneyOut: movements.reduce((t, m) => t + m.amt_out, 0),
        ownerIn: sum('owner_in', 'amt_in'),
        ownerOut: sum('owner_out', 'amt_out'),
        purchases: sum('purchase', 'amt_out') - sum('purchase_return', 'amt_in'),
        expenses,
        netSales,
        costOfGoods,
        grossProfit: netSales - costOfGoods,
        netProfit: netSales - costOfGoods - expenses,
        customersOwe
      }
    };
  } catch (error) {
    return { success: false, message: error.message };
  }
}

module.exports = (ipcMain, db) => {
  // Add an owner deposit/withdrawal or a shop expense (admin only)
  ipcMain.handle('add-ledger-entry', (event, { type, category, amount, paymentMode, entryDate, notes }) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      if (!MANUAL_TYPES.includes(type)) return { success: false, message: 'Invalid entry type' };
      const amt = Number(amount);
      if (!(amt > 0)) return { success: false, message: 'Enter an amount greater than zero' };
      if (!isDate(entryDate)) return { success: false, message: 'Pick a valid date' };
      if (type === 'expense' && !String(category || '').trim()) {
        return { success: false, message: 'Enter what the expense was for' };
      }

      db.prepare(`
        INSERT INTO ledger_entries (entry_date, type, category, amount, payment_mode, notes)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(entryDate, type, type === 'expense' ? String(category).trim() : null, amt, paymentMode || 'cash', notes || null);
      return { success: true };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Only the entries typed in by hand can be removed; sales/purchases are edited on their own pages
  ipcMain.handle('delete-ledger-entry', (event, id) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      db.prepare('DELETE FROM ledger_entries WHERE id = ?').run(id);
      return { success: true };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Ledger for a date range (see computeLedger)
  ipcMain.handle('get-ledger', (event, { from, to }) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    return computeLedger(db, from, to);
  });

  // Same data as the screen (re-read from the DB, with the same filter applied) for print/export
  function ledgerForOutput(from, to, filterKey, search) {
    const ledger = computeLedger(db, from, to);
    if (!ledger.success) return ledger;
    const filter = FILTERS[filterKey] || FILTERS.all;
    const q = String(search || '').trim();
    const rows = ledger.rows
      .filter(r => !filter.sources || filter.sources.includes(r.source))
      .filter(r => rowMatches(r, q));
    const label = [filter.sources ? filter.label : '', q ? `"${q}"` : ''].filter(Boolean).join(' + ');
    return { ...ledger, rows, filterLabel: label, filtered: !!filter.sources || !!q };
  }

  ipcMain.handle('print-ledger', async (event, { from, to, filter, search }) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      const ledger = ledgerForOutput(from, to, filter, search);
      if (!ledger.success) return ledger;
      const shop = db.prepare('SELECT shop_name FROM shop_settings WHERE id = 1').get();
      return await openPdfPreview(buildLedgerHtml({ shopName: shop?.shop_name, from, to, ledger }), 'Account - Print Preview');
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  ipcMain.handle('export-ledger-excel', async (event, { from, to, filter, search }) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      const ledger = ledgerForOutput(from, to, filter, search);
      if (!ledger.success) return ledger;
      const workbook = buildLedgerWorkbook({ from, to, ledger });

      const result = await dialog.showSaveDialog({
        title: 'Export Account',
        defaultPath: `account-${from}-to-${to}.xlsx`,
        filters: [{ name: 'Excel Workbook', extensions: ['xlsx'] }]
      });
      if (result.canceled || !result.filePath) return { success: false, canceled: true };

      await workbook.xlsx.writeFile(result.filePath);
      return { success: true, filePath: result.filePath };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // GST payable month by month (Admin only): GST collected on sales less GST given back on customer returns (output),
  // minus GST paid on received purchases less GST that came back on supplier returns (input credit). A negative month
  // is credit the shop can use against later months. Months are the shop's local months.
  ipcMain.handle('get-gst-payable', (event, { from, to }) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      const months = new Map();
      const row = (m) => {
        if (!months.has(m)) months.set(m, { month: m, sales_ex_gst: 0, collected: 0, returned_out: 0, paid: 0, returned_in: 0 });
        return months.get(m);
      };
      const inRange = (col) => `DATE(${col}, 'localtime') BETWEEN ? AND ?`;
      const mon = (col) => `strftime('%Y-%m', ${col}, 'localtime')`;

      // GST collected on bills (tax invoices only; plain bills carry none)
      for (const r of db.prepare(`
        SELECT ${mon('invoice_date')} AS m, SUM(total_amount - COALESCE(gst_amount, 0)) AS net, SUM(COALESCE(gst_amount, 0)) AS gst
        FROM invoices WHERE ${inRange('invoice_date')} GROUP BY m`).all(from, to)) {
        const x = row(r.m); x.sales_ex_gst += r.net; x.collected += r.gst;
      }
      // GST handed back with customer returns: where GST was added on top it was recorded with the return; where prices
      // include GST it is carved out of the refund
      for (const r of db.prepare(`
        SELECT ${mon('r.return_date')} AS m,
               SUM(CASE WHEN COALESCE(i.gst_inclusive, 0) = 1 AND COALESCE(i.gst_amount, 0) > 0
                        THEN r.refund_amount - r.refund_amount / (1 + COALESCE(i.gst_rate, 0) / 100.0)
                        ELSE COALESCE(r.gst_refunded, 0) END) AS gst
        FROM returns r JOIN invoices i ON i.id = r.invoice_id WHERE ${inRange('r.return_date')} GROUP BY m`).all(from, to)) {
        row(r.m).returned_out += r.gst;
      }
      // GST paid on received purchases
      for (const r of db.prepare(`
        SELECT ${mon('purchase_date')} AS m, SUM(COALESCE(gst_amount, 0)) AS gst
        FROM purchases WHERE status = 'received' AND ${inRange('purchase_date')} GROUP BY m`).all(from, to)) {
        row(r.m).paid += r.gst;
      }
      // GST that came back when goods went back to the supplier
      for (const r of db.prepare(`
        SELECT ${mon('pr.return_date')} AS m,
               SUM(pri.quantity * pri.unit_cost * COALESCE(pu.gst_amount, 0)
                   / NULLIF((SELECT SUM(x.quantity * COALESCE(x.landed_unit_cost, x.unit_cost)) FROM purchase_items x WHERE x.purchase_id = pu.id), 0)) AS gst
        FROM purchase_return_items pri
        JOIN purchase_returns pr ON pr.id = pri.return_id
        JOIN purchases pu ON pu.id = pr.purchase_id
        WHERE ${inRange('pr.return_date')} GROUP BY m`).all(from, to)) {
        row(r.m).returned_in += r.gst || 0;
      }

      const rows = [...months.values()].sort((a, b) => a.month.localeCompare(b.month)).map(x => {
        const output = x.collected - x.returned_out;
        const input = x.paid - x.returned_in;
        return { ...x, output, input, payable: output - input };
      });
      const total = rows.reduce((t, x) => {
        for (const k of ['sales_ex_gst', 'collected', 'returned_out', 'paid', 'returned_in', 'output', 'input', 'payable']) t[k] += x[k];
        return t;
      }, { sales_ex_gst: 0, collected: 0, returned_out: 0, paid: 0, returned_in: 0, output: 0, input: 0, payable: 0 });
      return { success: true, rows, total };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });
};
