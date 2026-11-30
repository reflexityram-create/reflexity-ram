import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
test('demo reviews disclose their nature and remain separate from real ratings', async () => {
  const page = await readFile(new URL('../src/pages/Reviews.jsx', import.meta.url), 'utf8');
  assert.match(page, /fictional examples with invented names, not customer testimonials/);
  assert.match(page, /Fictional demo/);
  assert.match(page, /excluded from store ratings/);
  assert.match(page, /StoreReviewsSection data=\{data\}/);
  assert.doesNotMatch(page, /reviewsApi\.(create|submit)|aggregateRating|verifiedPurchase/);
  assert.match(page, /catalog.filter/);
});
