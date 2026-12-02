"use strict";

const baileys = require("@whiskeysockets/baileys");

const makeWASocket = baileys.default;
const DisconnectReason = baileys.DisconnectReason;
const makeCacheableSignalKeyStore =
  baileys.makeCacheableSignalKeyStore;
const fetchLatestWaWebVersion =
  baileys.fetchLatestWaWebVersion;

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

const logger = pino({
  level: "silent"
});

/*
|--------------------------------------------------------------------------
| Session storage
|--------------------------------------------------------------------------
*/

const sessions = new Map();

/*
|--------------------------------------------------------------------------
| WhatsApp browser
|--------------------------------------------------------------------------
|
| MacOS desktop is currently the safer platform fingerprint for Baileys.
|
*/

const WA_BROWSER = [
  "Mac OS",
  "Chrome",
  "1.0.0"
];

/*
|--------------------------------------------------------------------------
| Fallback version
|--------------------------------------------------------------------------
|
| This is only used if the live WhatsApp version endpoint cannot be
| reached. The live version is preferred.
|
*/

const FALLBACK_WA_VERSION = [
  2,
  3000,
  1045340097
];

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

  return clean
    .match(/.{1,4}/g)
    ?.join(" ") || clean;
}

function getStatusCode(lastDisconnect) {
  return (
    lastDisconnect?.error?.output?.statusCode ||
    lastDisconnect?.error?.statusCode ||
    lastDisconnect?.error?.data?.reason ||
    null
  );
}

function getSession(requestId) {
  return sessions.get(requestId);
}

/*
|--------------------------------------------------------------------------
| Safe session status
|--------------------------------------------------------------------------
|
| NEVER return the Baileys socket, auth object, timers or other
| circular objects to Express.
|
*/

function publicSessionStatus(session) {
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
    phoneNumber: session.phoneNumber || null,
    pairingCode: session.pairingCode || null,
    qr: session.qr || null,
    connected: Boolean(session.connected),
    error: session.error || null,
    createdAt: session.createdAt
  };
}

/*
|--------------------------------------------------------------------------
| Auto-view WhatsApp Status
|--------------------------------------------------------------------------
|
| Views status messages automatically.
|
| NO status reactions.
| NO status posting.
| NO status uploads.
|
*/

async function autoViewStatus(sock, message) {
  try {
    if (!message?.key) {
      return;
    }

    if (
      message.key.remoteJid !==
      "status@broadcast"
    ) {
      return;
    }

    if (!message.key.id) {
      return;
    }

    await sock.readMessages([
      message.key
    ]);

    console.log(
      `SCANTY XMD auto-viewed status: ${message.key.id}`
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
| Get live WhatsApp Web version
|--------------------------------------------------------------------------
*/

async function getWhatsAppVersion() {
  try {
    if (
      typeof fetchLatestWaWebVersion ===
      "function"
    ) {
      const result =
        await fetchLatestWaWebVersion();

      if (
        result &&
        Array.isArray(result.version) &&
        result.version.length === 3
      ) {
        console.log(
          `SCANTY XMD live WhatsApp Web version: ${result.version.join(".")}`
        );

        return result.version;
      }

      console.log(
        "SCANTY XMD live WhatsApp version unavailable. Using fallback."
      );
    }
  } catch (error) {
    console.error(
      "SCANTY XMD live WhatsApp version lookup failed:",
      error?.message || error
    );
  }

  console.log(
    `SCANTY XMD fallback WhatsApp Web version: ${FALLBACK_WA_VERSION.join(".")}`
  );

  return FALLBACK_WA_VERSION;
}

/*
|--------------------------------------------------------------------------
| Request pairing code
|--------------------------------------------------------------------------
*/

async function requestPairingCode(session) {
  if (!session) {
    return;
  }

  if (session.mode !== "code") {
    return;
  }

  if (!session.phoneNumber) {
    session.status = "failed";
    session.error =
      "Phone number is required.";
    return;
  }

  if (
    session.pairingRequested ||
    session.pairingCode
  ) {
    return;
  }

  if (
    session.closed ||
    session.connected ||
    !session.sock
  ) {
    return;
  }

  session.pairingRequested = true;

  try {
    const phoneNumber =
      String(session.phoneNumber)
        .replace(/\D/g, "");

    if (!phoneNumber) {
      throw new Error(
        "Invalid phone number."
      );
    }

    session.phoneNumber =
      phoneNumber;

    console.log(
      `Requesting WhatsApp pairing code for ${phoneNumber}`
    );

    /*
     * Allow the WebSocket/Noise handshake to initialise.
     */
    await new Promise(resolve => {
      setTimeout(
        resolve,
        3000
      );
    });

    /*
     * The socket may have closed while we waited.
     */
    if (
      session.closed ||
      !session.sock ||
      session.connected
    ) {
      session.pairingRequested =
        false;

      return;
    }

    const code =
      await session.sock.requestPairingCode(
        phoneNumber
      );

    if (!code) {
      throw new Error(
        "WhatsApp did not return a pairing code."
      );
    }

    session.pairingCode =
      formatPairingCode(code);

    session.status =
      "code";

    session.error =
      null;

    console.log(
      `SCANTY XMD pairing code for ${phoneNumber}: ${session.pairingCode}`
    );
  } catch (error) {
    session.pairingRequested =
      false;

    const statusCode =
      error?.output?.statusCode ||
      error?.statusCode ||
      error?.data?.reason ||
      null;

    console.error(
      `Pairing code error${statusCode ? ` (${statusCode})` : ""}:`,
      error?.message || error
    );

    session.status =
      "failed";

    session.error =
      error?.message ||
      "Could not generate pairing code.";
  }
}

/*
|--------------------------------------------------------------------------
| Create WhatsApp socket
|--------------------------------------------------------------------------
*/

async function createSocket(session) {
  if (!session) {
    throw new Error(
      "Session is required."
    );
  }

  const auth =
    await useMongoAuthState(
      session.requestId
    );

  session.auth =
    auth;

  const waVersion =
    await getWhatsAppVersion();

  const socketOptions = {
    auth: {
      creds:
        auth.state.creds,

      keys:
        makeCacheableSignalKeyStore(
          auth.state.keys,
          logger
        )
    },

    version:
      waVersion,

    browser:
      WA_BROWSER,

    logger,

    printQRInTerminal:
      false,

    markOnlineOnConnect:
      false,

    generateHighQualityLinkPreview:
      false,

    syncFullHistory:
      false,

    connectTimeoutMs:
      60000,

    defaultQueryTimeoutMs:
      60000,

    keepAliveIntervalMs:
      25000
  };

  const sock =
    makeWASocket(
      socketOptions
    );

  session.sock =
    sock;

  session.status =
    "connecting";

  session.connected =
    false;

  session.closed =
    false;

  /*
   |--------------------------------------------------------------------------
   | Mongo credential persistence
   |--------------------------------------------------------------------------
   */

  if (
    typeof auth.saveCreds ===
    "function"
  ) {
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
    async ({
      messages
    }) => {
      for (
        const message of
          messages || []
      ) {
        try {
          /*
           * Automatically view statuses.
           */
          await autoViewStatus(
            sock,
            message
          );

          /*
           * Existing SCANTY XMD
           * command/message system.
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
       * QR session.
       */
      if (
        qr &&
        session.mode === "qr"
      ) {
        session.qr =
          qr;

        session.status =
          "qr";

        session.error =
          null;

        console.log(
          `SCANTY XMD QR code ready for ${session.requestId}`
        );
      }

      /*
       * Pairing-code session.
       *
       * Request only once.
       */
      if (
        connection === "connecting" &&
        session.mode === "code" &&
        !session.pairingRequested &&
        !session.pairingCode &&
        !session.closed
      ) {
        void requestPairingCode(
          session
        );
      }

      /*
       * Successful connection.
       */
      if (
        connection === "open"
      ) {
        session.connected =
          true;

        session.closed =
          false;

        session.status =
          "connected";

        session.error =
          null;

        session.qr =
          null;

        console.log(
          `SCANTY XMD WhatsApp connected: ${session.requestId}`
        );

        /*
         * Persist latest credentials.
         */
        try {
          if (
            typeof auth.saveCreds ===
            "function"
          ) {
            await auth.saveCreds();
          }
        } catch (error) {
          console.error(
            "Final Mongo credentials save error:",
            error?.message || error
          );
        }

        /*
         * Welcome message.
         */
        try {
          const authRecord =
            await getMongoAuth(
              session.requestId
            );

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
      if (
        connection === "close"
      ) {
        session.connected =
          false;

        session.closed =
          true;

        const statusCode =
          getStatusCode(
            lastDisconnect
          );

        console.error(
          `WhatsApp connection closed for ${session.requestId}. Status code: ${statusCode || "unknown"}`
        );

        /*
         * Logged out.
         */
        if (
          statusCode ===
          DisconnectReason.loggedOut ||
          statusCode === 401
        ) {
          session.status =
            "logged_out";

          session.error =
            "WhatsApp logged out.";

          console.log(
            `SCANTY XMD session logged out: ${session.requestId}`
          );

          return;
        }

        /*
         * 405:
         *
         * Do NOT reconnect immediately.
         * Do NOT loop.
         *
         * The pairing request can be started again
         * from the dashboard.
         */
        if (
          Number(statusCode) === 405
        ) {
          session.status =
            "failed";

          session.error =
            "WhatsApp rejected the Web connection (405). Start a new pairing request.";

          session.pairingRequested =
            false;

          console.error(
            `SCANTY XMD 405 for ${session.requestId}. Pairing attempt stopped.`
          );

          return;
        }

        /*
         * Do not reconnect a fresh pairing attempt.
         */
        if (
          session.mode === "code" ||
          session.mode === "qr"
        ) {
          session.status =
            "failed";

          session.error =
            lastDisconnect?.error?.message ||
            `WhatsApp connection closed (${statusCode || "unknown"})`;

          return;
        }

        /*
         * Registered sessions can reconnect.
         */
        if (
          session.mode === "registered" &&
          session.auth?.state?.creds
            ?.registered
        ) {
          session.status =
            "reconnecting";

          console.log(
            `SCANTY XMD reconnecting ${session.requestId} in 5000ms`
          );

          setTimeout(
            async () => {
              try {
                if (
                  session.connected
                ) {
                  return;
                }

                session.closed =
                  false;

                await createSocket(
                  session
                );
              } catch (error) {
                session.status =
                  "failed";

                session.error =
                  error?.message ||
                  "Could not reconnect WhatsApp.";

                console.error(
                  `Reconnect failed for ${session.requestId}:`,
                  error?.message || error
                );
              }
            },
            5000
          );

          return;
        }

        session.status =
          "failed";

        session.error =
          lastDisconnect?.error?.message ||
          `WhatsApp connection closed (${statusCode || "unknown"})`;
      }
    }
  );

  /*
   |--------------------------------------------------------------------------
   | Pairing code fallback
   |--------------------------------------------------------------------------
   |
   | Some Baileys builds do not emit the expected connecting event
   | at the right moment. This guarantees one attempt.
   |
   */

  if (
    session.mode === "code"
  ) {
    setTimeout(
      () => {
        if (
          !session.pairingRequested &&
          !session.pairingCode &&
          !session.closed &&
          !session.connected
        ) {
          void requestPairingCode(
            session
          );
        }
      },
      3500
    );
  }

  return sock;
}

/*
|--------------------------------------------------------------------------
| Start pairing session
|--------------------------------------------------------------------------
*/

async function startPairingSession({
  requestId,
  mode,
  phoneNumber
}) {
  if (!requestId) {
    throw new Error(
      "requestId is required."
    );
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

  const session = {
    requestId,

    mode,

    phoneNumber:
      mode === "code"
        ? String(
            phoneNumber
          ).replace(/\D/g, "")
        : null,

    status:
      "starting",

    qr:
      null,

    pairingCode:
      null,

    pairingRequested:
      false,

    connected:
      false,

    closed:
      false,

    error:
      null,

    /*
     * These remain internal only.
     * Never return them through Express.
     */
    sock:
      null,

    auth:
      null,

    createdAt:
      Date.now()
  };

  sessions.set(
    requestId,
    session
  );

  try {
    await createSocket(
      session
    );

    return publicSessionStatus(
      session
    );
  } catch (error) {
    session.status =
      "failed";

    session.error =
      error?.message ||
      "Could not start WhatsApp session.";

    console.error(
      `Failed to start pairing session ${requestId}:`,
      error?.message || error
    );

    return publicSessionStatus(
      session
    );
  }
}

/*
|--------------------------------------------------------------------------
| Get pairing status
|--------------------------------------------------------------------------
*/

function getPairingStatus(
  requestId
) {
  const session =
    getSession(
      requestId
    );

  return publicSessionStatus(
    session
  );
}

/*
|--------------------------------------------------------------------------
| Restore registered Mongo sessions
|--------------------------------------------------------------------------
*/

async function restoreSessions() {
  try {
    const users =
      await listMongoUsers();

    console.log(
      `SCANTY XMD restoring ${users.length} MongoDB WhatsApp session(s).`
    );

    for (
      const user of
        users
    ) {
      try {
        const requestId =
          user.userId;

        if (!requestId) {
          continue;
        }

        if (
          sessions.has(
            requestId
          )
        ) {
          continue;
        }

        /*
         * Only restore sessions that actually have
         * registered credentials.
         */
        if (
          user?.creds &&
          user.creds.registered === false
        ) {
          console.log(
            `SCANTY XMD skipping unregistered session: ${requestId}`
          );

          continue;
        }

        const session = {
          requestId,

          mode:
            "registered",

          phoneNumber:
            user.phoneNumber ||
            null,

          status:
            "restoring",

          qr:
            null,

          pairingCode:
            null,

          pairingRequested:
            false,

          connected:
            false,

          closed:
            false,

          error:
            null,

          sock:
            null,

          auth:
            null,

          createdAt:
            Date.now()
        };

        sessions.set(
          requestId,
          session
        );

        try {
          await createSocket(
            session
          );

          console.log(
            `SCANTY XMD restored session: ${requestId}`
          );
        } catch (error) {
          session.status =
            "failed";

          session.error =
            error?.message ||
            "Session restore failed.";

          console.error(
            `Failed to restore session ${requestId}:`,
            error?.message || error
          );
        }
      } catch (error) {
        console.error(
          `MongoDB session restore error:`,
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
| Remove pairing session from memory
|--------------------------------------------------------------------------
*/

function removePairingSession(
  requestId
) {
  const session =
    sessions.get(
      requestId
    );

  if (!session) {
    return false;
  }

  try {
    if (
      session.sock
    ) {
      session.sock.end(
        new Error(
          "Pairing session removed."
        )
      );
    }
  } catch (error) {
    // Ignore socket close errors.
  }

  sessions.delete(
    requestId
  );

  return true;
}

/*
|--------------------------------------------------------------------------
| Get public sessions
|--------------------------------------------------------------------------
*/

function getSessions() {
  return Array.from(
    sessions.values()
  ).map(
    publicSessionStatus
  );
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
