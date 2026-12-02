"use strict";

const express = require("express");
const QRCode = require("qrcode");
const crypto = require("crypto");

const router = express.Router();
let manager = null;
const requests = new Map();
const TERMINAL_RETENTION = 30 * 60 * 1000;

function cleanupRequests() {
  const now = Date.now();
  for (const [id, request] of requests) {
    if (["connected", "failed", "logged_out"].includes(request.status) && request.finishedAt && now - request.finishedAt > TERMINAL_RETENTION) {
      requests.delete(id);
    }
  }
}

function saveRequest(id, data) {
  const previous = requests.get(id) || {};
  const updated = { ...previous, ...data };
  if (["connected", "failed", "logged_out"].includes(updated.status) && !updated.finishedAt) updated.finishedAt = Date.now();
  requests.set(id, updated);
  return updated;
}

function configurePairingServer(sessionManager) {
  if (!sessionManager) throw new Error("Session manager is required.");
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
*{box-sizing:border-box;margin:0;padding:0}
body{min-height:100vh;padding:25px 15px;font-family:Arial,sans-serif;color:#eafcff;background:radial-gradient(circle at 15% 15%,#073b50 0,transparent 35%),radial-gradient(circle at 85% 85%,#351b12 0,transparent 35%),#050b12;display:flex;justify-content:center;align-items:center;overflow-x:hidden}
body:before{content:"";position:fixed;inset:0;pointer-events:none;opacity:.12;background-image:linear-gradient(#00d9ff 1px,transparent 1px),linear-gradient(90deg,#00d9ff 1px,transparent 1px);background-size:35px 35px}
.container{width:100%;max-width:440px;position:relative;z-index:1}.header{text-align:center;margin-bottom:22px}.logo{width:76px;height:76px;margin:0 auto 14px;display:grid;place-items:center;border:1px solid #00dfff;border-radius:20px;color:#00eaff;font-size:25px;font-weight:900;background:linear-gradient(145deg,#102b39,#08121c);box-shadow:0 0 25px #00cfff44,inset 0 0 18px #00cfff22}
h1{font-size:25px;letter-spacing:3px;color:#f3fdff;text-shadow:0 0 15px #00cfff88}.subtitle{color:#8aaab7;font-size:12px;margin-top:8px;letter-spacing:1.5px}
.panel{padding:22px;border:1px solid #087d91;border-radius:16px;background:linear-gradient(145deg,#101e29ee,#09131dee);box-shadow:0 0 28px #00cfff18,inset 0 0 20px #00cfff08;position:relative}.panel:before,.panel:after{content:"";position:absolute;width:35px;height:3px;background:#00eaff;box-shadow:0 0 12px #00eaff}.panel:before{top:-1px;left:22px}.panel:after{bottom:-1px;right:22px}
.section-title{font-size:13px;color:#00eaff;letter-spacing:2px;margin-bottom:17px;text-align:center}.tabs{display:flex;gap:9px;margin-bottom:22px}.tab{flex:1;padding:12px 5px;border:1px solid #245363;border-radius:8px;color:#9bb9c4;background:#0a1720;font-weight:bold;cursor:pointer}.tab.active{color:#00131a;background:#00dfff;border-color:#00eaff;box-shadow:0 0 17px #00dfff55}
label{display:block;font-size:12px;color:#9bb9c4;margin-bottom:9px}input{width:100%;padding:15px;border:1px solid #236173;border-radius:8px;outline:none;background:#07121b;color:white;font-size:16px;margin-bottom:14px}input:focus{border-color:#00eaff;box-shadow:0 0 12px #00dfff33}
.generate{width:100%;padding:15px;border:0;border-radius:8px;color:#00131a;background:linear-gradient(90deg,#00dfff,#00ffa6);font-weight:900;letter-spacing:1.5px;cursor:pointer;box-shadow:0 0 18px #00dfff33}.generate:disabled{opacity:.55;cursor:wait}
.result{margin-top:15px;padding:17px;border:1px solid #176b7c;border-radius:10px;background:#07141d;text-align:center}.result-title{font-size:11px;color:#86aab7;letter-spacing:2px;margin-bottom:13px}.brand-code{font-size:19px;font-weight:900;letter-spacing:4px;color:#7affc9;text-shadow:0 0 12px #00ffa655;margin:7px 0 3px}.code{font-size:30px;font-weight:900;letter-spacing:7px;color:#00edff;text-shadow:0 0 15px #00dfff77;overflow-wrap:anywhere;margin:8px 0 12px}.qr-image{width:220px;height:220px;max-width:100%;padding:10px;background:white;border-radius:10px;object-fit:contain;margin:5px auto 14px}
.copy{padding:11px 18px;border:1px solid #00dfff;border-radius:7px;background:#0b2631;color:#00eaff;font-weight:bold;cursor:pointer;margin:5px}.status{margin-top:12px;padding:12px;border-radius:7px;background:#0c2029;color:#00eaff;font-size:12px;text-align:center;overflow-wrap:anywhere}.dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:#ffad33;margin-right:7px;box-shadow:0 0 9px currentColor}.footer{text-align:center;margin-top:18px;color:#66838e;font-size:11px;letter-spacing:1px}.hidden{display:none!important}.notice{color:#7899a5;font-size:11px;text-align:center;margin-top:13px;line-height:1.6}.result-list{margin-top:16px}.result-list:empty{display:none}.request-card+.request-card{margin-top:12px}
@media(max-width:420px){.panel{padding:18px}.code{font-size:25px;letter-spacing:5px}h1{font-size:22px}}
</style>
</head>
<body>
<div class="container">
<header class="header"><div class="logo">SX</div><h1>SCANTY XMD</h1><p class="subtitle">WHATSAPP CONNECTION PORTAL</p></header>
<main class="panel">
<div class="section-title">〔 CONNECT YOUR WHATSAPP 〕</div>
<div class="tabs">
<button class="tab active" id="codeTab" type="button" onclick="setMode('code')">PAIR CODE</button>
<button class="tab" id="qrTab" type="button" onclick="setMode('qr')">QR CODE</button>
</div>
<div id="phoneSection"><label for="phone">WHATSAPP PHONE NUMBER</label><input id="phone" type="tel" inputmode="numeric" placeholder="233XXXXXXXXX" autocomplete="tel"></div>
<button class="generate" id="generate" type="button" onclick="generateConnection()">GENERATE PAIRING CODE</button>
<div class="result-list" id="resultList" aria-live="polite"></div>
<p class="notice">Keep this page open while connecting your WhatsApp account. Never share your pairing code or QR code with anyone.</p>
</main>
<footer class="footer">SCANTY XMD • SECURE WHATSAPP LINKING</footer>
</div>
<script>
let mode = "code";
const activeRequests = new Map();

function setMode(selected) {
  mode = selected;
  document.getElementById("codeTab").classList.toggle("active", mode === "code");
  document.getElementById("qrTab").classList.toggle("active", mode === "qr");
  document.getElementById("phoneSection").classList.toggle("hidden", mode === "qr");
  document.getElementById("generate").textContent = mode === "code" ? "GENERATE PAIRING CODE" : "GENERATE QR CODE";
}

function makeRequestCard(requestMode) {
  const card = document.createElement("section");
  card.className = "result request-card";
  const title = document.createElement("div");
  title.className = "result-title";
  title.textContent = requestMode === "code" ? "YOUR WHATSAPP PAIRING CODE" : "SCAN WITH WHATSAPP";
  card.appendChild(title);
  const content = document.createElement("div");
  const status = document.createElement("div");
  status.className = "status";
  status.textContent = "Preparing WhatsApp connection...";
  if (requestMode === "code") {
    const brand = document.createElement("div");
    brand.className = "brand-code";
    brand.textContent = "SCANTY XD";
    const code = document.createElement("div");
    code.className = "code";
    code.textContent = "--------";
    const copy = document.createElement("button");
    copy.className = "copy";
    copy.type = "button";
    copy.textContent = "COPY CODE";
    copy.addEventListener("click", async () => {
      const realCode = code.dataset.realCode || "";
      if (!realCode) return;
      try { await navigator.clipboard.writeText(realCode); status.textContent = "Pairing code copied!"; }
      catch { status.textContent = "Unable to copy. Select the code manually."; }
    });
    content.append(brand, code, copy);
  } else {
    const image = document.createElement("img");
    image.className = "qr-image";
    image.alt = "WhatsApp QR code";
    image.classList.add("hidden");
    const copy = document.createElement("button");
    copy.className = "copy";
    copy.type = "button";
    copy.textContent = "COPY QR IMAGE";
    copy.addEventListener("click", async () => {
      if (!image.src) return;
      try {
        const response = await fetch(image.src);
        const blob = await response.blob();
        if (!navigator.clipboard || !window.ClipboardItem) throw new Error("Clipboard image support unavailable.");
        await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
        status.textContent = "QR image copied!";
      } catch { status.textContent = "QR image copying is not supported by this browser."; }
    });
    content.append(image, copy);
  }
  card.append(content, status);
  document.getElementById("resultList").prepend(card);
  return { card, status, code: content.querySelector(".code"), image: content.querySelector(".qr-image") };
}

async function generateConnection() {
  const currentMode = mode;
  const phone = document.getElementById("phone").value.trim();
  if (currentMode === "code" && !/^\\d{8,15}$/.test(phone)) {
    alert("Enter your phone number with country code, numbers only.");
    return;
  }
  const button = document.getElementById("generate");
  button.disabled = true;
  const originalText = button.textContent;
  button.textContent = "CONNECTING...";
  const view = makeRequestCard(currentMode);
  try {
    const response = await fetch("/api/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ mode: currentMode, phoneNumber: currentMode === "code" ? phone : "" })
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Unable to start connection.");
    if (!data.requestId) throw new Error("Connection request was not created.");
    const request = { id: data.requestId, mode: currentMode, view, timer: null };
    activeRequests.set(request.id, request);
    await checkStatus(request);
    if (activeRequests.has(request.id)) request.timer = setInterval(() => checkStatus(request), 2000);
  } catch (error) {
    view.status.textContent = error.message;
  } finally {
    button.disabled = false;
    button.textContent = mode === currentMode ? originalText : (mode === "code" ? "GENERATE PAIRING CODE" : "GENERATE QR CODE");
  }
}

async function checkStatus(request) {
  if (!activeRequests.has(request.id)) return;
  try {
    const response = await fetch("/api/pair/status/" + encodeURIComponent(request.id));
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Unable to check connection.");
    if (data.code && request.view.code) {
      const actualCode = String(data.code).replace(/\\s+/g, "");
      request.view.code.dataset.realCode = actualCode;
      request.view.code.textContent = data.code;
    }
    if (data.qr && request.view.image) {
      request.view.image.src = data.qr;
      request.view.image.classList.remove("hidden");
    }
    if (data.status === "connected") {
      request.view.status.textContent = "WhatsApp connected successfully!";
      finishRequest(request);
    } else if (data.status === "failed" || data.status === "logged_out") {
      request.view.status.textContent = data.message || "Connection failed. Try again.";
      finishRequest(request);
    } else if (data.status === "qr") request.view.status.textContent = "QR ready. Scan it using WhatsApp.";
    else if (data.status === "code") request.view.status.textContent = "Pairing code ready. Enter it in WhatsApp.";
    else request.view.status.textContent = data.message || "Waiting for WhatsApp connection...";
  } catch (error) {
    request.view.status.textContent = error.message;
  }
}
function finishRequest(request) {
  if (request.timer) clearInterval(request.timer);
  request.timer = null;
  activeRequests.delete(request.id);
}
</script>
</body>
</html>`);
  });

  router.post("/api/pair", async (req, res) => {
    try {
      cleanupRequests();
      const mode = req.body?.mode;
      const phoneNumber = String(req.body?.phoneNumber || "").replace(/\D/g, "");
      if (!["code", "qr"].includes(mode)) return res.status(400).json({ error: "Invalid connection mode." });
      if (mode === "code" && !/^\d{8,15}$/.test(phoneNumber)) return res.status(400).json({ error: "Enter a valid phone number with country code." });

      const requestId = crypto.randomUUID();
      saveRequest(requestId, { status: "starting", code: null, qr: null, message: "Starting WhatsApp connection..." });
      try {
        const result = await manager.startPairingSession({ requestId, mode, phoneNumber: mode === "code" ? phoneNumber : null });
        if (result && typeof result === "object") saveRequest(requestId, result);
      } catch (error) {
        saveRequest(requestId, { status: "failed", message: "Could not start pairing. Please try again." });
        throw error;
      }
      return res.json({ requestId });
    } catch (error) {
      console.error("Pairing request error:", error.message);
      return res.status(400).json({ error: "Could not start pairing. Check the number and try again." });
    }
  });

  router.get("/api/pair/status/:requestId", async (req, res) => {
    try {
      const requestId = req.params.requestId;
      const localStatus = requests.get(requestId);
      if (!localStatus) return res.status(404).json({ error: "Connection request not found. Start again." });
      const managerStatus = await manager.getPairingStatus(requestId);
      const status = { ...localStatus, ...(managerStatus || {}) };
      if (status.qr && typeof status.qr === "string" && !status.qr.startsWith("data:")) {
        status.qr = await QRCode.toDataURL(status.qr, { width: 300, margin: 2, color: { dark: "#07121b", light: "#ffffff" } });
      }
      saveRequest(requestId, status);
      return res.json(status);
    } catch (error) {
      console.error("Pairing status error:", error.message);
      return res.status(500).json({ error: "Unable to retrieve connection status." });
    }
  });
  return router;
}

module.exports = { configurePairingServer };
