const mongoose = require("mongoose");
const {
  initAuthCreds,
  BufferJSON,
  proto,
  makeCacheableSignalKeyStore
} = require("@whiskeysockets/baileys");

/*
|--------------------------------------------------------------------------
| MongoDB WhatsApp Auth Storage
|--------------------------------------------------------------------------
|
| Every user gets completely separate WhatsApp credentials and keys.
|
| userId → creds
| userId → keys
|
|--------------------------------------------------------------------------
*/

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

/*
|--------------------------------------------------------------------------
| SERIALIZATION
|--------------------------------------------------------------------------
*/

function serialize(value) {
  return JSON.parse(
    JSON.stringify(value, BufferJSON.replacer)
  );
}

function deserialize(value) {
  if (value == null) return value;

  return JSON.parse(
    JSON.stringify(value),
    BufferJSON.reviver
  );
}

/*
|--------------------------------------------------------------------------
| LOAD / CREATE AUTH STATE
|--------------------------------------------------------------------------
*/

async function useMongoAuthState(userId) {
  if (!userId) {
    throw new Error("userId is required for Mongo auth");
  }

  let record =
    await WhatsAppAuth.findOne({ userId }).lean();

  /*
  |--------------------------------------------------------------------------
  | CREATE NEW CREDENTIALS
  |--------------------------------------------------------------------------
  */

  if (!record) {
    const creds = initAuthCreds();

    record = await WhatsAppAuth.create({
      userId,
      creds: serialize(creds),
      keys: {}
    });

    record = record.toObject();
  }

  let creds = deserialize(record.creds);

  /*
  |--------------------------------------------------------------------------
  | SAVE CREDENTIALS
  |--------------------------------------------------------------------------
  */

  const saveCreds = async () => {
    await WhatsAppAuth.updateOne(
      { userId },
      {
        $set: {
          creds: serialize(creds)
        }
      },
      {
        upsert: true
      }
    );
  };

  /*
  |--------------------------------------------------------------------------
  | KEY STORE
  |--------------------------------------------------------------------------
  */

  const keys = {
    get: async (type, ids) => {
      const result = {};

      const current =
        await WhatsAppAuth.findOne(
          { userId },
          { [`keys.${type}`]: 1 }
        ).lean();

      const stored =
        current?.keys?.[type] || {};

      for (const id of ids) {
        if (stored[id]) {
          result[id] = deserialize(stored[id]);
        }
      }

      return result;
    },

    set: async (data) => {
      const update = {};

      for (const type of Object.keys(data)) {
        for (const id of Object.keys(data[type])) {
          const value = data[type][id];

          update[`keys.${type}.${id}`] =
            value
              ? serialize(value)
              : null;
        }
      }

      if (Object.keys(update).length) {
        await WhatsAppAuth.updateOne(
          { userId },
          {
            $set: update
          },
          {
            upsert: true
          }
        );
      }
    }
  };

  const signalKeyStore =
    makeCacheableSignalKeyStore(
      keys,
      console
    );

  return {
    state: {
      creds,
      keys: signalKeyStore
    },

    saveCreds
  };
}

/*
|--------------------------------------------------------------------------
| DELETE USER SESSION
|--------------------------------------------------------------------------
*/

async function deleteMongoAuth(userId) {
  if (!userId) return;

  await WhatsAppAuth.deleteOne({
    userId
  });
}

/*
|--------------------------------------------------------------------------
| CHECK SESSION
|--------------------------------------------------------------------------
*/

async function hasMongoAuth(userId) {
  const record =
    await WhatsAppAuth.exists({
      userId
    });

  return Boolean(record);
}

module.exports = {
  useMongoAuthState,
  deleteMongoAuth,
  hasMongoAuth
};
