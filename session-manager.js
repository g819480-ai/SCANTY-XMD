const {
  default: makeWASocket,
  fetchLatestBaileysVersion,
  DisconnectReason
} = require("@whiskeysockets/baileys");

const pino = require("pino");

const {
  useMongoAuthState,
  deleteMongoAuth
} = require("./mongo-auth");

const {
  handleMessage
} = require("./message-handler");

const sessions = new Map();

const logger = pino({
  level: "silent"
});

const BOT_NAME =
  process.env.BOT_NAME || "SCANTY XMD";

/*
|--------------------------------------------------------------------------
| CLEAN PHONE NUMBER
|--------------------------------------------------------------------------
*/

function cleanPhoneNumber(phone) {
  return String(phone || "")
    .replace(/\D/g, "");
}

/*
|--------------------------------------------------------------------------
| CREATE USER ID
|--------------------------------------------------------------------------
*/

function createUserId(phoneNumber) {
  return `wa_${cleanPhoneNumber(phoneNumber)}`;
}

/*
|--------------------------------------------------------------------------
| GET SESSION
|--------------------------------------------------------------------------
*/

function getSession(userId) {
  return sessions.get(userId);
}

/*
|--------------------------------------------------------------------------
| GET SESSION STATUS
|--------------------------------------------------------------------------
*/

function getSessionStatus(userId) {
  const session =
    sessions.get(userId);

  if (!session) {
    return {
      userId,
      connected: false,
      status: "offline",
      pairingCode: null
    };
  }

  return {
    userId,
    connected:
      session.status === "connected",
    status:
      session.status,
    pairingCode:
      session.pairingCode || null
  };
}

/*
|--------------------------------------------------------------------------
| START USER SESSION
|--------------------------------------------------------------------------
*/

async function startUserSession(
  userId,
  phoneNumber
) {
  userId =
    String(userId);

  phoneNumber =
    cleanPhoneNumber(phoneNumber);

  /*
  |--------------------------------------------------------------------------
  | EXISTING ACTIVE SESSION
  |--------------------------------------------------------------------------
  */

  const existing =
    sessions.get(userId);

  if (existing) {

    return existing;

  }

  console.log(
    `[${userId}] Starting WhatsApp session`
  );

  /*
  |--------------------------------------------------------------------------
  | MONGODB AUTH
  |--------------------------------------------------------------------------
  */

  const {
    state,
    saveCreds
  } =
    await useMongoAuthState(
      userId
    );

  /*
  |--------------------------------------------------------------------------
  | BAILEYS VERSION
  |--------------------------------------------------------------------------
  */

  const {
    version
  } =
    await fetchLatestBaileysVersion();

  /*
  |--------------------------------------------------------------------------
  | SOCKET
  |--------------------------------------------------------------------------
  */

  const sock =
    makeWASocket({
      version,

      auth: state,

      logger,

      printQRInTerminal:
        false,

      browser: [
        BOT_NAME,
        "Chrome",
        "1.0.0"
      ],

      markOnlineOnConnect:
        false,

      syncFullHistory:
        false
    });

  const session = {
    userId,

    phoneNumber,

    sock,

    status:
      state.creds.registered
        ? "connecting"
        : "pairing",

    pairingCode:
      null,

    createdAt:
      Date.now()
  };

  sessions.set(
    userId,
    session
  );

  /*
  |--------------------------------------------------------------------------
  | SAVE CREDENTIAL UPDATES
  |--------------------------------------------------------------------------
  */

  sock.ev.on(
    "creds.update",
    async () => {

      try {

        await saveCreds();

      } catch (error) {

        console.error(
          `[${userId}] Failed to save credentials:`,
          error.message
        );

      }

    }
  );

  /*
  |--------------------------------------------------------------------------
  | CONNECTION UPDATE
  |--------------------------------------------------------------------------
  */

  sock.ev.on(
    "connection.update",
    async (update) => {

      const {
        connection,
        lastDisconnect
      } = update;

      /*
      |--------------------------------------------------------------------------
      | CONNECTED
      |--------------------------------------------------------------------------
      */

      if (
        connection === "open"
      ) {

        session.status =
          "connected";

        session.pairingCode =
          null;

        console.log(
          `[${userId}] WhatsApp connected`
        );

        /*
        |--------------------------------------------------------------------------
        | WELCOME MESSAGE
        |--------------------------------------------------------------------------
        */

        try {

          const jid =
            sock.user?.id;

          if (jid) {

            const {
              sendWelcome
            } =
              require("./welcome");

            await sendWelcome(
              sock,
              jid
            );

          }

        } catch (error) {

          console.error(
            `[${userId}] Welcome message failed:`,
            error.message
          );

        }

        return;

      }

      /*
      |--------------------------------------------------------------------------
      | CONNECTION CLOSED
      |--------------------------------------------------------------------------
      */

      if (
        connection === "close"
      ) {

        session.status =
          "disconnected";

        session.pairingCode =
          null;

        sessions.delete(
          userId
        );

        const statusCode =
          lastDisconnect
            ?.error
            ?.output
            ?.statusCode;

        console.log(
          `[${userId}] Connection closed:`,
          statusCode || "unknown"
        );

        /*
        |--------------------------------------------------------------------------
        | LOGGED OUT
        |--------------------------------------------------------------------------
        */

        if (
          statusCode ===
          DisconnectReason.loggedOut
        ) {

          console.log(
            `[${userId}] WhatsApp logged out`
          );

          try {

            await deleteMongoAuth(
              userId
            );

          } catch (error) {

            console.error(
              `[${userId}] Failed deleting auth:`,
              error.message
            );

          }

          return;

        }

        /*
        |--------------------------------------------------------------------------
        | RECONNECT
        |--------------------------------------------------------------------------
        */

        console.log(
          `[${userId}] Reconnecting in 5 seconds...`
        );

        setTimeout(
          () => {

            startUserSession(
              userId,
              phoneNumber
            ).catch(
              error => {

                console.error(
                  `[${userId}] Reconnect failed:`,
                  error.message
                );

              }
            );

          },
          5000
        );

      }

    }
  );

  /*
  |--------------------------------------------------------------------------
  | MESSAGE EVENTS
  |--------------------------------------------------------------------------
  */

  sock.ev.on(
    "messages.upsert",
    async ({
      messages
    }) => {

      for (
        const msg
        of messages
      ) {

        try {

          await handleMessage(
            session,
            msg
          );

        } catch (error) {

          console.error(
            `[${userId}] Message handler error:`,
            error.message
          );

        }

      }

    }
  );

  /*
  |--------------------------------------------------------------------------
  | PAIRING CODE
  |--------------------------------------------------------------------------
  */

  if (
    !state.creds.registered &&
    phoneNumber
  ) {

    session.status =
      "pairing";

    setTimeout(
      async () => {

        try {

          /*
          | WhatsApp pairing codes
          | should only be requested
          | when the account is not
          | already registered.
          */

          if (
            sock.authState
              ?.creds
              ?.registered
          ) {

            return;

          }

          const code =
            await sock.requestPairingCode(
              phoneNumber
            );

          session.pairingCode =
            code;

          session.status =
            "pairing";

          console.log(
            `[${userId}] Pairing code: ${code}`
          );

        } catch (error) {

          console.error(
            `[${userId}] Pairing code error:`,
            error.message
          );

          session.status =
            "disconnected";

        }

      },
      Number(
        process.env.PAIRING_CODE_DELAY ||
        3000
      )
    );

  }

  return session;
}

/*
|--------------------------------------------------------------------------
| STOP SESSION
|--------------------------------------------------------------------------
*/

async function stopUserSession(
  userId,
  deleteAuth = false
) {

  const session =
    sessions.get(
      userId
    );

  if (!session) {
    return false;
  }

  try {

    session.sock.end(
      undefined
    );

  } catch (_) {}

  sessions.delete(
    userId
  );

  if (
    deleteAuth
  ) {

    await deleteMongoAuth(
      userId
    );

  }

  return true;
}

/*
|--------------------------------------------------------------------------
| RESTORE SESSIONS
|--------------------------------------------------------------------------
|
| We restore users from MongoDB rather than
| reading a local sessions directory.
|
|--------------------------------------------------------------------------
*/

async function restoreSessions() {

  const {
    WhatsAppAuth
  } = require("./mongo-auth");

  /*
  | This requires the model to be exported.
  | The next small adjustment to mongo-auth.js
  | will expose it.
  */

  const users =
    await WhatsAppAuth.find({})
      .select("userId")
      .lean();

  for (
    const user
    of users
  ) {

    try {

      await startUserSession(
        user.userId,
        user.userId.replace(
          /^wa_/,
          ""
        )
      );

    } catch (error) {

      console.error(
        `[${user.userId}] Restore failed:`,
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
  restoreSessions
};
