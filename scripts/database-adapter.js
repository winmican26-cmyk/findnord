"use strict";

const { AsyncLocalStorage } = require("node:async_hooks");
const sqliteAdapters = new WeakMap();

// Shared SQL uses positional ? parameters and standard quoting. Use a native
// { sqlite, postgres } pair for dialect-specific syntax or question-mark operators.
const sharedSqlTokens = /'(?:''|[^'])*'|"(?:""|[^"])*"|--[^\r\n]*|\/\*[\s\S]*?\*\/|\?/g;

function postgresSql(sql, params) {
  if (!Array.isArray(params)) {
    const values = [];
    const converted = sql.replace(/@([A-Za-z_][A-Za-z0-9_]*)/g, (token, key) => {
      if (!Object.prototype.hasOwnProperty.call(params, key)) throw new TypeError(`Missing SQL parameter ${key}`);
      let index = values.indexOf(key);
      if (index < 0) {
        values.push(key);
        index = values.length - 1;
      }
      return `$${index + 1}`;
    });
    if (!values.length) throw new TypeError("Named SQL parameters are required for object parameters");
    return { sql: converted, params: values.map((key) => params[key]) };
  }
  let count = 0;
  let converted = sql.replace(sharedSqlTokens, (token) => token === "?" ? `$${++count}` : token);
  if (count !== params.length) {
    throw new TypeError(`Expected ${count} SQL parameters, received ${params.length}`);
  }
  if (/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i.test(converted)) {
    converted = converted.replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/i, "INSERT INTO").replace(/;\s*$/, "") + " ON CONFLICT DO NOTHING";
  }
  return { sql: converted, params };
}

function queryMethods(dialect, execute) {
  async function query(method, sql, params) {
    if (!Array.isArray(params) && (!params || typeof params !== "object" || Array.isArray(params))) {
      throw new TypeError("SQL parameters must be an array or named-parameter object");
    }
    let statement = sql?.[dialect];
    let values = params;
    if (typeof sql === "string" && dialect === "postgres") {
      const converted = postgresSql(sql, params);
      statement = converted.sql;
      values = converted.params;
    } else if (typeof sql === "string") {
      statement = sql;
    }
    if (typeof statement !== "string") throw new TypeError(`Missing ${dialect} SQL statement`);
    return execute(method, statement, values);
  }

  return {
    dialect,
    get: (sql, params = []) => query("get", sql, params),
    all: (sql, params = []) => query("all", sql, params),
    run: (sql, params = []) => query("run", sql, params),
    prepare(sql) {
      const bind = (params) => params.length === 1 && params[0] && typeof params[0] === "object" && !Array.isArray(params[0])
        ? params[0]
        : params;
      return {
        get: (...params) => query("get", sql, bind(params)),
        all: (...params) => query("all", sql, bind(params)),
        run: (...params) => query("run", sql, bind(params))
      };
    }
  };
}

function createAdapter(dialect, query, withAccess, withTransaction) {
  const scope = new AsyncLocalStorage();
  function execute(method, sql, params) {
    const transactionScope = scope.getStore();
    if (transactionScope) throw new Error("Use the scoped database inside a transaction");
    return withAccess(() => query(method, sql, params));
  }

  const adapter = {
    ...queryMethods(dialect, execute),
    async transaction(callback) {
      return withAccess(() => withTransaction(async (execute) => {
        const transactionScope = { active: true };
        transactionScope.execute = execute;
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
  return adapter;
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
    const statement = database.prepare(sql);
    const result = Array.isArray(params) ? statement[method](...params) : statement[method](params);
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

function asDatabase(database) {
  if (database?.dialect) return database;
  if (!database || typeof database.prepare !== "function") throw new TypeError("A database adapter is required");
  if (!sqliteAdapters.has(database)) sqliteAdapters.set(database, createSqliteAdapter(database));
  return sqliteAdapters.get(database);
}

module.exports = { createSqliteAdapter, createPostgresAdapter, asDatabase };
