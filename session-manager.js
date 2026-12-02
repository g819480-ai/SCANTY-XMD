
const makeWASocket = require("@whiskeysockets/baileys").default;
const { DisconnectReason } = require("@whiskeysockets/baileys");
const pino = require("pino");
const crypto = require("crypto");

const {
  useMongoAuthState,
  getMongoAuth,
  markWelcomeSent,
  listMongoUsers
} = require("./mongo-auth");

const { sendWelcome } = require("./welcome");
const { handleMessage } = require("./message-handler");

const sessions = new Map();
const pairingRequests = new Map();

const PAIRING_CODE_DELAY = Math.max(
  1000,
  Number(process.env.PAIRING_CODE_DELAY || 3000)
);

const RECONNECT_DELAY = 5000;
const REQUEST_RETENTION = 30 * 60 * 1000;

const logger = pino({ level: "silent" });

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

function cleanupPairingRequests() {
  const now = Date.now();

  for (const [requestId, item] of pairingRequests.entries()) {
    if (now - item.createdAt > REQUEST_RETENTION) {
      pairingRequests.delete(requestId);
    }
  }
}

function rememberPairingRequest(requestId, userId) {
  pairingRequests.set(requestId, {
    userId,
    createdAt: Date.now()
  });
}

async function updateAuthRecord(userId, values) {
  const { WhatsAppAuth } = require("./mongo-auth");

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
      session.sock.end(new Error("Session closed manually"));
    }
  } catch (error) {
    console.error("Socket close error:", error.message);
  }
}

async function startUserSession(userId, phoneNumber = null) {
  if (!userId) {
    throw new Error("Internal session identifier is required.");
  }

  const existing = sessions.get(userId);

  if (existing && !existing.closed) {
    return existing;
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

  // QR identities remain internal and are never displayed.
  // Their MongoDB credentials are retained for reconnection.
  const userId = mode === "code"
    ? `phone_${number}`
    : `qr_${crypto.randomUUID()}`;

  const existing = sessions.get(userId);

  if (existing && !existing.closed) {
    if (existing.status === "connected") {
      rememberPairingRequest(requestId, userId);

      return {
        status: "connected",
        message: "WhatsApp is already connected."
      };
    }

    await closeSocket(existing);

    if (sessions.get(userId) === existing) {
      sessions.delete(userId);
    }
  }

  rememberPairingRequest(requestId, userId);

  const session = await connectSession({
    userId,
    phoneNumber: mode === "code" ? number : null,
    requestId,
    mode
  });

  return {
    status: session.status,
    message: session.message
  };
}

async function connectSession({
  userId,
  phoneNumber,
  requestId,
  mode
}) {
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
      if (sessions.get(userId) !== session || session.closed) {
        return;
      }

      for (const message of messages || []) {
        try {
          await handleMessage(sock, message, session);
        } catch (error) {
          console.error("Message handler error:", error.message);
        }
      }
    });

    sock.ev.on("connection.update", async update => {
      if (sessions.get(userId) !== session || session.closed) {
        return;
      }

      const { connection, lastDisconnect, qr } = update;

      if (qr && mode === "qr") {
        session.qr = qr;
        session.status = "qr";
        session.message = "QR code ready. Scan using WhatsApp.";
      }

      if (connection === "connecting") {
        session.status = "connecting";
        session.message = "Connecting to WhatsApp...";
      }

      if (connection === "open") {
        session.status = "connected";
        session.message = "WhatsApp connected successfully.";
        session.qr = null;
        session.code = null;
        session.reconnecting = false;

        session.ownerJid = getOwnerJid(sock);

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
            // Mark as sent only when welcome.js confirms success.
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

        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        const loggedOut =
          statusCode === DisconnectReason.loggedOut;

        if (session.manualClose) return;

        if (loggedOut) {
          session.status = "logged_out";
          session.message = "WhatsApp account logged out.";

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
        ) {
          return;
        }

        try {
          session.pairingCodeRequested = true;

          const code = await sock.requestPairingCode(phoneNumber);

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
          session.message = "Pairing code ready. Enter it in WhatsApp.";

        } catch (error) {
          session.status = "failed";
          session.message =
            error.message || "Could not generate pairing code.";

          console.error("Pairing code error:", error.message);
        }
      }, PAIRING_CODE_DELAY);
    }

    return session;

  } catch (error) {
    if (sessions.get(userId) === session) {
      sessions.delete(userId);
    }

    session.closed = true;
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
      if (!user.userId || !user.creds?.registered) {
        continue;
      }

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
