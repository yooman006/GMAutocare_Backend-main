// services/queryHelpers.js
// Shared helpers for list/search endpoints (invoices and estimates).

const YMD = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Case-insensitive "contains" match with user input escaped
function containsInsensitive(text) {
  return { $regex: escapeRegex(text.trim()), $options: 'i' };
}

// Builds a filter from ?name=&phone=&carNumber=&date= or ?from=&to= (dates are whole UTC days)
function buildListFilter(query, dateField) {
  const filter = {};
  if (query.name && query.name.trim()) filter.customerName = containsInsensitive(query.name);
  if (query.phone && query.phone.trim()) filter.customerPhone = containsInsensitive(query.phone);
  if (query.carNumber && query.carNumber.trim()) filter.carNumber = containsInsensitive(query.carNumber);
  if (query.date && YMD.test(query.date)) {
    const start = new Date(`${query.date}T00:00:00.000Z`);
    filter[dateField] = { $gte: start, $lt: new Date(start.getTime() + DAY_MS) };
  } else if (YMD.test(query.from || '') || YMD.test(query.to || '')) {
    filter[dateField] = {};
    if (YMD.test(query.from || '')) {
      filter[dateField].$gte = new Date(`${query.from}T00:00:00.000Z`);
    }
    if (YMD.test(query.to || '')) {
      filter[dateField].$lt = new Date(new Date(`${query.to}T00:00:00.000Z`).getTime() + DAY_MS);
    }
  }
  return filter;
}

module.exports = { escapeRegex, containsInsensitive, buildListFilter };
