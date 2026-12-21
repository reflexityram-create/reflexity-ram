const mongoose = require('mongoose');
const { GENERATIONS, FORM_FACTORS } = require('../utils/productKinds');

const imageSchema = new mongoose.Schema({
  url: { type: String, required: true },
  publicId: { type: String }, // Cloudinary public_id for deletion
  alt: { type: String },
}, { _id: false });

const productSchema = new mongoose.Schema({
  slug: {
    type: String,
    required: true,
    unique: true,
    lowercase: true,
    trim: true,
  },
  sku: {
    type: String,
    required: true,
    unique: true,
    uppercase: true,
    trim: true,
  },
  name: {
    type: String,
    required: [true, 'Product name is required'],
    trim: true,
    maxlength: [200, 'Product name too long'],
  },
  description: { type: String, trim: true },
  brand: { type: String, trim: true },
  mpn: { type: String, trim: true, uppercase: true },
  line: {
    type: String,
    enum: ['Desktop', 'Laptop', 'Server'],
    required: true,
  },
  generation: {
    type: String,
    enum: GENERATIONS,
    required: true,
  },
  formFactor: {
    type: String,
    enum: FORM_FACTORS,
    required: true,
  },
  capacity: { type: Number, required: true }, // in GB
  capacityLabel: { type: String, required: true }, // e.g. "32GB"
  // ── Stripe sync ──────────────────────────────────────────────────────────────
  // Each product maps to a Stripe Product + active Price. Checkout Sessions are
  // built from these Price IDs. Synced automatically on admin create/update
  // (see utils/stripeSync.js); prices are immutable in Stripe, so a price change
  // creates a new Price and archives the old one.
  stripeProductId: { type: String },
  stripePriceId: { type: String },
  // Price the active Stripe Price was created at — lets us detect drift
  stripePriceAmount: { type: Number },
  // Currency the active Stripe Price was created in. Without this, flipping
  // STRIPE_CURRENCY (e.g. usd → cad) would leave old-currency Prices active
  // while shipping options use the new currency — Stripe rejects the
  // mixed-currency checkout. Tracked so sync recreates the Price on change.
  stripePriceCurrency: { type: String },
  kit: { type: String }, // e.g. "2 x 16GB"
  speed: { type: Number, required: true }, // in MT/s (an SSD: sequential read in MB/s)
  speedLabel: { type: String, required: true },
  cas: { type: String }, // e.g. "CL16"
  timings: { type: String },
  voltage: { type: String },
  ecc: { type: Boolean, default: false },
  rank: { type: String },
  profile: { type: String }, // XMP 3.0, JEDEC, etc.
  heatspreader: { type: String },
  rgb: { type: Boolean, default: false },
  condition: {
    type: String,
    enum: ['New', 'Open Box — Tested', 'Refurbished — Tested', 'Used'],
    required: true,
  },
  warranty: { type: String, required: true },
  price: {
    type: Number,
    required: [true, 'Price is required'],
    min: [0, 'Price cannot be negative'],
  },
  compareAt: { type: Number, min: 0 },
  // Per-product shipping override in store currency. Unset = the store's
  // standard flat rate (config/shipping.js). Set it only for lots that genuinely
  // cost more to ship; a mixed cart is charged the highest rate it contains.
  shippingPrice: { type: Number, min: [0, 'Shipping price cannot be negative'] },
  // "Made in" from the module's label (2-letter country code) and the customs
  // tariff code. US orders need both to prepay duties; RAM modules are 8473.30.
  countryOfOrigin: { type: String, trim: true, uppercase: true, match: [/^[A-Z]{2}$/, 'Use a 2-letter country code'] },
  hsCode: { type: String, trim: true, match: [/^\d{4}(\.?\d{2}){0,3}$/, 'Use an HS code like 8473.30'] },
  // The one stick shown large on the home page (admin "Feature on the home
  // page"); setting it clears it on every other product. With none set, the
  // home page shows the highest-priced stick in stock.
  featured: { type: Boolean, default: false },
  stock: {
    type: String,
    enum: ['in', 'low', 'out'],
    default: 'in',
  },
  stockLabel: { type: String },
  stockQuantity: { type: Number, default: 0, min: 0 },
  // Units set aside for buyers who are in Stripe Checkout right now, so two buyers cannot both start paying for the last
  // one (utils/stockHolds.js). `owner` is "u:<user id>" or "s:<guest cart session>", so a buyer's own hold never blocks
  // them. Only ever written by that module, and select:false so no query returns it unless it asks (the guest session
  // ids in it must never reach an API response).
  stockHolds: {
    type: [new mongoose.Schema({
      owner: { type: String, required: true },
      sessionId: { type: String },   // the Stripe Checkout page this hold was made for
      qty: { type: Number, required: true, min: 1 },
      expiresAt: { type: Date, required: true },
    }, { _id: false })],
    select: false,
    default: undefined,
  },
  estimatedDispatch: { type: String },
  images: [imageSchema],
  tags: [{ type: String, trim: true }],
  compatibility: [{ type: String, trim: true }],
  included: [{ type: String, trim: true }],
  note: { type: String, trim: true },
  isActive: { type: Boolean, default: true },
  isFeatured: { type: Boolean, default: false },
  metaTitle: { type: String, trim: true },
  metaDescription: { type: String, trim: true },
}, {
  timestamps: true,
});

// Index for search and filtering
productSchema.index({ name: 'text', sku: 'text', tags: 'text' });
productSchema.index({ generation: 1, formFactor: 1, stock: 1 });
productSchema.index({ price: 1 });
productSchema.index({ isActive: 1 });

// Auto-update stockLabel based on stock field
productSchema.pre('save', function () {
  if (this.isModified('stock') || this.isModified('stockQuantity')) {
    if (this.stockQuantity === 0) {
      this.stock = 'out';
      this.stockLabel = 'Out of stock';
    } else if (this.stockQuantity <= 5) {
      this.stock = 'low';
      this.stockLabel = 'Low stock';
    } else {
      this.stock = 'in';
      this.stockLabel = 'In stock';
    }
  }
});

module.exports = mongoose.model('Product', productSchema);
