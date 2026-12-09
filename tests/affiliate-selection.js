"use strict";

const assert = require("node:assert/strict");
const { test } = require("node:test");
const { selectAffiliateProducts } = require("../scripts/affiliate-selection");

function offer(externalId, fields = {}) {
  return {
    source: "network-a", campaignId: "campaign", externalId, category: "Electronics", country: "SE",
    condition: "used", available: true, title: "Used product", price: 99, currency: "SEK",
    productUrl: "https://example.test/offer?id=42&track=A%2Fb%3D", imageUrl: "https://cdn.example.test/photo.jpg",
    ...fields
  };
}

function summary(result, category = "Electronics") {
  return result.categories.find((entry) => entry.category === category);
}

test("requires available used or refurbished products with a supported market, price, category and safe links", () => {
  const invalidFields = [
    { condition: "new" }, { condition: "Used" }, { available: false }, { available: "true" },
    { country: "FI" }, { country: "NO", currency: "SEK" }, { price: -1 }, { price: NaN }, { price: "10" },
    { category: "Jobs" }, { category: "Services" }, { category: "Real Estate" }, { category: "electronics" },
    { category: "Free Items" }, { title: " " }, { externalId: "" }, { timestamp: -1 },
    { productUrl: "http://example.test/offer" }, { productUrl: "https:///example.test/offer" },
    { imageUrl: "https://example.test/a photo.jpg" }, { imageUrl: "https://example.test/\"photo.jpg" },
    { imageUrl: "https://user:pass@example.test/photo.jpg" }, { productUrl: "https://@example.test/offer" },
    { productUrl: "https://example.test\\@elsewhere.test/offer" }
  ];
  const valid = offer("refurbished", { condition: "refurbished", country: "NO", currency: "NOK" });
  const result = selectAffiliateProducts([
    ...invalidFields.map((fields, index) => offer(`invalid-${index}`, fields)),
    valid, offer("free", { category: "Free Items", price: 0 }), null
  ]);
  assert.equal(result.rejectedCount, invalidFields.length + 1);
  assert.deepEqual(result.products.map(({ externalId }) => externalId), ["refurbished", "free"]);
  assert.equal(result.products[0].productUrl, valid.productUrl);
  assert.equal(result.products[0].imageUrl, valid.imageUrl);
  assert.equal(summary(result, "Free Items").shortfall, 4);
  assert.equal(summary(result, "Other Items").shortfall, 5);
  assert.equal(summary(result, "Jobs"), undefined);
});

test("selects up to ten combined across networks, gives every available market a turn, and is reorder deterministic", () => {
  const records = Array.from({ length: 14 }, (_, index) => offer(`se-${index}`, { timestamp: index }));
  records.push(offer("no-1", { source: "network-b", country: "NO", currency: "NOK" }));
  records.push(offer("no-2", { source: "network-b", country: "NO", currency: "NOK" }));
  records.push(offer("dk-1", { country: "DK", currency: "DKK" }));
  const result = selectAffiliateProducts(records);
  assert.deepEqual(selectAffiliateProducts([...records].reverse()), result);
  assert.equal(result.products.length, 10);
  assert.deepEqual(result.products.slice(0, 3).map(({ country }) => country), ["SE", "NO", "DK"]);
  assert.equal(result.products[0].externalId, "se-13");
  assert.deepEqual(summary(result), {
    category: "Electronics", eligibleCount: 17, selectedCount: 10, alreadySelectedToday: 0,
    totalSelectedToday: 10, target: 5, limit: 10, shortfall: 0,
    countries: { SE: 7, NO: 2, DK: 1 }
  });
});

test("deduplicates source keys and linked canonical aliases, retaining every identity for prior history", () => {
  const records = [
    offer("abc", { canonicalId: "merchant:123", timestamp: 1 }),
    offer("abc", { canonicalId: "merchant:alias", timestamp: 2 }),
    offer("xyz", { source: "network-b", canonicalId: "merchant:alias", timestamp: 3 }),
    offer("123", { source: "network-b", canonicalId: "merchant:123", timestamp: 4 }),
    offer("abc", { campaignId: "distinct-campaign", timestamp: 5 })
  ];
  const result = selectAffiliateProducts(records);
  assert.equal(result.duplicateCount, 3);
  assert.deepEqual(result.products.map(({ source, externalId }) => [source, externalId]), [
    ["network-a", "abc"], ["network-b", "123"]
  ]);
  assert.equal(result.products[1].identities.length, 5);
  assert.deepEqual(selectAffiliateProducts([...records].reverse()), result);
  const priorAlias = JSON.stringify(["offer", "network-a", "campaign", "abc"]);
  const next = selectAffiliateProducts(records, new Set([priorAlias]));
  assert.equal(next.alreadyImportedCount, 1);
  assert.deepEqual(next.products.map(({ campaignId }) => campaignId), ["distinct-campaign"]);
  assert.equal(summary(next).shortfall, 4);
});

test("counts previously committed products against the daily cap and preserves unused candidates for another day", () => {
  const records = Array.from({ length: 12 }, (_, index) => offer(`id-${index}`));
  const first = selectAffiliateProducts(records);
  const retry = selectAffiliateProducts([...records].reverse(), [], first.products);
  assert.equal(retry.products.length, 0);
  assert.equal(retry.alreadyImportedCount, 10);
  assert.equal(summary(retry).eligibleCount, 2);
  assert.equal(summary(retry).alreadySelectedToday, 10);
  assert.equal(summary(retry).totalSelectedToday, 10);
  const nextDay = selectAffiliateProducts(records, first.products.flatMap(({ identities }) => identities));
  assert.equal(nextDay.products.length, 2);
  assert.equal(summary(nextDay).shortfall, 3);
});

test("uses earlier country counts when a partially committed day is retried", () => {
  const records = Array.from({ length: 11 }, (_, index) => offer(`id-${index}`));
  const first = selectAffiliateProducts(records);
  const partial = first.products.slice(0, 9);
  records.push(offer("norway", { country: "NO", currency: "NOK" }));
  const resumed = selectAffiliateProducts(records, [], partial);
  assert.deepEqual(resumed.products.map(({ externalId }) => externalId), ["norway"]);
  assert.deepEqual(summary(resumed).countries, { SE: 9, NO: 1, DK: 0 });
  assert.throws(() => selectAffiliateProducts(records, [], [{ category: "Electronics", country: "SE", identities: [] }]), /previously imported/);
});

test("counts every committed row against the cap even if distinct rows acquire an overlapping alias", () => {
  const first = selectAffiliateProducts(Array.from({ length: 10 }, (_, index) => offer(`id-${index}`)));
  const overlappingAlias = JSON.stringify(["canonical", "resolved-after-import"]);
  const selectedToday = first.products.map((product, index) => ({
    ...product,
    identities: index < 2 ? [...product.identities, overlappingAlias] : product.identities
  }));
  const next = selectAffiliateProducts([offer("brand-new")], [], selectedToday);
  assert.equal(next.products.length, 0);
  assert.equal(summary(next).alreadySelectedToday, 10);
  assert.equal(summary(next).totalSelectedToday, 10);
});

test("returns newly linked historical aliases so a later feed cannot offer the same product alone", () => {
  const original = offer("original", { canonicalId: "merchant:123" });
  const alternate = offer("alternate", { source: "network-b", canonicalId: "merchant:123" });
  const first = selectAffiliateProducts([original]);
  const originalIdentities = first.products[0].identities;
  const rediscovery = selectAffiliateProducts([alternate, original], originalIdentities);
  assert.deepEqual(rediscovery.products, []);
  assert.deepEqual(rediscovery.historyAliases, [JSON.stringify(["offer", "network-b", "campaign", "alternate"])]);
  const later = selectAffiliateProducts([{ ...alternate, canonicalId: undefined }], [
    ...originalIdentities, ...rediscovery.historyAliases
  ]);
  assert.deepEqual(later.products, []);
  assert.deepEqual(later.historyAliases, []);
});
