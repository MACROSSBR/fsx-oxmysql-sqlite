'use strict';
// SPDX-License-Identifier: Apache-2.0
// fsx_oxmysql_sqlite entry point.
// Works both inside FiveM FXServer (registers oxmysql exports) and directly
// in Node.js (via require(...).createOxmysqlSqlite(dbPath, options)).

const fs = require('node:fs');
const path = require('node:path');

// FXServer's Node 22 loader resolves relative require() against the resource root
// rather than __dirname, whereas standard Node.js resolves against __dirname.
function requireLocal(name) {
    try {
        return require(`./${name}`);
    } catch (err) {
        if (typeof GetResourcePath === 'function' && typeof GetCurrentResourceName === 'function') {
            return require(path.join(GetResourcePath(GetCurrentResourceName()), 'server', `${name}.js`));
        }
        throw err;
    }
}

const { NodeSqliteEngine } = requireLocal('engine');
const { SchemaMeta } = requireLocal('schema_meta');
const { translateSql } = requireLocal('translator');
const { bindParams, coerceRow } = requireLocal('binder');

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

    function applySchemaSql(sql) {
        // Split top-level statements safely so ALTER TABLE ADD COLUMN can be
        // skipped idempotently when restarting against an existing SQLite DB
        // (SQLite lacks ALTER TABLE ... ADD COLUMN IF NOT EXISTS).
        const statements = [];
        let buf = '';
        let inSingle = false;
        let inLineComment = false;
        let inBlockComment = false;
        let inTrigger = false;
        for (let i = 0; i < sql.length; i++) {
            const ch = sql[i];
            const next = sql[i + 1];
            if (inLineComment) {
                buf += ch;
                if (ch === '\n') inLineComment = false;
                continue;
            }
            if (inBlockComment) {
                buf += ch;
                if (ch === '*' && next === '/') {
                    buf += '/';
                    i++;
                    inBlockComment = false;
                }
                continue;
            }
            if (!inSingle && ch === '-' && next === '-') {
                inLineComment = true;
                buf += ch;
                continue;
            }
            if (!inSingle && ch === '/' && next === '*') {
                inBlockComment = true;
                buf += ch;
                continue;
            }
            if (ch === "'") {
                buf += ch;
                if (inSingle && next === "'") {
                    buf += next;
                    i++;
                    continue;
                }
                inSingle = !inSingle;
                continue;
            }
            buf += ch;
            if (!inSingle && ch === ';') {
                const trimmed = buf.trim();
                const stripped = trimmed.replace(/^(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)+/g, '').trim();
                if (!inTrigger && /^CREATE\s+TRIGGER\b/i.test(stripped)) {
                    inTrigger = true;
                }
                if (inTrigger) {
                    if (/\bEND\s*;\s*$/i.test(stripped)) {
                        statements.push(trimmed);
                        buf = '';
                        inTrigger = false;
                    }
                } else {
                    if (stripped) statements.push(trimmed);
                    buf = '';
                }
            }
        }
        const tail = buf.trim();
        if (tail.replace(/^(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)+/g, '').trim()) {
            statements.push(tail);
        }

        engine.invalidateCache();
        for (const stmt of statements) {
            const stripped = stmt.replace(/^(?:--[^\n]*\n|\/\*[\s\S]*?\*\/|\s)+/g, '').trim();
            if (!stripped) continue;
            if (/^ALTER\s+TABLE\b/i.test(stripped)) {
                const translated = translateSql(stripped, schemaMeta);
                if (translated.skipped || translated.statements.length === 0) continue;
                for (const s of translated.statements) engine.exec(s);
                if (translated.tableName) schemaMeta.refreshTable(translated.tableName);
                continue;
            }
            engine.exec(stmt);
            const createTbl = stripped.match(/^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([a-zA-Z0-9_]+)`?/i);
            if (createTbl) schemaMeta.refreshTable(createTbl[1]);
        }
        engine.invalidateCache();
        schemaMeta.refresh();
    }

    function applySchemaFile(schemaPath) {
        applySchemaSql(fs.readFileSync(schemaPath, 'utf8'));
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
        applySchemaSql,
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
    const resName = typeof GetCurrentResourceName === 'function' ? GetCurrentResourceName() : 'oxmysql';
    const resRoot = typeof GetResourcePath === 'function' ? GetResourcePath(resName) : process.cwd();

    function readResourceOrFile(spec) {
        if (!spec) return null;
        if (typeof LoadResourceFile === 'function') {
            if (spec.startsWith('@')) {
                const slash = spec.indexOf('/');
                if (slash > 1) {
                    const targetRes = spec.slice(1, slash);
                    const relPath = spec.slice(slash + 1).replace(/\\/g, '/');
                    const content = LoadResourceFile(targetRes, relPath);
                    if (typeof content === 'string' && content.length > 0) return content;
                }
            } else if (!path.isAbsolute(spec)) {
                const content = LoadResourceFile(resName, spec.replace(/\\/g, '/'));
                if (typeof content === 'string' && content.length > 0) return content;
            }
        }
        try {
            return fs.readFileSync(spec, 'utf8');
        } catch {
            return null;
        }
    }

    const rawDbPath = GetConvar('fsx_bs19_sqlite_path', '');
    let dbPath;
    if (!rawDbPath) {
        dbPath = path.join(resRoot, 'data', 'bs19.sqlite3');
    } else if (rawDbPath !== ':memory:' && !path.isAbsolute(rawDbPath)) {
        dbPath = path.join(resRoot, rawDbPath);
    } else {
        dbPath = rawDbPath;
    }

    const schemaPath = GetConvar('fsx_bs19_schema_path', '');
    const boolColumnsPath = GetConvar('fsx_bs19_bool_columns_path', '');
    const slowQueryMs = Number(GetConvar('fsx_bs19_slow_query_ms', '250')) || 250;

    let boolColumns = {};
    if (boolColumnsPath) {
        const boolText = readResourceOrFile(boolColumnsPath);
        if (boolText) {
            boolColumns = JSON.parse(boolText);
        } else {
            console.log(`^3[fsx_oxmysql_sqlite] Bool columns metadata not found at ${boolColumnsPath}^7`);
        }
    }

    const api = createOxmysqlSqlite(dbPath, {
        boolColumns,
        slowQueryMs,
        logger: {
            warn: msg => console.log(`^3${msg}^7`),
            error: msg => console.log(`^1${msg}^7`),
        },
    });

    if (schemaPath) {
        const schemaSql = readResourceOrFile(schemaPath);
        if (schemaSql) {
            api.applySchemaSql(schemaSql);
            console.log(`^2[fsx_oxmysql_sqlite] Applied schema from ${schemaPath}^7`);
        } else {
            console.log(`^3[fsx_oxmysql_sqlite] Schema not found at ${schemaPath}^7`);
        }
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
    exports('applySchemaSql', api.applySchemaSql);
    exports('applySchemaFile', api.applySchemaFile);
    exports('refreshSchemaMeta', () => api.schemaMeta.refresh());

    console.log(`^2[fsx_oxmysql_sqlite] SQLite ready at ${dbPath} (Node ${process.version})^7`);
}

module.exports = { createOxmysqlSqlite };
