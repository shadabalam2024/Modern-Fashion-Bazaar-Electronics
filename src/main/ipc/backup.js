const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const { dialog } = require('electron');
const { checkPermission, clearSession } = require('../session');
const { buildInventoryWorkbook } = require('../excelExport');
const { buildBackup, applyBackup, restoreLogo } = require('../jsonBackup');
const { backfillSaleCosts } = require('../saleCost');
const Database = require('better-sqlite3');

const MAX_JSON_BYTES = 200 * 1024 * 1024;

module.exports = (ipcMain, db) => {
  // Export everything to one portable .json file the user picks a location for
  ipcMain.handle('export-backup-json', async (event) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      const stamp = new Date().toISOString().slice(0, 10);
      const result = await dialog.showSaveDialog({
        title: 'Export Backup (JSON)',
        defaultPath: `modern-fashion-bazaar-backup-${stamp}.json`,
        filters: [{ name: 'JSON Backup', extensions: ['json'] }]
      });
      if (result.canceled || !result.filePath) return { success: false, canceled: true };

      const backup = buildBackup(db, app.getVersion());
      fs.writeFileSync(result.filePath, JSON.stringify(backup));
      const rows = Object.values(backup.tables).reduce((n, t) => n + t.length, 0);
      return { success: true, filePath: result.filePath, tables: Object.keys(backup.tables).length, rows };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Replace ALL data with the contents of a JSON backup. The file is chosen in the main
  // process (never a path sent from the renderer), a safety copy of the current database
  // is saved first, and the swap is all-or-nothing.
  ipcMain.handle('import-backup-json', async (event) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      const picked = await dialog.showOpenDialog({
        title: 'Import Backup (JSON)',
        properties: ['openFile'],
        filters: [{ name: 'JSON Backup', extensions: ['json'] }]
      });
      if (picked.canceled || !picked.filePaths?.length) return { success: false, canceled: true };

      const filePath = picked.filePaths[0];
      if (fs.statSync(filePath).size > MAX_JSON_BYTES) {
        return { success: false, message: 'File is too large to be a shop backup' };
      }
      let data;
      try {
        data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
      } catch (e) {
        return { success: false, message: 'This file is not valid JSON' };
      }

      // Safety copy first, so a wrong file can always be undone from Backup & Restore
      const backupDir = path.join(app.getPath('userData'), 'backups');
      if (!fs.existsSync(backupDir)) fs.mkdirSync(backupDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const safetyPath = path.join(backupDir, `shop-backup-before-json-import-${stamp}.db`);
      await db.backup(safetyPath);

      const counts = applyBackup(db, data);
      // a backup made by an older version can still hold GST inside item costs and has no saved cost on its bill
      // lines: put the costs right first, then fill each bill line in as of its sale day
      const { fixGstInCost, repairStuckCosts } = require('../gstCostFix');
      fixGstInCost(db, backupDir);
      repairStuckCosts(db, backupDir);
      backfillSaleCosts(db);
      restoreLogo(db, data, app.getPath('userData'));

      // Users/roles were replaced, so the current login may no longer exist - make them log in again
      clearSession(event.sender.id);
      return { success: true, ...counts, safetyPath };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Create backup
  ipcMain.handle('create-backup', async (event) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      const dbPath = path.join(app.getPath('userData'), 'shop.db');
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupDir = path.join(app.getPath('userData'), 'backups');

      // Create backups directory if it doesn't exist
      if (!fs.existsSync(backupDir)) {
        fs.mkdirSync(backupDir, { recursive: true });
      }

      const backupPath = path.join(backupDir, `shop-backup-${timestamp}.db`);

      // Copy database file
      fs.copyFileSync(dbPath, backupPath);

      return { success: true, backupPath, message: 'Backup created successfully' };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // List backups
  ipcMain.handle('list-backups', (event) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      const backupDir = path.join(app.getPath('userData'), 'backups');

      if (!fs.existsSync(backupDir)) {
        return [];
      }

      const files = fs.readdirSync(backupDir);
      const backups = files
        .filter(f => f.endsWith('.db'))
        .map(f => {
          const filePath = path.join(backupDir, f);
          const stats = fs.statSync(filePath);
          return {
            filename: f,
            path: filePath,
            size: stats.size,
            createdAt: stats.birthtime
          };
        })
        .sort((a, b) => b.createdAt - a.createdAt);

      return backups;
    } catch (error) {
      return [];
    }
  });

  // Restore backup
  ipcMain.handle('restore-backup', (event, backupPath) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      const dbPath = path.join(app.getPath('userData'), 'shop.db');

      // Create backup of current database before restoring
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-');
      const backupDir = path.join(app.getPath('userData'), 'backups');
      const currentBackup = path.join(backupDir, `shop-backup-before-restore-${timestamp}.db`);

      if (fs.existsSync(dbPath)) {
        fs.copyFileSync(dbPath, currentBackup);
      }

      // Restore backup
      fs.copyFileSync(backupPath, dbPath);

      return { success: true, message: 'Backup restored successfully' };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Delete backup
  ipcMain.handle('delete-backup', (event, backupPath) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    try {
      if (fs.existsSync(backupPath)) {
        fs.unlinkSync(backupPath);
      }
      return { success: true };
    } catch (error) {
      return { success: false, message: error.message };
    }
  });

  // Export a saved backup's inventory + sales + purchase history to a 3-sheet Excel
  // workbook, without touching the live database - opens the backup file read-only.
  ipcMain.handle('export-backup-excel', async (event, backupPath) => {
    const denied = checkPermission(event, 'admin');
    if (denied) return denied;
    let backupDb;
    try {
      if (!fs.existsSync(backupPath)) {
        return { success: false, message: 'Backup file not found' };
      }
      backupDb = new Database(backupPath, { readonly: true, fileMustExist: true });
      const workbook = buildInventoryWorkbook(backupDb);
      backupDb.close();

      const defaultName = path.basename(backupPath, '.db') + '.xlsx';
      const result = await dialog.showSaveDialog({
        title: 'Export Backup to Excel',
        defaultPath: defaultName,
        filters: [{ name: 'Excel Workbook', extensions: ['xlsx'] }]
      });
      if (result.canceled || !result.filePath) {
        return { success: false, canceled: true };
      }

      await workbook.xlsx.writeFile(result.filePath);
      return { success: true, filePath: result.filePath };
    } catch (error) {
      backupDb?.close();
      return { success: false, message: error.message };
    }
  });
};
