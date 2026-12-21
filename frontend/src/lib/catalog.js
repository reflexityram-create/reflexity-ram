export const RAM_CATEGORIES = Object.freeze({
  desktop: Object.freeze({
    line: "Desktop",
    href: "/shop?line=Desktop",
  }),
  laptop: Object.freeze({
    line: "Laptop",
    href: "/shop?line=Laptop",
  }),
  server: Object.freeze({
    line: "Server",
    href: "/shop?line=Server",
  }),
});

export const PRODUCT_PAGE_SIZE = 100;

// The public storefront is intentionally Server-only. This uses the inventory
// line as the authority so Server UDIMM/SO-DIMM stock remains available.
export function isPublicServerRam(product) {
  return product?.line === "Server";
}

// An enterprise SSD card (generation NVMe) sold next to the RAM.
export function isStorage(product) {
  return product?.generation === "NVMe";
}

/** Public server listings, newest first: the whole catalog, and the first `limit` of it for pages that show only a few. The catalog is read
 *  page by page, so a listing added meanwhile can arrive on two pages: each slug is kept once. */
export function publicServerStock(products, limit) {
  const seen = new Set();
  const catalog = (Array.isArray(products) ? products : []).filter((product) => {
    if (!isPublicServerRam(product)) return false;
    if (product.slug) {
      if (seen.has(product.slug)) return false;
      seen.add(product.slug);
    }
    return true;
  });
  return { catalog, products: catalog.slice(0, limit) };
}

// The stick shown large on the home page: the one the admin ticked "Feature on
// the home page", else the highest-priced stick in stock (an SSD only when ticked). Never a sold-out one.
export function pickFeatured(products) {
  const inStock = products.filter((p) => p.stock !== "out");
  return inStock.find((p) => p.featured) || inStock.filter((p) => !isStorage(p)).sort((a, b) => b.price - a.price)[0] || null;
}

export function getCatalogCategoryLabel(generation, formFactors, lines, eccOnly) {
  const serverForms = ["RDIMM", "LRDIMM"];
  const allServerForms = serverForms.every((form) => formFactors.includes(form))
    && formFactors.length === serverForms.length;

  if (lines.length === 1 && generation.length === 0 && formFactors.length === 0) {
    return `${lines[0]} RAM`;
  }

  if ((formFactors.length === 1 || allServerForms) && generation.length === 0 && lines.length === 0) {
    const formLabels = {
      UDIMM: "Desktop RAM",
      "SO-DIMM": "Laptop RAM",
      RDIMM: "Server RAM",
      LRDIMM: "Server RAM",
    };
    if (allServerForms) return "Server RAM";
    if (formLabels[formFactors[0]]) return formLabels[formFactors[0]];
  }

  const parts = [];
  if (lines.length === 1) parts.push(lines[0]);
  else if (generation.length === 1) parts.push(generation[0]);
  if (generation.length === 1 && lines.length === 1) parts.push(generation[0]);
  if (formFactors.length === 1) {
    const formLabels = { UDIMM: "Desktop", "SO-DIMM": "Laptop", RDIMM: "Server", LRDIMM: "Server" };
    if (!lines.length) parts.unshift(formLabels[formFactors[0]] || formFactors[0]);
  } else if (allServerForms && !lines.length) {
    parts.unshift("Server");
  }
  if (eccOnly) parts.push("ECC");
  return parts.length ? parts.join(" ") : "All Memory";
}

export function matchesCatalogLines(product, lines) {
  return lines.length === 0 || lines.includes(product.line);
}

function throwIfAborted(signal) {
  if (!signal?.aborted) return;

  const error = new Error("Catalog request was cancelled");
  error.name = "AbortError";
  throw error;
}

function catalogProductOrder(left, right) {
  const leftDate = Date.parse(left?.createdAt || 0) || 0;
  const rightDate = Date.parse(right?.createdAt || 0) || 0;
  if (leftDate !== rightDate) return rightDate - leftDate;

  return String(right?._id || right?.slug || "").localeCompare(
    String(left?._id || left?.slug || ""),
  );
}

/**
 * Requests every page from the catalog API. The public endpoint limits each
 * response to 100 records, so requesting a larger limit alone drops stock.
 */
export async function fetchAllCatalogProducts(fetchPage, {
  signal,
  pageSize = PRODUCT_PAGE_SIZE,
} = {}) {
  throwIfAborted(signal);
  const firstResponse = await fetchPage({ page: 1, limit: pageSize, signal });
  throwIfAborted(signal);

  const firstData = firstResponse?.data || firstResponse || {};
  const products = [...(firstData.products || [])];
  const pages = Number(firstData.pagination?.pages);
  const pageCount = Number.isSafeInteger(pages) && pages > 0 ? pages : 1;

  for (let page = 2; page <= pageCount; page += 1) {
    throwIfAborted(signal);
    const response = await fetchPage({ page, limit: pageSize, signal });
    throwIfAborted(signal);
    const data = response?.data || response || {};
    products.push(...(data.products || []));
  }

  return products.sort(catalogProductOrder);
}
