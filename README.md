# `fsx-oxmysql-sqlite`

Drop-in `oxmysql` replacement for **FiveM FXServer** powered by **SQLite** (`node:sqlite` built into Node 22.13+/26 — zero MySQL/MariaDB server and zero native addons required).

Built for the **[FSX Framework (`fsx-framework/fsx-core`)](https://github.com/fsx-framework/fsx-core)** ecosystem ([organization](https://github.com/fsx-framework)), and used as the database layer of **[`MACROSSBR/fsx-bs19-bridge`](https://github.com/MACROSSBR/fsx-bs19-bridge)** — the community integrator running **[BS19 / BeyondSurvival (`Arcainex/bs19`)](https://github.com/Arcainex/bs19)** on top of FSX without MySQL.

## Why This Exists
FSX (`fsx-core`) runs an embedded Rust/SQLite backend instead of MySQL/MariaDB. Many existing FiveM scripts expect `exports.oxmysql` or `@oxmysql/lib/MySQL.lua` and emit MySQL/MariaDB-specific syntax (`INSERT ... ON DUPLICATE KEY UPDATE`, `TINYINT(1)` booleans, `ON UPDATE CURRENT_TIMESTAMP`, `NOW()`, `TIMESTAMPDIFF()`, `FIELD()`, etc.).

`fsx-oxmysql-sqlite` lets those resources run **100% on SQLite** with **zero external DB server**.

## Features (15 MySQL/MariaDB → SQLite Compatibility Rules)
1. **Drop-in `provide 'oxmysql'`** (`fxmanifest.lua` targets `node_version '22'`; omits `server_only 'yes'` like `overextended/oxmysql` so client-bearing dependents resolve cleanly without shipping any client code or DB files).
2. **Full `exports.oxmysql` & `@oxmysql/lib/MySQL.lua` API** (`query`, `single`, `scalar`, `insert`, `update`, `execute`, `prepare`, `rawExecute`, `transaction`, `store`, `ready` + all `*_async`, `.await`, `MySQL.Async`, `MySQL.Sync`).
3. **DDL cleanup:** strips `ENGINE=InnoDB`, `DEFAULT CHARSET`, `COLLATE`, `COMMENT`.
4. **Key/Type normalization:** converts `INT/BIGINT UNSIGNED AUTO_INCREMENT` → `INTEGER PRIMARY KEY AUTOINCREMENT` / `CHECK(col >= 0)` and `ENUM(...)` → `TEXT CHECK(col IN (...))`.
5. **Schema-driven `TINYINT(1)` ↔ boolean coercion** (`bool-columns.json` + runtime DDL detection).
6. **`INSERT ... ON DUPLICATE KEY UPDATE col = VALUES(col)`** → `ON CONFLICT(<pk_or_unique>) DO UPDATE SET col = excluded.col` via live `PRAGMA table_info` / `PRAGMA index_list` introspection.
7. **Auto-generated `AFTER UPDATE` triggers** for `ON UPDATE CURRENT_TIMESTAMP`.
8. **Function translation & UDFs:** `NOW()`, `CURDATE()`, `UNIX_TIMESTAMP()` / `UNIX_TIMESTAMP(expr)`, `GREATEST()`, `LEAST()`, `IF()`, `RAND()`, `CHAR_LENGTH()`, `TIMESTAMPDIFF()`, `DATE_ADD()`, `DATE_SUB()`, inline `expr +/- INTERVAL n UNIT` (including `?` params), and UDF `FIELD()`.
9. **Native SQLite `JSON1` support** for `JSON_EXTRACT`.
10. **Idempotent `ALTER TABLE ADD COLUMN [IF NOT EXISTS] ... AFTER <col>`**, safe `MODIFY/CHANGE COLUMN` skip, and idempotent `applySchemaSql` (safe across server restarts on existing SQLite DBs).
11. **Full parameter binder:** positional `?`, named `@name` / `:name`, `IN (?)` array expansion (including empty arrays), and sparse 1-indexed Lua `nil` hole preservation (matching `overextended/oxmysql` so `{ a, nil, c }` never shifts positional columns).
12. **Atomic transactions** via `BEGIN IMMEDIATE` + nested `SAVEPOINT`.
13. **`INSERT IGNORE` / `UPDATE IGNORE`** → `INSERT OR IGNORE` / `UPDATE OR IGNORE`.
14. **Unnamed MySQL `KEY(col)` / `INDEX(col)`** → `CREATE INDEX IF NOT EXISTS`.
15. **MySQL introspection:** `SHOW COLUMNS FROM ... [LIKE ...]`, `SHOW TABLES [LIKE ...]`, and `SHOW CREATE TABLE ...` rewritten to `pragma_table_info` / `sqlite_master`.

## Installation (`server.cfg`)
Copy this folder to `resources/oxmysql/` and add to `server.cfg` before dependent resources:

```cfg
set fsx_bs19_sqlite_path "data/bs19.sqlite3"
set fsx_bs19_schema_path "data/bs19-sqlite-schema.sql"
set fsx_bs19_bool_columns_path "data/bool-columns.json"
set fsx_bs19_slow_query_ms "250"

ensure oxmysql
```

> **Note (Verified Live on FXServer Node `22.23.4`):**
> - FXServer bundles `node:sqlite` natively in `libnode22.dll` (emits Node 22's standard `ExperimentalWarning: SQLite is an experimental feature`).
> - FXServer's `c-scripting-node` enforces Node 22's `--permission` model backed by CitizenFX's resource VFS. Paths **outside** `resources/oxmysql/` (e.g. `server-data/data/`) are denied with `ERR_ACCESS_DENIED` (`--allow-fs-read` / `--allow-fs-write`). Keep `bs19.sqlite3`, `bs19-sqlite-schema.sql`, and `bool-columns.json` inside `resources/oxmysql/data/` using relative resource-scoped ConVars; static `.sql`/`.json` files are loaded via FiveM's native `LoadResourceFile`.
> - FXServer's Node 22 loader resolves relative `require('./...')` against the **resource root** instead of `server/`; `server/index.js` and `server/binder.js` handle this via a `requireLocal` fallback.

## Running Tests
```bash
node --test tests/*.test.mjs
```

## Changelog — v0.3.0
- Added `information_schema.{TABLES,COLUMNS,STATISTICS,TRIGGERS}` emulation backed by `sqlite_master` and SQLite `pragma_*` table-valued functions (unblocks `TESchema`, `VehicleDb`, and `te_bridge` introspection).
- Added compatibility UDFs: `DATABASE()`, `JSON_UNQUOTE()`, `UTC_TIMESTAMP()`, `CONCAT()`, `LEFT()`, and `REGEXP()`.
- Added `TIMESTAMPDIFF(YEAR, ...)`, `JSON_SET(...)` lowering, MySQL double-quoted literal normalization (`""`, `"/"`), simple `UPDATE t1 a JOIN t2 b ON ... SET ...` rewriting, and `DELETE ... ORDER BY ... LIMIT ...` rewriting.
- Fixed `applySchemaSql` to run `translateSql` on all DDL/DML statements (not only `ALTER TABLE`), fixed `translateSql` to strip leading SQL comments before verb dispatch, added inline `PRIMARY KEY` handling alongside `AUTO_INCREMENT`, and added multi-action comma-separated `ALTER TABLE` support.
- Expanded automated test suite to **18/18 PASS**.

## Changelog — v0.2.0
- Removed `server_only 'yes'` from `fxmanifest.lua` (matching `overextended/oxmysql`) so client-bearing resources declaring `dependency 'oxmysql'` resolve cleanly without shipping client code or DB files.
- Fixed sparse 1-indexed Lua `nil` parameter hole preservation in `server/binder.js` (`normalizeParams`), preventing silent column shifts on queries with optional `nil` values (such as `bs_build_pieces` placement `CHECK constraint failed: owner_char`, `bs_inventory_items` durability/metadata, and `bs_guard_log`).
- Expanded automated test suite to **15/15 PASS**.

## Related Projects
- **[FSX Framework (`fsx-framework/fsx-core`)](https://github.com/fsx-framework/fsx-core)** — Rust-powered FiveM core
- **[BS19 / BeyondSurvival (`Arcainex/bs19`)](https://github.com/Arcainex/bs19)** — Standalone zombie survival RPG framework
- **[`MACROSSBR/fsx-bs19-bridge`](https://github.com/MACROSSBR/fsx-bs19-bridge)** — Integrator bridging BS19 onto FSX

## License
[Apache-2.0](LICENSE)
