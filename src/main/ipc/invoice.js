const { checkPermission, requireLoginOrTrusted, getSession } = require('../session');
const { saleUnitCostSql, currentSaleCost } = require('../saleCost');

// What a bill earned: what the customer paid without GST, less money refunded (also without GST),
// less what the items still with the customer cost us (the landed cost saved on each line the day it was
// sold - oldest stock first - plus the purchase GST on a plain invoice since none is claimed there; returned pieces are back on the shelf).
// Only the Admin sees it.
const BILL_COST_SQL = `
  (SELECT COALESCE(SUM((ii.quantity - COALESCE((SELECT SUM(ri.quantity) FROM return_items ri WHERE ri.invoice_item_id = ii.id), 0)) * ${saleUnitCostSql('p', 'i')}), 0)
     FROM invoice_items ii JOIN products p ON p.id = ii.product_id WHERE ii.invoice_id = i.id)`;
// The money refunded on a bill without its GST (the shop's earnings given back). Where prices include GST the GST is
// carved out of the refund; where GST was added on top, refunds recorded the GST they contain (older ones gave back the
// bare price, which is already without GST).
const REFUNDED_NET_SQL = `(CASE WHEN COALESCE(i.gst_inclusive, 0) = 1
    THEN COALESCE(i.refunded_amount, 0) * (CASE WHEN i.total_amount > 0 THEN (i.total_amount - COALESCE(i.gst_amount, 0)) / i.total_amount ELSE 1 END)
    ELSE COALESCE(i.refunded_amount, 0) - COALESCE((SELECT SUM(r.gst_refunded) FROM returns r WHERE r.invoice_id = i.id), 0) END)`;
const BILL_PROFIT_SQL = `
  ((i.total_amount - COALESCE(i.gst_amount, 0))
   - ${REFUNDED_NET_SQL}
   - ${BILL_COST_SQL})`;

module.exports = (ipcMain, db) => {
  // Get next bill number. Login-only: Billing-only in practice, but not sensitive.
  ipcMain.handle('get-next-bill-number', (event) => {
    const denied = checkPermission(event);
    if (denied) return denied;
    try {
      const result = db.prepare('SELECT MAX(bill_number) as maxBill FROM invoices').get();
      const maxBill = result.maxBill ? parseInt(result.maxBill.split('-')[1]) : 0;
      return `INV-${String(maxBill + 1).padStart(5, '0')}`;
    } catch (error) {
      return 'INV-00001';
    }
  });

  // Create invoice
  ipcMain.handle('create-invoice', (event, { billNumber, customerId, items, discount, paymentMode, userId, invoiceType }) => {
    const denied = checkPermission(event, 'billing');
    if (denied) return denied;
    try {
      if (!items || items.length === 0) {
        return { success: false, message: 'Cannot create an invoice with no items' };
      }

      const runInvoice = db.transaction(() => {
        // Lock in current stock and validate before writing anything (custom/one-off items skip stock tracking entirely)
        const stockCheck = db.prepare('SELECT current_stock, is_custom FROM products WHERE id = ?');
        for (const item of items) {
          const product = stockCheck.get(item.product_id);
          if (!product) {
            throw new Error(`Product ${item.product_id} not found`);
          }
          if (!(Number(item.unit_price) >= 0) || !(Number(item.subtotal) >= 0)) {
            throw new Error('An item has an invalid price');
          }
          if (!product.is_custom && product.current_stock < item.quantity) {
            throw new Error(`Insufficient stock for product ${item.product_id} (have ${product.current_stock}, need ${item.quantity})`);
          }
        }

        let totalAmount = 0;
        const reduceStock = db.prepare('UPDATE products SET current_stock = current_stock - ? WHERE id = ?');
        for (const item of items) {
          totalAmount += item.subtotal;
          // what these pieces cost (the oldest stock goes first), worked out before the stock is reduced
          item.cost = currentSaleCost(db, item.product_id, item.quantity);
          if (!item.isCustom) {
            reduceStock.run(item.quantity, item.product_id);
          }
        }

        totalAmount -= discount;

        // GST either sits inside the prices (tax is carved out of the total) or is added on top
        const shopSettings = db.prepare('SELECT gst_rate, prices_include_gst FROM shop_settings WHERE id = 1').get();
        // a plain 'invoice' carries no GST at all; a 'tax' invoice follows the shop's GST settings
        const invoiceKind = invoiceType === 'plain' ? 'plain' : 'tax';
        const gstRate = invoiceKind === 'plain' ? 0 : (shopSettings?.gst_rate || 0);
        const gstInclusive = invoiceKind === 'tax' && !!shopSettings?.prices_include_gst;
        let gstAmount;
        if (gstInclusive) {
          gstAmount = Math.round((totalAmount - totalAmount / (1 + gstRate / 100)) * 100) / 100;
        } else {
          gstAmount = Math.round(totalAmount * (gstRate / 100) * 100) / 100;
          totalAmount += gstAmount;
        }

        if (paymentMode === 'credit' && customerId) {
          db.prepare('UPDATE customers SET credit_balance = credit_balance + ? WHERE id = ?')
            .run(totalAmount, customerId);
        }

        const amountPaid = paymentMode === 'credit' ? 0 : totalAmount;

        const invoice = db.prepare(`
          INSERT INTO invoices (bill_number, customer_id, total_amount, discount_amount, gst_amount, gst_rate, gst_inclusive, invoice_type, amount_paid, payment_mode, created_by)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `).run(billNumber, customerId || null, totalAmount, discount, gstAmount, gstRate, gstInclusive ? 1 : 0, invoiceKind, amountPaid, paymentMode, userId);

        const itemInsert = db.prepare(`
          INSERT INTO invoice_items (invoice_id, product_id, quantity, unit_price, discount, subtotal, cost_landed, cost_gst)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);

        for (const item of items) {
          // the cost is saved on the line, so a later purchase never changes this bill's profit
          itemInsert.run(invoice.lastInsertRowid, item.product_id, item.quantity, item.unit_price, item.itemDiscount || 0, item.subtotal, item.cost.landed, item.cost.gst);
        }

        return invoice.lastInsertRowid;
      });

      const invoiceId = runInvoice();

      return { success: true, invoiceId, billNumber };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Edit a saved bill (Admin only): swap items, change quantities or the discount. The bill keeps its number, date,
  // customer, payment mode and GST rules; stock, the customer's due and every total are put right in one step, and
  // what the bill looked like before and after is kept in invoice_edits. A bill with returns against it can't be edited.
  ipcMain.handle('update-invoice', (event, { invoiceId, items, discount, reason, userId }) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      if (!items || items.length === 0) {
        return { success: false, message: 'A bill needs at least one item' };
      }
      if (!reason || !String(reason).trim()) {
        return { success: false, message: 'Enter a reason for the change' };
      }
      const round2 = (n) => Math.round(n * 100) / 100;

      const runEdit = db.transaction(() => {
        const invoice = db.prepare('SELECT * FROM invoices WHERE id = ?').get(invoiceId);
        if (!invoice) throw new Error('Bill not found');

        const returned = db.prepare('SELECT COUNT(*) AS n FROM returns WHERE invoice_id = ?').get(invoiceId).n;
        if (returned > 0 || (invoice.refunded_amount || 0) > 0) {
          throw new Error('This bill already has a return against it, so it can no longer be edited');
        }

        const snapshot = () => {
          const inv = db.prepare('SELECT total_amount, discount_amount, gst_amount, amount_paid FROM invoices WHERE id = ?').get(invoiceId);
          const lines = db.prepare(`
            SELECT ii.product_id, p.name AS product_name, ii.quantity, ii.unit_price, ii.discount, ii.subtotal
            FROM invoice_items ii JOIN products p ON p.id = ii.product_id WHERE ii.invoice_id = ?
          `).all(invoiceId);
          return JSON.stringify({ ...inv, items: lines });
        };
        const before = snapshot();

        // 1. take the old items back into stock (one-off custom items never touch stock)
        const productInfo = db.prepare('SELECT current_stock, is_custom, name FROM products WHERE id = ?');
        const oldLines = db.prepare('SELECT product_id, quantity FROM invoice_items WHERE invoice_id = ?').all(invoiceId);
        const addStock = db.prepare('UPDATE products SET current_stock = current_stock + ? WHERE id = ?');
        for (const line of oldLines) {
          const p = productInfo.get(line.product_id);
          if (p && !p.is_custom) addStock.run(line.quantity, line.product_id);
        }

        // 2. check the new items against that stock, then take them out
        const reduceStock = db.prepare('UPDATE products SET current_stock = current_stock - ? WHERE id = ?');
        const clean = [];
        for (const item of items) {
          const qty = Number(item.quantity);
          const unitPrice = Number(item.unit_price);
          if (!Number.isInteger(qty) || qty <= 0) throw new Error('Quantities must be whole numbers above 0');
          if (!(unitPrice >= 0)) throw new Error('A price is invalid');
          const p = productInfo.get(item.product_id);
          if (!p) throw new Error(`Product ${item.product_id} not found`);
          if (!p.is_custom && p.current_stock < qty) {
            throw new Error(`Not enough stock for ${p.name} (have ${p.current_stock}, need ${qty})`);
          }
          const lineTotal = qty * unitPrice;
          const itemDiscount = Math.min(Math.max(0, Number(item.itemDiscount) || 0), lineTotal);
          clean.push({ product_id: item.product_id, quantity: qty, unit_price: unitPrice, itemDiscount,
                       subtotal: lineTotal - itemDiscount, isCustom: !!p.is_custom });
        }
        // an item that was already on the bill in the same quantity keeps the cost saved when it was sold; anything
        // else is costed now (oldest stock first), before its stock is taken out
        const oldCosts = new Map();
        for (const l of db.prepare('SELECT product_id, quantity, cost_landed, cost_gst FROM invoice_items WHERE invoice_id = ? AND cost_landed IS NOT NULL').all(invoiceId)) {
          if (!oldCosts.has(l.product_id)) oldCosts.set(l.product_id, { qty: l.quantity, landed: l.cost_landed, gst: l.cost_gst || 0 });
        }
        for (const item of clean) {
          const old = oldCosts.get(item.product_id);
          item.cost = old && old.qty === item.quantity ? old : currentSaleCost(db, item.product_id, item.quantity);
          if (!item.isCustom) reduceStock.run(item.quantity, item.product_id);
        }

        // 3. totals, worked out with the GST rules this bill was made with (not today's settings)
        const billDiscount = Math.max(0, Number(discount) || 0);
        let totalAmount = clean.reduce((t, i) => t + i.subtotal, 0) - billDiscount;
        if (totalAmount < 0) throw new Error('The discount is more than the bill total');
        let gstRate = invoice.gst_rate;
        if (gstRate == null) {
          // a bill made before the rate was stored: use the shop's rate only if that bill carried GST
          gstRate = invoice.gst_amount > 0 ? (db.prepare('SELECT gst_rate FROM shop_settings WHERE id = 1').get()?.gst_rate || 0) : 0;
        }
        const gstInclusive = !!invoice.gst_inclusive;
        let gstAmount;
        if (gstInclusive) {
          gstAmount = round2(totalAmount - totalAmount / (1 + gstRate / 100));
        } else {
          gstAmount = round2(totalAmount * (gstRate / 100));
          totalAmount += gstAmount;
        }
        totalAmount = round2(totalAmount);

        // 4. money: a credit bill moves the customer's due by the difference; cash/card bills are simply paid in full
        let amountPaid;
        if (invoice.payment_mode === 'credit') {
          amountPaid = invoice.amount_paid || 0;
          if (totalAmount < amountPaid - 0.005) {
            throw new Error(`The customer has already paid ₹${amountPaid.toFixed(2)} on this credit bill, which is more than the new total of ₹${totalAmount.toFixed(2)}`);
          }
          if (invoice.customer_id) {
            db.prepare('UPDATE customers SET credit_balance = credit_balance + ? WHERE id = ?')
              .run(totalAmount - invoice.total_amount, invoice.customer_id);
          }
        } else {
          amountPaid = totalAmount;
        }

        // 5. write the bill
        db.prepare('DELETE FROM invoice_items WHERE invoice_id = ?').run(invoiceId);
        const itemInsert = db.prepare(`
          INSERT INTO invoice_items (invoice_id, product_id, quantity, unit_price, discount, subtotal, cost_landed, cost_gst)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `);
        for (const item of clean) {
          itemInsert.run(invoiceId, item.product_id, item.quantity, item.unit_price, item.itemDiscount, item.subtotal, item.cost.landed, item.cost.gst);
        }
        db.prepare('UPDATE invoices SET total_amount = ?, discount_amount = ?, gst_amount = ?, gst_rate = ?, amount_paid = ? WHERE id = ?')
          .run(totalAmount, billDiscount, gstAmount, gstRate, amountPaid, invoiceId);

        db.prepare('INSERT INTO invoice_edits (invoice_id, bill_number, edited_by, reason, before_json, after_json) VALUES (?, ?, ?, ?, ?, ?)')
          .run(invoiceId, invoice.bill_number, userId || null, String(reason).trim(), before, snapshot());

        return { totalAmount, gstAmount };
      });

      const result = runEdit();
      return { success: true, invoiceId, ...result };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Get invoice details. Login-or-trusted: used by Billing (logged-in) and the
  // standalone invoice-print window, which has no login session of its own.
  ipcMain.handle('get-invoice', (event, invoiceId) => {
    const denied = requireLoginOrTrusted(event);
    if (denied) return denied;
    try {
      const invoice = db.prepare(`
        SELECT i.*, c.name as customer_name, c.phone as customer_phone, c.address as customer_address, c.gstin as customer_gstin,
          u.username as created_by_username
        FROM invoices i
        LEFT JOIN customers c ON i.customer_id = c.id
        LEFT JOIN users u ON i.created_by = u.id
        WHERE i.id = ?
      `).get(invoiceId);
      const items = db.prepare(`
        SELECT ii.*, p.name as product_name, p.barcode, p.hsn_code, p.current_stock, p.is_custom, ${saleUnitCostSql('p', 'i', 'ii')} AS unit_cost,
          COALESCE((SELECT SUM(quantity) FROM return_items WHERE invoice_item_id = ii.id), 0) AS returned_qty
        FROM invoice_items ii
        JOIN products p ON ii.product_id = p.id
        JOIN invoices i ON i.id = ii.invoice_id
        WHERE ii.invoice_id = ?
      `).all(invoiceId);

      const result = { ...invoice, items };
      // Cost and profit only go to the Admin's window (the print window and other users never get them)
      if (getSession(event.sender.id)?.role === 'Admin') {
        result.bill_cost = db.prepare(`SELECT ${BILL_COST_SQL} AS c FROM invoices i WHERE i.id = ?`).get(invoiceId).c;
        result.bill_profit = db.prepare(`SELECT ${BILL_PROFIT_SQL} AS p FROM invoices i WHERE i.id = ?`).get(invoiceId).p;
      } else {
        for (const it of result.items) delete it.unit_cost;
      }
      return result;
    } catch (error) {
      return null;
    }
  });

  // Get all invoices
  ipcMain.handle('get-invoices', (event, { startDate, endDate, limit = 100 }) => {
    const denied = checkPermission(event, 'billing');
    if (denied) return denied;
    try {
      const isAdmin = getSession(event.sender.id)?.role === 'Admin';
      let query = `
        SELECT i.*, c.name as customer_name, u.username,
          ${isAdmin ? BILL_PROFIT_SQL + ' AS profit,' : ''}
          (SELECT COALESCE(SUM(quantity), 0) FROM invoice_items WHERE invoice_id = i.id) AS items_qty,
          (SELECT COALESCE(SUM(ri.quantity), 0) FROM return_items ri JOIN invoice_items ii ON ii.id = ri.invoice_item_id WHERE ii.invoice_id = i.id) AS returned_qty
        FROM invoices i
        LEFT JOIN customers c ON i.customer_id = c.id
        LEFT JOIN users u ON i.created_by = u.id
      `;

      const params = [];

      if (startDate && endDate) {
        query += ` WHERE DATE(i.invoice_date) BETWEEN ? AND ?`;
        params.push(startDate, endDate);
      }

      query += ` ORDER BY i.invoice_date DESC LIMIT ?`;
      params.push(limit);

      const invoices = db.prepare(query).all(...params);
      return invoices;
    } catch (error) {
      return [];
    }
  });

  // Search products by barcode or name. Login-only: used by both Billing and Purchase.
  ipcMain.handle('search-product', (event, query) => {
    const denied = checkPermission(event);
    if (denied) return denied;
    try {
      const products = db.prepare(`
        SELECT * FROM products
        WHERE (barcode LIKE ? OR name LIKE ? OR sku LIKE ?) AND is_custom IS NOT 1
        LIMIT 10
      `).all(`%${query}%`, `%${query}%`, `%${query}%`);

      return products;
    } catch (error) {
      return [];
    }
  });

  // Get product by barcode. Login-only: used by both Billing and Purchase (duplicate-barcode check).
  ipcMain.handle('get-product-by-barcode', (event, barcode) => {
    const denied = checkPermission(event);
    if (denied) return denied;
    try {
      const product = db.prepare('SELECT * FROM products WHERE barcode = ?').get(barcode);
      return product || null;
    } catch (error) {
      return null;
    }
  });
};
