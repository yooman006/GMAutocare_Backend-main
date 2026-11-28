// models/Counter.js
// Atomic sequence counters, e.g. { _id: 'invoice', seq: 5123 }.
// Replaces scanning every invoice to find the highest invoice number.
const mongoose = require('mongoose');

const counterSchema = new mongoose.Schema({
  _id: { type: String, required: true },
  seq: { type: Number, required: true, default: 0 }
}, { versionKey: false });

module.exports = mongoose.model('Counter', counterSchema);
