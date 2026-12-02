
"use strict";

const mongoose = require("mongoose");
const baileys = require("@whiskeysockets/baileys");

const downloadContentFromMessage =
  baileys.downloadContentFromMessage;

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

function normalizeJid(jid) {
  if (!jid) return "";

  const value = String(jid).split("@")[0];
  return value.split(":")[0].replace(/\D/g, "");
}

function sameAccount(first, second) {
  if (!first || !second) return false;

  if (first === second) return true;

  const a = normalizeJid(first);
  const b = normalizeJid(second);

  return Boolean(a && b && a === b);
}

function unwrapMessage(message) {
  let content = message || {};

  for (let i = 0; i < 5; i++) {
    if (content.ephemeralMessage?.message) {
      content = content.ephemeralMessage.message;
      continue;
    }

    if (content.viewOnceMessage?.message) {
      content = content.viewOnceMessage.message;
      continue;
    }

    if (content.viewOnceMessageV2?.message) {
      content = content.viewOnceMessageV2.message;
      continue;
    }

    if (content.viewOnceMessageV2Extension?.message) {
      content = content.viewOnceMessageV2Extension.message;
      continue;
    }

    break;
  }

  return content;
}

function getText(message) {
  const content = unwrapMessage(message.message);

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.templateButtonReplyMessage?.selectedId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson ||
    ""
  ).trim();
}

function getQuotedMessage(message) {
  const content = unwrapMessage(message.message);

  const context =
    content.extendedTextMessage?.contextInfo ||
    content.imageMessage?.contextInfo ||
    content.videoMessage?.contextInfo ||
    content.documentMessage?.contextInfo ||
    content.buttonsResponseMessage?.contextInfo;

  if (!context?.quotedMessage) return null;

  return {
    message: unwrapMessage(context.quotedMessage),
    context
  };
}

function getMediaType(content) {
  if (content.imageMessage) return "image";
  if (content.videoMessage) return "video";
  if (content.documentMessage) return "document";
  if (content.audioMessage) return "audio";
  if (content.stickerMessage) return "sticker";

  return null;
}

function getMediaPayload(content, type) {
  switch (type) {
    case "image":
      return content.imageMessage;
    case "video":
      return content.videoMessage;
    case "document":
      return content.documentMessage;
    case "audio":
      return content.audioMessage;
    case "sticker":
      return content.stickerMessage;
    default:
      return null;
  }
}

async function downloadMedia(media, type) {
  const stream = await downloadContentFromMessage(media, type);
  const chunks = [];

  for await (const chunk of stream) {
    chunks.push(chunk);
  }

  return Buffer.concat(chunks);
}

async function getSettings(userId) {
  return Settings.findOneAndUpdate(
    { userId },
    { $setOnInsert: { userId } },
    { upsert: true, new: true, setDefaultsOnInsert: true }
  );
}

async function handleMessage(sock, message, session) {
  if (!message?.message || !message.key) return;

  const chat = message.key.remoteJid;

  if (
    !chat ||
    chat === "status@broadcast" ||
    chat.endsWith("@newsletter")
  ) {
    return;
  }

  const owner = session.ownerJid || sock.user?.id;
  if (!owner) return;

  // For messages from the linked phone itself, Baileys may set
  // fromMe=true. Do not reject those automatically.
  const sender = message.key.participant || (
    message.key.fromMe ? owner : chat
  );

  if (!sameAccount(sender, owner)) return;

  const text = getText(message);
  if (!text) return;

  const settings = await getSettings(session.userId);
  const prefix = settings.prefix || ".";

  if (!text.startsWith(prefix)) return;

  const parts = text.slice(prefix.length).trim().split(/\s+/);
  const command = (parts.shift() || "").toLowerCase();
  const args = parts;

  if (!command) return;

  const reply = body =>
    sock.sendMessage(
      chat,
      { text: body },
      { quoted: message }
    );

  switch (command) {
    case "ping": {
      const start = Date.now();

      await reply(
        `🏓 Pong!\n\nResponse: ${Date.now() - start} ms`
      );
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

        if (
          !newPrefix ||
          newPrefix.length > 3 ||
          /\s/.test(newPrefix)
        ) {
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
      const quoted = getQuotedMessage(message);

      if (!quoted) {
        await reply(
          "Reply to an image, video, document, audio or sticker with .save."
        );
        break;
      }

      const type = getMediaType(quoted.message);
      const media = type && getMediaPayload(quoted.message, type);

      if (!media) {
        await reply("I couldn't find supported media in that message.");
        break;
      }

      try {
        const buffer = await downloadMedia(media, type);

        let payload;

        if (type === "image") {
          payload = {
            image: buffer,
            caption: media.caption || "📥 Saved media"
          };
        } else if (type === "video") {
          payload = {
            video: buffer,
            caption: media.caption || "📥 Saved media"
          };
        } else if (type === "document") {
          payload = {
            document: buffer,
            mimetype: media.mimetype || "application/octet-stream",
            fileName: media.fileName || "saved-file"
          };
        } else if (type === "audio") {
          payload = {
            audio: buffer,
            mimetype: media.mimetype || "audio/mpeg",
            ptt: Boolean(media.ptt)
          };
        } else {
          payload = { sticker: buffer };
        }

        await sock.sendMessage(chat, payload, { quoted: message });
      } catch (error) {
        console.error("Save media error:", error.message);
        await reply("Unable to retrieve or resend that media.");
      }

      break;
    }

    case "vv": {
      const quoted = getQuotedMessage(message);

      if (!quoted) {
        await reply("Reply to a view-once image or video with .vv.");
        break;
      }

      const content = quoted.message;
      const image = content.imageMessage;
      const video = content.videoMessage;
      const media = image || video;

      if (!media?.viewOnce) {
        await reply("The quoted message is not view-once image or video media.");
        break;
      }

      try {
        const type = image ? "image" : "video";
        const buffer = await downloadMedia(media, type);

        await sock.sendMessage(
          chat,
          type === "image"
            ? { image: buffer, caption: "View-once media" }
            : { video: buffer, caption: "View-once media" },
          { quoted: message }
        );
      } catch (error) {
        console.error("View-once download error:", error.message);
        await reply("Unable to retrieve this media.");
      }

      break;
    }

    case "ban": {
      if (!chat.endsWith("@g.us")) {
        await reply("This command can only be used in groups.");
        break;
      }

      const quoted = getQuotedMessage(message);

      const target =
        quoted?.context?.participant ||
        quoted?.context?.mentionedJid?.[0] ||
        unwrapMessage(message.message)
          .extendedTextMessage?.contextInfo?.mentionedJid?.[0];

      if (!target) {
        await reply("Mention or reply to the group member you want to ban.");
        break;
      }

      if (sameAccount(target, owner)) {
        await reply("You cannot ban the linked account.");
        break;
      }

      try {
        await sock.groupParticipantsUpdate(chat, [target], "remove");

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

        await reply("✅ Member removed and recorded in this bot's ban list.");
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

      const quoted = getQuotedMessage(message);

      const target =
        quoted?.context?.participant ||
        quoted?.context?.mentionedJid?.[0] ||
        unwrapMessage(message.message)
          .extendedTextMessage?.contextInfo?.mentionedJid?.[0];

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
        "✅ Removed from this bot's ban records. Add them back to the group manually if necessary."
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
