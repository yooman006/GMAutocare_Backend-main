// services/yearStore.js
//
// Year-wise document storage, shared by invoices and estimates.
//   - New documents go into a collection named after the year of their date:
//       <baseName>_2026, <baseName>_2027, ...
//     The collection (and all its schema indexes) is created automatically when first needed.
//   - An optional "legacy" model (the original single collection) is read together with the
//     year collections, so older data stays where it is.
//   - Document numbers (e.g. SVK-0001, EST-0001) come from an atomic counter.

const mongoose = require('mongoose');
const Counter = require('../models/Counter');

const COLLECTION_LIST_TTL_MS = 30 * 1000;

function createYearStore({ baseName, schema, legacyModel = null, counterId, prefix, numberField }) {
  const yearCollectionRe = new RegExp(`^${baseName}_(\\d{4})$`);

  // -------------------------------------------------------------------------
  // Year collections
  // -------------------------------------------------------------------------

  function yearCollectionName(year) {
    return `${baseName}_${year}`;
  }

  // Year of a document date (UTC, matching how "YYYY-MM-DD" dates are stored)
  function yearOf(date) {
    const d = date ? new Date(date) : new Date();
    return isNaN(d.getTime()) ? new Date().getUTCFullYear() : d.getUTCFullYear();
  }

  function modelForCollectionName(name) {
    return mongoose.models[name] || mongoose.model(name, schema, name);
  }

  const knownYearCollections = new Set();
  const yearModels = new Map(); // collectionName -> Promise<Model>
  let lastCollectionScan = 0;
  let scanPromise = null;

  // Returns the model for a year collection, creating the collection + indexes if missing.
  function getYearModel(year) {
    const name = yearCollectionName(year);
    if (!yearModels.has(name)) {
      const Model = modelForCollectionName(name);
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

  // Names of all year collections, newest first. Re-checked every 30s so that collections
  // created by another server instance are picked up too.
  async function listYearCollections() {
    if (Date.now() - lastCollectionScan > COLLECTION_LIST_TTL_MS) {
      if (!scanPromise) {
        scanPromise = mongoose.connection.db
          .listCollections({ name: { $regex: yearCollectionRe.source } }, { nameOnly: true })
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

  // All models that hold documents: newest year collections first, legacy last.
  async function allModels() {
    const names = await listYearCollections();
    const models = names.map(modelForCollectionName);
    return legacyModel ? [...models, legacyModel] : models;
  }

  // -------------------------------------------------------------------------
  // Cross-collection reads
  // -------------------------------------------------------------------------

  // Runs an aggregation over every collection.
  // `branch` stages run inside each collection (put $match/$sort/$limit here so indexes are used);
  // `rest` stages run on the combined result.
  async function aggregateAll(branch, rest = []) {
    const names = await listYearCollections();
    let base = legacyModel;
    let unionNames = names;
    if (!base) {
      if (!names.length) return [];
      base = modelForCollectionName(names[0]);
      unionNames = names.slice(1);
    }
    const unions = unionNames.map(coll => ({ $unionWith: { coll, pipeline: branch } }));
    return base.aggregate([...branch, ...unions, ...rest]).allowDiskUse(true);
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

  // Finds which collection holds a document number. Returns { Model, doc } or null.
  // Uses the unique number index in each collection (all queried in parallel).
  async function locate(number, { lean = true, projection = null } = {}) {
    const models = await allModels();
    const results = await Promise.all(models.map(M => {
      const q = M.findOne({ [numberField]: number }, projection);
      return lean ? q.lean() : q;
    }));
    const idx = results.findIndex(Boolean);
    return idx === -1 ? null : { Model: models[idx], doc: results[idx] };
  }

  // updateMany across every collection
  async function updateManyAll(filter, update) {
    const models = await allModels();
    const results = await Promise.all(models.map(M => M.updateMany(filter, update)));
    return results.reduce((n, r) => n + (r.modifiedCount || 0), 0);
  }

  // -------------------------------------------------------------------------
  // Numbers (atomic counter)
  // -------------------------------------------------------------------------

  function parseNumber(number) {
    // "SVK-0123" -> 123 (same rule as the original next-number route)
    if (!number || !number.startsWith(prefix)) return 0;
    const n = parseInt(number.replace(prefix, ''));
    return isNaN(n) ? 0 : n;
  }

  function formatNumber(n) {
    return `${prefix}${n.toString().padStart(4, '0')}`;
  }

  // Raises the counter to at least the highest number that exists in the database.
  // Runs once at startup (reads only the number field) and again if a clash is ever detected.
  async function syncCounter() {
    const docs = await findAll({
      filter: { [numberField]: { $regex: `^${prefix}` } },
      sort: null,
      projection: { _id: 0, [numberField]: 1 }
    });
    const highest = docs.reduce((max, d) => Math.max(max, parseNumber(d[numberField])), 0);
    await Counter.updateOne({ _id: counterId }, { $max: { seq: highest } }, { upsert: true });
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
    const c = await Counter.findById(counterId).lean();
    const next = (c ? c.seq : 0) + 1;
    return { number: formatNumber(next), nextNumber: next };
  }

  // Reserves the next number atomically - two documents can never get the same number
  async function takeNextNumber() {
    await ensureCounter();
    const c = await Counter.findOneAndUpdate(
      { _id: counterId },
      { $inc: { seq: 1 } },
      { new: true, upsert: true }
    ).lean();
    return formatNumber(c.seq);
  }

  // After deleting: if it had the latest number, step the counter back by one so the next
  // document reuses that number. Atomic: does nothing if a newer number has been taken.
  async function releaseNumberIfLatest(number) {
    const n = parseNumber(number);
    if (!n || formatNumber(n) !== number) return false;
    const r = await Counter.updateOne({ _id: counterId, seq: n }, { $inc: { seq: -1 } });
    return r.modifiedCount === 1;
  }

  // Make sure the current year's collection exists and the counter is synced
  async function warmUp() {
    await getYearModel(yearOf(new Date()));
    await listYearCollections();
    await ensureCounter();
  }

  return {
    yearOf,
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
}

module.exports = { createYearStore };
