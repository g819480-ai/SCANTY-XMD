"use strict";

const baileys = require("@whiskeysockets/baileys");

const makeWASocket = baileys.default;
const DisconnectReason = baileys.DisconnectReason;
const Browsers = baileys.Browsers;
const makeCacheableSignalKeyStore =
  baileys.makeCacheableSignalKeyStore;
const fetchLatestWaWebVersion =
  baileys.fetchLatestWaWebVersion;

const pino = require("pino");

const {
  useMongoAuthState,
  getMongoAuth,
  markWelcomeSent,
  listMongoUsers
} = require("./mongo-auth");

const { sendWelcome } = require("./welcome");
const { handleMessage } = require("./message-handler");

const logger = pino({
  level: process.env.LOG_LEVEL || "silent"
});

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

  return (
    clean
      .match(/.{1,4}/g)
      ?.join(" ") || clean
  );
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
| Public status
|--------------------------------------------------------------------------
|
| IMPORTANT:
| Never expose the Baileys socket/auth/timers through Express.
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
    userId: session.userId || session.requestId,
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
| Automatic WhatsApp status viewing
|--------------------------------------------------------------------------
|
| Status is viewed.
|
| NO status reactions.
| NO status posting.
| NO status uploading.
|
*/

async function autoViewStatus(sock, message) {
  try {
    const key = message?.key;

    if (!key) {
      return false;
    }

    if (
      key.remoteJid !== "status@broadcast"
    ) {
      return false;
    }

    if (!key.id) {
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
      "SCANTY XMD auto-view status error:",
      error?.message || error
    );

    return false;
  }
}

/*
|--------------------------------------------------------------------------
| Current WhatsApp Web version
|--------------------------------------------------------------------------
*/

async function getWhatsAppVersion() {
  if (
    typeof fetchLatestWaWebVersion !== "function"
  ) {
    throw new Error(
      "fetchLatestWaWebVersion is unavailable in this Baileys version."
    );
  }

  try {
    const result =
      await fetchLatestWaWebVersion();

    if (
      !result ||
      !Array.isArray(result.version) ||
      result.version.length !== 3
    ) {
      throw new Error(
        "WhatsApp Web version was not returned."
      );
    }

    console.log(
      `SCANTY XMD live WhatsApp Web version: ${result.version.join(".")}`
    );

    return result.version;
  } catch (error) {
    console.error(
      "SCANTY XMD WhatsApp Web version lookup failed:",
      error?.message || error
    );

    throw new Error(
      "Could not obtain the current WhatsApp Web version."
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

    const delay = Math.max(
      0,
      Number(
        process.env.PAIRING_CODE_DELAY || 3000
      )
    );

    console.log(
      `Requesting WhatsApp pairing code for ${phoneNumber}`
    );

    await new Promise(resolve =>
      setTimeout(resolve, delay)
    );

    if (
      session.closed ||
      !session.sock ||
      session.connected
    ) {
      session.pairingRequested = false;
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

    session.status = "code";
    session.error = null;

    console.log(
      `SCANTY XMD pairing code for ${phoneNumber}: ${session.pairingCode}`
    );
  } catch (error) {
    session.pairingRequested = false;
    session.status = "failed";

    session.error =
      error?.message ||
      "Could not generate pairing code.";

    console.error(
      "SCANTY XMD pairing code error:",
      error?.message || error
    );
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
      session.userId || session.requestId
    );

  session.auth = auth;

  const waVersion =
    await getWhatsAppVersion();

  /*
   * Use Baileys' official browser helper.
   */
  const browser =
    Browsers.macOS("Chrome");

  const sock =
    makeWASocket({
      auth: {
        creds:
          auth.state.creds,

        keys:
          auth.state.keys
      },

      version:
        waVersion,

      browser,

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
    });

  session.sock =
    sock;

  session.status =
    "connecting";

  session.connected =
    false;

  session.closed =
    false;

  /*
   * Save credentials and Signal keys
   * into MongoDB.
   */

  if (
    typeof auth.saveCreds === "function"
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
           * Status messages are handled separately.
           * They must NOT enter handleMessage().
           */

          if (
            message?.key?.remoteJid ===
            "status@broadcast"
          ) {
            await autoViewStatus(
              sock,
              message
            );

            continue;
          }

          /*
           * Ignore newsletters completely.
           */

          if (
            message?.key?.remoteJid?.endsWith(
              "@newsletter"
            )
          ) {
            continue;
          }

          await handleMessage(
            sock,
            message,
            session
          );
        } catch (error) {
          console.error(
            `SCANTY XMD message handler error for ${session.requestId}:`,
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
       * QR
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
       * Pairing code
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
       * Connected
       */

      if (
        connection === "open"
      ) {
        session.connected = true;
        session.closed = false;
        session.status = "connected";
        session.error = null;
        session.qr = null;

        /*
         * Save the actual WhatsApp account JID.
         */

        session.ownerJid =
          sock.user?.id ||
          session.ownerJid ||
          null;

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
         * Welcome only once.
         */

        try {
          const authRecord =
            await getMongoAuth(
              session.userId ||
              session.requestId
            );

          if (
            authRecord &&
            !authRecord.welcomeSent &&
            session.ownerJid
          ) {
            const sent =
              await sendWelcome(
                sock,
                session.ownerJid
              );

            if (sent) {
              await markWelcomeSent(
                session.userId ||
                session.requestId
              );
            }
          }
        } catch (error) {
          console.error(
            "Welcome message error:",
            error?.message || error
          );
        }
      }

      /*
       * Closed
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
          Number(statusCode) ===
            Number(DisconnectReason.loggedOut) ||
          Number(statusCode) === 401
        ) {
          session.status =
            "logged_out";

          session.error =
            "WhatsApp logged out.";

          return;
        }

        /*
         * 405.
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
         * Fresh pairing sessions do not
         * reconnect endlessly.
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
         * Existing registered session:
         * reconnect.
         */

        if (
          session.mode === "registered" &&
          session.auth?.state?.creds?.registered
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
   * Pairing fallback.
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

    /*
     * Keep one stable MongoDB identity.
     */
    userId:
      requestId,

    mode,

    phoneNumber:
      mode === "code"
        ? String(phoneNumber)
            .replace(/\D/g, "")
        : null,

    ownerJid:
      null,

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
| Pairing status
|--------------------------------------------------------------------------
*/

function getPairingStatus(
  requestId
) {
  return publicSessionStatus(
    getSession(requestId)
  );
}

/*
|--------------------------------------------------------------------------
| Restore MongoDB sessions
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

          userId:
            requestId,

          mode:
            "registered",

          phoneNumber:
            user.phoneNumber ||
            null,

          ownerJid:
            user.ownerJid ||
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
          "MongoDB session restore error:",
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
| Remove in-memory pairing session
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
    if (session.sock) {
      session.closed =
        true;

      session.sock.end(
        new Error(
          "Pairing session removed."
        )
      );
    }
  } catch {}

  sessions.delete(
    requestId
  );

  return true;
}

/*
|--------------------------------------------------------------------------
| Public sessions
|--------------------------------------------------------------------------
*/

function getSessions() {
  return Array
    .from(
      sessions.values()
    )
    .map(
      publicSessionStatus
    );
}

/*
|--------------------------------------------------------------------------
| Internal sessions
|--------------------------------------------------------------------------
*/

function getAllSessions() {
  return Array.from(
    sessions.values()
  );
}

/*
|--------------------------------------------------------------------------
| Stop one session
|--------------------------------------------------------------------------
*/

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

  session.closed =
    true;

  try {
    if (session.sock) {
      try {
        session.sock.end(
          new Error(
            "SCANTY XMD shutting down."
          )
        );
      } catch {}
    }
  } finally {
    sessions.delete(
      userId
    );
  }

  return true;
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
  getAllSessions,
  stopUserSession,
  createSocket,
  autoViewStatus,
  requestPairingCode,
  sessions
};
