"use strict";

const baileys = require("@whiskeysockets/baileys");

const makeWASocket = baileys.default;
const DisconnectReason = baileys.DisconnectReason;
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

const logger = pino({
  level: "silent"
});

/*
|--------------------------------------------------------------------------
| WhatsApp Web compatibility
|--------------------------------------------------------------------------
|
| A 405 connection failure has been reported with several Baileys
| versions when WhatsApp rejects the Web client version/fingerprint.
|
| Keep this fixed instead of relying on fetchLatestBaileysVersion(),
| which has also returned outdated versions in some cases.
|
*/
const WA_VERSION = [2, 3000, 1033893291];

const WA_BROWSER = [
  "SCANTY XMD",
  "Chrome",
  "145.0.0"
];

/*
|--------------------------------------------------------------------------
| Session storage
|--------------------------------------------------------------------------
*/

const sessions = new Map();

/*
|--------------------------------------------------------------------------
| Helpers
|--------------------------------------------------------------------------
*/

function formatPairingCode(code) {
  if (!code) return null;

  const clean = String(code)
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase();

  if (clean.length <= 4) {
    return clean;
  }

  return clean.match(/.{1,4}/g)?.join(" ") || clean;
}

function getStatusCode(lastDisconnect) {
  return (
    lastDisconnect?.error?.output?.statusCode ||
    lastDisconnect?.error?.statusCode ||
    lastDisconnect?.error?.data ||
    null
  );
}

function getSession(requestId) {
  return sessions.get(requestId);
}

/*
|--------------------------------------------------------------------------
| Auto-view WhatsApp Status
|--------------------------------------------------------------------------
|
| When WhatsApp sends a status@broadcast message, mark it as read.
|
| This ONLY views statuses.
| It does NOT react.
| It does NOT post.
| It does NOT upload.
|
*/

async function autoViewStatus(sock, message) {
  try {
    if (!message?.key) return;

    const remoteJid = message.key.remoteJid;

    if (remoteJid !== "status@broadcast") {
      return;
    }

    if (!message.key.id) {
      return;
    }

    await sock.readMessages([message.key]);

    console.log(
      `SCANTY XMD auto-viewed WhatsApp status: ${message.key.id}`
    );
  } catch (error) {
    console.error(
      "Auto-view status error:",
      error?.message || error
    );
  }
}

/*
|--------------------------------------------------------------------------
| Pairing code
|--------------------------------------------------------------------------
*/

async function requestPairingCode(session) {
  if (!session) return;

  if (session.mode !== "code") {
    return;
  }

  if (!session.phoneNumber) {
    session.status = "failed";
    session.error = "Phone number is required.";
    return;
  }

  if (session.pairingRequested) {
    return;
  }

  if (session.connected) {
    return;
  }

  session.pairingRequested = true;

  try {
    /*
     * WhatsApp expects E.164 digits without +, spaces or dashes.
     *
     * Example:
     * +233 597 452 862
     * becomes:
     * 233597452862
     */
    const phoneNumber = String(session.phoneNumber)
      .replace(/\D/g, "");

    session.phoneNumber = phoneNumber;

    if (!phoneNumber) {
      throw new Error("Invalid phone number.");
    }

    console.log(
      `Requesting WhatsApp pairing code for ${phoneNumber}`
    );

    /*
     * Give the socket a short moment to initialise before requesting
     * the pairing code.
     */
    await new Promise(resolve => {
      setTimeout(resolve, 3000);
    });

    if (
      session.closed ||
      !session.sock ||
      session.connected
    ) {
      session.pairingRequested = false;
      return;
    }

    const code = await session.sock.requestPairingCode(
      phoneNumber
    );

    if (!code) {
      throw new Error(
        "WhatsApp did not return a pairing code."
      );
    }

    session.pairingCode = formatPairingCode(code);
    session.status = "code";
    session.error = null;

    console.log(
      `SCANTY XMD pairing code for ${phoneNumber}: ${session.pairingCode}`
    );
  } catch (error) {
    session.pairingRequested = false;

    const statusCode =
      error?.output?.statusCode ||
      error?.statusCode ||
      error?.data ||
      null;

    console.error(
      `Pairing code error${statusCode ? ` (${statusCode})` : ""}:`,
      error?.message || error
    );

    /*
     * Do not immediately create another pairing request here.
     * The connection.update handler will handle the socket lifecycle.
     */
    session.status = "failed";
    session.error =
      error?.message || "Could not generate pairing code.";
  }
}

/*
|--------------------------------------------------------------------------
| Create WhatsApp socket
|--------------------------------------------------------------------------
*/

async function createSocket(session) {
  if (!session) {
    throw new Error("Session is required.");
  }

  const auth = await useMongoAuthState(session.requestId);

  session.auth = auth;

  const socketOptions = {
    auth: {
      creds: auth.state.creds,
      keys: makeCacheableSignalKeyStore(
        auth.state.keys,
        logger
      )
    },

    version: WA_VERSION,

    browser: WA_BROWSER,

    logger,

    printQRInTerminal: false,

    markOnlineOnConnect: false,

    generateHighQualityLinkPreview: false,

    syncFullHistory: false,

    connectTimeoutMs: 60000,

    defaultQueryTimeoutMs: 60000,

    keepAliveIntervalMs: 25000
  };

  const sock = makeWASocket(socketOptions);

  session.sock = sock;
  session.status = "connecting";
  session.connected = false;
  session.closed = false;

  /*
  |--------------------------------------------------------------------------
  | Save Mongo credentials/keys whenever Baileys updates them
  |--------------------------------------------------------------------------
  */

  if (auth.saveCreds) {
    sock.ev.on(
      "creds.update",
      async () => {
        try {
          await auth.saveCreds();
        } catch (error) {
          console.error(
            "Mongo credentials save error:",
            error?.message || error
          );
        }
      }
    );
  }

  /*
  |--------------------------------------------------------------------------
  | Messages
  |--------------------------------------------------------------------------
  */

  sock.ev.on(
    "messages.upsert",
    async ({ messages }) => {
      for (const message of messages || []) {
        try {
          /*
           * Automatically view WhatsApp statuses.
           */
          await autoViewStatus(sock, message);

          /*
           * Normal SCANTY XMD command/message handling.
           */
          await handleMessage(
            sock,
            message,
            session
          );
        } catch (error) {
          console.error(
            `Message handler error for ${session.requestId}:`,
            error?.message || error
          );
        }
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | Connection updates
  |--------------------------------------------------------------------------
  */

  sock.ev.on(
    "connection.update",
    async update => {
      const {
        connection,
        lastDisconnect,
        qr
      } = update;

      /*
       * QR code is provided by Baileys for QR sessions.
       */
      if (
        qr &&
        session.mode === "qr"
      ) {
        session.qr = qr;
        session.status = "qr";
        session.error = null;

        console.log(
          `SCANTY XMD QR code ready for ${session.requestId}`
        );
      }

      /*
       * Pairing-code sessions:
       *
       * Baileys documentation recommends requesting the code once
       * the connection is in the connecting/QR phase.
       */
      if (
        connection === "connecting" &&
        session.mode === "code" &&
        !session.pairingRequested &&
        !session.pairingCode
      ) {
        void requestPairingCode(session);
      }

      /*
       * Successful connection.
       */
      if (connection === "open") {
        session.connected = true;
        session.status = "connected";
        session.error = null;
        session.qr = null;
        session.closed = false;

        console.log(
          `SCANTY XMD WhatsApp connected: ${session.requestId}`
        );

        try {
          await auth.saveCreds();
        } catch (error) {
          console.error(
            "Final Mongo credentials save error:",
            error?.message || error
          );
        }

        /*
         * Register the owner number.
         */
        try {
          const ownerJid =
            sock.user?.id ||
            session.phoneNumber
              ? `${String(session.phoneNumber).replace(/\D/g, "")}@s.whatsapp.net`
              : null;

          if (ownerJid) {
            session.ownerJid = ownerJid;
          }
        } catch (error) {
          console.error(
            "Owner registration error:",
            error?.message || error
          );
        }

        /*
         * Send welcome message only once.
         */
        try {
          const authRecord =
            await getMongoAuth(session.requestId);

          if (
            authRecord &&
            !authRecord.welcomeSent
          ) {
            await sendWelcome(
              sock,
              session
            );

            await markWelcomeSent(
              session.requestId
            );

            console.log(
              `SCANTY XMD welcome message sent: ${session.requestId}`
            );
          }
        } catch (error) {
          console.error(
            "Welcome message error:",
            error?.message || error
          );
        }
      }

      /*
       * Connection closed.
       */
      if (connection === "close") {
        session.connected = false;
        session.closed = true;

        const statusCode =
          getStatusCode(lastDisconnect);

        console.error(
          `WhatsApp connection closed for ${session.requestId}. Status code: ${statusCode || "unknown"}`
        );

        /*
         * Logged out means the user deliberately removed the
         * WhatsApp connection. Do not automatically reconnect.
         *
         * Mongo authentication data is intentionally preserved
         * unless the existing logout flow explicitly removes it.
         */
        if (
          statusCode ===
          DisconnectReason.loggedOut
        ) {
          session.status = "logged_out";
          session.error = "WhatsApp logged out.";

          console.log(
            `SCANTY XMD session logged out: ${session.requestId}`
          );

          return;
        }

        /*
         * 405 is a WhatsApp/Baileys registration/connection
         * rejection. Do not create a rapid reconnect loop.
         *
         * The dashboard can start a fresh pairing request.
         */
        if (statusCode === 405) {
          session.status = "failed";
          session.error =
            "WhatsApp rejected the connection (405). Start a new pairing request.";

          session.pairingRequested = false;

          console.error(
            `SCANTY XMD 405 for ${session.requestId}. Automatic reconnect disabled for this pairing attempt.`
          );

          return;
        }

        /*
         * For other temporary connection failures,
         * reconnect the existing registered session.
         */
        if (
          session.mode === "registered" ||
          auth.state.creds.registered
        ) {
          session.status = "reconnecting";

          console.log(
            `SCANTY XMD reconnecting session ${session.requestId} in 5000ms`
          );

          setTimeout(async () => {
            try {
              if (session.connected) {
                return;
              }

              session.closed = false;

              await createSocket(session);
            } catch (error) {
              session.status = "failed";
              session.error =
                error?.message ||
                "Could not reconnect WhatsApp.";

              console.error(
                `Reconnect failed for ${session.requestId}:`,
                error?.message || error
              );
            }
          }, 5000);

          return;
        }

        session.status = "failed";
        session.error =
          lastDisconnect?.error?.message ||
          `WhatsApp connection closed (${statusCode || "unknown"})`;
      }
    }
  );

  return sock;
}

/*
|--------------------------------------------------------------------------
| Start a new pairing session
|--------------------------------------------------------------------------
*/

async function startPairingSession({
  requestId,
  mode,
  phoneNumber
}) {
  if (!requestId) {
    throw new Error("requestId is required.");
  }

  if (
    mode !== "code" &&
    mode !== "qr"
  ) {
    throw new Error(
      "Pairing mode must be code or qr."
    );
  }

  if (
    mode === "code" &&
    !phoneNumber
  ) {
    throw new Error(
      "Phone number is required for pairing code."
    );
  }

  /*
   * Every pairing request receives a unique internal
   * session ID. Phone number is only metadata.
   */
  const session = {
    requestId,
    mode,
    phoneNumber:
      mode === "code"
        ? String(phoneNumber).replace(/\D/g, "")
        : null,

    status: "starting",

    qr: null,
    pairingCode: null,
    pairingRequested: false,

    connected: false,
    closed: false,

    error: null,

    sock: null,
    auth: null,

    createdAt: Date.now()
  };

  sessions.set(
    requestId,
    session
  );

  try {
    await createSocket(session);

    /*
     * For pairing-code sessions, the socket's connecting
     * event normally triggers requestPairingCode().
     *
     * This fallback handles cases where that event was emitted
     * before the listener became active.
     */
    if (
      mode === "code" &&
      !session.pairingRequested &&
      !session.pairingCode &&
      !session.closed
    ) {
      setTimeout(() => {
        if (
          !session.pairingRequested &&
          !session.pairingCode &&
          !session.closed
        ) {
          void requestPairingCode(session);
        }
      }, 3500);
    }

    return session;
  } catch (error) {
    session.status = "failed";
    session.error =
      error?.message ||
      "Could not start WhatsApp session.";

    console.error(
      `Failed to start pairing session ${requestId}:`,
      error?.message || error
    );

    return session;
  }
}

/*
|--------------------------------------------------------------------------
| Pairing/session status
|--------------------------------------------------------------------------
*/

function getPairingStatus(requestId) {
  const session = getSession(requestId);

  if (!session) {
    return {
      status: "not_found",
      error: "Pairing session not found."
    };
  }

  return {
    requestId: session.requestId,

    mode: session.mode,

    status: session.status,

    phoneNumber: session.phoneNumber,

    pairingCode:
      session.pairingCode || null,

    qr:
      session.qr || null,

    connected:
      session.connected,

    error:
      session.error || null,

    createdAt:
      session.createdAt
  };
}

/*
|--------------------------------------------------------------------------
| Restore existing MongoDB users
|--------------------------------------------------------------------------
*/

async function restoreSessions() {
  try {
    const users =
      await listMongoUsers();

    console.log(
      `SCANTY XMD restoring ${users.length} MongoDB WhatsApp session(s).`
    );

    for (const user of users) {
      try {
        const requestId =
          user.userId;

        if (!requestId) {
          continue;
        }

        /*
         * Never restore the same internal session twice.
         */
        if (sessions.has(requestId)) {
          continue;
        }

        const session = {
          requestId,

          mode: "registered",

          phoneNumber:
            user.phoneNumber || null,

          status: "restoring",

          qr: null,
          pairingCode: null,
          pairingRequested: false,

          connected: false,
          closed: false,

          error: null,

          sock: null,
          auth: null,

          createdAt: Date.now()
        };

        sessions.set(
          requestId,
          session
        );

        await createSocket(session);

        console.log(
          `SCANTY XMD restored session: ${requestId}`
        );
      } catch (error) {
        console.error(
          `Failed to restore MongoDB session ${user?.userId}:`,
          error?.message || error
        );
      }
    }
  } catch (error) {
    console.error(
      "SCANTY XMD session restore error:",
      error?.message || error
    );
  }
}

/*
|--------------------------------------------------------------------------
| Remove in-memory session
|--------------------------------------------------------------------------
*/

function removePairingSession(requestId) {
  const session =
    sessions.get(requestId);

  if (!session) {
    return false;
  }

  try {
    if (session.sock) {
      session.sock.end(
        new Error("Pairing session removed.")
      );
    }
  } catch (error) {
    // Ignore socket close errors.
  }

  sessions.delete(requestId);

  return true;
}

/*
|--------------------------------------------------------------------------
| Get all active sessions
|--------------------------------------------------------------------------
*/

function getSessions() {
  return Array.from(
    sessions.values()
  ).map(session => ({
    requestId:
      session.requestId,

    mode:
      session.mode,

    status:
      session.status,

    phoneNumber:
      session.phoneNumber,

    connected:
      session.connected,

    createdAt:
      session.createdAt
  }));
}

/*
|--------------------------------------------------------------------------
| Exports
|--------------------------------------------------------------------------
*/

module.exports = {
  startPairingSession,
  getPairingStatus,
  restoreSessions,
  removePairingSession,
  getSessions,
  createSocket,
  autoViewStatus,
  requestPairingCode,
  sessions
};
