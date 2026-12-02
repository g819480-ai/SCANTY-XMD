
// session-manager.js

const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion
} = require("@whiskeysockets/baileys");

const pino = require("pino");

const {
  useMongoAuthState,
  deleteMongoAuth,
  WhatsAppAuth
} = require("./mongo-auth");

const { handleMessage } =
  require("./message-handler");

const { sendWelcome } =
  require("./welcome");

const mongoose = require("mongoose");

const sessions = new Map();

const logger = pino({
  level: process.env.LOG_LEVEL || "silent"
});

const PAIRING_CODE_DELAY =
  Number(process.env.PAIRING_CODE_DELAY || 3000);

let cachedVersion = null;
let cachedVersionPromise = null;

function cleanPhoneNumber(number) {
  return String(number || "").replace(/\D/g, "");
}

function createOwnerJid(phoneNumber) {
  return `${cleanPhoneNumber(phoneNumber)}@s.whatsapp.net`;
}

function createUserId(phoneNumber) {
  return `wa_${cleanPhoneNumber(phoneNumber)}`;
}

function getSession(userId) {
  return sessions.get(userId) || null;
}

function getSessionStatus(userId) {
  const session = getSession(userId);

  if (!session) {
    return {
      userId,
      status: "offline",
      connected: false,
      pairingCode: null
    };
  }

  return {
    userId: session.userId,
    phoneNumber: session.phoneNumber,
    status: session.status,
    connected: session.status === "connected",
    pairingCode: session.pairingCode || null
  };
}

async function getBaileysVersion() {
  if (cachedVersion) return cachedVersion;

  if (!cachedVersionPromise) {
    cachedVersionPromise =
      fetchLatestBaileysVersion()
        .then(result => {
          cachedVersion = result.version;
          return cachedVersion;
        })
        .catch(error => {
          cachedVersionPromise = null;
          throw error;
        });
  }

  return cachedVersionPromise;
}

async function startUserSession(userId, phoneNumber) {
  phoneNumber = cleanPhoneNumber(phoneNumber);

  if (!phoneNumber) {
    throw new Error("A valid phone number is required.");
  }

  if (!userId) {
    userId = createUserId(phoneNumber);
  }

  const existing = sessions.get(userId);

  if (existing) {
    if (existing.phoneNumber !== phoneNumber) {
      throw new Error("This session belongs to another phone number.");
    }

    return getSessionStatus(userId);
  }

  const session = {
    userId,
    phoneNumber,
    ownerJid: createOwnerJid(phoneNumber),
    sock: null,
    status: "connecting",
    pairingCode: null,
    welcomeSent: false,
    reconnectTimer: null,
    pairingTimer: null,
    stopped: false
  };

  sessions.set(userId, session);

  try {
    await connectSession(session, true);
    return getSessionStatus(userId);
  } catch (error) {
    sessions.delete(userId);
    throw error;
  }
}

async function connectSession(session, requestPairingCode) {
  if (session.stopped) return;

  const { state, saveCreds } =
    await useMongoAuthState(session.userId);

  const version =
    await getBaileysVersion();

  if (session.stopped) return;

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: ["SCANTY XMD", "Chrome", "1.0.0"],
    markOnlineOnConnect: false,
    syncFullHistory: false,
    generateHighQualityLinkPreview: false
  });

  session.sock = sock;
  session.status = "connecting";

  sock.ev.on("creds.update", saveCreds);

  sock.ev.on("connection.update", async update => {
    const { connection, lastDisconnect } = update;

    if (connection === "connecting") {
      session.status = "connecting";
    }

    if (connection === "open") {
      session.status = "connected";
      session.pairingCode = null;

      if (session.pairingTimer) {
        clearTimeout(session.pairingTimer);
        session.pairingTimer = null;
      }

      console.log(
        `SCANTY XMD connected: ${session.userId}`
      );

      await saveCreds();

      // Send welcome once per linked account, not on reconnect.
      try {
        const authRecord =
          await WhatsAppAuth.findOne({
            userId: session.userId
          }).lean();

        const alreadyWelcomed =
          authRecord?.welcomeSent === true;

        if (!alreadyWelcomed) {
          await sendWelcome(
            sock,
            session.ownerJid
          );

          await WhatsAppAuth.updateOne(
            { userId: session.userId },
            { $set: { welcomeSent: true } }
          );
        }
      } catch (error) {
        console.error(
          "Welcome message error:",
          error.message
        );
      }
    }

    if (connection === "close") {
      const statusCode =
        lastDisconnect?.error?.output?.statusCode;

      const loggedOut =
        statusCode === DisconnectReason.loggedOut;

      session.status = loggedOut
        ? "logged_out"
        : "reconnecting";

      session.sock = null;

      if (session.pairingTimer) {
        clearTimeout(session.pairingTimer);
        session.pairingTimer = null;
      }

      if (loggedOut) {
        sessions.delete(session.userId);

        await deleteMongoAuth(session.userId);

        console.log(
          `Session logged out: ${session.userId}`
        );

        return;
      }

      if (!session.stopped) {
        if (session.reconnectTimer) {
          clearTimeout(session.reconnectTimer);
        }

        session.reconnectTimer = setTimeout(
          async () => {
            try {
              await connectSession(session, false);
            } catch (error) {
              console.error(
                `Reconnect failed for ${session.userId}:`,
                error.message
              );
            }
          },
          5000
        );
      }
    }
  });

  sock.ev.on("messages.upsert", async event => {
    if (event.type !== "notify") return;

    for (const msg of event.messages || []) {
      try {
        await handleMessage(session, msg);
      } catch (error) {
        console.error(
          "Message processing error:",
          error.message
        );
      }
    }
  });

  // Pairing code is only requested for a new, unregistered session.
  if (
    requestPairingCode &&
    !state.creds.registered
  ) {
    session.pairingTimer = setTimeout(
      async () => {
        try {
          if (
            session.stopped ||
            session.status === "connected" ||
            state.creds.registered
          ) {
            return;
          }

          const code =
            await sock.requestPairingCode(
              session.phoneNumber
            );

          session.pairingCode = code;
          session.status = "pairing";

          console.log(
            `Pairing code generated for ${session.userId}`
          );
        } catch (error) {
          console.error(
            "Pairing code error:",
            error.message
          );

          session.status = "pairing_error";
        }
      },
      PAIRING_CODE_DELAY
    );
  }
}

async function stopUserSession(userId, deleteAuth = false) {
  const session = sessions.get(userId);

  if (session) {
    session.stopped = true;

    if (session.reconnectTimer) {
      clearTimeout(session.reconnectTimer);
    }

    if (session.pairingTimer) {
      clearTimeout(session.pairingTimer);
    }

    try {
      session.sock?.end(undefined);
    } catch (error) {
      console.error(
        "Socket close error:",
        error.message
      );
    }

    sessions.delete(userId);
  }

  if (deleteAuth) {
    await deleteMongoAuth(userId);
  }
}

async function restoreSessions() {
  const records =
    await WhatsAppAuth.find({
      "creds.registered": true
    }).lean();

  console.log(
    `Restoring ${records.length} SCANTY XMD sessions...`
  );

  for (const record of records) {
    if (!record.userId) continue;

    // The stored owner number is required to restore command ownership.
    const User = mongoose.models.User;

    const user = User
      ? await User.findOne({
          userId: record.userId
        }).lean()
      : null;

    const phoneNumber =
      user?.phoneNumber ||
      record.phoneNumber;

    if (!phoneNumber) {
      console.error(
        `Cannot restore ${record.userId}: linked phone number is missing.`
      );
      continue;
    }

    try {
      await startUserSession(
        record.userId,
        phoneNumber
      );
    } catch (error) {
      console.error(
        `Session restore failed for ${record.userId}:`,
        error.message
      );
    }
  }
}

function getAllSessions() {
  return Array.from(sessions.values()).map(session => ({
    userId: session.userId,
    phoneNumber: session.phoneNumber,
    status: session.status,
    connected: session.status === "connected"
  }));
}

module.exports = {
  startUserSession,
  stopUserSession,
  getSession,
  getSessionStatus,
  getAllSessions,
  restoreSessions,
  createUserId
};
