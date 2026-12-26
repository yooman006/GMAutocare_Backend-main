// routes/estimateRoutes.js
//
// Estimates (quotations) without GST.
//  - Numbers: EST-0001, EST-0002, ... (atomic counter, continuous)
//  - Stored year-wise: estimates_2026, estimates_2027, ... (created automatically)
//  - Prices are stored exactly as entered; totals are recalculated on the server.
//  - Estimates never change stock and are not part of revenue / invoice reports.
const express = require('express');
const router = express.Router();
const store = require('../services/estimateStore');
const { buildListFilter } = require('../services/queryHelpers');

const SUMMARY_FIELDS = {
  estimateNumber: 1, customerName: 1, customerPhone: 1, carModel: 1, carNumber: 1,
  usageReading: 1, estimateDate: 1, grandTotal: 1, createdAt: 1, isPending: 1, pendingAmount: 1
};

const MAX_NUMBER_ATTEMPTS = 3;

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function emptyToNull(v) {
  if (v === undefined || v === null) return null;
  const s = String(v).trim();
  return s === '' ? null : s;
}

// Cleans the request body and recalculates every total from price x quantity
function buildEstimateFields(body) {
  // Rates are kept unrounded: an edited total (e.g. 1000 for qty 3) gives rate 333.333...,
  // and the total must stay exactly what was entered.
  const items = (Array.isArray(body.items) ? body.items : []).map(i => {
    const price = Number(i.price) || 0;
    const quantity = parseInt(i.quantity) || 0;
    return {
      materialCode: i.materialCode || '',
      dimension: i.dimension,
      pattern: i.pattern,
      price,
      quantity,
      totalAmount: round2(price * quantity)
    };
  });
  const services = (Array.isArray(body.services) ? body.services : []).map(s => {
    const rate = Number(s.rate) || 0;
    const quantity = parseInt(s.quantity) || 0;
    return {
      serviceType: s.serviceType,
      quantity,
      rate,
      totalAmount: round2(rate * quantity)
    };
  });
  const itemsTotal = round2(items.reduce((sum, i) => sum + i.totalAmount, 0));
  const servicesTotal = round2(services.reduce((sum, s) => sum + s.totalAmount, 0));
  const grandTotal = round2(itemsTotal + servicesTotal);
  const reading = body.usageReading === '' || body.usageReading === null || body.usageReading === undefined
    ? null : Number(body.usageReading);

  // Payment method works like on a bill: cash / online = full amount, both = split given by the user
  const paymentMethod = ['cash', 'online', 'both'].includes(body.paymentMethod) ? body.paymentMethod : 'cash';
  const pd = body.paymentDetails || {};
  const paymentDetails = {
    cashAmount: paymentMethod === 'cash' ? grandTotal : paymentMethod === 'both' ? round2(pd.cashAmount) : 0,
    onlineAmount: paymentMethod === 'online' ? grandTotal : paymentMethod === 'both' ? round2(pd.onlineAmount) : 0,
    onlineReference: paymentMethod === 'cash' ? null : emptyToNull(pd.onlineReference)
  };

  return {
    paymentMethod,
    paymentDetails,
    customerName: body.customerName,
    customerPhone: emptyToNull(body.customerPhone),
    carModel: emptyToNull(body.carModel),
    carNumber: emptyToNull(body.carNumber),
    usageReading: isNaN(reading) ? null : reading,
    estimateDate: new Date(body.estimateDate),
    items,
    services,
    itemsTotal,
    servicesTotal,
    grandTotal
  };
}

function validate(fields) {
  if (!fields.customerName || !String(fields.customerName).trim()) return 'Customer name is required';
  if (isNaN(fields.estimateDate.getTime())) return 'A valid estimate date is required';
  if (!fields.items.length && !fields.services.length) return 'Add at least one tyre or service';
  if (fields.paymentMethod === 'both') {
    const { cashAmount, onlineAmount } = fields.paymentDetails;
    if (cashAmount < 0 || onlineAmount < 0 || Math.abs(cashAmount + onlineAmount - fields.grandTotal) > 0.01) {
      return `Cash + online amounts must equal the total: ${fields.grandTotal.toFixed(2)}`;
    }
  }
  return null;
}

function sendError(res, error, fallbackMessage) {
  console.error(fallbackMessage, error);
  if (error.name === 'ValidationError') {
    return res.status(400).json({ error: error.message });
  }
  res.status(500).json({ error: fallbackMessage });
}

// Next estimate number (preview; the number is reserved when the estimate is saved)
router.get('/next-number', async (req, res) => {
  try {
    const { number, nextNumber } = await store.peekNextNumber();
    res.json({ estimateNumber: number, nextNumber });
  } catch (error) {
    sendError(res, error, 'Failed to get next estimate number');
  }
});

// List estimates: ?page=1&limit=15 (limit=all for everything), &fields=summary,
// &name=&phone=&carNumber=&date=  or  &from=&to=,  &pending=true for pending estimates only
router.get('/list', async (req, res) => {
  try {
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const limit = req.query.limit === 'all' ? null : parseInt(req.query.limit) || 15;
    const skip = limit ? (page - 1) * limit : 0;
    const filter = buildListFilter(req.query, 'estimateDate');
    if (req.query.pending === 'true') {
      // Same rule as the billing pending list
      filter.isPending = true;
      filter.pendingAmount = { $gt: 0 };
    }
    const projection = req.query.fields === 'summary' ? SUMMARY_FIELDS : null;

    const [estimates, total] = await Promise.all([
      store.findAll({ filter, sort: { createdAt: -1 }, skip, limit, projection }),
      store.countAll(filter)
    ]);

    res.json({
      estimates,
      total,
      currentPage: limit ? page : 1,
      totalPages: limit ? Math.ceil(total / limit) : 1
    });
  } catch (error) {
    sendError(res, error, 'Failed to fetch estimates');
  }
});

// Get one estimate by number
router.get('/:estimateNumber', async (req, res) => {
  try {
    const found = await store.locate(req.params.estimateNumber);
    if (!found) return res.status(404).json({ error: 'Estimate not found' });
    res.json(found.doc);
  } catch (error) {
    sendError(res, error, 'Failed to fetch estimate');
  }
});

// Create estimate -> saved in the year collection of its date; number assigned here
router.post('/create', async (req, res) => {
  try {
    const fields = buildEstimateFields(req.body);
    const problem = validate(fields);
    if (problem) return res.status(400).json({ error: problem });

    const YearEstimate = await store.getYearModel(store.yearOf(fields.estimateDate));

    for (let attempt = 1; attempt <= MAX_NUMBER_ATTEMPTS; attempt++) {
      const estimateNumber = await store.takeNextNumber();

      if (await store.locate(estimateNumber, { projection: { _id: 1 } })) {
        await store.syncCounter();
        continue;
      }

      const estimate = new YearEstimate({ ...fields, estimateNumber });
      try {
        await estimate.save();
      } catch (error) {
        if (error.code === 11000 && attempt < MAX_NUMBER_ATTEMPTS) {
          await store.syncCounter();
          continue;
        }
        throw error;
      }
      return res.status(201).json({ message: 'Estimate created successfully', estimate });
    }

    res.status(500).json({ error: 'Could not assign an estimate number, please try again' });
  } catch (error) {
    sendError(res, error, 'Failed to create estimate');
  }
});

// Update estimate (customer details, date, tyres, services). The number never changes.
router.put('/update/:estimateNumber', async (req, res) => {
  try {
    const found = await store.locate(req.params.estimateNumber, { projection: { _id: 1 } });
    if (!found) return res.status(404).json({ error: 'Estimate not found' });

    const fields = buildEstimateFields(req.body);
    const problem = validate(fields);
    if (problem) return res.status(400).json({ error: problem });

    const estimate = await found.Model.findOneAndUpdate(
      { estimateNumber: req.params.estimateNumber },
      { $set: fields },
      { new: true, runValidators: true }
    );
    res.json({ message: 'Estimate updated successfully', estimate });
  } catch (error) {
    sendError(res, error, 'Failed to update estimate');
  }
});

// Mark estimate as pending / paid (same as PATCH /api/invoices/:invoiceNumber/pending)
router.patch('/:estimateNumber/pending', async (req, res) => {
  try {
    const found = await store.locate(req.params.estimateNumber, { projection: { _id: 1 } });
    if (!found) return res.status(404).json({ error: 'Estimate not found' });

    const amount = Math.max(round2(req.body.pendingAmount), 0);
    const estimate = await found.Model.findOneAndUpdate(
      { estimateNumber: req.params.estimateNumber },
      { pendingAmount: amount, isPending: Boolean(req.body.isPending) && amount > 0 },
      { new: true }
    );
    res.json({ message: 'Pending status updated successfully', estimate });
  } catch (error) {
    sendError(res, error, 'Failed to update pending status');
  }
});

// Delete estimate (if it was the latest, its number is reused by the next estimate)
router.delete('/delete/:estimateNumber', async (req, res) => {
  try {
    const found = await store.locate(req.params.estimateNumber, { projection: { _id: 1 } });
    if (!found) return res.status(404).json({ error: 'Estimate not found' });

    await found.Model.deleteOne({ _id: found.doc._id });
    await store.releaseNumberIfLatest(req.params.estimateNumber);
    res.json({ message: 'Estimate deleted successfully' });
  } catch (error) {
    sendError(res, error, 'Failed to delete estimate');
  }
});

module.exports = router;
