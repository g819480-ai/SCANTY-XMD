
const fs = require("fs");
const path = require("path");
const mongoose = require("mongoose");

const settingsSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, unique: true },
    prefix: { type: String, default: "." },
    botName: { type: String, default: "SCANTY XMD" }
  },
  { timestamps: true }
);

const banSchema = new mongoose.Schema(
  {
    userId: { type: String, required: true, index: true },
    groupJid: { type: String, required: true },
    targetJid: { type: String, required: true }
  },
  { timestamps: true }
);

const Settings =
  mongoose.models.ScantySettings ||
  mongoose.model("ScantySettings", settingsSchema);

const Ban =
  mongoose.models.ScantyBan ||
  mongoose.model("ScantyBan", banSchema);

const SAVE_DIR = path.join(__dirname, "saved-media");

function normalizeJid(jid) {
  if (!jid) return null;

  const [number] = jid.split("@");

  return number.split(":")[0];
}

function getSender(message) {
  return (
    message.key.participant ||
    message.key.remoteJid ||
    null
  );
}

function getText(message) {
  const content = message.message || {};

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    ""
  ).trim();
}

async function getSettings(userId) {
  return Settings.findOneAndUpdate(
    { userId },
    { $setOnInsert: { userId } },
    { upsert: true, new: true }
  );
}

async function handleMessage(sock, message, session) {
  if (!message?.message || message.key.fromMe) return;

  const chat = message.key.remoteJid;

  if (!chat || chat === "status@broadcast") return;

  const sender = getSender(message);
  const owner = session.ownerJid || sock.user?.id;

  if (!sender || !owner) return;

  // Only the linked WhatsApp account can control this session.
  if (normalizeJid(sender) !== normalizeJid(owner)) return;

  const settings = await getSettings(session.userId);
  const prefix = settings.prefix || ".";
  const text = getText(message);

  if (!text.startsWith(prefix)) return;

  const args = text.slice(prefix.length).trim().split(/\s+/);
  const command = (args.shift() || "").toLowerCase();

  const reply = (body) =>
    sock.sendMessage(
      chat,
      { text: body },
      { quoted: message }
    );

  switch (command) {
    case "ping": {
      const start = Date.now();
      await reply(`🏓 Pong!\n\nResponse: ${Date.now() - start} ms`);
      break;
    }

    case "alive": {
      await reply(
        `╭━━〔 ${settings.botName} 〕━━╮\n` +
        `┃ Status: Online ✅\n` +
        `┃ Account: ${session.phoneNumber || "Connected"}\n` +
        `┃ Prefix: ${prefix}\n` +
        `╰━━━━━━━━━━━━━━━━━━╯`
      );
      break;
    }

    case "menu": {
      await reply(
        `╭━━〔 ${settings.botName} 〕━━╮\n` +
        `┃\n` +
        `┃ ${prefix}ping\n` +
        `┃ ${prefix}alive\n` +
        `┃ ${prefix}menu\n` +
        `┃ ${prefix}settings\n` +
        `┃ ${prefix}save\n` +
        `┃ ${prefix}vv\n` +
        `┃ ${prefix}ban @user\n` +
        `┃ ${prefix}unban @user\n` +
        `┃\n` +
        `╰━━━━━━━━━━━━━━━━━━╯`
      );
      break;
    }

    case "settings": {
      if (!args.length) {
        await reply(
          `⚙️ SETTINGS\n\n` +
          `Prefix: ${settings.prefix}\n` +
          `Bot name: ${settings.botName}\n\n` +
          `Change prefix:\n${prefix}settings prefix !\n\n` +
          `Change name:\n${prefix}settings name My Bot`
        );
        break;
      }

      const option = args.shift().toLowerCase();

      if (option === "prefix") {
        const newPrefix = args[0];

        if (!newPrefix || newPrefix.length > 3) {
          await reply("Provide a prefix of 1–3 characters.");
          break;
        }

        settings.prefix = newPrefix;
        await settings.save();

        await reply(`✅ Prefix changed to: ${newPrefix}`);
        break;
      }

      if (option === "name") {
        const newName = args.join(" ").trim();

        if (!newName || newName.length > 40) {
          await reply("Provide a bot name of up to 40 characters.");
          break;
        }

        settings.botName = newName;
        await settings.save();

        await reply(`✅ Bot name changed to: ${newName}`);
        break;
      }

      await reply("Unknown setting. Type .settings to see options.");
      break;
    }

    case "save": {
      const quoted =
        message.message.extendedTextMessage?.contextInfo?.quotedMessage;

      if (!quoted) {
        await reply("Reply to an image, video or document with .save.");
        break;
      }

      await reply(
        "📥 Media saving requires the quoted media to be available. Use .vv for supported view-once media."
      );
      break;
    }

    case "vv": {
      const quotedInfo =
        message.message.extendedTextMessage?.contextInfo;

      const quoted = quotedInfo?.quotedMessage;

      if (!quoted) {
        await reply("Reply to a view-once image or video with .vv.");
        break;
      }

      const media =
        quoted.imageMessage ||
        quoted.videoMessage;

      if (!media?.viewOnce) {
        await reply("The quoted message is not view-once media.");
        break;
      }

      try {
        const baileys = require("@whiskeysockets/baileys");
        const downloadContentFromMessage =
          baileys.downloadContentFromMessage;

        const type = quoted.imageMessage ? "image" : "video";

        const stream = await downloadContentFromMessage(
          media,
          type
        );

        const chunks = [];

        for await (const chunk of stream) {
          chunks.push(chunk);
        }

        const buffer = Buffer.concat(chunks);

        await sock.sendMessage(
          chat,
          type === "image"
            ? { image: buffer, caption: "View-once media" }
            : { video: buffer, caption: "View-once media" },
          { quoted: message }
        );
      } catch (error) {
        console.error("View-once download error:", error);
        await reply("Unable to retrieve this media.");
      }

      break;
    }

    case "ban": {
      if (!chat.endsWith("@g.us")) {
        await reply("This command can only be used in groups.");
        break;
      }

      const context =
        message.message.extendedTextMessage?.contextInfo;

      const target =
        context?.mentionedJid?.[0] ||
        context?.participant;

      if (!target) {
        await reply("Mention or reply to the group member you want to ban.");
        break;
      }

      if (normalizeJid(target) === normalizeJid(owner)) {
        await reply("You cannot ban the linked account.");
        break;
      }

      try {
        await sock.groupParticipantsUpdate(
          chat,
          [target],
          "remove"
        );

        await Ban.updateOne(
          {
            userId: session.userId,
            groupJid: chat,
            targetJid: target
          },
          {
            $setOnInsert: {
              userId: session.userId,
              groupJid: chat,
              targetJid: target
            }
          },
          { upsert: true }
        );

        await reply("✅ Member removed and recorded in the ban list.");
      } catch (error) {
        await reply(`Ban failed: ${error.message}`);
      }

      break;
    }

    case "unban": {
      if (!chat.endsWith("@g.us")) {
        await reply("This command can only be used in groups.");
        break;
      }

      const context =
        message.message.extendedTextMessage?.contextInfo;

      const target =
        context?.mentionedJid?.[0] ||
        context?.participant;

      if (!target) {
        await reply("Mention or reply to the member you want to unban.");
        break;
      }

      await Ban.deleteOne({
        userId: session.userId,
        groupJid: chat,
        targetJid: target
      });

      await reply(
        "✅ Member removed from this bot's ban records. Add them back to the group manually if necessary."
      );

      break;
    }

    default:
      break;
  }
}

module.exports = {
  handleMessage,
  Settings,
  Ban
};
