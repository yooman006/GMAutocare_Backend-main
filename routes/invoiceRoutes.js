// routes/invoiceRoutes.js
//
// Same URLs and response shapes as before. Differences are internal:
//  - Existing bills are read from the original "invoices" collection (unchanged).
//  - New bills are saved into the year collection for their invoice date (invoices_2026, ...).
//  - Invoice numbers come from an atomic counter (no more scanning every invoice).
//  - Queries return plain objects (lean), and list screens can ask for summary fields only.
const express = require('express');
const router = express.Router();
const store = require('../services/invoiceStore');

// Fields needed by list screens (customer list table, billing autofill). Line items are left out;
// they are loaded when a single invoice is opened.
const SUMMARY_FIELDS = {
  invoiceNumber: 1, customerName: 1, customerPhone: 1, customerGST: 1, carModel: 1, carNumber: 1,
  usageReading: 1, invoiceDate: 1, grandTotal: 1, totalAmount: 1, paymentMethod: 1, paymentDetails: 1,
  isPending: 1, pendingAmount: 1, createdAt: 1
};

function projectionFor(req) {
  return req.query.fields === 'summary' ? SUMMARY_FIELDS : null;
}

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function containsInsensitive(text) {
  return { $regex: escapeRegex(text.trim()), $options: 'i' };
}

// Optional filters for /list (used by the customer list search instead of downloading every invoice)
function buildListFilter(query) {
  const filter = {};
  if (query.name && query.name.trim()) filter.customerName = containsInsensitive(query.name);
  if (query.phone && query.phone.trim()) filter.customerPhone = containsInsensitive(query.phone);
  if (query.carNumber && query.carNumber.trim()) filter.carNumber = containsInsensitive(query.carNumber);
  if (query.date && /^\d{4}-\d{2}-\d{2}$/.test(query.date)) {
    const start = new Date(`${query.date}T00:00:00.000Z`);
    const end = new Date(start.getTime() + 24 * 60 * 60 * 1000);
    filter.invoiceDate = { $gte: start, $lt: end };
  } else if (/^\d{4}-\d{2}-\d{2}$/.test(query.from || '') || /^\d{4}-\d{2}-\d{2}$/.test(query.to || '')) {
    // Date range (inclusive, whole days in UTC), e.g. ?from=2026-11-01&to=2026-11-30
    filter.invoiceDate = {};
    if (/^\d{4}-\d{2}-\d{2}$/.test(query.from || '')) {
      filter.invoiceDate.$gte = new Date(`${query.from}T00:00:00.000Z`);
    }
    if (/^\d{4}-\d{2}-\d{2}$/.test(query.to || '')) {
      filter.invoiceDate.$lt = new Date(new Date(`${query.to}T00:00:00.000Z`).getTime() + 24 * 60 * 60 * 1000);
    }
  }
  return filter;
}

// === SPECIFIC ROUTES FIRST (before parameter routes) ===

// Get next invoice number (preview; the number is reserved when the bill is saved)
router.get('/next-number', async (req, res) => {
  try {
    const { invoiceNumber, nextNumber } = await store.peekNextNumber();
    res.json({ invoiceNumber, nextNumber });
  } catch (error) {
    console.error('Error getting next invoice number:', error);
    res.status(500).json({ error: 'Failed to get next invoice number' });
  }
});

// Get regular customers
router.get('/regular-customers', async (req, res) => {
  try {
    const minInvoices = parseInt(req.query.minInvoices) || 3;

    const result = await store.aggregateAll(
      [
        { $match: { customerName: { $ne: null } } },
        { $project: { customerName: 1, invoiceDate: 1 } }
      ],
      [
        { $group: { _id: '$customerName', count: { $sum: 1 }, latestDate: { $max: '$invoiceDate' } } },
        { $match: { count: { $gte: minInvoices } } },
        { $sort: { count: -1 } }
      ]
    );

    // Optional paging (?page=1&limit=15): return only that page of invoices plus the total
    const limit = parseInt(req.query.limit) || null;
    const page = Math.max(parseInt(req.query.page) || 1, 1);
    const total = result.reduce((sum, c) => sum + c.count, 0);

    const customerNames = result.map(c => c._id);
    const invoices = customerNames.length
      ? await store.findAll({
        filter: { customerName: { $in: customerNames } },
        sort: limit ? { invoiceDate: -1, createdAt: -1 } : { invoiceDate: -1 },
        skip: limit ? (page - 1) * limit : 0,
        limit,
        projection: projectionFor(req)
      })
      : [];

    res.json({
      success: true,
      count: invoices.length,
      ...(limit ? { total, page, totalPages: Math.ceil(total / limit) } : {}),
      invoices,
      // Per-customer stats only in the full (unpaged) response, to keep pages small
      ...(limit ? {} : {
        customerStats: result.map(c => ({
          name: c._id,
          totalInvoices: c.count,
          latestDate: c.latestDate
        }))
      })
    });
  } catch (error) {
    console.error('Error fetching regular customers:', error);
    res.status(500).json({
      success: false,
      error: 'Failed to fetch regular customers',
      details: error.message
    });
  }
});

// Get invoices list
//   ?page=1&limit=15        paginated (limit=all for everything)
//   &fields=summary         only the fields list screens need
//   &name=&phone=&date=&carNumber=   optional search filters
//   &from=YYYY-MM-DD&to=YYYY-MM-DD   optional invoice date range (revenue page)
router.get('/list', async (req, res) => {
  try {
    const page = parseInt(req.query.page) || 1;
    const limit = req.query.limit === 'all' ? null : parseInt(req.query.limit) || 10;
    const skip = limit ? (page - 1) * limit : 0;
    const filter = buildListFilter(req.query);

    const [invoices, total] = await Promise.all([
      store.findAll({ filter, sort: { createdAt: -1 }, skip, limit, projection: projectionFor(req) }),
      store.countAll(filter)
    ]);

    res.json({
      invoices,
      totalPages: limit ? Math.ceil(total / limit) : 1,
      currentPage: limit ? page : 1,
      total
    });
  } catch (error) {
    console.error('Error fetching invoices:', error);
    res.status(500).json({ error: 'Failed to fetch invoices' });
  }
});

// Get payment summary report
router.get('/reports/payment-summary', async (req, res) => {
  try {
    const { startDate, endDate } = req.query;

    let dateFilter = {};
    if (startDate && endDate) {
      dateFilter = {
        invoiceDate: {
          $gte: new Date(startDate),
          $lte: new Date(endDate)
        }
      };
    }

    const paymentSummary = await store.aggregateAll(
      [
        { $match: dateFilter },
        { $project: { paymentMethod: 1, grandTotal: 1, paymentDetails: 1 } }
      ],
      [
        {
          $group: {
            _id: '$paymentMethod',
            totalAmount: { $sum: '$grandTotal' },
            totalCash: { $sum: '$paymentDetails.cashAmount' },
            totalOnline: { $sum: '$paymentDetails.onlineAmount' },
            count: { $sum: 1 }
          }
        }
      ]
    );

    const overallTotals = paymentSummary.reduce((acc, curr) => {
      acc.totalAmount += curr.totalAmount;
      acc.totalCash += curr.totalCash;
      acc.totalOnline += curr.totalOnline;
      acc.count += curr.count;
      return acc;
    }, { totalAmount: 0, totalCash: 0, totalOnline: 0, count: 0 });

    res.json({
      paymentSummary,
      overallTotals,
      dateRange: { startDate, endDate }
    });
  } catch (error) {
    console.error('Error fetching payment summary:', error);
    res.status(500).json({ error: 'Failed to fetch payment summary' });
  }
});

// Get pending invoices list
router.get('/pending/list', async (req, res) => {
  try {
    const pendingInvoices = await store.findAll({
      filter: { isPending: true, pendingAmount: { $gt: 0 } },
      sort: { invoiceDate: -1 },
      projection: projectionFor(req)
    });

    res.json({
      count: pendingInvoices.length,
      totalPendingAmount: pendingInvoices.reduce((sum, inv) => sum + inv.pendingAmount, 0),
      invoices: pendingInvoices
    });
  } catch (error) {
    console.error('Error fetching pending invoices:', error);
    res.status(500).json({ error: 'Failed to fetch pending invoices' });
  }
});

// Get cars usage summary
router.get('/cars/usage-summary', async (req, res) => {
  try {
    const carsWithReadings = await store.aggregateAll(
      [
        { $match: { carNumber: { $nin: [null, ''] }, usageReading: { $ne: null } } },
        {
          $project: {
            carNumber: 1, customerName: 1, carModel: 1, invoiceNumber: 1, invoiceDate: 1, usageReading: 1
          }
        }
      ],
      [
        { $sort: { invoiceDate: -1 } },
        { $group: { _id: '$carNumber', latestInvoice: { $first: '$$ROOT' } } },
        {
          $project: {
            carNumber: '$_id',
            customerName: '$latestInvoice.customerName',
            carModel: '$latestInvoice.carModel',
            invoiceNumber: '$latestInvoice.invoiceNumber',
            invoiceDate: '$latestInvoice.invoiceDate',
            latestReading: '$latestInvoice.usageReading'
          }
        },
        { $sort: { invoiceDate: -1 } }
      ]
    );

    res.json({
      totalCars: carsWithReadings.length,
      cars: carsWithReadings
    });
  } catch (error) {
    console.error('Error fetching cars usage summary:', error);
    res.status(500).json({ error: 'Failed to fetch cars usage summary' });
  }
});

// === SEARCH AND USAGE ROUTES ===

// Search invoices
router.get('/search/:query', async (req, res) => {
  try {
    const query = req.params.query;
    const rx = containsInsensitive(query);
    const or = [
      { invoiceNumber: rx },
      { customerName: rx },
      { customerPhone: rx },
      { customerGST: rx },
      { carNumber: rx },
      { carModel: rx },
      { 'paymentDetails.onlineReference': rx }
    ];
    if (query.trim() !== '' && !isNaN(query)) or.push({ usageReading: Number(query) });

    const invoices = await store.findAll({ filter: { $or: or }, sort: { createdAt: -1 } });
    res.json(invoices);
  } catch (error) {
    console.error('Error searching invoices:', error);
    res.status(500).json({ error: 'Failed to search invoices' });
  }
});

const USAGE_FIELDS = { invoiceNumber: 1, invoiceDate: 1, usageReading: 1, customerName: 1, carModel: 1 };

// Get usage readings for a specific car
router.get('/usage/:carNumber', async (req, res) => {
  try {
    const carNumber = req.params.carNumber;
    const invoices = await store.findAll({
      filter: { carNumber, usageReading: { $ne: null } },
      sort: { invoiceDate: -1 },
      projection: USAGE_FIELDS
    });

    if (!invoices.length) {
      return res.status(404).json({ error: 'No usage readings found for this car number' });
    }

    res.json({
      carNumber,
      totalReadings: invoices.length,
      readings: invoices
    });
  } catch (error) {
    console.error('Error fetching usage readings:', error);
    res.status(500).json({ error: 'Failed to fetch usage readings' });
  }
});

// Get latest usage reading for a car
router.get('/usage/:carNumber/latest', async (req, res) => {
  try {
    const carNumber = req.params.carNumber;
    const [latestInvoice] = await store.findAll({
      filter: { carNumber, usageReading: { $ne: null } },
      sort: { invoiceDate: -1 },
      limit: 1,
      projection: USAGE_FIELDS
    });

    if (!latestInvoice) {
      return res.status(404).json({ error: 'No usage readings found for this car number' });
    }

    res.json({
      carNumber,
      invoiceNumber: latestInvoice.invoiceNumber,
      invoiceDate: latestInvoice.invoiceDate,
      customerName: latestInvoice.customerName,
      carModel: latestInvoice.carModel,
      latestReading: latestInvoice.usageReading
    });
  } catch (error) {
    console.error('Error fetching latest usage reading:', error);
    res.status(500).json({ error: 'Failed to fetch latest usage reading' });
  }
});

// === PARAMETER ROUTES LAST ===

// Get invoice by number (looks in the year collections and the original collection)
router.get('/:invoiceNumber', async (req, res) => {
  try {
    const found = await store.locate(req.params.invoiceNumber);
    if (!found) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    res.json(found.invoice);
  } catch (error) {
    console.error('Error fetching invoice:', error);
    res.status(500).json({ error: 'Failed to fetch invoice' });
  }
});

// === POST/PUT/PATCH/DELETE ROUTES ===

// Process payment details based on payment method
function processPaymentDetails(paymentMethod, grandTotal, paymentDetails = {}) {
  const result = {
    cashAmount: 0,
    onlineAmount: 0,
    onlineReference: paymentDetails.onlineReference || null
  };

  switch (paymentMethod) {
    case 'cash':
      result.cashAmount = parseFloat(grandTotal.toFixed(2));
      break;
    case 'online':
      result.onlineAmount = parseFloat(grandTotal.toFixed(2));
      break;
    case 'both': {
      result.cashAmount = paymentDetails.cashAmount || 0;
      result.onlineAmount = paymentDetails.onlineAmount || 0;

      const totalPayment = parseFloat((result.cashAmount + result.onlineAmount).toFixed(2));
      const expectedTotal = parseFloat(grandTotal.toFixed(2));

      if (Math.abs(totalPayment - expectedTotal) > 0.01) {
        throw new Error(`Payment amounts (Cash: ${result.cashAmount}, Online: ${result.onlineAmount}) must equal grand total: ${expectedTotal}`);
      }
      break;
    }
    default:
      throw new Error('Invalid payment method');
  }

  return result;
}

const MAX_NUMBER_ATTEMPTS = 3;

// Create new invoice -> saved in the year collection of its invoice date.
// The invoice number is assigned here atomically (the number sent by the browser is only a preview),
// and returned in the response.
router.post('/create', async (req, res) => {
  try {
    const {
      customerName,
      customerPhone,
      carModel,
      carNumber,
      usageReading,
      customerGST,
      paymentMethod,
      paymentDetails,
      invoiceDate,
      items,
      services,
      itemsSubtotal,
      servicesSubtotal,
      totalAmount,
      cgstAmount,
      sgstAmount,
      grandTotal
    } = req.body;

    let processedPaymentDetails;
    try {
      processedPaymentDetails = processPaymentDetails(paymentMethod, grandTotal, paymentDetails);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    const YearInvoice = await store.getYearModel(store.invoiceYear(invoiceDate));

    for (let attempt = 1; attempt <= MAX_NUMBER_ATTEMPTS; attempt++) {
      const invoiceNumber = await store.takeNextNumber();

      // Safety net: never reuse a number that already exists in any collection
      if (await store.locate(invoiceNumber, { projection: { _id: 1 } })) {
        await store.syncCounter();
        continue;
      }

      const newInvoice = new YearInvoice({
        invoiceNumber,
        customerName,
        customerPhone,
        carModel,
        carNumber,
        usageReading,
        customerGST,
        paymentMethod,
        paymentDetails: processedPaymentDetails,
        invoiceDate: new Date(invoiceDate),
        items,
        services,
        itemsSubtotal: itemsSubtotal || 0,
        servicesSubtotal: servicesSubtotal || 0,
        totalAmount,
        cgstAmount: cgstAmount || 0,
        sgstAmount: sgstAmount || 0,
        grandTotal,
        createdAt: new Date()
      });

      try {
        await newInvoice.save();
      } catch (error) {
        if (error.code === 11000 && attempt < MAX_NUMBER_ATTEMPTS) {
          await store.syncCounter();
          continue;
        }
        throw error;
      }

      return res.status(201).json({
        message: 'Invoice created successfully',
        invoice: newInvoice
      });
    }

    res.status(500).json({ error: 'Could not assign an invoice number, please try again' });
  } catch (error) {
    console.error('Error creating invoice:', error);
    if (error.name === 'ValidationError') {
      res.status(400).json({ error: error.message });
    } else {
      res.status(500).json({ error: 'Failed to create invoice' });
    }
  }
});

// Update invoice by invoiceNumber
router.put('/update/:invoiceNumber', async (req, res) => {
  try {
    const updateData = { ...req.body };
    const { bulkUpdate } = updateData;

    const found = await store.locate(req.params.invoiceNumber);
    if (!found) {
      return res.status(404).json({ error: 'Invoice not found' });
    }
    const { Model, invoice: existingInvoice } = found;

    if (bulkUpdate) {
      const { customerName, updatePhone, updateGST } = bulkUpdate;
      const bulkUpdates = {};

      if (updatePhone && updateData.customerPhone) {
        bulkUpdates.customerPhone = updateData.customerPhone;
      }
      if (updateGST && updateData.customerGST) {
        bulkUpdates.customerGST = updateData.customerGST;
      }

      if (Object.keys(bulkUpdates).length > 0) {
        await store.updateManyAll({ customerName }, { $set: bulkUpdates });
      }
    }

    if (updateData.paymentMethod || updateData.paymentDetails) {
      const grandTotal = updateData.grandTotal || existingInvoice.grandTotal;
      const paymentMethod = updateData.paymentMethod || existingInvoice.paymentMethod;

      try {
        updateData.paymentDetails = processPaymentDetails(paymentMethod, grandTotal, updateData.paymentDetails);
      } catch (error) {
        return res.status(400).json({ error: error.message });
      }
    }

    if (updateData.items || updateData.services) {
      updateData.itemsSubtotal = (updateData.items || []).reduce((sum, item) => sum + (item.totalAmount || 0), 0);
      updateData.servicesSubtotal = (updateData.services || []).reduce((sum, service) => sum + (service.totalAmount || 0), 0);
      updateData.totalAmount = updateData.itemsSubtotal + updateData.servicesSubtotal;

      updateData.itemsCgstAmount = parseFloat((updateData.itemsSubtotal * 0.09).toFixed(2));
      updateData.itemsSgstAmount = parseFloat((updateData.itemsSubtotal * 0.09).toFixed(2));
      updateData.servicesCgstAmount = parseFloat((updateData.servicesSubtotal * 0.09).toFixed(2));
      updateData.servicesSgstAmount = parseFloat((updateData.servicesSubtotal * 0.09).toFixed(2));

      updateData.cgstAmount = parseFloat((updateData.itemsCgstAmount + updateData.servicesCgstAmount).toFixed(2));
      updateData.sgstAmount = parseFloat((updateData.itemsSgstAmount + updateData.servicesSgstAmount).toFixed(2));
      updateData.grandTotal = parseFloat((updateData.totalAmount + updateData.cgstAmount + updateData.sgstAmount).toFixed(2));
    }

    const invoice = await Model.findOneAndUpdate(
      { invoiceNumber: req.params.invoiceNumber },
      updateData,
      { new: true, runValidators: true }
    );

    if (!invoice) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    let message = 'Invoice updated successfully';
    if (bulkUpdate) {
      message += ' (with bulk customer updates)';
      const updatedInvoicesCount = await store.countAll({ customerName: invoice.customerName });
      return res.json({
        message,
        invoice,
        bulkUpdateDetails: {
          updatedInvoicesCount,
          customerName: invoice.customerName
        }
      });
    }

    res.json({ message, invoice });
  } catch (error) {
    console.error('Error updating invoice:', error);

    if (error.name === 'ValidationError') {
      const errors = Object.values(error.errors).map(err => err.message);
      return res.status(400).json({
        error: 'Validation failed',
        details: errors
      });
    }

    res.status(500).json({
      error: 'Failed to update invoice',
      details: error.message
    });
  }
});

// Update payment details for an existing invoice
router.patch('/:invoiceNumber/payment', async (req, res) => {
  try {
    const { invoiceNumber } = req.params;
    const { paymentMethod, paymentDetails } = req.body;

    const found = await store.locate(invoiceNumber);
    if (!found) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    let processedPaymentDetails;
    try {
      processedPaymentDetails = processPaymentDetails(paymentMethod, found.invoice.grandTotal, paymentDetails);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }

    const invoice = await found.Model.findOneAndUpdate(
      { invoiceNumber },
      {
        paymentMethod,
        paymentDetails: processedPaymentDetails
      },
      { new: true, runValidators: true }
    );

    res.json({
      message: 'Payment details updated successfully',
      invoice: {
        invoiceNumber: invoice.invoiceNumber,
        paymentMethod: invoice.paymentMethod,
        paymentDetails: invoice.paymentDetails,
        grandTotal: invoice.grandTotal,
        updatedAt: invoice.updatedAt
      }
    });
  } catch (error) {
    console.error('Error updating payment details:', error);
    res.status(500).json({ error: 'Failed to update payment details' });
  }
});

// Update usage reading for an existing invoice
router.patch('/:invoiceNumber/usage', async (req, res) => {
  try {
    const { invoiceNumber } = req.params;
    const { usageReading } = req.body;

    const found = await store.locate(invoiceNumber, { projection: { _id: 1 } });
    if (!found) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    const invoice = await found.Model.findOneAndUpdate(
      { invoiceNumber },
      { usageReading },
      { new: true, runValidators: true }
    );

    res.json({
      message: 'Usage reading updated successfully',
      invoice: {
        invoiceNumber: invoice.invoiceNumber,
        carNumber: invoice.carNumber,
        usageReading: invoice.usageReading,
        updatedAt: invoice.updatedAt
      }
    });
  } catch (error) {
    console.error('Error updating usage reading:', error);
    res.status(500).json({ error: 'Failed to update usage reading' });
  }
});

// Mark invoice as pending/paid
router.patch('/:invoiceNumber/pending', async (req, res) => {
  try {
    const { invoiceNumber } = req.params;
    const { pendingAmount, isPending } = req.body;

    const found = await store.locate(invoiceNumber, { projection: { _id: 1 } });
    if (!found) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    const invoice = await found.Model.findOneAndUpdate(
      { invoiceNumber },
      {
        pendingAmount: pendingAmount || 0,
        isPending: isPending || false
      },
      { new: true }
    );

    res.json({
      message: 'Pending status updated successfully',
      invoice
    });
  } catch (error) {
    console.error('Error updating pending status:', error);
    res.status(500).json({ error: 'Failed to update pending status' });
  }
});

// Delete invoice by invoiceNumber
router.delete('/delete/:invoiceNumber', async (req, res) => {
  try {
    const found = await store.locate(req.params.invoiceNumber, { projection: { _id: 1 } });
    if (!found) {
      return res.status(404).json({ error: 'Invoice not found' });
    }

    await found.Model.deleteOne({ _id: found.invoice._id });
    // If this was the latest bill, its number is reused by the next bill (same as the old system),
    // so deleting the most recent bill does not leave a gap in the invoice series.
    await store.releaseNumberIfLatest(req.params.invoiceNumber);
    res.json({ message: 'Invoice deleted successfully' });
  } catch (error) {
    console.error('Error deleting invoice:', error);
    res.status(500).json({ error: 'Failed to delete invoice' });
  }
});

module.exports = router;
