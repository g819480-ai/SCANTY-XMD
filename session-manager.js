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

const sessions = new Map();

/*
|--------------------------------------------------------------------------
| Helpers
|--------------------------------------------------------------------------
*/

function formatPairingCode(code) {
  if (!code) {
    return null;
  }

  const clean = String(code)
    .replace(/[^A-Za-z0-9]/g, "")
    .toUpperCase();

  return (
    clean
      .match(/.{1,4}/g)
      ?.join(" ") ||
    clean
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
| Safe public status
|--------------------------------------------------------------------------
|
| Never return the Baileys socket, auth state,
| timers or other circular objects.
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
    requestId:
      session.requestId,

    mode:
      session.mode,

    status:
      session.status,

    phoneNumber:
      session.phoneNumber ||
      null,

    pairingCode:
      session.pairingCode ||
      null,

    qr:
      session.qr ||
      null,

    connected:
      Boolean(
        session.connected
      ),

    error:
      session.error ||
      null,

    createdAt:
      session.createdAt
  };
}

/*
|--------------------------------------------------------------------------
| Auto-view WhatsApp Status
|--------------------------------------------------------------------------
|
| View status automatically.
|
| NO status reaction.
| NO status posting.
| NO status uploading.
|
*/

async function autoViewStatus(
  sock,
  message
) {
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
      error?.message ||
        error
    );
  }
}

/*
|--------------------------------------------------------------------------
| Get LIVE WhatsApp Web version
|--------------------------------------------------------------------------
*/

async function getWhatsAppVersion() {
  if (
    typeof fetchLatestWaWebVersion !==
    "function"
  ) {
    throw new Error(
      "fetchLatestWaWebVersion is not available in this Baileys version."
    );
  }

  try {
    const result =
      await fetchLatestWaWebVersion();

    if (
      !result ||
      !Array.isArray(
        result.version
      ) ||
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
      "SCANTY XMD could not obtain live WhatsApp Web version:",
      error?.message ||
        error
    );

    /*
     * Do NOT silently use an old hardcoded version.
     * A stale WA version is one known cause of 405
     * device-linking rejection.
     */
    throw new Error(
      "Could not obtain the current WhatsApp Web version."
    );
  }
}

/*
|--------------------------------------------------------------------------
| Request pairing code
|--------------------------------------------------------------------------
*/

async function requestPairingCode(
  session
) {
  if (!session) {
    return;
  }

  if (
    session.mode !==
    "code"
  ) {
    return;
  }

  if (!session.phoneNumber) {
    session.status =
      "failed";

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

  session.pairingRequested =
    true;

  try {
    const phoneNumber =
      String(
        session.phoneNumber
      ).replace(
        /\D/g,
        ""
      );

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
     * Give the WhatsApp socket a moment
     * to finish initialization.
     */
    await new Promise(
      resolve =>
        setTimeout(
          resolve,
          3000
        )
    );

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
      formatPairingCode(
        code
      );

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
      `Pairing code error${
        statusCode
          ? ` (${statusCode})`
          : ""
      }:`,
      error?.message ||
        error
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

async function createSocket(
  session
) {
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

  /*
   * IMPORTANT:
   * Resolve the current WhatsApp Web
   * version directly from WhatsApp.
   */
  const waVersion =
    await getWhatsAppVersion();

  /*
   * IMPORTANT FOR PAIRING:
   *
   * Use a logical Chrome browser identity.
   * Do not use:
   *
   * ["Mac OS", "Chrome", "1.0.0"]
   *
   * for pairing.
   */
  const browser =
    Browsers.macOS(
      "Chrome"
    );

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
   | Save Mongo credentials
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
            error?.message ||
              error
          );
        }
      }
    );
  }

  /*
   |--------------------------------------------------------------------------
   | Incoming messages
   |--------------------------------------------------------------------------
   */

  sock.ev.on(
    "messages.upsert",
    async ({
      messages
    }) => {

      for (
        const message of
          messages ||
          []
      ) {

        try {

          await autoViewStatus(
            sock,
            message
          );

          await handleMessage(
            sock,
            message,
            session
          );

        } catch (error) {

          console.error(
            `Message handler error for ${session.requestId}:`,
            error?.message ||
              error
          );

        }
      }
    }
  );

  /*
   |--------------------------------------------------------------------------
   | Connection events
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
       * QR received
       */

      if (
        qr &&
        session.mode ===
          "qr"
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
       * Pairing mode
       */

      if (
        connection ===
          "connecting" &&
        session.mode ===
          "code" &&
        !session.pairingRequested &&
        !session.pairingCode &&
        !session.closed
      ) {

        void requestPairingCode(
          session
        );
      }

      /*
       * Successfully connected
       */

      if (
        connection ===
          "open"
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
            error?.message ||
              error
          );

        }

        /*
         * Send welcome only once.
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
            error?.message ||
              error
          );
        }
      }

      /*
       * Connection closed
       */

      if (
        connection ===
          "close"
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
         * Logged out
         */

        if (
          statusCode ===
            DisconnectReason.loggedOut ||
          Number(
            statusCode
          ) === 401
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
         * 405
         *
         * Do not reconnect endlessly.
         * The pairing attempt has failed.
         */

        if (
          Number(
            statusCode
          ) === 405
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
         * New pairing sessions should not
         * enter an endless reconnect loop.
         */

        if (
          session.mode ===
            "code" ||
          session.mode ===
            "qr"
        ) {

          session.status =
            "failed";

          session.error =
            lastDisconnect
              ?.error
              ?.message ||
            `WhatsApp connection closed (${
              statusCode ||
              "unknown"
            })`;

          return;
        }

        /*
         * Existing registered session:
         * reconnect.
         */

        if (
          session.mode ===
            "registered" &&
          session.auth?.state
            ?.creds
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
                  error?.message ||
                    error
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
          lastDisconnect
            ?.error
            ?.message ||
          `WhatsApp connection closed (${
            statusCode ||
            "unknown"
          })`;
      }
    }
  );

  /*
   |--------------------------------------------------------------------------
   | Pairing-code fallback trigger
   |--------------------------------------------------------------------------
   */

  if (
    session.mode ===
      "code"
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
          ).replace(
            /\D/g,
            ""
          )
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
      error?.message ||
        error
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

        /*
         * Do not restore explicitly
         * unregistered records.
         */

        if (
          user?.creds &&
          user.creds.registered ===
            false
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
            error?.message ||
              error
          );
        }

      } catch (error) {

        console.error(
          "MongoDB session restore error:",
          error?.message ||
            error
        );

      }
    }

  } catch (error) {

    console.error(
      "SCANTY XMD session restore error:",
      error?.message ||
        error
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

  } catch {
    // Ignore socket close errors.
  }

  sessions.delete(
    requestId
  );

  return true;
}

/*
|--------------------------------------------------------------------------
| Get all public sessions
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
