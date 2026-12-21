const express = require('express');
const { body, param, query: queryValidator } = require('express-validator');
const mongoose = require('mongoose');
const Product = require('../models/Product');
const Order = require('../models/Order');
const User = require('../models/User');
const { GENERATIONS, FORM_FACTORS, kindMatches } = require('../utils/productKinds');
const { validate } = require('../middleware/validate');
const { authenticate, requireAdmin, denyDeviceSession } = require('../middleware/auth');
const { notifyShipment } = require('../utils/shippingNotifications');
const { scheduleReviewRequest } = require('../utils/reviewRequests');
const { ensureStripePrice, syncStripeProductDetails } = require('../utils/stripeSync');
const { cancelOrderAndRestoreStock } = require('../utils/stock');
const { VIEW_NAMES, ordersFilter, orderCounts } = require('../utils/adminOrders');
const { ORDER_STATUSES, canTransitionOrder } = require('../utils/orderTransitions');
const { buildShippingPreparation } = require('../utils/shippingPreparation');
const { ETRANSFER, BANK_DEBIT } = require('../utils/paymentMethods');

const {
  EtransferError, markEtransferReceived, recordEtransferRefund, sweepEtransferOrdersThrottled,
} = require('../utils/etransfer');

const router = express.Router();

// Orders that exist before their money does: they are not "to process" until paid.
const UNPAID_METHODS = [ETRANSFER, BANK_DEBIT];

// Only one product is featured on the home page at a time.
const unfeatureOthers = (keepId) => Product.updateMany(
  { _id: { $ne: keepId }, featured: true },
  { $set: { featured: false } },
);

// All admin routes require authentication + admin role
router.use(authenticate, requireAdmin);

// Prevent browser/CDN caching of all admin API responses
router.use((req, res, next) => {
  res.set('Cache-Control', 'no-store, no-cache, must-revalidate, proxy-revalidate');
  res.set('Pragma', 'no-cache');
  res.set('Expires', '0');
  next();
});

// ─── Helper: validate MongoDB ObjectId ────────────────────────────────────────
const isValidObjectId = (id) => mongoose.Types.ObjectId.isValid(id);

// Keep stock status derived from stockQuantity even when using atomic updates.
const deriveStockState = (stockQuantity) => {
  const quantity = Number(stockQuantity);
  if (quantity === 0) return { stock: 'out', stockLabel: 'Out of stock' };
  if (quantity <= 5) return { stock: 'low', stockLabel: 'Low stock' };
  return { stock: 'in', stockLabel: 'In stock' };
};

// ─── DASHBOARD STATS ──────────────────────────────────────────────────────────
router.get('/stats', async (req, res) => {
  try {
    const [
      totalOrders,
      pendingOrders,
      awaitingPayment,
      totalRevenue,
      totalProducts,
      lowStockProducts,
      totalUsers,
      recentOrders,
    ] = await Promise.all([
      Order.countDocuments(),
      // To process: not counting an e-Transfer or bank-debit order that has not been paid yet (those are the next figure).
      Order.countDocuments({ status: { $in: ['pending', 'processing'] }, $nor: [{ paymentMethod: { $in: UNPAID_METHODS }, paymentStatus: 'pending' }] }),
      Order.countDocuments({ paymentMethod: { $in: UNPAID_METHODS }, paymentStatus: 'pending', status: 'pending' }),
      Order.aggregate([
        { $match: { paymentStatus: 'paid' } },
        { $group: { _id: null, total: { $sum: '$total' } } },
      ]),
      Product.countDocuments({ isActive: true }),
      Product.countDocuments({ stock: 'low', isActive: true }),
      User.countDocuments({ role: 'customer' }),
      Order.find().sort({ createdAt: -1 }).limit(5).lean(),
    ]);

    res.json({
      stats: {
        totalOrders,
        pendingOrders,
        awaitingPayment,
        totalRevenue: totalRevenue[0]?.total || 0,
        totalProducts,
        lowStockProducts,
        totalUsers,
      },
      recentOrders,
    });
  } catch (err) {
    console.error('Admin stats error:', err);
    res.status(500).json({ error: 'Failed to fetch stats' });
  }
});

// ─── PRODUCT MANAGEMENT ───────────────────────────────────────────────────────

// GET /api/admin/products
router.get(
  '/products',
  [
    queryValidator('page').optional().isInt({ min: 1 }).toInt(),
    queryValidator('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    queryValidator('search').optional().trim().escape(),
    queryValidator('stock').optional().isIn(['in', 'low', 'out']),
    queryValidator('generation').optional().isIn(GENERATIONS),
  ],
  validate,
  async (req, res) => {
    try {
      const { page = 1, limit = 20, search, stock, generation } = req.query;
      const filter = {};
      if (search) filter.$text = { $search: search };
      if (stock) filter.stock = stock;
      if (generation) filter.generation = generation;

      const skip = (page - 1) * limit;
      const [products, total] = await Promise.all([
        Product.find(filter).sort({ createdAt: -1 }).skip(skip).limit(limit).lean(),
        Product.countDocuments(filter),
      ]);

      res.json({
        products,
        pagination: { page, total, pages: Math.ceil(total / limit) },
      });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch products' });
    }
  }
);


// GET /api/admin/products/:id
router.get(
  '/products/:id',
  [param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid product ID')],
  validate,
  async (req, res) => {
    try {
      const product = await Product.findById(req.params.id).lean();
      if (!product) return res.status(404).json({ error: 'Product not found' });
      res.json({ product });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch product' });
    }
  }
);

// POST /api/admin/products
router.post(
  '/products',
  [
    body('slug').trim().notEmpty().withMessage('Slug required')
      .matches(/^[a-z0-9-]+$/).withMessage('Slug must be lowercase alphanumeric with hyphens'),
    body('sku').trim().notEmpty().withMessage('SKU required'),
    body('name').trim().notEmpty().withMessage('Name required').isLength({ max: 200 }),
    body('line').isIn(['Desktop', 'Laptop', 'Server']).withMessage('Invalid line'),
    body('generation').isIn(GENERATIONS).withMessage('Invalid generation'),
    body('formFactor').isIn(FORM_FACTORS).withMessage('Invalid form factor')
      .bail().custom((value, { req }) => kindMatches(req.body.generation, value)).withMessage('NVMe goes with the PCIe AIC form factor'),
    body('capacity').isNumeric().withMessage('Capacity must be a number'),
    body('capacityLabel').trim().notEmpty(),
    body('speed').isNumeric().withMessage('Speed must be a number'),
    body('speedLabel').trim().notEmpty(),
    body('condition').isIn(['New', 'Open Box — Tested', 'Refurbished — Tested', 'Used']).withMessage('Invalid condition'),
    body('warranty').trim().notEmpty().withMessage('Warranty required'),
    body('isActive').optional().isBoolean(),
    body('price').isFloat({ min: 0.01 }).withMessage('Price must be greater than 0'),
    body('shippingPrice').optional({ nullable: true }).isFloat({ min: 0 }).withMessage('Shipping price cannot be negative'),
    body('stockQuantity').isInt({ min: 0 }).withMessage('Stock quantity must be non-negative'),
    body('description').optional().trim().isLength({ max: 5000 }),
    body('brand').optional().trim().isLength({ max: 100 }),
    body('mpn').optional().trim().isLength({ max: 100 }),
    body('countryOfOrigin').optional({ values: 'falsy' }).trim().matches(/^[A-Za-z]{2}$/).withMessage('Made in must be a 2-letter country code'),
    body('hsCode').optional({ values: 'falsy' }).trim().matches(/^\d{4}(\.?\d{2}){0,3}$/).withMessage('HS code looks wrong (e.g. 8473.30)'),
    body('featured').optional().isBoolean().withMessage('featured must be true or false'),
  ],
  validate,
  async (req, res) => {
    try {
      // Whitelist allowed fields to prevent mass assignment
      const allowed = [
        'slug', 'sku', 'name', 'line', 'generation', 'formFactor', 'capacity',
        'capacityLabel', 'kit', 'speed', 'speedLabel', 'cas', 'timings', 'voltage',
        'ecc', 'rank', 'profile', 'heatspreader', 'rgb', 'condition', 'warranty',
        'price', 'shippingPrice', 'stockQuantity', 'images', 'description', 'brand', 'mpn',
        'countryOfOrigin', 'hsCode', 'featured', 'metaTitle', 'metaDescription',
      ];
      // Force new products to be active
      const data = { isActive: true };
      for (const key of allowed) {
        if (req.body[key] !== undefined) data[key] = req.body[key];
      }

      const product = await Product.create(data);
      if (product.featured) await unfeatureOthers(product._id);

      // Sync to Stripe (Product + Price). Non-fatal: if Stripe is down or not
      // configured, the product still saves and sync retries lazily at checkout.
      try {
        await ensureStripePrice(product);
      } catch (stripeErr) {
        console.warn(`Stripe sync failed for new product ${product.slug}:`, stripeErr.message);
      }

      res.status(201).json({ product });
    } catch (err) {
      if (err.code === 11000) {
        const field = Object.keys(err.keyPattern)[0];
        return res.status(409).json({ error: `${field} already exists` });
      }
      console.error('Create product error:', err);
      res.status(500).json({ error: 'Failed to create product' });
    }
  }
);

// PATCH /api/admin/products/:id
router.patch(
  '/products/:id',
  [param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid product ID')],
  validate,
  async (req, res) => {
    try {
      // Whitelist allowed update fields — prevent overwriting internal fields
      const allowed = [
        'name', 'line', 'generation', 'formFactor', 'capacity', 'capacityLabel',
        'kit', 'speed', 'speedLabel', 'cas', 'timings', 'voltage', 'ecc', 'rank',
        'profile', 'heatspreader', 'rgb', 'condition', 'warranty', 'price',
        'shippingPrice', 'stockQuantity', 'images', 'description', 'brand', 'mpn',
        'countryOfOrigin', 'hsCode', 'featured', 'metaTitle', 'metaDescription', 'isActive',
      ];
      // Validate line if provided
      if (req.body.line !== undefined && !['Desktop', 'Laptop', 'Server'].includes(req.body.line)) {
        return res.status(400).json({ error: 'Invalid line' });
      }
      // The product form always sends the two together; a lone change could make half an SSD out of a RAM stick.
      if ((req.body.generation !== undefined || req.body.formFactor !== undefined)
        && (req.body.generation === undefined || req.body.formFactor === undefined
          || !kindMatches(req.body.generation, req.body.formFactor))) {
        return res.status(400).json({ error: 'Send generation and form factor together; NVMe goes with PCIe AIC' });
      }
      // Validate condition if provided
      if (req.body.condition !== undefined && !['New', 'Open Box — Tested', 'Refurbished — Tested', 'Used'].includes(req.body.condition)) {
        return res.status(400).json({ error: 'Invalid condition' });
      }
      if (req.body.isActive !== undefined && typeof req.body.isActive !== 'boolean') {
        return res.status(400).json({ error: 'isActive must be boolean' });
      }
      if (req.body.featured !== undefined && typeof req.body.featured !== 'boolean') {
        return res.status(400).json({ error: 'featured must be boolean' });
      }
      // Shipping override: a number >= 0 sets a per-product rate; null or ''
      // clears it so the product falls back to the store's standard flat rate.
      if (req.body.shippingPrice !== undefined) {
        const raw = req.body.shippingPrice;
        if (raw === null || raw === '') {
          req.body.shippingPrice = null;
        } else {
          const value = Number(raw);
          if (!Number.isFinite(value) || value < 0) {
            return res.status(400).json({ error: 'Shipping price cannot be negative' });
          }
          req.body.shippingPrice = value;
        }
      }
      const updates = {};
      for (const key of allowed) {
        if (req.body[key] !== undefined) updates[key] = req.body[key];
      }

      if (updates.stockQuantity !== undefined) {
        Object.assign(updates, deriveStockState(updates.stockQuantity));
      }

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: 'No valid fields to update' });
      }

      // Stale-form guard. The product form sends the stock it was OPENED with next to a changed quantity; sales move stock in the meantime,
      // so a save from an old form would put the old number back. With that number present the write only applies if stock is still it.
      const guardStock = updates.stockQuantity !== undefined && req.body.expectedStockQuantity !== undefined;
      let expectedStock;
      if (guardStock) {
        const raw = req.body.expectedStockQuantity;
        expectedStock = typeof raw === 'string' && raw.trim() !== '' ? Number(raw) : raw;      // null / booleans / '' are not "0"
        if (typeof expectedStock !== 'number' || !Number.isInteger(expectedStock) || expectedStock < 0) {
          return res.status(400).json({ error: 'expectedStockQuantity must be a whole number' });
        }
      }
      const product = guardStock
        ? await Product.findOneAndUpdate(
          { _id: req.params.id, stockQuantity: expectedStock },
          { $set: updates },
          { returnDocument: 'after', runValidators: true }
        )
        : await Product.findByIdAndUpdate(
          req.params.id,
          { $set: updates },
          { returnDocument: 'after', runValidators: true }
        );
      if (!product) {
        if (guardStock) {
          const current = await Product.findById(req.params.id).select('stockQuantity').lean();
          if (current) {
            return res.status(409).json({
              error: `Stock changed since you opened this product (it is now ${current.stockQuantity}). Check the quantity and save again.`,
              currentStock: current.stockQuantity,
            });
          }
        }
        return res.status(404).json({ error: 'Product not found' });
      }
      if (updates.featured === true) await unfeatureOthers(product._id);

      // Re-sync Stripe: price changes create a new Price (prices are immutable),
      // name/description/image changes update the Stripe Product. Non-fatal.
      try {
        await ensureStripePrice(product);
        await syncStripeProductDetails(product);
      } catch (stripeErr) {
        console.warn(`Stripe sync failed for ${product.slug}:`, stripeErr.message);
      }

      res.json({ product });
    } catch (err) {
      console.error('Update product error:', err);
      res.status(500).json({ error: 'Failed to update product' });
    }
  }
);

// DELETE /api/admin/products/:id (soft deactivate; preserve order/review history)
router.delete(
  '/products/:id',
  [param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid product ID')],
  validate,
  async (req, res) => {
    try {
      const product = await Product.findByIdAndUpdate(
        req.params.id,
        { $set: { isActive: false } },
        { returnDocument: 'after' }
      );
      if (!product) return res.status(404).json({ error: 'Product not found' });
      res.json({ message: 'Product deactivated', product });
    } catch (err) {
      res.status(500).json({ error: 'Failed to deactivate product' });
    }
  }
);

// PATCH /api/admin/products/:id/stock
router.patch(
  '/products/:id/stock',
  [
    param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid product ID'),
    body('stockQuantity').isInt({ min: 0 }).withMessage('Stock quantity must be non-negative'),
  ],
  validate,
  async (req, res) => {
    try {
      const stockUpdates = {
        stockQuantity: req.body.stockQuantity,
        ...deriveStockState(req.body.stockQuantity),
      };

      const product = await Product.findByIdAndUpdate(
        req.params.id,
        stockUpdates,
        { returnDocument: 'after', runValidators: true }
      );
      if (!product) return res.status(404).json({ error: 'Product not found' });
      res.json({ product });
    } catch (err) {
      res.status(500).json({ error: 'Failed to update stock' });
    }
  }
);

// ─── ORDER MANAGEMENT ─────────────────────────────────────────────────────────

// GET /api/admin/orders: every order, newest first. `view` narrows it (see utils/adminOrders.js); `counts` says how many orders each
// view holds, so the page can show what needs the owner whatever view is open. Nothing is ever hidden: there is no archive.
router.get(
  '/orders',
  [
    queryValidator('page').optional().isInt({ min: 1 }).toInt(),
    queryValidator('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    queryValidator('view').optional().isIn(VIEW_NAMES),
    queryValidator('status').optional().isIn(['pending', 'processing', 'shipped', 'delivered', 'cancelled', 'refunded']),
    queryValidator('search').optional().trim(),
    // `awaiting` = placed but not paid yet (an e-Transfer to watch for, or a bank debit still clearing). Older form of view=awaiting.
    queryValidator('payment').optional().isIn(['awaiting']),
  ],
  validate,
  async (req, res) => {
    try {
      const { page = 1, limit = 20, status, search, payment, view } = req.query;
      const filter = ordersFilter({ view, status, payment, search });
      // Looking at the orders is a good moment to expire/remind unpaid e-Transfer orders (throttled, never blocks).
      sweepEtransferOrdersThrottled().catch(() => {});

      const skip = (page - 1) * limit;
      const [orders, total, counts] = await Promise.all([
        Order.find(filter)
          .populate('user', 'firstName lastName email')
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        Order.countDocuments(filter),
        orderCounts(Order),
      ]);

      res.json({
        orders,
        pagination: { page, total, pages: Math.ceil(total / limit) },
        counts,
      });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch orders' });
    }
  }
);

// GET /api/admin/orders/:id
router.get(
  '/orders/:id',
  [param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid order ID')],
  validate,
  async (req, res) => {
    try {
      const order = await Order.findById(req.params.id)
        .populate('user', 'firstName lastName email phone')
        .lean();
      if (!order) return res.status(404).json({ error: 'Order not found' });
      let shippingPreparation = null;
      try {
        shippingPreparation = await buildShippingPreparation(order);
      } catch (prepErr) {
        // The panel is a convenience: log it and show the order without it rather than a 500 for the whole page.
        console.error(`Shipping preparation failed for order ${order._id}:`, prepErr.message);
      }
      res.json({ order: { ...order, shippingPreparation } });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch order' });
    }
  }
);

// Save a label's number without declaring the parcel physically shipped.
router.patch('/orders/:id/tracking', [
  param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid order ID'),
  body('trackingNumber').isString().trim().isLength({ min: 1, max: 100 }),
], validate, async (req, res) => {
  try {
    const current = await Order.findById(req.params.id).select('status paymentStatus trackingNumber fulfillmentBlocked');
    if (!current) return res.status(404).json({ error: 'Order not found' });
    if (current.fulfillmentBlocked) return res.status(409).json({ error: 'This paid order contains an unmatched Stripe item and must be reviewed before fulfillment' });
    if (current.paymentStatus !== 'paid' || !['pending', 'processing'].includes(current.status)) {
      return res.status(409).json({ error: 'Tracking can only be saved for a paid order awaiting shipment' });
    }
    const order = await Order.findOneAndUpdate({ _id: req.params.id, status: current.status,
      paymentStatus: 'paid', trackingNumber: current.trackingNumber ?? null }, {
      $set: { trackingNumber: req.body.trackingNumber },
      $unset: { trackingLatest: '', trackingUrl: '' },
    }, { returnDocument: 'after' }).populate('user', 'firstName lastName email');
    if (!order) return res.status(409).json({ error: 'Order changed while tracking was being saved' });
    res.json({ order });
  } catch { res.status(500).json({ error: 'Failed to save tracking' }); }
});

// A parcel that already went out can carry a tracking number that is not one: the word "error" was typed on 2026-10-09 because
// there was no number and the ship form had no "No tracking number" tick-box yet. Take the number off and mark the order sent
// without tracking, the same state that tick-box gives. The buyer is NOT emailed (they already have the shipped email), and the
// tracking sync stops asking Canada Post about it, because it only follows orders that carry a number.
router.post('/orders/:id/sent-without-tracking', [
  param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid order ID'),
], validate, async (req, res) => {
  try {
    const current = await Order.findById(req.params.id).select('status trackingNumber fulfillmentBlocked');
    if (!current) return res.status(404).json({ error: 'Order not found' });
    if (current.status !== 'shipped') {
      return res.status(409).json({ error: 'Only an order that is marked shipped can be changed to sent without tracking' });
    }
    const was = typeof current.trackingNumber === 'string' ? current.trackingNumber.trim() : '';
    if (!was) return res.status(409).json({ error: 'This order has no tracking number to remove' });
    const order = await Order.findOneAndUpdate({ _id: req.params.id, status: 'shipped', trackingNumber: current.trackingNumber }, {
      $set: { untracked: true },
      $unset: { trackingNumber: '', trackingUrl: '', trackingLatest: '' },
      $push: { statusHistory: { status: 'shipped', note: `Tracking number removed (it was "${was}"): sent without tracking`, timestamp: new Date() } },
    }, { returnDocument: 'after' }).populate('user', 'firstName lastName email');
    if (!order) return res.status(409).json({ error: 'Order changed while this was being saved' });
    res.json({ order });
  } catch { res.status(500).json({ error: 'Failed to remove the tracking number' }); }
});

// A paid order with a Stripe line no product matched is born fulfillment-blocked (routes/stripe.js): no tracking, no "shipped",
// no label until the owner has checked the payment in Stripe. This records that check and releases the order to the normal
// shipping actions. Only a still-blocked order is changed (the condition is part of the write), and the history says so.
router.post('/orders/:id/fulfillment-review', [
  param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid order ID'),
  body('note').optional({ values: 'falsy' }).isString().trim().isLength({ max: 300 }),
], validate, async (req, res) => {
  try {
    const current = await Order.findById(req.params.id).select('status paymentStatus fulfillmentBlocked');
    if (!current) return res.status(404).json({ error: 'Order not found' });
    if (current.fulfillmentBlocked !== true) return res.status(409).json({ error: 'This order is not waiting for a payment review' });
    // A cancelled, refunded or still unpaid order cannot ship whatever the flag says, and a "released" line on it would mislead.
    if (current.paymentStatus !== 'paid' || !['pending', 'processing'].includes(current.status)) return res.status(409).json({ error: 'Only a paid order that is still open can be released for fulfillment' });
    // `note` is optional and so is the body: a POST with none leaves req.body undefined.
    const note = typeof req.body?.note === 'string' && req.body.note ? `: ${req.body.note}` : '';
    const order = await Order.findOneAndUpdate({ _id: req.params.id, status: current.status, paymentStatus: 'paid', fulfillmentBlocked: true }, {
      $set: { fulfillmentBlocked: false },
      $push: { statusHistory: { status: current.status, note: `Unmatched Stripe item(s) reviewed by ${req.user?.firstName || 'the owner'} and released for fulfillment${note}`.slice(0, 480), timestamp: new Date() } },
    }, { returnDocument: 'after' }).populate('user', 'firstName lastName email');
    if (!order) return res.status(409).json({ error: 'Order changed while this was being saved' });
    res.json({ order });
  } catch { res.status(500).json({ error: 'Failed to release the order for fulfillment' }); }
});

// PATCH /api/admin/orders/:id/status
router.patch(
  '/orders/:id/status',
  [
    param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid order ID'),
    body('status')
      .isIn(ORDER_STATUSES.filter((status) => status !== 'refunded'))
      .withMessage('Invalid status'),
    body('trackingNumber').optional().trim().isLength({ max: 100 }),
    body('note').optional().trim().isLength({ max: 500 }),
    // true = "I am sending this one without a tracking number" (the Terms let the shop choose the service). Never assumed.
    body('noTracking').optional().isBoolean().toBoolean(),
  ],
  validate,
  async (req, res) => {
    try {
      const { status, trackingNumber, note, noTracking } = req.body;
      const current = await Order.findById(req.params.id).select('status paymentStatus trackingNumber fulfillmentBlocked');
      if (!current) return res.status(404).json({ error: 'Order not found' });
      if (current.fulfillmentBlocked && ['shipped', 'delivered'].includes(status)) return res.status(409).json({ error: 'This paid order contains an unmatched Stripe item and must be reviewed before fulfillment' });
      if (!canTransitionOrder(current.status, status, current.paymentStatus)) {
        return res.status(409).json({ error: `Cannot change order from ${current.status} to ${status}` });
      }
      // A shipped order gives the buyer a carrier number they can follow, unless the owner says this one goes without
      // tracking (noTracking: true): then the order is marked untracked and the buyer's email says so.
      // Keep an already-saved number usable for legacy/admin retries.
      const cleanTrackingNumber = typeof trackingNumber === 'string' ? trackingNumber.trim() : '';
      const existingTrackingNumber = typeof current.trackingNumber === 'string' ? current.trackingNumber.trim() : '';
      const shippedTrackingNumber = cleanTrackingNumber || existingTrackingNumber;
      const untracked = status === 'shipped' && !shippedTrackingNumber && noTracking === true;
      if (status === 'shipped' && !shippedTrackingNumber && !untracked) {
        return res.status(422).json({ error: 'Tracking number is required before marking an order shipped (or choose to ship without tracking)' });
      }
      const updates = {
        status,
        $push: {
          statusHistory: {
            status,
            note: note || (untracked ? 'Shipped without a tracking number' : `Status updated to ${status}`),
            timestamp: new Date(),
          },
        },
      };

      if (status === 'shipped') {
        if (shippedTrackingNumber) updates.trackingNumber = shippedTrackingNumber;
        else updates.untracked = true;
      } else if (cleanTrackingNumber) updates.trackingNumber = cleanTrackingNumber;
      if (status === 'shipped') { updates.shippedAt = new Date(); updates['shippingNotification.status'] = 'pending'; }
      if (status === 'delivered') updates.deliveredAt = new Date();
      if (status === 'cancelled') updates.cancelledAt = new Date();

      let order;
      if (status === 'cancelled') {
        const cancelledId = await cancelOrderAndRestoreStock(req.params.id, updates, {
          status: current.status,
          paymentStatus: current.paymentStatus,
        });
        if (!cancelledId) return res.status(409).json({ error: 'Order changed while this update was being applied' });
        order = await Order.findById(cancelledId)
          .populate('user', 'firstName lastName email');
      } else {
        order = await Order.findOneAndUpdate({
          _id: req.params.id,
          status: current.status,
          paymentStatus: current.paymentStatus,
        }, updates, { returnDocument: 'after' })
          .populate('user', 'firstName lastName email');
      }

      if (!order) return res.status(409).json({ error: 'Order changed while this update was being applied' });

      // Send shipping notification
      let shippingNotification;
      if (status === 'shipped') {
        shippingNotification = await notifyShipment(order);
        // Queue the "how was your order?" email for after delivery.
        try {
          const request = await scheduleReviewRequest(order);
          if (request.status === 'skipped') {
            console.log(`Review email not queued for ${order.orderNumber}: ${request.reason}`);
          } else {
            console.log(`Review email ${request.status} for ${order.orderNumber}: ${request.scheduledFor.toISOString()}`);
          }
        } catch (reviewErr) {
          console.error('Review request email failed:', reviewErr.message);
        }
      }

      const fresh = status === 'shipped'
        ? await Order.findById(order._id).populate('user', 'firstName lastName email')
        : null;
      res.json({ order: fresh || order, ...(shippingNotification ? { shippingNotification } : {}) });
    } catch (err) {
      res.status(500).json({ error: 'Failed to update order status' });
    }
  }
);

// ─── Interac e-Transfer orders (utils/etransfer.js) ───────────────────────────
// The money arrives in the owner's bank, outside the site, so these two actions are how the order learns of it.
const sendEtransferError = (res, err, fallback) => {
  if (err instanceof EtransferError) return res.status(err.status).json({ error: err.publicMessage, ...(err.code ? { code: err.code } : {}) });
  console.error(fallback, err);
  return res.status(500).json({ error: fallback });
};

// POST /api/admin/orders/:id/etransfer/received — "I saw the deposit": only this makes the order paid and shippable.
router.post(
  '/orders/:id/etransfer/received',
  [
    param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid order ID'),
    body('amount').isFloat({ gt: 0, max: 100000 }).withMessage('Enter the amount you received').toFloat(),
    body('confirmation').optional({ values: 'falsy' }).isString().trim().isLength({ max: 60 }),
    body('note').optional({ values: 'falsy' }).isString().trim().isLength({ max: 300 }),
    body('acceptDifferentAmount').optional().isBoolean().toBoolean(),
  ],
  validate,
  async (req, res) => {
    try {
      await markEtransferReceived(req.params.id, {
        amount: req.body.amount,
        confirmation: req.body.confirmation,
        note: req.body.note,
        acceptDifferentAmount: req.body.acceptDifferentAmount === true,
        admin: req.user,
      });
      const order = await Order.findById(req.params.id).populate('user', 'firstName lastName email phone').lean();
      res.json({ order });
    } catch (err) {
      sendEtransferError(res, err, 'Failed to mark the e-Transfer received');
    }
  }
);

// POST /api/admin/orders/:id/etransfer/refund — record that the money was sent back (do the e-Transfer first).
router.post(
  '/orders/:id/etransfer/refund',
  [
    param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid order ID'),
    body('note').optional({ values: 'falsy' }).isString().trim().isLength({ max: 300 }),
  ],
  validate,
  async (req, res) => {
    try {
      await recordEtransferRefund(req.params.id, { note: req.body.note, admin: req.user });
      const order = await Order.findById(req.params.id).populate('user', 'firstName lastName email phone').lean();
      res.json({ order });
    } catch (err) {
      sendEtransferError(res, err, 'Failed to record the refund');
    }
  }
);

const REVIEW_REQUEST_SKIPPED = {
  'not-reviewable': 'Only paid orders that have shipped can get a review email.',
  'no-email': 'This order has no email address.',
  'opted-out': 'This customer unsubscribed from review emails.',
  'already-requested': 'A review email was already sent or scheduled for this order.',
};

// POST /api/admin/orders/:id/review-request — send the review email now
// (for orders shipped before review emails existed, or a failed attempt).
router.post(
  '/orders/:id/review-request',
  [param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid order ID')],
  validate,
  async (req, res) => {
    try {
      const order = await Order.findById(req.params.id).populate('user', 'firstName lastName email');
      if (!order) return res.status(404).json({ error: 'Order not found' });
      const request = await scheduleReviewRequest(order, { sendAt: new Date() });
      if (request.status === 'skipped') {
        return res.status(409).json({ error: REVIEW_REQUEST_SKIPPED[request.reason] });
      }
      const updated = await Order.findById(order._id)
        .populate('user', 'firstName lastName email phone')
        .lean();
      res.json({ order: updated, reviewRequest: request });
    } catch (err) {
      console.error('Review request email failed:', err.message);
      res.status(502).json({ error: 'The review email could not be sent. Try again in a minute.' });
    }
  }
);

// ─── USER MANAGEMENT ──────────────────────────────────────────────────────────

// GET /api/admin/users
router.get(
  '/users',
  [
    queryValidator('page').optional().isInt({ min: 1 }).toInt(),
    queryValidator('limit').optional().isInt({ min: 1, max: 100 }).toInt(),
    queryValidator('search').optional().trim(),
    queryValidator('role').optional().isIn(['customer', 'admin']),
  ],
  validate,
  async (req, res) => {
    try {
      const { page = 1, limit = 20, search, role } = req.query;
      const filter = {};
      if (role) filter.role = role;
      if (search) {
        const escaped = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        filter.$or = [
          { email: { $regex: escaped, $options: 'i' } },
          { firstName: { $regex: escaped, $options: 'i' } },
          { lastName: { $regex: escaped, $options: 'i' } },
        ];
      }

      const skip = (page - 1) * limit;
      const [users, total] = await Promise.all([
        User.find(filter)
          .select('_id email firstName lastName phone role isActive isEmailVerified createdAt')
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        User.countDocuments(filter),
      ]);

      res.json({
        users,
        pagination: { page, total, pages: Math.ceil(total / limit) },
      });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch users' });
    }
  }
);

// PATCH /api/admin/users/:id
router.patch(
  '/users/:id',
  denyDeviceSession,
  [
    param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid user ID'),
    body('role').optional().isIn(['customer', 'admin']).withMessage('Invalid role'),
    body('isActive').optional().isBoolean().withMessage('isActive must be boolean'),
  ],
  validate,
  async (req, res) => {
    try {
      // SECURITY: Prevent admin from demoting themselves
      if (req.params.id === req.user._id.toString() && req.body.role === 'customer') {
        return res.status(400).json({ error: 'You cannot remove your own admin role' });
      }
      // SECURITY: Prevent admin from deactivating themselves
      if (req.params.id === req.user._id.toString() && req.body.isActive === false) {
        return res.status(400).json({ error: 'You cannot deactivate your own account' });
      }

      const { role, isActive } = req.body;
      const updates = {};
      if (role !== undefined) updates.role = role;
      if (isActive !== undefined) updates.isActive = isActive;

      if (Object.keys(updates).length === 0) {
        return res.status(400).json({ error: 'No valid fields to update' });
      }

      const user = await User.findByIdAndUpdate(
        req.params.id,
        { $set: updates, $inc: { authVersion: 1 } },
        { returnDocument: 'after', runValidators: true },
      );
      if (!user) return res.status(404).json({ error: 'User not found' });
      res.json({ user });
    } catch (err) {
      res.status(500).json({ error: 'Failed to update user' });
    }
  }
);

// GET /api/admin/users/:id/orders
router.get(
  '/users/:id/orders',
  [param('id').custom((v) => isValidObjectId(v)).withMessage('Invalid user ID')],
  validate,
  async (req, res) => {
    try {
      const orders = await Order.find({ user: req.params.id })
        .sort({ createdAt: -1 })
        .limit(20)
        .lean();
      res.json({ orders });
    } catch (err) {
      res.status(500).json({ error: 'Failed to fetch user orders' });
    }
  }
);

module.exports = router;
