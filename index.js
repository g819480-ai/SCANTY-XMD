require("dotenv").config();

const express = require("express");
const mongoose = require("mongoose");
const pino = require("pino");
const {
  default: makeWASocket,
  DisconnectReason,
  fetchLatestBaileysVersion,
  useMultiFileAuthState
} = require("@whiskeysockets/baileys");

const app = express();
app.use(express.json());

const PORT = process.env.PORT || 3000;
const PREFIX = process.env.PREFIX || ".";
const BOT_NAME = process.env.BOT_NAME || "SCANTY XMD";

const logger = pino({
  level: "silent"
});

/*
|--------------------------------------------------------------------------
| USER SESSION MODEL
|--------------------------------------------------------------------------
*/

const userSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      unique: true,
      index: true
    },

    phoneNumber: {
      type: String,
      default: ""
    },

    status: {
      type: String,
      enum: [
        "starting",
        "pairing",
        "connected",
        "disconnected",
        "logged_out"
      ],
      default: "starting"
    },

    settings: {
      prefix: {
        type: String,
        default: "."
      },

      botName: {
        type: String,
        default: "SCANTY XMD"
      }
    }
  },
  {
    timestamps: true
  }
);

const User = mongoose.model("User", userSchema);

/*
|--------------------------------------------------------------------------
| ACTIVE SESSIONS
|--------------------------------------------------------------------------
|
| ONE Node.js process
| MANY WhatsApp sessions
|
*/

const sessions = new Map();

/*
|--------------------------------------------------------------------------
| MONGODB
|--------------------------------------------------------------------------
*/

async function connectMongo() {
  if (!process.env.MONGODB_URI) {
    throw new Error("MONGODB_URI is missing");
  }

  await mongoose.connect(process.env.MONGODB_URI, {
    dbName: process.env.MONGODB_DB || "SCANTY_XMD"
  });

  console.log("MongoDB connected");
}

/*
|--------------------------------------------------------------------------
| USER ID
|--------------------------------------------------------------------------
*/

function normalizeUserId(value) {
  return String(value || "")
    .replace(/[^a-zA-Z0-9_-]/g, "")
    .slice(0, 80);
}

/*
|--------------------------------------------------------------------------
| SESSION DIRECTORY
|--------------------------------------------------------------------------
|
| Temporary/local auth directory.
|
| The next stage will replace this with MongoDB-backed Baileys auth
| so credentials survive Enzonic restarts.
|
*/

function sessionPath(userId) {
  return `./sessions/${userId}`;
}

/*
|--------------------------------------------------------------------------
| START USER SESSION
|--------------------------------------------------------------------------
*/

async function startUserSession(userId, phoneNumber = "") {
  userId = normalizeUserId(userId);

  if (!userId) {
    throw new Error("Invalid userId");
  }

  if (sessions.has(userId)) {
    return sessions.get(userId);
  }

  await User.findOneAndUpdate(
    { userId },
    {
      $set: {
        phoneNumber,
        status: "starting"
      }
    },
    {
      upsert: true,
      new: true
    }
  );

  const { state, saveCreds } =
    await useMultiFileAuthState(sessionPath(userId));

  const { version } = await fetchLatestBaileysVersion();

  const sock = makeWASocket({
    version,
    auth: state,
    logger,
    printQRInTerminal: false,
    browser: [
      BOT_NAME,
      "Chrome",
      "1.0.0"
    ],
    generateHighQualityLinkPreview: false,
    markOnlineOnConnect: false
  });

  const session = {
    userId,
    phoneNumber,
    sock,
    pairingCode: null,
    startedAt: Date.now()
  };

  sessions.set(userId, session);

  await User.updateOne(
    { userId },
    {
      $set: {
        status: state.creds.registered
          ? "starting"
          : "pairing"
      }
    }
  );

  /*
  |--------------------------------------------------------------------------
  | SAVE CREDENTIALS
  |--------------------------------------------------------------------------
  */

  sock.ev.on("creds.update", saveCreds);

  /*
  |--------------------------------------------------------------------------
  | CONNECTION EVENTS
  |--------------------------------------------------------------------------
  */

  sock.ev.on("connection.update", async (update) => {
    const {
      connection,
      lastDisconnect
    } = update;

    if (connection === "open") {
      console.log(`[${userId}] WhatsApp connected`);

      await User.updateOne(
        { userId },
        {
          $set: {
            status: "connected"
          }
        }
      );

      session.pairingCode = null;
    }

    if (connection === "close") {
      sessions.delete(userId);

      const statusCode =
        lastDisconnect?.error?.output?.statusCode;

      console.log(
        `[${userId}] WhatsApp disconnected`,
        statusCode || ""
      );

      if (statusCode === DisconnectReason.loggedOut) {
        await User.updateOne(
          { userId },
          {
            $set: {
              status: "logged_out"
            }
          }
        );

        return;
      }

      await User.updateOne(
        { userId },
        {
          $set: {
            status: "disconnected"
          }
        }
      );

      /*
      |--------------------------------------------------------------------------
      | AUTOMATIC RECONNECT
      |--------------------------------------------------------------------------
      */

      setTimeout(() => {
        startUserSession(userId, phoneNumber)
          .catch((err) => {
            console.error(
              `[${userId}] reconnect failed:`,
              err.message
            );
          });
      }, 5000);
    }
  });

  /*
  |--------------------------------------------------------------------------
  | MESSAGE HANDLER
  |--------------------------------------------------------------------------
  */

  sock.ev.on("messages.upsert", async ({ messages }) => {
    for (const msg of messages) {
      try {
        await handleMessage(session, msg);
      } catch (error) {
        console.error(
          `[${userId}] message error:`,
          error.message
        );
      }
    }
  });

  /*
  |--------------------------------------------------------------------------
  | PAIRING CODE
  |--------------------------------------------------------------------------
  */

  if (
    !state.creds.registered &&
    phoneNumber
  ) {
    setTimeout(async () => {
      try {
        const cleanPhone =
          String(phoneNumber).replace(/\D/g, "");

        if (!cleanPhone) {
          return;
        }

        const code =
          await sock.requestPairingCode(cleanPhone);

        session.pairingCode = code;

        await User.updateOne(
          { userId },
          {
            $set: {
              status: "pairing"
            }
          }
        );

        console.log(
          `[${userId}] Pairing code: ${code}`
        );
      } catch (error) {
        console.error(
          `[${userId}] pairing error:`,
          error.message
        );
      }
    }, Number(process.env.PAIRING_CODE_DELAY || 3000));
  }

  return session;
}

/*
|--------------------------------------------------------------------------
| MESSAGE TEXT
|--------------------------------------------------------------------------
*/

function getMessageText(msg) {
  const message = msg.message;

  if (!message) {
    return "";
  }

  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    ""
  ).trim();
}

/*
|--------------------------------------------------------------------------
| SHARED COMMAND HANDLER
|--------------------------------------------------------------------------
*/

async function handleMessage(session, msg) {
  if (!msg.message) return;

  if (msg.key.fromMe) return;

  const text = getMessageText(msg);

  if (!text.startsWith(PREFIX)) {
    return;
  }

  const body = text.slice(PREFIX.length).trim();

  if (!body) {
    return;
  }

  const parts = body.split(/\s+/);

  const command =
    parts.shift().toLowerCase();

  const args = parts;

  switch (command) {
    case "ping":
      await session.sock.sendMessage(
        msg.key.remoteJid,
        {
          text: "Pong! 🏓"
        }
      );
      break;

    case "alive":
      await session.sock.sendMessage(
        msg.key.remoteJid,
        {
          text:
            `╭─「 ${BOT_NAME} 」\n` +
            `│ Status: Online 🟢\n` +
            `│ Session: Active\n` +
            `╰────────────`
        }
      );
      break;

    case "menu":
      await sendMenu(session, msg);
      break;

    case "settings":
      await sendSettings(session, msg);
      break;

    case "save":
      await handleSave(session, msg, args);
      break;

    case "vv":
      await handleViewOnce(session, msg);
      break;

    case "ban":
      await handleBan(session, msg, args);
      break;

    case "unban":
      await handleUnban(session, msg, args);
      break;

    default:
      break;
  }
}

/*
|--------------------------------------------------------------------------
| MENU
|--------------------------------------------------------------------------
*/

async function sendMenu(session, msg) {
  const text =
    `╭━━━〔 ${BOT_NAME} 〕━━━╮\n` +
    `┃\n` +
    `┃ ${PREFIX}ping\n` +
    `┃ ${PREFIX}alive\n` +
    `┃ ${PREFIX}menu\n` +
    `┃ ${PREFIX}settings\n` +
    `┃ ${PREFIX}save\n` +
    `┃ ${PREFIX}vv\n` +
    `┃ ${PREFIX}ban\n` +
    `┃ ${PREFIX}unban\n` +
    `┃\n` +
    `╰━━━━━━━━━━━━━━━━╯`;

  await session.sock.sendMessage(
    msg.key.remoteJid,
    { text }
  );
}

/*
|--------------------------------------------------------------------------
| SETTINGS
|--------------------------------------------------------------------------
*/

async function sendSettings(session, msg) {
  const user =
    await User.findOne({
      userId: session.userId
    });

  const prefix =
    user?.settings?.prefix || PREFIX;

  const botName =
    user?.settings?.botName || BOT_NAME;

  await session.sock.sendMessage(
    msg.key.remoteJid,
    {
      text:
        `╭─「 SETTINGS 」\n` +
        `│ Bot: ${botName}\n` +
        `│ Prefix: ${prefix}\n` +
        `│ Status: Connected\n` +
        `╰────────────`
    }
  );
}

/*
|--------------------------------------------------------------------------
| SAVE
|--------------------------------------------------------------------------
*/

async function handleSave(session, msg, args) {
  await session.sock.sendMessage(
    msg.key.remoteJid,
    {
      text:
        "Save system is ready. 📁\n" +
        "Persistent media saving will be added next."
    }
  );
}

/*
|--------------------------------------------------------------------------
| VIEW ONCE
|--------------------------------------------------------------------------
*/

async function handleViewOnce(session, msg) {
  await session.sock.sendMessage(
    msg.key.remoteJid,
    {
      text:
        "Send or reply to a view-once message with .vv"
    }
  );
}

/*
|--------------------------------------------------------------------------
| BAN
|--------------------------------------------------------------------------
*/

async function handleBan(session, msg, args) {
  const target =
    args[0] ||
    msg.message?.extendedTextMessage?.contextInfo
      ?.participant;

  if (!target) {
    await session.sock.sendMessage(
      msg.key.remoteJid,
      {
        text: `Usage: ${PREFIX}ban @user`
      }
    );

    return;
  }

  await session.sock.sendMessage(
    msg.key.remoteJid,
    {
      text: `User ${target} banned.`
    }
  );
}

/*
|--------------------------------------------------------------------------
| UNBAN
|--------------------------------------------------------------------------
*/

async function handleUnban(session, msg, args) {
  const target =
    args[0] ||
    msg.message?.extendedTextMessage?.contextInfo
      ?.participant;

  if (!target) {
    await session.sock.sendMessage(
      msg.key.remoteJid,
      {
        text: `Usage: ${PREFIX}unban @user`
      }
    );

    return;
  }

  await session.sock.sendMessage(
    msg.key.remoteJid,
    {
      text: `User ${target} unbanned.`
    }
  );
}

/*
|--------------------------------------------------------------------------
| API — CREATE / START USER
|--------------------------------------------------------------------------
*/

app.post("/api/users/start", async (req, res) => {
  try {
    const {
      userId,
      phoneNumber
    } = req.body;

    if (!userId || !phoneNumber) {
      return res.status(400).json({
        error: "userId and phoneNumber are required"
      });
    }

    const session =
      await startUserSession(
        userId,
        phoneNumber
      );

    return res.json({
      success: true,
      userId: session.userId,
      status: "pairing",
      message:
        "Session started. Pairing code will be generated."
    });
  } catch (error) {
    console.error(error);

    return res.status(500).json({
      error: error.message
    });
  }
});

/*
|--------------------------------------------------------------------------
| API — SESSION STATUS
|--------------------------------------------------------------------------
*/

app.get("/api/users/:userId/status", async (req, res) => {
  const userId =
    normalizeUserId(req.params.userId);

  const user =
    await User.findOne({ userId });

  const session =
    sessions.get(userId);

  return res.json({
    userId,
    status: user?.status || "not_found",
    connected: Boolean(session),
    pairingCode:
      session?.pairingCode || null
  });
});

/*
|--------------------------------------------------------------------------
| API — LIST USERS
|--------------------------------------------------------------------------
*/

app.get("/api/users", async (req, res) => {
  const users =
    await User.find({})
      .select("userId phoneNumber status settings createdAt updatedAt")
      .lean();

  res.json({
    count: users.length,
    users
  });
});

/*
|--------------------------------------------------------------------------
| HEALTH
|--------------------------------------------------------------------------
*/

app.get("/", (req, res) => {
  res.json({
    name: BOT_NAME,
    status: "online",
    sessions: sessions.size
  });
});

/*
|--------------------------------------------------------------------------
| START SERVER
|--------------------------------------------------------------------------
*/

async function start() {
  await connectMongo();

  app.listen(PORT, () => {
    console.log(
      `${BOT_NAME} running on port ${PORT}`
    );
  });
}

start().catch((error) => {
  console.error(
    "Startup failed:",
    error
  );

  process.exit(1);
});
