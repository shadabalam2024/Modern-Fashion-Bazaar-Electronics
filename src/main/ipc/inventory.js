const { dialog } = require('electron');
const { checkPermission } = require('../session');
const { buildInventoryWorkbook } = require('../excelExport');
const { nextBarcodes } = require('../barcodes');

const { up } = require('../caps');
const CAPS_PRODUCT_COLUMNS = ['brand', 'item_name', 'color', 'season', 'size', 'style_name'];
const EXTRA_COLUMNS = ['brand', 'season', 'hsn_code', 'mrp', 'size', 'color', 'style_name', 'item_name'];

const { gstPerUnitSql, isPlainSql, nextPieceCost, replayFifo } = require('../saleCost');

module.exports = (ipcMain, db) => {
  const insertProduct = db.prepare(`
    INSERT INTO products (name, sku, barcode, category_id, cost_price, selling_price, current_stock, min_stock_level,
      ${EXTRA_COLUMNS.join(', ')})
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ${EXTRA_COLUMNS.map(() => '?').join(', ')})
  `);
  // Optional descriptive fields, empty string -> null; mrp must be a number
  const extraFields = (p) => EXTRA_COLUMNS.map(c => {
    const v = p[c];
    if (v === undefined || v === null || v === '') return null;
    if (c === 'mrp') return Number(v);
    if (CAPS_PRODUCT_COLUMNS.includes(c)) return up(v) || null;
    return String(v).trim();
  });

  // Get all products. Login-only: used across Billing, Purchase, and Inventory, each
  // with a different permission - the common requirement is just being logged in.
  ipcMain.handle('get-products', (event) => {
    const denied = checkPermission(event);
    if (denied) return denied;
    try {
      const products = db.prepare(`
        SELECT p.*, c.name as category_name,
          (SELECT pi.unit_cost FROM purchase_items pi
             JOIN purchases pu ON pu.id = pi.purchase_id
            WHERE pi.product_id = p.id AND pu.status = 'received'
            ORDER BY pu.id DESC, pi.id DESC LIMIT 1) AS last_unit_cost,
          (SELECT pi.landed_unit_cost FROM purchase_items pi
             JOIN purchases pu ON pu.id = pi.purchase_id
            WHERE pi.product_id = p.id AND pu.status = 'received' AND pi.landed_unit_cost IS NOT NULL
            ORDER BY pu.id DESC, pi.id DESC LIMIT 1) AS landed_cost,
          -- the same cost with the GST that was paid on it (its share of the purchase's GST, per unit)
          (SELECT COALESCE(pi.landed_unit_cost, pi.unit_cost)
                  + COALESCE(pu.gst_amount, 0) * pi.unit_cost / NULLIF((SELECT SUM(x.quantity * x.unit_cost) FROM purchase_items x WHERE x.purchase_id = pu.id), 0)
             FROM purchase_items pi
             JOIN purchases pu ON pu.id = pi.purchase_id
            WHERE pi.product_id = p.id AND pu.status = 'received' AND pi.landed_unit_cost IS NOT NULL
            ORDER BY pu.id DESC, pi.id DESC LIMIT 1) AS cost_with_gst,
          -- when this product last came into stock: its newest received purchase, or when it was created
          MAX(p.created_at, COALESCE((SELECT MAX(COALESCE(pu.received_at, pu.purchase_date)) FROM purchase_items pi
             JOIN purchases pu ON pu.id = pi.purchase_id
            WHERE pi.product_id = p.id AND pu.status = 'received'), p.created_at)) AS stocked_at
        FROM products p
        LEFT JOIN categories c ON p.category_id = c.id
        WHERE p.is_custom IS NOT 1
        ORDER BY p.name
      `).all();
      return products;
    } catch (error) {
      return [];
    }
  });

  // Add a one-off item for a sale (not part of the regular catalog, doesn't track stock)
  ipcMain.handle('add-custom-item', (event, { name, price }) => {
    const denied = checkPermission(event, 'billing');
    if (denied) return denied;
    try {
      const result = db.prepare(`
        INSERT INTO products (name, cost_price, selling_price, current_stock, min_stock_level, is_custom)
        VALUES (?, ?, ?, ?, ?, 1)
      `).run(up(name), price, price, 999999, 0);

      return { success: true, productId: result.lastInsertRowid };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Add product
  ipcMain.handle('add-product', (event, product) => {
    const denied = checkPermission(event, 'inventory');
    if (denied) return denied;
    try {
      product.name = up(product.name);
      product.sku = up(product.sku) || null;
      const barcode = product.barcode || (product.autoBarcode ? nextBarcodes(db, 1)[0] : null);
      const result = insertProduct.run(
        product.name,
        product.sku || null,
        barcode,
        product.category_id || null,
        product.cost_price,
        product.selling_price,
        product.current_stock || 0,
        product.min_stock_level || 5,
        ...extraFields(product)
      );

      return { success: true, productId: result.lastInsertRowid, barcode };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // One product per size (and colour) of the same style, each with its own barcode and stock.
  // Names become "Style - Item - Colour - Size" so Billing, receipts and reports show them as-is.
  ipcMain.handle('add-product-variants', (event, { style, color, sizes, ...product }) => {
    const denied = checkPermission(event, 'inventory');
    if (denied) return denied;
    try {
      style = up(style);
      const sizeList = [...new Set((sizes || []).map(s => up(s)).filter(Boolean))];
      color = up(color);
      product.item_name = up(product.item_name);
      if (!String(style || '').trim()) return { success: false, message: 'Enter a product name' };
      if (sizeList.length === 0) return { success: false, message: 'Enter at least one size' };

      const created = db.transaction(() => {
        const barcodes = nextBarcodes(db, sizeList.length);
        return sizeList.map((size, i) => {
          const name = [String(style).trim(), String(product.item_name || '').trim(), String(color || '').trim(), size].filter(Boolean).join(' - ');
          const result = insertProduct.run(
            name, null, barcodes[i], product.category_id || null, product.cost_price, product.selling_price,
            0, product.min_stock_level || 5,
            ...extraFields({ ...product, size, color: color || null, style_name: String(style).trim() })
          );
          return { id: result.lastInsertRowid, name, barcode: barcodes[i], size, cost_price: product.cost_price, selling_price: product.selling_price, mrp: product.mrp ?? null };
        });
      })();
      return { success: true, products: created };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Update product
  ipcMain.handle('update-product', (event, { id, ...product }) => {
    const denied = checkPermission(event, 'inventory');
    if (denied) return denied;
    try {
      const runUpdate = db.transaction(() => {
        const existing = db.prepare('SELECT cost_price FROM products WHERE id = ?').get(id);
        product.name = up(product.name);
        product.sku = up(product.sku) || null;

        db.prepare(`
          UPDATE products SET
          name = ?, sku = ?, barcode = ?, category_id = ?,
          cost_price = ?, selling_price = ?, min_stock_level = ?,
          ${EXTRA_COLUMNS.map(c => `${c} = ?`).join(', ')}
          WHERE id = ?
        `).run(
          product.name,
          product.sku,
          product.barcode,
          product.category_id,
          product.cost_price,
          product.selling_price,
          product.min_stock_level,
          ...extraFields(product),
          id
        );

        if (existing && existing.cost_price !== product.cost_price) {
          db.prepare(`
            INSERT INTO cost_price_history (product_id, old_cost_price, new_cost_price, source)
            VALUES (?, ?, ?, 'manual')
          `).run(id, existing.cost_price, product.cost_price);
        }
      });

      runUpdate();

      return { success: true };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Get a product's cost price history (purchases + manual edits), newest first
  ipcMain.handle('get-cost-price-history', (event, productId) => {
    const denied = checkPermission(event, 'inventory');
    if (denied) return denied;
    try {
      const history = db.prepare(`
        SELECT cph.*, s.name as supplier_name,
          (SELECT pi.unit_cost FROM purchase_items pi
            WHERE pi.purchase_id = cph.purchase_id AND pi.product_id = cph.product_id LIMIT 1) AS plain_unit_cost,
          -- first purchase: nothing in stock before it (older rows without stock_before: no earlier purchase logged)
          CASE WHEN cph.source = 'purchase' AND COALESCE(cph.stock_before = 0,
            NOT EXISTS (SELECT 1 FROM cost_price_history e WHERE e.product_id = cph.product_id AND e.source = 'purchase' AND e.id < cph.id))
            THEN 1 ELSE 0 END AS is_first_purchase
        FROM cost_price_history cph
        LEFT JOIN purchases p ON cph.purchase_id = p.id
        LEFT JOIN suppliers s ON p.supplier_id = s.id
        WHERE cph.product_id = ?
        ORDER BY cph.changed_at DESC
      `).all(productId);

      return history;
    } catch (error) {
      return [];
    }
  });

  // Everything that has happened to one item: purchases, supplier returns, sales and customer returns,
  // newest first, with totals. Profit uses the item's current cost (average landed cost), as the reports do.
  ipcMain.handle('get-item-history', (event, productId) => {
    const denied = checkPermission(event, 'inventory');
    if (denied) return denied;
    try {
      const product = db.prepare('SELECT id, name, current_stock, cost_price, selling_price FROM products WHERE id = ?').get(productId);
      if (!product) return { success: false, message: 'Product not found' };
      const cost = product.cost_price || 0;
      // on a plain invoice no GST is claimed, so the GST paid on the purchase is part of what the piece cost
      const gstUnit = db.prepare(`SELECT ${gstPerUnitSql('p')} AS g FROM products p WHERE p.id = ?`).get(productId).g || 0;
      const lastUnitCost = db.prepare(`SELECT pi.unit_cost AS c FROM purchase_items pi JOIN purchases pu ON pu.id = pi.purchase_id
        WHERE pi.product_id = ? AND pu.status = 'received' AND pi.landed_unit_cost IS NOT NULL ORDER BY pu.id DESC, pi.id DESC LIMIT 1`).get(productId)?.c ?? null;
      // a bill line's cost is the one saved on it the day it was sold (a line without one uses today's)
      const lineLanded = (r) => r.sc_landed ?? cost;
      const lineGst = (r) => (r.sc_landed != null ? r.sc_gst : gstUnit);
      const costOn = (r) => lineLanded(r) + (r.plain ? lineGst(r) : 0);

      const purchases = db.prepare(`
        SELECT 'purchase' AS type, pi.id AS item_id, COALESCE(pu.received_at, pu.purchase_date) AS date, 'Purchase #' || pu.id AS ref,
               s.name AS party, pi.quantity AS qty, pi.unit_cost AS unit_cost,
               COALESCE(pi.landed_unit_cost, pi.unit_cost) AS landed_cost, pi.selling_price AS price,
               COALESCE(pi.landed_unit_cost, pi.unit_cost)
                 * (1 + COALESCE(pu.gst_amount, 0) / NULLIF((SELECT SUM(x.quantity * COALESCE(x.landed_unit_cost, x.unit_cost)) FROM purchase_items x WHERE x.purchase_id = pu.id), 0)) AS landed_gst
        FROM purchase_items pi
        JOIN purchases pu ON pu.id = pi.purchase_id
        JOIN suppliers s ON s.id = pu.supplier_id
        WHERE pi.product_id = ? AND pu.status = 'received'
      `).all(productId);

      // Replay the item's stock: which purchase (batch 1, 2, 3 ... in the order bought) each sale took its pieces from,
      // and how many pieces of each purchase are still on the shelf (the oldest stock is sold first)
      const fifo = {};
      replayFifo(db, productId, fifo);
      const leftByItem = new Map();
      for (const l of fifo.queue) if (l.itemId != null) leftByItem.set(l.itemId, (leftByItem.get(l.itemId) || 0) + l.qty);
      for (const r of purchases) { r.left = leftByItem.get(r.item_id) ?? 0; r.batch = fifo.batchOf.get(r.item_id) ?? null; }
      const batchesOf = (lineId) => {
        const out = [];
        for (const part of fifo.parts.get(lineId) || []) {
          const key = part.opening ? 'Opening stock' : part.itemId != null ? fifo.batchOf.get(part.itemId) : null;
          const prev = out.find(o => o.batch === key);
          if (prev) prev.qty += part.qty; else out.push({ batch: key, qty: part.qty });
        }
        return out;
      };

      // the purchase price of the newest purchase on or before a given date (what was paid the last time before then)
      const buyPriceAt = (date) => {
        let best = null;
        for (const pu of purchases) {
          if (String(pu.date) <= String(date) && (best === null || String(pu.date) >= String(best.date))) best = pu;
        }
        return best ? best.unit_cost : lastUnitCost;
      };

      const supplierReturns = db.prepare(`
        SELECT 'supplier_return' AS type, pr.return_date AS date, 'Purchase #' || pr.purchase_id AS ref,
               s.name AS party, -pri.quantity AS qty, pi.unit_cost AS unit_cost, pri.unit_cost AS landed_cost, NULL AS price,
               pri.unit_cost + COALESCE(pu.gst_amount, 0) * pi.unit_cost / NULLIF((SELECT SUM(x.quantity * x.unit_cost) FROM purchase_items x WHERE x.purchase_id = pu.id), 0) AS landed_gst
        FROM purchase_return_items pri
        JOIN purchase_returns pr ON pr.id = pri.return_id
        JOIN purchase_items pi ON pi.id = pri.purchase_item_id
        JOIN purchases pu ON pu.id = pr.purchase_id
        JOIN suppliers s ON s.id = pu.supplier_id
        WHERE pri.product_id = ?
      `).all(productId);

      // A bill's line total can still contain GST (prices that include it) and an invoice-level discount, so each
      // line's share of the bill is worked out the way the invoice itself was: the amount without GST is what is
      // earned, GST is shown separately, and profit is the amount without GST less cost (same as the Account page).
      const billShare = (r) => {
        const base = r.inv_sub - (r.disc || 0);                      // bill amount after discount, before GST is added on
        const w = r.inv_sub > 0 ? r.line / r.inv_sub : 0;            // this line's share of the bill
        const exGst = (r.incl ? base - r.gst : base) * w;            // what the shop earns on this line
        // discount on this line = the discount typed on the line + its share of any discount on the whole bill
        return { exGst, gst: r.gst * w, discount: (r.item_disc || 0) + (r.disc || 0) * w };
      };
      // Per-unit price chain as shown on screen: price without GST -> GST on it -> final price (what one unit
      // costs the customer before any discount). Where the bill's prices include GST the typed price is the
      // final price and the GST is carved out of it; otherwise the typed price is already without GST.
      const unitPricing = (r) => {
        const rate = r.rate || 0;
        const exUnit = r.incl ? r.list_price / (1 + rate / 100) : r.list_price;
        const gstUnit = exUnit * rate / 100;
        return { exUnit, gstUnit, finalUnit: exUnit + gstUnit };
      };
      const billColumns = `
               ii.unit_price AS list_price, COALESCE(ii.discount, 0) AS item_disc, ii.subtotal AS line, COALESCE(i.discount_amount, 0) AS disc, COALESCE(i.gst_amount, 0) AS gst,
               COALESCE(i.gst_inclusive, 0) AS incl, COALESCE(i.gst_rate, 0) AS rate, ${isPlainSql('i')} AS plain,
               ii.id AS line_id, ii.cost_landed AS sc_landed, COALESCE(ii.cost_gst, 0) AS sc_gst,
               (SELECT SUM(subtotal) FROM invoice_items WHERE invoice_id = i.id) AS inv_sub`;

      const sales = db.prepare(`
        SELECT 'sale' AS type, i.invoice_date AS date, 'Bill ' || i.bill_number AS ref,
               COALESCE(c.name, 'Walk-in customer') AS party, ii.quantity AS qty, ${billColumns}
        FROM invoice_items ii
        JOIN invoices i ON i.id = ii.invoice_id
        LEFT JOIN customers c ON c.id = i.customer_id
        WHERE ii.product_id = ?
      `).all(productId).map(r => {
        const { exGst, gst } = billShare(r);
        const u = unitPricing(r);
        const total = exGst + gst;
        // per piece: Sold at (no GST) - discount = final price (no GST); GST on that; qty x (final + GST) = total
        const finalUnit = r.qty ? exGst / r.qty : 0;
        const c = costOn(r);
        return { type: r.type, date: r.date, ref: r.ref, party: r.party, invoice_type: r.plain ? 'plain' : 'tax', batches: batchesOf(r.line_id), qty: r.qty, unit_cost: buyPriceAt(r.date), landed_cost: lineLanded(r), landed_gst: lineLanded(r) + lineGst(r), cost_used: c,
                 price: u.exUnit, discount_unit: u.exUnit - finalUnit, final_price: finalUnit, gst_unit: r.qty ? gst / r.qty : 0,
                 ex_gst: exGst, gst, total, cost_total: r.qty * c, profit: exGst - r.qty * c };
      });

      const saleReturns = db.prepare(`
        SELECT 'sale_return' AS type, r.return_date AS date, 'Return ' || r.return_number AS ref,
               COALESCE(c.name, 'Walk-in customer') AS party, ri.quantity AS ret_qty, ri.subtotal AS refund, ri.restocked AS restocked,
               ii.quantity AS qty, ${billColumns}
        FROM return_items ri
        JOIN returns r ON r.id = ri.return_id
        JOIN invoice_items ii ON ii.id = ri.invoice_item_id
        JOIN invoices i ON i.id = ii.invoice_id
        LEFT JOIN customers c ON c.id = r.customer_id
        WHERE ri.product_id = ?
      `).all(productId).map(r => {
        const share = billShare(r);
        const frac = r.qty ? r.ret_qty / r.qty : 0;                  // part of the original line that came back
        const exGst = share.exGst * frac, gst = share.gst * frac;
        const u = unitPricing(r);
        const total = -(exGst + gst);
        const finalUnit = r.ret_qty ? exGst / r.ret_qty : 0;
        const c = costOn(r);
        return { type: r.type, date: r.date, ref: r.ref, party: r.party, invoice_type: r.plain ? 'plain' : 'tax', qty: -r.ret_qty, unit_cost: buyPriceAt(r.date), landed_cost: lineLanded(r), landed_gst: lineLanded(r) + lineGst(r), cost_used: c,
                 price: u.exUnit, discount_unit: u.exUnit - finalUnit, final_price: finalUnit, gst_unit: r.ret_qty ? gst / r.ret_qty : 0,
                 gst: -gst, ex_gst: -exGst, total,
                 // the cost comes back only if the item went back into stock
                 cost_total: r.restocked ? -r.ret_qty * c : 0,
                 profit: -exGst + (r.restocked ? r.ret_qty * c : 0) };
      });

      const rows = [
        ...purchases.map(r => ({ ...r, subtotal: r.qty * r.unit_cost, total: r.qty * r.landed_cost, profit: null })),
        ...supplierReturns.map(r => ({ ...r, subtotal: r.qty * r.unit_cost, total: r.qty * r.landed_cost, profit: null })),
        ...sales,
        ...saleReturns
      ].sort((a, b) => String(b.date).localeCompare(String(a.date)));

      const sum = (list, f) => list.reduce((t, r) => t + f(r), 0);
      const next = nextPieceCost(db, productId);
      const summary = {
        bought_qty: sum(purchases, r => r.qty) + sum(supplierReturns, r => r.qty),
        bought_total: sum(purchases, r => r.qty * r.landed_cost) + sum(supplierReturns, r => r.qty * r.landed_cost),
        sold_qty: sum(sales, r => r.qty) + sum(saleReturns, r => r.qty),
        sold_total: sum(sales, r => r.ex_gst) + sum(saleReturns, r => r.ex_gst),   // sales without GST
        sold_gst: sum(sales, r => r.gst) + sum(saleReturns, r => r.gst),
        profit: sum(sales, r => r.profit) + sum(saleReturns, r => r.profit),
        stock: product.current_stock,
        cost_price: cost,
        // what the next piece sold costs (the oldest piece still in stock): landed, and landed + its GST
        next_cost: next ? next.landed : null,
        next_cost_with_gst: next ? next.landed + next.gst : null,
        selling_price: product.selling_price
      };
      return { success: true, product, rows, summary };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Delete product
  ipcMain.handle('delete-product', (event, productId) => {
    const denied = checkPermission(event, 'inventory');
    if (denied) return denied;
    try {
      db.prepare('DELETE FROM products WHERE id = ?').run(productId);
      return { success: true };
    } catch (error) {
      if (error.code === 'SQLITE_CONSTRAINT_FOREIGNKEY') {
        return {
          success: false,
          message: "This product can't be deleted because it has purchase, sale, or return history - deleting it would break those past records. Set its stock to 0 or edit it instead of deleting it."
        };
      }
      return { success: false, message: error.message };
    }
  });

  // Get low stock products. Login-only: feeds the Dashboard (see analytics.js's
  // get-today-sales for the same reasoning), which every logged-in role can see.
  ipcMain.handle('get-low-stock-products', (event) => {
    const denied = checkPermission(event);
    if (denied) return denied;
    try {
      const products = db.prepare(`
        SELECT * FROM products
        WHERE current_stock <= min_stock_level AND is_custom IS NOT 1
        ORDER BY current_stock ASC
      `).all();
      return products;
    } catch (error) {
      return [];
    }
  });

  // Adjust stock
  ipcMain.handle('adjust-stock', (event, { productId, newStock, reason }) => {
    const denied = checkPermission(event, 'inventory');
    if (denied) return denied;
    try {
      db.prepare('UPDATE products SET current_stock = ? WHERE id = ?')
        .run(newStock, productId);

      return { success: true };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Get categories. Login-only: used by both Inventory and Purchase (new-product forms).
  ipcMain.handle('get-categories', (event) => {
    const denied = checkPermission(event);
    if (denied) return denied;
    try {
      const categories = db.prepare('SELECT * FROM categories ORDER BY name').all();
      return categories;
    } catch (error) {
      return [];
    }
  });

  // Add category
  ipcMain.handle('add-category', (event, name) => {
    const denied = checkPermission(event, 'inventory');
    if (denied) return denied;
    try {
      const result = db.prepare('INSERT INTO categories (name) VALUES (?)').run(up(name));
      return { success: true, categoryId: result.lastInsertRowid };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Import products from CSV
  ipcMain.handle('import-products', (event, products) => {
    const denied = checkPermission(event, 'inventory');
    if (denied) return denied;
    try {
      const insert = db.prepare(`
        INSERT INTO products (name, sku, barcode, category_id, cost_price, selling_price, current_stock, min_stock_level)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      let imported = 0;
      for (const p of products) {
        try {
          insert.run(
            up(p.name),
            up(p.sku) || null,
            p.barcode,
            p.category_id || null,
            p.cost_price,
            p.selling_price,
            p.current_stock || 0,
            p.min_stock_level || 5
          );
          imported++;
        } catch (e) {
          // Skip duplicate or invalid records
        }
      }

      return { success: true, imported };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Export inventory + full sales + full purchase history to a 3-sheet Excel workbook -
  // a save dialog lets the user pick where to put it.
  ipcMain.handle('export-inventory-excel', async (event) => {
    const denied = checkPermission(event, 'inventory');
    if (denied) return denied;
    try {
      const workbook = buildInventoryWorkbook(db);

      const result = await dialog.showSaveDialog({
        title: 'Export Inventory, Sales & Purchases',
        defaultPath: `inventory-export-${new Date().toISOString().slice(0, 10)}.xlsx`,
        filters: [{ name: 'Excel Workbook', extensions: ['xlsx'] }]
      });
      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true };
      }

      await workbook.xlsx.writeFile(result.filePath);
      return { success: true, filePath: result.filePath };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });
};
