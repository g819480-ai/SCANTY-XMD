"use strict";

const baileys = require("@whiskeysockets/baileys");
const makeWASocket = baileys.default;
const DisconnectReason = baileys.DisconnectReason;
const Browsers = baileys.Browsers;
const fetchLatestWaWebVersion = baileys.fetchLatestWaWebVersion;
const pino = require("pino");
const crypto = require("crypto");

const {
  useMongoAuthState,
  getMongoAuth,
  markWelcomeSent,
  listMongoUsers,
  WhatsAppAuth
} = require("./mongo-auth");
const { sendWelcome } = require("./welcome");
const { handleMessage } = require("./message-handler");

const sessions = new Map();
const pairingRequests = new Map();
const startLocks = new Map();
const welcomeLocks = new Map();
const logger = pino({ level: process.env.LOG_LEVEL || "silent" });
const RECONNECT_DELAY = 5000;
const REQUEST_RETENTION = 30 * 60 * 1000;

function normalizeNumber(value) {
  return String(value || "").replace(/\D/g, "");
}
function getOwnerJid(sock) {
  return sock?.user?.id || null;
}
function getSession(userId) {
  return sessions.get(userId) || null;
}
function getSessionStatus(userId) {
  return getSession(userId)?.status || "offline";
}
function getAllSessions() {
  return [...sessions.values()].map(session => ({
    userId: session.userId,
    phoneNumber: session.phoneNumber,
    status: session.status,
    ownerJid: session.ownerJid
  }));
}

async function withStartLock(userId, operation) {
  const previous = startLocks.get(userId) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  startLocks.set(userId, current);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (startLocks.get(userId) === current) startLocks.delete(userId);
  }
}

function rememberPairingRequest(requestId, session) {
  pairingRequests.set(requestId, { session, createdAt: Date.now(), finishedAt: null });
}
function finishPairingRequest(requestId) {
  const request = pairingRequests.get(requestId);
  if (request && !request.finishedAt) request.finishedAt = Date.now();
}
function cleanupPairingRequests() {
  const now = Date.now();
  for (const [id, request] of pairingRequests) {
    if (request.finishedAt && now - request.finishedAt > REQUEST_RETENTION) pairingRequests.delete(id);
  }
}

async function closeSocket(session, reason = "SCANTY XMD session closed.") {
  if (!session || session.closed) return;
  session.closed = true;
  session.manualClose = true;
  if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
  if (session.pairingTimer) clearTimeout(session.pairingTimer);
  session.reconnectTimer = null;
  session.pairingTimer = null;
  try {
    session.sock?.end(new Error(reason));
  } catch (error) {
    console.error("Socket close error:", error.message);
  }
}

async function withWelcomeLock(accountNumber, operation) {
  const key = accountNumber || "unknown-account";
  const previous = welcomeLocks.get(key) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  welcomeLocks.set(key, current);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (welcomeLocks.get(key) === current) welcomeLocks.delete(key);
  }
}

async function sendFirstWelcome(session, sock, ownerJid, accountNumber) {
  return withWelcomeLock(accountNumber, async () => {
    const alreadyWelcomed = await WhatsAppAuth.exists({ phoneNumber: accountNumber, welcomeSent: true });
    if (alreadyWelcomed) {
      await markWelcomeSent(session.userId);
      return;
    }
    const savedAuth = await getMongoAuth(session.userId);
    if (savedAuth?.welcomeSent) return;
    if (await sendWelcome(sock, ownerJid)) await markWelcomeSent(session.userId);
  });
}

async function registerConnectedOwner(session, sock) {
  const ownerJid = getOwnerJid(sock);
  if (!ownerJid) return;
  const accountNumber = normalizeNumber(ownerJid.split("@")[0].split(":")[0]);
  session.ownerJid = ownerJid;
  session.phoneNumber = accountNumber || session.phoneNumber;
  const result = await WhatsAppAuth.updateOne(
    { userId: session.userId },
    { $set: { ownerJid, phoneNumber: session.phoneNumber || null } }
  );
  if (!result.matchedCount) throw new Error("WhatsApp auth record is unavailable.");
  await sendFirstWelcome(session, sock, ownerJid, accountNumber);
}

async function getWhatsAppVersion() {
  if (typeof fetchLatestWaWebVersion !== "function") return undefined;
  try {
    const result = await fetchLatestWaWebVersion();
    if (Array.isArray(result?.version) && result.version.length === 3) return result.version;
    throw new Error("Unexpected WhatsApp Web version response.");
  } catch (error) {
    // Use Baileys' bundled default rather than preventing a socket from starting
    // when the version endpoint is temporarily unavailable.
    console.error("WhatsApp Web version lookup failed; using Baileys default:", error.message);
    return undefined;
  }
}

async function requestPairingCode(session, sock, normalizedPhoneNumber) {
  if (
    session.mode !== "code" ||
    session.auth.state.creds.registered !== false ||
    session.pairingCodeRequested ||
    session.closed ||
    session.sock !== sock ||
    sessions.get(session.userId) !== session
  ) return;

  // Mark before awaiting so repeated QR updates can never trigger a second request.
  session.pairingCodeRequested = true;
  try {
    const code = await sock.requestPairingCode(normalizedPhoneNumber);
    if (session.closed || session.sock !== sock || sessions.get(session.userId) !== session) return;
    if (!code) throw new Error("WhatsApp did not return a pairing code.");
    session.code = String(code).replace(/(.{4})/g, "$1 ").trim();
    session.status = "code";
    session.message = "Pairing code ready. Enter it in WhatsApp.";
    session.messageError = null;
  } catch (error) {
    if (session.closed || session.sock !== sock || sessions.get(session.userId) !== session) return;
    session.status = "failed";
    session.message = "Could not generate pairing code. Please try again.";
    session.messageError = error?.message || String(error);
    finishPairingRequest(session.requestId);
    // Preserve this socket and its auth record; do not close/logout on request failure.
    console.error("Pairing code error:", session.messageError);
  }
}

function attachSocket(session, version) {
  const sock = makeWASocket({
    auth: session.auth.state,
    ...(version ? { version } : {}),
    printQRInTerminal: false,
    logger,
    browser: typeof Browsers?.macOS === "function" ? Browsers.macOS("Chrome") : ["SCANTY XMD", "Chrome", "1.0.0"],
    markOnlineOnConnect: false,
    generateHighQualityLinkPreview: false,
    syncFullHistory: false,
    connectTimeoutMs: 60000,
    defaultQueryTimeoutMs: 60000,
    keepAliveIntervalMs: 25000
  });
  session.sock = sock;
  session.closed = false;

  sock.ev.on("creds.update", async () => {
    if (session.sock !== sock || session.closed) return;
    try {
      await session.auth.saveCreds();
    } catch (error) {
      console.error("MongoDB credential save error:", error.message);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages }) => {
    if (session.closed || session.sock !== sock || sessions.get(session.userId) !== session) return;
    for (const message of messages || []) {
      try {
        if (message?.key?.remoteJid === "status@broadcast") {
          await autoViewStatus(sock, message);
          continue;
        }
        if (message?.key?.remoteJid?.endsWith("@newsletter")) continue;
        await handleMessage(sock, message, session);
      } catch (error) {
        console.error("Message handler error:", error?.message || error);
      }
    }
  });

  sock.ev.on("connection.update", update => {
    void onConnectionUpdate(session, sock, update);
  });
}

async function autoViewStatus(sock, message) {
  const key = message?.key;
  if (!key || key.remoteJid !== "status@broadcast" || !key.id) return false;
  try {
    await sock.readMessages([{
      remoteJid: "status@broadcast",
      id: key.id,
      participant: key.participant || undefined,
      fromMe: false
    }]);
    return true;
  } catch (error) {
    console.error("Auto-view status error:", error?.message || error);
    return false;
  }
}

function getStatusCode(lastDisconnect) {
  return lastDisconnect?.error?.output?.statusCode || lastDisconnect?.error?.statusCode || null;
}

function scheduleReconnect(session) {
  if (session.reconnectTimer || session.manualClose) return;
  session.status = "offline";
  session.message = "Connection lost. Reconnecting...";
  session.reconnectTimer = setTimeout(async () => {
    session.reconnectTimer = null;
    await withStartLock(session.userId, async () => {
      if (session.manualClose || sessions.get(session.userId) !== session) return;
      try {
        const oldSocket = session.sock;
        session.closed = true;
        try { oldSocket?.end(new Error("Replacing disconnected socket.")); } catch {}
        session.mode = session.auth.state.creds.registered ? "restore" : session.mode;
        const version = await getWhatsAppVersion();
        attachSocket(session, version);
      } catch (error) {
        session.status = "offline";
        session.message = "Reconnect failed. Retrying...";
        console.error("Reconnect error:", error.message);
        scheduleReconnect(session);
      }
    });
  }, RECONNECT_DELAY);
}

async function onConnectionUpdate(session, sock, update) {
  if (session.closed || session.sock !== sock || sessions.get(session.userId) !== session) return;
  const { connection, lastDisconnect, qr } = update;

  if (qr && session.mode === "qr") {
    session.qr = qr;
    session.status = "qr";
    session.message = "QR code ready. Scan using WhatsApp.";
  }
  if (qr && session.mode === "code") {
    const normalizedPhoneNumber = normalizeNumber(session.phoneNumber);
    if (/^\d{8,15}$/.test(normalizedPhoneNumber)) {
      void requestPairingCode(session, sock, normalizedPhoneNumber);
    } else {
      session.status = "failed";
      session.message = "Enter a valid phone number with country code.";
      finishPairingRequest(session.requestId);
    }
  }
  if (connection === "connecting" && session.status !== "qr" && session.status !== "code") {
    session.status = "connecting";
    session.message = "Connecting to WhatsApp...";
  }
  if (connection === "open" && !session.opening) {
    session.opening = true;
    session.connected = true;
    session.status = "connected";
    session.message = "WhatsApp connected successfully.";
    session.qr = null;
    session.code = null;
    if (session.pairingTimer) clearTimeout(session.pairingTimer);
    session.pairingTimer = null;
    session.ownerJid = getOwnerJid(sock);
    try {
      await session.auth.saveCreds();
      await registerConnectedOwner(session, sock);
    } catch (error) {
      console.error("Connection setup error:", error.message);
    } finally {
      session.opening = false;
      finishPairingRequest(session.requestId);
    }
    return;
  }
  if (connection !== "close" || session.manualClose) return;
  session.connected = false;
  session.closed = true;
  const statusCode = getStatusCode(lastDisconnect);
  if (Number(statusCode) === Number(DisconnectReason.loggedOut) || Number(statusCode) === 401) {
    session.status = "logged_out";
    session.message = "WhatsApp account logged out.";
    finishPairingRequest(session.requestId);
    return;
  }
  if (session.mode === "code" || session.mode === "qr") {
    session.status = "failed";
    session.message = `WhatsApp connection closed (${statusCode || "unknown"}).`;
    finishPairingRequest(session.requestId);
    return;
  }
  session.closed = false;
  scheduleReconnect(session);
}

async function createSession({ userId, phoneNumber = null, requestId = null, mode = "restore" }) {
  const auth = await useMongoAuthState(userId);
  const session = {
    userId,
    phoneNumber,
    requestId,
    mode,
    auth,
    sock: null,
    status: "starting",
    code: null,
    qr: null,
    message: "Starting WhatsApp connection...",
    messageError: null,
    ownerJid: null,
    connected: false,
    closed: false,
    manualClose: false,
    reconnectTimer: null,
    pairingTimer: null,
    pairingCodeRequested: false,
    opening: false
  };
  sessions.set(userId, session);
  try {
    const version = await getWhatsAppVersion();
    attachSocket(session, version);
    return session;
  } catch (error) {
    session.closed = true;
    if (sessions.get(userId) === session) sessions.delete(userId);
    throw error;
  }
}

async function startUserSession(userId, phoneNumber = null) {
  if (!userId) throw new Error("Internal session identifier is required.");
  return withStartLock(userId, async () => {
    const existing = sessions.get(userId);
    if (existing && !existing.closed) return existing;
    return createSession({ userId, phoneNumber, mode: "restore" });
  });
}

async function startPairingSession({ requestId, mode, phoneNumber }) {
  if (!requestId) throw new Error("Pairing request is missing.");
  if (!["code", "qr"].includes(mode)) throw new Error("Invalid pairing mode.");
  cleanupPairingRequests();
  const number = normalizeNumber(phoneNumber);
  if (mode === "code" && !/^\d{8,15}$/.test(number)) throw new Error("Enter a valid international phone number.");
  const userId = `wa_${crypto.randomUUID()}`;
  const session = await withStartLock(userId, () => createSession({
    userId,
    phoneNumber: mode === "code" ? number : null,
    requestId,
    mode
  }));
  rememberPairingRequest(requestId, session);
  return { status: session.status, message: session.message };
}

async function getPairingStatus(requestId) {
  const request = pairingRequests.get(requestId);
  const session = request?.session;
  if (!session) return { status: "failed", message: "Pairing request not found. Please start again." };
  if (["connected", "failed", "logged_out"].includes(session.status)) finishPairingRequest(requestId);
  return {
    status: session.status,
    code: session.code,
    qr: session.qr,
    message: session.message,
    ...(session.messageError ? { error: session.messageError } : {})
  };
}

async function stopUserSession(userId) {
  const session = sessions.get(userId);
  if (!session) return false;
  await closeSocket(session, "SCANTY XMD is shutting down.");
  if (sessions.get(userId) === session) sessions.delete(userId);
  return true;
}

async function restoreSessions() {
  const records = await listMongoUsers();
  for (const record of records || []) {
    if (!record.userId || !record.creds?.registered) continue;
    try {
      await startUserSession(record.userId, record.phoneNumber || null);
    } catch (error) {
      console.error("Restore failed for a WhatsApp session:", error.message);
    }
  }
}

module.exports = {
  startUserSession,
  startPairingSession,
  getPairingStatus,
  stopUserSession,
  getSession,
  getSessionStatus,
  getAllSessions,
  restoreSessions,
  getOwnerJid,
  autoViewStatus
};
