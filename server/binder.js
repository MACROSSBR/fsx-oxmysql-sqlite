'use strict';
// SPDX-License-Identifier: Apache-2.0
// oxmysql-compatible parameter binder and TINYINT(1) <-> boolean row coercer.
// Supports:
//   - Positional `?` parameters (with IN (?) array expansion)
//   - Named `@name` and `:name` parameters (with IN (@name) array expansion)
//   - Boolean -> 0/1 and undefined -> null normalization on bind
//   - Safe BigInt handling
//   - Schema-driven 0/1 -> false/true coercion on returned rows

const path = require('node:path');
function requireTranslator() {
    try {
        return require('./translator');
    } catch (err) {
        if (typeof GetResourcePath === 'function' && typeof GetCurrentResourceName === 'function') {
            return require(path.join(GetResourcePath(GetCurrentResourceName()), 'server', 'translator.js'));
        }
        throw err;
    }
}
const { tokenizeSqlLiterals } = requireTranslator();

function toSqliteValue(val) {
    if (val === undefined || val === null) return null;
    if (typeof val === 'boolean') return val ? 1 : 0;
    if (typeof val === 'bigint') {
        if (val >= BigInt(Number.MIN_SAFE_INTEGER) && val <= BigInt(Number.MAX_SAFE_INTEGER)) {
            return Number(val);
        }
        return val.toString();
    }
    if (val instanceof Date) {
        return val.toISOString().slice(0, 19).replace('T', ' ');
    }
    if (typeof val === 'object' && !Buffer.isBuffer(val) && !(val instanceof Uint8Array)) {
        return JSON.stringify(val);
    }
    return val;
}

/**
 * Normalizes Lua-marshalled oxmysql parameters (plain array, sparse object, or named map).
 */
function normalizeParams(params) {
    if (params === undefined || params === null) return { isNamed: false, values: [] };
    if (Array.isArray(params)) return { isNamed: false, values: params };
    if (typeof params === 'object') {
        const keys = Object.keys(params);
        if (keys.length === 0) return { isNamed: false, values: [] };
        // Check if object is a 1-indexed numeric map from Lua table (preserve sparse nil holes as null)
        const allNumeric = keys.every(k => /^\d+$/.test(k));
        if (allNumeric) {
            const nums = keys.map(Number);
            const start = nums.includes(0) ? 0 : 1;
            const maxIdx = Math.max(...nums);
            if (maxIdx - start <= 4096) {
                const arr = [];
                for (let i = start; i <= maxIdx; i++) {
                    arr.push(Object.prototype.hasOwnProperty.call(params, String(i)) ? params[String(i)] : null);
                }
                return { isNamed: false, values: arr };
            }
            nums.sort((a, b) => a - b);
            const arr = [];
            for (const n of nums) arr.push(params[String(n)]);
            return { isNamed: false, values: arr };
        }
        const named = {};
        for (const [k, v] of Object.entries(params)) {
            const cleanKey = k.startsWith('@') || k.startsWith(':') ? k.slice(1) : k;
            named[cleanKey] = v;
        }
        return { isNamed: true, values: named };
    }
    return { isNamed: false, values: [params] };
}

/**
 * Binds `?`, `@name`, and `:name` placeholders into positional `?` SQL + flat parameter array.
 * Expands array parameters cleanly for `IN (?)` / `IN (@list)`.
 */
function bindParams(sql, rawParams) {
    const norm = normalizeParams(rawParams);
    const outParams = [];
    let posIdx = 0;

    const segments = tokenizeSqlLiterals(sql);
    const rewritten = segments.map(seg => {
        if (seg.kind !== 'code') return seg.text;
        return seg.text.replace(/\?|[@:]([a-zA-Z_][a-zA-Z0-9_]*)/g, (match, name) => {
            if (match === '?') {
                const val = norm.isNamed ? undefined : norm.values[posIdx++];
                if (Array.isArray(val)) {
                    if (val.length === 0) return 'NULL';
                    const marks = [];
                    for (const item of val) {
                        outParams.push(toSqliteValue(item));
                        marks.push('?');
                    }
                    return marks.join(', ');
                }
                outParams.push(toSqliteValue(val));
                return '?';
            }
            // Named @name or :name
            const val = norm.isNamed ? norm.values[name] : undefined;
            if (Array.isArray(val)) {
                if (val.length === 0) return 'NULL';
                const marks = [];
                for (const item of val) {
                    outParams.push(toSqliteValue(item));
                    marks.push('?');
                }
                return marks.join(', ');
            }
            outParams.push(toSqliteValue(val));
            return '?';
        });
    }).join('');

    return { sql: rewritten, params: outParams };
}

/**
 * Coerces TINYINT(1) numeric 0/1 columns into JavaScript booleans on a row object.
 */
function coerceRow(row, tableName, schemaMeta) {
    if (!row || typeof row !== 'object') return row;
    const out = {};
    const boolCols = schemaMeta && tableName ? schemaMeta.getBoolColumnsForTable(tableName) : null;
    for (const [k, v] of Object.entries(row)) {
        if (boolCols && boolCols.has(k.toLowerCase()) && (v === 0 || v === 1)) {
            out[k] = v === 1;
        } else {
            out[k] = v;
        }
    }
    return out;
}

module.exports = { bindParams, normalizeParams, toSqliteValue, coerceRow };
