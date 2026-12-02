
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

const sessionLocks = new Map();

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

async function withSessionLock(userId, operation) {
  const previous = sessionLocks.get(userId) || Promise.resolve();

  let release;

  const current = new Promise(resolve => {
    release = resolve;
  });

  sessionLocks.set(userId, current);

  await previous.catch(() => {});

  try {
    return await operation();
  } finally {
    release();

    if (sessionLocks.get(userId) === current) {
      sessionLocks.delete(userId);
    }
  }
}

async function createOrGetAuth(userId) {
  return withSessionLock(userId, async () => {
    let record = await WhatsAppAuth.findOne({ userId });

    if (record) return record;

    try {
      record = await WhatsAppAuth.create({
        userId,
        creds: encode(initAuthCreds()),
        keys: [],
        welcomeSent: false
      });

      return record;
    } catch (error) {
      // A concurrent process may have created this record.
      if (error.code === 11000) {
        const existing = await WhatsAppAuth.findOne({ userId });

        if (existing) return existing;
      }

      throw error;
    }
  });
}

async function useMongoAuthState(userId) {
  if (!userId) {
    throw new Error("A userId is required for MongoDB auth.");
  }

  const record = await createOrGetAuth(userId);

  const creds = decode(record.creds);
  const keyMap = new Map();

  for (const item of record.keys || []) {
    keyMap.set(
      `${item.type}:${item.id}`,
      decode(item.value)
    );
  }

  let saveQueue = Promise.resolve();

  async function persist() {
    const operation = async () => {
      const keys = [];

      for (const [compoundKey, value] of keyMap.entries()) {
        const separator = compoundKey.indexOf(":");

        const type = compoundKey.slice(0, separator);
        const id = compoundKey.slice(separator + 1);

        keys.push({
          type,
          id,
          value: encode(value)
        });
      }

      await WhatsAppAuth.updateOne(
        { userId },
        {
          $set: {
            creds: encode(creds),
            keys
          }
        },
        { upsert: false }
      );
    };

    saveQueue = saveQueue
      .catch(error => {
        console.error("Previous MongoDB save failed:", error.message);
      })
      .then(() => withSessionLock(userId, operation));

    return saveQueue;
  }

  const keyStore = {
    get: async (type, ids) => {
      const result = {};

      for (const id of ids) {
        const key = `${type}:${id}`;

        if (keyMap.has(key)) {
          result[id] = keyMap.get(key);
        }
      }

      return result;
    },

    set: async data => {
      for (const type of Object.keys(data)) {
        for (const id of Object.keys(data[type])) {
          const value = data[type][id];
          const key = `${type}:${id}`;

          if (value === null || value === undefined) {
            keyMap.delete(key);
          } else {
            keyMap.set(key, value);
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

  return withSessionLock(userId, async () => {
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
