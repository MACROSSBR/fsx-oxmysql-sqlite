-- SPDX-License-Identifier: Apache-2.0
-- @oxmysql/lib/MySQL.lua drop-in shim backed by fsx_oxmysql_sqlite.
-- Supports both callback style (MySQL.query(sql, params, cb)) and
-- coroutine-blocking .await style (MySQL.query.await(sql, params)).

local ox = exports.oxmysql

local function makeMethod(asyncName, syncName)
    local fn = function(query, parameters, cb)
        if type(parameters) == 'function' then
            cb = parameters
            parameters = nil
        end
        if cb then
            ox[syncName](ox, query, parameters or {}, cb)
        else
            return ox[asyncName](ox, query, parameters or {})
        end
    end
    return setmetatable({
        await = function(query, parameters)
            return ox[asyncName](ox, query, parameters or {})
        end,
    }, {
        __call = function(_, query, parameters, cb)
            return fn(query, parameters, cb)
        end,
    })
end

MySQL = MySQL or {}
MySQL.query       = makeMethod('query_async', 'query')
MySQL.single      = makeMethod('single_async', 'single')
MySQL.scalar      = makeMethod('scalar_async', 'scalar')
MySQL.insert      = makeMethod('insert_async', 'insert')
MySQL.update      = makeMethod('update_async', 'update')
MySQL.prepare     = makeMethod('prepare_async', 'prepare')
MySQL.rawExecute  = makeMethod('rawExecute_async', 'rawExecute')
MySQL.transaction = makeMethod('transaction_async', 'transaction')

-- Legacy aliases used by older resources
MySQL.Async = {
    fetchAll     = MySQL.query,
    fetchSingle  = MySQL.single,
    fetchScalar  = MySQL.scalar,
    insert       = MySQL.insert,
    execute      = MySQL.update,
    transaction  = MySQL.transaction,
}
MySQL.Sync = {
    fetchAll     = MySQL.query.await,
    fetchSingle  = MySQL.single.await,
    fetchScalar  = MySQL.scalar.await,
    insert       = MySQL.insert.await,
    execute      = MySQL.update.await,
    transaction  = MySQL.transaction.await,
}

MySQL.ready = setmetatable({
    await = function()
        return true
    end,
}, {
    __call = function(_, cb)
        if type(cb) == 'function' then
            CreateThread(cb)
        end
    end,
})
