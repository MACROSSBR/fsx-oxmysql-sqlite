'use strict';
// SPDX-License-Identifier: Apache-2.0
// Schema metadata cache introspected from SQLite PRAGMAs + generated bool-columns.json.
// Used by:
//   1. translator.js to resolve conflict target columns for INSERT ... ON DUPLICATE KEY UPDATE
//   2. binder.js to coerce TINYINT(1) 0/1 <-> Lua boolean true/false

const fs = require('node:fs');

class SchemaMeta {
    /**
     * @param {import('./engine').NodeSqliteEngine} engine
     * @param {object} [boolColumnsByTable] { [tableLower]: string[] }
     */
    constructor(engine, boolColumnsByTable = {}) {
        this.engine = engine;
        this.tables = new Map(); // tableLower -> { columns: Set<string>, pk: string[], uniques: string[][] }
        this.boolColumns = new Map(); // tableLower -> Set<colLower>
        this.globalBoolColumns = new Set(); // colLower fallback when table unknown
        this.loadBoolColumns(boolColumnsByTable);
        this.refresh();
    }

    loadBoolColumns(obj) {
        if (!obj || typeof obj !== 'object') return;
        for (const [table, cols] of Object.entries(obj)) {
            const tKey = table.toLowerCase();
            if (!this.boolColumns.has(tKey)) this.boolColumns.set(tKey, new Set());
            const set = this.boolColumns.get(tKey);
            if (Array.isArray(cols)) {
                for (const c of cols) {
                    const cKey = String(c).toLowerCase();
                    set.add(cKey);
                    this.globalBoolColumns.add(cKey);
                }
            }
        }
    }

    loadBoolColumnsFile(filePath) {
        if (!filePath || !fs.existsSync(filePath)) return;
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
        this.loadBoolColumns(parsed);
    }

    registerBoolColumn(table, column) {
        if (!table || !column) return;
        const tKey = table.toLowerCase();
        const cKey = column.toLowerCase();
        if (!this.boolColumns.has(tKey)) this.boolColumns.set(tKey, new Set());
        this.boolColumns.get(tKey).add(cKey);
        this.globalBoolColumns.add(cKey);
    }

    refresh() {
        this.tables.clear();
        const rows = this.engine.all(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"
        );
        for (const row of rows) {
            this.refreshTable(row.name);
        }
    }

    refreshTable(tableName) {
        const clean = String(tableName).replace(/[`"[\]]/g, '');
        const tKey = clean.toLowerCase();
        const info = this.engine.all(`PRAGMA table_info("${clean.replace(/"/g, '""')}")`);
        if (!info.length) {
            this.tables.delete(tKey);
            return null;
        }
        const columns = new Set();
        const pkPairs = [];
        for (const col of info) {
            const colLower = String(col.name).toLowerCase();
            columns.add(colLower);
            if (col.pk > 0) pkPairs.push({ order: Number(col.pk), name: colLower });
            if (/^tinyint\s*\(\s*1\s*\)$/i.test(String(col.type || ''))) {
                this.registerBoolColumn(tKey, colLower);
            }
        }
        pkPairs.sort((a, b) => a.order - b.order);
        const pk = pkPairs.map(p => p.name);

        const uniques = [];
        const idxList = this.engine.all(`PRAGMA index_list("${clean.replace(/"/g, '""')}")`);
        for (const idx of idxList) {
            if (!idx.unique) continue;
            const idxCols = this.engine.all(`PRAGMA index_info("${String(idx.name).replace(/"/g, '""')}")`);
            idxCols.sort((a, b) => a.seqno - b.seqno);
            const names = idxCols.map(c => String(c.name).toLowerCase()).filter(Boolean);
            if (names.length) uniques.push(names);
        }

        const meta = { name: clean, columns, pk, uniques };
        this.tables.set(tKey, meta);
        return meta;
    }

    getTable(tableName) {
        const tKey = String(tableName).replace(/[`"[\]]/g, '').toLowerCase();
        return this.tables.get(tKey) || this.refreshTable(tableName);
    }

    hasColumn(tableName, colName) {
        const meta = this.getTable(tableName);
        if (!meta) return false;
        return meta.columns.has(String(colName).replace(/[`"[\]]/g, '').toLowerCase());
    }

    /**
     * Picks the best ON CONFLICT(...) target columns for a table given the
     * INSERT column list. Prefers a UNIQUE index whose columns are ALL present
     * in the INSERT list (non-autoincrement natural key), otherwise falls back
     * to the PRIMARY KEY if present in the INSERT list (or any UNIQUE/PK).
     */
    resolveConflictTarget(tableName, insertCols = []) {
        const meta = this.getTable(tableName);
        if (!meta) return null;
        const present = new Set(insertCols.map(c => c.replace(/[`"[\]]/g, '').trim().toLowerCase()));

        // Prefer a UNIQUE index completely covered by the INSERT columns
        for (const u of meta.uniques) {
            if (u.every(c => present.has(c))) return u;
        }
        // Next prefer PRIMARY KEY if completely covered by the INSERT columns
        if (meta.pk.length && meta.pk.every(c => present.has(c))) {
            return meta.pk;
        }
        // Fallback: first PK or first UNIQUE index
        if (meta.pk.length) return meta.pk;
        if (meta.uniques.length) return meta.uniques[0];
        return null;
    }

    isBoolColumn(tableName, colName) {
        const cKey = String(colName).toLowerCase();
        if (tableName) {
            const set = this.boolColumns.get(String(tableName).toLowerCase());
            if (set) return set.has(cKey);
        }
        return false;
    }

    getBoolColumnsForTable(tableName) {
        if (!tableName) return null;
        return this.boolColumns.get(String(tableName).toLowerCase()) || null;
    }
}

module.exports = { SchemaMeta };
