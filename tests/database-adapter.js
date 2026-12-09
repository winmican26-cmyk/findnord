"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const Database = require("better-sqlite3");
const { createSqliteAdapter, createPostgresAdapter } = require("../scripts/database-adapter");

function fakePostgres(responses = {}) {
  const calls = [];
  async function record(source, sql, params) {
    calls.push([source, sql, params]);
    const response = responses[sql];
    if (response instanceof Error) throw response;
    return response ?? { rows: [], rowCount: null };
  }
  const client = {
    query: (sql, params) => record("client", sql, params),
    release: (error) => calls.push(["release", error])
  };
  const pool = {
    query: (sql, params) => record("pool", sql, params),
    async connect() { return client; }
  };
  return { db: createPostgresAdapter(pool), calls };
}

test("SQLite returns rows, undefined for a missing row, and changes for a write", async (t) => {
  const connection = new Database(":memory:");
  t.after(() => connection.close());
  connection.exec("CREATE TABLE fixture (id INTEGER PRIMARY KEY, label TEXT NOT NULL)");
  const db = createSqliteAdapter(connection);
  assert.equal(db.dialect, "sqlite");
  assert.equal(await db.get("SELECT * FROM fixture WHERE id = ?", [1]), undefined);
  assert.deepEqual(await db.run("INSERT INTO fixture VALUES (?, ?)", [1, "one"]), { changes: 1 });
  assert.deepEqual(await db.all("SELECT * FROM fixture"), [{ id: 1, label: "one" }]);
  assert.deepEqual(await db.get({ sqlite: "SELECT label FROM fixture WHERE id = ?", postgres: "unused" }, [1]), { label: "one" });
  assert.deepEqual(await db.run("DELETE FROM fixture WHERE id = ?", [99]), { changes: 0 });
});

test("SQLite rolls back failed transactions and makes independent callers wait", async (t) => {
  const connection = new Database(":memory:");
  t.after(() => connection.close());
  connection.exec("CREATE TABLE fixture (id INTEGER PRIMARY KEY)");
  const db = createSqliteAdapter(connection);
  const entered = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const failure = new Error("fixture failure");
  const operation = db.transaction(async (tx) => {
    await tx.run("INSERT INTO fixture VALUES (?)", [1]);
    entered.resolve(tx);
    await unblock.promise;
    await assert.rejects(db.get("SELECT 1"), /scoped database/);
    await assert.rejects(db.transaction(() => {}), /scoped database/);
    throw failure;
  });
  const tx = await entered.promise;
  try {
    await assert.rejects(tx.get("SELECT 1"), /active transaction/);
  } finally {
    unblock.resolve();
  }
  const outsideRead = db.all("SELECT * FROM fixture");
  await assert.rejects(operation, (error) => error === failure);
  assert.deepEqual(await outsideRead, []);
  await assert.rejects(tx.get("SELECT 1"), /active transaction/);
  assert.equal(await db.transaction(async (scopedDb) => {
    await scopedDb.run("INSERT INTO fixture VALUES (?)", [2]);
    return "committed";
  }), "committed");
  assert.deepEqual(await db.all("SELECT * FROM fixture"), [{ id: 2 }]);
});

test("SQLite rejects queued and future operations after rollback fails", async (t) => {
  const connection = new Database(":memory:");
  t.after(() => connection.close());
  connection.exec("CREATE TABLE fixture (id INTEGER PRIMARY KEY)");
  const injectedFailure = new Error("forced rollback failure");
  const db = createSqliteAdapter({
    prepare: connection.prepare.bind(connection),
    get inTransaction() { return connection.inTransaction; },
    exec(sql) {
      if (sql === "ROLLBACK") throw injectedFailure;
      return connection.exec(sql);
    }
  });

  const entered = Promise.withResolvers();
  const unblock = Promise.withResolvers();
  const transactionFailure = new Error("fixture failure");
  const operation = db.transaction(async (tx) => {
    await tx.run("INSERT INTO fixture VALUES (?)", [1]);
    entered.resolve();
    await unblock.promise;
    throw transactionFailure;
  });
  await entered.promise;
  const checks = Promise.all([
    assert.rejects(operation, (error) => {
      assert(error instanceof AggregateError);
      assert.deepEqual(error.errors, [transactionFailure, injectedFailure]);
      return true;
    }),
    assert.rejects(db.all("SELECT * FROM fixture"), /SQLite connection is unusable/),
    assert.rejects(db.run("INSERT INTO fixture VALUES (?)", [2]), /SQLite connection is unusable/)
  ]);
  unblock.resolve();
  await checks;
  await assert.rejects(db.transaction(() => assert.fail("callback ran")), /SQLite connection is unusable/);
  assert.deepEqual(connection.prepare("SELECT id FROM fixture").all(), [{ id: 1 }]);
  connection.exec("ROLLBACK");
  assert.deepEqual(connection.prepare("SELECT id FROM fixture").all(), []);
  await assert.rejects(db.get("SELECT 1"), /SQLite connection is unusable/);
});

test("PostgreSQL parameterizes shared SQL while preserving literals, comments and explicit variants", async () => {
  const shared = `SELECT '?' AS "?", 'it''s?' AS text /* ? */ WHERE value = ? -- ?\n AND name = ?`;
  const expected = `SELECT '?' AS "?", 'it''s?' AS text /* ? */ WHERE value = $1 -- ?\n AND name = $2`;
  const variant = { sqlite: "SELECT ?", postgres: "SELECT jsonb_field ? $1" };
  const { db, calls } = fakePostgres({
    [expected]: { rows: [{ value: 7 }], rowCount: 1 },
    [variant.postgres]: { rows: [{ present: true }], rowCount: 1 },
    "UPDATE fixture SET value = $1": { rows: [], rowCount: 2 }
  });
  assert.equal(db.dialect, "postgres");
  assert.deepEqual(await db.get(shared, [7, "example"]), { value: 7 });
  assert.deepEqual(await db.all(variant, ["key"]), [{ present: true }]);
  assert.deepEqual(await db.run("UPDATE fixture SET value = ?", ["safe"]), { changes: 2 });
  assert.equal(await db.get("SELECT 1 WHERE FALSE"), undefined);
  assert.deepEqual(calls, [
    ["pool", expected, [7, "example"]],
    ["pool", variant.postgres, ["key"]],
    ["pool", "UPDATE fixture SET value = $1", ["safe"]],
    ["pool", "SELECT 1 WHERE FALSE", []]
  ]);
  await assert.rejects(db.get("SELECT ?", []), /Expected 1 SQL parameters/);
  await assert.rejects(db.get("SELECT ?", { value: 1 }), /parameters must be an array/);
  assert.equal(calls.length, 4);
});

test("PostgreSQL transactions share a single client and release it after commit or rollback", async () => {
  const { db, calls } = fakePostgres({ "SELECT $1": { rows: [{ value: 8 }], rowCount: 1 } });
  let transaction;
  assert.deepEqual(await db.transaction(async (tx) => {
    transaction = tx;
    await assert.rejects(db.get("SELECT 1"), /scoped database/);
    return tx.get("SELECT ?", [8]);
  }), { value: 8 });
  await assert.rejects(transaction.get("SELECT 1"), /active transaction/);
  const failure = new Error("fixture failure");
  await assert.rejects(db.transaction(async (tx) => {
    await tx.run("DELETE FROM fixture");
    throw failure;
  }), (error) => error === failure);
  assert.deepEqual(calls, [
    ["client", "BEGIN", undefined],
    ["client", "SELECT $1", [8]],
    ["client", "COMMIT", undefined],
    ["release", undefined],
    ["client", "BEGIN", undefined],
    ["client", "DELETE FROM fixture", []],
    ["client", "ROLLBACK", undefined],
    ["release", undefined]
  ]);
});

test("PostgreSQL discards a client when rollback fails and detects an aborted commit", async () => {
  const rollbackFailure = new Error("connection failed");
  const callbackFailure = new Error("write failed");
  const { db, calls } = fakePostgres({ ROLLBACK: rollbackFailure });
  await assert.rejects(db.transaction(() => { throw callbackFailure; }), (error) => {
    assert(error instanceof AggregateError);
    assert.deepEqual(error.errors, [callbackFailure, rollbackFailure]);
    return true;
  });
  assert.deepEqual(calls.at(-1), ["release", rollbackFailure]);
  const aborted = fakePostgres({ COMMIT: { command: "ROLLBACK" } });
  await assert.rejects(aborted.db.transaction(() => "uncommitted"), /transaction was rolled back/);
  assert.deepEqual(aborted.calls.at(-1), ["release", undefined]);
});


test("PostgreSQL discards the client when BEGIN fails without running the callback", async () => {
  const failure = new Error("connection failed");
  const { db, calls } = fakePostgres({ BEGIN: failure });
  await assert.rejects(db.transaction(() => assert.fail("callback ran")), (error) => error === failure);
  assert.deepEqual(calls, [["client", "BEGIN", undefined], ["release", failure]]);
});
