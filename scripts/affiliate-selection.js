"use strict";

const { categories } = require("../db/seed-data");

const countryCurrencies = new Map([["SE", "SEK"], ["NO", "NOK"], ["DK", "DKK"]]);
const excludedCategories = new Set(["Jobs", "Services", "Real Estate"]);
const productCategories = categories.map(({ id }) => id).filter((id) => !excludedCategories.has(id));
const productCategorySet = new Set(productCategories);
const TARGET = 5;
const LIMIT = 10;

function isText(value) {
  return typeof value === "string" && value.trim() !== "";
}

function isHttpsUrl(value) {
  if (typeof value !== "string" || /[\s\u0000-\u001f\u007f\\<>"`]/u.test(value)) return false;
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1];
  if (!authority || authority.includes("@")) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && Boolean(url.hostname) && !url.username && !url.password;
  } catch {
    return false;
  }
}

function eligibleProduct(record) {
  if (!record || typeof record !== "object") return undefined;
  const {
    source, campaignId, externalId, category, country, condition, available, title,
    price, currency, productUrl, imageUrl, canonicalId, timestamp
  } = record;
  if (![source, campaignId, externalId, title].every(isText)) return undefined;
  if (!productCategorySet.has(category) || !countryCurrencies.has(country) || countryCurrencies.get(country) !== currency) return undefined;
  if (available !== true || (condition !== "used" && condition !== "refurbished")) return undefined;
  if (!Number.isFinite(price) || price < 0 || (category === "Free Items" && price !== 0)) return undefined;
  if (!isHttpsUrl(productUrl) || !isHttpsUrl(imageUrl)) return undefined;
  if (canonicalId != null && !isText(canonicalId)) return undefined;
  if (timestamp != null && (!Number.isSafeInteger(timestamp) || timestamp < 0)) return undefined;
  return {
    source: source.trim(), campaignId: campaignId.trim(), externalId: externalId.trim(), category,
    country, condition, available, title: title.trim(), price: price === 0 ? 0 : price,
    currency, productUrl, imageUrl, canonicalId: canonicalId?.trim(), timestamp: timestamp ?? undefined
  };
}

function compareText(left, right) {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function groupProducts(products) {
  const parents = new Map();
  function root(identity) {
    if (!parents.has(identity)) parents.set(identity, identity);
    let representative = identity;
    while (parents.get(representative) !== representative) representative = parents.get(representative);
    while (identity !== representative) {
      const next = parents.get(identity);
      parents.set(identity, representative);
      identity = next;
    }
    return representative;
  }

  const ranked = products.map((product) => {
    const identity = JSON.stringify(["offer", product.source, product.campaignId, product.externalId]);
    if (product.canonicalId) {
      const canonical = JSON.stringify(["canonical", product.canonicalId]);
      parents.set(root(canonical), root(identity));
    }
    return { product, identity, tieBreaker: JSON.stringify(product) };
  }).sort((left, right) => (right.product.timestamp ?? -1) - (left.product.timestamp ?? -1)
    || compareText(left.tieBreaker, right.tieBreaker));

  const groups = new Map();
  for (const { product, identity } of ranked) {
    const representative = root(identity);
    if (!groups.has(representative)) groups.set(representative, { product, identities: [] });
  }
  for (const identity of parents.keys()) groups.get(root(identity)).identities.push(identity);
  return [...groups.values()];
}

function chooseByCountry(products, countries, remaining) {
  const queues = new Map([...countryCurrencies.keys()].map((country) => [country, []]));
  products.forEach((product) => queues.get(product.country).push(product));
  const selected = [];
  while (selected.length < remaining) {
    let nextCountry;
    for (const [country, queue] of queues) {
      if (queue.length && (nextCountry === undefined || countries[country] < countries[nextCountry])) {
        nextCountry = country;
      }
    }
    if (nextCountry === undefined) break;
    selected.push(queues.get(nextCountry).shift());
    countries[nextCountry] += 1;
  }
  return selected;
}

/**
 * Select daily products from normalized, current feed records. Timestamp (when
 * given) is the source update time in Unix milliseconds. Pass one entry per
 * committed row in selectedToday to enforce the daily cap, even if rows share
 * identity aliases. Persist keys from successful imports and returned
 * historyAliases to exclude known products from subsequent days.
 */
function selectAffiliateProducts(records, priorIdentities = [], selectedToday = []) {
  const prior = new Set(priorIdentities);
  const todayByCategory = new Map(productCategories.map((category) => [category, { SE: 0, NO: 0, DK: 0 }]));
  for (const { category, country, identities } of selectedToday) {
    if (!productCategorySet.has(category) || !countryCurrencies.has(country) ||
        !Array.isArray(identities) || !identities.length || !identities.every(isText)) {
      throw new TypeError("Invalid previously imported affiliate product");
    }
    todayByCategory.get(category)[country] += 1;
    for (const identity of identities) prior.add(identity);
  }
  const eligible = records.map(eligibleProduct).filter(Boolean);
  const groups = groupProducts(eligible);
  const candidates = new Map(productCategories.map((category) => [category, []]));
  const historyAliases = [];
  let alreadyImportedCount = 0;
  for (const { product, identities } of groups) {
    if (identities.some((identity) => prior.has(identity))) {
      alreadyImportedCount += 1;
      for (const identity of identities) {
        if (!prior.has(identity)) historyAliases.push(identity);
      }
    } else {
      candidates.get(product.category).push({ ...product, identities: identities.sort(compareText) });
    }
  }

  const products = [];
  const selectionByCategory = [];
  for (const [category, items] of candidates) {
    const countries = todayByCategory.get(category);
    const alreadySelectedToday = countries.SE + countries.NO + countries.DK;
    const selected = chooseByCountry(items, countries, LIMIT - alreadySelectedToday);
    const totalSelectedToday = alreadySelectedToday + selected.length;
    products.push(...selected);
    selectionByCategory.push({
      category, eligibleCount: items.length, selectedCount: selected.length, alreadySelectedToday,
      totalSelectedToday, target: TARGET, limit: LIMIT, shortfall: Math.max(0, TARGET - totalSelectedToday), countries
    });
  }

  return {
    products, categories: selectionByCategory, rejectedCount: records.length - eligible.length,
    duplicateCount: eligible.length - groups.length, alreadyImportedCount,
    historyAliases: historyAliases.sort(compareText)
  };
}

module.exports = { selectAffiliateProducts };
