'use strict';
// SPDX-License-Identifier: Apache-2.0
// DBEngine abstraction for fsx_oxmysql_sqlite.
// Primary engine: built-in Node `node:sqlite` (DatabaseSync, zero native deps).
// Provides prepared statement LRU caching, WAL durability, foreign keys,
// busy_timeout, MySQL-compatibility UDFs, and BEGIN IMMEDIATE transactions.

const fs = require('node:fs');
const path = require('node:path');

function loadNodeSqlite() {
    try {
        const mod = require('node:sqlite');
        if (mod && typeof mod.DatabaseSync === 'function') {
            return mod;
        }
    } catch (err) {
        const detail = err && err.message ? err.message : String(err);
        throw new Error(
            `[fsx_oxmysql_sqlite] node:sqlite is unavailable in this Node runtime (${process.version}): ${detail}. ` +
            'Use FXServer with Node >= 22.13 or supply a custom engine factory via options.engine.'
        );
    }
    throw new Error(`[fsx_oxmysql_sqlite] node:sqlite did not export DatabaseSync (Node ${process.version}).`);
}

class NodeSqliteEngine {
    /**
     * @param {string} dbPath File path or ':memory:'
     * @param {object} [options]
     * @param {number} [options.stmtCacheSize=512]
     * @param {number} [options.busyTimeoutMs=5000]
     * @param {string} [options.synchronous='NORMAL']
     * @param {boolean} [options.foreignKeys=true]
     */
    constructor(dbPath, options = {}) {
        const sqlite = loadNodeSqlite();
        this.dbPath = dbPath;
        this.stmtCacheSize = options.stmtCacheSize || 512;
        this.busyTimeoutMs = options.busyTimeoutMs ?? 5000;
        this.synchronous = options.synchronous || 'NORMAL';
        this.foreignKeys = options.foreignKeys !== false;
        this.cache = new Map();
        this.txDepth = 0;

        if (dbPath && dbPath !== ':memory:') {
            try {
                const parentDir = path.dirname(path.resolve(dbPath));
                if (!fs.existsSync(parentDir)) {
                    fs.mkdirSync(parentDir, { recursive: true });
                }
            } catch {
                // FXServer's Node 22 permission model restricts fs.existsSync / fs.mkdirSync
                // outside the resource VFS device; the caller ensures parentDir exists.
            }
        }

        this.db = new sqlite.DatabaseSync(dbPath);
        this.configure();
        this.registerCompatibilityFunctions();
    }

    configure() {
        if (this.dbPath !== ':memory:') {
            this.db.exec('PRAGMA journal_mode = WAL;');
            this.db.exec(`PRAGMA synchronous = ${this.synchronous};`);
        }
        this.db.exec(`PRAGMA busy_timeout = ${Math.max(0, Number(this.busyTimeoutMs) || 5000)};`);
        this.db.exec(`PRAGMA foreign_keys = ${this.foreignKeys ? 'ON' : 'OFF'};`);
        this.db.exec('PRAGMA temp_store = MEMORY;');
    }

    registerCompatibilityFunctions() {
        if (typeof this.db.function !== 'function') return;
        const safe = (name, opts, fn) => {
            try {
                this.db.function(name, opts, fn);
            } catch {
                // Non-fatal: translator already rewrites common MySQL functions.
            }
        };
        safe('NOW', { deterministic: false }, () => {
            return new Date().toISOString().slice(0, 19).replace('T', ' ');
        });
        safe('CURDATE', { deterministic: false }, () => {
            return new Date().toISOString().slice(0, 10);
        });
        safe('UTC_TIMESTAMP', { deterministic: false }, () => {
            return new Date().toISOString().slice(0, 19).replace('T', ' ');
        });
        safe('DATABASE', { deterministic: true }, () => 'main');
        safe('JSON_UNQUOTE', { deterministic: true }, (val) => {
            if (val === null || val === undefined) return null;
            const s = String(val);
            if (s.length >= 2 && s[0] === '"' && s[s.length - 1] === '"') {
                try {
                    const parsed = JSON.parse(s);
                    return parsed === null ? null : String(parsed);
                } catch {
                    return s.slice(1, -1);
                }
            }
            return s;
        });
        safe('CONCAT', { deterministic: true, varargs: true }, (...args) => {
            if (args.some(a => a === null || a === undefined)) return null;
            return args.map(a => String(a)).join('');
        });
        safe('LEFT', { deterministic: true }, (str, n) => {
            if (str === null || str === undefined) return null;
            const len = Math.max(0, Math.floor(Number(n) || 0));
            return String(str).slice(0, len);
        });
        safe('REGEXP', { deterministic: true }, (pattern, value) => {
            if (pattern === null || pattern === undefined || value === null || value === undefined) return 0;
            try {
                return new RegExp(String(pattern), 'i').test(String(value)) ? 1 : 0;
            } catch {
                return 0;
            }
        });
        safe('UNIX_TIMESTAMP', { deterministic: false, varargs: true }, (...args) => {
            if (args.length === 0 || args[0] == null) {
                return Math.floor(Date.now() / 1000);
            }
            const parsed = Date.parse(String(args[0]).replace(' ', 'T') + 'Z');
            return Number.isFinite(parsed) ? Math.floor(parsed / 1000) : null;
        });
        safe('GREATEST', { deterministic: true, varargs: true }, (...args) => {
            if (args.some(a => a === null || a === undefined)) return null;
            return args.reduce((a, b) => (a >= b ? a : b));
        });
        safe('LEAST', { deterministic: true, varargs: true }, (...args) => {
            if (args.some(a => a === null || a === undefined)) return null;
            return args.reduce((a, b) => (a <= b ? a : b));
        });
        safe('FIELD', { deterministic: true, varargs: true }, (...args) => {
            if (args.length < 2) return 0;
            const target = args[0];
            for (let i = 1; i < args.length; i++) {
                if (args[i] == target) return i; // eslint-disable-line eqeqeq
            }
            return 0;
        });
    }

    invalidateCache() {
        this.cache.clear();
    }

    prepare(sql) {
        let stmt = this.cache.get(sql);
        if (stmt) {
            // LRU touch
            this.cache.delete(sql);
            this.cache.set(sql, stmt);
            return stmt;
        }
        stmt = this.db.prepare(sql);
        if (this.cache.size >= this.stmtCacheSize) {
            const oldestKey = this.cache.keys().next().value;
            this.cache.delete(oldestKey);
        }
        this.cache.set(sql, stmt);
        return stmt;
    }

    exec(sql) {
        return this.db.exec(sql);
    }

    all(sql, params = []) {
        const stmt = this.prepare(sql);
        return params.length ? stmt.all(...params) : stmt.all();
    }

    get(sql, params = []) {
        const stmt = this.prepare(sql);
        const row = params.length ? stmt.get(...params) : stmt.get();
        return row === undefined ? null : row;
    }

    run(sql, params = []) {
        const stmt = this.prepare(sql);
        const res = params.length ? stmt.run(...params) : stmt.run();
        return {
            changes: Number(res.changes || 0),
            lastInsertRowid: res.lastInsertRowid !== undefined ? Number(res.lastInsertRowid) : 0,
        };
    }

    runTransaction(fn) {
        const isOuter = this.txDepth === 0;
        const savepoint = `sp_ox_${this.txDepth}`;
        this.txDepth++;
        this.db.exec(isOuter ? 'BEGIN IMMEDIATE;' : `SAVEPOINT ${savepoint};`);
        try {
            const result = fn();
            this.db.exec(isOuter ? 'COMMIT;' : `RELEASE SAVEPOINT ${savepoint};`);
            return result;
        } catch (err) {
            try {
                this.db.exec(isOuter ? 'ROLLBACK;' : `ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`);
            } catch {
                // ignore rollback failure if connection aborted tx
            }
            throw err;
        } finally {
            this.txDepth--;
        }
    }

    close() {
        this.cache.clear();
        this.db.close();
    }
}

module.exports = { NodeSqliteEngine, loadNodeSqlite };
