import { same } from "./policy.mjs";

const origins = ["https://lashher.com", "https://lash-her-frontend.vercel.app"];
const slug = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const sourceId = /^[A-Za-z0-9_.-]{1,128}$/u;
const require = (condition, message) => { if (!condition) throw new Error(message); };
const key = (id, variant) => JSON.stringify([id, variant]);

export class VerifiedInventoryMismatch extends Error {}

function productFrom(value) {
  const name = typeof value.slug === "string" ? value.slug : value.slug?.current;
  if (!sourceId.test(value._id ?? "") || !slug.test(name ?? "") || typeof value.isAvailable !== "boolean") return;
  return { id: value._id, slug: name, variants: Array.isArray(value.variants) ? value.variants.map(row => ({
    key: row?._key, available: row?.availableQuantity, inStock: row?.isAvailable,
  })) : [], available: value.availableQuantity, inStock: value.isAvailable };
}

export function readRenderedProducts(html) {
  let flight = "";
  for (const script of html.matchAll(/<script(?:\s[^>]*)?>([\s\S]*?)<\/script>/giu)) {
    const chunk = /^\s*self\.__next_f\.push\((\[1,"(?:[^"\\]|\\[\s\S])*"\])\)\s*;?\s*$/u.exec(script[1]);
    if (chunk) flight += JSON.parse(chunk[1])[1];
  }
  const products = new Map(), seen = new Set();
  for (const row of flight.split("\n")) {
    const payload = /^[a-f0-9]+:([\[{].*)$/u.exec(row)?.[1];
    if (!payload) continue;
    let root;
    try { root = JSON.parse(payload); } catch { continue; } // Unrecognized Flight frames cannot supply a product.
    const nodes = [root];
    while (nodes.length) {
      const value = nodes.pop();
      if (value === null || typeof value !== "object") continue;
      if (!Array.isArray(value)) {
        const product = productFrom(value);
        if (product) {
          const prior = products.get(product.id);
          require(!prior || same(prior, product), "Rendered storefront inventory is ambiguous");
          products.set(product.id, product);
        }
      }
      for (const node of Object.values(value)) if (!seen.has(node) && node && typeof node === "object") {
        seen.add(node);
        nodes.push(node);
      }
    }
  }
  return products;
}

async function document(fetch, url) {
  const response = await fetch(url, { redirect: "error", cache: "no-store", signal: AbortSignal.timeout(8000) });
  require(response.ok && response.body && /^text\/html(?:;|$)/iu.test(response.headers.get("content-type") ?? ""),
    "Rendered inventory response unavailable");
  const reader = response.body.getReader(), decoder = new TextDecoder();
  let text = "", size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return text + decoder.decode();
      size += value.length;
      require(size <= 2_500_000, "Rendered inventory response exceeds bounds");
      text += decoder.decode(value, { stream: true });
    }
  } finally { await reader.cancel(); }
}

function agreesWithStock(row, product) {
  require(product?.id === row.productId, "A tracked product is missing from rendered inventory");
  const variant = row.variantKey === null ? product : product.variants.find(value => value.key === row.variantKey);
  require(Number.isSafeInteger(variant?.available) && variant.available >= 0 && typeof variant.inStock === "boolean",
    "The rendered inventory observation was incomplete");
  return variant.available === row.available && (row.available !== 0 || variant.inStock === false);
}

/** Compare actual rendered catalog and detail payloads with an independent
 * database snapshot. An update during the sweep requires a fresh observation. */
export async function verifyProductionInventory(readStock, fetch = globalThis.fetch) {
  const before = await readStock();
  require(Array.isArray(before) && before.length > 0 && before.length <= 500 &&
    before.every(row => sourceId.test(row.productId) && (row.variantKey === null || sourceId.test(row.variantKey)) &&
      Number.isSafeInteger(row.available) && row.available >= 0) &&
    new Set(before.map(row => key(row.productId, row.variantKey))).size === before.length,
  "Authoritative inventory identity is invalid");
  const groups = Map.groupBy(before, row => row.productId);
  let observedMismatch = false;
  require(groups.size <= 50, "Inventory page count exceeds the production check budget");
  for (const origin of origins) {
    const catalog = readRenderedProducts(await document(fetch, `${origin}/products`));
    const entries = [...groups];
    for (let offset = 0; offset < entries.length; offset += 4) {
      await Promise.all(entries.slice(offset, offset + 4).map(async ([id, rows]) => {
        const selected = catalog.get(id);
        for (const row of rows) if (!agreesWithStock(row, selected)) observedMismatch = true;
        const detail = readRenderedProducts(await document(fetch, `${origin}/products/${selected.slug}`)).get(id);
        require(detail?.slug === selected.slug, "Rendered product detail differs from the catalog");
        for (const row of rows) if (!agreesWithStock(row, detail)) observedMismatch = true;
      }));
    }
  }
  require(same(before, await readStock()), "Authoritative inventory changed during the sweep");
  if (observedMismatch) throw new VerifiedInventoryMismatch("Stable database stock differs from fully observed rendered inventory");
}
