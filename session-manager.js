"use strict";

const baileys = require("@whiskeysockets/baileys");
const makeWASocket = baileys.default;
const DisconnectReason = baileys.DisconnectReason;
const pino = require("pino");
const crypto = require("crypto");
const { useMongoAuthState, getMongoAuth, markWelcomeSent, listMongoUsers, WhatsAppAuth } = require("./mongo-auth");
const { sendWelcome } = require("./welcome");
const { handleMessage } = require("./message-handler");

const sessions = new Map();
const pairingRequests = new Map();
const startLocks = new Map();
const ownerSessions = new Map();
const logger = pino({ level: "silent" });
const PAIRING_CODE_DELAY = Math.max(1000, Number(process.env.PAIRING_CODE_DELAY || 3000));
const RECONNECT_DELAY = 5000;
const REQUEST_RETENTION = 30 * 60 * 1000;

function normalizeNumber(value) { return String(value || "").replace(/\D/g, ""); }
function canonicalUserId(number) { return `phone_${normalizeNumber(number)}`; }
function getOwnerJid(sock) { return sock?.user?.id || null; }
function getSession(userId) { return sessions.get(userId) || null; }
function getSessionStatus(userId) { return getSession(userId)?.status || "offline"; }
function getAllSessions() {
  return [...new Set(sessions.values())].map(session => ({ userId: session.userId, phoneNumber: session.phoneNumber, status: session.status, ownerJid: session.ownerJid }));
}
async function withStartLock(userId, operation) {
  const previous = startLocks.get(userId) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  startLocks.set(userId, current);
  await previous.catch(() => {});
  try { return await operation(); }
  finally { release(); if (startLocks.get(userId) === current) startLocks.delete(userId); }
}
function rememberPairingRequest(requestId, session) { pairingRequests.set(requestId, { session, createdAt: Date.now(), finishedAt: null }); }
function finishPairingRequest(requestId) {
  const request = pairingRequests.get(requestId);
  if (request && !request.finishedAt) request.finishedAt = Date.now();
}
function cleanupPairingRequests() {
  const now = Date.now();
  for (const [id, request] of pairingRequests) if (request.finishedAt && now - request.finishedAt > REQUEST_RETENTION) pairingRequests.delete(id);
}
function removeSessionMapping(session) {
  for (const [key, value] of sessions) if (value === session) sessions.delete(key);
  const number = normalizeNumber(session.ownerJid?.split("@")[0]?.split(":")[0]);
  if (number && ownerSessions.get(number) === session) ownerSessions.delete(number);
}
async function closeSocket(session, reason = "SCANTY XMD session closed.") {
  if (!session || session.closed) return;
  session.closed = true;
  session.manualClose = true;
  if (session.reconnectTimer) clearTimeout(session.reconnectTimer);
  if (session.pairingTimer) clearTimeout(session.pairingTimer);
  session.reconnectTimer = null;
  session.pairingTimer = null;
  try { session.sock?.end(new Error(reason)); }
  catch (error) { console.error("Socket close error:", error.message); }
}

async function sendFirstWelcome(session, sock, ownerJid) {
  if (session.welcomeInFlight) return;
  session.welcomeInFlight = true;
  try {
    const saved = await getMongoAuth(session.userId);
    if (saved?.welcomeSent) return;
    const sent = await sendWelcome(sock, ownerJid);
    if (sent) await markWelcomeSent(session.userId);
  } finally { session.welcomeInFlight = false; }
}

async function registerConnectedOwner(session, sock) {
  const jid = getOwnerJid(sock);
  if (!jid) return;
  const number = normalizeNumber(jid.split("@")[0].split(":")[0]);
  session.ownerJid = jid;
  const other = number ? ownerSessions.get(number) : null;

  if (other && other !== session && !other.closed) {
    // Preserve the established connection and both MongoDB auth records. The duplicate
    // account's record is marked with its owner JID so restoration can detect the collision.
    await WhatsAppAuth.updateOne({ userId: session.userId }, { $set: { ownerJid: jid, phoneNumber: number || null } });
    session.status = "failed";
    session.message = "This WhatsApp account is already connected.";
    finishPairingRequest(session.requestId);
    await closeSocket(session, "WhatsApp account already has an active session.");
    removeSessionMapping(session);
    return;
  }

  if (number) ownerSessions.set(number, session);
  session.phoneNumber = number || session.phoneNumber;
  // Keep the auth document's original userId. Auth state closures, settings and bans all
  // remain bound to that key; changing only the in-memory ID corrupts persistence/isolation.
  await WhatsAppAuth.updateOne({ userId: session.userId }, { $set: { ownerJid: jid, phoneNumber: session.phoneNumber || null } });
  await sendFirstWelcome(session, sock, jid);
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
  session.opening = false;
  session.pairingCodeRequested = false;

  sock.ev.on("creds.update", async () => {
    try { await session.auth.saveCreds(); }
    catch (error) { console.error("MongoDB credential save error:", error.message); }
  });
  sock.ev.on("messages.upsert", async ({ messages }) => {
    if (session.closed || session.sock !== sock || sessions.get(session.userId) !== session) return;
    for (const message of messages || []) {
      try { await handleMessage(sock, message, session); }
      catch (error) { console.error("Message handler error:", error.message); }
    }
  });
  sock.ev.on("connection.update", update => { void onConnectionUpdate(session, sock, update); });

  if (session.mode === "code" && session.phoneNumber && !session.auth.state.creds.registered) {
    session.pairingTimer = setTimeout(async () => {
      if (session.closed || session.sock !== sock || session.pairingCodeRequested) return;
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

async function scheduleReconnect(session) {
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
        attachSocket(session);
      } catch (error) {
        session.status = "offline";
        session.message = "Reconnect failed. Retrying...";
        console.error("Reconnect error:", error.message);
        void scheduleReconnect(session);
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
    try { await registerConnectedOwner(session, sock); }
    catch (error) { console.error("Connection setup error:", error.message); }
    finally { session.opening = false; finishPairingRequest(session.requestId); }
    return;
  }
  if (connection !== "close") return;
  if (session.manualClose) return;
  const statusCode = lastDisconnect?.error?.output?.statusCode;
  if (statusCode === DisconnectReason.loggedOut) {
    session.status = "logged_out";
    session.message = "WhatsApp account logged out.";
    finishPairingRequest(session.requestId);
    return;
  }
  void scheduleReconnect(session);
}

async function createSession({ userId, phoneNumber = null, requestId = null, mode = "restore" }) {
  const auth = await useMongoAuthState(userId);
  const session = {
    userId, phoneNumber, requestId, mode, auth, sock: null,
    status: "starting", code: null, qr: null, message: "Starting WhatsApp connection...",
    ownerJid: null, closed: false, manualClose: false, reconnectTimer: null,
    pairingTimer: null, pairingCodeRequested: false, welcomeInFlight: false, opening: false
  };
  sessions.set(userId, session);
  try { attachSocket(session); return session; }
  catch (error) { session.closed = true; if (sessions.get(userId) === session) sessions.delete(userId); throw error; }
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

  const userId = mode === "code" ? canonicalUserId(number) : `qr_${crypto.randomUUID()}`;
  if (mode === "code") {
    const connected = ownerSessions.get(number);
    if (connected && !connected.closed) {
      rememberPairingRequest(requestId, connected);
      return { status: connected.status, message: connected.message };
    }
  }
  return withStartLock(userId, async () => {
    const existing = sessions.get(userId);
    if (existing && !existing.closed) {
      if (existing.status === "connected") {
        rememberPairingRequest(requestId, existing);
        return { status: existing.status, message: existing.message };
      }
      // Only supersede the pending attempt under this exact internal account key.
      await closeSocket(existing, "Superseded by a fresh pairing request.");
      removeSessionMapping(existing);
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
  const records = await listMongoUsers();
  // Prefer existing canonical phone records, then earlier records, to resolve legacy duplicates consistently.
  records.sort((a, b) => {
    const aCanonical = a.phoneNumber && a.userId === canonicalUserId(a.phoneNumber) ? 0 : 1;
    const bCanonical = b.phoneNumber && b.userId === canonicalUserId(b.phoneNumber) ? 0 : 1;
    return aCanonical - bCanonical || new Date(a.createdAt || 0) - new Date(b.createdAt || 0);
  });
  for (const user of records) {
    if (!user.userId || !user.creds?.registered) continue;
    const number = normalizeNumber(user.ownerJid?.split("@")[0]?.split(":")[0] || user.phoneNumber);
    if (number && ownerSessions.has(number)) continue;
    try {
      const session = await startUserSession(user.userId, user.phoneNumber || null);
      if (number) ownerSessions.set(number, session);
    } catch (error) { console.error("Restore failed for a WhatsApp session:", error.message); }
  }
}
module.exports = { startUserSession, startPairingSession, getPairingStatus, stopUserSession, getSession, getSessionStatus, getAllSessions, restoreSessions, getOwnerJid };
