
require("dotenv").config();

const express = require("express");
const mongoose = require("mongoose");

const sessionManager = require("./session-manager");
const { configurePairingServer } = require("./pairing-server");

const app = express();

const PORT = Number(process.env.PORT || 3000);
const MONGODB_URI = process.env.MONGODB_URI;
const MONGODB_DB = process.env.MONGODB_DB || "SCANTY_XMD";

let server;

app.disable("x-powered-by");

app.use(express.json({ limit: "1mb" }));

// Pairing website and its API use the same Express server.
const pairingRouter = configurePairingServer(sessionManager);
app.use("/", pairingRouter);

// Health check only. No customer information is exposed.
app.get("/health", (req, res) => {
  res.json({
    success: true,
    name: "SCANTY XMD",
    database:
      mongoose.connection.readyState === 1
        ? "connected"
        : "disconnected",
    uptime: Math.floor(process.uptime())
  });
});

async function startApplication() {
  if (!MONGODB_URI) {
    throw new Error(
      "MONGODB_URI is missing from environment variables."
    );
  }

  await mongoose.connect(MONGODB_URI, {
    dbName: MONGODB_DB
  });

  console.log("SCANTY XMD MongoDB connected.");

  // Restore previously connected customers.
  await sessionManager.restoreSessions();

  server = app.listen(PORT, "0.0.0.0", () => {
    console.log(`SCANTY XMD running on port ${PORT}`);
    console.log("Pairing website is ready.");
  });
}

async function shutdown() {
  console.log("SCANTY XMD shutting down...");

  try {
    if (server) {
      await new Promise(resolve => server.close(resolve));
    }

    const sessions = sessionManager.getAllSessions();

    await Promise.all(
      sessions.map(session =>
        sessionManager.stopUserSession(session.userId)
      )
    );

    await mongoose.disconnect();

    console.log("SCANTY XMD stopped safely.");
    process.exit(0);
  } catch (error) {
    console.error("Shutdown error:", error);
    process.exit(1);
  }
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);

startApplication().catch(error => {
  console.error("SCANTY XMD startup failed:", error);
  process.exit(1);
});
