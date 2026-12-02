"use strict";

const baileys = require("@whiskeysockets/baileys");
const makeWASocket = baileys.default;
const DisconnectReason = baileys.DisconnectReason;
const pino = require("pino");
const crypto = require("crypto");

const {
  useMongoAuthState,
  getMongoAuth,
  markWelcomeSent,
  listMongoUsers,
  WhatsAppAuth,
  rekeyMongoAuth
} = require("./mongo-auth");
const { sendWelcome } = require("./welcome");
const { handleMessage, rekeyCustomerData } = require("./message-handler");

const sessions = new Map();
const pairingRequests = new Map();
const startLocks = new Map();
const ownerSessions = new Map();
const logger = pino({ level: "silent" });

const PAIRING_CODE_DELAY = Math.max(1000, Number(process.env.PAIRING_CODE_DELAY || 3000));
const RECONNECT_DELAY = 5000;
const REQUEST_RETENTION = 30 * 60 * 1000;

function normalizeNumber(value) {
  return String(value || "").replace(/\D/g, "");
}

function getOwnerJid(sock) {
  return sock?.user?.id || null;
}

function canonicalUserId(number) {
  return `phone_${normalizeNumber(number)}`;
}

function getSession(userId) {
  return sessions.get(userId) || null;
}

function getSessionStatus(userId) {
  return getSession(userId)?.status || "offline";
}

function getAllSessions() {
  return [...new Set(sessions.values())].map(session => ({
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

function finishPairingRequest(requestId) {
  const request = pairingRequests.get(requestId);
  if (request && !request.finishedAt) request.finishedAt = Date.now();
}

function rememberPairingRequest(requestId, session) {
  pairingRequests.set(requestId, { session, createdAt: Date.now(), finishedAt: null });
}

function cleanupPairingRequests() {
  const now = Date.now();
  for (const [id, request] of pairingRequests) {
    if (request.finishedAt && now - request.finishedAt > REQUEST_RETENTION) pairingRequests.delete(id);
  }
}

function removeSessionMapping(session) {
  for (const [key, value] of sessions) {
    if (value === session) sessions.delete(key);
  }
  if (session.ownerJid && ownerSessions.get(normalizeNumber(session.ownerJid.split("@")[0].split(":")[0])) === session) {
    ownerSessions.delete(normalizeNumber(session.ownerJid.split("@")[0].split(":")[0]));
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

async function saveOwnerAndWelcome(session, sock) {
  const ownerJid = getOwnerJid(sock);
  if (!ownerJid) return;
  session.ownerJid = ownerJid;
  const ownerNumber = normalizeNumber(ownerJid.split("@")[0].split(":")[0]);
  const desiredId = canonicalUserId(ownerNumber);
  const existingOwnerSession = ownerSessions.get(ownerNumber);

  if (existingOwnerSession && existingOwnerSession !== session && !existingOwnerSession.closed) {
    // Keep the already active socket. Never delete or overwrite the newly saved auth record.
    await WhatsAppAuth.updateOne({ userId: session.userId }, { $set: { ownerJid, phoneNumber: ownerNumber || null } });
    session.status = "connected";
    session.message = "WhatsApp account is already connected.";
    finishPairingRequest(session.requestId);
    await closeSocket(session, "Another active session already owns this WhatsApp account.");
    removeSessionMapping(session);
    return;
  }

  if (session.userId !== desiredId) {
    const oldId = session.userId;
    const moved = await rekeyMongoAuth(oldId, desiredId);
    if (moved) {
      await rekeyCustomerData(oldId, desiredId);
      removeSessionMapping(session);
      session.userId = desiredId;
      sessions.set(desiredId, session);
    } else {
      const existing = sessions.get(desiredId);
      if (existing && existing !== session && !existing.closed) {
        await closeSocket(session, "Another active session already owns this WhatsApp account.");
        removeSessionMapping(session);
        return;
      }
      // A previous record exists; preserve both records and use its stable account key.
      session.userId = desiredId;
      sessions.set(desiredId, session);
      removeSessionMapping(session);
      sessions.set(desiredId, session);
    }
  }

  ownerSessions.set(ownerNumber, session);
  session.phoneNumber = ownerNumber || session.phoneNumber;
  await WhatsAppAuth.updateOne({ userId: session.userId }, { $set: { ownerJid, phoneNumber: session.phoneNumber || null } });

  const savedAuth = await getMongoAuth(session.userId);
  if (!savedAuth?.welcomeSent && !session.welcomeInFlight) {
    session.welcomeInFlight = true;
    try {
      if (await sendWelcome(sock, ownerJid)) await markWelcomeSent(session.userId);
    } finally {
      session.welcomeInFlight = false;
    }
  }
}

async function createSession({ userId, phoneNumber = null, requestId = null, mode = "restore" }) {
  const auth = await useMongoAuthState(userId);
  const session = {
    userId, phoneNumber, requestId, mode, auth, sock: null,
    status: "starting", code: null, qr: null,
    message: "Starting WhatsApp connection.", ownerJid: null,
    closed: false, manualClose: false, reconnectTimer: null,
    pairingTimer: null, pairingCodeRequested: false,
    welcomeInFlight: false, opening: false
  };
  sessions.set(userId, session);

  try {
    attachSocket(session);
    return session;
  } catch (error) {
    session.closed = true;
    if (sessions.get(userId) === session) sessions.delete(userId);
    throw error;
  }
}

function attachSocket(session) {
  const sock = makeWASocket({
    auth: session.auth.state,
    printQRInTerminal: false,
    logger,
    browser: ["SCANTY XMD", "Chrome", "1.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });
  session.sock = sock;
  session.closed = false;
  session.manualClose = false;
  session.opening = false;
  session.pairingCodeRequested = false;

  // Register each listener exactly once for this socket instance.
  sock.ev.on("creds.update", async () => {
    try {
      await session.auth.saveCreds();
    } catch (error) {
      console.error("MongoDB credential save error:", error.message);
    }
  });

  sock.ev.on("messages.upsert", async ({ messages }) => {
    if (session.closed || sessions.get(session.userId) !== session) return;
    for (const message of messages || []) {
      try {
        await handleMessage(sock, message, session);
      } catch (error) {
        console.error("Message handler error:", error.message);
      }
    }
  });

  sock.ev.on("connection.update", update => {
    void handleConnectionUpdate(session, sock, update);
  });

  if (session.mode === "code" && session.phoneNumber && !session.auth.state.creds.registered) {
    session.pairingTimer = setTimeout(async () => {
      if (session.closed || sessions.get(session.userId) !== session || session.pairingCodeRequested) return;
      session.pairingCodeRequested = true;
      try {
        const code = await sock.requestPairingCode(session.phoneNumber);
        if (session.closed || session.sock !== sock) return;
        session.code = String(code).replace(/(.{4})/g, "$1 ").trim();
        session.status = "code";
        session.message = "Pairing code ready. Enter it in WhatsApp.";
      } catch (error) {
        session.status = "failed";
        session.message = "Could not generate pairing code. Please try again.";
        finishPairingRequest(session.requestId);
        console.error("Pairing code error:", error.message);
        await closeSocket(session, "Pairing code request failed.");
      }
    }, PAIRING_CODE_DELAY);
  }
}

async function handleConnectionUpdate(session, sock, update) {
  if (session.closed || session.sock !== sock) return;
  const { connection, lastDisconnect, qr } = update;
  if (qr && session.mode === "qr") {
    session.qr = qr;
    session.status = "qr";
    session.message = "QR code ready. Scan using WhatsApp.";
  }
  if (connection === "connecting" && session.status !== "qr" && session.status !== "code") {
    session.status = "connecting";
    session.message = "Connecting to WhatsApp...";
  }
  if (connection === "open" && !session.opening) {
    session.opening = true;
    session.status = "connected";
    session.message = "WhatsApp connected successfully.";
    session.qr = null;
    session.code = null;
    if (session.pairingTimer) clearTimeout(session.pairingTimer);
    session.pairingTimer = null;
    try {
      await saveOwnerAndWelcome(session, sock);
    } catch (error) {
      console.error("Connection setup error:", error.message);
    } finally {
      session.opening = false;
      finishPairingRequest(session.requestId);
    }
    return;
  }
  if (connection !== "close") return;

  const statusCode = lastDisconnect?.error?.output?.statusCode;
  if (session.manualClose) return;
  if (statusCode === DisconnectReason.loggedOut) {
    session.status = "logged_out";
    session.message = "WhatsApp account logged out.";
    finishPairingRequest(session.requestId);
    return;
  }
  if (session.reconnectTimer) return;
  session.status = "offline";
  session.message = "Connection lost. Reconnecting...";
  session.reconnectTimer = setTimeout(async () => {
    session.reconnectTimer = null;
    if (session.manualClose) return;
    await withStartLock(session.userId, async () => {
      if (session.manualClose || sessions.get(session.userId) !== session) return;
      try {
        // Replace the closed socket in place; do not create a second session/listener set.
        session.closed = true;
        try { session.sock?.end(new Error("Replacing disconnected socket.")); } catch {}
        session.mode = session.auth.state.creds.registered ? "restore" : session.mode;
        attachSocket(session);
      } catch (error) {
        session.status = "offline";
        session.message = "Reconnect failed. Retrying...";
        console.error("Reconnect error:", error.message);
        session.reconnectTimer = setTimeout(() => {
          session.reconnectTimer = null;
          if (!session.manualClose && sessions.get(session.userId) === session) {
            void handleConnectionUpdate(session, session.sock, { connection: "close" });
          }
        }, RECONNECT_DELAY);
      }
    });
  }, RECONNECT_DELAY);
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

  let userId = mode === "code" ? canonicalUserId(number) : `qr_${crypto.randomUUID()}`;
  if (mode === "code") {
    const known = ownerSessions.get(number);
    if (known && !known.closed) {
      rememberPairingRequest(requestId, known);
      return { status: known.status, message: known.message };
    }
  }

  return withStartLock(userId, async () => {
    const existing = sessions.get(userId);
    if (existing && !existing.closed) {
      if (existing.status === "connected") {
        rememberPairingRequest(requestId, existing);
        return { status: existing.status, message: existing.message };
      }
      if (existing.status === "starting" || existing.status === "connecting" || existing.status === "qr" || existing.status === "code") {
        // A fresh request replaces only this account's pending attempt; auth is retained.
        await closeSocket(existing, "Superseded by a fresh pairing request.");
        removeSessionMapping(existing);
      } else {
        await closeSocket(existing, "Restarting pairing attempt.");
        removeSessionMapping(existing);
      }
    }
    const session = await createSession({ userId, phoneNumber: mode === "code" ? number : null, requestId, mode });
    rememberPairingRequest(requestId, session);
    return { status: session.status, message: session.message };
  });
}

async function getPairingStatus(requestId) {
  const request = pairingRequests.get(requestId);
  const session = request?.session;
  if (!session) return { status: "failed", message: "Pairing request not found. Please start again." };
  if (["connected", "failed", "logged_out"].includes(session.status)) finishPairingRequest(requestId);
  return { status: session.status, code: session.code, qr: session.qr, message: session.message };
}

async function stopUserSession(userId) {
  const session = sessions.get(userId);
  if (!session) return false;
  await closeSocket(session, "SCANTY XMD is shutting down.");
  removeSessionMapping(session);
  return true;
}

async function restoreSessions() {
  const users = await listMongoUsers();
  for (const user of users || []) {
    if (!user.userId || !user.creds?.registered) continue;
    const number = normalizeNumber(user.ownerJid?.split("@")[0]?.split(":")[0] || user.phoneNumber);
    if (number && ownerSessions.has(number)) continue;
    try {
      const session = await startUserSession(user.userId, user.phoneNumber || null);
      if (number) ownerSessions.set(number, session);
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
  getOwnerJid
};
