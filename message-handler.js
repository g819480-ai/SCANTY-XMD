"use strict";

const mongoose = require("mongoose");
const baileys = require("@whiskeysockets/baileys");
const downloadContentFromMessage = baileys.downloadContentFromMessage;

const settingsSchema = new mongoose.Schema({
  userId: { type: String, required: true, unique: true },
  prefix: { type: String, default: "." },
  botName: { type: String, default: "SCANTY XMD" }
}, { timestamps: true });
const banSchema = new mongoose.Schema({
  userId: { type: String, required: true, index: true },
  groupJid: { type: String, required: true },
  targetJid: { type: String, required: true }
}, { timestamps: true });
const Settings = mongoose.models.ScantySettings || mongoose.model("ScantySettings", settingsSchema);
const Ban = mongoose.models.ScantyBan || mongoose.model("ScantyBan", banSchema);

function normalizeJid(jid) {
  if (!jid) return "";
  return String(jid).split("@")[0].split(":")[0].replace(/\D/g, "");
}
function sameAccount(first, second) {
  if (!first || !second) return false;
  if (first === second) return true;
  const a = normalizeJid(first);
  const b = normalizeJid(second);
  return Boolean(a && b && a === b);
}
const MEDIA_TYPES = { imageMessage: "image", videoMessage: "video", documentMessage: "document", audioMessage: "audio", stickerMessage: "sticker" };
function inspectAndUnwrapMessage(rawMessage) {
  if (!rawMessage || typeof rawMessage !== "object") return { message: null, isViewOnce: false };
  let current = rawMessage;
  let isViewOnce = false;
  for (let i = 0; i < 10; i++) {
    if (!current || typeof current !== "object") break;
    if (current.ephemeralMessage?.message) { current = current.ephemeralMessage.message; continue; }
    if (current.viewOnceMessage?.message) { isViewOnce = true; current = current.viewOnceMessage.message; continue; }
    if (current.viewOnceMessageV2?.message) { isViewOnce = true; current = current.viewOnceMessageV2.message; continue; }
    if (current.viewOnceMessageV2Extension?.message) { isViewOnce = true; current = current.viewOnceMessageV2Extension.message; continue; }
    if (current.documentWithCaptionMessage?.message) { current = current.documentWithCaptionMessage.message; continue; }
    if (current.editedMessage?.message) { current = current.editedMessage.message; continue; }
    break;
  }
  for (const key of Object.keys(MEDIA_TYPES)) if (current?.[key]?.viewOnce === true) isViewOnce = true;
  return { message: current, isViewOnce };
}
function unwrapMessage(message) { return inspectAndUnwrapMessage(message).message || {}; }
function getText(message) {
  const content = unwrapMessage(message.message);
  return (content.conversation || content.extendedTextMessage?.text || content.imageMessage?.caption || content.videoMessage?.caption || content.documentMessage?.caption || content.documentWithCaptionMessage?.message?.documentMessage?.caption || content.buttonsResponseMessage?.selectedButtonId || content.templateButtonReplyMessage?.selectedId || content.listResponseMessage?.singleSelectReply?.selectedRowId || content.interactiveResponseMessage?.nativeFlowResponseMessage?.paramsJson || "").trim();
}
function getContextInfo(content) {
  if (!content || typeof content !== "object") return null;
  for (const value of Object.values(content)) if (value?.contextInfo) return value.contextInfo;
  return null;
}
function getQuotedMessage(message) {
  const context = getContextInfo(unwrapMessage(message.message));
  if (!context?.quotedMessage) return null;
  const rawMessage = context.quotedMessage;
  const inspected = inspectAndUnwrapMessage(rawMessage);
  return { message: inspected.message || {}, rawMessage, isViewOnce: inspected.isViewOnce, context };
}
function extractMediaInfo(rawMessage) {
  const inspected = inspectAndUnwrapMessage(rawMessage);
  const content = inspected.message;
  if (!content) return { error: "UNWRAP_FAILED", isViewOnce: inspected.isViewOnce };
  const key = Object.keys(MEDIA_TYPES).find(item => content[item]);
  if (!key) return { error: "UNSUPPORTED_TYPE", isViewOnce: inspected.isViewOnce };
  const media = content[key];
  return { error: null, isViewOnce: inspected.isViewOnce, type: MEDIA_TYPES[key], media, mimetype: media.mimetype || null, caption: media.caption || "", fileName: media.fileName || null, ptt: Boolean(media.ptt), gifPlayback: Boolean(media.gifPlayback) };
}
async function downloadMediaBuffer(media, type) {
  if (typeof downloadContentFromMessage !== "function" || !media?.mediaKey) throw new Error("Quoted media is unavailable or has expired.");
  const stream = await downloadContentFromMessage(media, type);
  const chunks = [];
  for await (const chunk of stream) chunks.push(Buffer.from(chunk));
  const buffer = Buffer.concat(chunks);
  if (!buffer.length) throw new Error("Downloaded media is empty.");
  return buffer;
}
async function getSettings(userId) {
  return Settings.findOneAndUpdate({ userId }, { $setOnInsert: { userId } }, { upsert: true, new: true, setDefaultsOnInsert: true });
}

async function handleMessage(sock, message, session) {
  const startedAt = process.hrtime.bigint();
  try {
    if (!message?.message || !message.key) return;
    const chat = message.key.remoteJid;
    if (!chat || chat === "status@broadcast" || chat.endsWith("@newsletter")) return;
    const owner = session?.ownerJid || sock.user?.id;
    if (!owner) return;
    const sender = message.key.participant || (message.key.fromMe ? owner : chat);
    if (!sameAccount(sender, owner)) return;
    const text = getText(message);
    if (!text || !session?.userId) return;
    const settings = await getSettings(session.userId);
    const prefix = settings.prefix || ".";
    if (!text.startsWith(prefix)) return;
    const parts = text.slice(prefix.length).trim().split(/\s+/);
    const command = (parts.shift() || "").toLowerCase();
    const args = parts;
    if (!command) return;
    const reply = body => sock.sendMessage(chat, { text: body }, { quoted: message });

    switch (command) {
      case "ping": {
        const elapsedMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
        await reply(`🏓 Pong!\n\nResponse: ${elapsedMs.toFixed(2)} ms`);
        break;
      }
      case "alive":
        await reply(`╭━━〔 ${settings.botName} 〕━━╮\n┃ Status: Online ✅\n┃ Account: ${session.phoneNumber || "Connected"}\n┃ Prefix: ${prefix}\n╰━━━━━━━━━━━━━━━━━━╯`);
        break;
      case "menu":
        await reply(`╭━━〔 ${settings.botName} 〕━━╮\n┃\n┃ ${prefix}ping\n┃ ${prefix}alive\n┃ ${prefix}menu\n┃ ${prefix}settings\n┃ ${prefix}save\n┃ ${prefix}vv\n┃ ${prefix}ban @user\n┃ ${prefix}unban @user\n┃\n╰━━━━━━━━━━━━━━━━━━╯`);
        break;
      case "settings": {
        if (!args.length) {
          await reply(`⚙️ SETTINGS\n\nPrefix: ${settings.prefix}\nBot name: ${settings.botName}\n\nChange prefix:\n${prefix}settings prefix !\n\nChange name:\n${prefix}settings name My Bot`);
          break;
        }
        const option = args.shift().toLowerCase();
        if (option === "prefix") {
          const next = args[0];
          if (!next || next.length > 3 || /\s/.test(next)) { await reply("Provide a prefix of 1–3 characters."); break; }
          settings.prefix = next;
          await settings.save();
          await reply(`✅ Prefix changed to: ${next}`);
          break;
        }
        if (option === "name") {
          const next = args.join(" ").trim();
          if (!next || next.length > 40) { await reply("Provide a bot name of up to 40 characters."); break; }
          settings.botName = next;
          await settings.save();
          await reply(`✅ Bot name changed to: ${next}`);
          break;
        }
        await reply("Unknown setting. Type .settings to see options.");
        break;
      }
      case "save":
      case "vv": {
        const quoted = getQuotedMessage(message);
        if (!quoted) { await reply(`Reply to an image, video, document, audio or sticker with ${prefix}${command}.`); break; }
        const info = extractMediaInfo(quoted.rawMessage);
        if (command === "vv" && !info.isViewOnce) { await reply("⚠️ The quoted message is not a view-once photo or video."); break; }
        if (info.error || (command === "vv" && !["image", "video"].includes(info.type))) { await reply("⚠️ This quoted media type is not supported."); break; }
        try {
          const buffer = await downloadMediaBuffer(info.media, info.type);
          let payload;
          if (info.type === "image") payload = { image: buffer, caption: info.caption || (command === "vv" ? "View-once media" : "📥 Saved media"), ...(info.mimetype ? { mimetype: info.mimetype } : {}) };
          else if (info.type === "video") payload = { video: buffer, caption: info.caption || (command === "vv" ? "View-once media" : "📥 Saved media"), mimetype: info.mimetype || "video/mp4", ...(info.gifPlayback ? { gifPlayback: true } : {}) };
          else if (info.type === "document" && command === "save") payload = { document: buffer, mimetype: info.mimetype || "application/octet-stream", fileName: info.fileName || `saved-file-${Date.now()}`, ...(info.caption ? { caption: info.caption } : {}) };
          else if (info.type === "audio" && command === "save") payload = { audio: buffer, mimetype: info.mimetype || (info.ptt ? "audio/ogg; codecs=opus" : "audio/mpeg"), ptt: info.ptt };
          else if (info.type === "sticker" && command === "save") payload = { sticker: buffer };
          else { await reply("⚠️ This media type is not supported."); break; }
          await sock.sendMessage(chat, payload, { quoted: message });
        } catch (error) {
          console.error(`[SCANTY XMD] .${command} failed:`, error.message);
          await reply("❌ Unable to retrieve this media. It may have expired or its decryption key may be unavailable.");
        }
        break;
      }
      case "ban":
      case "unban": {
        if (!chat.endsWith("@g.us")) { await reply("This command can only be used in groups."); break; }
        const quoted = getQuotedMessage(message);
        const context = getContextInfo(unwrapMessage(message.message));
        const target = quoted?.context?.participant || quoted?.context?.mentionedJid?.[0] || context?.mentionedJid?.[0];
        if (!target) { await reply("Mention or reply to the group member."); break; }
        if (command === "ban") {
          if (sameAccount(target, owner)) { await reply("You cannot ban the linked account."); break; }
          try {
            await sock.groupParticipantsUpdate(chat, [target], "remove");
            await Ban.updateOne({ userId: session.userId, groupJid: chat, targetJid: target }, { $setOnInsert: { userId: session.userId, groupJid: chat, targetJid: target } }, { upsert: true });
            await reply("✅ Member removed and recorded in this bot's ban list.");
          } catch (error) { await reply(`Ban failed: ${error.message}`); }
        } else {
          await Ban.deleteOne({ userId: session.userId, groupJid: chat, targetJid: target });
          await reply("✅ Removed from this bot's ban records. Add them back to the group manually if necessary.");
        }
        break;
      }
      default: break;
    }
  } catch (error) {
    console.error("[SCANTY XMD] Unhandled message-handler error:", error.message);
  }
}
module.exports = { handleMessage, Settings, Ban };
