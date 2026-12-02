const express = require("express");
const path = require("path");

const app = express();

app.use(express.json());
app.use(express.urlencoded({ extended: true }));

const PORT = process.env.PORT || 3000;
const BOT_NAME = process.env.BOT_NAME || "SCANTY XMD";

const WELCOME_IMAGE =
  "https://i.ibb.co/q3Ygtv02/welcome.jpg";

const DEVELOPER = "233538573022";

/*
|--------------------------------------------------------------------------
| SESSION MANAGER
|--------------------------------------------------------------------------
|
| index.js will provide these functions.
|
*/

let startUserSession = null;
let getSessionStatus = null;

function configurePairingServer(manager) {
  startUserSession = manager.startUserSession;
  getSessionStatus = manager.getSessionStatus;
}

/*
|--------------------------------------------------------------------------
| HOME / PAIRING PAGE
|--------------------------------------------------------------------------
*/

app.get("/", (req, res) => {
  res.send(`
<!DOCTYPE html>
<html lang="en">

<head>

<meta charset="UTF-8">

<meta
  name="viewport"
  content="width=device-width, initial-scale=1.0"
>

<title>${BOT_NAME} Pair</title>

<style>

* {
  box-sizing: border-box;
}

body {
  margin: 0;
  min-height: 100vh;
  font-family:
    -apple-system,
    BlinkMacSystemFont,
    "Segoe UI",
    sans-serif;

  background:
    radial-gradient(
      circle at top,
      #172554 0%,
      #020617 55%,
      #000 100%
    );

  color: white;

  display: flex;
  align-items: center;
  justify-content: center;

  padding: 20px;
}

.card {
  width: 100%;
  max-width: 430px;

  background: rgba(15, 23, 42, 0.92);

  border: 1px solid rgba(255,255,255,0.08);

  border-radius: 22px;

  padding: 25px;

  text-align: center;

  box-shadow:
    0 25px 80px rgba(0,0,0,0.45);
}

.logo {
  width: 100%;
  border-radius: 16px;
  margin-bottom: 20px;
}

h1 {
  margin: 5px 0;
  font-size: 27px;
}

.subtitle {
  color: #94a3b8;
  font-size: 14px;
  line-height: 1.6;
}

input {
  width: 100%;

  padding: 15px;

  margin-top: 18px;

  border-radius: 12px;

  border: 1px solid #334155;

  outline: none;

  background: #020617;

  color: white;

  font-size: 16px;
}

input:focus {
  border-color: #22c55e;
}

button {
  width: 100%;

  margin-top: 12px;

  padding: 15px;

  border: 0;

  border-radius: 12px;

  background: #22c55e;

  color: #052e16;

  font-size: 16px;

  font-weight: 800;

  cursor: pointer;
}

button:disabled {
  opacity: .55;
  cursor: not-allowed;
}

.code {
  display: none;

  margin-top: 20px;

  padding: 18px;

  border-radius: 14px;

  background: #020617;

  border: 1px dashed #22c55e;
}

.code-label {
  color: #94a3b8;
  font-size: 12px;
  margin-bottom: 8px;
}

.code-value {
  color: #4ade80;

  font-size: 28px;

  font-weight: 900;

  letter-spacing: 5px;
}

.instructions {
  display: none;

  margin-top: 15px;

  padding: 14px;

  border-radius: 12px;

  background: rgba(34,197,94,.08);

  color: #cbd5e1;

  font-size: 13px;

  line-height: 1.6;
}

.footer {
  margin-top: 20px;

  color: #64748b;

  font-size: 12px;
}

</style>

</head>

<body>

<div class="card">

<img
  class="logo"
  src="${WELCOME_IMAGE}"
  alt="${BOT_NAME}"
>

<h1>${BOT_NAME}</h1>

<div class="subtitle">
  Connect your WhatsApp to your Mini Bot
</div>

<input
  id="phone"
  type="tel"
  inputmode="numeric"
  autocomplete="tel"
  placeholder="233XXXXXXXXXX"
/>

<button id="pairButton" onclick="getPairingCode()">
  Get Pairing Code
</button>

<div id="codeBox" class="code">

  <div class="code-label">
    YOUR WHATSAPP PAIRING CODE
  </div>

  <div id="code" class="code-value">
  </div>

</div>

<div id="instructions" class="instructions">

  Open WhatsApp on your phone.

  <br><br>

  Go to:

  <b>Linked Devices → Link with phone number</b>

  <br><br>

  Enter the code shown above.

</div>

<div class="footer">
  Developer: ${DEVELOPER}
</div>

</div>

<script>

async function getPairingCode() {

  const phone =
    document
      .getElementById("phone")
      .value
      .replace(/\\D/g, "");

  const button =
    document.getElementById("pairButton");

  const codeBox =
    document.getElementById("codeBox");

  const instructions =
    document.getElementById("instructions");

  const codeElement =
    document.getElementById("code");

  if (!phone) {

    alert(
      "Enter your WhatsApp number with country code."
    );

    return;

  }

  if (phone.length < 8) {

    alert(
      "Enter a valid WhatsApp number."
    );

    return;

  }

  button.disabled = true;

  button.textContent =
    "Generating pairing code...";

  codeBox.style.display = "none";

  instructions.style.display = "none";

  try {

    const response =
      await fetch("/pair", {

        method: "POST",

        headers: {
          "Content-Type":
            "application/json"
        },

        body: JSON.stringify({
          phone
        })

      });

    const data =
      await response.json();

    if (!response.ok ||
        !data.success) {

      throw new Error(
        data.error ||
        "Unable to generate pairing code."
      );

    }

    codeElement.textContent =
      data.code;

    codeBox.style.display =
      "block";

    instructions.style.display =
      "block";

  } catch (error) {

    alert(error.message);

  } finally {

    button.disabled = false;

    button.textContent =
      "Get Pairing Code";

  }

}

</script>

</body>
</html>
  `);
});

/*
|--------------------------------------------------------------------------
| REQUEST PAIRING CODE
|--------------------------------------------------------------------------
*/

app.post("/pair", async (req, res) => {

  try {

    if (!startUserSession) {

      return res.status(503).json({
        success: false,
        error:
          "Session manager is not ready."
      });

    }

    let phone =
      String(req.body.phone || "")
        .replace(/\D/g, "");

    if (!phone) {

      return res.status(400).json({
        success: false,
        error:
          "Phone number is required."
      });

    }

    /*
    |
    | We use the phone number as the initial
    | user identifier.
    |
    | Later the platform can assign its own
    | permanent user ID.
    |
    */

    const userId =
      `wa_${phone}`;

    const session =
      await startUserSession(
        userId,
        phone
      );

    /*
    |--------------------------------------------------------------------------
    | Already connected
    |--------------------------------------------------------------------------
    */

    if (
      session.sock?.user
    ) {

      return res.json({
        success: true,
        connected: true,
        code: null,
        message:
          "WhatsApp is already connected."
      });

    }

    /*
    |--------------------------------------------------------------------------
    | WAIT FOR PAIRING CODE
    |--------------------------------------------------------------------------
    */

    let attempts = 0;

    const maxAttempts = 30;

    const waitForCode =
      setInterval(async () => {

        attempts++;

        const current =
          getSessionStatus
            ? getSessionStatus(userId)
            : null;

        if (
          current?.pairingCode
        ) {

          clearInterval(
            waitForCode
          );

          return res.json({
            success: true,
            connected: false,
            code:
              current.pairingCode
          });

        }

        if (
          current?.connected
        ) {

          clearInterval(
            waitForCode
          );

          return res.json({
            success: true,
            connected: true,
            code: null
          });

        }

        if (
          attempts >= maxAttempts
        ) {

          clearInterval(
            waitForCode
          );

          return res.status(408).json({
            success: false,
            error:
              "Pairing code generation timed out. Try again."
          });

        }

      }, 500);

  } catch (error) {

    console.error(
      "Pairing error:",
      error
    );

    if (!res.headersSent) {

      return res.status(500).json({
        success: false,
        error:
          "Failed to start WhatsApp pairing."
      });

    }

  }

});

/*
|--------------------------------------------------------------------------
| SESSION STATUS
|--------------------------------------------------------------------------
*/

app.get(
  "/status/:userId",
  (req, res) => {

    if (!getSessionStatus) {

      return res.status(503).json({
        error:
          "Session manager is not ready."
      });

    }

    const status =
      getSessionStatus(
        req.params.userId
      );

    res.json(status);

  }
);

/*
|--------------------------------------------------------------------------
| START SERVER
|--------------------------------------------------------------------------
*/

function startPairingServer() {

  app.listen(
    PORT,
    "0.0.0.0",
    () => {

      console.log(
        `${BOT_NAME} pairing site running on port ${PORT}`
      );

    }
  );

}

module.exports = {
  app,
  startPairingServer,
  configurePairingServer
};
