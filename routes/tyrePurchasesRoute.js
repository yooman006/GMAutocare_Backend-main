// routes/tyrePurchases.js
const express = require('express');
const router = express.Router();
const TyrePurchase = require('../models/TyrePurchase');
const Tire = require('../models/Tire');
const invoiceStore = require('../services/invoiceStore');

function escapeRegex(text) {
    return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Create a new tyre purchase
router.post('/', async (req, res) => {
    try {
        const { tyreSize, pattern, quantity, brand } = req.body;

        // Create the purchase record
        const newPurchase = new TyrePurchase({
            ...req.body,
            brand: brand || '' // Ensure brand is included
        });
        const savedPurchase = await newPurchase.save();

        // Update tire stock with brand
        await updateTireStock(tyreSize, pattern, quantity, brand);

        res.status(201).json(savedPurchase);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});

// Helper function to update tire stock
async function updateTireStock(tyreSize, pattern, quantity, brand = '') {
    const existingTire = await Tire.findOne({
        dimension: tyreSize,
        pattern: pattern
    });

    if (existingTire) {
        existingTire.stock += parseInt(quantity);
        // Update brand if provided and not empty
        if (brand && brand.trim() !== '') {
            existingTire.materialCode = brand;
        }
        await existingTire.save();
    } else {
        const newTire = new Tire({
            dimension: tyreSize,
            pattern: pattern,
            materialCode: brand || '', // Set brand if provided
            lisi: '',
            stock: quantity,
            billingPrice: 0,    // Default prices
            ourPrice: 0,
            customerPrice: 0
        });
        await newTire.save();
    }
}

// Get recent purchases with pagination and filters
router.get('/recent', async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const skip = (page - 1) * limit;

        // Build the query based on filters
        let query = {};

        // Search filter
        if (req.query.search) {
            const searchRegex = new RegExp(escapeRegex(req.query.search), 'i');
            query.$or = [
                { billNo: searchRegex },
                { tyreSize: searchRegex },
                { pattern: searchRegex }
            ];
        }

        // Date range filter
        if (req.query.startDate || req.query.endDate) {
            query.date = {};
            if (req.query.startDate) {
                query.date.$gte = new Date(req.query.startDate);
            }
            if (req.query.endDate) {
                query.date.$lte = new Date(req.query.endDate);
            }
        }

        const [purchases, total] = await Promise.all([
            TyrePurchase.find(query)
                .sort({ createdAt: -1 })
                .skip(skip)
                .limit(limit)
                .lean(),
            TyrePurchase.countDocuments(query)
        ]);

        res.json({
            data: purchases,
            pagination: {
                page,
                limit,
                total,
                pages: Math.ceil(total / limit),
                hasNext: page * limit < total,
                hasPrev: page > 1
            }
        });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// In tyrePurchasesRoute.js - Update the stock-levels route to calculate totals across all items
router.get('/stock-levels', async (req, res) => {
    try {
        const page = parseInt(req.query.page) || 1;
        const limit = parseInt(req.query.limit) || 20;
        const skip = (page - 1) * limit;
        const month = req.query.month;
        const search = req.query.search || '';

        // Month filter for "monthly sold" (optional ?year=, defaults to the current year)
        let monthRange = null;
        if (month) {
            const year = parseInt(req.query.year) || new Date().getFullYear();
            monthRange = {
                start: new Date(year, month - 1, 1),
                end: new Date(year, month, 1)
            };
        }

        // Sold quantities from invoices (original collection + all year collections).
        // Only the needed fields are read, and the month + all-time totals come from ONE pass.
        const salesRows = await invoiceStore.aggregateAll(
            [
                { $match: { 'items.0': { $exists: true } } },
                { $project: { invoiceDate: 1, 'items.dimension': 1, 'items.pattern': 1, 'items.quantity': 1 } }
            ],
            [
                { $unwind: '$items' },
                {
                    $group: {
                        _id: { dimension: '$items.dimension', pattern: '$items.pattern' },
                        quantity: { $sum: '$items.quantity' },
                        monthlyQuantity: {
                            $sum: monthRange
                                ? {
                                    $cond: [
                                        { $and: [
                                            { $gte: ['$invoiceDate', monthRange.start] },
                                            { $lt: ['$invoiceDate', monthRange.end] }
                                        ] },
                                        '$items.quantity',
                                        0
                                    ]
                                }
                                : '$items.quantity'
                        }
                    }
                }
            ]
        );

        const salesKey = (dimension, pattern) => `${dimension}\u0000${pattern}`;
        const allTimeSales = new Map();
        const monthlySales = new Map();
        let totalAllTimeSold = 0;
        let totalMonthlySold = 0;
        salesRows.forEach(row => {
            const key = salesKey(row._id.dimension, row._id.pattern);
            if (row.quantity > 0) {
                allTimeSales.set(key, row.quantity);
                totalAllTimeSold += row.quantity;
            }
            if (row.monthlyQuantity > 0) {
                monthlySales.set(key, row.monthlyQuantity);
                totalMonthlySold += row.monthlyQuantity;
            }
        });

        // Get tires that are either sold OR in stock
        const soldPairs = salesRows
            .filter(row => row.quantity > 0)
            .map(row => ({ dimension: row._id.dimension, pattern: row._id.pattern }));
        let tireQuery = {
            $or: [
                { stock: { $gt: 0 } }, // Tires with stock
                ...(soldPairs.length ? [{ $or: soldPairs }] : [])
            ]
        };

        // Add search filter if provided
        if (search) {
            const searchRegex = new RegExp(escapeRegex(search), 'i');
            tireQuery = {
                $and: [
                    tireQuery,
                    {
                        $or: [
                            { dimension: searchRegex },
                            { pattern: searchRegex },
                            { materialCode: searchRegex }
                        ]
                    }
                ]
            };
        }

        const [relevantTires, totalRelevantTires, stockTotals] = await Promise.all([
            Tire.find(tireQuery).skip(skip).limit(limit).lean(),
            Tire.countDocuments(tireQuery),
            Tire.aggregate([
                { $match: tireQuery },
                { $group: { _id: null, stock: { $sum: '$stock' } } }
            ])
        ]);

        // Combine data for current page
        const combinedData = relevantTires.map(tire => {
            const key = salesKey(tire.dimension, tire.pattern);
            const allTimeSold = allTimeSales.get(key) || 0;
            return {
                dimension: tire.dimension,
                pattern: tire.pattern,
                brand: tire.materialCode || 'N/A',
                stock: tire.stock,
                monthlySold: monthlySales.get(key) || 0,
                allTimeSold,
                status: allTimeSold ? 'sold' : (tire.stock > 0 ? 'in_stock' : 'out_of_stock')
            };
        });

        const totalStockOnHand = stockTotals[0]?.stock || 0;

        res.json({
            data: combinedData,
            pagination: {
                page,
                limit,
                total: totalRelevantTires,
                pages: Math.ceil(totalRelevantTires / limit),
                hasNext: page * limit < totalRelevantTires,
                hasPrev: page > 1
            },
            totals: {
                monthlySold: totalMonthlySold,
                allTimeSold: totalAllTimeSold,
                stockOnHand: totalStockOnHand,
                totalItems: totalRelevantTires
            }
        });
    } catch (error) {
        console.error('Error in stock-levels:', error);
        res.status(500).json({ 
            error: 'Failed to fetch stock levels',
            details: error.message 
        });
    }
});


// Get purchase by ID
router.get('/:id', async (req, res) => {
    try {
        const purchase = await TyrePurchase.findById(req.params.id);
        if (!purchase) {
            return res.status(404).json({ error: 'Purchase not found' });
        }
        res.json(purchase);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Update a purchase
router.put('/:id', async (req, res) => {
    try {
        const { id } = req.params;
        const { tyreSize, pattern, quantity, originalQuantity, brand } = req.body;

        // Find the existing purchase
        const existingPurchase = await TyrePurchase.findById(id);
        if (!existingPurchase) {
            return res.status(404).json({ error: 'Purchase not found' });
        }

        // Calculate the difference in quantity
        const quantityDifference = quantity - originalQuantity;

        // Update the purchase
        const updatedPurchase = await TyrePurchase.findByIdAndUpdate(
            id,
            { ...req.body, brand }, // Ensure brand is included
            { new: true }
        );

        // Update tire stock with the difference and brand
        if (quantityDifference !== 0 || brand) {
            await updateTireStock(tyreSize, pattern, quantityDifference, brand);
        }

        res.json(updatedPurchase);
    } catch (error) {
        res.status(400).json({ error: error.message });
    }
});
// Delete a purchase
router.delete('/:id', async (req, res) => {
    try {
        const purchase = await TyrePurchase.findById(req.params.id);
        if (!purchase) {
            return res.status(404).json({ error: 'Purchase not found' });
        }

        // Remove the purchase and update stock
        await TyrePurchase.findByIdAndDelete(req.params.id);
        await updateTireStock(
            purchase.tyreSize, 
            purchase.pattern, 
            -purchase.quantity
        );

        res.json({ message: 'Purchase deleted successfully' });
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

module.exports = router;
