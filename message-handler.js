// message-handler.js

const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const {
  downloadMediaMessage
} = require("@whiskeysockets/baileys");

const DEFAULT_PREFIX = process.env.PREFIX || ".";

// ==========================================
// DATABASE: CUSTOMER-SPECIFIC BAN RECORDS
// ==========================================

const banSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true
    },
    groupJid: {
      type: String,
      required: true
    },
    participantJid: {
      type: String,
      required: true
    }
  },
  {
    timestamps: true
  }
);

banSchema.index(
  {
    userId: 1,
    groupJid: 1,
    participantJid: 1
  },
  {
    unique: true
  }
);

const Ban =
  mongoose.models.ScantyXmdBan ||
  mongoose.model("ScantyXmdBan", banSchema);

// ==========================================
// OWNER IDENTIFICATION
// ==========================================

function cleanPhoneNumber(number) {
  return String(number || "").replace(/\D/g, "");
}

function getOwnerJid(session) {
  if (session.ownerJid) {
    return session.ownerJid;
  }

  const phone = cleanPhoneNumber(
    session.phoneNumber
  );

  if (!phone) return null;

  return `${phone}@s.whatsapp.net`;
}

function getSenderJid(msg) {
  if (msg.key.participant) {
    return msg.key.participant;
  }

  return msg.key.remoteJid;
}

// ==========================================
// MESSAGE HELPERS
// ==========================================

function getMessageText(message) {
  if (!message) return "";

  return (
    message.conversation ||
    message.extendedTextMessage?.text ||
    message.imageMessage?.caption ||
    message.videoMessage?.caption ||
    message.documentMessage?.caption ||
    message.buttonsResponseMessage?.selectedButtonId ||
    message.listResponseMessage?.singleSelectReply?.selectedRowId ||
    message.templateButtonReplyMessage?.selectedId ||
    ""
  );
}

function unwrapMessage(message) {
  if (!message) return null;

  if (message.ephemeralMessage) {
    return unwrapMessage(
      message.ephemeralMessage.message
    );
  }

  if (message.viewOnceMessage) {
    return unwrapMessage(
      message.viewOnceMessage.message
    );
  }

  if (message.viewOnceMessageV2) {
    return unwrapMessage(
      message.viewOnceMessageV2.message
    );
  }

  if (message.viewOnceMessageV2Extension) {
    return unwrapMessage(
      message.viewOnceMessageV2Extension.message
    );
  }

  return message;
}

function isGroup(jid) {
  return Boolean(
    jid && jid.endsWith("@g.us")
  );
}

function normalizeJid(jid) {
  if (!jid) return null;

  if (jid.includes("@")) return jid;

  return `${cleanPhoneNumber(jid)}@s.whatsapp.net`;
}

function getMentionedUser(msg) {
  const context =
    msg.message?.extendedTextMessage?.contextInfo;

  if (context?.mentionedJid?.length) {
    return context.mentionedJid[0];
  }

  if (context?.participant) {
    return context.participant;
  }

  return null;
}

async function sendText(sock, jid, text) {
  return sock.sendMessage(jid, { text });
}

// ==========================================
// GROUP ADMIN CHECK
// ==========================================

async function getGroupAdminStatus(
  sock,
  groupJid,
  senderJid
) {
  try {
    const metadata =
      await sock.groupMetadata(groupJid);

    const sender =
      metadata.participants.find(
        participant =>
          participant.id === senderJid
      );

    const botId =
      sock.user?.id?.split(":")[0] +
      "@s.whatsapp.net";

    const bot =
      metadata.participants.find(
        participant =>
          participant.id === sock.user?.id ||
          participant.id === botId
      );

    return {
      isAdmin:
        sender?.admin === "admin" ||
        sender?.admin === "superadmin",

      isBotAdmin:
        bot?.admin === "admin" ||
        bot?.admin === "superadmin"
    };
  } catch {
    return {
      isAdmin: false,
      isBotAdmin: false
    };
  }
}

// ==========================================
// PING
// ==========================================

async function handlePing(sock, jid) {
  await sendText(
    sock,
    jid,
    "🏓 Pong!\nSCANTY XMD is responding."
  );
}

// ==========================================
// ALIVE
// ==========================================

function getUptime() {
  const seconds =
    Math.floor(process.uptime());

  const days =
    Math.floor(seconds / 86400);

  const hours =
    Math.floor((seconds % 86400) / 3600);

  const minutes =
    Math.floor((seconds % 3600) / 60);

  const secs =
    seconds % 60;

  return `${days}d ${hours}h ${minutes}m ${secs}s`;
}

async function handleAlive(sock, jid, session) {
  await sendText(
    sock,
    jid,
    [
      "╭━━━〔 SCANTY XMD 〕━━━╮",
      "┃",
      "┃ Status: ONLINE 🟢",
      `┃ Uptime: ${getUptime()}`,
      "┃",
      "╰━━━━━━━━━━━━━━━━━━╯"
    ].join("\n")
  );
}

// ==========================================
// MENU
// ==========================================

async function handleMenu(sock, jid) {
  await sendText(
    sock,
    jid,
    [
      "╭━━━〔 SCANTY XMD 〕━━━╮",
      "┃",
      "┃ .save",
      "┃ .ping",
      "┃ .alive",
      "┃ .menu",
      "┃ .settings",
      "┃ .vv",
      "┃ .ban",
      "┃ .unban",
      "┃",
      "╰━━━━━━━━━━━━━━━━━━╯",
      "",
      "SCANTY XMD 🌹"
    ].join("\n")
  );
}

// ==========================================
// SETTINGS
// ==========================================

async function handleSettings(
  sock,
  jid,
  session,
  args
) {
  const User = mongoose.models.User;

  if (!User) {
    return sendText(
      sock,
      jid,
      "Settings database is unavailable."
    );
  }

  const user =
    await User.findOne({
      userId: session.userId
    });

  if (!user) {
    return sendText(
      sock,
      jid,
      "Customer settings were not found."
    );
  }

  const action =
    (args[0] || "").toLowerCase();

  if (!action) {
    return sendText(
      sock,
      jid,
      [
        "╭━━━〔 SETTINGS 〕━━━╮",
        "┃",
        `┃ Bot: ${user.settings?.botName || "SCANTY XMD"}`,
        `┃ Prefix: ${user.settings?.prefix || DEFAULT_PREFIX}`,
        "┃",
        "╰━━━━━━━━━━━━━━━━━━╯",
        "",
        ".settings prefix !",
        ".settings botname NAME"
      ].join("\n")
    );
  }

  if (!user.settings) {
    user.settings = {
      prefix: DEFAULT_PREFIX,
      botName: "SCANTY XMD"
    };
  }

  if (action === "prefix") {
    const prefix = args[1];

    if (!prefix || prefix.length > 3) {
      return sendText(
        sock,
        jid,
        "Provide a prefix between 1 and 3 characters."
      );
    }

    user.settings.prefix = prefix;

    user.markModified("settings");
    await user.save();

    return sendText(
      sock,
      jid,
      `✅ Prefix changed to ${prefix}`
    );
  }

  if (action === "botname") {
    const name =
      args.slice(1).join(" ").trim();

    if (!name) {
      return sendText(
        sock,
        jid,
        "Usage: .settings botname NAME"
      );
    }

    user.settings.botName =
      name.substring(0, 40);

    user.markModified("settings");
    await user.save();

    return sendText(
      sock,
      jid,
      `✅ Bot name changed to ${user.settings.botName}`
    );
  }

  return sendText(
    sock,
    jid,
    "Unknown setting. Use .settings to see options."
  );
}

// ==========================================
// MEDIA SAVE
// ==========================================

async function handleSave(
  sock,
  jid,
  msg,
  session
) {
  const message =
    unwrapMessage(msg.message);

  if (!message) {
    return sendText(
      sock,
      jid,
      "Reply to media with .save."
    );
  }

  const mediaType =
    message.imageMessage ? "image" :
    message.videoMessage ? "video" :
    message.audioMessage ? "audio" :
    message.documentMessage ? "document" :
    message.stickerMessage ? "sticker" :
    null;

  if (!mediaType) {
    return sendText(
      sock,
      jid,
      "Reply to an image, video, audio, document or sticker with .save."
    );
  }

  try {
    const buffer =
      await downloadMediaMessage(
        msg,
        "buffer",
        {},
        {
          logger: {
            info() {},
            error() {},
            warn() {},
            debug() {}
          }
        }
      );

    const directory =
      path.join(
        process.cwd(),
        "saved",
        session.userId
      );

    fs.mkdirSync(
      directory,
      { recursive: true }
    );

    const extension =
      mediaType === "image" ? "jpg" :
      mediaType === "video" ? "mp4" :
      mediaType === "audio" ? "mp3" :
      mediaType === "sticker" ? "webp" :
      path.extname(
        message.documentMessage?.fileName || ""
      ).replace(".", "") || "bin";

    const filename =
      `${Date.now()}.${extension}`;

    fs.writeFileSync(
      path.join(directory, filename),
      buffer
    );

    await sendText(
      sock,
      jid,
      `✅ Media saved successfully.\nFile: ${filename}`
    );
  } catch (error) {
    console.error("Save error:", error);

    await sendText(
      sock,
      jid,
      "❌ Could not save this media."
    );
  }
}

// ==========================================
// VIEW ONCE
// ==========================================

async function handleViewOnce(
  sock,
  jid,
  msg
) {
  const original = msg.message;

  const isViewOnce = Boolean(
    original?.viewOnceMessage ||
    original?.viewOnceMessageV2 ||
    original?.viewOnceMessageV2Extension
  );

  if (!isViewOnce) {
    return sendText(
      sock,
      jid,
      "Reply to view-once media with .vv."
    );
  }

  const media =
    unwrapMessage(original);

  const image = media?.imageMessage;
  const video = media?.videoMessage;
  const audio = media?.audioMessage;

  if (!image && !video && !audio) {
    return sendText(
      sock,
      jid,
      "Unsupported view-once media type."
    );
  }

  try {
    const buffer =
      await downloadMediaMessage(
        msg,
        "buffer",
        {},
        {
          logger: {
            info() {},
            error() {},
            warn() {},
            debug() {}
          }
        }
      );

    if (image) {
      await sock.sendMessage(
        jid,
        {
          image: buffer,
          caption: image.caption || ""
        }
      );
    } else if (video) {
      await sock.sendMessage(
        jid,
        {
          video: buffer,
          caption: video.caption || ""
        }
      );
    } else {
      await sock.sendMessage(
        jid,
        {
          audio: buffer,
          mimetype: audio.mimetype || "audio/mp4"
        }
      );
    }
  } catch (error) {
    console.error("View-once error:", error);

    await sendText(
      sock,
      jid,
      "❌ Could not process this media."
    );
  }
}

// ==========================================
// BAN
// ==========================================

async function handleBan(
  sock,
  jid,
  msg,
  session
) {
  if (!isGroup(jid)) {
    return sendText(
      sock,
      jid,
      ".ban can only be used in groups."
    );
  }

  const sender =
    getSenderJid(msg);

  const admin =
    await getGroupAdminStatus(
      sock,
      jid,
      sender
    );

  if (!admin.isAdmin) {
    return sendText(
      sock,
      jid,
      "Only group admins can use .ban."
    );
  }

  if (!admin.isBotAdmin) {
    return sendText(
      sock,
      jid,
      "Make SCANTY XMD a group admin first."
    );
  }

  const target =
    normalizeJid(
      getMentionedUser(msg)
    );

  if (!target) {
    return sendText(
      sock,
      jid,
      "Reply to a member's message or mention them with .ban."
    );
  }

  try {
    await Ban.updateOne(
      {
        userId: session.userId,
        groupJid: jid,
        participantJid: target
      },
      {
        $setOnInsert: {
          userId: session.userId,
          groupJid: jid,
          participantJid: target
        }
      },
      {
        upsert: true
      }
    );

    await sock.groupParticipantsUpdate(
      jid,
      [target],
      "remove"
    );

    await sendText(
      sock,
      jid,
      `🚫 @${target.split("@")[0]} has been banned.`
    );
  } catch (error) {
    console.error("Ban error:", error);

    await sendText(
      sock,
      jid,
      "❌ Could not ban that member."
    );
  }
}

// ==========================================
// UNBAN
// ==========================================

async function handleUnban(
  sock,
  jid,
  msg,
  session
) {
  if (!isGroup(jid)) {
    return sendText(
      sock,
      jid,
      ".unban can only be used in groups."
    );
  }

  const sender =
    getSenderJid(msg);

  const admin =
    await getGroupAdminStatus(
      sock,
      jid,
      sender
    );

  if (!admin.isAdmin) {
    return sendText(
      sock,
      jid,
      "Only group admins can use .unban."
    );
  }

  const target =
    normalizeJid(
      getMentionedUser(msg)
    );

  if (!target) {
    return sendText(
      sock,
      jid,
      "Reply to the member's message or mention them with .unban."
    );
  }

  const result =
    await Ban.deleteOne({
      userId: session.userId,
      groupJid: jid,
      participantJid: target
    });

  if (result.deletedCount) {
    await sendText(
      sock,
      jid,
      `✅ @${target.split("@")[0]} removed from SCANTY XMD's ban list.`
    );
  } else {
    await sendText(
      sock,
      jid,
      "That member is not on this session's ban list."
    );
  }
}

// ==========================================
// MAIN MESSAGE HANDLER
// ==========================================

async function handleMessage(session, msg) {
  try {
    if (!session || !session.sock || !msg?.message) {
      return;
    }

    if (msg.key.fromMe) return;

    const sock = session.sock;
    const jid = msg.key.remoteJid;

    if (!jid || jid === "status@broadcast") {
      return;
    }

    // Only the linked WhatsApp account can issue commands.
    const ownerJid = getOwnerJid(session);
    const senderJid = getSenderJid(msg);

    if (!ownerJid || !senderJid) {
      console.warn(
        `Ignoring command: owner identity missing for ${session.userId}`
      );
      return;
    }

    if (
      normalizeJid(senderJid) !==
      normalizeJid(ownerJid)
    ) {
      return;
    }

    const text =
      getMessageText(msg.message).trim();

    if (!text) return;

    const User = mongoose.models.User;

    let prefix = DEFAULT_PREFIX;

    if (User) {
      const user =
        await User.findOne({
          userId: session.userId
        }).lean();

      prefix =
        user?.settings?.prefix || DEFAULT_PREFIX;
    }

    if (!text.startsWith(prefix)) return;

    const commandLine =
      text.slice(prefix.length).trim();

    if (!commandLine) return;

    const parts =
      commandLine.split(/\s+/);

    const command =
      parts.shift().toLowerCase();

    const args = parts;

    switch (command) {
      case "ping":
        return handlePing(sock, jid);

      case "alive":
        return handleAlive(sock, jid, session);

      case "menu":
        return handleMenu(sock, jid);

      case "settings":
        return handleSettings(sock, jid, session, args);

      case "save":
        return handleSave(sock, jid, msg, session);

      case "vv":
        return handleViewOnce(sock, jid, msg);

      case "ban":
        return handleBan(sock, jid, msg, session);

      case "unban":
        return handleUnban(sock, jid, msg, session);

      default:
        return;
    }
  } catch (error) {
    console.error(
      "SCANTY XMD message handler error:",
      error
    );
  }
}

module.exports = {
  handleMessage
};
