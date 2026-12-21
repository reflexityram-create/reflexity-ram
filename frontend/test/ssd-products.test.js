import test from 'node:test';
import assert from 'node:assert/strict';
import { isStorage, pickFeatured } from '../src/lib/catalog.js';
import { shippingPriceFor } from '../src/lib/currency.js';
import { buildProductSchema, productSeoTitle } from '../functions-shared/productMetadata.js';

const ssd = {
  slug: 'pm1735', sku: 'PM1735', name: 'Samsung PM1735 6.4TB', brand: 'Samsung', mpn: 'MZPLJ6T4HALA-00AH3', line: 'Server',
  generation: 'NVMe', formFactor: 'PCIe AIC', capacityLabel: '6.4TB', speed: 8000, speedLabel: '8000 MB/s read', price: 1699, stock: 'low',
};
const stick = { slug: 'ram', generation: 'DDR4', formFactor: 'RDIMM', speed: 3200, price: 335, stock: 'low' };

test('an SSD card never becomes the home page stick unless it is ticked', () => {
  assert.equal(isStorage(ssd), true);
  assert.equal(pickFeatured([ssd, stick]), stick);
  assert.equal(pickFeatured([{ ...ssd, featured: true }, stick]).slug, 'pm1735');
});

test('an SSD card shows the tracked box rate and no RAM-only facts', () => {
  assert.equal(shippingPriceFor(ssd), 25);
  assert.equal(shippingPriceFor(stick), 14);
  assert.equal(productSeoTitle(ssd), 'Samsung 6.4TB NVMe PCIe AIC MZPLJ6T4HALA-00AH3');
  const schema = buildProductSchema(ssd);
  assert.equal(schema.offers.shippingDetails.shippingRate.value, 25);
  assert.equal(schema.additionalProperty.some((p) => p.name === 'ECC'), false);
});
