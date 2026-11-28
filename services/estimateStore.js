// services/estimateStore.js
// Estimates are stored year-wise (estimates_2026, ...) with numbers EST-0001, EST-0002, ...
const { estimateSchema } = require('../models/Estimate');
const { createYearStore } = require('./yearStore');

module.exports = createYearStore({
  baseName: 'estimates',
  schema: estimateSchema,
  legacyModel: null,
  counterId: 'estimate',
  prefix: 'EST-',
  numberField: 'estimateNumber'
});
