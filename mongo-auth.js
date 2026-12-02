"use strict";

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

function encode(value) {
  return JSON.parse(JSON.stringify(value, BufferJSON.replacer));
}
function decode(value) {
  return JSON.parse(JSON.stringify(value), BufferJSON.reviver);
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
      return await WhatsAppAuth.create({ userId, creds: encode(initAuthCreds()), keys: [], welcomeSent: false });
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
  const record = await createOrGetAuth(userId);
  const creds = decode(record.creds);
  const keyMap = new Map();
  const dirtyKeys = new Map();
  for (const item of record.keys || []) keyMap.set(keyName(item.type, item.id), decode(item.value));
  let saveQueue = Promise.resolve();

  async function persist() {
    // Serialize writes and snapshot mutations so a concurrent key update is never cleared accidentally.
    const operation = async () => {
      const pending = new Map(dirtyKeys);
      const latest = await WhatsAppAuth.findOne({ userId }, { keys: 1 }).lean();
      if (!latest) throw new Error("MongoDB auth record is unavailable.");
      const merged = new Map();
      for (const item of latest.keys || []) merged.set(keyName(item.type, item.id), item.value);
      for (const [compound, value] of pending) {
        if (value === null) merged.delete(compound);
        else merged.set(compound, encode(value));
      }
      const keys = [...merged].map(([compound, value]) => ({ ...splitKeyName(compound), value }));
      const result = await WhatsAppAuth.updateOne({ userId }, { $set: { creds: encode(creds), keys } });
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

async function rekeyMongoAuth(fromUserId, toUserId) {
  if (!fromUserId || !toUserId || fromUserId === toUserId) return false;
  const [first, second] = [fromUserId, toUserId].sort();
  return withUserLock(first, () => withUserLock(second, async () => {
    const target = await WhatsAppAuth.exists({ userId: toUserId });
    if (target) return false;
    try {
      const result = await WhatsAppAuth.updateOne({ userId: fromUserId }, { $set: { userId: toUserId } });
      return Boolean(result.matchedCount);
    } catch (error) {
      if (error.code === 11000) return false;
      throw error;
    }
  }));
}

async function deleteMongoAuth(userId) {
  if (!userId) throw new Error("A userId is required.");
  return withUserLock(userId, () => WhatsAppAuth.deleteOne({ userId }));
}
async function hasMongoAuth(userId) { return Boolean(await WhatsAppAuth.exists({ userId })); }
async function getMongoAuth(userId) { return WhatsAppAuth.findOne({ userId }).lean(); }
async function listMongoUsers() {
  return WhatsAppAuth.find({}, { userId: 1, phoneNumber: 1, ownerJid: 1, "creds.registered": 1, welcomeSent: 1, createdAt: 1, updatedAt: 1 }).lean();
}
async function markWelcomeSent(userId) {
  return WhatsAppAuth.updateOne({ userId, welcomeSent: { $ne: true } }, { $set: { welcomeSent: true } });
}

module.exports = { useMongoAuthState, deleteMongoAuth, hasMongoAuth, getMongoAuth, listMongoUsers, markWelcomeSent, rekeyMongoAuth, WhatsAppAuth };
