"use strict";

const crypto = require("crypto");
const mongoose = require("mongoose");
const { initAuthCreds, BufferJSON, makeCacheableSignalKeyStore } = require("@whiskeysockets/baileys");
const P = require("pino");

const authSchema = new mongoose.Schema({
  userId: { type: String, required: true, unique: true, index: true },
  phoneNumber: { type: String, default: null },
  ownerJid: { type: String, default: null },
  creds: { type: mongoose.Schema.Types.Mixed, required: true },
  keys: { type: [{ type: String, id: String, value: mongoose.Schema.Types.Mixed }], default: [] },
  welcomeSent: { type: Boolean, default: false }
}, { timestamps: true, minimize: false });

const WhatsAppAuth = mongoose.models.WhatsAppAuth || mongoose.model("WhatsAppAuth", authSchema);
const logger = P({ level: process.env.LOG_LEVEL || "silent" });
const userLocks = new Map();
const ENVELOPE_VERSION = "scanty-aes-256-gcm-v1";

function encryptionKey(userId) {
  const secret = process.env.AUTH_ENCRYPTION_KEY;
  if (!secret || secret.length < 32) {
    throw new Error("AUTH_ENCRYPTION_KEY must be configured with at least 32 characters.");
  }
  return Buffer.from(crypto.hkdfSync("sha256", Buffer.from(secret), Buffer.from(userId), Buffer.from("SCANTY-XMD MongoDB auth v1"), 32));
}
function encode(value, userId) {
  const plain = Buffer.from(JSON.stringify(value, BufferJSON.replacer));
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", encryptionKey(userId), iv);
  const ciphertext = Buffer.concat([cipher.update(plain), cipher.final()]);
  return {
    __scantyAuth: ENVELOPE_VERSION,
    iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"),
    data: ciphertext.toString("base64")
  };
}
function decode(value, userId) {
  // Backward compatibility: old records were BufferJSON documents stored unencrypted.
  if (!value || value.__scantyAuth !== ENVELOPE_VERSION) {
    return JSON.parse(JSON.stringify(value), BufferJSON.reviver);
  }
  const decipher = crypto.createDecipheriv("aes-256-gcm", encryptionKey(userId), Buffer.from(value.iv, "base64"));
  decipher.setAuthTag(Buffer.from(value.tag, "base64"));
  const plain = Buffer.concat([decipher.update(Buffer.from(value.data, "base64")), decipher.final()]);
  return JSON.parse(plain.toString("utf8"), BufferJSON.reviver);
}
async function withUserLock(userId, operation) {
  const previous = userLocks.get(userId) || Promise.resolve();
  let release;
  const current = new Promise(resolve => { release = resolve; });
  userLocks.set(userId, current);
  await previous.catch(() => {});
  try { return await operation(); }
  finally {
    release();
    if (userLocks.get(userId) === current) userLocks.delete(userId);
  }
}

async function createOrGetAuth(userId) {
  return withUserLock(userId, async () => {
    const existing = await WhatsAppAuth.findOne({ userId });
    if (existing) return existing;
    try {
      return await WhatsAppAuth.create({ userId, creds: encode(initAuthCreds(), userId), keys: [], welcomeSent: false });
    } catch (error) {
      if (error.code === 11000) {
        const winner = await WhatsAppAuth.findOne({ userId });
        if (winner) return winner;
      }
      throw error;
    }
  });
}
function keyName(type, id) { return `${type}:${id}`; }
function splitKeyName(value) {
  const separator = value.indexOf(":");
  return { type: value.slice(0, separator), id: value.slice(separator + 1) };
}

async function useMongoAuthState(userId) {
  if (!userId || typeof userId !== "string") throw new Error("A valid userId is required for MongoDB auth.");
  encryptionKey(userId); // fail before creating or modifying records if the encryption key is unavailable
  const record = await createOrGetAuth(userId);
  const creds = decode(record.creds, userId);
  const keyMap = new Map();
  const dirtyKeys = new Map();
  for (const item of record.keys || []) keyMap.set(keyName(item.type, item.id), decode(item.value, userId));
  let saveQueue = Promise.resolve();

  async function persist() {
    const operation = async () => {
      const pending = new Map(dirtyKeys);
      const latest = await WhatsAppAuth.findOne({ userId }, { keys: 1 }).lean();
      if (!latest) throw new Error("MongoDB auth record is unavailable.");
      const merged = new Map();
      for (const item of latest.keys || []) merged.set(keyName(item.type, item.id), item.value);
      for (const [compound, value] of pending) {
        if (value === null) merged.delete(compound);
        else merged.set(compound, encode(value, userId));
      }
      const keys = [...merged].map(([compound, value]) => ({ ...splitKeyName(compound), value }));
      const result = await WhatsAppAuth.updateOne({ userId }, { $set: { creds: encode(creds, userId), keys } });
      if (!result.matchedCount) throw new Error("MongoDB auth record is unavailable.");
      for (const [compound, value] of pending) {
        if (dirtyKeys.has(compound) && dirtyKeys.get(compound) === value) dirtyKeys.delete(compound);
      }
    };
    const next = saveQueue.then(() => withUserLock(userId, operation));
    saveQueue = next.catch(() => {});
    return next;
  }
  const keyStore = {
    get: async (type, ids) => {
      const result = {};
      for (const id of ids) if (keyMap.has(keyName(type, id))) result[id] = keyMap.get(keyName(type, id));
      return result;
    },
    set: async data => {
      for (const type of Object.keys(data)) {
        for (const id of Object.keys(data[type])) {
          const compound = keyName(type, id);
          const value = data[type][id];
          if (value === null || value === undefined) { keyMap.delete(compound); dirtyKeys.set(compound, null); }
          else { keyMap.set(compound, value); dirtyKeys.set(compound, value); }
        }
      }
      await persist();
    }
  };
  return { state: { creds, keys: makeCacheableSignalKeyStore(keyStore, logger) }, saveCreds: persist };
}

// Atomic rename only; existing destination auth is never overwritten or merged.
// Session identity migration is intentionally not used for active sockets: each auth adapter
// is bound to its original userId, so runtime account identity is tracked by persisted ownerJid.
async function rekeyMongoAuth(fromUserId, toUserId) {
  if (!fromUserId || !toUserId || fromUserId === toUserId) return false;
  const source = await WhatsAppAuth.findOne({ userId: fromUserId }).lean();
  if (!source || await WhatsAppAuth.exists({ userId: toUserId })) return false;
  const creds = decode(source.creds, fromUserId);
  const keys = (source.keys || []).map(item => ({ type: item.type, id: item.id, value: encode(decode(item.value, fromUserId), toUserId) }));
  try {
    const result = await WhatsAppAuth.updateOne(
      { userId: fromUserId },
      { $set: { userId: toUserId, creds: encode(creds, toUserId), keys } }
    );
    return Boolean(result.matchedCount);
  } catch (error) {
    if (error.code === 11000) return false;
    throw error;
  }
}
async function deleteMongoAuth(userId) {
  if (!userId) throw new Error("A userId is required.");
  return withUserLock(userId, () => WhatsAppAuth.deleteOne({ userId }));
}
async function hasMongoAuth(userId) { return Boolean(await WhatsAppAuth.exists({ userId })); }
async function getMongoAuth(userId) { return WhatsAppAuth.findOne({ userId }).lean(); }
async function listMongoUsers() {
  const records = await WhatsAppAuth.find({}, { userId: 1, phoneNumber: 1, ownerJid: 1, creds: 1, welcomeSent: 1, createdAt: 1, updatedAt: 1 }).lean();
  return records.map(record => {
    try { return { ...record, creds: decode(record.creds, record.userId) }; }
    catch (error) { console.error("Unable to decrypt one saved auth record; preserving it:", error.message); return { ...record, creds: null }; }
  });
}
async function markWelcomeSent(userId) {
  return WhatsAppAuth.updateOne({ userId, welcomeSent: { $ne: true } }, { $set: { welcomeSent: true } });
}

module.exports = { useMongoAuthState, deleteMongoAuth, hasMongoAuth, getMongoAuth, listMongoUsers, markWelcomeSent, rekeyMongoAuth, WhatsAppAuth };
