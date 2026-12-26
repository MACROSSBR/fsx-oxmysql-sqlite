'use strict';
// SPDX-License-Identifier: Apache-2.0
// fsx_oxmysql_sqlite entry point.
// Works both inside FiveM FXServer (registers oxmysql exports) and directly
// in Node.js (via require(...).createOxmysqlSqlite(dbPath, options)).

const fs = require('node:fs');
const path = require('node:path');
const { NodeSqliteEngine } = require('./engine');
const { SchemaMeta } = require('./schema_meta');
const { translateSql } = require('./translator');
const { bindParams, coerceRow } = require('./binder');

function createOxmysqlSqlite(dbPath, options = {}) {
    const engine = options.engine || new NodeSqliteEngine(dbPath, options);
    const schemaMeta = new SchemaMeta(engine, options.boolColumns || {});
    if (options.boolColumnsPath) {
        schemaMeta.loadBoolColumnsFile(options.boolColumnsPath);
    }

    const slowQueryMs = Number(options.slowQueryMs ?? 250);
    const logger = options.logger || console;
    const queryStore = new Map();

    function resolveQuery(q) {
        if (typeof q === 'string') return queryStore.get(q) || q;
        return String(q);
    }

    function runStatement(rawSql, rawParams, mode) {
        const started = Date.now();
        const sql = resolveQuery(rawSql);
        const translated = translateSql(sql, schemaMeta);

        if (translated.skipped || translated.statements.length === 0) {
            if (mode === 'query' || mode === 'execute') return [];
            if (mode === 'single' || mode === 'scalar') return null;
            return 0;
        }

        let result;
        if (translated.isDdl) {
            for (const stmt of translated.statements) {
                engine.exec(stmt);
            }
            engine.invalidateCache();
            if (translated.tableName) schemaMeta.refreshTable(translated.tableName);
            else schemaMeta.refresh();
            if (mode === 'query' || mode === 'execute') result = [];
            else if (mode === 'single' || mode === 'scalar') result = null;
            else result = 0;
        } else {
            const bound = bindParams(translated.statements[0], rawParams);
            const tName = translated.tableName;

            if (mode === 'query' || mode === 'execute') {
                const isRead = /^\s*(?:SELECT|WITH|PRAGMA|EXPLAIN)\b/i.test(bound.sql);
                if (isRead) {
                    const rows = engine.all(bound.sql, bound.params);
                    result = rows.map(r => coerceRow(r, tName, schemaMeta));
                } else {
                    const info = engine.run(bound.sql, bound.params);
                    result = {
                        affectedRows: info.changes,
                        insertId: info.lastInsertRowid,
                        changedRows: info.changes,
                    };
                }
            } else if (mode === 'single') {
                const row = engine.get(bound.sql, bound.params);
                result = row ? coerceRow(row, tName, schemaMeta) : null;
            } else if (mode === 'scalar') {
                const row = engine.get(bound.sql, bound.params);
                if (!row) result = null;
                else {
                    const firstKey = Object.keys(row)[0];
                    const coerced = coerceRow(row, tName, schemaMeta);
                    result = firstKey !== undefined ? coerced[firstKey] : null;
                }
            } else if (mode === 'insert') {
                const info = engine.run(bound.sql, bound.params);
                result = info.lastInsertRowid;
            } else if (mode === 'update') {
                const info = engine.run(bound.sql, bound.params);
                result = info.changes;
            } else {
                const rows = engine.all(bound.sql, bound.params);
                result = rows.map(r => coerceRow(r, tName, schemaMeta));
            }
        }

        const elapsed = Date.now() - started;
        if (slowQueryMs > 0 && elapsed >= slowQueryMs && logger && typeof logger.warn === 'function') {
            logger.warn(`[fsx_oxmysql_sqlite] slow query (${elapsed}ms): ${sql.slice(0, 160)}`);
        }
        return result;
    }

    function runPrepare(rawSql, paramSets) {
        if (!Array.isArray(paramSets) || paramSets.length === 0) return true;
        // Distinguish single parameter row vs batch of rows
        const isBatch = Array.isArray(paramSets[0]) || (typeof paramSets[0] === 'object' && paramSets[0] !== null);
        if (!isBatch) {
            return runStatement(rawSql, paramSets, 'query');
        }
        return engine.runTransaction(() => {
            for (const set of paramSets) {
                runStatement(rawSql, set, 'query');
            }
            return true;
        });
    }

    function runTransaction(queries) {
        if (!Array.isArray(queries)) return false;
        try {
            engine.runTransaction(() => {
                for (const entry of queries) {
                    if (typeof entry === 'string') {
                        runStatement(entry, [], 'update');
                    } else if (entry && typeof entry === 'object') {
                        const q = entry.query || entry[0];
                        const p = entry.values || entry.parameters || entry.params || entry[1] || [];
                        runStatement(q, p, 'update');
                    }
                }
            });
            return true;
        } catch (err) {
            if (logger && typeof logger.error === 'function') {
                logger.error(`[fsx_oxmysql_sqlite] transaction rolled back: ${err.message}`);
            }
            return false;
        }
    }

    function applySchemaFile(schemaPath) {
        const sql = fs.readFileSync(schemaPath, 'utf8');
        engine.exec(sql);
        engine.invalidateCache();
        schemaMeta.refresh();
    }

    function deliverAsync(fn, cb) {
        if (typeof cb === 'function') {
            setImmediate(() => {
                try {
                    const res = fn();
                    cb(res);
                } catch (err) {
                    if (logger && typeof logger.error === 'function') {
                        logger.error(`[fsx_oxmysql_sqlite] query error: ${err.message}`);
                    }
                    cb(null, err.message);
                }
            });
            return;
        }
        return Promise.resolve().then(fn);
    }

    return {
        engine,
        schemaMeta,
        applySchemaFile,
        store(sql, cb) {
            const key = `s_${queryStore.size + 1}`;
            queryStore.set(key, sql);
            if (typeof cb === 'function') cb(key);
            return key;
        },
        query: (sql, params, cb) => deliverAsync(() => runStatement(sql, params, 'query'), cb),
        query_async: (sql, params) => runStatement(sql, params, 'query'),
        single: (sql, params, cb) => deliverAsync(() => runStatement(sql, params, 'single'), cb),
        single_async: (sql, params) => runStatement(sql, params, 'single'),
        scalar: (sql, params, cb) => deliverAsync(() => runStatement(sql, params, 'scalar'), cb),
        scalar_async: (sql, params) => runStatement(sql, params, 'scalar'),
        insert: (sql, params, cb) => deliverAsync(() => runStatement(sql, params, 'insert'), cb),
        insert_async: (sql, params) => runStatement(sql, params, 'insert'),
        update: (sql, params, cb) => deliverAsync(() => runStatement(sql, params, 'update'), cb),
        update_async: (sql, params) => runStatement(sql, params, 'update'),
        execute: (sql, params, cb) => deliverAsync(() => runStatement(sql, params, 'execute'), cb),
        execute_async: (sql, params) => runStatement(sql, params, 'execute'),
        rawExecute: (sql, params, cb) => deliverAsync(() => runStatement(sql, params, 'execute'), cb),
        rawExecute_async: (sql, params) => runStatement(sql, params, 'execute'),
        prepare: (sql, params, cb) => deliverAsync(() => runPrepare(sql, params), cb),
        prepare_async: (sql, params) => runPrepare(sql, params),
        transaction: (queries, params, cb) => {
            const fn = typeof params === 'function' ? params : cb;
            return deliverAsync(() => runTransaction(queries), fn);
        },
        transaction_async: (queries) => runTransaction(queries),
        ready(cb) {
            if (typeof cb === 'function') setImmediate(cb);
            return true;
        },
        isReady: () => true,
        close: () => engine.close(),
    };
}

// Auto-register FiveM exports when running inside FXServer
if (typeof exports === 'function' && typeof GetConvar === 'function') {
    const defaultDbPath = path.join(process.cwd(), 'data', 'bs19.sqlite3');
    const dbPath = GetConvar('fsx_bs19_sqlite_path', defaultDbPath);
    const schemaPath = GetConvar('fsx_bs19_schema_path', '');
    const boolColumnsPath = GetConvar('fsx_bs19_bool_columns_path', '');
    const slowQueryMs = Number(GetConvar('fsx_bs19_slow_query_ms', '250')) || 250;

    const api = createOxmysqlSqlite(dbPath, {
        boolColumnsPath: boolColumnsPath || undefined,
        slowQueryMs,
        logger: {
            warn: msg => console.log(`^3${msg}^7`),
            error: msg => console.log(`^1${msg}^7`),
        },
    });

    if (schemaPath && fs.existsSync(schemaPath)) {
        api.applySchemaFile(schemaPath);
        console.log(`^2[fsx_oxmysql_sqlite] Applied schema from ${schemaPath}^7`);
    }

    const exportedNames = [
        'store',
        'query', 'query_async',
        'single', 'single_async',
        'scalar', 'scalar_async',
        'insert', 'insert_async',
        'update', 'update_async',
        'execute', 'execute_async',
        'rawExecute', 'rawExecute_async',
        'prepare', 'prepare_async',
        'transaction', 'transaction_async',
        'ready', 'isReady',
    ];
    for (const name of exportedNames) {
        exports(name, api[name]);
    }
    exports('applySchemaFile', api.applySchemaFile);
    exports('refreshSchemaMeta', () => api.schemaMeta.refresh());

    console.log(`^2[fsx_oxmysql_sqlite] SQLite ready at ${dbPath} (Node ${process.version})^7`);
}

module.exports = { createOxmysqlSqlite };
