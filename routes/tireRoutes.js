const express = require("express");
const router = express.Router();
const Tire = require("../models/Tire");

function escapeRegex(text) {
  return String(text).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Stock reduction rule kept from the original code, but done atomically inside MongoDB:
// only reduce when stock is positive, and never go below 0.
function reduceStockPipeline(quantity) {
  const qty = Number(quantity) || 0;
  return [{
    $set: {
      stock: {
        $cond: [
          { $gt: ['$stock', 0] },
          { $max: [0, { $subtract: ['$stock', qty] }] },
          '$stock'
        ]
      }
    }
  }];
}

// Get tires with optional pagination
router.get("/", async (req, res) => {
  try {
    if (req.query.pagination === 'false') {
      // Return all tires without pagination (for billing)
      const tires = await Tire.find().lean();
      res.json(tires);
    } else {
      // Return paginated tires (for admin)
      const page = parseInt(req.query.page) || 1;
      const limit = parseInt(req.query.limit) || 50;
      const skip = (page - 1) * limit;

      const [tires, total, totalStock] = await Promise.all([
        Tire.find().skip(skip).limit(limit).lean(),
        Tire.countDocuments(),
        Tire.aggregate([{ $group: { _id: null, totalStock: { $sum: "$stock" } } }])
      ]);

      res.json({
        tires,
        total,
        totalStock: totalStock[0]?.totalStock || 0,
        page,
        pages: Math.ceil(total / limit)
      });
    }
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add a new tire
router.post("/add", async (req, res) => {
  try {
    const newTire = new Tire(req.body);
    await newTire.save();
    res.status(201).json(newTire);  // return saved tire with _id
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Add many tires in one request (Excel upload). Body: { tires: [ {...}, {...} ] }
router.post("/bulk", async (req, res) => {
  try {
    const { tires } = req.body;
    if (!Array.isArray(tires) || tires.length === 0) {
      return res.status(400).json({ error: "tires array is required" });
    }

    const errors = [];
    const docs = [];
    tires.forEach((t, index) => {
      const doc = new Tire(t);
      const validationError = doc.validateSync();
      if (validationError) {
        errors.push({ index, error: validationError.message });
      } else {
        docs.push({ index, doc });
      }
    });

    let inserted = 0;
    if (docs.length) {
      try {
        const result = await Tire.bulkWrite(
          docs.map(d => ({ insertOne: { document: d.doc.toObject() } })),
          { ordered: false }
        );
        inserted = result.insertedCount;
      } catch (err) {
        inserted = err.result?.insertedCount || 0;
        (err.writeErrors || []).forEach(we => {
          errors.push({ index: docs[we.index]?.index, error: we.errmsg || 'Insert failed' });
        });
        if (!err.writeErrors) throw err;
      }
    }

    res.json({ inserted, failed: tires.length - inserted, errors });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Search tires
router.get("/search", async (req, res) => {
  try {
    const searchTerm = req.query.q;
    if (!searchTerm) {
      return res.status(400).json({ error: "Search term is required" });
    }

    const searchRegex = new RegExp(escapeRegex(searchTerm), 'i');

    const tires = await Tire.find({
      $or: [
        { dimension: searchRegex },
        { materialCode: searchRegex },
        { lisi: searchRegex },
        { pattern: searchRegex }
      ]
    }).lean();

    const totalStock = tires.reduce((sum, tire) => sum + (tire.stock || 0), 0);

    res.json({
      tires,
      total: tires.length,
      totalStock
    });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Delete a tire by ID
router.delete('/:id', async (req, res) => {
  try {
    const tire = await Tire.findByIdAndDelete(req.params.id);
    if (!tire) {
      return res.status(404).json({ message: 'Tire not found' });
    }
    res.json({ message: 'Tire deleted successfully' });
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Update a tire by ID
router.put('/:id', async (req, res) => {
  try {
    const updatedTire = await Tire.findByIdAndUpdate(req.params.id, req.body, { new: true });
    if (!updatedTire) {
      return res.status(404).json({ message: 'Tire not found' });
    }
    res.json(updatedTire);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Reduce stock for one tire (atomic)
router.post('/update-stock', async (req, res) => {
  try {
    const { tireId, quantity } = req.body;

    const tire = await Tire.findByIdAndUpdate(tireId, reduceStockPipeline(quantity), { new: true });
    if (!tire) {
      return res.status(404).json({ message: 'Tire not found' });
    }

    res.json(tire);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// Batch reduce stock for multiple tires (atomic per tire, all in parallel)
router.post('/batch-update-stock', async (req, res) => {
  try {
    const { updates } = req.body; // Array of { tireId, quantity }

    if (!updates || !Array.isArray(updates) || updates.length === 0) {
      return res.status(400).json({ error: "Updates array is required" });
    }

    const results = await Promise.all(updates.map(async ({ tireId, quantity }) => {
      try {
        const tire = await Tire.findByIdAndUpdate(tireId, reduceStockPipeline(quantity), {
          new: true,
          projection: { stock: 1 }
        }).lean();
        if (!tire) {
          return { success: false, tireId, error: 'Tire not found' };
        }
        return { success: true, tireId, newStock: tire.stock };
      } catch (err) {
        return { success: false, tireId, error: err.message };
      }
    }));

    const failedUpdates = results.filter(r => !r.success);

    if (failedUpdates.length > 0) {
      return res.status(207).json({ // 207 Multi-Status
        message: `Partially updated: ${results.length - failedUpdates.length} succeeded, ${failedUpdates.length} failed`,
        results
      });
    }

    res.json({
      success: true,
      message: `Successfully updated ${updates.length} tires`,
      results
    });
  } catch (err) {
    console.error('Batch stock update error:', err);
    res.status(500).json({ error: err.message });
  }
});

module.exports = router;
