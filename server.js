const express = require("express");
const mongoose = require("mongoose");
const cors = require("cors");
const compression = require("compression");
require("dotenv").config();

const invoiceStore = require("./services/invoiceStore");
const estimateStore = require("./services/estimateStore");

const app = express();

// === Middleware ===
app.use(compression()); // gzip responses (invoice lists are much smaller over the network)
app.use(cors());
app.use(express.json({ limit: "5mb" })); // larger limit for bulk tyre upload

// === MongoDB Connection ===
mongoose
  .connect(process.env.MONGO_URI, {
    maxPoolSize: 20,
    serverSelectionTimeoutMS: 10000,
  })
  .then(async () => {
    console.log("MongoDB connected");
    try {
      // Create this year's invoice collection (with indexes) and sync the invoice counter,
      // so the first bill after a restart is fast.
      await invoiceStore.warmUp();
      console.log("Invoice store ready");
      await estimateStore.warmUp();
      console.log("Estimate store ready");
    } catch (err) {
      console.error("Invoice store warm-up failed (will retry on first request):", err.message);
    }
  })
  .catch((err) => {
    console.error("❌ MongoDB connection error:", err);
    process.exit(1); // Exit on DB failure
  });

// === Route Imports ===
const tireRoutes = require("./routes/tireRoutes");
const adminRoutes = require("./routes/adminRoutes");
const invoiceRoutes = require("./routes/invoiceRoutes");
const expenseRouter = require('./routes/expenseRoute');
const payment = require('./routes/paymentRoute')
const stock = require('./routes/tyrePurchasesRoute')
const estimateRoutes = require('./routes/estimateRoutes')
// === Route Middleware ===
app.use("/api/tires", tireRoutes);
app.use("/api/admin", adminRoutes);
app.use("/api/invoices", invoiceRoutes);
app.use("/api/expenses",expenseRouter);
app.use("/api/payment",payment);
app.use("/api/stock",stock);
app.use("/api/estimates", estimateRoutes);

// === Root Route ===
app.get("/", (req, res) => {
  res.send("🚀 GM AutoCare API is running");
});

// Lightweight health check (can be used by Azure to keep the app warm)
app.get("/health", (req, res) => {
  res.json({ ok: true, db: mongoose.connection.readyState === 1 });
});

// === 404 Handler ===
app.use((req, res) => {
  res.status(404).json({ message: " Route not found" });
});

// === Server Startup ===
const PORT = process.env.PORT || 5000;
app.listen(PORT, () => {
  console.log(`🚀 Server running on port ${PORT}`);
});
