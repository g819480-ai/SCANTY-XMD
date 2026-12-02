"use strict";

const baileys = require("@whiskeysockets/baileys");
const makeWASocket = baileys.default;
const DisconnectReason = baileys.DisconnectReason;
const Browsers = baileys.Browsers;
const fetchLatestBaileysVersion = baileys.fetchLatestBaileysVersion;
const makeCacheableSignalKeyStore =
  baileys.makeCacheableSignalKeyStore;

const pino = require("pino");
const crypto = require("crypto");

const {
  useMongoAuthState,
  getMongoAuth,
  markWelcomeSent,
  listMongoUsers,
  WhatsAppAuth
} = require("./mongo-auth");

const { handleMessage } = require("./message-handler");

let sendWelcome = null;

try {
  const welcome = require("./welcome");
  if (typeof welcome === "function") {
    sendWelcome = welcome;
  } else if (typeof welcome.sendWelcome === "function") {
    sendWelcome = welcome.sendWelcome;
  }
} catch (error) {
  console.error(
    "SCANTY XMD welcome module could not be loaded:",
    error?.message || error
  );
}

const sessions = new Map();
const pairingRequests = new Map();

const logger = pino({
  level: process.env.LOG_LEVEL || "info"
});

const RECONNECT_DELAY = 5000;
const PAIRING_REQUEST_RETENTION = 30 * 60 * 1000;

function normalizeNumber(number) {
  return String(number || "").replace(/\D/g, "");
}

function createSessionId() {
  return `wa_${crypto.randomUUID()}`;
}

function safeError(error) {
  return error?.message || String(error);
}

function publicSessionStatus(session) {
  if (!session) return null;

  return {
    userId: session.userId,
    requestId: session.requestId,
    phoneNumber: session.phoneNumber || null,
    mode: session.mode || null,
    status: session.status || null,
    code: session.code || null,
    qr: session.qr || null,
    message: session.message || null,
    messageError: session.messageError || null,
    connected: Boolean(session.connected),
    ownerJid: session.ownerJid || null
  };
}

function finishPairingRequest(requestId) {
  if (!requestId) return;

  const request = pairingRequests.get(requestId);

  if (!request) return;

  request.finishedAt = Date.now();

  if (
    request.status === "connected" ||
    request.status === "failed" ||
    request.status === "logged_out"
  ) {
    setTimeout(() => {
      pairingRequests.delete(requestId);
    }, PAIRING_REQUEST_RETENTION);
  }
}

function updatePairingRequest(session) {
  if (!session?.requestId) return;

  pairingRequests.set(session.requestId, {
    requestId: session.requestId,
    userId: session.userId,
    status: session.status,
    mode: session.mode,
    phoneNumber: session.phoneNumber,
    code: session.code || null,
    qr: session.qr || null,
    message: session.message || null,
    messageError: session.messageError || null,
    updatedAt: Date.now()
  });
}

async function getWhatsAppVersion() {
  if (typeof fetchLatestBaileysVersion !== "function") {
    return undefined;
  }

  try {
    const result = await fetchLatestBaileysVersion();

    if (
      Array.isArray(result?.version) &&
      result.version.length === 3
    ) {
      return result.version;
    }

    throw new Error("Unexpected Baileys version response.");
  } catch (error) {
    console.error(
      "WhatsApp Web version lookup failed; using Baileys default:",
      safeError(error)
    );

    return undefined;
  }
}

function isCurrentSocket(session, sock) {
  return Boolean(
    session &&
    sock &&
    !session.closed &&
    session.sock === sock &&
    sessions.get(session.userId) === session
  );
}

async function closeSocket(
  session,
  reason = "SCANTY XMD session closed."
) {
  if (!session || session.closed) return;

  session.closed = true;
  session.manualClose = true;
  session.connected = false;

  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
    session.reconnectTimer = null;
  }

  if (session.pairingTimer) {
    clearTimeout(session.pairingTimer);
    session.pairingTimer = null;
  }

  try {
    if (session.sock) {
      session.sock.end(new Error(reason));
    }
  } catch (error) {
    console.error(
      "SCANTY XMD socket close error:",
      safeError(error)
    );
  }
}

function scheduleReconnect(session) {
  if (!session) return;
  if (session.closed) return;
  if (session.manualClose) return;
  if (session.reconnectTimer) return;

  session.status = "reconnecting";
  session.connected = false;
  updatePairingRequest(session);

  session.reconnectTimer = setTimeout(async () => {
    session.reconnectTimer = null;

    if (session.closed || session.manualClose) {
      return;
    }

    try {
      await startSession(session);
    } catch (error) {
      console.error(
        `SCANTY XMD reconnect failed for ${session.userId}:`,
        safeError(error)
      );

      scheduleReconnect(session);
    }
  }, RECONNECT_DELAY);
}

async function requestPairingCode(
  session,
  sock,
  normalizedPhoneNumber
) {
  if (
    !session ||
    !sock ||
    session.mode !== "code" ||
    session.auth?.state?.creds?.registered !== false ||
    session.pairingCodeRequested ||
    session.closed ||
    session.sock !== sock ||
    sessions.get(session.userId) !== session
  ) {
    return;
  }

  if (!/^\d{8,15}$/.test(normalizedPhoneNumber)) {
    session.status = "failed";
    session.message =
      "Enter a valid phone number with country code.";
    session.messageError = null;

    updatePairingRequest(session);
    finishPairingRequest(session.requestId);

    return;
  }

  /*
   * Set this BEFORE awaiting requestPairingCode().
   *
   * Baileys can emit multiple connection.update events containing
   * the same QR. This prevents multiple pairing-code requests.
   */
  session.pairingCodeRequested = true;

  try {
    console.log(
      `Requesting WhatsApp pairing code for ${normalizedPhoneNumber}`
    );

    const code = await sock.requestPairingCode(
      normalizedPhoneNumber
    );

    if (!isCurrentSocket(session, sock)) {
      return;
    }

    session.code = String(code)
      .replace(/(.{4})/g, "$1 ")
      .trim();

    session.status = "code";
    session.message =
      "Pairing code ready. Enter it in WhatsApp.";
    session.messageError = null;

    updatePairingRequest(session);

    console.log(
      `SCANTY XMD pairing code for ${normalizedPhoneNumber}: ${session.code}`
    );
  } catch (error) {
    if (!isCurrentSocket(session, sock)) {
      return;
    }

    session.status = "failed";
    session.message =
      "Could not generate pairing code. Please try again.";
    session.messageError = safeError(error);

    updatePairingRequest(session);
    finishPairingRequest(session.requestId);

    /*
     * IMPORTANT:
     * Do NOT close the socket here.
     *
     * requestPairingCode() failing does not mean the WhatsApp
     * socket should be deliberately terminated.
     */
    console.error(
      "Pairing code error:",
      session.messageError
    );
  }
}

async function autoViewStatus(sock, message) {
  try {
    const key = message?.key;

    if (
      !key ||
      key.remoteJid !== "status@broadcast" ||
      !key.id
    ) {
      return false;
    }

    await sock.readMessages([
      {
        remoteJid: "status@broadcast",
        id: key.id,
        participant: key.participant || undefined,
        fromMe: false
      }
    ]);

    console.log(
      `SCANTY XMD auto-viewed WhatsApp status: ${key.id}`
    );

    return true;
  } catch (error) {
    console.error(
      "SCANTY XMD status view failed:",
      safeError(error)
    );

    return false;
  }
}

async function sendFirstWelcome(session, sock) {
  if (!session || !sock) return;

  if (!session.ownerJid) {
    session.ownerJid =
      sock.user?.id ||
      session.ownerJid ||
      null;
  }

  if (!session.ownerJid) {
    return;
  }

  if (session.welcomeSent) {
    return;
  }

  try {
    if (typeof sendWelcome === "function") {
      await sendWelcome(sock, session.ownerJid);
    }

    session.welcomeSent = true;

    try {
      await markWelcomeSent(session.userId);
    } catch (error) {
      console.error(
        "Could not mark MongoDB welcome as sent:",
        safeError(error)
      );
    }

    console.log(
      `SCANTY XMD welcome message sent to ${session.ownerJid}`
    );
  } catch (error) {
    console.error(
      "SCANTY XMD welcome message failed:",
      safeError(error)
    );
  }
}

async function handleConnectionUpdate(
  session,
  sock,
  update
) {
  if (!isCurrentSocket(session, sock)) {
    return;
  }

  const {
    connection,
    lastDisconnect,
    qr
  } = update || {};

  /*
   * QR is the readiness signal used for BOTH modes.
   *
   * QR mode:
   *   store QR and wait for scan.
   *
   * Code mode:
   *   use the QR-bearing update as the signal that the same
   *   socket is ready for requestPairingCode().
   */
  if (qr && session.mode === "qr") {
    session.qr = qr;
    session.status = "qr";
    session.message =
      "QR code ready. Scan using WhatsApp.";
    session.messageError = null;

    updatePairingRequest(session);

    console.log(
      `SCANTY XMD QR ready for ${session.userId}`
    );
  }

  if (
    qr &&
    session.mode === "code" &&
    session.auth?.state?.creds?.registered === false &&
    !session.pairingCodeRequested
  ) {
    const normalizedPhoneNumber =
      normalizeNumber(session.phoneNumber);

    await requestPairingCode(
      session,
      sock,
      normalizedPhoneNumber
    );
  }

  if (connection === "open") {
    if (!isCurrentSocket(session, sock)) {
      return;
    }

    session.connected = true;
    session.closed = false;
    session.manualClose = false;
    session.status = "connected";
    session.message = "WhatsApp connected successfully.";
    session.messageError = null;
    session.qr = null;

    if (session.pairingTimer) {
      clearTimeout(session.pairingTimer);
      session.pairingTimer = null;
    }

    if (sock.user?.id) {
      session.ownerJid = sock.user.id;
    }

    updatePairingRequest(session);

    console.log(
      `SCANTY XMD connected to WhatsApp: ${session.userId}`
    );

    await sendFirstWelcome(session, sock);

    finishPairingRequest(session.requestId);

    return;
  }

  if (connection === "close") {
    session.connected = false;

    let statusCode = null;

    try {
      statusCode =
        lastDisconnect?.error?.output?.statusCode ||
        lastDisconnect?.error?.statusCode ||
        null;
    } catch (_) {}

    const loggedOut =
      statusCode === DisconnectReason.loggedOut ||
      statusCode === 401;

    const badSession =
      statusCode === DisconnectReason.badSession;

    const restartRequired =
      statusCode === DisconnectReason.restartRequired;

    console.error(
      `SCANTY XMD WhatsApp connection closed for ${session.userId}. Status: ${
        statusCode || "unknown"
      }`
    );

    if (loggedOut || badSession) {
      session.status = "logged_out";
      session.message =
        loggedOut
          ? "WhatsApp session logged out."
          : "WhatsApp session is invalid.";
      session.messageError = null;

      updatePairingRequest(session);
      finishPairingRequest(session.requestId);

      /*
       * Do not delete MongoDB auth here.
       * The existing auth record remains available.
       */
      return;
    }

    if (restartRequired) {
      session.status = "reconnecting";
      updatePairingRequest(session);
      scheduleReconnect(session);
      return;
    }

    if (!session.manualClose && !session.closed) {
      session.status = "reconnecting";
      session.message =
        "WhatsApp connection lost. Reconnecting...";
      updatePairingRequest(session);

      scheduleReconnect(session);
    }
  }
}

async function startSession(session) {
  if (!session) {
    throw new Error("Session is required.");
  }

  if (session.sock && !session.closed) {
    return session;
  }

  session.closed = false;
  session.manualClose = false;
  session.connected = false;
  session.status =
    session.mode === "code"
      ? "connecting"
      : "connecting";
  session.message =
    "Connecting to WhatsApp...";
  session.messageError = null;

  updatePairingRequest(session);

  const auth = await useMongoAuthState(
    session.userId
  );

  session.auth = auth;

  let version;

  try {
    version = await getWhatsAppVersion();
  } catch (error) {
    console.error(
      "SCANTY XMD version lookup error:",
      safeError(error)
    );
  }

  const socketConfig = {
    auth: auth.state,

    logger,

    browser:
      Browsers.macOS("Desktop"),

    markOnlineOnConnect: false,

    syncFullHistory: false,

    connectTimeoutMs: 60000,

    defaultQueryTimeoutMs: 60000,

    generateHighQualityLinkPreview: false,

    getMessage: async () => undefined,

    shouldIgnoreJid: () => false
  };

  if (version) {
    socketConfig.version = version;

    console.log(
      `SCANTY XMD using Baileys WhatsApp version: ${version.join(
        "."
      )}`
    );
  }

  const sock = makeWASocket(socketConfig);

  /*
   * Cacheable signal store reduces repeated key reads while
   * preserving MongoDB-backed auth persistence.
   */
  try {
    if (
      typeof makeCacheableSignalKeyStore === "function" &&
      auth.state?.keys
    ) {
      auth.state.keys =
        makeCacheableSignalKeyStore(
          auth.state.keys,
          logger
        );
    }
  } catch (error) {
    console.error(
      "SCANTY XMD signal key cache setup failed:",
      safeError(error)
    );
  }

  /*
   * Critical socket identity check:
   * every update handler belongs to this exact socket.
   */
  session.sock = sock;

  /*
   * Pairing code must never be requested here.
   *
   * The code request happens only after a connection.update
   * containing qr.
   */

  sock.ev.on(
    "connection.update",
    async (update) => {
      try {
        await handleConnectionUpdate(
          session,
          sock,
          update
        );
      } catch (error) {
        console.error(
          `SCANTY XMD connection.update handler error for ${session.userId}:`,
          safeError(error)
        );
      }
    }
  );

  sock.ev.on(
    "creds.update",
    async () => {
      try {
        if (
          session.auth?.saveCreds &&
          typeof session.auth.saveCreds === "function"
        ) {
          await session.auth.saveCreds();
        }
      } catch (error) {
        console.error(
          `SCANTY XMD credentials save failed for ${session.userId}:`,
          safeError(error)
        );
      }
    }
  );

  sock.ev.on(
    "messages.upsert",
    async (event) => {
      if (!isCurrentSocket(session, sock)) {
        return;
      }

      const messages = event?.messages || [];

      for (const message of messages) {
        try {
          if (
            message?.key?.remoteJid ===
            "status@broadcast"
          ) {
            /*
             * Automatically view statuses.
             *
             * Do not send reactions.
             * Do not upload/post statuses.
             * Do not send status messages through
             * the normal command handler.
             */
            await autoViewStatus(
              sock,
              message
            );

            continue;
          }

          await handleMessage(
            sock,
            message,
            session
          );
        } catch (error) {
          console.error(
            `SCANTY XMD message handler error for ${session.userId}:`,
            safeError(error)
          );
        }
      }
    }
  );

  sessions.set(session.userId, session);

  return session;
}

async function createSession(options = {}) {
  const requestId =
    options.requestId ||
    createSessionId();

  const userId =
    options.userId ||
    requestId;

  const mode =
    options.mode === "qr"
      ? "qr"
      : "code";

  const phoneNumber =
    normalizeNumber(
      options.phoneNumber ||
      ""
    );

  const session = {
    userId,
    requestId,

    phoneNumber,

    mode,

    sock: null,

    auth: null,

    ownerJid:
      options.ownerJid ||
      null,

    status: "created",

    message:
      "Preparing WhatsApp connection...",

    messageError: null,

    code: null,

    qr: null,

    connected: false,

    closed: false,

    manualClose: false,

    pairingCodeRequested: false,

    pairingTimer: null,

    reconnectTimer: null,

    welcomeSent:
      Boolean(options.welcomeSent)
  };

  sessions.set(userId, session);

  pairingRequests.set(requestId, {
    requestId,
    userId,
    status: session.status,
    mode,
    phoneNumber,
    code: null,
    qr: null,
    message: session.message,
    messageError: null,
    updatedAt: Date.now()
  });

  try {
    await startSession(session);

    updatePairingRequest(session);

    return session;
  } catch (error) {
    session.status = "failed";
    session.message =
      "Could not start WhatsApp session.";
    session.messageError =
      safeError(error);

    updatePairingRequest(session);
    finishPairingRequest(requestId);

    console.error(
      `SCANTY XMD session creation failed for ${userId}:`,
      safeError(error)
    );

    throw error;
  }
}

async function restoreSession(userId) {
  if (!userId) return null;

  if (sessions.has(userId)) {
    return sessions.get(userId);
  }

  let mongoAuth;

  try {
    mongoAuth =
      await getMongoAuth(userId);
  } catch (error) {
    console.error(
      `SCANTY XMD could not load MongoDB auth for ${userId}:`,
      safeError(error)
    );

    return null;
  }

  if (!mongoAuth) {
    return null;
  }

  const session = {
    userId,
    requestId: userId,

    phoneNumber:
      normalizeNumber(
        mongoAuth.phoneNumber ||
        ""
      ),

    mode: "code",

    sock: null,

    auth: null,

    ownerJid:
      mongoAuth.ownerJid ||
      null,

    status: "restoring",

    message:
      "Restoring WhatsApp session...",

    messageError: null,

    code: null,

    qr: null,

    connected: false,

    closed: false,

    manualClose: false,

    pairingCodeRequested: false,

    pairingTimer: null,

    reconnectTimer: null,

    welcomeSent:
      Boolean(
        mongoAuth.welcomeSent
      )
  };

  sessions.set(
    userId,
    session
  );

  pairingRequests.set(
    session.requestId,
    {
      requestId:
        session.requestId,

      userId,

      status:
        session.status,

      mode:
        session.mode,

      phoneNumber:
        session.phoneNumber,

      code: null,

      qr: null,

      message:
        session.message,

      messageError: null,

      updatedAt:
        Date.now()
    }
  );

  try {
    await startSession(session);

    console.log(
      `SCANTY XMD restored MongoDB session: ${userId}`
    );

    return session;
  } catch (error) {
    session.status = "failed";
    session.message =
      "Could not restore WhatsApp session.";
    session.messageError =
      safeError(error);

    updatePairingRequest(session);

    console.error(
      `SCANTY XMD restore failed for ${userId}:`,
      safeError(error)
    );

    return session;
  }
}

async function restoreAllSessions() {
  let users = [];

  try {
    users =
      await listMongoUsers();
  } catch (error) {
    console.error(
      "SCANTY XMD could not list MongoDB users:",
      safeError(error)
    );

    return [];
  }

  console.log(
    `SCANTY XMD restoring ${users.length} MongoDB WhatsApp session(s).`
  );

  const restored = [];

  for (const user of users) {
    const userId =
      user?.userId ||
      user?.id;

    if (!userId) {
      continue;
    }

    try {
      const session =
        await restoreSession(
          userId
        );

      if (session) {
        restored.push(session);
      }
    } catch (error) {
      console.error(
        `SCANTY XMD failed restoring ${userId}:`,
        safeError(error)
      );
    }
  }

  return restored;
}

async function stopUserSession(userId) {
  const session =
    sessions.get(userId);

  if (!session) {
    return false;
  }

  await closeSocket(
    session,
    "SCANTY XMD session stopped."
  );

  sessions.delete(userId);

  if (session.requestId) {
    session.status =
      "logged_out";

    updatePairingRequest(
      session
    );

    finishPairingRequest(
      session.requestId
    );
  }

  return true;
}

function getSession(userId) {
  return sessions.get(userId) || null;
}

function getSessionStatus(userId) {
  return publicSessionStatus(
    sessions.get(userId)
  );
}

function getPairingStatus(requestId) {
  const session =
    pairingRequests.get(
      requestId
    );

  if (!session) {
    return null;
  }

  return {
    requestId:
      session.requestId,

    userId:
      session.userId,

    status:
      session.status,

    mode:
      session.mode,

    phoneNumber:
      session.phoneNumber,

    code:
      session.code,

    qr:
      session.qr,

    message:
      session.message,

    messageError:
      session.messageError,

    updatedAt:
      session.updatedAt,

    finishedAt:
      session.finishedAt ||
      null
  };
}

function getAllSessions() {
  return Array.from(
    sessions.values()
  ).map(
    publicSessionStatus
  );
}

function getAllPairingRequests() {
  return Array.from(
    pairingRequests.values()
  );
}

async function logoutUserSession(userId) {
  const session =
    sessions.get(userId);

  if (!session) {
    return false;
  }

  session.manualClose =
    true;

  session.closed =
    true;

  session.connected =
    false;

  session.status =
    "logged_out";

  try {
    if (session.sock) {
      await session.sock.logout();
    }
  } catch (error) {
    console.error(
      `SCANTY XMD logout error for ${userId}:`,
      safeError(error)
    );
  }

  /*
   * Deliberately do not delete the MongoDB auth
   * record here.
   */
  updatePairingRequest(session);
  finishPairingRequest(
    session.requestId
  );

  return true;
}

module.exports = {
  sessions,

  pairingRequests,

  createSession,

  startSession,

  restoreSession,

  restoreAllSessions,

  // Compatibility name used by index.js
  restoreSessions: restoreAllSessions,

  getSession,

  getSessionStatus,

  getPairingStatus,

  getAllSessions,

  getAllPairingRequests,

  stopUserSession,

  logoutUserSession,

  closeSocket,

  scheduleReconnect,

  requestPairingCode,

  publicSessionStatus,

  normalizeNumber
};
