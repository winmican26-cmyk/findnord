const fs = require("node:fs");
const path = require("node:path");
const { productionCatalogListings } = require("../db/seed-data");

const root = fs.realpathSync(path.resolve(__dirname, ".."));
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

for (const file of files) {
  const source = path.join(root, file);
  if (!fs.lstatSync(source).isFile() || path.relative(source, fs.realpathSync(source))) {
    throw new Error(`Not a regular publish asset in the checkout: ${file}`);
  }
}

const existingOutput = fs.lstatSync(publishDirectory, { throwIfNoEntry: false });
if (existingOutput && (!existingOutput.isDirectory() || path.relative(publishDirectory, fs.realpathSync(publishDirectory)))) {
  throw new Error("The Netlify publish directory must be a regular directory in the checkout.");
}

// Clear the dedicated output so files removed from the allow-list cannot survive a rebuild.
fs.rmSync(publishDirectory, { recursive: true, force: true });
for (const file of files) {
  const source = path.join(root, file);
  const destination = path.join(publishDirectory, file);
  fs.mkdirSync(path.dirname(destination), { recursive: true });
  fs.copyFileSync(source, destination);
}
