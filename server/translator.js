'use strict';
// SPDX-License-Identifier: Apache-2.0
// Deterministic MySQL / MariaDB -> SQLite SQL translator.
// Handles all 14 incompatibilities cataloged in the FSX-BS19 bridge design:
//   DDL: ENGINE, CHARSET, COLLATE, COMMENT, UNSIGNED, AUTO_INCREMENT, ENUM,
//        LONGTEXT/MEDIUMTEXT/JSON, ON UPDATE CURRENT_TIMESTAMP, inline KEY/INDEX,
//        ALTER TABLE ADD COLUMN [IF NOT EXISTS] ... AFTER <col>, MODIFY COLUMN.
//   DML: INSERT IGNORE, INSERT ... ON DUPLICATE KEY UPDATE ... VALUES(col),
//        NOW(), CURDATE(), UNIX_TIMESTAMP(), GREATEST(), LEAST(), IF(), RAND(),
//        JSON_EXTRACT (supported natively by SQLite JSON1).

/**
 * Splits a string into alternating code/literal segments so rewrites never
 * mutate text inside single-quoted string literals or SQL comments.
 */
function tokenizeSqlLiterals(sql) {
    const parts = [];
    let i = 0;
    const len = sql.length;
    let codeStart = 0;

    while (i < len) {
        const ch = sql[i];
        // Line comment --
        if (ch === '-' && sql[i + 1] === '-') {
            if (i > codeStart) parts.push({ kind: 'code', text: sql.slice(codeStart, i) });
            const end = sql.indexOf('\n', i + 2);
            const stop = end === -1 ? len : end + 1;
            parts.push({ kind: 'comment', text: sql.slice(i, stop) });
            i = stop;
            codeStart = i;
            continue;
        }
        // Block comment /* ... */
        if (ch === '/' && sql[i + 1] === '*') {
            if (i > codeStart) parts.push({ kind: 'code', text: sql.slice(codeStart, i) });
            const end = sql.indexOf('*/', i + 2);
            const stop = end === -1 ? len : end + 2;
            parts.push({ kind: 'comment', text: sql.slice(i, stop) });
            i = stop;
            codeStart = i;
            continue;
        }
        // Single-quoted string literal (handles '' and \')
        if (ch === "'") {
            if (i > codeStart) parts.push({ kind: 'code', text: sql.slice(codeStart, i) });
            let j = i + 1;
            while (j < len) {
                if (sql[j] === '\\' && j + 1 < len) {
                    j += 2;
                    continue;
                }
                if (sql[j] === "'") {
                    if (sql[j + 1] === "'") {
                        j += 2;
                        continue;
                    }
                    j++;
                    break;
                }
                j++;
            }
            parts.push({ kind: 'string', text: sql.slice(i, j) });
            i = j;
            codeStart = i;
            continue;
        }
        i++;
    }
    if (codeStart < len) parts.push({ kind: 'code', text: sql.slice(codeStart) });
    return parts;
}

/** Applies fn only to non-string, non-comment code segments. */
function mapCodeSegments(sql, fn) {
    return tokenizeSqlLiterals(sql)
        .map(seg => (seg.kind === 'code' ? fn(seg.text) : seg.text))
        .join('');
}

/**
 * Splits a comma-separated SQL list respecting parentheses and string literals.
 */
function splitTopLevelComma(str) {
    const out = [];
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inBacktick = false;
    let start = 0;
    for (let i = 0; i < str.length; i++) {
        const ch = str[i];
        const prev = i > 0 ? str[i - 1] : '';
        if (!inDouble && !inBacktick && ch === "'" && prev !== '\\') {
            if (inSingle && str[i + 1] === "'") { i++; continue; }
            inSingle = !inSingle;
        } else if (!inSingle && !inBacktick && ch === '"' && prev !== '\\') {
            inDouble = !inDouble;
        } else if (!inSingle && !inDouble && ch === '`') {
            inBacktick = !inBacktick;
        } else if (!inSingle && !inDouble && !inBacktick) {
            if (ch === '(') depth++;
            else if (ch === ')' && depth > 0) depth--;
            else if (ch === ',' && depth === 0) {
                out.push(str.slice(start, i).trim());
                start = i + 1;
            }
        }
    }
    const last = str.slice(start).trim();
    if (last) out.push(last);
    return out;
}

/** Finds matching closing ')' index for '(' at openIdx. */
function findMatchingParen(str, openIdx) {
    let depth = 0;
    let inSingle = false;
    let inDouble = false;
    let inBacktick = false;
    for (let i = openIdx; i < str.length; i++) {
        const ch = str[i];
        const prev = i > 0 ? str[i - 1] : '';
        if (!inDouble && !inBacktick && ch === "'" && prev !== '\\') {
            if (inSingle && str[i + 1] === "'") { i++; continue; }
            inSingle = !inSingle;
        } else if (!inSingle && !inBacktick && ch === '"' && prev !== '\\') {
            inDouble = !inDouble;
        } else if (!inSingle && !inDouble && ch === '`') {
            inBacktick = !inBacktick;
        } else if (!inSingle && !inDouble && !inBacktick) {
            if (ch === '(') depth++;
            else if (ch === ')') {
                depth--;
                if (depth === 0) return i;
            }
        }
    }
    return -1;
}

/** Normalizes SQLite single-quoted string escapes: \' -> '' */
function normalizeEscapedQuotes(sql) {
    return tokenizeSqlLiterals(sql)
        .map(seg => {
            if (seg.kind !== 'string') return seg.text;
            const inner = seg.text.slice(1, -1);
            if (!inner.includes('\\')) return seg.text;
            const fixed = inner
                .replace(/\\'/g, "''")
                .replace(/\\"/g, '"')
                .replace(/\\n/g, '\n')
                .replace(/\\r/g, '\r')
                .replace(/\\t/g, '\t')
                .replace(/\\\\/g, '\\');
            return `'${fixed}'`;
        })
        .join('');
}

/** Rewrites common MySQL functions safely. */
function rewriteFunctions(sql) {
    // Multi-argument date expressions that commonly contain quoted string literals
    // run BEFORE segment splitting.
    const withDateExprs = sql
        // TIMESTAMPDIFF(unit, start, end) -> integer diff using julianday() / calendar years
        // Note: end arg may itself be a 0-arg call like CURDATE() / NOW() / UTC_TIMESTAMP().
        .replace(/\bTIMESTAMPDIFF\s*\(\s*(SECOND|MINUTE|HOUR|DAY|YEAR)\s*,\s*([^,]+?)\s*,\s*((?:(?:NOW|CURDATE|CURRENT_DATE|UTC_TIMESTAMP)\s*\(\s*\)|[^,)])+?)\s*\)/gi, (_, unit, a, b) => {
            const u = unit.toUpperCase();
            const normArg = s => /^(?:NOW|UTC_TIMESTAMP)\s*\(\s*\)$/i.test(s.trim()) ? "datetime('now')" : (/^(?:CURDATE|CURRENT_DATE)\s*\(\s*\)$/i.test(s.trim()) ? "date('now')" : s.trim());
            if (u === 'YEAR') {
                const na = normArg(a);
                const nb = normArg(b);
                return `(CAST(strftime('%Y', ${nb}) AS INTEGER) - CAST(strftime('%Y', ${na}) AS INTEGER) - (strftime('%m-%d', ${nb}) < strftime('%m-%d', ${na})))`;
            }
            const mult = u === 'SECOND' ? 86400 : u === 'MINUTE' ? 1440 : u === 'HOUR' ? 24 : 1;
            return `CAST(ROUND((julianday(${normArg(b)}) - julianday(${normArg(a)})) * ${mult}) AS INTEGER)`;
        })
        // DATE_ADD(NOW()|expr, INTERVAL n UNIT) -> datetime(expr, '+' || n || ' units')
        .replace(/\bDATE_ADD\s*\(\s*([^,]+?)\s*,\s*INTERVAL\s+([^ ]+?)\s+(SECOND|MINUTE|HOUR|DAY)\s*\)/gi, (_, base, n, unit) => {
            const u = unit.toLowerCase();
            const b = /^(?:NOW|UTC_TIMESTAMP)\s*\(\s*\)$/i.test(base.trim()) ? "'now'" : base.trim();
            return `datetime(${b}, '+' || (${n.trim()}) || ' ${u}s')`;
        })
        // DATE_SUB(NOW()|expr, INTERVAL n UNIT) -> datetime(expr, '-' || n || ' units')
        .replace(/\bDATE_SUB\s*\(\s*([^,]+?)\s*,\s*INTERVAL\s+([^ ]+?)\s+(SECOND|MINUTE|HOUR|DAY)\s*\)/gi, (_, base, n, unit) => {
            const u = unit.toLowerCase();
            const b = /^(?:NOW|UTC_TIMESTAMP)\s*\(\s*\)$/i.test(base.trim()) ? "'now'" : base.trim();
            return `datetime(${b}, '-' || (${n.trim()}) || ' ${u}s')`;
        })
        // Inline date arithmetic: (NOW()|expr) +/- INTERVAL n UNIT -> datetime(expr, '+/-' || (n) || ' units')
        .replace(/(\b(?:NOW|UTC_TIMESTAMP)\s*\(\s*\)|`?[a-zA-Z0-9_]+`?(?:\.`?[a-zA-Z0-9_]+`?)?|'(?:''|[^'])*')\s*([+-])\s*INTERVAL\s+(\?|\d+|[a-zA-Z0-9_.`]+)\s+(SECOND|MINUTE|HOUR|DAY|WEEK|MONTH|YEAR)\b/gi, (_, base, op, n, unit) => {
            const u = unit.toLowerCase();
            const b = /^(?:NOW|UTC_TIMESTAMP)\s*\(\s*\)$/i.test(base.trim()) ? "'now'" : base.trim();
            return `datetime(${b}, '${op}' || (${n.trim()}) || ' ${u}s')`;
        })
        // UNIX_TIMESTAMP(expr) (1 arg) -> CAST(strftime('%s', expr) AS INTEGER)
        .replace(/\bUNIX_TIMESTAMP\s*\(\s*([^)]+?)\s*\)/gi, (_, expr) => {
            const e = /^(?:NOW|UTC_TIMESTAMP)\s*\(\s*\)$/i.test(expr.trim()) ? "'now'" : expr.trim();
            return `CAST(strftime('%s', ${e}) AS INTEGER)`;
        });

    return mapCodeSegments(withDateExprs, code => {
        return code
            // NOW() / UTC_TIMESTAMP() -> datetime('now')
            .replace(/\b(?:NOW|UTC_TIMESTAMP)\s*\(\s*\)/gi, "datetime('now')")
            // CURDATE() / CURRENT_DATE() -> date('now')
            .replace(/\b(?:CURDATE|CURRENT_DATE)\s*\(\s*\)/gi, "date('now')")
            // UNIX_TIMESTAMP() (no args) -> CAST(strftime('%s', 'now') AS INTEGER)
            .replace(/\bUNIX_TIMESTAMP\s*\(\s*\)/gi, "CAST(strftime('%s', 'now') AS INTEGER)")
            // RAND() -> uniform 0..1
            .replace(/\bRAND\s*\(\s*\)/gi, '(abs(random()) / 9223372036854775807.0)')
            // GREATEST( -> MAX(
            .replace(/\bGREATEST\s*\(/gi, 'MAX(')
            // LEAST( -> MIN(
            .replace(/\bLEAST\s*\(/gi, 'MIN(')
            // IF( -> IIF(
            .replace(/\bIF\s*\(/gi, 'IIF(')
            // CHAR_LENGTH( -> LENGTH(
            .replace(/\bCHAR_LENGTH\s*\(/gi, 'LENGTH(')
            // JSON_EXTRACT( -> json_extract( (SQLite built-in JSON1)
            .replace(/\bJSON_EXTRACT\s*\(/gi, 'json_extract(')
            // JSON_SET( -> json_set( (SQLite built-in JSON1)
            .replace(/\bJSON_SET\s*\(/gi, 'json_set(')
            // Convert obvious MySQL double-quoted string literals ("" or non-identifier like "/")
            // while leaving SQLite column aliases like AS "Default" intact.
            .replace(/(\bAS\s+)?"([^"]*)"/gi, (full, asKw, inner) => {
                if (asKw) return full;
                if (inner === '' || /[^a-zA-Z0-9_]/.test(inner)) {
                    return `'${inner.replace(/'/g, "''")}'`;
                }
                return full;
            });
    });
}

/**
 * Rewrites MySQL information_schema.{TABLES,COLUMNS,STATISTICS,TRIGGERS} lookups
 * into SQLite sqlite_master / pragma_* table-valued function subqueries.
 */
function rewriteInformationSchema(sql) {
    if (!/information_schema\./i.test(sql)) return sql;
    return mapCodeSegments(sql, code => code
        .replace(/`?information_schema`?\.`?TABLES`?\b/gi,
            `(SELECT 'main' AS TABLE_SCHEMA, name AS TABLE_NAME, CASE type WHEN 'view' THEN 'VIEW' ELSE 'BASE TABLE' END AS TABLE_TYPE FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%')`)
        .replace(/`?information_schema`?\.`?COLUMNS`?\b/gi,
            `(SELECT 'main' AS TABLE_SCHEMA, m.name AS TABLE_NAME, p.name AS COLUMN_NAME, LOWER(COALESCE(NULLIF(p.type, ''), 'text')) AS DATA_TYPE, p.type AS COLUMN_TYPE, CASE p."notnull" WHEN 1 THEN 'NO' ELSE 'YES' END AS IS_NULLABLE, p.dflt_value AS COLUMN_DEFAULT, p.cid + 1 AS ORDINAL_POSITION FROM sqlite_master m JOIN pragma_table_info(m.name) p WHERE m.type IN ('table', 'view') AND m.name NOT LIKE 'sqlite_%')`)
        .replace(/`?information_schema`?\.`?STATISTICS`?\b/gi,
            `(SELECT 'main' AS TABLE_SCHEMA, m.name AS TABLE_NAME, il.name AS INDEX_NAME, ii.name AS COLUMN_NAME, ii.seqno + 1 AS SEQ_IN_INDEX, CASE il."unique" WHEN 1 THEN 0 ELSE 1 END AS NON_UNIQUE FROM sqlite_master m JOIN pragma_index_list(m.name) il JOIN pragma_index_info(il.name) ii WHERE m.type = 'table' AND m.name NOT LIKE 'sqlite_%')`)
        .replace(/`?information_schema`?\.`?TRIGGERS`?\b/gi,
            `(SELECT 'main' AS TRIGGER_SCHEMA, name AS TRIGGER_NAME, tbl_name AS EVENT_OBJECT_TABLE FROM sqlite_master WHERE type = 'trigger')`)
    );
}

/** Strips leading SQL comments and whitespace so DDL/DML dispatch sees the real verb. */
function stripLeadingComments(sql) {
    return sql.replace(/^(?:--[^\n]*(?:\n|$)|\/\*[\s\S]*?\*\/|\s)+/g, '').trim();
}

/**
 * Rewrites MySQL VALUES(col) inside an ON DUPLICATE KEY UPDATE clause to excluded.col.
 */
function rewriteValuesToExcluded(clause) {
    return mapCodeSegments(clause, code => {
        return code.replace(/\bVALUES\s*\(\s*`?([a-zA-Z0-9_]+)`?\s*\)/gi, (_, col) => `excluded.\`${col}\``);
    });
}

/**
 * Converts a MySQL CREATE TABLE statement into one or more SQLite statements:
 * { statements: string[], boolColumns: string[], onUpdateColumns: string[], tableName: string }
 */
function translateCreateTable(sql) {
    const cleaned = sql.trim().replace(/;+\s*$/, '');
    const headerMatch = cleaned.match(
        /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([a-zA-Z0-9_]+)`?\s*\(/i
    );
    if (!headerMatch) return null;

    const tableName = headerMatch[1];
    const openIdx = cleaned.indexOf('(');
    const closeIdx = findMatchingParen(cleaned, openIdx);
    if (closeIdx === -1) return null;

    const rawBody = cleaned.slice(openIdx + 1, closeIdx);
    // Strip SQL line/block comments inside CREATE TABLE body before splitting on commas
    const body = tokenizeSqlLiterals(rawBody)
        .filter(seg => seg.kind !== 'comment')
        .map(seg => seg.text)
        .join('');
    const hasIfNotExists = /IF\s+NOT\s+EXISTS/i.test(headerMatch[0]);
    const items = splitTopLevelComma(body);

    const colDefs = [];
    const constraints = [];
    const extraIndexes = [];
    const boolColumns = [];
    const onUpdateColumns = [];
    let autoIncCol = null;
    let inlinePrimaryKeyCols = null;

    for (const rawItem of items) {
        const item = rawItem.trim();
        if (!item) continue;

        // Table-level PRIMARY KEY (...)
        const pkMatch = item.match(/^PRIMARY\s+KEY\s*\(([^)]+)\)/i);
        if (pkMatch) {
            inlinePrimaryKeyCols = splitTopLevelComma(pkMatch[1]).map(c => c.replace(/[`"\s]/g, '').replace(/\(\d+\)$/, ''));
            continue;
        }

        // Table-level UNIQUE [KEY|INDEX] [name] (...)
        const uqMatch = item.match(/^UNIQUE(?:\s+(?:KEY|INDEX))?(?:\s+`?[a-zA-Z0-9_]+`?)?\s*\(([^)]+)\)/i);
        if (uqMatch) {
            const cols = splitTopLevelComma(uqMatch[1]).map(c => `\`${c.replace(/[`"\s]/g, '').replace(/\(\d+\)$/, '')}\``);
            constraints.push(`UNIQUE (${cols.join(', ')})`);
            continue;
        }

        // Table-level non-unique KEY/INDEX/FULLTEXT KEY (named or unnamed) -> separate CREATE INDEX
        const idxMatch = item.match(/^(?:FULLTEXT\s+|SPATIAL\s+)?(?:KEY|INDEX)(?:\s+`?([a-zA-Z0-9_]+)`?)?\s*\(([^)]+)\)/i);
        if (idxMatch) {
            const colsRaw = splitTopLevelComma(idxMatch[2]).map(c => c.replace(/[`"\s]/g, '').replace(/\(\d+\)$/, ''));
            const idxSuffix = idxMatch[1] || colsRaw.join('_');
            const idxName = `idx_${tableName}_${idxSuffix}`;
            const cols = colsRaw.map(c => `\`${c}\``);
            extraIndexes.push(`CREATE INDEX IF NOT EXISTS \`${idxName}\` ON \`${tableName}\` (${cols.join(', ')});`);
            continue;
        }

        // Table-level CONSTRAINT ... FOREIGN KEY / CHECK / UNIQUE
        if (/^CONSTRAINT\s+/i.test(item) || /^FOREIGN\s+KEY\s+/i.test(item)) {
            let fk = item
                .replace(/\bON\s+UPDATE\s+(?:RESTRICT|CASCADE|SET\s+NULL|NO\s+ACTION)\b/gi, m => m)
                .replace(/\s+COMMENT\s+'(?:''|\\'|[^'])*'/gi, '');
            constraints.push(fk);
            continue;
        }

        if (/^CHECK\s*\(/i.test(item)) {
            constraints.push(item);
            continue;
        }

        // Column definition
        const colMatch = item.match(/^`?([a-zA-Z0-9_]+)`?\s+([\s\S]+)$/);
        if (!colMatch) {
            colDefs.push(item);
            continue;
        }
        const colName = colMatch[1];
        let rest = colMatch[2].trim();

        // Detect TINYINT(1) boolean
        if (/^TINYINT\s*\(\s*1\s*\)/i.test(rest)) {
            boolColumns.push(colName);
        }

        // Detect ON UPDATE CURRENT_TIMESTAMP
        if (/\bON\s+UPDATE\s+CURRENT_TIMESTAMP(?:\s*\(\s*\d*\s*\))?/i.test(rest)) {
            onUpdateColumns.push(colName);
            rest = rest.replace(/\bON\s+UPDATE\s+CURRENT_TIMESTAMP(?:\s*\(\s*\d*\s*\))?/gi, '');
        }

        // Strip COMMENT '...'
        rest = rest.replace(/\s+COMMENT\s+'(?:''|\\'|[^'])*'/gi, '');
        // Strip CHARACTER SET / COLLATE on column
        rest = rest.replace(/\s+CHARACTER\s+SET\s+[a-zA-Z0-9_]+/gi, '');
        rest = rest.replace(/\s+COLLATE\s+[a-zA-Z0-9_]+/gi, '');

        // Detect AUTO_INCREMENT
        const isAutoInc = /\bAUTO_INCREMENT\b/i.test(rest);
        if (isAutoInc) {
            autoIncCol = colName;
            rest = rest.replace(/\bAUTO_INCREMENT\b/gi, '');
        }

        // Detect ENUM(...)
        let enumCheck = null;
        const enumMatch = rest.match(/\bENUM\s*\(([^)]+)\)/i);
        if (enumMatch) {
            enumCheck = `CHECK (\`${colName}\` IN (${enumMatch[1]}))`;
            rest = rest.replace(/\bENUM\s*\([^)]+\)/i, 'TEXT');
        }

        // Strip UNSIGNED / ZEROFILL
        const isUnsigned = /\bUNSIGNED\b/i.test(rest);
        rest = rest.replace(/\bUNSIGNED\b/gi, '').replace(/\bZEROFILL\b/gi, '');

        // Normalize MySQL types to SQLite affinities
        rest = rest
            .replace(/\b(?:BIGINT|MEDIUMINT|SMALLINT|TINYINT|INT|INTEGER)\s*\(\s*\d+\s*\)/gi, 'INTEGER')
            .replace(/\b(?:BIGINT|MEDIUMINT|SMALLINT|TINYINT|INT)\b/gi, 'INTEGER')
            .replace(/\b(?:DOUBLE|FLOAT|REAL|DECIMAL|NUMERIC)(?:\s*\(\s*\d+\s*(?:,\s*\d+\s*)?\))?/gi, 'REAL')
            .replace(/\b(?:VARCHAR|CHAR|VARBINARY|BINARY)\s*\(\s*\d+\s*\)/gi, 'TEXT')
            .replace(/\b(?:LONGTEXT|MEDIUMTEXT|TINYTEXT|TEXT|JSON)\b/gi, 'TEXT')
            .replace(/\b(?:LONGBLOB|MEDIUMBLOB|TINYBLOB|BLOB)\b/gi, 'BLOB')
            .replace(/\b(?:DATETIME|TIMESTAMP)\s*\(\s*\d+\s*\)/gi, 'TEXT')
            .replace(/\b(?:DATETIME|TIMESTAMP|DATE|TIME)\b/gi, 'TEXT')
            .replace(/\bBOOLEAN\b/gi, 'INTEGER')
            .replace(/\bDEFAULT\s+NOW\s*\(\s*\)/gi, 'DEFAULT CURRENT_TIMESTAMP')
            .replace(/\bDEFAULT\s+CURRENT_TIMESTAMP\s*\(\s*\d*\s*\)/gi, 'DEFAULT CURRENT_TIMESTAMP')
            .replace(/\bDEFAULT\s+\('(CURRENT_TIMESTAMP|\{\}|\[\])'\)/gi, "DEFAULT '$1'")
            .replace(/\bDEFAULT\s+b'0'/gi, 'DEFAULT 0')
            .replace(/\bDEFAULT\s+b'1'/gi, 'DEFAULT 1')
            .replace(/\s+/g, ' ')
            .trim();

        // Detect inline PRIMARY KEY on column definition when no table-level PK exists
        if (/\bPRIMARY\s+KEY\b/i.test(rest) && !inlinePrimaryKeyCols) {
            inlinePrimaryKeyCols = [colName];
        }

        // SQLite requires inline PRIMARY KEY AUTOINCREMENT on INTEGER column
        if (isAutoInc) {
            // Strip any existing PRIMARY KEY marker to avoid duplication
            rest = rest.replace(/\bPRIMARY\s+KEY\b/gi, '').replace(/\bNOT\s+NULL\b/gi, '').replace(/\s+/g, ' ').trim();
            rest = `INTEGER PRIMARY KEY AUTOINCREMENT`;
        } else if (inlinePrimaryKeyCols && inlinePrimaryKeyCols.length === 1 && inlinePrimaryKeyCols[0] === colName && /^INTEGER\b/i.test(rest) && !/\bCHECK\b/i.test(rest)) {
            // Leave PK table-level so composite or non-autoinc PKs stay consistent
        }

        if (isUnsigned && !isAutoInc && !/\bCHECK\s*\(/i.test(rest)) {
            rest += ` CHECK (\`${colName}\` >= 0)`;
        }
        if (enumCheck) {
            rest += ` ${enumCheck}`;
        }

        colDefs.push(`\`${colName}\` ${rest}`.trim());
    }

    // Re-attach table-level PRIMARY KEY unless handled inline by AUTO_INCREMENT or column def
    if (inlinePrimaryKeyCols && inlinePrimaryKeyCols.length > 0) {
        const singleInlinePk = inlinePrimaryKeyCols.length === 1 && colDefs.some(d => d.startsWith(`\`${inlinePrimaryKeyCols[0]}\` `) && /\bPRIMARY\s+KEY\b/i.test(d));
        if (!singleInlinePk && !(autoIncCol && inlinePrimaryKeyCols.length === 1 && inlinePrimaryKeyCols[0] === autoIncCol)) {
            constraints.unshift(`PRIMARY KEY (${inlinePrimaryKeyCols.map(c => `\`${c}\``).join(', ')})`);
        }
    }

    const allParts = [...colDefs, ...constraints];
    const ifne = hasIfNotExists ? 'IF NOT EXISTS ' : '';
    const statements = [`CREATE TABLE ${ifne}\`${tableName}\` (\n    ${allParts.join(',\n    ')}\n);`, ...extraIndexes];

    // Generate AFTER UPDATE trigger for ON UPDATE CURRENT_TIMESTAMP columns
    if (onUpdateColumns.length > 0 && inlinePrimaryKeyCols && inlinePrimaryKeyCols.length > 0) {
        const setExpr = onUpdateColumns.map(c => `\`${c}\` = CURRENT_TIMESTAMP`).join(', ');
        const whereExpr = inlinePrimaryKeyCols.map(c => `\`${c}\` = NEW.\`${c}\``).join(' AND ');
        const trigName = `trg_${tableName}_updated_at`;
        statements.push(
            `CREATE TRIGGER IF NOT EXISTS \`${trigName}\` AFTER UPDATE ON \`${tableName}\`\n` +
            `WHEN ${onUpdateColumns.map(c => `NEW.\`${c}\` = OLD.\`${c}\``).join(' OR ')}\n` +
            `BEGIN\n    UPDATE \`${tableName}\` SET ${setExpr} WHERE ${whereExpr};\nEND;`
        );
    }

    return {
        tableName,
        statements,
        boolColumns,
        onUpdateColumns,
    };
}

/**
 * Translates an ALTER TABLE statement into SQLite-safe statements (or empty list
 * when idempotently skipped because the column/index already exists).
 */
function normalizeColumnDefForAlter(colName, rawDef, schemaMeta, tableName) {
    let def = rawDef
        .replace(/\s+AFTER\s+`?[a-zA-Z0-9_]+`?/gi, '')
        .replace(/\s+FIRST\s*$/gi, '')
        .replace(/\s+COMMENT\s+'(?:''|\\'|[^'])*'/gi, '')
        .replace(/\s+CHARACTER\s+SET\s+[a-zA-Z0-9_]+/gi, '')
        .replace(/\s+COLLATE\s+[a-zA-Z0-9_]+/gi, '')
        .replace(/\bON\s+UPDATE\s+CURRENT_TIMESTAMP(?:\s*\(\s*\d*\s*\))?/gi, '')
        .replace(/\bUNSIGNED\b/gi, '')
        .replace(/\bZEROFILL\b/gi, '')
        .replace(/\bAUTO_INCREMENT\b/gi, '');

    let enumCheck = null;
    const enumMatch = def.match(/\bENUM\s*\(([^)]+)\)/i);
    if (enumMatch) {
        enumCheck = `CHECK (\`${colName}\` IN (${enumMatch[1]}))`;
        def = def.replace(/\bENUM\s*\([^)]+\)/i, 'TEXT');
    }

    def = def
        .replace(/\b(?:BIGINT|MEDIUMINT|SMALLINT|TINYINT|INT|INTEGER)\s*\(\s*\d+\s*\)/gi, 'INTEGER')
        .replace(/\b(?:BIGINT|MEDIUMINT|SMALLINT|TINYINT|INT)\b/gi, 'INTEGER')
        .replace(/\b(?:DOUBLE|FLOAT|REAL|DECIMAL|NUMERIC)(?:\s*\(\s*\d+\s*(?:,\s*\d+\s*)?\))?/gi, 'REAL')
        .replace(/\b(?:VARCHAR|CHAR|VARBINARY|BINARY)\s*\(\s*\d+\s*\)/gi, 'TEXT')
        .replace(/\b(?:LONGTEXT|MEDIUMTEXT|TINYTEXT|TEXT|JSON|DATETIME|TIMESTAMP|DATE|TIME)\b/gi, 'TEXT')
        .replace(/\b(?:LONGBLOB|MEDIUMBLOB|TINYBLOB|BLOB)\b/gi, 'BLOB')
        .replace(/\bBOOLEAN\b/gi, 'INTEGER')
        .replace(/\bDEFAULT\s+b'0'/gi, 'DEFAULT 0')
        .replace(/\bDEFAULT\s+b'1'/gi, 'DEFAULT 1')
        .replace(/\bDEFAULT\s+NOW\s*\(\s*\)/gi, 'DEFAULT NULL')
        .replace(/\bDEFAULT\s+CURRENT_TIMESTAMP\s*\(\s*\d*\s*\)/gi, 'DEFAULT NULL')
        .replace(/\s+/g, ' ')
        .trim();

    if (/\bDEFAULT\s+CURRENT_TIMESTAMP\b/i.test(def)) {
        def = def.replace(/\bNOT\s+NULL\s+DEFAULT\s+CURRENT_TIMESTAMP\b/gi, 'DEFAULT NULL')
                 .replace(/\bDEFAULT\s+CURRENT_TIMESTAMP\b/gi, 'DEFAULT NULL');
    }
    if (/\bNOT\s+NULL\s+DEFAULT\s+NULL\b/i.test(def)) {
        def = def.replace(/\bNOT\s+NULL\s+DEFAULT\s+NULL\b/gi, 'DEFAULT NULL');
    }
    if (enumCheck) def += ` ${enumCheck}`;
    if (/^TINYINT\s*\(\s*1\s*\)/i.test(rawDef.trim()) && schemaMeta) {
        schemaMeta.registerBoolColumn(tableName, colName);
    }
    return def;
}

/**
 * Translates an ALTER TABLE statement (including multi-action comma-separated
 * ADD COLUMN clauses) into SQLite-safe statements (or empty list when
 * idempotently skipped because columns already exist).
 */
function translateAlterTable(sql, schemaMeta) {
    const cleaned = sql.trim().replace(/;+\s*$/, '');
    const m = cleaned.match(/^ALTER\s+TABLE\s+`?([a-zA-Z0-9_]+)`?\s+([\s\S]+)$/i);
    if (!m) return { statements: [cleaned], skip: false };
    const tableName = m[1];
    const actionsRaw = tokenizeSqlLiterals(m[2].trim())
        .filter(seg => seg.kind !== 'comment')
        .map(seg => seg.text)
        .join('');
    const actions = splitTopLevelComma(actionsRaw);

    const out = [];
    const reasons = [];

    for (const rawAction of actions) {
        const action = rawAction.trim();
        if (!action) continue;

        const addCol = action.match(/^ADD\s+(?:COLUMN\s+)?(IF\s+NOT\s+EXISTS\s+)?`?([a-zA-Z0-9_]+)`?\s+([\s\S]+)$/i);
        if (addCol && !/^(?:INDEX|KEY|UNIQUE|PRIMARY|CONSTRAINT|FOREIGN)/i.test(addCol[2])) {
            const colName = addCol[2];
            if (schemaMeta && schemaMeta.hasColumn(tableName, colName)) {
                reasons.push(`column ${tableName}.${colName} already exists`);
                continue;
            }
            const def = normalizeColumnDefForAlter(colName, addCol[3], schemaMeta, tableName);
            out.push(`ALTER TABLE \`${tableName}\` ADD COLUMN \`${colName}\` ${def};`);
            continue;
        }

        const addIdx = action.match(/^ADD\s+(UNIQUE\s+)?(?:INDEX|KEY)\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([a-zA-Z0-9_]+)`?\s*\(([^)]+)\)/i);
        if (addIdx) {
            const isUq = Boolean(addIdx[1]);
            const idxName = `idx_${tableName}_${addIdx[2]}`;
            const cols = splitTopLevelComma(addIdx[3]).map(c => `\`${c.replace(/[`"\s]/g, '').replace(/\(\d+\)$/, '')}\``);
            out.push(`CREATE ${isUq ? 'UNIQUE ' : ''}INDEX IF NOT EXISTS \`${idxName}\` ON \`${tableName}\` (${cols.join(', ')});`);
            continue;
        }

        if (/^(?:MODIFY|CHANGE)\s+/i.test(action)) {
            reasons.push(`SQLite skips MODIFY/CHANGE on ${tableName}`);
            continue;
        }

        out.push(`ALTER TABLE \`${tableName}\` ${action};`);
    }

    if (out.length === 0) {
        return { statements: [], skip: true, reason: reasons.join('; ') || 'no-op ALTER TABLE' };
    }
    return { statements: out, skip: false };
}

/**
 * Extracts target table name from SELECT / INSERT / UPDATE / DELETE for boolean coercion.
 */
function extractPrimaryTable(sql) {
    const s = sql.trim();
    const sel = s.match(/\bFROM\s+`?([a-zA-Z0-9_]+)`?/i);
    if (/^(?:SELECT|WITH)\b/i.test(s) && sel) return sel[1];
    const ins = s.match(/^INSERT\s+(?:OR\s+(?:IGNORE|REPLACE)\s+|IGNORE\s+)?INTO\s+`?([a-zA-Z0-9_]+)`?/i);
    if (ins) return ins[1];
    const upd = s.match(/^UPDATE\s+(?:OR\s+\w+\s+)?`?([a-zA-Z0-9_]+)`?/i);
    if (upd) return upd[1];
    const del = s.match(/^DELETE\s+FROM\s+`?([a-zA-Z0-9_]+)`?/i);
    if (del) return del[1];
    return null;
}

/**
 * Rewrites INSERT IGNORE and INSERT ... ON DUPLICATE KEY UPDATE.
 */
function rewriteInsert(sql, schemaMeta) {
    let out = sql;
    // INSERT IGNORE INTO -> INSERT OR IGNORE INTO
    out = out.replace(/^(\s*INSERT\s+)IGNORE(\s+INTO\b)/i, '$1OR IGNORE$2');

    // Locate ON DUPLICATE KEY UPDATE outside string literals
    const parts = tokenizeSqlLiterals(out);
    let idxInSql = -1;
    let matchLen = 0;
    let offset = 0;
    for (const seg of parts) {
        if (seg.kind === 'code') {
            const m = seg.text.match(/\bON\s+DUPLICATE\s+KEY\s+UPDATE\b/i);
            if (m) {
                idxInSql = offset + m.index;
                matchLen = m[0].length;
                break;
            }
        }
        offset += seg.text.length;
    }

    if (idxInSql === -1) return out;

    const before = out.slice(0, idxInSql).trimEnd();
    const after = out.slice(idxInSql + matchLen).trim();
    const trimmedAfter = after.replace(/;+\s*$/, '');

    const insHeader = before.match(/^INSERT\s+(?:OR\s+(?:IGNORE|REPLACE)\s+)?INTO\s+`?([a-zA-Z0-9_]+)`?\s*\(([^)]+)\)/i);
    const tableName = insHeader ? insHeader[1] : null;
    const insertCols = insHeader ? splitTopLevelComma(insHeader[2]).map(c => c.replace(/[`"\s]/g, '')) : [];

    let conflictCols = null;
    if (schemaMeta && tableName) {
        conflictCols = schemaMeta.resolveConflictTarget(tableName, insertCols);
    }

    const sqliteUpdateClause = rewriteValuesToExcluded(trimmedAfter);
    if (conflictCols && conflictCols.length > 0) {
        const target = conflictCols.map(c => `\`${c}\``).join(', ');
        return `${before} ON CONFLICT(${target}) DO UPDATE SET ${sqliteUpdateClause}`;
    }
    // Generic fallback when table metadata isn't yet available
    return `${before} ON CONFLICT DO UPDATE SET ${sqliteUpdateClause}`;
}

/**
 * Rewrites simple MySQL single-JOIN UPDATE statements:
 *   UPDATE t1 a [INNER] JOIN t2 b ON <onCond> SET a.c = <expr> [WHERE <where>]
 * into SQLite-compatible:
 *   UPDATE t1 SET c = <expr> WHERE EXISTS (SELECT 1 FROM t2 b WHERE <onCond> [AND (<where>)])
 * (with table alias `a.` rewritten to `t1.`).
 */
function rewriteUpdateJoin(sql) {
    const m = sql.match(/^UPDATE\s+(OR\s+\w+\s+)?(`?[a-zA-Z0-9_]+`?)\s+(`?[a-zA-Z0-9_]+`?)\s+(?:INNER\s+)?JOIN\s+(`?[a-zA-Z0-9_]+`?)(?:\s+(`?[a-zA-Z0-9_]+`?))?\s+ON\s+([\s\S]+?)\s+SET\s+([\s\S]+?)(?:\s+WHERE\s+([\s\S]+))?$/i);
    if (!m) return sql;
    const orMod = m[1] || '';
    const t1 = m[2];
    const t1Name = t1.replace(/`/g, '');
    const a1 = m[3].replace(/`/g, '');
    if (/^(?:SET|JOIN|INNER|LEFT|RIGHT|CROSS|WHERE)$/i.test(a1)) return sql;
    const t2 = m[4];
    const a2 = m[5] ? ` ${m[5]}` : '';
    const aliasRe = new RegExp(`\\b${a1}\\.`, 'g');
    const onCond = m[6].replace(aliasRe, `${t1Name}.`);
    const setRaw = m[7].replace(new RegExp(`\\b${a1}\\.`, 'g'), '');
    const whereClause = m[8] ? ` AND (${m[8].replace(aliasRe, `${t1Name}.`)})` : '';
    return `UPDATE ${orMod}${t1} SET ${setRaw} WHERE EXISTS (SELECT 1 FROM ${t2}${a2} WHERE ${onCond}${whereClause})`;
}

/**
 * Rewrites MySQL `DELETE FROM t [WHERE w] ORDER BY o LIMIT n` into SQLite-safe:
 *   DELETE FROM t WHERE rowid IN (SELECT rowid FROM t [WHERE w] ORDER BY o LIMIT n)
 */
function rewriteDeleteOrderLimit(sql) {
    const m = sql.match(/^DELETE\s+FROM\s+(`?[a-zA-Z0-9_]+`?)(?:\s+WHERE\s+([\s\S]+?))?\s+ORDER\s+BY\s+([\s\S]+?)\s+LIMIT\s+([\s\S]+)$/i);
    if (!m) return sql;
    const tbl = m[1];
    const whereClause = m[2] ? ` WHERE ${m[2]}` : '';
    return `DELETE FROM ${tbl} WHERE rowid IN (SELECT rowid FROM ${tbl}${whereClause} ORDER BY ${m[3]} LIMIT ${m[4]})`;
}

/**
 * Main entry point: translates a single MySQL statement to SQLite SQL.
 * @param {string} rawSql
 * @param {import('./schema_meta').SchemaMeta} [schemaMeta]
 * @returns {{ statements: string[], tableName: string|null, isDdl: boolean, skipped: boolean, reason?: string }}
 */
function translateSql(rawSql, schemaMeta) {
    if (typeof rawSql !== 'string') {
        throw new TypeError('SQL must be a string');
    }
    let sql = stripLeadingComments(rawSql.trim());
    if (!sql) return { statements: [], tableName: null, isDdl: false, skipped: true };

    // Normalize MySQL backslash escapes in string literals
    sql = normalizeEscapedQuotes(sql);

    // DDL: CREATE TABLE
    if (/^CREATE\s+TABLE\b/i.test(sql)) {
        const res = translateCreateTable(sql);
        if (res) {
            if (schemaMeta) {
                for (const c of res.boolColumns) schemaMeta.registerBoolColumn(res.tableName, c);
            }
            return {
                statements: res.statements,
                tableName: res.tableName,
                isDdl: true,
                skipped: false,
                boolColumns: res.boolColumns,
                onUpdateColumns: res.onUpdateColumns,
            };
        }
    }

    // DDL: CREATE TRIGGER (wrap MySQL single-statement FOR EACH ROW body in BEGIN ... END;)
    if (/^CREATE\s+TRIGGER\b/i.test(sql) && /\bFOR\s+EACH\s+ROW\b/i.test(sql) && !/\bBEGIN\b/i.test(sql)) {
        const m = sql.match(/^(CREATE\s+TRIGGER[\s\S]+?\bFOR\s+EACH\s+ROW)\s+([\s\S]+?);?\s*$/i);
        if (m) {
            const body = rewriteFunctions(m[2].trim().replace(/;+$/, ''));
            return {
                statements: [`${m[1]}\nBEGIN\n    ${body};\nEND;`],
                tableName: null,
                isDdl: true,
                skipped: false,
            };
        }
    }

    // DDL: ALTER TABLE
    if (/^ALTER\s+TABLE\b/i.test(sql)) {
        const res = translateAlterTable(sql, schemaMeta);
        return {
            statements: res.statements,
            tableName: extractPrimaryTable(sql),
            isDdl: true,
            skipped: res.skip,
            reason: res.reason,
        };
    }

    // DML/Query: strip trailing semicolons cleanly (keep single stmt for prepare)
    sql = sql.replace(/;+\s*$/, '');

    // MySQL introspection: SHOW COLUMNS FROM <table> [LIKE '<pattern>']
    const showCols = sql.match(/^SHOW\s+(?:FULL\s+)?COLUMNS\s+FROM\s+`?([a-zA-Z0-9_]+)`?(?:\s+LIKE\s+'((?:''|[^'])*)')?$/i);
    if (showCols) {
        const tbl = showCols[1];
        const likeClause = showCols[2] !== undefined ? ` WHERE name LIKE '${showCols[2]}'` : '';
        return {
            statements: [`SELECT name AS Field, type AS Type, "notnull" AS "Null", dflt_value AS "Default" FROM pragma_table_info('${tbl}')${likeClause}`],
            tableName: tbl,
            isDdl: false,
            skipped: false,
        };
    }

    // MySQL introspection: SHOW TABLES [LIKE '<pattern>']
    const showTbls = sql.match(/^SHOW\s+TABLES(?:\s+LIKE\s+'((?:''|[^'])*)')?$/i);
    if (showTbls) {
        const likeClause = showTbls[1] !== undefined ? ` AND name LIKE '${showTbls[1]}'` : '';
        return {
            statements: [`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'${likeClause}`],
            tableName: null,
            isDdl: false,
            skipped: false,
        };
    }

    // MySQL introspection: SHOW CREATE TABLE <table>
    const showCreate = sql.match(/^SHOW\s+CREATE\s+TABLE\s+`?([a-zA-Z0-9_]+)`?$/i);
    if (showCreate) {
        const tbl = showCreate[1];
        return {
            statements: [`SELECT name AS "Table", sql AS "Create Table" FROM sqlite_master WHERE type = 'table' AND name = '${tbl}'`],
            tableName: tbl,
            isDdl: false,
            skipped: false,
        };
    }

    // Rewrite INSERT IGNORE / ON DUPLICATE KEY UPDATE
    if (/^\s*INSERT\b/i.test(sql)) {
        sql = rewriteInsert(sql, schemaMeta);
    }

    // Rewrite UPDATE IGNORE -> UPDATE OR IGNORE
    if (/^\s*UPDATE\s+IGNORE\b/i.test(sql)) {
        sql = sql.replace(/^(\s*UPDATE\s+)IGNORE\b/i, '$1OR IGNORE');
    }

    // Rewrite simple MySQL UPDATE t1 a JOIN t2 b ON ... SET ... [WHERE ...]
    if (/^\s*UPDATE\b/i.test(sql) && /\bJOIN\b/i.test(sql)) {
        sql = rewriteUpdateJoin(sql);
    }

    // Rewrite MySQL DELETE FROM t [WHERE ...] ORDER BY ... LIMIT ...
    if (/^\s*DELETE\s+FROM\b/i.test(sql) && /\bORDER\s+BY\b/i.test(sql) && /\bLIMIT\b/i.test(sql)) {
        sql = rewriteDeleteOrderLimit(sql);
    }

    // Rewrite MySQL information_schema.{TABLES,COLUMNS,STATISTICS,TRIGGERS}
    sql = rewriteInformationSchema(sql);

    // Rewrite MySQL date/math/control functions
    sql = rewriteFunctions(sql);

    // Strip MySQL-only optimizer hints / FOR UPDATE / LOCK IN SHARE MODE
    sql = mapCodeSegments(sql, code => code
        .replace(/\bFOR\s+UPDATE\b/gi, '')
        .replace(/\bLOCK\s+IN\s+SHARE\s+MODE\b/gi, '')
        .replace(/\bSTRAIGHT_JOIN\b/gi, 'JOIN')
        .replace(/\bSQL_CALC_FOUND_ROWS\b/gi, '')
    );

    const tableName = extractPrimaryTable(sql);
    return {
        statements: [sql],
        tableName,
        isDdl: /^(?:CREATE|DROP|ALTER|PRAGMA)\b/i.test(sql),
        skipped: false,
    };
}

module.exports = {
    translateSql,
    translateCreateTable,
    translateAlterTable,
    rewriteFunctions,
    rewriteInformationSchema,
    rewriteInsert,
    rewriteValuesToExcluded,
    stripLeadingComments,
    tokenizeSqlLiterals,
    splitTopLevelComma,
    extractPrimaryTable,
};
