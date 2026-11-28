// services/invoiceStore.js
//
// Hybrid invoice storage:
//   - Existing bills stay in the original "invoices" collection (LegacyInvoice), unchanged.
//   - Every NEW bill goes into a year-wise collection named after its invoice date year:
//       invoices_2026, invoices_2027, ...
//     The collection (and all its indexes) is created automatically the first time it is needed.
//
// Reads go across the legacy collection AND all year collections, so every screen still sees
// every bill. Invoice numbers come from an atomic counter instead of scanning all invoices.

const mongoose = require('mongoose');
const LegacyInvoice = require('../models/Invoice');
const { invoiceSchema } = require('../models/Invoice');
const Counter = require('../models/Counter');

const INVOICE_PREFIX = 'SVK-';
const COUNTER_ID = 'invoice';
const YEAR_COLLECTION_RE = /^invoices_(\d{4})$/;
const COLLECTION_LIST_TTL_MS = 30 * 1000;

// ---------------------------------------------------------------------------
// Year collections
// ---------------------------------------------------------------------------

function yearCollectionName(year) {
  return `invoices_${year}`;
}

// Year of the invoice date (UTC, matching how "YYYY-MM-DD" dates are stored)
function invoiceYear(date) {
  const d = date ? new Date(date) : new Date();
  return isNaN(d.getTime()) ? new Date().getUTCFullYear() : d.getUTCFullYear();
}

const yearModels = new Map(); // collectionName -> Promise<Model>

// Returns the Mongoose model for a year collection, creating the collection + indexes if missing.
function getYearModel(year) {
  const name = yearCollectionName(year);
  if (!yearModels.has(name)) {
    const Model = mongoose.models[name] || mongoose.model(name, invoiceSchema, name);
    const ready = Model.init() // creates the collection and builds all schema indexes
      .then(() => {
        knownYearCollections.add(name);
        return Model;
      })
      .catch(err => {
        yearModels.delete(name); // retry next time
        throw err;
      });
    yearModels.set(name, ready);
  }
  return yearModels.get(name);
}

function modelForCollectionName(name) {
  return mongoose.models[name] || mongoose.model(name, invoiceSchema, name);
}

const knownYearCollections = new Set();
let lastCollectionScan = 0;
let scanPromise = null;

// Names of all year collections, newest first. Re-checked every 30s so that collections created
// by another server instance are picked up too.
async function listYearCollections() {
  const now = Date.now();
  if (now - lastCollectionScan > COLLECTION_LIST_TTL_MS) {
    if (!scanPromise) {
      scanPromise = mongoose.connection.db
        .listCollections({ name: { $regex: YEAR_COLLECTION_RE.source } }, { nameOnly: true })
        .toArray()
        .then(cols => {
          cols.forEach(c => knownYearCollections.add(c.name));
          lastCollectionScan = Date.now();
        })
        .finally(() => { scanPromise = null; });
    }
    await scanPromise;
  }
  return [...knownYearCollections].sort().reverse();
}

// All models that hold invoices: newest year collections first, legacy last.
async function allModels() {
  const names = await listYearCollections();
  return [...names.map(modelForCollectionName), LegacyInvoice];
}

// ---------------------------------------------------------------------------
// Cross-collection reads
// ---------------------------------------------------------------------------

// Runs an aggregation over legacy + every year collection.
// `branch` stages run inside each collection (put $match/$sort/$limit here so indexes are used);
// `rest` stages run on the combined result.
async function aggregateAll(branch, rest = []) {
  const names = await listYearCollections();
  const unions = names.map(coll => ({ $unionWith: { coll, pipeline: branch } }));
  return LegacyInvoice.aggregate([...branch, ...unions, ...rest]).allowDiskUse(true);
}

// find() across all collections with optional sort / paging / projection. Returns plain objects.
async function findAll({ filter = {}, sort = { createdAt: -1 }, skip = 0, limit = null, projection = null } = {}) {
  const branch = [{ $match: filter }];
  if (limit && sort) branch.push({ $sort: sort }, { $limit: skip + limit });
  if (projection) branch.push({ $project: projection });

  const rest = sort ? [{ $sort: sort }] : [];
  if (skip) rest.push({ $skip: skip });
  if (limit) rest.push({ $limit: limit });
  return aggregateAll(branch, rest);
}

async function countAll(filter = {}) {
  const models = await allModels();
  const isEmpty = Object.keys(filter).length === 0;
  const counts = await Promise.all(models.map(M =>
    isEmpty ? M.estimatedDocumentCount() : M.countDocuments(filter)
  ));
  return counts.reduce((a, b) => a + b, 0);
}

// Finds which collection holds an invoice number. Returns { Model, invoice } or null.
// Uses the unique invoiceNumber index in each collection (all queried in parallel).
async function locate(invoiceNumber, { lean = true, projection = null } = {}) {
  const models = await allModels();
  const results = await Promise.all(models.map(M => {
    const q = M.findOne({ invoiceNumber }, projection);
    return lean ? q.lean() : q;
  }));
  const idx = results.findIndex(Boolean);
  return idx === -1 ? null : { Model: models[idx], invoice: results[idx] };
}

// updateMany across every collection (used for bulk customer phone / GST updates)
async function updateManyAll(filter, update) {
  const models = await allModels();
  const results = await Promise.all(models.map(M => M.updateMany(filter, update)));
  return results.reduce((n, r) => n + (r.modifiedCount || 0), 0);
}

// ---------------------------------------------------------------------------
// Invoice numbers (atomic counter)
// ---------------------------------------------------------------------------

function parseInvoiceNumber(invoiceNumber) {
  // Same rule as the original next-number route: "SVK-0123" -> 123
  if (!invoiceNumber || !invoiceNumber.startsWith(INVOICE_PREFIX)) return 0;
  const n = parseInt(invoiceNumber.replace(INVOICE_PREFIX, ''));
  return isNaN(n) ? 0 : n;
}

function formatInvoiceNumber(n) {
  return `${INVOICE_PREFIX}${n.toString().padStart(4, '0')}`;
}

// Raises the counter to at least the highest invoice number that exists in the database.
// Runs once at startup (reads only the invoiceNumber field) and again if a clash is ever detected.
async function syncCounter() {
  const docs = await findAll({
    filter: { invoiceNumber: { $regex: `^${INVOICE_PREFIX}` } },
    sort: null,
    projection: { _id: 0, invoiceNumber: 1 }
  });
  const highest = docs.reduce((max, d) => Math.max(max, parseInvoiceNumber(d.invoiceNumber)), 0);
  await Counter.updateOne({ _id: COUNTER_ID }, { $max: { seq: highest } }, { upsert: true });
  return highest;
}

let counterReady = null;
function ensureCounter() {
  if (!counterReady) {
    counterReady = syncCounter().catch(err => {
      counterReady = null;
      throw err;
    });
  }
  return counterReady;
}

// Preview of the next number (does not reserve it)
async function peekNextNumber() {
  await ensureCounter();
  const c = await Counter.findById(COUNTER_ID).lean();
  const next = (c ? c.seq : 0) + 1;
  return { invoiceNumber: formatInvoiceNumber(next), nextNumber: next };
}

// Reserves the next number atomically - two bills can never get the same number
async function takeNextNumber() {
  await ensureCounter();
  const c = await Counter.findOneAndUpdate(
    { _id: COUNTER_ID },
    { $inc: { seq: 1 } },
    { new: true, upsert: true }
  ).lean();
  return formatInvoiceNumber(c.seq);
}

// After deleting a bill: if it had the latest number, step the counter back by one so the
// next bill reuses that number. Atomic: does nothing if another bill has taken a newer number.
async function releaseNumberIfLatest(invoiceNumber) {
  const n = parseInvoiceNumber(invoiceNumber);
  if (!n || formatInvoiceNumber(n) !== invoiceNumber) return false;
  const r = await Counter.updateOne({ _id: COUNTER_ID, seq: n }, { $inc: { seq: -1 } });
  return r.modifiedCount === 1;
}

// Make sure the current year's collection exists before the first bill of the day/year
async function warmUp() {
  await getYearModel(invoiceYear(new Date()));
  await listYearCollections();
  await ensureCounter();
}

module.exports = {
  LegacyInvoice,
  invoiceYear,
  yearCollectionName,
  getYearModel,
  listYearCollections,
  allModels,
  aggregateAll,
  findAll,
  countAll,
  locate,
  updateManyAll,
  peekNextNumber,
  takeNextNumber,
  releaseNumberIfLatest,
  syncCounter,
  warmUp
};
