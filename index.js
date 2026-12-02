"use strict";

require("dotenv").config();
const express = require("express");
const mongoose = require("mongoose");
const crypto = require("crypto");
const QRCode = require("qrcode");
const sessionManager = require("./session-manager");
const { configurePairingServer } = require("./pairing-server");

const app = express();
const PORT = Number(process.env.PORT || 3000);
const MONGODB_URI = process.env.MONGODB_URI;
const MONGODB_DB = process.env.MONGODB_DB || "SCANTY_XMD";
let server;
let shuttingDown = false;
const apiRequests = new Map();
const TERMINAL_RETENTION = 30 * 60 * 1000;

app.disable("x-powered-by");
app.use(express.json({ limit: "1mb" }));

// Register corrected API handlers before the preserved pairing-page router.
app.post("/api/pair", async (req, res) => {
  try {
    const mode = req.body?.mode;
    const phoneNumber = String(req.body?.phoneNumber || "").replace(/\D/g, "");
    if (!["code", "qr"].includes(mode)) return res.status(400).json({ error: "Invalid connection mode." });
    if (mode === "code" && !/^\d{8,15}$/.test(phoneNumber)) return res.status(400).json({ error: "Enter a valid phone number with country code." });
    const requestId = crypto.randomUUID();
    apiRequests.set(requestId, { status: "starting", createdAt: Date.now() });
    const result = await sessionManager.startPairingSession({ requestId, mode, phoneNumber: mode === "code" ? phoneNumber : null });
    Object.assign(apiRequests.get(requestId), result || {});
    res.json({ requestId });
  } catch (error) {
    console.error("Pairing request error:", error.message);
    res.status(400).json({ error: "Could not start pairing. Check the number and try again." });
  }
});
app.get("/api/pair/status/:requestId", async (req, res) => {
  const local = apiRequests.get(req.params.requestId);
  if (!local) return res.status(404).json({ error: "Connection request not found. Start again." });
  try {
    const current = await sessionManager.getPairingStatus(req.params.requestId);
    const status = { ...local, ...(current || {}) };
    if (status.qr && typeof status.qr === "string" && !status.qr.startsWith("data:")) {
      status.qr = await QRCode.toDataURL(status.qr, { width: 300, margin: 2, color: { dark: "#07121b", light: "#ffffff" } });
    }
    Object.assign(local, status);
    if (["connected", "failed", "logged_out"].includes(status.status)) local.finishedAt = local.finishedAt || Date.now();
    for (const [id, request] of apiRequests) {
      if (request.finishedAt && Date.now() - request.finishedAt > TERMINAL_RETENTION) apiRequests.delete(id);
    }
    res.json(status);
  } catch (error) {
    console.error("Pairing status error:", error.message);
    res.status(500).json({ error: "Unable to retrieve connection status." });
  }
});
app.use("/", configurePairingServer(sessionManager));
app.get("/health", (req, res) => res.json({ success: true, name: "SCANTY XMD", database: mongoose.connection.readyState === 1 ? "connected" : "disconnected", uptime: Math.floor(process.uptime()) }));

async function startApplication() {
  if (!MONGODB_URI) throw new Error("MONGODB_URI is missing from environment variables.");
  await mongoose.connect(MONGODB_URI, { dbName: MONGODB_DB });
  console.log("SCANTY XMD MongoDB connected.");
  await sessionManager.restoreSessions();
  server = app.listen(PORT, "0.0.0.0", () => console.log(`SCANTY XMD running on port ${PORT}`));
}

async function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log("SCANTY XMD shutting down...");
  try {
    if (server) await new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    await Promise.all(sessionManager.getAllSessions().map(session => sessionManager.stopUserSession(session.userId)));
    await mongoose.disconnect();
    console.log("SCANTY XMD stopped safely.");
    process.exitCode = 0;
  } catch (error) {
    console.error("Shutdown error:", error.message);
    process.exitCode = 1;
  }
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
startApplication().catch(error => {
  console.error("SCANTY XMD startup failed:", error.message);
  process.exitCode = 1;
});
