
"use strict";

const mongoose = require("mongoose");
const baileys = require("@whiskeysockets/baileys");

const downloadContentFromMessage =
  baileys.downloadContentFromMessage;

// ============================================================
// MONGODB MODELS — EXISTING SCHEMA PRESERVED
// ============================================================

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

// ============================================================
// GENERAL HELPERS
// ============================================================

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

const MEDIA_TYPES = {
  imageMessage: "image",
  videoMessage: "video",
  documentMessage: "document",
  audioMessage: "audio",
  stickerMessage: "sticker"
};

// ============================================================
// MESSAGE UNWRAPPING
// Keeps view-once information BEFORE removing its wrapper.
// ============================================================

function inspectAndUnwrapMessage(rawMessage) {
  if (!rawMessage || typeof rawMessage !== "object") {
    return {
      message: null,
      isViewOnce: false
    };
  }

  let current = rawMessage;
  let isViewOnce = false;

  for (let i = 0; i < 10; i++) {
    if (!current || typeof current !== "object") break;

    if (current.ephemeralMessage?.message) {
      current = current.ephemeralMessage.message;
      continue;
    }

    if (current.viewOnceMessage?.message) {
      isViewOnce = true;
      current = current.viewOnceMessage.message;
      continue;
    }

    if (current.viewOnceMessageV2?.message) {
      isViewOnce = true;
      current = current.viewOnceMessageV2.message;
      continue;
    }

    if (current.viewOnceMessageV2Extension?.message) {
      isViewOnce = true;
      current = current.viewOnceMessageV2Extension.message;
      continue;
    }

    if (current.documentWithCaptionMessage?.message) {
      current = current.documentWithCaptionMessage.message;
      continue;
    }

    if (current.editedMessage?.message) {
      current = current.editedMessage.message;
      continue;
    }

    break;
  }

  for (const [key] of Object.entries(MEDIA_TYPES)) {
    if (current?.[key]?.viewOnce === true) {
      isViewOnce = true;
    }
  }

  return {
    message: current,
    isViewOnce
  };
}

function unwrapMessage(message) {
  return inspectAndUnwrapMessage(message).message || {};
}

// ============================================================
// TEXT EXTRACTION
// ============================================================

function getText(message) {
  const content = unwrapMessage(message.message);

  return (
    content.conversation ||
    content.extendedTextMessage?.text ||
    content.imageMessage?.caption ||
    content.videoMessage?.caption ||
    content.documentMessage?.caption ||
    content.documentWithCaptionMessage?.message
      ?.documentMessage?.caption ||
    content.buttonsResponseMessage?.selectedButtonId ||
    content.templateButtonReplyMessage?.selectedId ||
    content.listResponseMessage?.singleSelectReply?.selectedRowId ||
    content.interactiveResponseMessage
      ?.nativeFlowResponseMessage?.paramsJson ||
    ""
  ).trim();
}

// ============================================================
// QUOTED MESSAGE EXTRACTION
// ============================================================

function getContextInfo(content) {
  if (!content || typeof content !== "object") return null;

  for (const value of Object.values(content)) {
    if (value?.contextInfo) {
      return value.contextInfo;
    }
  }

  return null;
}

function getQuotedMessage(message) {
  const content = unwrapMessage(message.message);
  const context = getContextInfo(content);

  if (!context?.quotedMessage) return null;

  // Keep the original quoted message so view-once wrappers
  // can be detected before they are removed.
  const rawQuotedMessage = context.quotedMessage;

  const inspected = inspectAndUnwrapMessage(rawQuotedMessage);

  return {
    message: inspected.message || {},
    rawMessage: rawQuotedMessage,
    isViewOnce: inspected.isViewOnce,
    context
  };
}

// ============================================================
// MEDIA EXTRACTION
// ============================================================

function getMediaType(content) {
  if (!content || typeof content !== "object") return null;

  for (const [messageKey, downloadType] of Object.entries(MEDIA_TYPES)) {
    if (content[messageKey]) return downloadType;
  }

  return null;
}

function getMediaPayload(content, type) {
  if (!content) return null;

  const messageKey = Object.keys(MEDIA_TYPES).find(
    key => MEDIA_TYPES[key] === type
  );

  return messageKey ? content[messageKey] || null : null;
}

function extractMediaInfo(rawQuotedMessage) {
  const inspected = inspectAndUnwrapMessage(rawQuotedMessage);
  const content = inspected.message;

  if (!content) {
    return {
      error: "UNWRAP_FAILED",
      isViewOnce: inspected.isViewOnce
    };
  }

  const type = getMediaType(content);

  if (!type) {
    return {
      error: "UNSUPPORTED_TYPE",
      detectedType: Object.keys(content).find(
        key => key.endsWith("Message")
      ) || "unknown",
      isViewOnce: inspected.isViewOnce
    };
  }

  const media = getMediaPayload(content, type);

  if (!media) {
    return {
      error: "MEDIA_NOT_FOUND",
      isViewOnce: inspected.isViewOnce
    };
  }

  return {
    error: null,
    isViewOnce: inspected.isViewOnce,
    type,
    media,
    mimetype: media.mimetype || null,
    caption: media.caption || "",
    fileName: media.fileName || null,
    ptt: Boolean(media.ptt),
    gifPlayback: Boolean(media.gifPlayback)
  };
}

// ============================================================
// MEDIA DOWNLOAD
// ============================================================

async function downloadMediaBuffer(media, type, command) {
  if (typeof downloadContentFromMessage !== "function") {
    throw new Error(
      "Baileys downloadContentFromMessage is unavailable."
    );
  }

  if (!media) {
    throw new Error("Media object is missing.");
  }

  if (!media.mediaKey) {
    throw new Error(
      "The quoted media has no mediaKey. Ask the sender to resend it."
    );
  }

  try {
    // Baileys 6.7.x expects image, video, document, audio or sticker.
    const stream = await downloadContentFromMessage(media, type);
    const chunks = [];

    for await (const chunk of stream) {
      chunks.push(Buffer.from(chunk));
    }

    const buffer = Buffer.concat(chunks);

    if (!buffer.length) {
      throw new Error("Downloaded media is empty.");
    }

    return buffer;
  } catch (error) {
    console.error(
      `[SCANTY XMD] ${command} media download failed:`,
      {
        type,
        message: error.message,
        code: error.code || null,
        hasMediaKey: Boolean(media.mediaKey),
        hasDirectPath: Boolean(media.directPath),
        hasUrl: Boolean(media.url),
        mimetype: media.mimetype || null
      }
    );

    throw error;
  }
}

// ============================================================
// MONGODB SETTINGS
// ============================================================

async function getSettings(userId) {
  return Settings.findOneAndUpdate(
    { userId },
    { $setOnInsert: { userId } },
    {
      upsert: true,
      new: true,
      setDefaultsOnInsert: true
    }
  );
}

// ============================================================
// MAIN MESSAGE HANDLER
// ============================================================

async function handleMessage(sock, message, session) {
  try {
    if (!message?.message || !message.key) return;

    const chat = message.key.remoteJid;

    if (
      !chat ||
      chat === "status@broadcast" ||
      chat.endsWith("@newsletter")
    ) {
      return;
    }

    // Preserve the existing linked-account ownership check.
    const owner = session?.ownerJid || sock.user?.id;

    if (!owner) return;

    const sender = message.key.participant || (
      message.key.fromMe ? owner : chat
    );

    if (!sameAccount(sender, owner)) return;

    const text = getText(message);
    if (!text) return;

    if (!session?.userId) {
      console.error(
        "[SCANTY XMD] Message received without session.userId."
      );
      return;
    }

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

      // ------------------------------------------------------
      // PING
      // ------------------------------------------------------

      case "ping": {
        const start = Date.now();

        await reply(
          `🏓 Pong!\n\nResponse: ${Date.now() - start} ms`
        );
        break;
      }

      // ------------------------------------------------------
      // ALIVE
      // ------------------------------------------------------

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

      // ------------------------------------------------------
      // MENU
      // ------------------------------------------------------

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

      // ------------------------------------------------------
      // SETTINGS
      // ------------------------------------------------------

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

        await reply(
          "Unknown setting. Type .settings to see options."
        );
        break;
      }

      // ------------------------------------------------------
      // SAVE — IMAGES, VIDEOS, DOCUMENTS, AUDIO, STICKERS
      // ------------------------------------------------------

      case "save": {
        const quoted = getQuotedMessage(message);

        if (!quoted) {
          await reply(
            `Reply to an image, video, document, audio or sticker with ${prefix}save.`
          );
          break;
        }

        const mediaInfo = extractMediaInfo(quoted.rawMessage);

        if (mediaInfo.error) {
          await reply(
            "⚠️ I couldn't find supported media in that quoted message."
          );
          break;
        }

        try {
          const buffer = await downloadMediaBuffer(
            mediaInfo.media,
            mediaInfo.type,
            "save"
          );

          let payload;

          switch (mediaInfo.type) {
            case "image":
              payload = {
                image: buffer,
                caption: mediaInfo.caption || "📥 Saved media"
              };
              if (mediaInfo.mimetype) {
                payload.mimetype = mediaInfo.mimetype;
              }
              break;

            case "video":
              payload = {
                video: buffer,
                caption: mediaInfo.caption || "📥 Saved media",
                mimetype: mediaInfo.mimetype || "video/mp4"
              };
              if (mediaInfo.gifPlayback) {
                payload.gifPlayback = true;
              }
              break;

            case "document":
              payload = {
                document: buffer,
                mimetype:
                  mediaInfo.mimetype || "application/octet-stream",
                fileName:
                  mediaInfo.fileName || `saved-file-${Date.now()}`
              };
              if (mediaInfo.caption) {
                payload.caption = mediaInfo.caption;
              }
              break;

            case "audio":
              payload = {
                audio: buffer,
                mimetype:
                  mediaInfo.mimetype ||
                  (mediaInfo.ptt
                    ? "audio/ogg; codecs=opus"
                    : "audio/mpeg"),
                ptt: mediaInfo.ptt
              };
              break;

            case "sticker":
              payload = { sticker: buffer };
              break;

            default:
              await reply("⚠️ This media type is not supported.");
              break;
          }

          if (payload) {
            await sock.sendMessage(
              chat,
              payload,
              { quoted: message }
            );
          }
        } catch (error) {
          console.error(
            "[SCANTY XMD] .save command failed:",
            error
          );

          await reply(
            "❌ Unable to retrieve or resend that media. Ask the sender to resend it if the media has expired."
          );
        }

        break;
      }

      // ------------------------------------------------------
      // VV — VIEW-ONCE IMAGE AND VIDEO
      // ------------------------------------------------------

      case "vv": {
        const quoted = getQuotedMessage(message);

        if (!quoted) {
          await reply(
            `Reply to a view-once photo or video with ${prefix}vv.`
          );
          break;
        }

        // Inspect the original quoted message BEFORE unwrapping.
        const mediaInfo = extractMediaInfo(quoted.rawMessage);

        if (!mediaInfo.isViewOnce) {
          await reply(
            "⚠️ The quoted message is not a view-once photo or video."
          );
          break;
        }

        if (
          mediaInfo.error ||
          !["image", "video"].includes(mediaInfo.type)
        ) {
          await reply(
            "⚠️ Only view-once photos and videos are supported."
          );
          break;
        }

        try {
          const buffer = await downloadMediaBuffer(
            mediaInfo.media,
            mediaInfo.type,
            "vv"
          );

          const payload =
            mediaInfo.type === "image"
              ? {
                  image: buffer,
                  caption: mediaInfo.caption || "View-once media"
                }
              : {
                  video: buffer,
                  caption: mediaInfo.caption || "View-once media",
                  mimetype: mediaInfo.mimetype || "video/mp4"
                };

          await sock.sendMessage(
            chat,
            payload,
            { quoted: message }
          );
        } catch (error) {
          console.error(
            "[SCANTY XMD] .vv command failed:",
            error
          );

          await reply(
            "❌ Unable to retrieve this view-once media. The media may have expired or its decryption key may be unavailable."
          );
        }

        break;
      }

      // ------------------------------------------------------
      // BAN
      // ------------------------------------------------------

      case "ban": {
        if (!chat.endsWith("@g.us")) {
          await reply(
            "This command can only be used in groups."
          );
          break;
        }

        const quoted = getQuotedMessage(message);
        const incoming = unwrapMessage(message.message);
        const context = getContextInfo(incoming);

        const target =
          quoted?.context?.participant ||
          quoted?.context?.mentionedJid?.[0] ||
          context?.mentionedJid?.[0];

        if (!target) {
          await reply(
            "Mention or reply to the group member you want to ban."
          );
          break;
        }

        if (sameAccount(target, owner)) {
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

          await reply(
            "✅ Member removed and recorded in this bot's ban list."
          );
        } catch (error) {
          await reply(`Ban failed: ${error.message}`);
        }

        break;
      }

      // ------------------------------------------------------
      // UNBAN
      // ------------------------------------------------------

      case "unban": {
        if (!chat.endsWith("@g.us")) {
          await reply(
            "This command can only be used in groups."
          );
          break;
        }

        const quoted = getQuotedMessage(message);
        const incoming = unwrapMessage(message.message);
        const context = getContextInfo(incoming);

        const target =
          quoted?.context?.participant ||
          quoted?.context?.mentionedJid?.[0] ||
          context?.mentionedJid?.[0];

        if (!target) {
          await reply(
            "Mention or reply to the member you want to unban."
          );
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
  } catch (error) {
    console.error(
      "[SCANTY XMD] Unhandled message-handler error:",
      error
    );
  }
}

// ============================================================
// EXPORTS — EXISTING EXPORT STRUCTURE PRESERVED
// ============================================================

module.exports = {
  handleMessage,
  Settings,
  Ban
};
