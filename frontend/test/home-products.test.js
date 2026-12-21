import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { publicServerStock } from "../src/lib/catalog.js";

const product = (overrides = {}) => ({
  line: "Server", stock: "in", slug: "module", brand: "Samsung", capacityLabel: "32GB",
  name: "Samsung RAM", stockQuantity: 2,
  generation: "DDR4", formFactor: "RDIMM", mpn: "M393A4K40DB3-CWE", ...overrides,
});

test("the home page lists each product once: the featured one in the hero, the rest in one grid", async () => {
  const home = await readFile(new URL("../src/pages/Home.jsx", import.meta.url), "utf8");
  assert.match(home, /const publicProducts = products\.filter\(isPublicServerRam\);\s+const featured = pickFeatured\(publicProducts\);/);
  assert.equal(home.match(/\.map\(\(p(?:, i)?\) =>/g)?.length, 1, "one product list");
});

test("a listing that arrives on two catalog pages is kept once, in its first place", () => {
  const listings = [product({ slug: "a" }), product({ slug: "b" }), product({ slug: "a", name: "a again" }), product({ slug: "c", line: "Desktop" })];
  const { catalog, products } = publicServerStock(listings, 2);
  assert.deepEqual(catalog.map(({ slug }) => slug), ["a", "b"]);
  assert.equal(catalog[0].name, listings[0].name, "the first copy is the one kept");
  assert.deepEqual(products.map(({ slug }) => slug), ["a", "b"]);
});
