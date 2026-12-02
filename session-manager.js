"use strict";

const baileys = require("@whiskeysockets/baileys");
const makeWASocket = baileys.default;
const DisconnectReason = baileys.DisconnectReason;
const Browsers = baileys.Browsers;
const fetchLatestBaileysVersion =
  baileys.fetchLatestBaileysVersion;

const pino = require("pino");
const crypto = require("crypto");

const {
  useMongoAuthState,
  getMongoAuth,
  markWelcomeSent,
  listMongoUsers,
  WhatsAppAuth
} = require("./mongo-auth");

const { handleMessage } = require("./message-handler");

let sendWelcome = null;

try {
  const welcome = require("./welcome");

  if (typeof welcome === "function") {
    sendWelcome = welcome;
  } else if (
    typeof welcome.sendWelcome === "function"
  ) {
    sendWelcome = welcome.sendWelcome;
  }
} catch (error) {
  console.error(
    "SCANTY XMD welcome module could not be loaded:",
    error?.message || error
  );
}

const sessions = new Map();
const pairingRequests = new Map();

const logger = pino({
  level: process.env.LOG_LEVEL || "info"
});

const RECONNECT_DELAY = 5000;

const PAIRING_REQUEST_RETENTION =
  30 * 60 * 1000;

function normalizeNumber(number) {
  return String(number || "")
    .replace(/\D/g, "");
}

function createSessionId() {
  return `wa_${crypto.randomUUID()}`;
}

function safeError(error) {
  return error?.message || String(error);
}

function publicSessionStatus(session) {
  if (!session) {
    return null;
  }

  return {
    userId: session.userId,
    requestId: session.requestId,

    phoneNumber:
      session.phoneNumber || null,

    mode:
      session.mode || null,

    status:
      session.status || null,

    code:
      session.code || null,

    qr:
      session.qr || null,

    message:
      session.message || null,

    messageError:
      session.messageError || null,

    connected:
      Boolean(session.connected),

    ownerJid:
      session.ownerJid || null
  };
}

function updatePairingRequest(session) {
  if (!session?.requestId) {
    return;
  }

  const existing =
    pairingRequests.get(
      session.requestId
    ) || {};

  pairingRequests.set(
    session.requestId,
    {
      ...existing,

      requestId:
        session.requestId,

      userId:
        session.userId,

      status:
        session.status,

      mode:
        session.mode,

      phoneNumber:
        session.phoneNumber,

      code:
        session.code || null,

      qr:
        session.qr || null,

      message:
        session.message || null,

      messageError:
        session.messageError || null,

      updatedAt:
        Date.now()
    }
  );
}

function finishPairingRequest(requestId) {
  if (!requestId) {
    return;
  }

  const request =
    pairingRequests.get(
      requestId
    );

  if (!request) {
    return;
  }

  request.finishedAt =
    Date.now();

  if (
    request.status === "connected" ||
    request.status === "failed" ||
    request.status === "logged_out"
  ) {
    setTimeout(() => {
      pairingRequests.delete(
        requestId
      );
    }, PAIRING_REQUEST_RETENTION);
  }
}

async function getWhatsAppVersion() {
  if (
    typeof fetchLatestBaileysVersion !==
    "function"
  ) {
    return undefined;
  }

  try {
    const result =
      await fetchLatestBaileysVersion();

    if (
      Array.isArray(
        result?.version
      ) &&
      result.version.length === 3
    ) {
      return result.version;
    }

    throw new Error(
      "Unexpected Baileys version response."
    );
  } catch (error) {
    console.error(
      "WhatsApp Web version lookup failed; using Baileys default:",
      safeError(error)
    );

    return undefined;
  }
}

function isCurrentSocket(
  session,
  sock
) {
  return Boolean(
    session &&
    sock &&
    !session.closed &&
    session.sock === sock &&
    sessions.get(
      session.userId
    ) === session
  );
}

async function closeSocket(
  session,
  reason =
    "SCANTY XMD session closed."
) {
  if (
    !session ||
    session.closed
  ) {
    return;
  }

  session.closed =
    true;

  session.manualClose =
    true;

  session.connected =
    false;

  if (
    session.reconnectTimer
  ) {
    clearTimeout(
      session.reconnectTimer
    );

    session.reconnectTimer =
      null;
  }

  if (
    session.pairingTimer
  ) {
    clearTimeout(
      session.pairingTimer
    );

    session.pairingTimer =
      null;
  }

  try {
    session.sock?.end(
      new Error(reason)
    );
  } catch (error) {
    console.error(
      "SCANTY XMD socket close error:",
      safeError(error)
    );
  }
}

function scheduleReconnect(
  session
) {
  if (!session) {
    return;
  }

  if (
    session.closed ||
    session.manualClose ||
    session.reconnectTimer
  ) {
    return;
  }

  session.status =
    "reconnecting";

  session.connected =
    false;

  updatePairingRequest(
    session
  );

  session.reconnectTimer =
    setTimeout(
      async () => {
        session.reconnectTimer =
          null;

        if (
          session.closed ||
          session.manualClose
        ) {
          return;
        }

        try {
          await startSession(
            session
          );
        } catch (error) {
          console.error(
            `SCANTY XMD reconnect failed for ${session.userId}:`,
            safeError(error)
          );

          scheduleReconnect(
            session
          );
        }
      },
      RECONNECT_DELAY
    );
}

async function requestPairingCode(
  session,
  sock,
  normalizedPhoneNumber
) {
  if (
    !session ||
    !sock ||
    session.mode !== "code" ||
    session.auth?.state?.creds
      ?.registered !== false ||
    session.pairingCodeRequested ||
    session.closed ||
    session.sock !== sock ||
    sessions.get(
      session.userId
    ) !== session
  ) {
    return;
  }

  const phoneNumber =
    normalizeNumber(
      normalizedPhoneNumber ||
        session.phoneNumber
    );

  if (!phoneNumber) {
    session.status =
      "failed";

    session.message =
      "Phone number is required.";

    session.messageError =
      null;

    updatePairingRequest(
      session
    );

    finishPairingRequest(
      session.requestId
    );

    return;
  }

  session.phoneNumber =
    phoneNumber;

  /*
   * Prevent duplicate pairing
   * requests when connection.update
   * fires more than once.
   */
  session.pairingCodeRequested =
    true;

  try {
    console.log(
      `SCANTY XMD requesting WhatsApp pairing code for ${phoneNumber}`
    );

    /*
     * Baileys pairing code API.
     */
    const code =
      await sock.requestPairingCode(
        phoneNumber
      );

    if (
      !isCurrentSocket(
        session,
        sock
      )
    ) {
      return;
    }

    /*
     * WhatsApp pairing codes are
     * normally 8 characters.
     *
     * Keep the displayed version
     * grouped for readability.
     */
    const formattedCode =
      String(code)
        .replace(
          /\s+/g,
          ""
        )
        .replace(
          /(.{4})/g,
          "$1 "
        )
        .trim();

    session.code =
      formattedCode;

    session.status =
      "code";

    session.message =
      "Pairing code ready. Enter it in WhatsApp.";

    session.messageError =
      null;

    updatePairingRequest(
      session
    );

    console.log(
      `SCANTY XMD pairing code for ${phoneNumber}: ${formattedCode}`
    );
  } catch (error) {
    if (
      !isCurrentSocket(
        session,
        sock
      )
    ) {
      return;
    }

    session.status =
      "failed";

    session.message =
      "Could not generate pairing code. Please try again.";

    session.messageError =
      safeError(error);

    updatePairingRequest(
      session
    );

    finishPairingRequest(
      session.requestId
    );

    console.error(
      "SCANTY XMD pairing code error:",
      session.messageError
    );
  }
}

/*
 * STATUS VIEW + STATUS REACTION ONLY.
 *
 * This function:
 *   - views/read statuses
 *   - reacts to statuses
 *
 * This function does NOT:
 *   - create statuses
 *   - upload statuses
 *   - publish status text
 *   - publish status media
 *   - reply to status owners
 */
async function autoViewStatus(
  sock,
  message
) {
  if (
    !sock ||
    !message?.key
  ) {
    return;
  }

  /*
   * Automatically view/read status.
   */
  try {
    await sock.readMessages([
      message.key
    ]);

    console.log(
      "SCANTY XMD status viewed automatically."
    );
  } catch (error) {
    console.error(
      "SCANTY XMD status view failed:",
      safeError(error)
    );
  }

  /*
   * Automatically react.
   */
  try {
    const reactions = [
      "❤️",
      "😂",
      "😍",
      "🔥",
      "🥰",
      "💯"
    ];

    const reaction =
      reactions[
        Math.floor(
          Math.random() *
          reactions.length
        )
      ];

    await sock.sendMessage(
      message.key.remoteJid,
      {
        react: {
          text:
            reaction,

          key:
            message.key
        }
      }
    );

    console.log(
      `SCANTY XMD status reacted automatically with ${reaction}.`
    );
  } catch (error) {
    console.error(
      "SCANTY XMD status reaction failed:",
      safeError(error)
    );
  }
}

async function sendFirstWelcome(
  session,
  sock
) {
  if (
    !session ||
    !sock ||
    session.welcomeSent
  ) {
    return;
  }

  const jid =
    session.ownerJid ||
    sock.user?.id;

  if (!jid) {
    return;
  }

  if (
    typeof sendWelcome !==
    "function"
  ) {
    return;
  }

  try {
    const sent =
      await sendWelcome(
        sock,
        jid
      );

    if (sent) {
      session.welcomeSent =
        true;

      try {
        await markWelcomeSent(
          session.userId
        );
      } catch (error) {
        console.error(
          "SCANTY XMD welcome state save failed:",
          safeError(error)
        );
      }
    }
  } catch (error) {
    console.error(
      "SCANTY XMD welcome error:",
      safeError(error)
    );
  }
}

/*
 * IMPORTANT:
 * This function is async because
 * pairing-code generation is awaited.
 */
async function handleConnectionUpdate(
  session,
  sock,
  update
) {
  if (
    !isCurrentSocket(
      session,
      sock
    )
  ) {
    return;
  }

  const {
    connection,
    lastDisconnect,
    qr
  } = update || {};

  /*
   * QR MODE
   */
  if (
    qr &&
    session.mode === "qr"
  ) {
    session.qr =
      qr;

    session.status =
      "qr";

    session.message =
      "QR code ready. Scan using WhatsApp.";

    session.messageError =
      null;

    updatePairingRequest(
      session
    );
  }

  /*
   * PHONE PAIRING MODE
   *
   * Important fix:
   * request the code when the socket
   * is connecting OR when Baileys
   * supplies the QR update.
   *
   * This prevents pairing from depending
   * entirely on the QR event.
   */
  if (
    (qr ||
      connection === "connecting") &&
    session.mode === "code" &&
    session.auth?.state?.creds
      ?.registered === false &&
    !session.pairingCodeRequested
  ) {
    const normalizedPhoneNumber =
      normalizeNumber(
        session.phoneNumber
      );

    await requestPairingCode(
      session,
      sock,
      normalizedPhoneNumber
    );
  }

  /*
   * CONNECTED
   */
  if (
    connection === "open"
  ) {
    if (
      !isCurrentSocket(
        session,
        sock
      )
    ) {
      return;
    }

    session.connected =
      true;

    session.closed =
      false;

    session.manualClose =
      false;

    session.status =
      "connected";

    session.message =
      "WhatsApp connected successfully.";

    session.messageError =
      null;

    session.qr =
      null;

    session.code =
      null;

    session.pairingCodeRequested =
      false;

    if (
      session.pairingTimer
    ) {
      clearTimeout(
        session.pairingTimer
      );

      session.pairingTimer =
        null;
    }

    if (
      sock.user?.id
    ) {
      session.ownerJid =
        sock.user.id;
    }

    try {
      await WhatsAppAuth.updateOne(
        {
          userId:
            session.userId
        },
        {
          $set: {
            phoneNumber:
              session.phoneNumber ||
              normalizeNumber(
                sock.user?.id
                  ?.split(":")[0]
              ),

            ownerJid:
              session.ownerJid
          }
        }
      );
    } catch (error) {
      console.error(
        "SCANTY XMD MongoDB owner update failed:",
        safeError(error)
      );
    }

    updatePairingRequest(
      session
    );

    console.log(
      `SCANTY XMD connected to WhatsApp: ${session.userId}`
    );

    await sendFirstWelcome(
      session,
      sock
    );

    return;
  }

  /*
   * CONNECTION CLOSED
   */
  if (
    connection === "close"
  ) {
    session.connected =
      false;

    let statusCode =
      null;

    try {
      statusCode =
        lastDisconnect
          ?.error
          ?.output
          ?.statusCode ||
        lastDisconnect
          ?.error
          ?.statusCode ||
        null;
    } catch (_) {
      statusCode =
        null;
    }

    const loggedOut =
      statusCode ===
        DisconnectReason.loggedOut ||
      statusCode === 401;

    const badSession =
      statusCode ===
      DisconnectReason.badSession;

    const restartRequired =
      statusCode ===
      DisconnectReason.restartRequired;

    console.error(
      `SCANTY XMD WhatsApp connection closed for ${session.userId}. Status: ${
        statusCode ||
        "unknown"
      }`
    );

    if (
      session.sock === sock
    ) {
      session.sock =
        null;
    }

    /*
     * Do not delete MongoDB auth.
     */
    if (
      loggedOut ||
      badSession
    ) {
      session.status =
        "logged_out";

      session.message =
        loggedOut
          ? "WhatsApp session logged out."
          : "WhatsApp session is invalid.";

      session.messageError =
        null;

      updatePairingRequest(
        session
      );

      finishPairingRequest(
        session.requestId
      );

      return;
    }

    if (
      restartRequired
    ) {
      session.status =
        "reconnecting";

      session.message =
        "Restarting WhatsApp connection...";

      updatePairingRequest(
        session
      );

      scheduleReconnect(
        session
      );

      return;
    }

    if (
      !session.manualClose &&
      !session.closed
    ) {
      session.status =
        "reconnecting";

      session.message =
        "WhatsApp connection lost. Reconnecting...";

      updatePairingRequest(
        session
      );

      scheduleReconnect(
        session
      );
    }
  }
}

async function startSession(
  session
) {
  if (!session) {
    throw new Error(
      "Session is required."
    );
  }

  if (
    session.sock &&
    !session.closed
  ) {
    return session;
  }

  session.closed =
    false;

  session.manualClose =
    false;

  session.connected =
    false;

  session.status =
    "connecting";

  session.message =
    "Connecting to WhatsApp...";

  session.messageError =
    null;

  /*
   * A new socket allows a new
   * pairing-code request.
   */
  session.pairingCodeRequested =
    false;

  session.code =
    null;

  session.qr =
    null;

  updatePairingRequest(
    session
  );

  const auth =
    await useMongoAuthState(
      session.userId
    );

  session.auth =
    auth;

  let version;

  try {
    version =
      await getWhatsAppVersion();
  } catch (error) {
    console.error(
      "SCANTY XMD version lookup error:",
      safeError(error)
    );
  }

  const socketConfig = {
    auth:
      auth.state,

    logger,

    browser:
      Browsers.macOS(
        "Desktop"
      ),

    markOnlineOnConnect:
      false,

    syncFullHistory:
      false,

    connectTimeoutMs:
      60000,

    defaultQueryTimeoutMs:
      60000,

    generateHighQualityLinkPreview:
      false,

    getMessage:
      async () =>
        undefined
  };

  if (version) {
    socketConfig.version =
      version;

    console.log(
      `SCANTY XMD using Baileys WhatsApp version: ${version.join(
        "."
      )}`
    );
  }

  const sock =
    makeWASocket(
      socketConfig
    );

  session.sock =
    sock;

  /*
   * Connection events.
   */
  sock.ev.on(
    "connection.update",
    async update => {
      try {
        await handleConnectionUpdate(
          session,
          sock,
          update
        );
      } catch (error) {
        console.error(
          `SCANTY XMD connection.update handler error for ${session.userId}:`,
          safeError(error)
        );
      }
    }
  );

  /*
   * MongoDB credential persistence.
   */
  sock.ev.on(
    "creds.update",
    async () => {
      try {
        if (
          typeof auth.saveCreds ===
          "function"
        ) {
          await auth.saveCreds();
        }
      } catch (error) {
        console.error(
          `SCANTY XMD credentials save failed for ${session.userId}:`,
          safeError(error)
        );
      }
    }
  );

  /*
   * Incoming messages.
   */
  sock.ev.on(
    "messages.upsert",
    async event => {
      if (
        !isCurrentSocket(
          session,
          sock
        )
      ) {
        return;
      }

      const messages =
        event?.messages ||
        [];

      for (
        const message of messages
      ) {
        try {
          /*
           * STATUS:
           * view + react ONLY.
           *
           * No status creation.
           * No status upload.
           * No status reply.
           */
          if (
            message?.key
              ?.remoteJid ===
            "status@broadcast"
          ) {
            await autoViewStatus(
              sock,
              message
            );

            continue;
          }

          /*
           * Normal bot messages.
           */
          await handleMessage(
            sock,
            message,
            session
          );
        } catch (error) {
          console.error(
            `SCANTY XMD message handler error for ${session.userId}:`,
            safeError(error)
          );
        }
      }
    }
  );

  sessions.set(
    session.userId,
    session
  );

  return session;
}

/*
 * Start a new pairing session.
 *
 * pairing-server.js calls this function.
 */
async function startPairingSession(
  options = {}
) {
  const session =
    await createSession(
      options
    );

  const status =
    publicSessionStatus(
      session
    );

  return {
    ...status,

    pairingCode:
      status?.code ||
      null,

    error:
      status?.messageError ||
      null
  };
}

async function createSession(
  options = {}
) {
  const requestId =
    options.requestId ||
    createSessionId();

  const userId =
    options.userId ||
    requestId;

  const mode =
    options.mode === "qr"
      ? "qr"
      : "code";

  const phoneNumber =
    normalizeNumber(
      options.phoneNumber ||
        ""
    );

  const session = {
    userId,

    requestId,

    phoneNumber,

    mode,

    sock:
      null,

    auth:
      null,

    ownerJid:
      options.ownerJid ||
      null,

    status:
      "created",

    message:
      "Preparing WhatsApp connection...",

    messageError:
      null,

    code:
      null,

    qr:
      null,

    connected:
      false,

    closed:
      false,

    manualClose:
      false,

    pairingCodeRequested:
      false,

    pairingTimer:
      null,

    reconnectTimer:
      null,

    welcomeSent:
      Boolean(
        options.welcomeSent
      )
  };

  sessions.set(
    userId,
    session
  );

  pairingRequests.set(
    requestId,
    {
      requestId,

      userId,

      status:
        session.status,

      mode,

      phoneNumber,

      code:
        null,

      qr:
        null,

      message:
        session.message,

      messageError:
        null,

      updatedAt:
        Date.now()
    }
  );

  try {
    await startSession(
      session
    );

    updatePairingRequest(
      session
    );

    return session;
  } catch (error) {
    session.status =
      "failed";

    session.message =
      "Could not start WhatsApp session.";

    session.messageError =
      safeError(error);

    updatePairingRequest(
      session
    );

    finishPairingRequest(
      requestId
    );

    console.error(
      `SCANTY XMD session creation failed for ${userId}:`,
      safeError(error)
    );

    throw error;
  }
}

async function restoreSession(
  userId
) {
  if (!userId) {
    return null;
  }

  if (
    sessions.has(
      userId
    )
  ) {
    return sessions.get(
      userId
    );
  }

  let mongoAuth;

  try {
    mongoAuth =
      await getMongoAuth(
        userId
      );
  } catch (error) {
    console.error(
      `SCANTY XMD could not load MongoDB auth for ${userId}:`,
      safeError(error)
    );

    return null;
  }

  if (!mongoAuth) {
    return null;
  }

  const session = {
    userId,

    requestId:
      userId,

    phoneNumber:
      normalizeNumber(
        mongoAuth.phoneNumber ||
          ""
      ),

    mode:
      "code",

    sock:
      null,

    auth:
      null,

    ownerJid:
      mongoAuth.ownerJid ||
      null,

    status:
      "restoring",

    message:
      "Restoring WhatsApp session...",

    messageError:
      null,

    code:
      null,

    qr:
      null,

    connected:
      false,

    closed:
      false,

    manualClose:
      false,

    pairingCodeRequested:
      false,

    pairingTimer:
      null,

    reconnectTimer:
      null,

    welcomeSent:
      Boolean(
        mongoAuth.welcomeSent
      )
  };

  sessions.set(
    userId,
    session
  );

  pairingRequests.set(
    session.requestId,
    {
      requestId:
        session.requestId,

      userId,

      status:
        session.status,

      mode:
        session.mode,

      phoneNumber:
        session.phoneNumber,

      code:
        null,

      qr:
        null,

      message:
        session.message,

      messageError:
        null,

      updatedAt:
        Date.now()
    }
  );

  try {
    await startSession(
      session
    );

    console.log(
      `SCANTY XMD restored MongoDB session: ${userId}`
    );

    return session;
  } catch (error) {
    session.status =
      "failed";

    session.message =
      "Could not restore WhatsApp session.";

    session.messageError =
      safeError(error);

    updatePairingRequest(
      session
    );

    console.error(
      `SCANTY XMD restore failed for ${userId}:`,
      safeError(error)
    );

    return session;
  }
}

async function restoreAllSessions() {
  let users = [];

  try {
    users =
      await listMongoUsers();
  } catch (error) {
    console.error(
      "SCANTY XMD could not list MongoDB users:",
      safeError(error)
    );

    return [];
  }

  console.log(
    `SCANTY XMD restoring ${users.length} MongoDB WhatsApp session(s).`
  );

  const restored =
    [];

  for (
    const user of users
  ) {
    const userId =
      user?.userId ||
      user?.id;

    if (!userId) {
      continue;
    }

    try {
      const session =
        await restoreSession(
          userId
        );

      if (session) {
        restored.push(
          session
        );
      }
    } catch (error) {
      console.error(
        `SCANTY XMD failed restoring ${userId}:`,
        safeError(error)
      );
    }
  }

  return restored;
}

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

  await closeSocket(
    session,
    "SCANTY XMD session stopped."
  );

  sessions.delete(
    userId
  );

  if (
    session.requestId
  ) {
    session.status =
      "logged_out";

    updatePairingRequest(
      session
    );

    finishPairingRequest(
      session.requestId
    );
  }

  return true;
}

async function logoutUserSession(
  userId
) {
  const session =
    sessions.get(
      userId
    );

  if (!session) {
    return false;
  }

  session.manualClose =
    true;

  session.closed =
    true;

  session.connected =
    false;

  session.status =
    "logged_out";

  try {
    if (
      session.sock
    ) {
      await session.sock.logout();
    }
  } catch (error) {
    console.error(
      `SCANTY XMD logout error for ${userId}:`,
      safeError(error)
    );
  }

  /*
   * MongoDB auth is deliberately
   * not deleted here.
   */
  updatePairingRequest(
    session
  );

  finishPairingRequest(
    session.requestId
  );

  return true;
}

function getSession(
  userId
) {
  return (
    sessions.get(
      userId
    ) || null
  );
}

function getSessionStatus(
  userId
) {
  return publicSessionStatus(
    sessions.get(
      userId
    )
  );
}

function getPairingStatus(
  requestId
) {
  const request =
    pairingRequests.get(
      requestId
    );

  if (!request) {
    return null;
  }

  return {
    requestId:
      request.requestId,

    userId:
      request.userId,

    status:
      request.status,

    mode:
      request.mode,

    phoneNumber:
      request.phoneNumber,

    code:
      request.code,

    qr:
      request.qr,

    message:
      request.message,

    messageError:
      request.messageError,

    updatedAt:
      request.updatedAt,

    finishedAt:
      request.finishedAt ||
      null
  };
}

function getAllSessions() {
  return Array.from(
    sessions.values()
  ).map(
    publicSessionStatus
  );
}

function getAllPairingRequests() {
  return Array.from(
    pairingRequests.values()
  );
}

module.exports = {
  sessions,
  pairingRequests,

  createSession,
  startPairingSession,
  startSession,

  restoreSession,
  restoreAllSessions,

  /*
   * index.js compatibility.
   */
  restoreSessions:
    restoreAllSessions,

  getSession,
  getSessionStatus,
  getPairingStatus,

  getAllSessions,
  getAllPairingRequests,

  stopUserSession,
  logoutUserSession,

  closeSocket,
  scheduleReconnect,
  requestPairingCode,

  publicSessionStatus,
  normalizeNumber
};
