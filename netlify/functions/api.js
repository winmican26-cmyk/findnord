"use strict";

const path = require("node:path");
const express = require("express");
const serverless = require("serverless-http");
const { Pool } = require("pg");
const { createPostgresAdapter } = require("../../scripts/database-adapter");
const { createApp } = require("../../scripts/server");
const { createImageStorage } = require("../../scripts/image-storage");

let application;
let pool;
let handler;

async function buildHandler() {
  if (handler) return handler;

  const [{ getConnectionString }, { getStore }] = await Promise.all([
    import("@netlify/database"),
    import("@netlify/blobs")
  ]);
  const connectionString = getConnectionString();
  if (!connectionString) throw new Error("Netlify Database connection is unavailable.");

  pool = new Pool({
    connectionString,
    max: 2,
    idleTimeoutMillis: 10_000,
    connectionTimeoutMillis: 10_000
  });
  const database = createPostgresAdapter(pool);
  const store = getStore({ name: "findnord-listing-images", region: "eu-central-1" });
  const objectStorage = {
    async get(key) {
      const value = await store.get(key, { type: "arrayBuffer" });
      return value ? Buffer.from(value) : null;
    },
    set(key, value, options = {}) {
      return store.set(key, value, { metadata: { mimeType: options.mimeType || "application/octet-stream" } });
    },
    delete(key) {
      return store.delete(key);
    }
  };
  const imageStorage = createImageStorage(undefined, objectStorage);
  const indexHtml = require("node:fs").readFileSync(
    path.join(process.cwd(), ".netlify-publish", "index.html"),
    "utf8"
  );
  application = createApp(database, undefined, {
    imageStorage,
    indexHtml,
    serveStatic: false
  });
  handler = serverless(application);
  return handler;
}

exports.handler = async (event, context) => {
  const run = await buildHandler();
  return run(event, context);
};

exports.close = async () => {
  if (pool) await pool.end();
  application = undefined;
  handler = undefined;
  pool = undefined;
};
