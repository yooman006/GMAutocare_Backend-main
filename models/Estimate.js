// models/Estimate.js
// Estimates (quotations) without GST. Stored year-wise: estimates_2026, estimates_2027, ...
// Prices are stored exactly as entered on the estimate page. Estimates never touch stock or revenue.
const mongoose = require('mongoose');

const estimateItemSchema = new mongoose.Schema({
  materialCode: { type: String, default: '' },
  dimension: { type: String, required: true },
  pattern: { type: String, required: true },
  price: { type: Number, required: true, min: 0 },
  quantity: { type: Number, required: true, min: 1 },
  totalAmount: { type: Number, required: true, min: 0 }
});

const estimateServiceSchema = new mongoose.Schema({
  serviceType: { type: String, required: true },
  quantity: { type: Number, required: true, min: 1 },
  rate: { type: Number, required: true, min: 0 },
  totalAmount: { type: Number, required: true, min: 0 }
});

const estimateSchema = new mongoose.Schema({
  estimateNumber: { type: String, required: true, unique: true, index: true },
  customerName: { type: String, required: true, trim: true },
  customerPhone: { type: String, trim: true, default: null },
  carModel: { type: String, trim: true, default: null },
  carNumber: { type: String, trim: true, default: null },
  usageReading: { type: Number, default: null },
  estimateDate: { type: Date, required: true },
  items: [estimateItemSchema],
  services: [estimateServiceSchema],
  // Payment method, same choices as a bill (printed on the estimate like on the bill)
  paymentMethod: { type: String, enum: ['cash', 'online', 'both'], default: 'cash' },
  paymentDetails: {
    cashAmount: { type: Number, default: 0 },
    onlineAmount: { type: Number, default: 0 },
    onlineReference: { type: String, default: null }
  },
  // Pending amount, same as on bills (set from the Estimates list)
  pendingAmount: { type: Number, default: 0, min: 0 },
  isPending: { type: Boolean, default: false },
  itemsTotal: { type: Number, required: true, min: 0, default: 0 },
  servicesTotal: { type: Number, required: true, min: 0, default: 0 },
  grandTotal: { type: Number, required: true, min: 0, default: 0 }
}, {
  timestamps: true
});

estimateSchema.index({ customerName: 1 });
estimateSchema.index({ customerPhone: 1 });
estimateSchema.index({ carNumber: 1 });
estimateSchema.index({ estimateDate: -1 });
estimateSchema.index({ createdAt: -1 });
estimateSchema.index({ isPending: 1, createdAt: -1 });

module.exports = { estimateSchema };
