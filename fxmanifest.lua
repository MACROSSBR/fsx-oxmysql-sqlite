fx_version 'cerulean'
game 'gta5'
node_version '22'
server_only 'yes'

name 'fsx_oxmysql_sqlite'
author 'FSX Community Bridge'
description 'Drop-in oxmysql-compatible SQLite driver with deterministic MySQL-to-SQLite dialect translation (zero MySQL server required)'
version '0.1.0'

-- Impersonates oxmysql so resources declaring dependency 'oxmysql' and calling
-- exports.oxmysql:* or @oxmysql/lib/MySQL.lua run unchanged on SQLite.
provide 'oxmysql'

server_script 'server/index.js'

files {
    'lib/MySQL.lua',
}
