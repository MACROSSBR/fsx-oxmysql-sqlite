fx_version 'cerulean'
game 'gta5'
node_version '22'
-- Omit `server_only 'yes'` (matches overextended/oxmysql) so client-bearing
-- resources declaring `dependency 'oxmysql'` pass client dependency resolution.
-- Only `server_script` is declared, so no client code or DB files are shipped.

name 'fsx_oxmysql_sqlite'
author 'FSX Community Bridge'
description 'Drop-in oxmysql-compatible SQLite driver with deterministic MySQL-to-SQLite dialect translation (zero MySQL server required)'
version '0.3.0'

-- Impersonates oxmysql so resources declaring dependency 'oxmysql' and calling
-- exports.oxmysql:* or @oxmysql/lib/MySQL.lua run unchanged on SQLite.
provide 'oxmysql'

server_script 'server/index.js'

files {
    'lib/MySQL.lua',
}
