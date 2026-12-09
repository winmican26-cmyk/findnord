const fs = require("node:fs");
const path = require("node:path");
const { productionCatalogListings } = require("../db/seed-data");

const root = path.resolve(__dirname, "..");
const publishDirectory = path.join(root, ".netlify-publish");
const files = new Set([
  "index.html",
  "styles.css",
  "data-service.js",
  "app.js",
  "site.webmanifest",
  "favicon-16.png",
  "favicon-32.png",
  "apple-touch-icon.png",
  "icon-192.png",
  "assets/login-hero.png"
]);

for (const listing of productionCatalogListings) {
  for (const { css } of listing.images) {
    const localImage = /^url\("\/(assets\/product-images\/generated\/[a-z0-9-]+\.webp)"\)$/.exec(css);
    if (localImage) files.add(localImage[1]);
  }
}

// Clear the dedicated output so files removed from the allow-list cannot survive a rebuild.
fs.rmSync(publishDirectory, { recursive: true, force: true });
for (const file of files) {
  const source = path.join(root, file);
  const destination = path.join(publishDirectory, file);
  if (!fs.lstatSync(source).isFile()) throw new Error(`Not a regular publish asset: ${file}`);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
}
