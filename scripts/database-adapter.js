"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");

// Shared SQL uses positional ? parameters and standard quoting. Use a native
// { sqlite, postgres } pair for dialect-specific syntax or question-mark operators.
const sharedSqlTokens = /'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\r\n]*|\/\*[\s\S]*?\*\/|\?/g;

function postgresSql(sql, params) {
  let count = 0;
  const converted = sql.replace(sharedSqlTokens, (token) => token === "?" ? `$${++count}` : token);
  if (count !== params.length) {
    throw new TypeError(`Expected ${count} SQL parameters, received ${params.length}`);
  }
  return converted;
}

function queryMethods(dialect, execute) {
  async function query(method, sql, params) {
    if (!Array.isArray(params)) throw new TypeError("SQL parameters must be an array");
    let statement = sql?.[dialect];
    if (typeof sql === "string") statement = dialect === "postgres" ? postgresSql(sql, params) : sql;
    if (typeof statement !== "string") throw new TypeError(`Missing ${dialect} SQL statement`);
    return execute(method, statement, params);
  }

  return {
    dialect,
    get: (sql, params = []) => query("get", sql, params),
    all: (sql, params = []) => query("all", sql, params),
    run: (sql, params = []) => query("run", sql, params)
  };
}

function createAdapter(dialect, query, withAccess, withTransaction) {
  const scope = new AsyncLocalStorage();
  function requireRootScope() {
    if (scope.getStore()) throw new Error("Use the scoped database inside a transaction");
  }

  return {
    ...queryMethods(dialect, (method, sql, params) => {
      requireRootScope();
      return withAccess(() => query(method, sql, params));
    }),
    async transaction(callback) {
      requireRootScope();
      return withAccess(() => withTransaction(async (execute) => {
        const transactionScope = { active: true };
        const transaction = queryMethods(dialect, (method, sql, params) => {
          if (!transactionScope.active || scope.getStore() !== transactionScope) {
            throw new Error("Scoped database must be used inside its active transaction");
          }
          return execute(method, sql, params);
        });
        try {
          return await scope.run(transactionScope, () => callback(transaction));
        } finally {
          transactionScope.active = false;
        }
      }));
    }
  };
}

// Wrap each SQLite connection once. All root operations wait for the active
// transaction, since this synchronous driver uses one underlying connection.
function createSqliteAdapter(database) {
  let pending = Promise.resolve();
  let connectionFailure;
  function serialize(operation) {
    const result = pending.then(() => {
      if (connectionFailure) throw connectionFailure;
      return operation();
    });
    pending = result.then(() => undefined, () => undefined);
    return result;
  }

  function query(method, sql, params) {
    const result = database.prepare(sql)[method](...params);
    return method === "run" ? { changes: result.changes } : result;
  }

  return createAdapter("sqlite", query, serialize, async (callback) => {
    database.exec("BEGIN IMMEDIATE");
    try {
      const result = await callback(query);
      database.exec("COMMIT");
      return result;
    } catch (error) {
      if (database.inTransaction) {
        try {
          database.exec("ROLLBACK");
        } catch (rollbackError) {
          const transactionFailure = new AggregateError([error, rollbackError], "SQLite transaction rollback failed");
          // The failed transaction may still be open. Block even callers already queued.
          connectionFailure = new Error("SQLite connection is unusable after failed rollback", { cause: transactionFailure });
          throw transactionFailure;
        }
      }
      throw error;
    }
  });
}

function createPostgresAdapter(pool) {
  async function query(connection, method, sql, params) {
    const result = await connection.query(sql, params);
    if (method === "run") return { changes: result.rowCount ?? 0 };
    return method === "get" ? result.rows[0] : result.rows;
  }

  return createAdapter("postgres", query.bind(null, pool), (operation) => operation(), async (callback) => {
    const client = await pool.connect();
    let releaseError;
    try {
      try {
        await client.query("BEGIN");
      } catch (error) {
        releaseError = error;
        throw error;
      }

      let result;
      let commit;
      try {
        result = await callback(query.bind(null, client));
        commit = await client.query("COMMIT");
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch (rollbackError) {
          releaseError = rollbackError;
          throw new AggregateError([error, rollbackError], "PostgreSQL transaction rollback failed");
        }
        throw error;
      }
      if (commit.command === "ROLLBACK") throw new Error("PostgreSQL transaction was rolled back");
      return result;
    } finally {
      client.release(releaseError);
    }
  });
}

module.exports = { createSqliteAdapter, createPostgresAdapter };
