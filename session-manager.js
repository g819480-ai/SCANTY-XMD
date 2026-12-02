
const makeWASocket = require("@whiskeysockets/baileys").default;
const {
  DisconnectReason
} = require("@whiskeysockets/baileys");
const P = require("pino");

const {
  useMongoAuthState,
  WhatsAppAuth,
  markWelcomeSent
} = require("./mongo-auth");

const { sendWelcome } = require("./welcome");

const sessions = new Map();
const logger = P({ level: "silent" });

const sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

function normalizePhoneNumber(number) {
  return String(number || "").replace(/\D/g, "");
}

function createUserId(phoneNumber) {
  return normalizePhoneNumber(phoneNumber);
}

function getOwnerJid(session) {
  if (session.ownerJid) return session.ownerJid;

  if (session.sock?.user?.id) {
    return session.sock.user.id;
  }

  if (session.phoneNumber) {
    return `${session.phoneNumber}@s.whatsapp.net`;
  }

  return null;
}

async function startUserSession(userId, phoneNumber) {
  if (!userId) {
    throw new Error("userId is required");
  }

  phoneNumber = normalizePhoneNumber(phoneNumber);

  let session = sessions.get(userId);

  if (session?.sock && session.status !== "closed") {
    if (phoneNumber) session.phoneNumber = phoneNumber;
    return session;
  }

  session = {
    userId,
    phoneNumber: phoneNumber || null,
    ownerJid: null,
    sock: null,
    status: "starting",
    pairingCode: null,
    pairingError: null,
    connectedAt: null,
    reconnecting: false,
    manuallyStopped: false
  };

  sessions.set(userId, session);

  await connectSession(session);

  return session;
}

async function connectSession(session) {
  const { userId } = session;

  try {
    session.status = "connecting";

    const { state, saveCreds } =
      await useMongoAuthState(userId);

    const sock = makeWASocket({
      auth: state,
      logger,
      printQRInTerminal: false,
      browser: ["SCANTY XMD", "Chrome", "1.0.0"],
      markOnlineOnConnect: false,
      syncFullHistory: false,
      generateHighQualityLinkPreview: false
    });

    session.sock = sock;

    sock.ev.on("creds.update", async () => {
      try {
        await saveCreds();
      } catch (error) {
        console.error(
          `[${userId}] Credential save failed:`,
          error.message
        );
      }
    });

    sock.ev.on("connection.update", async (update) => {
      const { connection, lastDisconnect } = update;

      if (connection === "connecting") {
        session.status = "connecting";
      }

      if (connection === "open") {
        session.status = "connected";
        session.connectedAt = new Date();

        const linkedId = sock.user?.id;

        if (linkedId) {
          session.ownerJid = linkedId;
          session.phoneNumber =
            linkedId.split("@")[0].split(":")[0];

          await WhatsAppAuth.updateOne(
            { userId },
            {
              $set: {
                ownerJid: session.ownerJid,
                phoneNumber: session.phoneNumber
              }
            }
          );
        }

        console.log(`[${userId}] WhatsApp connected`);

        try {
          const authRecord =
            await WhatsAppAuth.findOne({ userId }).lean();

          if (!authRecord?.welcomeSent && session.ownerJid) {
            await sendWelcome(sock, session.ownerJid);
            await markWelcomeSent(userId);
            console.log(`[${userId}] Welcome message processed`);
          }
        } catch (error) {
          console.error(
            `[${userId}] Welcome message error:`,
            error.message
          );
        }
      }

      if (connection === "close") {
        session.status = "closed";
        session.pairingCode = null;

        const statusCode =
          lastDisconnect?.error?.output?.statusCode;

        const loggedOut =
          statusCode === DisconnectReason.loggedOut;

        console.log(
          `[${userId}] Connection closed. Code: ${statusCode || "unknown"}`
        );

        if (
          !loggedOut &&
          !session.manuallyStopped &&
          sessions.get(userId) === session &&
          !session.reconnecting
        ) {
          session.reconnecting = true;

          setTimeout(async () => {
            try {
              session.reconnecting = false;

              if (
                session.manuallyStopped ||
                sessions.get(userId) !== session
              ) {
                return;
              }

              await connectSession(session);
            } catch (error) {
              console.error(
                `[${userId}] Reconnection failed:`,
                error.message
              );
            }
          }, 5000);
        } else if (loggedOut) {
          console.log(`[${userId}] Account logged out`);
          sessions.delete(userId);
        }
      }
    });

    sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;

      for (const message of messages) {
        try {
          const { handleMessage } = require("./message-handler");

          await handleMessage(sock, message, session);
        } catch (error) {
          console.error(
            `[${userId}] Message handler error:`,
            error.message
          );
        }
      }
    });

    if (!state.creds.registered && session.phoneNumber) {
      await sleep(Number(process.env.PAIRING_CODE_DELAY) || 3000);

      if (
        sessions.get(userId) === session &&
        session.status !== "closed" &&
        !session.manuallyStopped
      ) {
        try {
          const code = await sock.requestPairingCode(
            session.phoneNumber
          );

          session.pairingCode = code;
          session.status = "pairing";
          console.log(`[${userId}] Pairing code generated`);
        } catch (error) {
          session.pairingError = error.message;
          console.error(
            `[${userId}] Pairing code error:`,
            error.message
          );
        }
      }
    }

    return session;
  } catch (error) {
    session.status = "error";
    session.pairingError = error.message;

    console.error(
      `[${userId}] Session startup failed:`,
      error.message
    );

    throw error;
  }
}

async function stopUserSession(userId) {
  const session = sessions.get(userId);

  if (!session) return false;

  session.manuallyStopped = true;
  session.status = "closed";

  try {
    if (session.sock) {
      session.sock.end(undefined);
    }
  } catch (error) {
    console.error(
      `[${userId}] Stop error:`,
      error.message
    );
  }

  sessions.delete(userId);

  return true;
}

function getSession(userId) {
  return sessions.get(userId) || null;
}

function getSessionStatus(userId) {
  const session = sessions.get(userId);

  if (!session) {
    return {
      userId,
      status: "not_found",
      connected: false,
      pairingCode: null
    };
  }

  return {
    userId: session.userId,
    phoneNumber: session.phoneNumber,
    ownerJid: session.ownerJid,
    status: session.status,
    connected: session.status === "connected",
    pairingCode: session.pairingCode,
    pairingError: session.pairingError,
    connectedAt: session.connectedAt
  };
}

function getAllSessions() {
  return Array.from(sessions.values()).map((session) =>
    getSessionStatus(session.userId)
  );
}

async function restoreSessions() {
  const records = await WhatsAppAuth.find({
    "creds.registered": true
  }).lean();

  console.log(`Restoring ${records.length} WhatsApp sessions`);

  for (const record of records) {
    try {
      const phoneNumber =
        record.phoneNumber ||
        record.ownerJid?.split("@")[0].split(":")[0] ||
        record.userId;

      await startUserSession(record.userId, phoneNumber);

      await sleep(1000);
    } catch (error) {
      console.error(
        `[${record.userId}] Restore failed:`,
        error.message
      );
    }
  }
}

module.exports = {
  startUserSession,
  stopUserSession,
  getSession,
  getSessionStatus,
  getAllSessions,
  restoreSessions,
  createUserId,
  getOwnerJid
};
