"use strict";

const express = require("express");
const QRCode = require("qrcode");
const crypto = require("crypto");

const router = express.Router();

let manager = null;

const requests = new Map();

const TERMINAL_RETENTION =
  30 * 60 * 1000;

function cleanupRequests() {
  const now =
    Date.now();

  for (
    const [id, request]
    of requests
  ) {
    if (
      [
        "connected",
        "failed",
        "logged_out"
      ].includes(
        request.status
      ) &&
      request.finishedAt &&
      now -
        request.finishedAt >
        TERMINAL_RETENTION
    ) {
      requests.delete(
        id
      );
    }
  }
}

function saveRequest(
  id,
  data
) {
  const previous =
    requests.get(
      id
    ) || {};

  const updated = {
    ...previous,
    ...data
  };

  if (
    [
      "connected",
      "failed",
      "logged_out"
    ].includes(
      updated.status
    ) &&
    !updated.finishedAt
  ) {
    updated.finishedAt =
      Date.now();
  }

  requests.set(
    id,
    updated
  );

  return updated;
}

function configurePairingServer(
  sessionManager
) {
  if (!sessionManager) {
    throw new Error(
      "Session manager is required."
    );
  }

  manager =
    sessionManager;

  /*
   * SCANTY XMD PAIRING PAGE
   *
   * Existing UI/design preserved.
   */
  router.get(
    "/",
    (req, res) => {
      res.type("html").send(`
<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#050b12">
<title>SCANTY XMD | WhatsApp Connection</title>

<style>
*{box-sizing:border-box;margin:0;padding:0}

:root{
  color-scheme:dark;
  --cyan:#00eaff;
  --orange:#ff8a35;
  --muted:#8ba7b8;
}

html,body{
  min-height:100%;
}

body{
  min-height:100vh;
  padding:30px 15px;
  font-family:Arial,Helvetica,sans-serif;
  color:#eafaff;
  background:
    radial-gradient(circle at 15% 10%,#063b50 0,transparent 35%),
    radial-gradient(circle at 90% 85%,#4a210e 0,transparent 30%),
    #03070d;
  display:flex;
  justify-content:center;
  align-items:center;
}

.container{
  width:100%;
  max-width:490px;
}

.header{
  text-align:center;
  margin-bottom:24px;
}

.logo{
  width:78px;
  height:78px;
  margin:0 auto 15px;
  display:grid;
  place-items:center;
  border:1px solid var(--cyan);
  border-radius:22px;
  color:#fff;
  font-size:24px;
  font-weight:900;
  background:#0b1b29;
  box-shadow:0 0 25px #00dfff55;
}

h1{
  font-size:30px;
  font-weight:900;
  letter-spacing:4px;
  text-shadow:0 0 18px #00cfff99;
}

.subtitle{
  color:#86aaba;
  font-size:10px;
  margin-top:9px;
  letter-spacing:3px;
  font-weight:800;
}

.panel{
  padding:24px;
  border:1px solid #14647a;
  border-radius:18px;
  background:#07131ff5;
  box-shadow:0 20px 70px #0009,0 0 35px #00cfff18;
}

.section-title{
  font-size:12px;
  color:var(--cyan);
  letter-spacing:2px;
  margin-bottom:18px;
  text-align:center;
  font-weight:900;
}

.tabs{
  display:flex;
  gap:9px;
  margin-bottom:22px;
  padding:5px;
  border:1px solid #164358;
  border-radius:10px;
  background:#040d16;
}

.tab{
  flex:1;
  min-height:43px;
  border:0;
  border-radius:8px;
  color:#9ab6c4;
  background:transparent;
  font-size:11px;
  font-weight:900;
  letter-spacing:1px;
  cursor:pointer;
}

.tab.active{
  color:#00131b;
  background:linear-gradient(110deg,#00dfff,#58f5d1);
  box-shadow:0 0 18px #00dfff55;
}

label{
  display:block;
  font-size:10px;
  color:#a5c0cc;
  margin-bottom:9px;
  letter-spacing:1.5px;
  font-weight:800;
}

input{
  width:100%;
  padding:15px;
  border:1px solid #23566b;
  border-radius:9px;
  outline:none;
  background:#06121d;
  color:#fff;
  font-size:16px;
  margin-bottom:15px;
}

input:focus{
  border-color:var(--cyan);
  box-shadow:0 0 0 3px #00dfff17;
}

.generate{
  width:100%;
  min-height:50px;
  padding:14px;
  border:0;
  border-radius:9px;
  color:#00131a;
  background:linear-gradient(100deg,#00dfff,#27f3ce 58%,#ff9a48);
  font-weight:950;
  font-size:11px;
  letter-spacing:1.5px;
  cursor:pointer;
}

.generate:disabled{
  opacity:.55;
  cursor:wait;
}

.result{
  margin-top:17px;
  padding:18px 15px;
  border:1px solid #1a6479;
  border-radius:12px;
  background:#06111b;
  text-align:center;
}

.result-title{
  font-size:10px;
  color:#9ab8c5;
  letter-spacing:2px;
  margin-bottom:13px;
  font-weight:900;
}

.brand-code{
  font-size:17px;
  font-weight:950;
  letter-spacing:5px;
  color:var(--orange);
  text-shadow:0 0 13px #ff8a3566;
}

.code{
  font-size:30px;
  font-weight:950;
  letter-spacing:6px;
  color:var(--cyan);
  text-shadow:0 0 16px #00dfff88;
  margin:10px 0 14px;
  overflow-wrap:anywhere;
}

.qr-image{
  width:230px;
  height:230px;
  max-width:100%;
  padding:10px;
  background:#fff;
  border:3px solid var(--cyan);
  border-radius:12px;
  object-fit:contain;
  margin:7px auto 14px;
  display:block;
}

.copy{
  padding:11px 18px;
  border:1px solid var(--cyan);
  border-radius:8px;
  background:#092532;
  color:#5af4ff;
  font-size:10px;
  font-weight:900;
  letter-spacing:1px;
  cursor:pointer;
  margin:5px;
}

.status{
  margin-top:13px;
  padding:12px;
  border:1px solid #16475a;
  border-radius:8px;
  background:#081a25;
  color:#a9eaff;
  font-size:11px;
  line-height:1.5;
}

.footer{
  text-align:center;
  margin-top:18px;
  color:#668596;
  font-size:9px;
  letter-spacing:1.8px;
  font-weight:800;
}

.notice{
  color:#7796a5;
  font-size:10px;
  text-align:center;
  margin-top:15px;
  line-height:1.7;
}

.hidden{
  display:none !important;
}

@media(max-width:480px){
  body{
    padding:20px 12px;
  }

  .panel{
    padding:19px 16px;
  }

  h1{
    font-size:25px;
  }

  .code{
    font-size:25px;
    letter-spacing:5px;
  }
}
</style>
</head>

<body>

<div class="container">

<div class="header">
  <div class="logo">SX</div>

  <h1>SCANTY XMD</h1>

  <div class="subtitle">
    WHATSAPP CONNECTION PORTAL
  </div>
</div>

<div class="panel">

<div class="section-title">
〔 CONNECT YOUR WHATSAPP 〕
</div>

<div class="tabs">

<button
  class="tab active"
  id="codeTab"
  type="button">
PAIR CODE
</button>

<button
  class="tab"
  id="qrTab"
  type="button">
QR CODE
</button>

</div>

<div id="phoneSection">

<label for="phone">
WHATSAPP PHONE NUMBER
</label>

<input
  id="phone"
  type="tel"
  inputmode="numeric"
  placeholder="233XXXXXXXXX"
  autocomplete="tel">

</div>

<button
  class="generate"
  id="generate"
  type="button">
GENERATE PAIRING CODE
</button>

<div id="resultList"></div>

<div class="notice">
Keep this page open while connecting your WhatsApp account.
Never share your pairing code or QR code with anyone.
</div>

</div>

<div class="footer">
SCANTY XMD • SECURE WHATSAPP LINKING
</div>

</div>

<script>
"use strict";

let mode = "code";

const activeRequests =
  new Map();

const codeTab =
  document.getElementById(
    "codeTab"
  );

const qrTab =
  document.getElementById(
    "qrTab"
  );

const phoneSection =
  document.getElementById(
    "phoneSection"
  );

const phoneInput =
  document.getElementById(
    "phone"
  );

const generateButton =
  document.getElementById(
    "generate"
  );

const resultList =
  document.getElementById(
    "resultList"
  );

codeTab.addEventListener(
  "click",
  function () {
    setMode("code");
  }
);

qrTab.addEventListener(
  "click",
  function () {
    setMode("qr");
  }
);

generateButton.addEventListener(
  "click",
  generateConnection
);

function setMode(
  selected
) {
  mode =
    selected;

  codeTab.classList.toggle(
    "active",
    mode === "code"
  );

  qrTab.classList.toggle(
    "active",
    mode === "qr"
  );

  phoneSection.classList.toggle(
    "hidden",
    mode === "qr"
  );

  generateButton.textContent =
    mode === "code"
      ? "GENERATE PAIRING CODE"
      : "GENERATE QR CODE";
}

function makeRequestCard(
  requestMode
) {
  const card =
    document.createElement(
      "div"
    );

  card.className =
    "result";

  const title =
    document.createElement(
      "div"
    );

  title.className =
    "result-title";

  title.textContent =
    requestMode === "code"
      ? "YOUR WHATSAPP PAIRING CODE"
      : "SCAN WITH WHATSAPP";

  card.appendChild(
    title
  );

  let code =
    null;

  let image =
    null;

  if (
    requestMode === "code"
  ) {
    const brand =
      document.createElement(
        "div"
      );

    brand.className =
      "brand-code";

    brand.textContent =
      "SCANTY XD";

    code =
      document.createElement(
        "div"
      );

    code.className =
      "code";

    code.textContent =
      "--------";

    const copy =
      document.createElement(
        "button"
      );

    copy.className =
      "copy";

    copy.type =
      "button";

    copy.textContent =
      "COPY CODE";

    copy.addEventListener(
      "click",
      async function () {
        const value =
          code.dataset.realCode ||
          "";

        if (!value) {
          return;
        }

        try {
          await navigator.clipboard.writeText(
            value
          );

          status.textContent =
            "Pairing code copied!";
        } catch {
          status.textContent =
            "Copy failed. Select the code manually.";
        }
      }
    );

    card.appendChild(
      brand
    );

    card.appendChild(
      code
    );

    card.appendChild(
      copy
    );

  } else {
    image =
      document.createElement(
        "img"
      );

    image.className =
      "qr-image hidden";

    image.alt =
      "WhatsApp QR code";

    card.appendChild(
      image
    );
  }

  const status =
    document.createElement(
      "div"
    );

  status.className =
    "status";

  status.textContent =
    "Preparing WhatsApp connection...";

  card.appendChild(
    status
  );

  resultList.prepend(
    card
  );

  return {
    card,
    status,
    code,
    image
  };
}

async function generateConnection() {
  const currentMode =
    mode;

  const phone =
    phoneInput.value.trim();

  /*
   * FIX:
   * Correct JavaScript regex.
   */
  if (
    currentMode === "code" &&
    !/^\\d{8,15}$/.test(
      phone
    )
  ) {
    alert(
      "Enter your phone number with country code, numbers only."
    );

    return;
  }

  generateButton.disabled =
    true;

  const originalText =
    generateButton.textContent;

  generateButton.textContent =
    "CONNECTING...";

  const view =
    makeRequestCard(
      currentMode
    );

  try {
    const response =
      await fetch(
        "/api/pair",
        {
          method:
            "POST",

          headers: {
            "Content-Type":
              "application/json"
          },

          body:
            JSON.stringify({
              mode:
                currentMode,

              phoneNumber:
                currentMode === "code"
                  ? phone
                  : ""
            })
        }
      );

    const data =
      await response.json();

    if (!response.ok) {
      throw new Error(
        data.error ||
        "Unable to start connection."
      );
    }

    if (!data.requestId) {
      throw new Error(
        "Connection request was not created."
      );
    }

    const request = {
      id:
        data.requestId,

      mode:
        currentMode,

      view,

      timer:
        null
    };

    activeRequests.set(
      request.id,
      request
    );

    await checkStatus(
      request
    );

    if (
      activeRequests.has(
        request.id
      )
    ) {
      request.timer =
        setInterval(
          function () {
            checkStatus(
              request
            );
          },
          2000
        );
    }

  } catch (error) {

    view.status.textContent =
      error.message;

  } finally {

    generateButton.disabled =
      false;

    generateButton.textContent =
      mode === currentMode
        ? originalText
        : (
            mode === "code"
              ? "GENERATE PAIRING CODE"
              : "GENERATE QR CODE"
          );
  }
}

async function checkStatus(
  request
) {
  if (
    !activeRequests.has(
      request.id
    )
  ) {
    return;
  }

  try {
    const response =
      await fetch(
        "/api/pair/status/" +
        encodeURIComponent(
          request.id
        )
      );

    const data =
      await response.json();

    if (!response.ok) {
      throw new Error(
        data.error ||
        "Unable to check connection."
      );
    }

    /*
     * Pairing code.
     */
    if (
      data.code &&
      request.view.code
    ) {
      /*
       * FIX:
       * Correct whitespace regex.
       */
      const realCode =
        String(data.code)
          .replace(
            /\s+/g,
            ""
          );

      request.view.code.dataset.realCode =
        realCode;

      request.view.code.textContent =
        data.code;
    }

    /*
     * QR code.
     */
    if (
      data.qr &&
      request.view.image
    ) {
      request.view.image.src =
        data.qr;

      request.view.image.classList.remove(
        "hidden"
      );
    }

    /*
     * Connected.
     */
    if (
      data.status ===
      "connected"
    ) {
      request.view.status.textContent =
        "WhatsApp connected successfully!";

      finishRequest(
        request
      );

    /*
     * Failed / logged out.
     */
    } else if (
      data.status === "failed" ||
      data.status === "logged_out"
    ) {
      request.view.status.textContent =
        data.message ||
        data.error ||
        "Connection failed. Try again.";

      finishRequest(
        request
      );

    /*
     * QR ready.
     */
    } else if (
      data.status === "qr"
    ) {
      request.view.status.textContent =
        "QR ready. Scan it using WhatsApp.";

    /*
     * Pairing code ready.
     */
    } else if (
      data.status === "code"
    ) {
      request.view.status.textContent =
        "Pairing code ready. Enter it in WhatsApp.";

    /*
     * Connecting.
     */
    } else {
      request.view.status.textContent =
        data.message ||
        data.error ||
        "Waiting for WhatsApp connection...";
    }

  } catch (error) {
    request.view.status.textContent =
      error.message;
  }
}

function finishRequest(
  request
) {
  if (
    request.timer
  ) {
    clearInterval(
      request.timer
    );
  }

  request.timer =
    null;

  activeRequests.delete(
    request.id
  );
}
</script>

</body>
</html>
`);
    }
  );

  /*
   |--------------------------------------------------------------------------
   | START PAIRING
   |--------------------------------------------------------------------------
   */
  router.post(
    "/api/pair",
    async (
      req,
      res
    ) => {
      try {
        cleanupRequests();

        const mode =
          req.body?.mode;

        const phoneNumber =
          String(
            req.body?.phoneNumber ||
            ""
          ).replace(
            /\D/g,
            ""
          );

        if (
          ![
            "code",
            "qr"
          ].includes(
            mode
          )
        ) {
          return res
            .status(400)
            .json({
              error:
                "Invalid connection mode."
            });
        }

        /*
         * FIX:
         * Correct phone-number regex.
         */
        if (
          mode === "code" &&
          !/^\d{8,15}$/.test(
            phoneNumber
          )
        ) {
          return res
            .status(400)
            .json({
              error:
                "Enter a valid phone number with country code."
            });
        }

        const requestId =
          crypto.randomUUID();

        saveRequest(
          requestId,
          {
            requestId,

            mode,

            status:
              "starting",

            code:
              null,

            qr:
              null,

            phoneNumber:
              mode === "code"
                ? phoneNumber
                : null,

            message:
              "Starting WhatsApp connection...",

            createdAt:
              Date.now()
          }
        );

        /*
         * IMPORTANT:
         *
         * session-manager.js now exports
         * startPairingSession().
         */
        const result =
          await manager.startPairingSession(
            {
              requestId,

              mode,

              phoneNumber:
                mode === "code"
                  ? phoneNumber
                  : null
            }
          );

        if (
          result &&
          typeof result ===
            "object"
        ) {
          saveRequest(
            requestId,
            {
              status:
                result.status ||
                "starting",

              phoneNumber:
                result.phoneNumber ||
                phoneNumber ||
                null,

              code:
                result.pairingCode ||
                result.code ||
                null,

              qr:
                result.qr ||
                null,

              connected:
                Boolean(
                  result.connected
                ),

              message:
                result.error ||
                result.message ||
                null
            }
          );
        }

        return res.json({
          requestId
        });

      } catch (error) {
        console.error(
          "SCANTY XMD pairing request error:",
          error?.message ||
          error
        );

        return res
          .status(400)
          .json({
            error:
              "Could not start pairing. Check the number and try again."
          });
      }
    }
  );

  /*
   |--------------------------------------------------------------------------
   | PAIRING STATUS
   |--------------------------------------------------------------------------
   */
  router.get(
    "/api/pair/status/:requestId",
    async (
      req,
      res
    ) => {
      try {
        const requestId =
          req.params.requestId;

        const localStatus =
          requests.get(
            requestId
          );

        if (!localStatus) {
          return res
            .status(404)
            .json({
              error:
                "Connection request not found. Start again."
            });
        }

        const managerStatus =
          await manager.getPairingStatus(
            requestId
          );

        const status = {
          ...localStatus,

          ...(managerStatus ||
            {})
        };

        /*
         * Pairing code compatibility.
         */
        if (
          managerStatus?.pairingCode
        ) {
          status.code =
            managerStatus.pairingCode;
        }

        /*
         * Internal manager uses
         * messageError.
         */
        if (
          managerStatus?.messageError
        ) {
          status.message =
            managerStatus.messageError;
        }

        /*
         * Internal manager may return
         * the normal message.
         */
        if (
          managerStatus?.message
        ) {
          status.message =
            managerStatus.message;
        }

        /*
         * Convert raw Baileys QR
         * into an image data URI.
         */
        if (
          status.qr &&
          typeof status.qr ===
            "string" &&
          !status.qr.startsWith(
            "data:"
          )
        ) {
          status.qr =
            await QRCode.toDataURL(
              status.qr,
              {
                width:
                  300,

                margin:
                  2,

                color: {
                  dark:
                    "#07121b",

                  light:
                    "#ffffff"
                }
              }
            );
        }

        saveRequest(
          requestId,
          status
        );

        return res.json(
          status
        );

      } catch (error) {
        console.error(
          "SCANTY XMD pairing status error:",
          error?.message ||
          error
        );

        return res
          .status(500)
          .json({
            error:
              "Unable to retrieve connection status."
          });
      }
    }
  );

  return router;
}

module.exports = {
  configurePairingServer
};
