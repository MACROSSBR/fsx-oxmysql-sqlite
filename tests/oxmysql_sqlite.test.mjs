// SPDX-License-Identifier: Apache-2.0
// Automated unit & integration tests for fsx_oxmysql_sqlite covering all 14
// MySQL/MariaDB -> SQLite incompatibilities.

import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const { createOxmysqlSqlite } = require('../server/index.js');
const { translateSql } = require('../server/translator.js');

function makeDb() {
    return createOxmysqlSqlite(':memory:');
}

test('1-3: DDL strips InnoDB/CHARSET/COMMENT, converts AUTO_INCREMENT, UNSIGNED, ENUM', () => {
    const db = makeDb();
    db.query_async(`
        CREATE TABLE IF NOT EXISTS \`test_users\` (
            \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT COMMENT 'primary id',
            \`name\` VARCHAR(64) NOT NULL,
            \`gender\` ENUM('male','female') NOT NULL DEFAULT 'male',
            \`is_active\` TINYINT(1) NOT NULL DEFAULT 1,
            \`score\` BIGINT UNSIGNED NOT NULL DEFAULT 0,
            \`meta\` JSON NULL,
            \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (\`id\`),
            UNIQUE KEY \`uq_name\` (\`name\`),
            KEY \`ix_active\` (\`is_active\`)
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci
    `);

    const id1 = db.insert_async(
        'INSERT INTO `test_users` (`name`, `gender`, `is_active`, `score`, `meta`) VALUES (?, ?, ?, ?, ?)',
        ['Alice', 'female', true, 42, JSON.stringify({ role: 'medic', lvl: 5 })]
    );
    assert.equal(id1, 1);

    // ENUM CHECK must reject invalid value
    assert.throws(() => {
        db.insert_async('INSERT INTO `test_users` (`name`, `gender`) VALUES (?, ?)', ['Bad', 'robot']);
    });

    // UNSIGNED CHECK must reject negative score
    assert.throws(() => {
        db.update_async('UPDATE `test_users` SET `score` = -5 WHERE `id` = ?', [id1]);
    });

    db.close();
});

test('4: TINYINT(1) boolean coercion on read and write', () => {
    const db = makeDb();
    db.query_async(`
        CREATE TABLE \`flags\` (
            \`id\` INT NOT NULL AUTO_INCREMENT,
            \`enabled\` TINYINT(1) NOT NULL DEFAULT 0,
            \`locked\` TINYINT(1) NOT NULL DEFAULT 1,
            PRIMARY KEY (\`id\`)
        ) ENGINE=InnoDB
    `);
    const id = db.insert_async('INSERT INTO `flags` (`enabled`, `locked`) VALUES (?, ?)', [true, false]);
    const row = db.single_async('SELECT * FROM `flags` WHERE `id` = ?', [id]);
    assert.strictEqual(row.enabled, true);
    assert.strictEqual(row.locked, false);
    assert.strictEqual(db.scalar_async('SELECT `enabled` FROM `flags` WHERE `id` = ?', [id]), true);
    db.close();
});

test('5: INSERT ... ON DUPLICATE KEY UPDATE with VALUES(col) on composite & unique keys', () => {
    const db = makeDb();
    db.query_async(`
        CREATE TABLE \`rep\` (
            \`character_id\` INT UNSIGNED NOT NULL,
            \`faction_id\` VARCHAR(32) NOT NULL,
            \`reputation\` INT NOT NULL DEFAULT 0,
            PRIMARY KEY (\`character_id\`, \`faction_id\`)
        ) ENGINE=InnoDB
    `);

    db.update_async(
        'INSERT INTO `rep` (`character_id`, `faction_id`, `reputation`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `reputation` = VALUES(`reputation`)',
        [7, 'survivors', 10]
    );
    db.update_async(
        'INSERT INTO `rep` (`character_id`, `faction_id`, `reputation`) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE `reputation` = `reputation` + VALUES(`reputation`)',
        [7, 'survivors', 25]
    );
    const val = db.scalar_async(
        'SELECT `reputation` FROM `rep` WHERE `character_id` = ? AND `faction_id` = ?',
        [7, 'survivors']
    );
    assert.equal(val, 35);

    // Table with surrogate PK + natural UNIQUE key
    db.query_async(`
        CREATE TABLE \`kv\` (
            \`id\` INT NOT NULL AUTO_INCREMENT,
            \`k\` VARCHAR(64) NOT NULL,
            \`v\` INT NOT NULL,
            PRIMARY KEY (\`id\`),
            UNIQUE KEY \`uq_k\` (\`k\`)
        ) ENGINE=InnoDB
    `);
    db.update_async('INSERT INTO `kv` (`k`, `v`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `v` = VALUES(`v`)', ['alpha', 1]);
    db.update_async('INSERT INTO `kv` (`k`, `v`) VALUES (?, ?) ON DUPLICATE KEY UPDATE `v` = VALUES(`v`)', ['alpha', 99]);
    assert.equal(db.scalar_async('SELECT COUNT(*) FROM `kv`'), 1);
    assert.equal(db.scalar_async('SELECT `v` FROM `kv` WHERE `k` = ?', ['alpha']), 99);
    db.close();
});

test('6: ON UPDATE CURRENT_TIMESTAMP generates working AFTER UPDATE trigger', () => {
    const db = makeDb();
    db.query_async(`
        CREATE TABLE \`state\` (
            \`k\` VARCHAR(32) NOT NULL,
            \`val\` INT NOT NULL,
            \`updated_at\` TIMESTAMP NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP,
            PRIMARY KEY (\`k\`)
        ) ENGINE=InnoDB
    `);
    db.update_async("INSERT INTO `state` (`k`, `val`, `updated_at`) VALUES ('x', 1, '2020-01-01 00:00:00')");
    db.update_async("UPDATE `state` SET `val` = 2 WHERE `k` = 'x'");
    const updatedAt = db.scalar_async("SELECT `updated_at` FROM `state` WHERE `k` = 'x'");
    assert.notEqual(updatedAt, '2020-01-01 00:00:00');
    db.close();
});

test('7-8: MySQL functions NOW, CURDATE, UNIX_TIMESTAMP, GREATEST, LEAST, IF, FIELD, JSON_EXTRACT', () => {
    const db = makeDb();
    const row = db.single_async(
        "SELECT NOW() AS n, CURDATE() AS d, UNIX_TIMESTAMP() AS u, GREATEST(2, 9, 4) AS g, LEAST(2, 9, 4) AS l, IF(1=1, 'yes', 'no') AS iff, FIELD('officer', 'owner', 'officer', 'member') AS fld, JSON_EXTRACT('{\"a\":42,\"s\":\"hi\"}', '$.a') AS ja, JSON_EXTRACT('{\"a\":42,\"s\":\"hi\"}', '$.s') AS js"
    );
    assert.match(row.n, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.match(row.d, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(typeof row.u, 'number');
    assert.equal(row.g, 9);
    assert.equal(row.l, 2);
    assert.equal(row.iff, 'yes');
    assert.equal(row.fld, 2);
    assert.equal(row.ja, 42);
    assert.equal(row.js, 'hi');

    // Strings containing function names must NOT be rewritten
    const tr = translateSql("SELECT 'NOW() GREATEST(1,2)' AS txt");
    assert.equal(tr.statements[0], "SELECT 'NOW() GREATEST(1,2)' AS txt");
    db.close();
});

test('9: ALTER TABLE ADD COLUMN IF NOT EXISTS AFTER & MODIFY COLUMN are idempotent', () => {
    const db = makeDb();
    db.query_async('CREATE TABLE `t` (`id` INT NOT NULL AUTO_INCREMENT, `a` INT NOT NULL, PRIMARY KEY (`id`))');
    db.query_async('ALTER TABLE `t` ADD COLUMN IF NOT EXISTS `b` VARCHAR(32) NULL AFTER `a`');
    // Re-running must be a clean no-op
    db.query_async('ALTER TABLE `t` ADD COLUMN IF NOT EXISTS `b` VARCHAR(32) NULL AFTER `a`');
    // MODIFY COLUMN must not throw
    db.query_async('ALTER TABLE `t` MODIFY COLUMN `b` VARCHAR(64) NULL');
    db.insert_async('INSERT INTO `t` (`a`, `b`) VALUES (?, ?)', [1, 'hello']);
    assert.equal(db.scalar_async('SELECT `b` FROM `t` WHERE `id` = 1'), 'hello');
    db.close();
});

test('10-11: Binder (?, @name, :name, IN (?)) & atomic transaction commit/rollback', () => {
    const db = makeDb();
    db.query_async('CREATE TABLE `items` (`id` INT NOT NULL AUTO_INCREMENT, `name` VARCHAR(32) NOT NULL UNIQUE, `qty` INT NOT NULL, PRIMARY KEY (`id`))');
    db.insert_async('INSERT INTO `items` (`name`, `qty`) VALUES (@n, @q)', { n: 'wood', q: 10 });
    db.insert_async('INSERT INTO `items` (`name`, `qty`) VALUES (:n, :q)', { ':n': 'iron', ':q': 5 });
    db.insert_async('INSERT INTO `items` (`name`, `qty`) VALUES (?, ?)', ['cloth', 3]);

    // IN (?) array expansion
    const rows = db.query_async('SELECT `name` FROM `items` WHERE `name` IN (?) ORDER BY `name`', [['wood', 'cloth']]);
    assert.deepEqual(rows.map(r => r.name), ['cloth', 'wood']);

    // Empty IN (?) array must not crash
    const empty = db.query_async('SELECT `name` FROM `items` WHERE `name` IN (?)', [[]]);
    assert.deepEqual(empty, []);

    // Transaction commit
    const ok = db.transaction_async([
        { query: 'UPDATE `items` SET `qty` = `qty` - 2 WHERE `name` = ?', values: ['wood'] },
        { query: 'UPDATE `items` SET `qty` = `qty` + 2 WHERE `name` = ?', values: ['iron'] },
    ]);
    assert.strictEqual(ok, true);
    assert.equal(db.scalar_async('SELECT `qty` FROM `items` WHERE `name` = ?', ['wood']), 8);
    assert.equal(db.scalar_async('SELECT `qty` FROM `items` WHERE `name` = ?', ['iron']), 7);

    // Transaction rollback on constraint violation
    const fail = db.transaction_async([
        { query: 'UPDATE `items` SET `qty` = 999 WHERE `name` = ?', values: ['wood'] },
        { query: 'INSERT INTO `items` (`name`, `qty`) VALUES (?, ?)', values: ['wood', 1] }, // duplicate UNIQUE
    ]);
    assert.strictEqual(fail, false);
    assert.equal(db.scalar_async('SELECT `qty` FROM `items` WHERE `name` = ?', ['wood']), 8);
    db.close();
});

test('INSERT IGNORE returns cleanly without throwing on duplicate', () => {
    const db = makeDb();
    db.query_async('CREATE TABLE `u` (`k` VARCHAR(32) NOT NULL PRIMARY KEY)');
    db.update_async('INSERT IGNORE INTO `u` (`k`) VALUES (?)', ['a']);
    db.update_async('INSERT IGNORE INTO `u` (`k`) VALUES (?)', ['a']);
    assert.equal(db.scalar_async('SELECT COUNT(*) FROM `u`'), 1);
    db.close();
});

test('Unnamed MySQL KEY(col) / INDEX(col) converts to CREATE INDEX IF NOT EXISTS', () => {
    const db = makeDb();
    db.query_async(`
        CREATE TABLE IF NOT EXISTS \`bank_log\` (
            \`id\` INT UNSIGNED NOT NULL AUTO_INCREMENT,
            \`faction_id\` VARCHAR(64) NOT NULL,
            \`amount\` INT NOT NULL,
            PRIMARY KEY (\`id\`),
            KEY(faction_id)
        ) ENGINE=InnoDB
    `);
    const indexes = db.engine.all("SELECT name FROM sqlite_master WHERE type='index' AND tbl_name='bank_log'");
    assert.ok(indexes.some(r => r.name === 'idx_bank_log_faction_id'));
    db.close();
});

test('TIMESTAMPDIFF and DATE_ADD / DATE_SUB translate cleanly to SQLite', () => {
    const db = makeDb();
    const row = db.single_async(
        "SELECT TIMESTAMPDIFF(SECOND, '2026-01-01 00:00:00', '2026-01-01 00:01:30') AS sec, " +
        "DATE_ADD(NOW(), INTERVAL ? HOUR) AS future_ts, " +
        "DATE_SUB(NOW(), INTERVAL 1 DAY) AS past_ts",
        [2]
    );
    assert.equal(row.sec, 90);
    assert.match(row.future_ts, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.match(row.past_ts, /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    db.close();
});

test('UPDATE IGNORE translates to UPDATE OR IGNORE and skips UNIQUE conflicts', () => {
    const db = makeDb();
    db.query_async('CREATE TABLE `fm` (`character_id` INT NOT NULL, `faction_id` VARCHAR(32) NOT NULL, PRIMARY KEY (`character_id`, `faction_id`))');
    db.update_async("INSERT INTO `fm` (`character_id`, `faction_id`) VALUES (1, 'old'), (1, 'new')");
    db.update_async("UPDATE IGNORE `fm` SET `faction_id` = ? WHERE `faction_id` = ?", ['new', 'old']);
    assert.equal(db.scalar_async('SELECT COUNT(*) FROM `fm`'), 2);
    db.close();
});

test('UNIX_TIMESTAMP(expr) handles both 0-arg and 1-arg forms', () => {
    const db = makeDb();
    const row = db.single_async("SELECT UNIX_TIMESTAMP() AS now_ts, UNIX_TIMESTAMP('2026-01-01 00:00:00') AS fixed_ts");
    assert.equal(typeof row.now_ts, 'number');
    assert.equal(row.fixed_ts, 1767225600);
    db.close();
});

test('applySchemaSql is idempotent across restarts with ALTER TABLE and triggers', () => {
    const db = makeDb();
    const schema = `
        CREATE TABLE IF NOT EXISTS \`veh\` (
            \`id\` INTEGER PRIMARY KEY AUTOINCREMENT,
            \`plate\` TEXT NOT NULL,
            \`updated_at\` TEXT DEFAULT CURRENT_TIMESTAMP
        );
        CREATE TRIGGER IF NOT EXISTS \`trg_veh_upd\` AFTER UPDATE ON \`veh\`
        FOR EACH ROW BEGIN
            UPDATE \`veh\` SET \`updated_at\` = datetime('now') WHERE \`id\` = NEW.\`id\`;
        END;
        ALTER TABLE \`veh\` ADD COLUMN \`tyres_burst\` INTEGER NOT NULL DEFAULT 0;
    `;
    db.applySchemaSql(schema);
    // Second application simulates server restart against existing DB
    db.applySchemaSql(schema);
    assert.equal(db.schemaMeta.hasColumn('veh', 'tyres_burst'), true);
    db.close();
});

test('Inline INTERVAL ? DAY and SHOW COLUMNS / TABLES / CREATE TABLE translate cleanly', () => {
    const db = makeDb();
    db.query_async(`
        CREATE TABLE IF NOT EXISTS \`guard_log\` (
            \`id\` INTEGER PRIMARY KEY AUTOINCREMENT,
            \`created_at\` TEXT DEFAULT CURRENT_TIMESTAMP
        )
    `);
    db.update_async("INSERT INTO `guard_log` (`created_at`) VALUES ('2020-01-01 00:00:00'), (datetime('now'))");
    const deleted = db.update_async('DELETE FROM `guard_log` WHERE `created_at` < (NOW() - INTERVAL ? DAY)', [7]);
    assert.equal(deleted, 1);

    const hasCol = db.single_async("SHOW COLUMNS FROM `guard_log` LIKE 'created_at'");
    assert.equal(hasCol.Field, 'created_at');
    const missingCol = db.single_async("SHOW COLUMNS FROM `guard_log` LIKE 'nope'");
    assert.equal(missingCol, null);

    const tbls = db.query_async("SHOW TABLES LIKE 'guard_%'");
    assert.equal(tbls.length, 1);
    assert.equal(tbls[0].name, 'guard_log');

    const ddl = db.single_async('SHOW CREATE TABLE `guard_log`');
    assert.equal(ddl.Table, 'guard_log');
    assert.match(ddl['Create Table'], /CREATE TABLE/i);
    db.close();
});

test('v0.3.0: DATABASE(), JSON_UNQUOTE(), UTC_TIMESTAMP(), CONCAT(), LEFT(), REGEXP()', () => {
    const db = createOxmysqlSqlite(':memory:');
    assert.equal(db.scalar_async('SELECT DATABASE()'), 'main');
    assert.equal(db.scalar_async(`SELECT JSON_UNQUOTE(JSON_EXTRACT('["ABC 123"]', '$[0]'))`), 'ABC 123');
    assert.equal(db.scalar_async(`SELECT JSON_UNQUOTE('"plain"')`), 'plain');
    assert.equal(db.scalar_async(`SELECT JSON_UNQUOTE(NULL)`), null);
    assert.match(db.scalar_async('SELECT UTC_TIMESTAMP()'), /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    assert.equal(db.scalar_async(`SELECT CONCAT(1, "/", COALESCE(NULL, ""))`), '1/');
    assert.equal(db.scalar_async(`SELECT CONCAT('a', NULL)`), null);
    assert.equal(db.scalar_async(`SELECT LEFT('abcdef', 3)`), 'abc');
    assert.equal(db.scalar_async(`SELECT 'foo.mp4' REGEXP '\\\\.(mp4|webm)$'`), 1);
    assert.equal(db.scalar_async(`SELECT 'foo.png' REGEXP '\\\\.(mp4|webm)$'`), 0);
    db.close();
});

test('v0.3.0: information_schema.{TABLES,COLUMNS,STATISTICS,TRIGGERS} & TESchema/VehicleDb workflows', () => {
    const db = createOxmysqlSqlite(':memory:');
    // Initially missing
    assert.equal(
        db.scalar_async('SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', ['te_demo']),
        0
    );

    // Create table via MySQL DDL (with leading comment + inline PRIMARY KEY + AUTO_INCREMENT)
    db.applySchemaSql(`
        -- Leading comment before CREATE TABLE
        CREATE TABLE IF NOT EXISTS te_demo (
            id BIGINT NOT NULL AUTO_INCREMENT PRIMARY KEY,
            name VARCHAR(64) NOT NULL,
            active TINYINT(1) NOT NULL DEFAULT 1,
            updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP ON UPDATE CURRENT_TIMESTAMP
        ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci;
    `);

    assert.equal(
        db.scalar_async('SELECT COUNT(*) FROM information_schema.TABLES WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?', ['te_demo']),
        1
    );

    // Single-table column lookup (TESchema:columns)
    const cols = db.query_async(
        'SELECT COLUMN_NAME AS name, DATA_TYPE AS type FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ?',
        ['te_demo']
    );
    const colNames = cols.map(c => c.name);
    assert.ok(colNames.includes('id'));
    assert.ok(colNames.includes('name'));
    assert.ok(colNames.includes('active'));
    assert.ok(colNames.includes('updated_at'));

    // Multi-table column lookup (te_bridge server/api/vehicles.lua)
    db.query_async(`
        CREATE TABLE owned_vehicles (
            plate VARCHAR(12) PRIMARY KEY,
            owner VARCHAR(64) NOT NULL,
            vehicle LONGTEXT
        )
    `);
    const multiCols = db.query_async(
        'SELECT TABLE_NAME AS t, COLUMN_NAME AS c FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME IN (?, ?)',
        ['te_demo', 'owned_vehicles']
    );
    assert.ok(multiCols.some(r => r.t === 'te_demo' && r.c === 'name'));
    assert.ok(multiCols.some(r => r.t === 'owned_vehicles' && r.c === 'plate'));

    // Multi-action ALTER TABLE ADD COLUMN + ENUM + DECIMAL + AFTER
    db.applySchemaSql(`
        ALTER TABLE te_demo
            ADD COLUMN IF NOT EXISTS note VARCHAR(128) NULL AFTER name,
            ADD COLUMN IF NOT EXISTS kind ENUM('a', 'b') NOT NULL DEFAULT 'a',
            ADD COLUMN IF NOT EXISTS price DECIMAL(10,2) NOT NULL DEFAULT 0.00;
    `);
    assert.equal(
        db.scalar_async('SELECT COUNT(*) FROM information_schema.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = ?', ['te_demo', 'note']),
        1
    );

    // TESchema:ensureIndex + information_schema.STATISTICS
    db.update_async('CREATE INDEX `idx_te_demo_name` ON `te_demo` (`name`)');
    assert.equal(
        db.scalar_async('SELECT COUNT(*) FROM information_schema.STATISTICS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND INDEX_NAME = ?', ['te_demo', 'idx_te_demo_name']),
        1
    );

    // information_schema.TRIGGERS sees auto-generated updated_at trigger
    assert.equal(
        db.scalar_async("SELECT COUNT(*) FROM information_schema.TRIGGERS WHERE TRIGGER_SCHEMA = DATABASE() AND TRIGGER_NAME LIKE 'trg_%'"),
        1
    );

    // VehicleDb.ensureOwnerColumn simulation
    assert.equal(
        db.scalar_async("SELECT COUNT(*) FROM INFORMATION_SCHEMA.COLUMNS WHERE TABLE_SCHEMA = DATABASE() AND TABLE_NAME = ? AND COLUMN_NAME = 'owner'", ['owned_vehicles']),
        1
    );

    db.close();
});

test('v0.3.0: TIMESTAMPDIFF(YEAR, dob, CURDATE()) and UPDATE ... JOIN ... SET', () => {
    const db = createOxmysqlSqlite(':memory:');
    db.query_async('CREATE TABLE people (id INT PRIMARY KEY, dob TEXT)');
    db.insert_async("INSERT INTO people VALUES (1, '2000-01-01')");
    const age = db.scalar_async('SELECT TIMESTAMPDIFF(YEAR, p.dob, CURDATE()) AS age FROM people p WHERE p.id = 1');
    assert.ok(typeof age === 'number' && age >= 20);

    db.query_async('CREATE TABLE seed (k TEXT PRIMARY KEY, adopted INT DEFAULT 0)');
    db.query_async('CREATE TABLE items (k TEXT PRIMARY KEY)');
    db.insert_async("INSERT INTO seed VALUES ('a', 0), ('b', 0)");
    db.insert_async("INSERT INTO items VALUES ('a')");
    db.update_async('UPDATE seed s JOIN items i ON i.`k` = s.`k` SET s.adopted = 1 WHERE s.adopted = 0');
    assert.equal(db.scalar_async("SELECT adopted FROM seed WHERE k = 'a'"), 1);
    assert.equal(db.scalar_async("SELECT adopted FROM seed WHERE k = 'b'"), 0);

    // DELETE ... WHERE ... ORDER BY ... LIMIT ...
    db.query_async('CREATE TABLE drafts (id INTEGER PRIMARY KEY AUTOINCREMENT, owner TEXT, created_at TEXT)');
    db.insert_async("INSERT INTO drafts (owner, created_at) VALUES ('p1', '2026-01-01'), ('p1', '2026-01-02'), ('p2', '2026-01-01')");
    assert.equal(db.update_async("DELETE FROM drafts WHERE owner = ? ORDER BY created_at ASC LIMIT 1", ['p1']), 1);
    assert.equal(db.scalar_async("SELECT COUNT(*) FROM drafts WHERE owner = 'p1'"), 1);
    assert.equal(db.scalar_async("SELECT created_at FROM drafts WHERE owner = 'p1'"), '2026-01-02');
    db.close();
});

test('Sparse 1-indexed Lua nil parameter maps preserve NULL holes without shifting columns', () => {
    const db = makeDb();
    db.query_async(`
        CREATE TABLE IF NOT EXISTS \`pieces\` (
            \`id\` INTEGER PRIMARY KEY AUTOINCREMENT,
            \`piece\` TEXT NOT NULL,
            \`faction_id\` TEXT NULL,
            \`owner_char\` INTEGER NULL CHECK (\`owner_char\` >= 0),
            \`x\` REAL NOT NULL,
            \`y\` REAL NOT NULL,
            \`z\` REAL NOT NULL,
            \`code\` TEXT NULL,
            \`data\` TEXT NULL
        )
    `);

    // Middle nil hole (faction_id = nil) must NOT shift negative x into owner_char CHECK >= 0
    const id = db.insert_async(
        'INSERT INTO `pieces` (`piece`, `faction_id`, `owner_char`, `x`, `y`, `z`) VALUES (?, ?, ?, ?, ?, ?)',
        { '1': 'wall', '3': 1, '4': -1450.5, '5': -1320.2, '6': 4.1 }
    );
    const inserted = db.single_async('SELECT * FROM `pieces` WHERE `id` = ?', [id]);
    assert.equal(inserted.piece, 'wall');
    assert.strictEqual(inserted.faction_id, null);
    assert.equal(inserted.owner_char, 1);
    assert.equal(inserted.x, -1450.5);
    assert.equal(inserted.y, -1320.2);
    assert.equal(inserted.z, 4.1);

    // Multiple nil holes (code = nil, faction_id = nil)
    db.update_async(
        'UPDATE `pieces` SET `piece` = ?, `owner_char` = ?, `code` = ?, `data` = ?, `faction_id` = ? WHERE `id` = ?',
        { '1': 'door', '2': 2, '4': '{"tier":1}', '6': id }
    );
    const updated = db.single_async('SELECT * FROM `pieces` WHERE `id` = ?', [id]);
    assert.equal(updated.piece, 'door');
    assert.equal(updated.owner_char, 2);
    assert.strictEqual(updated.code, null);
    assert.equal(updated.data, '{"tier":1}');
    assert.strictEqual(updated.faction_id, null);

    // Leading and trailing nil holes
    const leadId = db.insert_async(
        'INSERT INTO `pieces` (`piece`, `faction_id`, `owner_char`, `x`, `y`, `z`, `code`, `data`) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        { '1': 'box', '3': 7, '4': 1.0, '5': 2.0, '6': 3.0 }
    );
    const leadRow = db.single_async('SELECT * FROM `pieces` WHERE `id` = ?', [leadId]);
    assert.strictEqual(leadRow.faction_id, null);
    assert.equal(leadRow.owner_char, 7);
    assert.strictEqual(leadRow.code, null);
    assert.strictEqual(leadRow.data, null);

    // Leading nil via bindParams helper directly
    db.query_async('CREATE TABLE IF NOT EXISTS `lead_t` (`a` TEXT NULL, `b` TEXT NULL, `c` TEXT NULL)');
    db.insert_async('INSERT INTO `lead_t` (`a`, `b`, `c`) VALUES (?, ?, ?)', { '2': 'val2', '3': 'val3' });
    const lr = db.single_async('SELECT * FROM `lead_t` LIMIT 1');
    assert.strictEqual(lr.a, null);
    assert.equal(lr.b, 'val2');
    assert.equal(lr.c, 'val3');

    // bs_inventory_items durability = nil must NOT shift JSON metadata into durability
    db.query_async('CREATE TABLE IF NOT EXISTS `inv_t` (`id` INTEGER PRIMARY KEY AUTOINCREMENT, `item` TEXT, `durability` REAL NULL, `metadata` TEXT NULL)');
    const invRowId = db.insert_async(
        'INSERT INTO `inv_t` (`item`, `durability`, `metadata`) VALUES (?, ?, ?)',
        { '1': 'pump_shotgun', '3': '{"serial":"TEST"}' }
    );
    const invRow = db.single_async('SELECT * FROM `inv_t` WHERE `id` = ?', [invRowId]);
    assert.strictEqual(invRow.durability, null);
    assert.equal(invRow.metadata, '{"serial":"TEST"}');

    db.close();
});
