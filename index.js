
require("dotenv").config();

const express = require("express");
const mongoose = require("mongoose");

const {
  configurePairingServer
} = require("./pairing-server");

const {
  startUserSession,
  getSessionStatus,
  getAllSessions,
  restoreSessions
} = require("./session-manager");

const app = express();

const PORT = Number(process.env.PORT || 3000);
const MONGODB_URI = process.env.MONGODB_URI;
const MONGODB_DB = process.env.MONGODB_DB || "SCANTY_XMD";

// ==========================================
// EXPRESS CONFIGURATION
// ==========================================

app.use(express.json({ limit: "1mb" }));
app.use(express.urlencoded({ extended: true }));

// ==========================================
// CUSTOMER DATABASE
// ==========================================

const userSchema = new mongoose.Schema(
  {
    userId: {
      type: String,
      required: true,
      unique: true,
      index: true
    },

    phoneNumber: {
      type: String,
      required: true
    },

    status: {
      type: String,
      default: "pending"
    },

    settings: {
      prefix: {
        type: String,
        default: process.env.PREFIX || "."
      },

      botName: {
        type: String,
        default: process.env.BOT_NAME || "SCANTY XMD"
      }
    }
  },
  {
    timestamps: true
  }
);

const User =
  mongoose.models.User ||
  mongoose.model("User", userSchema);

// ==========================================
// PAIRING API
// ==========================================

app.post("/api/users/start", async (req, res) => {
  try {
    const phoneNumber = String(
      req.body.phoneNumber || ""
    ).replace(/\D/g, "");

    if (!phoneNumber || phoneNumber.length < 8 || phoneNumber.length > 15) {
      return res.status(400).json({
        success: false,
        error: "Enter a valid international phone number."
      });
    }

    const userId = `wa_${phoneNumber}`;

    let user = await User.findOne({ userId });

    if (!user) {
      user = await User.create({
        userId,
        phoneNumber,
        status: "pending"
      });
    } else {
      user.phoneNumber = phoneNumber;
      await user.save();
    }

    const result = await startUserSession(
      userId,
      phoneNumber
    );

    await User.updateOne(
      { userId },
      {
        $set: {
          status: result.status
        }
      }
    );

    return res.json({
      success: true,
      userId,
      phoneNumber,
      status: result.status,
      pairingCode: result.pairingCode || null,
      message: "WhatsApp session initialized."
    });

  } catch (error) {
    console.error("Pairing start error:", error);

    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ==========================================
// SESSION STATUS
// ==========================================

app.get("/api/users/:userId/status", async (req, res) => {
  try {
    const userId = req.params.userId;

    const status = getSessionStatus(userId);

    await User.updateOne(
      { userId },
      {
        $set: {
          status: status.status
        }
      }
    );

    return res.json({
      success: true,
      ...status
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ==========================================
// CONNECTED CUSTOMER LIST
// ==========================================

app.get("/api/users", async (req, res) => {
  try {
    const users = await User.find()
      .select("userId phoneNumber status createdAt")
      .lean();

    return res.json({
      success: true,
      total: users.length,
      users
    });

  } catch (error) {
    return res.status(500).json({
      success: false,
      error: error.message
    });
  }
});

// ==========================================
// LIVE SESSION SUMMARY
// ==========================================

app.get("/api/sessions", (req, res) => {
  return res.json({
    success: true,
    sessions: getAllSessions()
  });
});

// ==========================================
// HEALTH CHECK
// ==========================================

app.get("/health", (req, res) => {
  res.json({
    success: true,
    name: "SCANTY XMD",
    database:
      mongoose.connection.readyState === 1
        ? "connected"
        : "disconnected",
    uptime: process.uptime()
  });
});

// ==========================================
// START APPLICATION
// ==========================================

async function startApplication() {
  if (!MONGODB_URI) {
    throw new Error(
      "MONGODB_URI is missing from environment variables."
    );
  }

  await mongoose.connect(MONGODB_URI, {
    dbName: MONGODB_DB
  });

  console.log("SCANTY XMD MongoDB connected.");

  configurePairingServer({
    startUserSession,
    getSessionStatus
  });

  await restoreSessions();

  app.listen(PORT, "0.0.0.0", () => {
    console.log(
      `SCANTY XMD listening on port ${PORT}`
    );
  });
}

startApplication().catch(error => {
  console.error(
    "SCANTY XMD startup failed:",
    error
  );

  process.exit(1);
});

// ==========================================
// GRACEFUL SHUTDOWN
// ==========================================

async function shutdown() {
  console.log("SCANTY XMD shutting down...");

  try {
    const {
      stopUserSession
    } = require("./session-manager");

    const sessions = getAllSessions();

    await Promise.all(
      sessions.map(session =>
        stopUserSession(session.userId, false)
      )
    );

    await mongoose.disconnect();

    process.exit(0);
  } catch (error) {
    console.error("Shutdown error:", error);
    process.exit(1);
  }
}

process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
