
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
  WhatsAppAuth
} = require("./mongo-auth");

const { sendWelcome } = require("./welcome");
const { handleMessage } = require("./message-handler");

const sessions = new Map();
const pairingRequests = new Map();
const startLocks = new Map();

const logger = pino({ level: "silent" });

const PAIRING_CODE_DELAY = Math.max(
  1000,
  Number(process.env.PAIRING_CODE_DELAY || 3000)
);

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

// One connection start at a time for each internal account.
async function withStartLock(userId, operation) {
  const previous = startLocks.get(userId) || Promise.resolve();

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

function rememberPairingRequest(requestId, userId) {
  pairingRequests.set(requestId, {
    userId,
    createdAt: Date.now(),
    finishedAt: null
  });
}

function finishPairingRequest(requestId) {
  if (!requestId) return;

  const request = pairingRequests.get(requestId);

  if (request && !request.finishedAt) {
    request.finishedAt = Date.now();
  }
}

function cleanupPairingRequests() {
  const now = Date.now();

  for (const [requestId, request] of pairingRequests.entries()) {
    // Never expire a request that is still pending.
    if (
      request.finishedAt &&
      now - request.finishedAt > REQUEST_RETENTION
    ) {
      pairingRequests.delete(requestId);
    }
  }
}

async function updateAuthRecord(userId, values) {
  return WhatsAppAuth.updateOne(
    { userId },
    { $set: values }
  );
}

async function closeSocket(session) {
  if (!session || session.closed) return;

  session.closed = true;
  session.manualClose = true;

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
      session.sock.end(
        new Error("SCANTY XMD session closed.")
      );
    }
  } catch (error) {
    console.error("Socket close error:", error.message);
  }
}

async function connectSession({
  userId,
  phoneNumber = null,
  requestId = null,
  mode = "restore"
}) {
  return withStartLock(userId, async () => {
    const existing = sessions.get(userId);

    if (existing && !existing.closed) {
      return existing;
    }

    const auth = await useMongoAuthState(userId);

    const session = {
      userId,
      phoneNumber,
      requestId,
      mode,
      sock: null,
      status: "starting",
      code: null,
      qr: null,
      message: "Starting WhatsApp connection...",
      ownerJid: null,
      closed: false,
      manualClose: false,
      reconnecting: false,
      pairingCodeRequested: false,
      pairingTimer: null,
      reconnectTimer: null
    };

    // Reserve the userId before creating the socket.
    sessions.set(userId, session);

    try {
      const sock = makeWASocket({
        auth: auth.state,
        printQRInTerminal: false,
        logger,
        browser: ["SCANTY XMD", "Chrome", "1.0.0"],
        markOnlineOnConnect: false,
        syncFullHistory: false
      });

      session.sock = sock;

      sock.ev.on("creds.update", async () => {
        try {
          await auth.saveCreds();
        } catch (error) {
          console.error(
            "MongoDB credential save error:",
            error.message
          );
        }
      });

      sock.ev.on("messages.upsert", async ({ messages }) => {
        if (
          sessions.get(userId) !== session ||
          session.closed
        ) {
          return;
        }

        for (const message of messages || []) {
          try {
            await handleMessage(sock, message, session);
          } catch (error) {
            console.error(
              "Message handler error:",
              error.message
            );
          }
        }
      });

      sock.ev.on("connection.update", async update => {
        if (
          sessions.get(userId) !== session ||
          session.closed
        ) {
          return;
        }

        const { connection, lastDisconnect, qr } = update;

        if (qr && mode === "qr") {
          session.qr = qr;
          session.status = "qr";
          session.message = "QR code ready. Scan using WhatsApp.";
        }

        if (connection === "connecting") {
          // Do not hide a QR that has already been generated.
          if (session.status !== "qr") {
            session.status = "connecting";
            session.message = "Connecting to WhatsApp...";
          }
        }

        if (connection === "open") {
          session.status = "connected";
          session.message = "WhatsApp connected successfully.";
          session.qr = null;
          session.code = null;
          session.reconnecting = false;

          if (session.pairingTimer) {
            clearTimeout(session.pairingTimer);
            session.pairingTimer = null;
          }

          session.ownerJid = getOwnerJid(sock);

          finishPairingRequest(requestId);

          try {
            const ownerNumber = normalizeNumber(
              session.ownerJid
                ?.split("@")[0]
                ?.split(":")[0]
            );

            await updateAuthRecord(userId, {
              ownerJid: session.ownerJid,
              phoneNumber: phoneNumber || ownerNumber || null
            });

            const savedAuth = await getMongoAuth(userId);

            if (!savedAuth?.welcomeSent) {
              const sent = await sendWelcome(
                sock,
                session.ownerJid
              );

              if (sent === true) {
                await markWelcomeSent(userId);
              }
            }
          } catch (error) {
            console.error(
              "Connection setup error:",
              error.message
            );
          }

          console.log(`SCANTY XMD connected: ${userId}`);
        }

        if (connection === "close") {
          session.status = "offline";
          session.message = "WhatsApp connection closed.";

          const statusCode =
            lastDisconnect?.error?.output?.statusCode;

          const loggedOut =
            statusCode === DisconnectReason.loggedOut;

          if (session.manualClose) return;

          if (loggedOut) {
            session.status = "logged_out";
            session.message = "WhatsApp account logged out.";

            finishPairingRequest(requestId);

            console.log(`WhatsApp logged out: ${userId}`);
            return;
          }

          if (session.reconnecting) return;

          session.reconnecting = true;
          session.message = "Connection lost. Reconnecting...";

          session.reconnectTimer = setTimeout(async () => {
            if (
              sessions.get(userId) !== session ||
              session.manualClose
            ) {
              return;
            }

            try {
              await closeSocket(session);

              if (sessions.get(userId) === session) {
                sessions.delete(userId);
              }

              await connectSession({
                userId,
                phoneNumber,
                requestId,
                mode: auth.state.creds.registered
                  ? "restore"
                  : mode
              });
            } catch (error) {
              console.error(
                "Reconnect error:",
                error.message
              );
            }
          }, RECONNECT_DELAY);
        }
      });

      if (
        mode === "code" &&
        phoneNumber &&
        !auth.state.creds.registered
      ) {
        session.pairingTimer = setTimeout(async () => {
          if (
            sessions.get(userId) !== session ||
            session.closed ||
            session.status === "connected" ||
            session.pairingCodeRequested
          ) {
            return;
          }

          try {
            session.pairingCodeRequested = true;

            const code = await sock.requestPairingCode(
              phoneNumber
            );

            if (
              sessions.get(userId) !== session ||
              session.closed
            ) {
              return;
            }

            session.code = String(code)
              .replace(/(.{4})/g, "$1 ")
              .trim();

            session.status = "code";
            session.message =
              "Pairing code ready. Enter it in WhatsApp.";

          } catch (error) {
            session.status = "failed";
            session.message =
              error.message || "Could not generate pairing code.";

            finishPairingRequest(requestId);

            console.error(
              "Pairing code error:",
              error.message
            );

            // Stop a failed pending socket but preserve its auth record.
            await closeSocket(session);
          }
        }, PAIRING_CODE_DELAY);
      }

      return session;

    } catch (error) {
      session.closed = true;

      if (sessions.get(userId) === session) {
        sessions.delete(userId);
      }

      throw error;
    }
  });
}

async function startUserSession(userId, phoneNumber = null) {
  if (!userId) {
    throw new Error("Internal session identifier is required.");
  }

  return connectSession({
    userId,
    phoneNumber,
    requestId: null,
    mode: "restore"
  });
}

async function startPairingSession({
  requestId,
  mode,
  phoneNumber
}) {
  if (!requestId) {
    throw new Error("Pairing request is missing.");
  }

  if (!["code", "qr"].includes(mode)) {
    throw new Error("Invalid pairing mode.");
  }

  cleanupPairingRequests();

  const number = normalizeNumber(phoneNumber);

  if (mode === "code" && !/^\d{8,15}$/.test(number)) {
    throw new Error("Enter a valid international phone number.");
  }

  // Internal identity only. Customers never see this value.
  const userId = mode === "code"
    ? `phone_${number}`
    : `qr_${crypto.randomUUID()}`;

  return withStartLock(userId, async () => {
    const existing = sessions.get(userId);

    if (existing && !existing.closed) {
      if (
        existing.status === "connected" ||
        existing.status === "connecting" ||
        existing.status === "starting" ||
        existing.status === "qr" ||
        existing.status === "code"
      ) {
        rememberPairingRequest(requestId, userId);

        return {
          status: existing.status,
          message: existing.message
        };
      }

      await closeSocket(existing);

      if (sessions.get(userId) === existing) {
        sessions.delete(userId);
      }
    }

    rememberPairingRequest(requestId, userId);

    // The start lock is already held, so create the socket directly
    // through the internal function below.
    return startSessionUnlocked({
      userId,
      phoneNumber: mode === "code" ? number : null,
      requestId,
      mode
    });
  });
}

// Called only while the per-user start lock is held.
async function startSessionUnlocked({
  userId,
  phoneNumber,
  requestId,
  mode
}) {
  const auth = await useMongoAuthState(userId);

  const session = {
    userId,
    phoneNumber,
    requestId,
    mode,
    sock: null,
    status: "starting",
    code: null,
    qr: null,
    message: "Starting WhatsApp connection...",
    ownerJid: null,
    closed: false,
    manualClose: false,
    reconnecting: false,
    pairingCodeRequested: false,
    pairingTimer: null,
    reconnectTimer: null
  };

  sessions.set(userId, session);

  try {
    const sock = makeWASocket({
      auth: auth.state,
      printQRInTerminal: false,
      logger,
      browser: ["SCANTY XMD", "Chrome", "1.0.0"],
      markOnlineOnConnect: false,
      syncFullHistory: false
    });

    session.sock = sock;

    sock.ev.on("creds.update", async () => {
      try {
        await auth.saveCreds();
      } catch (error) {
        console.error("MongoDB credential save error:", error.message);
      }
    });

    sock.ev.on("messages.upsert", async ({ messages }) => {
      if (sessions.get(userId) !== session || session.closed) return;

      for (const message of messages || []) {
        try {
          await handleMessage(sock, message, session);
        } catch (error) {
          console.error("Message handler error:", error.message);
        }
      }
    });

    sock.ev.on("connection.update", async update => {
      if (sessions.get(userId) !== session || session.closed) return;

      const { connection, lastDisconnect, qr } = update;

      if (qr && mode === "qr") {
        session.qr = qr;
        session.status = "qr";
        session.message = "QR code ready. Scan using WhatsApp.";
      }

      if (connection === "connecting" && session.status !== "qr") {
        session.status = "connecting";
        session.message = "Connecting to WhatsApp...";
      }

      if (connection === "open") {
        session.status = "connected";
        session.message = "WhatsApp connected successfully.";
        session.qr = null;
        session.code = null;
        session.reconnecting = false;

        if (session.pairingTimer) {
          clearTimeout(session.pairingTimer);
          session.pairingTimer = null;
        }

        session.ownerJid = getOwnerJid(sock);
        finishPairingRequest(requestId);

        try {
          const ownerNumber = normalizeNumber(
            session.ownerJid?.split("@")[0]?.split(":")[0]
          );

          await updateAuthRecord(userId, {
            ownerJid: session.ownerJid,
            phoneNumber: phoneNumber || ownerNumber || null
          });

          const savedAuth = await getMongoAuth(userId);

          if (!savedAuth?.welcomeSent) {
            const sent = await sendWelcome(sock, session.ownerJid);

            if (sent === true) {
              await markWelcomeSent(userId);
            }
          }
        } catch (error) {
          console.error("Connection setup error:", error.message);
        }

        console.log(`SCANTY XMD connected: ${userId}`);
      }

      if (connection === "close") {
        session.status = "offline";
        session.message = "WhatsApp connection closed.";

        const statusCode = lastDisconnect?.error?.output?.statusCode;
        const loggedOut = statusCode === DisconnectReason.loggedOut;

        if (session.manualClose) return;

        if (loggedOut) {
          session.status = "logged_out";
          session.message = "WhatsApp account logged out.";
          finishPairingRequest(requestId);
          return;
        }

        if (session.reconnecting) return;

        session.reconnecting = true;
        session.message = "Connection lost. Reconnecting...";

        session.reconnectTimer = setTimeout(async () => {
          if (
            sessions.get(userId) !== session ||
            session.manualClose
          ) return;

          try {
            await closeSocket(session);

            if (sessions.get(userId) === session) {
              sessions.delete(userId);
            }

            await connectSession({
              userId,
              phoneNumber,
              requestId,
              mode: auth.state.creds.registered ? "restore" : mode
            });
          } catch (error) {
            console.error("Reconnect error:", error.message);
          }
        }, RECONNECT_DELAY);
      }
    });

    if (mode === "code" && phoneNumber && !auth.state.creds.registered) {
      session.pairingTimer = setTimeout(async () => {
        if (
          sessions.get(userId) !== session ||
          session.closed ||
          session.status === "connected" ||
          session.pairingCodeRequested
        ) return;

        try {
          session.pairingCodeRequested = true;

          const code = await sock.requestPairingCode(phoneNumber);

          if (
            sessions.get(userId) !== session ||
            session.closed
          ) return;

          session.code = String(code).replace(/(.{4})/g, "$1 ").trim();
          session.status = "code";
          session.message = "Pairing code ready. Enter it in WhatsApp.";

        } catch (error) {
          session.status = "failed";
          session.message = error.message || "Could not generate pairing code.";
          finishPairingRequest(requestId);

          console.error("Pairing code error:", error.message);
          await closeSocket(session);
        }
      }, PAIRING_CODE_DELAY);
    }

    return {
      status: session.status,
      message: session.message
    };

  } catch (error) {
    session.closed = true;

    if (sessions.get(userId) === session) {
      sessions.delete(userId);
    }

    throw error;
  }
}

async function getPairingStatus(requestId) {
  const request = pairingRequests.get(requestId);

  if (!request) {
    return {
      status: "failed",
      message: "Pairing request not found. Please start again."
    };
  }

  const session = sessions.get(request.userId);

  if (!session) {
    return {
      status: "failed",
      message: "WhatsApp session is unavailable."
    };
  }

  if (
    ["connected", "failed", "logged_out"].includes(session.status)
  ) {
    finishPairingRequest(requestId);
  }

  return {
    status: session.status,
    code: session.code,
    qr: session.qr,
    message: session.message
  };
}

async function stopUserSession(userId) {
  const session = sessions.get(userId);

  if (!session) return false;

  await closeSocket(session);

  if (sessions.get(userId) === session) {
    sessions.delete(userId);
  }

  return true;
}

async function restoreSessions() {
  try {
    const users = await listMongoUsers();

    for (const user of users || []) {
      if (!user.userId || !user.creds?.registered) continue;

      try {
        await startUserSession(
          user.userId,
          user.phoneNumber || null
        );

        console.log(`Restoring WhatsApp session: ${user.userId}`);

      } catch (error) {
        console.error(
          `Restore failed for ${user.userId}:`,
          error.message
        );
      }
    }
  } catch (error) {
    console.error("Session restoration error:", error.message);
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
