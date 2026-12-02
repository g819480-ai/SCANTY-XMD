// mongo-auth.js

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

    creds: {
      type: mongoose.Schema.Types.Mixed,
      required: true
    },

    keys: {
      type: mongoose.Schema.Types.Mixed,
      default: {}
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

function serialize(data) {
  return JSON.parse(
    JSON.stringify(data, BufferJSON.replacer)
  );
}

function deserialize(data) {
  return JSON.parse(
    JSON.stringify(data),
    BufferJSON.reviver
  );
}

async function useMongoAuthState(userId) {
  let record = await WhatsAppAuth.findOne({ userId }).lean();

  if (!record) {
    record = {
      userId,
      creds: serialize(initAuthCreds()),
      keys: {}
    };

    await WhatsAppAuth.create(record);
  }

  let creds = deserialize(record.creds || serialize(initAuthCreds()));
  let keys = deserialize(record.keys || {});

  const saveCreds = async () => {
    await WhatsAppAuth.updateOne(
      { userId },
      {
        $set: {
          creds: serialize(creds),
          keys: serialize(keys)
        }
      },
      {
        upsert: true
      }
    );
  };

  const state = {
    creds,

    keys: makeCacheableSignalKeyStore(
      {
        get: async (type, ids) => {
          const result = {};

          for (const id of ids) {
            const value =
              keys?.[type]?.[id];

            if (value !== undefined && value !== null) {
              result[id] = value;
            }
          }

          return result;
        },

        set: async (data) => {
          for (const type of Object.keys(data)) {
            if (!keys[type]) {
              keys[type] = {};
            }

            for (const id of Object.keys(data[type])) {
              const value = data[type][id];

              if (value === null || value === undefined) {
                delete keys[type][id];
              } else {
                keys[type][id] = value;
              }
            }
          }

          await saveCreds();
        }
      },
      logger
    )
  };

  return {
    state,
    saveCreds
  };
}

async function deleteMongoAuth(userId) {
  await WhatsAppAuth.deleteOne({
    userId
  });
}

async function hasMongoAuth(userId) {
  const record = await WhatsAppAuth.findOne(
    { userId },
    { _id: 1 }
  ).lean();

  return !!record;
}

async function getMongoAuth(userId) {
  return WhatsAppAuth.findOne({
    userId
  }).lean();
}

async function listMongoUsers() {
  return WhatsAppAuth.find(
    {},
    {
      userId: 1,
      "creds.registered": 1,
      createdAt: 1,
      updatedAt: 1
    }
  ).lean();
}

module.exports = {
  useMongoAuthState,
  deleteMongoAuth,
  hasMongoAuth,
  getMongoAuth,
  listMongoUsers,
  WhatsAppAuth
};
