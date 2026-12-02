
const makeWASocket = require("@whiskeysockets/baileys").default;
const {
  DisconnectReason
} = require("@whiskeysockets/baileys");

const pino = require("pino");
const crypto = require("crypto");

const {
  useMongoAuthState,
  getMongoAuth,
  markWelcomeSent,
  WhatsAppAuth,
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

function normalizeNumber(number) {
  return String(number || "").replace(/\D/g, "");
}

function getOwnerJid(sock) {
  return sock?.user?.id || null;
}

function getSession(userId) {
  return sessions.get(userId) || null;
}

function getSessionStatus(userId) {
  const session = getSession(userId);

  if (!session) return "offline";

  return session.status;
}

function getAllSessions() {
  return [...sessions.values()].map(session => ({
    userId: session.userId,
    phoneNumber: session.phoneNumber,
    status: session.status,
    ownerJid: session.ownerJid
  }));
}

async function updateAuthRecord(userId, values) {
  await WhatsAppAuth.updateOne(
    { userId },
    { $set: values }
  );
}

async function closeSocket(session) {
  if (!session || session.closed) return;

  session.closed = true;
  session.manualClose = true;

  try {
    if (session.sock) {
      session.sock.end(new Error("Session closed"));
    }
  } catch (error) {
    console.log("Socket close:", error.message);
  }
}

async function startUserSession(userId, phoneNumber = null) {
  if (!userId) {
    throw new Error("A session identifier is required internally.");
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
    throw new Error("Missing internal pairing request.");
  }

  if (!["code", "qr"].includes(mode)) {
    throw new Error("Invalid pairing mode.");
  }

  const number = normalizeNumber(phoneNumber);

  if (mode === "code" && !/^\d{8,15}$/.test(number)) {
    throw new Error("Enter a valid international phone number.");
  }

  // Phone-number sessions use a stable internal key.
  // QR sessions receive an internal key that is never shown to customers.
  const userId = mode === "code"
    ? `phone_${number}`
    : `qr_${crypto.randomUUID()}`;

  const existing = sessions.get(userId);

  if (existing && !existing.closed) {
    if (existing.status === "connected") {
      pairingRequests.set(requestId, userId);

      return {
        status: "connected",
        message: "WhatsApp is already connected."
      };
    }

    await closeSocket(existing);
    sessions.delete(userId);
  }

  pairingRequests.set(requestId, userId);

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
    pairingCodeRequested: false,
    reconnecting: false
  };

  sessions.set(userId, session);

  const sock = makeWASocket({
    auth: auth.state,
    printQRInTerminal: false,
    logger: pino({ level: "silent" }),
    browser: ["SCANTY XMD", "Chrome", "1.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false
  });

  session.sock = sock;

  sock.ev.on("creds.update", auth.saveCreds);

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

    if (connection === "connecting") {
      session.status = "connecting";
      session.message = "Connecting to WhatsApp...";
    }

    if (connection === "open") {
      session.status = "connected";
      session.message = "WhatsApp connected successfully.";
      session.qr = null;

      session.ownerJid = getOwnerJid(sock);

      try {
        await updateAuthRecord(userId, {
          ownerJid: session.ownerJid,
          phoneNumber: phoneNumber || session.ownerJid
        });

        const savedAuth = await getMongoAuth(userId);

        if (!savedAuth?.welcomeSent) {
          await sendWelcome(sock, session.ownerJid);
          await markWelcomeSent(userId);
        }
      } catch (error) {
        console.error("Connection setup error:", error.message);
      }

      console.log(
        `SCANTY XMD connected: ${userId}`
      );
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
        console.log(`Session logged out: ${userId}`);
        return;
      }

      if (!session.reconnecting) {
        session.reconnecting = true;

        setTimeout(async () => {
          if (sessions.get(userId) !== session || session.manualClose) {
            return;
          }

          try {
            await closeSocket(session);
            sessions.delete(userId);

            await connectSession({
              userId,
              phoneNumber,
              requestId,
              mode
            });
          } catch (error) {
            console.error("Reconnect error:", error.message);
          }
        }, 5000);
      }
    }
  });

  // Request a pairing code after the socket has initialized.
  if (mode === "code" && phoneNumber && !auth.state.creds.registered) {
    setTimeout(async () => {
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

        if (sessions.get(userId) !== session || session.closed) return;

        session.code = String(code).replace(/(.{4})/g, "$1 ").trim();
        session.status = "code";
        session.message = "Pairing code ready. Enter it in WhatsApp.";

      } catch (error) {
        session.status = "failed";
        session.message = error.message || "Could not generate pairing code.";

        console.error("Pairing code error:", error.message);
      }
    }, PAIRING_CODE_DELAY);
  }

  return session;
}

async function getPairingStatus(requestId) {
  const userId = pairingRequests.get(requestId);

  if (!userId) {
    return {
      status: "failed",
      message: "Pairing request not found. Please start again."
    };
  }

  const session = sessions.get(userId);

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
  sessions.delete(userId);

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
