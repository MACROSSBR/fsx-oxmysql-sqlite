# `fsx-oxmysql-sqlite`

Drop-in `oxmysql` replacement for **FiveM FXServer** powered by **SQLite** (`node:sqlite` built into Node 22.13+/26 — zero MySQL/MariaDB server and zero native addons required).

Built for the **[FSX Framework (`fsx-framework/fsx-core`)](https://github.com/fsx-framework/fsx-core)** ecosystem ([organization](https://github.com/fsx-framework)), and used as the database layer of **[`MACROSSBR/fsx-bs19-bridge`](https://github.com/MACROSSBR/fsx-bs19-bridge)** — the community integrator running **[BS19 / BeyondSurvival (`Arcainex/bs19`)](https://github.com/Arcainex/bs19)** on top of FSX without MySQL.

## Why This Exists
FSX (`fsx-core`) runs an embedded Rust/SQLite backend instead of MySQL/MariaDB. Many existing FiveM scripts expect `exports.oxmysql` or `@oxmysql/lib/MySQL.lua` and emit MySQL/MariaDB-specific syntax (`INSERT ... ON DUPLICATE KEY UPDATE`, `TINYINT(1)` booleans, `ON UPDATE CURRENT_TIMESTAMP`, `NOW()`, `TIMESTAMPDIFF()`, `FIELD()`, etc.).

`fsx-oxmysql-sqlite` lets those resources run **100% on SQLite** with **zero external DB server**.

## Features (14 MySQL/MariaDB → SQLite Compatibility Rules)
1. **Drop-in `provide 'oxmysql'`** (`fxmanifest.lua` targets `node_version '22'`, `server_only 'yes'`).
2. **Full `exports.oxmysql` & `@oxmysql/lib/MySQL.lua` API** (`query`, `single`, `scalar`, `insert`, `update`, `execute`, `prepare`, `rawExecute`, `transaction`, `store`, `ready` + all `*_async`, `.await`, `MySQL.Async`, `MySQL.Sync`).
3. **DDL cleanup:** strips `ENGINE=InnoDB`, `DEFAULT CHARSET`, `COLLATE`, `COMMENT`.
4. **Key/Type normalization:** converts `INT/BIGINT UNSIGNED AUTO_INCREMENT` → `INTEGER PRIMARY KEY AUTOINCREMENT` / `CHECK(col >= 0)` and `ENUM(...)` → `TEXT CHECK(col IN (...))`.
5. **Schema-driven `TINYINT(1)` ↔ boolean coercion** (`bool-columns.json` + runtime DDL detection).
6. **`INSERT ... ON DUPLICATE KEY UPDATE col = VALUES(col)`** → `ON CONFLICT(<pk_or_unique>) DO UPDATE SET col = excluded.col` via live `PRAGMA table_info` / `PRAGMA index_list` introspection.
7. **Auto-generated `AFTER UPDATE` triggers** for `ON UPDATE CURRENT_TIMESTAMP`.
8. **Function translation & UDFs:** `NOW()`, `CURDATE()`, `UNIX_TIMESTAMP()` / `UNIX_TIMESTAMP(expr)`, `GREATEST()`, `LEAST()`, `IF()`, `RAND()`, `CHAR_LENGTH()`, `TIMESTAMPDIFF()`, `DATE_ADD()`, `DATE_SUB()`, and UDF `FIELD()`.
9. **Native SQLite `JSON1` support** for `JSON_EXTRACT`.
10. **Idempotent `ALTER TABLE ADD COLUMN [IF NOT EXISTS] ... AFTER <col>`** and safe `MODIFY/CHANGE COLUMN` skip.
11. **Full parameter binder:** positional `?`, named `@name` / `:name`, and `IN (?)` array expansion (including empty arrays).
12. **Atomic transactions** via `BEGIN IMMEDIATE` + nested `SAVEPOINT`.
13. **`INSERT IGNORE` / `UPDATE IGNORE`** → `INSERT OR IGNORE` / `UPDATE OR IGNORE`.
14. **Unnamed MySQL `KEY(col)` / `INDEX(col)`** → `CREATE INDEX IF NOT EXISTS`.

## Installation (`server.cfg`)
Copy this folder to `resources/oxmysql/` and add to `server.cfg` before dependent resources:

```cfg
set fsx_bs19_sqlite_path "data/bs19.sqlite3"
set fsx_bs19_schema_path "data/bs19-sqlite-schema.sql"
set fsx_bs19_bool_columns_path "data/bool-columns.json"
set fsx_bs19_slow_query_ms "250"

ensure oxmysql
```

> **Note:** Check that your FXServer artifact bundles Node >= 22.13 for unflagged `node:sqlite`.

## Running Tests
```bash
node --test tests/*.test.mjs
```

## Related Projects
- **[FSX Framework (`fsx-framework/fsx-core`)](https://github.com/fsx-framework/fsx-core)** — Rust-powered FiveM core
- **[BS19 / BeyondSurvival (`Arcainex/bs19`)](https://github.com/Arcainex/bs19)** — Standalone zombie survival RPG framework
- **[`MACROSSBR/fsx-bs19-bridge`](https://github.com/MACROSSBR/fsx-bs19-bridge)** — Integrator bridging BS19 onto FSX

## License
[Apache-2.0](LICENSE)
