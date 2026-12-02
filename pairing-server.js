
const express = require("express");
const QRCode = require("qrcode");
const crypto = require("crypto");

const router = express.Router();

let manager = null;
const requests = new Map();

const TERMINAL_RETENTION = 30 * 60 * 1000;

function cleanupRequests() {
  const now = Date.now();

  for (const [id, request] of requests.entries()) {
    if (
      ["connected", "failed"].includes(request.status) &&
      request.finishedAt &&
      now - request.finishedAt > TERMINAL_RETENTION
    ) {
      requests.delete(id);
    }
  }
}

function saveRequest(id, data) {
  const previous = requests.get(id) || {};

  const updated = {
    ...previous,
    ...data
  };

  if (
    ["connected", "failed"].includes(updated.status) &&
    !updated.finishedAt
  ) {
    updated.finishedAt = Date.now();
  }

  requests.set(id, updated);
  return updated;
}

function configurePairingServer(sessionManager) {
  if (!sessionManager) {
    throw new Error("Session manager is required.");
  }

  manager = sessionManager;

  router.get("/", (req, res) => {
    res.type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#050b12">
<title>SCANTY XMD | WhatsApp Connection</title>

<style>
* {
  box-sizing: border-box;
  margin: 0;
  padding: 0;
}

body {
  min-height: 100vh;
  padding: 25px 15px;
  font-family: Arial, sans-serif;
  color: #eafcff;
  background:
    radial-gradient(circle at 15% 15%, #073b50 0, transparent 35%),
    radial-gradient(circle at 85% 85%, #351b12 0, transparent 35%),
    #050b12;
  display: flex;
  justify-content: center;
  align-items: center;
  overflow-x: hidden;
}

body:before {
  content: "";
  position: fixed;
  inset: 0;
  pointer-events: none;
  opacity: .12;
  background-image:
    linear-gradient(#00d9ff 1px, transparent 1px),
    linear-gradient(90deg, #00d9ff 1px, transparent 1px);
  background-size: 35px 35px;
}

.container {
  width: 100%;
  max-width: 440px;
  position: relative;
  z-index: 1;
}

.header {
  text-align: center;
  margin-bottom: 22px;
}

.logo {
  width: 76px;
  height: 76px;
  margin: 0 auto 14px;
  display: grid;
  place-items: center;
  border: 1px solid #00dfff;
  border-radius: 20px;
  color: #00eaff;
  font-size: 25px;
  font-weight: 900;
  background: linear-gradient(145deg, #102b39, #08121c);
  box-shadow: 0 0 25px #00cfff44, inset 0 0 18px #00cfff22;
}

h1 {
  font-size: 25px;
  letter-spacing: 3px;
  color: #f3fdff;
  text-shadow: 0 0 15px #00cfff88;
}

.subtitle {
  color: #8aaab7;
  font-size: 12px;
  margin-top: 8px;
  letter-spacing: 1.5px;
}

.panel {
  padding: 22px;
  border: 1px solid #087d91;
  border-radius: 16px;
  background: linear-gradient(145deg, #101e29ee, #09131dee);
  box-shadow: 0 0 28px #00cfff18, inset 0 0 20px #00cfff08;
  position: relative;
}

.panel:before,
.panel:after {
  content: "";
  position: absolute;
  width: 35px;
  height: 3px;
  background: #00eaff;
  box-shadow: 0 0 12px #00eaff;
}

.panel:before {
  top: -1px;
  left: 22px;
}

.panel:after {
  bottom: -1px;
  right: 22px;
}

.section-title {
  font-size: 13px;
  color: #00eaff;
  letter-spacing: 2px;
  margin-bottom: 17px;
  text-align: center;
}

.tabs {
  display: flex;
  gap: 9px;
  margin-bottom: 22px;
}

.tab {
  flex: 1;
  padding: 12px 5px;
  border: 1px solid #245363;
  border-radius: 8px;
  color: #9bb9c4;
  background: #0a1720;
  font-weight: bold;
  cursor: pointer;
}

.tab.active {
  color: #00131a;
  background: #00dfff;
  border-color: #00eaff;
  box-shadow: 0 0 17px #00dfff55;
}

label {
  display: block;
  font-size: 12px;
  color: #9bb9c4;
  margin-bottom: 9px;
}

input {
  width: 100%;
  padding: 15px;
  border: 1px solid #236173;
  border-radius: 8px;
  outline: none;
  background: #07121b;
  color: white;
  font-size: 16px;
  margin-bottom: 14px;
}

input:focus {
  border-color: #00eaff;
  box-shadow: 0 0 12px #00dfff33;
}

.generate {
  width: 100%;
  padding: 15px;
  border: 0;
  border-radius: 8px;
  color: #00131a;
  background: linear-gradient(90deg, #00dfff, #00ffa6);
  font-weight: 900;
  letter-spacing: 1.5px;
  cursor: pointer;
  box-shadow: 0 0 18px #00dfff33;
}

.generate:disabled {
  opacity: .55;
  cursor: wait;
}

.result {
  display: none;
  margin-top: 20px;
  padding: 17px;
  border: 1px solid #176b7c;
  border-radius: 10px;
  background: #07141d;
  text-align: center;
}

.result-title {
  font-size: 11px;
  color: #86aab7;
  letter-spacing: 2px;
  margin-bottom: 13px;
}

.code {
  font-size: 30px;
  font-weight: 900;
  letter-spacing: 7px;
  color: #00edff;
  text-shadow: 0 0 15px #00dfff77;
  overflow-wrap: anywhere;
  margin: 12px 0;
}

.qr-image {
  width: 220px;
  height: 220px;
  max-width: 100%;
  padding: 10px;
  background: white;
  border-radius: 10px;
  object-fit: contain;
  margin: 5px auto 14px;
}

.copy {
  padding: 11px 18px;
  border: 1px solid #00dfff;
  border-radius: 7px;
  background: #0b2631;
  color: #00eaff;
  font-weight: bold;
  cursor: pointer;
  margin: 5px;
}

.status {
  margin-top: 17px;
  padding: 12px;
  border-radius: 7px;
  background: #0c2029;
  color: #00eaff;
  font-size: 12px;
  text-align: center;
  overflow-wrap: anywhere;
}

.dot {
  display: inline-block;
  width: 8px;
  height: 8px;
  border-radius: 50%;
  background: #ffad33;
  margin-right: 7px;
  box-shadow: 0 0 9px currentColor;
}

.footer {
  text-align: center;
  margin-top: 18px;
  color: #66838e;
  font-size: 11px;
  letter-spacing: 1px;
}

.hidden {
  display: none !important;
}

.notice {
  color: #7899a5;
  font-size: 11px;
  text-align: center;
  margin-top: 13px;
  line-height: 1.6;
}
</style>
</head>

<body>
<div class="container">

<header class="header">
  <div class="logo">SX</div>
  <h1>SCANTY XMD</h1>
  <p class="subtitle">WHATSAPP CONNECTION PORTAL</p>
</header>

<main class="panel">
  <div class="section-title">〔 CONNECT YOUR WHATSAPP 〕</div>

  <div class="tabs">
    <button class="tab active" id="codeTab" type="button"
      onclick="setMode('code')">PAIR CODE</button>

    <button class="tab" id="qrTab" type="button"
      onclick="setMode('qr')">QR CODE</button>
  </div>

  <div id="phoneSection">
    <label for="phone">WHATSAPP PHONE NUMBER</label>
    <input id="phone" type="tel"
      placeholder="233XXXXXXXXX" autocomplete="tel">
  </div>

  <button class="generate" id="generate" type="button"
    onclick="generateConnection()">
    GENERATE PAIRING CODE
  </button>

  <div class="result" id="result">
    <div class="result-title" id="resultTitle">YOUR PAIRING CODE</div>

    <div id="codeArea">
      <div class="code" id="pairCode">--------</div>
      <button class="copy" type="button" onclick="copyCode()">
        COPY CODE
      </button>
    </div>

    <div id="qrArea" class="hidden">
      <img id="qrImage" class="qr-image" alt="WhatsApp QR code">
      <br>
      <button class="copy" type="button" onclick="copyQR()">
        COPY QR IMAGE
      </button>
    </div>

    <div class="status" id="status">
      <span class="dot"></span>
      Waiting for connection...
    </div>
  </div>

  <p class="notice">
    Keep this page open while connecting your WhatsApp account.
    Never share your pairing code or QR code with anyone.
  </p>
</main>

<footer class="footer">
  SCANTY XMD • SECURE WHATSAPP LINKING
</footer>

</div>

<script>
let mode = "code";
let requestId = null;
let polling = null;
let generating = false;

function setMode(selected) {
  if (generating) return;

  mode = selected;
  requestId = null;

  if (polling) {
    clearInterval(polling);
    polling = null;
  }

  document.getElementById("codeTab").classList.toggle(
    "active", mode === "code"
  );

  document.getElementById("qrTab").classList.toggle(
    "active", mode === "qr"
  );

  document.getElementById("phoneSection").classList.toggle(
    "hidden", mode === "qr"
  );

  document.getElementById("generate").textContent =
    mode === "code"
      ? "GENERATE PAIRING CODE"
      : "GENERATE QR CODE";

  document.getElementById("result").style.display = "none";
  document.getElementById("qrImage").removeAttribute("src");
}

function setStatus(message) {
  const status = document.getElementById("status");
  status.textContent = message;
}

async function generateConnection() {
  if (generating) return;

  const phone = document.getElementById("phone").value.trim();

  if (mode === "code" && !/^\\d{8,15}$/.test(phone)) {
    alert("Enter your phone number with country code, numbers only.");
    return;
  }

  generating = true;

  const button = document.getElementById("generate");
  button.disabled = true;
  button.textContent = "CONNECTING...";

  if (polling) clearInterval(polling);

  requestId = null;

  document.getElementById("result").style.display = "block";

  document.getElementById("codeArea").classList.toggle(
    "hidden", mode !== "code"
  );

  document.getElementById("qrArea").classList.toggle(
    "hidden", mode !== "qr"
  );

  document.getElementById("resultTitle").textContent =
    mode === "code" ? "YOUR PAIRING CODE" : "SCAN WITH WHATSAPP";

  document.getElementById("pairCode").textContent = "--------";
  document.getElementById("qrImage").removeAttribute("src");

  setStatus("Preparing WhatsApp connection...");

  try {
    const response = await fetch("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        mode,
        phoneNumber: phone
      })
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Unable to start connection.");
    }

    if (!data.requestId) {
      throw new Error("Connection request was not created.");
    }

    requestId = data.requestId;
    generating = false;

    await checkStatus();

    if (requestId) {
      polling = setInterval(checkStatus, 2000);
    }

  } catch (error) {
    generating = false;
    setStatus(error.message);
    resetButton();
  }
}

function resetButton() {
  const button = document.getElementById("generate");
  button.disabled = false;
  button.textContent = mode === "code"
    ? "GENERATE PAIRING CODE"
    : "GENERATE QR CODE";
}

async function checkStatus() {
  if (!requestId) return;

  const currentRequest = requestId;

  try {
    const response = await fetch(
      "/api/pair/status/" + encodeURIComponent(currentRequest)
    );

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Unable to check connection.");
    }

    if (currentRequest !== requestId) return;

    if (data.code) {
      document.getElementById("pairCode").textContent = data.code;
    }

    if (data.qr) {
      const qrImage = document.getElementById("qrImage");

      if (qrImage.src !== data.qr) {
        qrImage.src = data.qr;
      }
    }

    if (data.status === "connected") {
      setStatus("WhatsApp connected successfully!");
      stopPolling();
    } else if (data.status === "failed") {
      setStatus(data.message || "Connection failed. Try again.");
      stopPolling();
    } else if (data.status === "qr") {
      setStatus("QR ready. Scan it using WhatsApp.");
    } else if (data.status === "code") {
      setStatus("Pairing code ready. Enter it in WhatsApp.");
    } else {
      setStatus(data.message || "Waiting for WhatsApp connection...");
    }

  } catch (error) {
    setStatus(error.message);
  }
}

function stopPolling() {
  if (polling) clearInterval(polling);
  polling = null;
  resetButton();
}

async function copyCode() {
  const code = document.getElementById("pairCode").textContent;

  if (!code || code === "--------") return;

  try {
    await navigator.clipboard.writeText(code);
    setStatus("Pairing code copied!");
  } catch {
    setStatus("Unable to copy. Select the code manually.");
  }
}

async function copyQR() {
  const image = document.getElementById("qrImage");

  if (!image.src) return;

  try {
    const response = await fetch(image.src);
    const blob = await response.blob();

    if (!navigator.clipboard || !window.ClipboardItem) {
      throw new Error("Clipboard image support unavailable.");
    }

    await navigator.clipboard.write([
      new ClipboardItem({ [blob.type]: blob })
    ]);

    setStatus("QR image copied!");
  } catch {
    setStatus("QR image copying is not supported by this browser.");
  }
}
</script>
</body>
</html>`);
  });

  router.post("/api/pair", async (req, res) => {
    try {
      cleanupRequests();

      const mode = req.body?.mode;
      const phoneNumber = String(req.body?.phoneNumber || "")
        .replace(/\\D/g, "");

      if (!["code", "qr"].includes(mode)) {
        return res.status(400).json({
          error: "Invalid connection mode."
        });
      }

      if (mode === "code" && !/^\\d{8,15}$/.test(phoneNumber)) {
        return res.status(400).json({
          error: "Enter a valid phone number with country code."
        });
      }

      const requestId = crypto.randomUUID();

      saveRequest(requestId, {
        status: "starting",
        code: null,
        qr: null,
        message: "Starting WhatsApp connection..."
      });

      try {
        const result = await manager.startPairingSession({
          requestId,
          mode,
          phoneNumber: mode === "code" ? phoneNumber : null
        });

        if (result && typeof result === "object") {
          saveRequest(requestId, result);
        }
      } catch (error) {
        saveRequest(requestId, {
          status: "failed",
          message: error.message || "Could not start pairing."
        });

        throw error;
      }

      return res.json({ requestId });

    } catch (error) {
      console.error("Pairing request error:", error);

      return res.status(500).json({
        error: error.message || "Could not start pairing."
      });
    }
  });

  router.get("/api/pair/status/:requestId", async (req, res) => {
    try {
      const requestId = req.params.requestId;
      const localStatus = requests.get(requestId);

      if (!localStatus) {
        return res.status(404).json({
          error: "Connection request not found. Start again."
        });
      }

      const managerStatus = await manager.getPairingStatus(requestId);

      const status = {
        ...localStatus,
        ...(managerStatus || {})
      };

      if (
        status.qr &&
        typeof status.qr === "string" &&
        !status.qr.startsWith("data:")
      ) {
        status.qr = await QRCode.toDataURL(status.qr, {
          width: 300,
          margin: 2,
          color: {
            dark: "#07121b",
            light: "#ffffff"
          }
        });
      }

      saveRequest(requestId, status);

      return res.json(status);

    } catch (error) {
      console.error("Pairing status error:", error);

      return res.status(500).json({
        error: "Unable to retrieve connection status."
      });
    }
  });

  return router;
}

module.exports = { configurePairingServer };
