
"use strict";

const mongoose = require("mongoose");

const {
  initAuthCreds,
  BufferJSON,
  makeCacheableSignalKeyStore
} = require("@whiskeysockets/baileys");

const P = require("pino");

const authSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      unique: true,
      index: true
    },
    phoneNumber: {
      type: String,
      default: null
    },
    ownerJid: {
      type: String,
      default: null
    },
    creds: {
      type: mongoose.Schema.Types.Mixed,
      required: true
    },
    keys: {
      type: [
        {
          type: String,
          id: String,
          value: mongoose.Schema.Types.Mixed
        }
      ],
      default: []
    },
    welcomeSent: {
      type: Boolean,
      default: false
    }
  },
  {
    timestamps: true,
    minimize: false
  }
);

const WhatsAppAuth =
  mongoose.models.WhatsAppAuth ||
  mongoose.model("WhatsAppAuth", authSchema);

const logger = P({
  level: process.env.LOG_LEVEL || "silent"
});

// Serializes MongoDB operations for each user within this process.
const userLocks = new Map();

function encode(value) {
  return JSON.parse(
    JSON.stringify(value, BufferJSON.replacer)
  );
}

function decode(value) {
  return JSON.parse(
    JSON.stringify(value),
    BufferJSON.reviver
  );
}

async function withUserLock(userId, operation) {
  const previous = userLocks.get(userId) || Promise.resolve();

  let release;

  const current = new Promise(resolve => {
    release = resolve;
  });

  userLocks.set(userId, current);

  await previous.catch(() => {});

  try {
    return await operation();
  } finally {
    release();

    if (userLocks.get(userId) === current) {
      userLocks.delete(userId);
    }
  }
}

async function createOrGetAuth(userId) {
  return withUserLock(userId, async () => {
    let record = await WhatsAppAuth.findOne({ userId });

    if (record) return record;

    try {
      return await WhatsAppAuth.create({
        userId,
        creds: encode(initAuthCreds()),
        keys: [],
        welcomeSent: false
      });
    } catch (error) {
      if (error.code === 11000) {
        const existing = await WhatsAppAuth.findOne({ userId });

        if (existing) return existing;
      }

      throw error;
    }
  });
}

function keyName(type, id) {
  return `${type}:${id}`;
}

function splitKeyName(value) {
  const separator = value.indexOf(":");

  return {
    type: value.slice(0, separator),
    id: value.slice(separator + 1)
  };
}

async function useMongoAuthState(userId) {
  if (!userId || typeof userId !== "string") {
    throw new Error("A valid userId is required for MongoDB auth.");
  }

  const record = await createOrGetAuth(userId);

  const creds = decode(record.creds);
  const keyMap = new Map();
  const dirtyKeys = new Map();

  for (const item of record.keys || []) {
    keyMap.set(
      keyName(item.type, item.id),
      decode(item.value)
    );
  }

  let saveQueue = Promise.resolve();

  async function persist() {
    const operation = async () => {
      // Read the latest database keys before applying local changes.
      // This avoids replacing unrelated keys with an old snapshot.
      const latest = await WhatsAppAuth.findOne(
        { userId },
        { keys: 1 }
      ).lean();

      if (!latest) {
        throw new Error(`MongoDB auth record not found for ${userId}`);
      }

      const mergedKeys = new Map();

      for (const item of latest.keys || []) {
        mergedKeys.set(
          keyName(item.type, item.id),
          item.value
        );
      }

      for (const [compoundKey, value] of dirtyKeys.entries()) {
        if (value === null) {
          mergedKeys.delete(compoundKey);
        } else {
          mergedKeys.set(compoundKey, encode(value));
        }
      }

      const keys = [];

      for (const [compoundKey, value] of mergedKeys.entries()) {
        const { type, id } = splitKeyName(compoundKey);

        keys.push({
          type,
          id,
          value
        });
      }

      const result = await WhatsAppAuth.updateOne(
        { userId },
        {
          $set: {
            creds: encode(creds),
            keys
          }
        }
      );

      if (!result.matchedCount) {
        throw new Error(`Failed to update MongoDB auth for ${userId}`);
      }

      // Only clear changes after a successful database write.
      dirtyKeys.clear();
    };

    saveQueue = saveQueue
      .catch(error => {
        console.error(
          "Previous MongoDB auth save failed:",
          error.message
        );
      })
      .then(() => withUserLock(userId, operation));

    return saveQueue;
  }

  const keyStore = {
    get: async (type, ids) => {
      const result = {};

      for (const id of ids) {
        const compoundKey = keyName(type, id);

        if (keyMap.has(compoundKey)) {
          result[id] = keyMap.get(compoundKey);
        }
      }

      return result;
    },

    set: async data => {
      for (const type of Object.keys(data)) {
        for (const id of Object.keys(data[type])) {
          const value = data[type][id];
          const compoundKey = keyName(type, id);

          if (value === null || value === undefined) {
            keyMap.delete(compoundKey);
            dirtyKeys.set(compoundKey, null);
          } else {
            keyMap.set(compoundKey, value);
            dirtyKeys.set(compoundKey, value);
          }
        }
      }

      await persist();
    }
  };

  return {
    state: {
      creds,
      keys: makeCacheableSignalKeyStore(keyStore, logger)
    },
    saveCreds: persist
  };
}

async function deleteMongoAuth(userId) {
  if (!userId) {
    throw new Error("A userId is required.");
  }

  return withUserLock(userId, async () => {
    return WhatsAppAuth.deleteOne({ userId });
  });
}

async function hasMongoAuth(userId) {
  return Boolean(
    await WhatsAppAuth.exists({ userId })
  );
}

async function getMongoAuth(userId) {
  return WhatsAppAuth.findOne({ userId }).lean();
}

async function listMongoUsers() {
  return WhatsAppAuth.find(
    {},
    {
      userId: 1,
      phoneNumber: 1,
      ownerJid: 1,
      "creds.registered": 1,
      welcomeSent: 1,
      createdAt: 1,
      updatedAt: 1
    }
  ).lean();
}

async function markWelcomeSent(userId) {
  return WhatsAppAuth.updateOne(
    { userId },
    {
      $set: {
        welcomeSent: true
      }
    }
  );
}

module.exports = {
  useMongoAuthState,
  deleteMongoAuth,
  hasMongoAuth,
  getMongoAuth,
  listMongoUsers,
  markWelcomeSent,
  WhatsAppAuth
};
