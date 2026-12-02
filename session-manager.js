"use strict";
const baileys = require("@whiskeysockets/baileys");
const makeWASocket = baileys.default;
const DisconnectReason = baileys.DisconnectReason;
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
const { sendWelcome } = require("./welcome");
const { handleMessage } = require("./message-handler");
const sessions = new Map();
const pairingRequests = new Map();
const startLocks = new Map();
const welcomeLocks = new Map();
const logger = pino({ level: "silent" });
const RECONNECT_DELAY = 5000;
const REQUEST_RETENTION = 30 * 60 * 1000;
const PAIRING_CODE_DELAY = Math.max(
  0,
  Number(process.env.PAIRING_CODE_DELAY || 3000)
);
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
  const previous =
    startLocks.get(userId) || Promise.resolve();
  let release;
  const current = new Promise(resolve => {
    release = resolve;
  });
  startLocks.set(userId, current);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (startLocks.get(userId) === current) {
      startLocks.delete(userId);
    }
  }
}
function rememberPairingRequest(requestId, session) {
  pairingRequests.set(requestId, {
    session,
    createdAt: Date.now(),
    finishedAt: null
  });
}
function finishPairingRequest(requestId) {
  if (!requestId) return;
  const request =
    pairingRequests.get(requestId);
  if (request && !request.finishedAt) {
    request.finishedAt = Date.now();
  }
}
function cleanupPairingRequests() {
  const now = Date.now();
  for (const [requestId, request] of pairingRequests) {
    if (
      request.finishedAt &&
      now - request.finishedAt > REQUEST_RETENTION
    ) {
      pairingRequests.delete(requestId);
    }
  }
}
async function closeSocket(
  session,
  reason = "SCANTY XMD session closed."
) {
  if (!session || session.closed) return;
  session.closed = true;
  session.manualClose = true;
  if (session.reconnectTimer) {
    clearTimeout(session.reconnectTimer);
  }
  if (session.pairingTimer) {
    clearTimeout(session.pairingTimer);
  }
  session.reconnectTimer = null;
  session.pairingTimer = null;
  try {
    session.sock?.end(new Error(reason));
  } catch (error) {
    console.error(
      "Socket close error:",
      error.message
    );
  }
}
async function withWelcomeLock(
  accountNumber,
  operation
) {
  const key =
    accountNumber || "unknown-account";
  const previous =
    welcomeLocks.get(key) ||
    Promise.resolve();
  let release;
  const current = new Promise(resolve => {
    release = resolve;
  });
  welcomeLocks.set(key, current);
  await previous.catch(() => {});
  try {
    return await operation();
  } finally {
    release();
    if (
      welcomeLocks.get(key) === current
    ) {
      welcomeLocks.delete(key);
    }
  }
}
async function sendFirstWelcome(
  session,
  sock,
  ownerJid,
  accountNumber
) {
  return withWelcomeLock(
    accountNumber,
    async () => {
      const alreadyWelcomed =
        await WhatsAppAuth.exists({
          phoneNumber: accountNumber,
          welcomeSent: true
        });
      if (alreadyWelcomed) {
        await markWelcomeSent(
          session.userId
        );
        return;
      }
      const savedAuth =
        await getMongoAuth(
          session.userId
        );
      if (savedAuth?.welcomeSent) {
        return;
      }
      if (
        await sendWelcome(
          sock,
          ownerJid
        )
      ) {
        await markWelcomeSent(
          session.userId
        );
      }
    }
  );
}
async function registerConnectedOwner(
  session,
  sock
) {
  const ownerJid =
    getOwnerJid(sock);
  if (!ownerJid) return;
  const accountNumber =
    normalizeNumber(
      ownerJid
        .split("@")[0]
        .split(":")[0]
    );
  session.ownerJid =
    ownerJid;
  session.phoneNumber =
    accountNumber ||
    session.phoneNumber;
  const result =
    await WhatsAppAuth.updateOne(
      { userId: session.userId },
      {
        $set: {
          ownerJid,
          phoneNumber:
            session.phoneNumber ||
            null
        }
      }
    );
  if (!result.matchedCount) {
    throw new Error(
      "WhatsApp auth record is unavailable."
    );
  }
  await sendFirstWelcome(
    session,
    sock,
    ownerJid,
    accountNumber
  );
}
async function requestPairingCode(
  session,
  sock
) {
  if (
    session.mode !== "code" ||
    !session.phoneNumber ||
    session.auth.state.creds.registered ||
    session.pairingCodeRequested ||
    session.closed ||
    session.sock !== sock
  ) {
    return;
  }
  session.pairingCodeRequested = true;
  try {
    /*
     * Give Baileys time to initialize the transport.
     * This is NOT a customer cooldown or request limit.
     */
    if (PAIRING_CODE_DELAY > 0) {
      await new Promise(resolve =>
        setTimeout(
          resolve,
          PAIRING_CODE_DELAY
        )
      );
    }
    if (
      session.closed ||
      session.sock !== sock ||
      session.auth.state.creds.registered
    ) {
      session.pairingCodeRequested =
        false;
      return;
    }
    console.log(
      `Requesting WhatsApp pairing code for ${session.phoneNumber}`
    );
    const code =
      await sock.requestPairingCode(
        session.phoneNumber
      );
    if (
      session.closed ||
      session.sock !== sock
    ) {
      return;
    }
    /*
     * Display exactly the code returned by Baileys,
     * with only the normal 4+4 visual spacing.
     */
    const rawCode =
      String(code)
        .replace(/\s+/g, "")
        .trim();
    session.code =
      rawCode.length === 8
        ? `${rawCode.slice(0, 4)} ${rawCode.slice(4)}`
        : rawCode;
    session.status = "code";
    session.message =
      "Pairing code ready. Enter it in WhatsApp.";
    console.log(
      "WhatsApp pairing code generated successfully."
    );
  } catch (error) {
    if (
      session.closed ||
      session.sock !== sock
    ) {
      return;
    }
    session.pairingCodeRequested =
      false;
    session.status = "failed";
    session.message =
      "Could not generate pairing code. Please try again.";
    finishPairingRequest(
      session.requestId
    );
    console.error(
      "Pairing code error:",
      error?.message ||
        error
    );
  }
}
async function createSocket(
  session
) {
  let version;
  try {
    const latest =
      await fetchLatestBaileysVersion();
    if (latest?.version) {
      version =
        latest.version;
      console.log(
        `Using Baileys WhatsApp version ${version.join(".")}`
      );
    }
  } catch (error) {
    console.error(
      "Could not fetch latest Baileys version. Using library default:",
      error.message
    );
  }
  const socketOptions = {
    auth: {
      creds:
        session.auth.state.creds,
      keys:
        makeCacheableSignalKeyStore(
          session.auth.state.keys,
          logger
        )
    },
    printQRInTerminal: false,
    logger,
    browser: [
      "SCANTY XMD",
      "Chrome",
      "1.0.0"
    ],
    markOnlineOnConnect: false,
    syncFullHistory: false
  };
  if (version) {
    socketOptions.version =
      version;
  }
  return makeWASocket(
    socketOptions
  );
}
async function attachSocket(
  session
) {
  const sock =
    await createSocket(
      session
    );
  session.sock =
    sock;
  session.closed =
    false;
  session.manualClose =
    false;
  session.opening =
    false;
  session.pairingCodeRequested =
    false;
  sock.ev.on(
    "creds.update",
    async () => {
      if (
        session.sock !== sock ||
        session.closed
      ) {
        return;
      }
      try {
        await session.auth.saveCreds();
      } catch (error) {
        console.error(
          "MongoDB credential save error:",
          error.message
        );
      }
    }
  );
  sock.ev.on(
    "messages.upsert",
    async ({ messages }) => {
      if (
        session.closed ||
        session.sock !== sock ||
        sessions.get(
          session.userId
        ) !== session
      ) {
        return;
      }
      for (
        const message of
          messages || []
      ) {
        try {
          await handleMessage(
            sock,
            message,
            session
          );
        } catch (error) {
          console.error(
            "Message handler error:",
            error.message
          );
        }
      }
    }
  );
  sock.ev.on(
    "connection.update",
    update => {
      void onConnectionUpdate(
        session,
        sock,
        update
      );
    }
  );
  return sock;
}
function scheduleReconnect(
  session
) {
  if (
    session.reconnectTimer ||
    session.manualClose
  ) {
    return;
  }
  /*
   * Do not immediately destroy a pairing request
   * merely because the first transport closes.
   */
  session.status =
    "offline";
  session.message =
    "Connection lost. Reconnecting...";
  session.reconnectTimer =
    setTimeout(
      async () => {
        session.reconnectTimer =
          null;
        await withStartLock(
          session.userId,
          async () => {
            if (
              session.manualClose ||
              sessions.get(
                session.userId
              ) !== session
            ) {
              return;
            }
            try {
              const oldSocket =
                session.sock;
              session.closed =
                true;
              try {
                oldSocket?.end(
                  new Error(
                    "Replacing disconnected socket."
                  )
                );
              } catch {}
              if (
                session.auth.state
                  .creds
                  .registered
              ) {
                session.mode =
                  "restore";
              }
              await attachSocket(
                session
              );
            } catch (error) {
              session.status =
                "offline";
              session.message =
                "Reconnect failed. Retrying...";
              console.error(
                "Reconnect error:",
                error.message
              );
              scheduleReconnect(
                session
              );
            }
          }
        );
      },
      RECONNECT_DELAY
    );
}
async function onConnectionUpdate(
  session,
  sock,
  update
) {
  if (
    session.closed ||
    session.sock !== sock ||
    sessions.get(
      session.userId
    ) !== session
  ) {
    return;
  }
  const {
    connection,
    lastDisconnect,
    qr
  } = update;
  /*
   * QR mode:
   * keep the raw Baileys QR string in the session.
   * pairing-server.js converts it to the PNG/data URL.
   */
  if (
    qr &&
    session.mode === "qr"
  ) {
    session.qr =
      qr;
    session.status =
      "qr";
    session.message =
      "QR code ready. Scan using WhatsApp.";
  }
  /*
   * Pair-code mode intentionally does NOT depend
   * on the QR payload.
   *
   * The pairing code is requested independently
   * after the socket has had time to initialize.
   */
  if (
    connection === "connecting" &&
    session.mode === "code" &&
    !session.auth.state.creds.registered &&
    !session.pairingCodeRequested &&
    !session.pairingTimer
  ) {
    session.status =
      "connecting";
    session.message =
      "Connecting to WhatsApp...";
    session.pairingTimer =
      setTimeout(
        () => {
          session.pairingTimer =
            null;
          void requestPairingCode(
            session,
            sock
          );
        },
        PAIRING_CODE_DELAY
      );
  }
  if (
    connection === "connecting" &&
    session.status !== "qr" &&
    session.status !== "code"
  ) {
    session.status =
      "connecting";
    session.message =
      "Connecting to WhatsApp...";
  }
  if (
    connection === "open" &&
    !session.opening
  ) {
    session.opening =
      true;
    session.status =
      "connected";
    session.message =
      "WhatsApp connected successfully.";
    session.qr =
      null;
    session.code =
      null;
    if (
      session.pairingTimer
    ) {
      clearTimeout(
        session.pairingTimer
      );
    }
    session.pairingTimer =
      null;
    try {
      await registerConnectedOwner(
        session,
        sock
      );
    } catch (error) {
      console.error(
        "Connection setup error:",
        error.message
      );
    } finally {
      session.opening =
        false;
      finishPairingRequest(
        session.requestId
      );
    }
    return;
  }
  if (
    connection !== "close" ||
    session.manualClose
  ) {
    return;
  }
  const statusCode =
    lastDisconnect
      ?.error
      ?.output
      ?.statusCode;
  console.error(
    `WhatsApp connection closed for ${session.userId}. Status code: ${statusCode || "unknown"}`
  );
  if (
    statusCode ===
    DisconnectReason.loggedOut
  ) {
    session.status =
      "logged_out";
    session.message =
      "WhatsApp account logged out.";
    finishPairingRequest(
      session.requestId
    );
    return;
  }
  /*
   * For an ordinary connection loss,
   * reconnect instead of treating it as logout.
   */
  scheduleReconnect(
    session
  );
}
async function createSession({
  userId,
  phoneNumber = null,
  requestId = null,
  mode = "restore"
}) {
  const auth =
    await useMongoAuthState(
      userId
    );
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
    message:
      "Starting WhatsApp connection...",
    ownerJid: null,
    closed: false,
    manualClose: false,
    reconnectTimer: null,
    pairingTimer: null,
    pairingCodeRequested:
      false,
    welcomeInFlight:
      false,
    opening:
      false
  };
  sessions.set(
    userId,
    session
  );
  try {
    await attachSocket(
      session
    );
    return session;
  } catch (error) {
    session.closed =
      true;
    if (
      sessions.get(
        userId
      ) === session
    ) {
      sessions.delete(
        userId
      );
    }
    throw error;
  }
}
async function startUserSession(
  userId,
  phoneNumber = null
) {
  if (!userId) {
    throw new Error(
      "Internal session identifier is required."
    );
  }
  return withStartLock(
    userId,
    async () => {
      const existing =
        sessions.get(
          userId
        );
      if (
        existing &&
        !existing.closed
      ) {
        return existing;
      }
      return createSession({
        userId,
        phoneNumber,
        mode: "restore"
      });
    }
  );
}
async function startPairingSession({
  requestId,
  mode,
  phoneNumber
}) {
  if (!requestId) {
    throw new Error(
      "Pairing request is missing."
    );
  }
  if (
    !["code", "qr"].includes(
      mode
    )
  ) {
    throw new Error(
      "Invalid pairing mode."
    );
  }
  cleanupPairingRequests();
  const number =
    normalizeNumber(
      phoneNumber
    );
  if (
    mode === "code" &&
    !/^\d{8,15}$/.test(
      number
    )
  ) {
    throw new Error(
      "Enter a valid international phone number."
    );
  }
  /*
   * Every request gets a fresh internal
   * session ID.
   */
  const userId =
    `wa_${crypto.randomUUID()}`;
  const session =
    await withStartLock(
      userId,
      () =>
        createSession({
          userId,
          phoneNumber:
            mode === "code"
              ? number
              : null,
          requestId,
          mode
        })
    );
  rememberPairingRequest(
    requestId,
    session
  );
  return {
    status:
      session.status,
    message:
      session.message
  };
}
async function getPairingStatus(
  requestId
) {
  const request =
    pairingRequests.get(
      requestId
    );
  const session =
    request?.session;
  if (!session) {
    return {
      status: "failed",
      message:
        "Pairing request not found. Please start again."
    };
  }
  if (
    [
      "connected",
      "failed",
      "logged_out"
    ].includes(
      session.status
    )
  ) {
    finishPairingRequest(
      requestId
    );
  }
  return {
    status:
      session.status,
    code:
      session.code,
    qr:
      session.qr,
    message:
      session.message
  };
}
async function stopUserSession(
  userId
) {
  const session =
    sessions.get(
      userId
    );
  if (!session) {
    return false;
  }
  await closeSocket(
    session,
    "SCANTY XMD is shutting down."
  );
  if (
    sessions.get(
      userId
    ) === session
  ) {
    sessions.delete(
      userId
    );
  }
  return true;
}
async function restoreSessions() {
  const records =
    await listMongoUsers();
  for (
    const record of
      records || []
  ) {
    if (
      !record.userId ||
      !record.creds?.registered
    ) {
      continue;
    }
    try {
      await startUserSession(
        record.userId,
        record.phoneNumber ||
          null
      );
    } catch (error) {
      console.error(
        "Restore failed for a WhatsApp session:",
        error.message
      );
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
