// services/invoiceStore.js
//
// Hybrid invoice storage:
//   - Existing bills stay in the original "invoices" collection (LegacyInvoice), unchanged.
//   - Every NEW bill goes into a year-wise collection named after its invoice date year:
//       invoices_2026, invoices_2027, ...
//     created automatically (with indexes) the first time it is needed.
//   - Reads cover the legacy collection AND all year collections.
//   - Invoice numbers (SVK-xxxx) come from an atomic counter.

const LegacyInvoice = require('../models/Invoice');
const { invoiceSchema } = require('../models/Invoice');
const { createYearStore } = require('./yearStore');

const store = createYearStore({
  baseName: 'invoices',
  schema: invoiceSchema,
  legacyModel: LegacyInvoice,
  counterId: 'invoice',
  prefix: 'SVK-',
  numberField: 'invoiceNumber'
});

module.exports = {
  ...store,
  LegacyInvoice,
  invoiceYear: store.yearOf,

  // Same return shapes the invoice routes use
  async locate(invoiceNumber, options) {
    const found = await store.locate(invoiceNumber, options);
    return found ? { Model: found.Model, invoice: found.doc } : null;
  },
  async peekNextNumber() {
    const { number, nextNumber } = await store.peekNextNumber();
    return { invoiceNumber: number, nextNumber };
  }
};
