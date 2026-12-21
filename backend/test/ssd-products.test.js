const test = require('node:test');
const assert = require('node:assert/strict');
const Product = require('../src/models/Product');
const { parseProductQuery } = require('../src/utils/publicProducts');
const { kindMatches } = require('../src/utils/productKinds');
const { stickCount, resolveCartShippingPrice, resolveFasterShippingPrice, shippingPriceForProduct, parcelForSticks } = require('../src/config/shipping');

const ssd = {
  slug: 'pm1735', sku: 'PM1735', name: 'Samsung PM1735', line: 'Server', generation: 'NVMe', formFactor: 'PCIe AIC',
  capacity: 6400, capacityLabel: '6.4TB', speed: 8000, speedLabel: '8000 MB/s read', condition: 'Used', warranty: '30 Days', price: 1699,
};
const stick = { generation: 'DDR4', formFactor: 'RDIMM' };

test('the catalog stores and filters an SSD card', () => {
  assert.equal(new Product(ssd).validateSync(), undefined);
  assert.ok(new Product({ ...ssd, generation: 'SATA' }).validateSync());
  assert.deepEqual(parseProductQuery({ generation: 'NVMe', formFactor: 'PCIe AIC' }).filter.generation, { $in: ['NVMe'] });
});

test('NVMe and PCIe AIC only go together', () => {
  assert.equal(kindMatches('NVMe', 'PCIe AIC'), true);
  assert.equal(kindMatches('DDR4', 'RDIMM'), true);
  assert.equal(kindMatches('NVMe', 'RDIMM'), false);
  assert.equal(kindMatches('DDR4', 'PCIe AIC'), false);
});

test('an SSD card is boxed and charged as three sticks; RAM is unchanged', () => {
  assert.equal(stickCount([{ product: ssd, qty: 2 }, { product: stick, qty: 1 }]), 7);
  assert.equal(shippingPriceForProduct(ssd), 25);
  assert.equal(shippingPriceForProduct(stick), 14);
  assert.equal(resolveCartShippingPrice([{ product: ssd, qty: 1 }]), 25);
  assert.equal(resolveCartShippingPrice([{ product: stick, qty: 2 }]), 14);
  assert.equal(resolveCartShippingPrice([{ product: stick, qty: 3 }]), 25);
  assert.equal(resolveFasterShippingPrice([{ product: ssd, qty: 2 }]), 37);
  assert.equal(resolveFasterShippingPrice([{ product: ssd, qty: 3 }]), null);
  assert.equal(parcelForSticks(stickCount([{ product: ssd, qty: 1 }])).weight, 0.9);
});
