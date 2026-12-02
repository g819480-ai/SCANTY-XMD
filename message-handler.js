const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const {
  downloadMediaMessage
} = require("@whiskeysockets/baileys");

const PREFIX = process.env.PREFIX || ".";

const banSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      index: true
    },
    groupJid: {
      type: String,
      required: true,
      index: true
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
    return unwrapMessage(message.ephemeralMessage.message);
  }

  if (message.viewOnceMessage) {
    return unwrapMessage(message.viewOnceMessage.message);
  }

  if (message.viewOnceMessageV2) {
    return unwrapMessage(message.viewOnceMessageV2.message);
  }

  if (message.viewOnceMessageV2Extension) {
    return unwrapMessage(
      message.viewOnceMessageV2Extension.message
    );
  }

  return message;
}

function getSender(msg) {
  if (msg.key.fromMe) {
    return msg.key.remoteJid;
  }

  return (
    msg.key.participant ||
    msg.key.remoteJid
  );
}

function isGroup(jid) {
  return jid && jid.endsWith("@g.us");
}

function normalizeJid(jid) {
  if (!jid) return null;

  if (jid.includes("@")) {
    return jid;
  }

  return `${jid.replace(/\D/g, "")}@s.whatsapp.net`;
}

function getMentionedUser(msg) {
  const message = msg.message;

  if (!message) return null;

  const extended =
    message.extendedTextMessage;

  const mentioned =
    extended?.contextInfo?.mentionedJid;

  if (mentioned && mentioned.length > 0) {
    return mentioned[0];
  }

  const quotedParticipant =
    extended?.contextInfo?.participant;

  if (quotedParticipant) {
    return quotedParticipant;
  }

  return null;
}

async function getGroupAdminStatus(sock, groupJid, senderJid) {
  try {
    const metadata =
      await sock.groupMetadata(groupJid);

    const participant =
      metadata.participants.find(
        p => p.id === senderJid
      );

    return {
      isAdmin:
        participant?.admin === "admin" ||
        participant?.admin === "superadmin",

      isBotAdmin:
        metadata.participants.some(
          p =>
            p.id === sock.user?.id &&
            (
              p.admin === "admin" ||
              p.admin === "superadmin"
            )
        )
    };
  } catch (error) {
    return {
      isAdmin: false,
      isBotAdmin: false
    };
  }
}

async function sendText(sock, jid, text) {
  return sock.sendMessage(jid, {
    text
  });
}

function getUptime() {
  const seconds =
    Math.floor(process.uptime());

  const days =
    Math.floor(seconds / 86400);

  const hours =
    Math.floor(
      (seconds % 86400) / 3600
    );

  const minutes =
    Math.floor(
      (seconds % 3600) / 60
    );

  const secs =
    seconds % 60;

  return `${days}d ${hours}h ${minutes}m ${secs}s`;
}

async function handlePing(sock, jid) {
  await sendText(
    sock,
    jid,
    "🏓 Pong!\nSCANTY XMD is responding."
  );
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
      `┃ User: ${session.userId}`,
      "┃",
      "╰━━━━━━━━━━━━━━━━━━╯"
    ].join("\n")
  );
}

async function handleMenu(sock, jid) {
  await sendText(
    sock,
    jid,
    [
      "╭━━━〔 SCANTY XMD 〕━━━╮",
      "┃",
      "┃ .ping",
      "┃ .alive",
      "┃ .menu",
      "┃ .settings",
      "┃ .vv",
      "┃ .save",
      "┃ .ban",
      "┃ .unban",
      "┃",
      "╰━━━━━━━━━━━━━━━━━━╯",
      "",
      "SCANTY XMD 🌹"
    ].join("\n")
  );
}

async function handleSettings(sock, jid, session, args) {
  const User =
    mongoose.models.User;

  if (!User) {
    await sendText(
      sock,
      jid,
      "Settings database model is not available."
    );
    return;
  }

  let user =
    await User.findOne({
      userId: session.userId
    });

  if (!user) {
    await sendText(
      sock,
      jid,
      "User settings could not be found."
    );
    return;
  }

  if (!user.settings) {
    user.settings = {
      prefix: PREFIX,
      botName: "SCANTY XMD"
    };
  }

  const action =
    (args[0] || "").toLowerCase();

  if (!action) {
    await sendText(
      sock,
      jid,
      [
        "╭━━━〔 SETTINGS 〕━━━╮",
        "┃",
        `┃ Bot: ${user.settings.botName || "SCANTY XMD"}`,
        `┃ Prefix: ${user.settings.prefix || PREFIX}`,
        "┃ Status: Active",
        "┃",
        "╰━━━━━━━━━━━━━━━━━━╯",
        "",
        "Usage:",
        ".settings prefix !",
        ".settings botname NAME"
      ].join("\n")
    );

    return;
  }

  if (action === "prefix") {
    const newPrefix = args[1];

    if (!newPrefix) {
      await sendText(
        sock,
        jid,
        `Current prefix: ${user.settings.prefix || PREFIX}`
      );
      return;
    }

    if (newPrefix.length > 3) {
      await sendText(
        sock,
        jid,
        "Prefix must be 1-3 characters."
      );
      return;
    }

    user.settings.prefix =
      newPrefix;

    await user.save();

    await sendText(
      sock,
      jid,
      `Prefix changed to: ${newPrefix}`
    );

    return;
  }

  if (action === "botname") {
    const newName =
      args.slice(1).join(" ").trim();

    if (!newName) {
      await sendText(
        sock,
        jid,
        `Current bot name: ${user.settings.botName || "SCANTY XMD"}`
      );
      return;
    }

    user.settings.botName =
      newName.substring(0, 40);

    await user.save();

    await sendText(
      sock,
      jid,
      `Bot name changed to: ${user.settings.botName}`
    );

    return;
  }

  await sendText(
    sock,
    jid,
    [
      "Unknown settings option.",
      "",
      ".settings",
      ".settings prefix !",
      ".settings botname NAME"
    ].join("\n")
  );
}

async function handleSave(sock, jid, msg, session) {
  const message =
    unwrapMessage(msg.message);

  if (!message) {
    await sendText(
      sock,
      jid,
      "Reply to an image, video, audio, document or sticker with .save."
    );
    return;
  }

  const mediaType =
    message.imageMessage
      ? "image"
      : message.videoMessage
      ? "video"
      : message.audioMessage
      ? "audio"
      : message.documentMessage
      ? "document"
      : message.stickerMessage
      ? "sticker"
      : null;

  if (!mediaType) {
    await sendText(
      sock,
      jid,
      "Reply to media with .save."
    );
    return;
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

    const saveDir =
      path.join(
        process.cwd(),
        "saved",
        session.userId
      );

    fs.mkdirSync(
      saveDir,
      {
        recursive: true
      }
    );

    const extension =
      getExtension(
        mediaType,
        message
      );

    const filename =
      `${Date.now()}.${extension}`;

    const filePath =
      path.join(
        saveDir,
        filename
      );

    fs.writeFileSync(
      filePath,
      buffer
    );

    await sendText(
      sock,
      jid,
      [
        "✅ Media saved successfully.",
        "",
        `Type: ${mediaType}`,
        `File: ${filename}`
      ].join("\n")
    );
  } catch (error) {
    console.error(
      "Save error:",
      error
    );

    await sendText(
      sock,
      jid,
      "❌ Failed to save the media."
    );
  }
}

function getExtension(type, message) {
  if (type === "image") {
    const mime =
      message.imageMessage?.mimetype || "";

    if (mime.includes("png")) {
      return "png";
    }

    if (mime.includes("webp")) {
      return "webp";
    }

    return "jpg";
  }

  if (type === "video") {
    return "mp4";
  }

  if (type === "audio") {
    return "mp3";
  }

  if (type === "sticker") {
    return "webp";
  }

  if (type === "document") {
    const fileName =
      message.documentMessage?.fileName;

    if (fileName) {
      const ext =
        path.extname(fileName);

      if (ext) {
        return ext.replace(".", "");
      }
    }

    return "bin";
  }

  return "bin";
}

async function handleViewOnce(sock, jid, msg) {
  const original =
    msg.message;

  if (!original) {
    await sendText(
      sock,
      jid,
      "Reply to a view-once image, video or audio with .vv."
    );
    return;
  }

  const media =
    unwrapMessage(original);

  if (!media) {
    await sendText(
      sock,
      jid,
      "❌ Unable to read the media."
    );
    return;
  }

  const isViewOnce =
    !!(
      original.viewOnceMessage ||
      original.viewOnceMessageV2 ||
      original.viewOnceMessageV2Extension
    );

  if (!isViewOnce) {
    await sendText(
      sock,
      jid,
      "❌ That message is not view-once media."
    );
    return;
  }

  let type = null;
  let mediaData = null;

  if (media.imageMessage) {
    type = "image";
    mediaData = media.imageMessage;
  } else if (media.videoMessage) {
    type = "video";
    mediaData = media.videoMessage;
  } else if (media.audioMessage) {
    type = "audio";
    mediaData = media.audioMessage;
  } else {
    await sendText(
      sock,
      jid,
      "❌ Unsupported view-once media."
    );
    return;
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

    if (type === "image") {
      await sock.sendMessage(
        jid,
        {
          image: buffer,
          caption:
            mediaData.caption ||
            ""
        }
      );
    }

    if (type === "video") {
      await sock.sendMessage(
        jid,
        {
          video: buffer,
          caption:
            mediaData.caption ||
            ""
        }
      );
    }

    if (type === "audio") {
      await sock.sendMessage(
        jid,
        {
          audio: buffer,
          mimetype:
            mediaData.mimetype ||
            "audio/mp4"
        }
      );
    }

    await sendText(
      sock,
      jid,
      "✅ View-once media recovered."
    );
  } catch (error) {
    console.error(
      "View-once error:",
      error
    );

    await sendText(
      sock,
      jid,
      "❌ Failed to recover the view-once media."
    );
  }
}

async function handleBan(sock, jid, msg, session) {
  if (!isGroup(jid)) {
    await sendText(
      sock,
      jid,
      "❌ .ban can only be used in groups."
    );
    return;
  }

  const sender =
    getSender(msg);

  const adminStatus =
    await getGroupAdminStatus(
      sock,
      jid,
      sender
    );

  if (!adminStatus.isAdmin) {
    await sendText(
      sock,
      jid,
      "❌ Only group admins can use .ban."
    );
    return;
  }

  if (!adminStatus.isBotAdmin) {
    await sendText(
      sock,
      jid,
      "❌ Make SCANTY XMD a group admin first."
    );
    return;
  }

  const target =
    normalizeJid(
      getMentionedUser(msg)
    );

  if (!target) {
    await sendText(
      sock,
      jid,
      "Reply to the user's message or mention the user with .ban."
    );
    return;
  }

  if (target === sock.user?.id) {
    await sendText(
      sock,
      jid,
      "❌ I cannot ban myself."
    );
    return;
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
      `🚫 @${target.split("@")[0]} has been banned.`,
    );
  } catch (error) {
    console.error(
      "Ban error:",
      error
    );

    await sendText(
      sock,
      jid,
      "❌ Failed to ban that user."
    );
  }
}

async function handleUnban(sock, jid, msg, session) {
  if (!isGroup(jid)) {
    await sendText(
      sock,
      jid,
      "❌ .unban can only be used in groups."
    );
    return;
  }

  const sender =
    getSender(msg);

  const adminStatus =
    await getGroupAdminStatus(
      sock,
      jid,
      sender
    );

  if (!adminStatus.isAdmin) {
    await sendText(
      sock,
      jid,
      "❌ Only group admins can use .unban."
    );
    return;
  }

  const target =
    normalizeJid(
      getMentionedUser(msg)
    );

  if (!target) {
    await sendText(
      sock,
      jid,
      "Reply to the user's message or mention the user with .unban."
    );
    return;
  }

  const result =
    await Ban.deleteOne({
      userId: session.userId,
      groupJid: jid,
      participantJid: target
    });

  if (result.deletedCount > 0) {
    await sendText(
      sock,
      jid,
      `✅ @${target.split("@")[0]} has been unbanned.`
    );
  } else {
    await sendText(
      sock,
      jid,
      "ℹ️ That user is not currently banned by SCANTY XMD."
    );
  }
}

async function handleMessage(session, msg) {
  try {
    if (!session || !session.sock) {
      return;
    }

    if (!msg || !msg.message) {
      return;
    }

    if (msg.key.fromMe) {
      return;
    }

    const sock =
      session.sock;

    const jid =
      msg.key.remoteJid;

    if (!jid) {
      return;
    }

    const text =
      getMessageText(msg.message)
        .trim();

    if (!text) {
      return;
    }

    const User =
      mongoose.models.User;

    let prefix =
      PREFIX;

    if (User) {
      const user =
        await User.findOne({
          userId: session.userId
        }).lean();

      if (user?.settings?.prefix) {
        prefix =
          user.settings.prefix;
      }
    }

    if (!text.startsWith(prefix)) {
      return;
    }

    const commandLine =
      text.slice(prefix.length).trim();

    if (!commandLine) {
      return;
    }

    const parts =
      commandLine.split(/\s+/);

    const command =
      parts.shift().toLowerCase();

    const args =
      parts;

    switch (command) {
      case "ping":
        await handlePing(
          sock,
          jid
        );
        break;

      case "alive":
        await handleAlive(
          sock,
          jid,
          session
        );
        break;

      case "menu":
        await handleMenu(
          sock,
          jid
        );
        break;

      case "settings":
        await handleSettings(
          sock,
          jid,
          session,
          args
        );
        break;

      case "save":
        await handleSave(
          sock,
          jid,
          msg,
          session
        );
        break;

      case "vv":
        await handleViewOnce(
          sock,
          jid,
          msg
        );
        break;

      case "ban":
        await handleBan(
          sock,
          jid,
          msg,
          session
        );
        break;

      case "unban":
        await handleUnban(
          sock,
          jid,
          msg,
          session
        );
        break;

      default:
        break;
    }
  } catch (error) {
    console.error(
      "Message handler error:",
      error
    );
  }
}

module.exports = {
  handleMessage
};
