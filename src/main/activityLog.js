// Activity log: a running record of what was done in the shop software - sales, bill edits, returns, purchases,
// stock changes, deletions, payments, users, settings and backups - with who did it and when.
//
// Instead of touching every handler, wrapIpc() wraps the app's ipcMain: each action listed in RULES is run as before
// and, if it succeeded, one line is written to activity_log. A failure to write the log never breaks the action itself.
const { getSession, checkPermission } = require('./session');

const fmt = (n) => '₹' + Number(n || 0).toLocaleString('en-IN', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const one = (db, sql, ...params) => {
  try { return db.prepare(sql).get(...params) || null; } catch (e) { return null; }
};
const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

const CATEGORIES = {
  sale: 'Sales',
  return: 'Returns',
  purchase: 'Purchases',
  inventory: 'Products & stock',
  customer: 'Customers',
  money: 'Money',
  user: 'Users',
  system: 'Settings & backups'
};

function record(db, session, e) {
  try {
    db.prepare(`
      INSERT INTO activity_log (user_id, username, category, action, reference, summary, amount, entity, entity_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(session?.userId ?? null, session?.username ?? null, e.category, e.action, e.reference ?? null,
      e.summary ?? null, e.amount ?? null, e.entity ?? null, e.entityId ?? null);
  } catch (err) {
    console.error('Activity log write failed:', err.message);
  }
}

const purchaseInfo = (db, id) => one(db, `
  SELECT p.id, p.status, p.total_amount, s.name AS supplier
  FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id WHERE p.id = ?`, id);

const PRODUCT_FIELDS = {
  name: 'Name', sku: 'SKU', barcode: 'Barcode', cost_price: 'Cost', selling_price: 'Selling price',
  mrp: 'MRP', current_stock: 'Stock', min_stock_level: 'Low-stock level'
};
const productRow = (db, id) => one(db, 'SELECT * FROM products WHERE id = ?', id);

// channel -> what to record. before() runs first (for things that are gone afterwards, like a deleted row);
// describe() runs after a successful call and returns the log line.
const RULES = {
  'create-invoice': {
    describe: (db, [a], r) => {
      const inv = one(db, `SELECT i.bill_number, i.total_amount, i.payment_mode, i.invoice_type, c.name AS customer
        FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id WHERE i.id = ?`, r.invoiceId);
      return {
        category: 'sale', action: 'Sale', reference: r.billNumber || inv?.bill_number, amount: inv?.total_amount,
        entity: 'invoice', entityId: r.invoiceId,
        summary: `${plural(a.items?.length || 0, 'item')} · ${inv?.customer || 'Walk-in customer'} · ${inv?.payment_mode || ''}${inv?.invoice_type === 'plain' ? ' · no-tax invoice' : ''}`
      };
    }
  },
  'update-invoice': {
    describe: (db, [a], r) => {
      const inv = one(db, 'SELECT bill_number FROM invoices WHERE id = ?', a.invoiceId);
      return {
        category: 'sale', action: 'Bill edited', reference: inv?.bill_number, amount: r.totalAmount,
        entity: 'invoice', entityId: a.invoiceId, summary: `Reason: ${a.reason} · new total ${fmt(r.totalAmount)}`
      };
    }
  },
  'create-return': {
    describe: (db, [a], r) => {
      const ret = one(db, `SELECT r.return_number, r.refund_amount, r.refund_mode, i.bill_number
        FROM returns r LEFT JOIN invoices i ON i.id = r.invoice_id WHERE r.id = ?`, r.returnId);
      return {
        category: 'return', action: 'Customer return', reference: ret?.return_number, amount: ret?.refund_amount,
        entity: 'return', entityId: r.returnId,
        summary: `Against ${ret?.bill_number || 'a bill'} · ${plural(a.items?.length || 0, 'line')} · refund by ${String(ret?.refund_mode || '').replace('_', ' ')}${a.reason ? ` · ${a.reason}` : ''}`
      };
    }
  },

  'create-purchase': {
    describe: (db, a, r) => {
      const p = purchaseInfo(db, r.purchaseId);
      return { category: 'purchase', action: 'Purchase created', reference: `Purchase #${r.purchaseId}`, amount: p?.total_amount,
        entity: 'purchase', entityId: r.purchaseId, summary: `${p?.supplier || 'Supplier'} · ${p?.status || ''}` };
    }
  },
  'update-purchase': {
    describe: (db, a, r) => {
      const p = purchaseInfo(db, r.purchaseId);
      return { category: 'purchase', action: 'Purchase edited', reference: `Purchase #${r.purchaseId}`, amount: p?.total_amount,
        entity: 'purchase', entityId: r.purchaseId, summary: `${p?.supplier || 'Supplier'} · ${p?.status || ''}` };
    }
  },
  'receive-purchase': {
    describe: (db, [id]) => {
      const p = purchaseInfo(db, id);
      return { category: 'purchase', action: 'Purchase received', reference: `Purchase #${id}`, amount: p?.total_amount,
        entity: 'purchase', entityId: id, summary: `${p?.supplier || 'Supplier'} · stock and cost updated` };
    }
  },
  'delete-purchase': {
    before: (db, [id]) => purchaseInfo(db, id),
    describe: (db, [id], r, p) => ({ category: 'purchase', action: 'Purchase deleted', reference: `Purchase #${id}`, amount: p?.total_amount,
      entity: 'purchase', entityId: id, summary: `${p?.supplier || 'Supplier'} · was ${p?.status || ''}` })
  },
  'create-purchase-return': {
    describe: (db, [a], r) => {
      const ret = one(db, 'SELECT * FROM purchase_returns WHERE id = ?', r.returnId);
      const p = purchaseInfo(db, a.purchaseId);
      return { category: 'purchase', action: 'Returned to supplier', reference: `Purchase #${a.purchaseId}`, amount: ret?.amount,
        entity: 'purchase_return', entityId: r.returnId,
        summary: `${p?.supplier || 'Supplier'} · ${plural(a.items?.length || 0, 'line')}${a.reason ? ` · ${a.reason}` : ''}` };
    }
  },
  'add-supplier': {
    describe: (db, [s], r) => ({ category: 'purchase', action: 'Supplier added', reference: s?.name, entity: 'supplier', entityId: r.supplierId })
  },

  'add-product': {
    describe: (db, a, r) => {
      const p = productRow(db, r.productId);
      return { category: 'inventory', action: 'Product added', reference: p?.name, entity: 'product', entityId: r.productId,
        summary: `Stock ${p?.current_stock ?? 0} · cost ${fmt(p?.cost_price)} · price ${fmt(p?.selling_price)}` };
    }
  },
  'add-product-variants': {
    describe: (db, [a]) => ({ category: 'inventory', action: 'Products added', reference: a?.style,
      summary: `${plural(a?.sizes?.length || 0, 'size')} added${a?.color ? ` · ${a.color}` : ''}` })
  },
  'update-product': {
    before: (db, [a]) => productRow(db, a.id),
    describe: (db, [a], r, old) => {
      const now = productRow(db, a.id);
      const changes = [];
      for (const [key, label] of Object.entries(PRODUCT_FIELDS)) {
        if (old && now && String(old[key] ?? '') !== String(now[key] ?? '')) {
          const isMoney = key === 'cost_price' || key === 'selling_price' || key === 'mrp';
          changes.push(`${label}: ${isMoney ? fmt(old[key]) : (old[key] ?? '-')} → ${isMoney ? fmt(now[key]) : (now[key] ?? '-')}`);
        }
      }
      return { category: 'inventory', action: 'Product edited', reference: now?.name || old?.name, entity: 'product', entityId: a.id,
        summary: changes.length ? changes.slice(0, 5).join(' · ') : 'Saved with no field changed' };
    }
  },
  'delete-product': {
    before: (db, [id]) => productRow(db, id),
    describe: (db, [id], r, p) => ({ category: 'inventory', action: 'Product deleted', reference: p?.name, entity: 'product', entityId: id,
      summary: `Had ${p?.current_stock ?? 0} in stock` })
  },
  'adjust-stock': {
    before: (db, [a]) => productRow(db, a.productId),
    describe: (db, [a], r, p) => ({ category: 'inventory', action: 'Stock adjusted', reference: p?.name, entity: 'product', entityId: a.productId,
      summary: `Stock ${p?.current_stock ?? '?'} → ${a.newStock}${a.reason ? ` · ${a.reason}` : ''}` })
  },
  'import-products': {
    describe: (db, [list]) => ({ category: 'inventory', action: 'Products imported', summary: `${plural(Array.isArray(list) ? list.length : 0, 'row')} from a file` })
  },

  'add-customer': {
    describe: (db, [c], r) => ({ category: 'customer', action: 'Customer added', reference: String(c?.name || '').toUpperCase(), entity: 'customer', entityId: r.customerId,
      summary: c?.phone || null })
  },
  'update-customer': {
    describe: (db, [c]) => ({ category: 'customer', action: 'Customer edited', reference: String(c?.name || '').toUpperCase(), entity: 'customer', entityId: c?.id })
  },
  'record-customer-payment': {
    describe: (db, [a]) => {
      const c = one(db, 'SELECT name FROM customers WHERE id = ?', a.customerId);
      return { category: 'money', action: 'Customer payment', reference: c?.name, amount: Number(a.amount), entity: 'customer', entityId: a.customerId,
        summary: `Received by ${a.paymentMode || 'cash'} against what they owe` };
    }
  },

  'add-ledger-entry': {
    describe: (db, [a]) => ({ category: 'money',
      action: a.type === 'expense' ? 'Expense added' : a.type === 'owner_in' ? 'Owner put money in' : a.type === 'owner_out' ? 'Owner took money out' : 'Money entry',
      reference: a.category || null, amount: Number(a.amount), summary: `${a.paymentMode || 'cash'} · ${a.entryDate}${a.notes ? ` · ${a.notes}` : ''}` })
  },
  'delete-ledger-entry': {
    before: (db, [id]) => one(db, 'SELECT * FROM ledger_entries WHERE id = ?', id),
    describe: (db, [id], r, e) => ({ category: 'money', action: 'Money entry deleted', reference: e?.category || e?.type, amount: e?.amount,
      summary: e ? `${e.type} on ${e.entry_date}${e.notes ? ` · ${e.notes}` : ''}` : null })
  },
  'save-daily-closing': {
    describe: (db, [a]) => ({ category: 'money', action: 'Day closed', reference: a.date, amount: Number(a.actualCash),
      summary: `Cash counted ${fmt(a.actualCash)}${a.notes ? ` · ${a.notes}` : ''}` })
  },

  'create-user': {
    describe: (db, [a]) => ({ category: 'user', action: 'User created', reference: a.username })
  },
  'delete-user': {
    before: (db, [id]) => one(db, 'SELECT username FROM users WHERE id = ?', id),
    describe: (db, [id], r, u) => ({ category: 'user', action: 'User deleted', reference: u?.username })
  },
  'reset-password': {
    describe: (db, [a]) => ({ category: 'user', action: 'Password reset', reference: one(db, 'SELECT username FROM users WHERE id = ?', a.userId)?.username })
  },
  'update-role-permissions': {
    describe: (db, [a]) => ({ category: 'user', action: 'Role permissions changed', reference: one(db, 'SELECT role_name FROM roles WHERE id = ?', a.roleId)?.role_name })
  },

  'update-shop-settings': {
    describe: () => ({ category: 'system', action: 'Shop settings changed' })
  },
  'create-backup': {
    describe: () => ({ category: 'system', action: 'Backup created' })
  },
  'restore-backup': {
    describe: () => ({ category: 'system', action: 'Backup restored', summary: 'All data replaced from a backup file' })
  },
  'delete-backup': {
    describe: () => ({ category: 'system', action: 'Backup deleted' })
  },
  'import-backup-json': {
    describe: (db, a, r) => ({ category: 'system', action: 'JSON backup imported', summary: `All data replaced · ${r.rows ?? ''} rows` })
  },
  'clear-shop-data': {
    describe: () => ({ category: 'system', action: 'Shop data cleared' })
  }
};

// Returns an ipcMain whose handle() records the actions above; everything else passes straight through.
function wrapIpc(ipcMain, db) {
  return new Proxy(ipcMain, {
    get(target, prop) {
      if (prop !== 'handle') {
        const v = target[prop];
        return typeof v === 'function' ? v.bind(target) : v;
      }
      return (channel, fn) => {
        const rule = RULES[channel];
        if (!rule) return target.handle(channel, fn);
        return target.handle(channel, async (event, ...args) => {
          const session = getSession(event.sender.id); // read first: some actions (restore) end the session
          let before = null;
          try { before = rule.before ? rule.before(db, args) : null; } catch (e) { /* the log is best effort */ }
          const result = await fn(event, ...args);
          if (result && result.success !== false) {
            try {
              const entry = rule.describe(db, args, result, before);
              if (entry) record(db, session, entry);
            } catch (e) {
              console.error(`Activity log (${channel}) failed:`, e.message);
            }
          }
          return result;
        });
      };
    }
  });
}

// The history that exists before this log was added: copy it in once so the page isn't empty on first open.
function backfill(db) {
  try {
    if (db.prepare('SELECT COUNT(*) AS n FROM activity_log').get().n > 0) return;
    const run = (sql) => { try { db.exec(sql); } catch (e) { console.error('Activity backfill step failed:', e.message); } };
    const L = (col) => `datetime(${col}, 'localtime')`;
    const cols = '(created_at, user_id, username, category, action, reference, summary, amount, entity, entity_id)';
    run(`INSERT INTO activity_log ${cols}
      SELECT ${L('i.invoice_date')}, i.created_by, u.username, 'sale', 'Sale', i.bill_number,
             COALESCE(c.name, 'Walk-in customer') || ' · ' || COALESCE(i.payment_mode, ''), i.total_amount, 'invoice', i.id
      FROM invoices i LEFT JOIN customers c ON c.id = i.customer_id LEFT JOIN users u ON u.id = i.created_by`);
    run(`INSERT INTO activity_log ${cols}
      SELECT ${L('e.edited_at')}, e.edited_by, u.username, 'sale', 'Bill edited', e.bill_number, 'Reason: ' || COALESCE(e.reason, ''), NULL, 'invoice', e.invoice_id
      FROM invoice_edits e LEFT JOIN users u ON u.id = e.edited_by`);
    run(`INSERT INTO activity_log ${cols}
      SELECT ${L('r.return_date')}, r.created_by, u.username, 'return', 'Customer return', r.return_number,
             'Against ' || COALESCE(i.bill_number, 'a bill') || ' · refund by ' || REPLACE(r.refund_mode, '_', ' '), r.refund_amount, 'return', r.id
      FROM returns r LEFT JOIN invoices i ON i.id = r.invoice_id LEFT JOIN users u ON u.id = r.created_by`);
    run(`INSERT INTO activity_log ${cols}
      SELECT ${L('COALESCE(p.received_at, p.purchase_date)')}, p.created_by, u.username, 'purchase', 'Purchase received', 'Purchase #' || p.id,
             COALESCE(s.name, 'Supplier'), p.total_amount, 'purchase', p.id
      FROM purchases p LEFT JOIN suppliers s ON s.id = p.supplier_id LEFT JOIN users u ON u.id = p.created_by WHERE p.status = 'received'`);
    run(`INSERT INTO activity_log ${cols}
      SELECT ${L('pr.return_date')}, pr.created_by, u.username, 'purchase', 'Returned to supplier', 'Purchase #' || pr.purchase_id,
             COALESCE(s.name, 'Supplier') || COALESCE(' · ' || pr.reason, ''), pr.amount, 'purchase_return', pr.id
      FROM purchase_returns pr LEFT JOIN purchases p ON p.id = pr.purchase_id LEFT JOIN suppliers s ON s.id = p.supplier_id LEFT JOIN users u ON u.id = pr.created_by`);
    run(`INSERT INTO activity_log ${cols}
      SELECT ${L('cp.payment_date')}, NULL, NULL, 'money', 'Customer payment', c.name,
             'Received by ' || cp.payment_mode, cp.amount, 'customer', cp.customer_id
      FROM customer_payments cp LEFT JOIN customers c ON c.id = cp.customer_id`);
    run(`INSERT INTO activity_log ${cols}
      SELECT ${L('dc.closed_at')}, dc.closed_by, u.username, 'money', 'Day closed', dc.closing_date, NULL, NULL, 'closing', dc.id
      FROM daily_closings dc LEFT JOIN users u ON u.id = dc.closed_by`);
  } catch (e) {
    console.error('Activity backfill failed:', e.message);
  }
}

// Admin-only reader for the Activity Log page
function registerActivityIpc(ipcMain, db) {
  ipcMain.handle('get-activity-log', (event, { startDate, endDate, category, search, limit } = {}) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      const where = [];
      const params = [];
      if (startDate) { where.push('DATE(created_at) >= ?'); params.push(startDate); }
      if (endDate) { where.push('DATE(created_at) <= ?'); params.push(endDate); }
      if (category && category !== 'all') { where.push('category = ?'); params.push(category); }
      if (search && String(search).trim()) {
        const like = `%${String(search).trim()}%`;
        where.push('(action LIKE ? OR reference LIKE ? OR summary LIKE ? OR username LIKE ?)');
        params.push(like, like, like, like);
      }
      const max = Math.min(Math.max(parseInt(limit) || 500, 1), 5000);
      const rows = db.prepare(`
        SELECT * FROM activity_log ${where.length ? 'WHERE ' + where.join(' AND ') : ''}
        ORDER BY created_at DESC, id DESC LIMIT ?
      `).all(...params, max);
      return { success: true, rows, categories: CATEGORIES };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });
}

module.exports = { wrapIpc, backfill, registerActivityIpc, CATEGORIES, RULES };
