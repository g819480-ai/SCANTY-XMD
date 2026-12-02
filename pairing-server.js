"use strict";

const express = require("express");
const QRCode = require("qrcode");
const crypto = require("crypto");

const router = express.Router();

let manager = null;

const requests = new Map();
const TERMINAL_RETENTION = 30 * 60 * 1000;

/*
|--------------------------------------------------------------------------
| Request cleanup
|--------------------------------------------------------------------------
*/

function cleanupRequests() {
  const now = Date.now();

  for (const [id, request] of requests) {
    if (
      ["connected", "failed", "logged_out"].includes(
        request.status
      ) &&
      request.finishedAt &&
      now - request.finishedAt > TERMINAL_RETENTION
    ) {
      requests.delete(id);
    }
  }
}

/*
|--------------------------------------------------------------------------
| Save request
|--------------------------------------------------------------------------
*/

function saveRequest(id, data) {
  const previous = requests.get(id) || {};
  const updated = {
    ...previous,
    ...data
  };

  if (
    ["connected", "failed", "logged_out"].includes(
      updated.status
    ) &&
    !updated.finishedAt
  ) {
    updated.finishedAt = Date.now();
  }

  requests.set(id, updated);

  return updated;
}

/*
|--------------------------------------------------------------------------
| Configure pairing server
|--------------------------------------------------------------------------
*/

function configurePairingServer(sessionManager) {
  if (!sessionManager) {
    throw new Error(
      "Session manager is required."
    );
  }

  manager = sessionManager;

  /*
  |--------------------------------------------------------------------------
  | Main dashboard
  |--------------------------------------------------------------------------
  */

  router.get("/", (req, res) => {
    res.type("html").send(`<!DOCTYPE html>
<html lang="en">
<head>

<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="theme-color" content="#050b12">

<title>SCANTY XMD | WhatsApp Connection</title>

<style>

*{
  box-sizing:border-box;
  margin:0;
  padding:0
}

:root{
  color-scheme:dark;
  --cyan:#00eaff;
  --blue:#168bff;
  --orange:#ff8a35;
  --mint:#45ffd0;
  --muted:#8ba7b8;
  --line:#17475c
}

html{
  min-height:100%;
  background:#03070d
}

body{
  min-height:100vh;
  padding:34px 16px;
  font-family:Inter,ui-sans-serif,system-ui,-apple-system,"Segoe UI",sans-serif;
  color:#eafaff;
  background:
    radial-gradient(ellipse at 12% 8%,#063b50 0,transparent 34%),
    radial-gradient(ellipse at 92% 82%,#4a210e 0,transparent 30%),
    radial-gradient(ellipse at 52% 110%,#09294a 0,transparent 42%),
    #03070d;
  display:flex;
  justify-content:center;
  align-items:center;
  overflow-x:hidden;
  position:relative
}

body:before{
  content:"";
  position:fixed;
  inset:0;
  pointer-events:none;
  opacity:.16;
  background-image:
    linear-gradient(#087b9b 1px,transparent 1px),
    linear-gradient(90deg,#087b9b 1px,transparent 1px);
  background-size:38px 38px;
  mask-image:linear-gradient(to bottom,black,transparent 90%)
}

body:after{
  content:"";
  position:fixed;
  inset:0;
  pointer-events:none;
  background:linear-gradient(transparent 50%,#00d9ff08 51%,transparent 52%);
  background-size:100% 7px;
  opacity:.2
}

.container{
  width:100%;
  max-width:490px;
  position:relative;
  z-index:1
}

.header{
  text-align:center;
  margin-bottom:25px
}

.logo{
  width:82px;
  height:82px;
  margin:0 auto 17px;
  display:grid;
  place-items:center;
  position:relative;
  border:1px solid #00eaff;
  border-radius:23px;
  color:#eaffff;
  font-size:25px;
  font-weight:950;
  letter-spacing:1px;
  background:linear-gradient(145deg,#12394a,#08121e 65%);
  box-shadow:
    0 0 12px #00dfff66,
    0 0 38px #00bfff35,
    inset 0 0 24px #00cfff24
}

.logo:before,
.logo:after{
  content:"";
  position:absolute;
  width:12px;
  height:12px;
  border-color:var(--orange);
  border-style:solid
}

.logo:before{
  top:-5px;
  left:-5px;
  border-width:2px 0 0 2px
}

.logo:after{
  right:-5px;
  bottom:-5px;
  border-width:0 2px 2px 0
}

h1{
  font-size:clamp(25px,7vw,31px);
  font-weight:950;
  letter-spacing:4px;
  color:#f4fdff;
  text-shadow:0 0 18px #00cfff99
}

.subtitle{
  color:#86aaba;
  font-size:10px;
  margin-top:9px;
  letter-spacing:3px;
  font-weight:800
}

.panel{
  padding:25px;
  border:1px solid #14647a;
  border-radius:19px;
  background:linear-gradient(145deg,#0b1b29f5,#07111cf5 70%);
  box-shadow:
    0 20px 70px #0009,
    0 0 35px #00cfff18,
    inset 0 1px #b4f5ff12;
  position:relative;
  overflow:hidden;
  backdrop-filter:blur(14px)
}

.panel:before,
.panel:after{
  content:"";
  position:absolute;
  width:58px;
  height:3px;
  background:linear-gradient(90deg,var(--cyan),var(--orange));
  box-shadow:0 0 14px #00eaffaa
}

.panel:before{
  top:0;
  left:25px
}

.panel:after{
  bottom:0;
  right:25px
}

.panel:focus-within{
  box-shadow:
    0 20px 70px #0009,
    0 0 42px #00cfff25,
    inset 0 1px #b4f5ff12
}

.section-title{
  font-size:12px;
  color:var(--cyan);
  letter-spacing:2.4px;
  margin-bottom:20px;
  text-align:center;
  font-weight:900
}

.tabs{
  display:flex;
  gap:10px;
  margin-bottom:23px;
  padding:5px;
  border:1px solid #164358;
  border-radius:11px;
  background:#040d16
}

.tab{
  flex:1;
  min-height:44px;
  padding:11px 7px;
  border:1px solid transparent;
  border-radius:8px;
  color:#9ab6c4;
  background:transparent;
  font-size:11px;
  font-weight:900;
  letter-spacing:1.2px;
  cursor:pointer;
  transition:all .2s
}

.tab.active{
  color:#00131b;
  background:linear-gradient(110deg,#00dfff,#58f5d1);
  border-color:#6af7ff;
  box-shadow:0 0 18px #00dfff55
}

.tab:focus-visible,
.generate:focus-visible,
.copy:focus-visible{
  outline:2px solid white;
  outline-offset:3px
}

label{
  display:block;
  font-size:10px;
  color:#a5c0cc;
  margin-bottom:10px;
  letter-spacing:1.5px;
  font-weight:800
}

input{
  width:100%;
  padding:16px 15px;
  border:1px solid #23566b;
  border-radius:9px;
  outline:none;
  background:linear-gradient(110deg,#06121d,#091a27);
  color:#fff;
  font-size:16px;
  margin-bottom:16px;
  transition:border-color .2s,box-shadow .2s
}

input::placeholder{
  color:#557383
}

input:focus{
  border-color:var(--cyan);
  box-shadow:
    0 0 0 3px #00dfff17,
    0 0 18px #00dfff24
}

.generate{
  width:100%;
  min-height:51px;
  padding:15px;
  border:0;
  border-radius:9px;
  color:#00131a;
  background:linear-gradient(
    100deg,
    #00dfff 0%,
    #27f3ce 58%,
    #ff9a48 145%
  );
  font-weight:950;
  font-size:11px;
  letter-spacing:1.7px;
  cursor:pointer;
  box-shadow:0 7px 24px #00dfff26;
  transition:
    transform .18s,
    filter .18s,
    box-shadow .18s
}

.generate:hover{
  transform:translateY(-1px);
  filter:brightness(1.08);
  box-shadow:0 10px 30px #00dfff45
}

.generate:active{
  transform:translateY(0)
}

.generate:disabled{
  opacity:.55;
  cursor:wait;
  transform:none
}

.result{
  margin-top:17px;
  padding:19px 16px;
  border:1px solid #1a6479;
  border-radius:12px;
  background:linear-gradient(145deg,#081925,#06111b);
  text-align:center;
  box-shadow:inset 0 0 24px #00cfff08;
  position:relative
}

.result-title{
  font-size:10px;
  color:#9ab8c5;
  letter-spacing:2px;
  margin-bottom:14px;
  font-weight:900
}

.brand-code{
  font-size:17px;
  font-weight:950;
  letter-spacing:5px;
  color:var(--orange);
  text-shadow:0 0 13px #ff8a3566;
  margin:5px 0 4px
}

.code{
  font-size:clamp(25px,8vw,32px);
  font-weight:950;
  letter-spacing:7px;
  color:var(--cyan);
  text-shadow:0 0 16px #00dfff88;
  overflow-wrap:anywhere;
  margin:10px 0 14px;
  min-height:39px
}

.qr-image{
  width:230px;
  height:230px;
  max-width:100%;
  padding:10px;
  background:white;
  border:3px solid #00eaff;
  border-radius:12px;
  object-fit:contain;
  margin:7px auto 14px;
  box-shadow:0 0 25px #00dfff35
}

.copy{
  padding:11px 18px;
  border:1px solid #00dfff;
  border-radius:8px;
  background:#092532;
  color:#5af4ff;
  font-size:10px;
  font-weight:900;
  letter-spacing:1px;
  cursor:pointer;
  margin:5px;
  transition:background .2s,box-shadow .2s
}

.copy:hover{
  background:#104052;
  box-shadow:0 0 15px #00dfff35
}

.status{
  margin-top:13px;
  padding:12px 13px;
  border:1px solid #16475a;
  border-radius:8px;
  background:#081a25;
  color:#a9eaff;
  font-size:11px;
  text-align:center;
  overflow-wrap:anywhere
}

.dot{
  display:inline-block;
  width:8px;
  height:8px;
  border-radius:50%;
  background:var(--orange);
  margin-right:7px;
  box-shadow:0 0 9px currentColor
}

.footer{
  text-align:center;
  margin-top:19px;
  color:#668596;
  font-size:9px;
  letter-spacing:1.8px;
  font-weight:800
}

.hidden{
  display:none!important
}

.notice{
  color:#7796a5;
  font-size:10px;
  text-align:center;
  margin-top:15px;
  line-height:1.7
}

.result-list{
  margin-top:16px
}

.result-list:empty{
  display:none
}

.request-card+.request-card{
  margin-top:12px
}

@media(max-width:480px){

  body{
    padding:23px 13px
  }

  .panel{
    padding:20px 17px;
    border-radius:15px
  }

  .logo{
    width:72px;
    height:72px;
    border-radius:20px
  }

  .subtitle{
    letter-spacing:2px
  }

  .code{
    letter-spacing:5px
  }

}

@media(prefers-reduced-motion:no-preference){

  .logo{
    animation:logoPulse 3.5s ease-in-out infinite alternate
  }

  @keyframes logoPulse{

    from{
      box-shadow:
        0 0 12px #00dfff55,
        0 0 28px #00bfff25,
        inset 0 0 18px #00cfff18
    }

    to{
      box-shadow:
        0 0 18px #00dfff88,
        0 0 42px #00bfff45,
        inset 0 0 25px #00cfff30
    }

  }

}

</style>
</head>

<body>

<div class="container">

<header class="header">

<div class="logo">SX</div>

<h1>SCANTY XMD</h1>

<p class="subtitle">
WHATSAPP CONNECTION PORTAL
</p>

</header>

<main class="panel">

<div class="section-title">
〔 CONNECT YOUR WHATSAPP 〕
</div>

<div class="tabs">

<button
  class="tab active"
  id="codeTab"
  type="button"
  onclick="setMode('code')"
>
PAIR CODE
</button>

<button
  class="tab"
  id="qrTab"
  type="button"
  onclick="setMode('qr')"
>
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
  autocomplete="tel"
>

</div>

<button
  class="generate"
  id="generate"
  type="button"
  onclick="generateConnection()"
>
GENERATE PAIRING CODE
</button>

<div
  class="result-list"
  id="resultList"
  aria-live="polite"
></div>

<p class="notice">
Keep this page open while connecting your WhatsApp account.
Never share your pairing code or QR code with anyone.
</p>

</main>

<footer class="footer">
SCANTY XMD • SECURE WHATSAPP LINKING
</footer>

</div>

<script>

let mode = "code";

const activeRequests = new Map();

/*
|--------------------------------------------------------------------------
| Set connection mode
|--------------------------------------------------------------------------
*/

function setMode(selected) {

  mode = selected;

  document
    .getElementById("codeTab")
    .classList
    .toggle(
      "active",
      mode === "code"
    );

  document
    .getElementById("qrTab")
    .classList
    .toggle(
      "active",
      mode === "qr"
    );

  document
    .getElementById("phoneSection")
    .classList
    .toggle(
      "hidden",
      mode === "qr"
    );

  document
    .getElementById("generate")
    .textContent =
      mode === "code"
        ? "GENERATE PAIRING CODE"
        : "GENERATE QR CODE";
}

/*
|--------------------------------------------------------------------------
| Create result card
|--------------------------------------------------------------------------
*/

function makeRequestCard(requestMode) {

  const card =
    document.createElement("section");

  card.className =
    "result request-card";

  const title =
    document.createElement("div");

  title.className =
    "result-title";

  title.textContent =
    requestMode === "code"
      ? "YOUR WHATSAPP PAIRING CODE"
      : "SCAN WITH WHATSAPP";

  card.appendChild(title);

  const content =
    document.createElement("div");

  const status =
    document.createElement("div");

  status.className =
    "status";

  status.textContent =
    "Preparing WhatsApp connection...";

  /*
  |--------------------------------------------------------------------------
  | Pairing code UI
  |--------------------------------------------------------------------------
  */

  if (requestMode === "code") {

    const brand =
      document.createElement("div");

    brand.className =
      "brand-code";

    brand.textContent =
      "SCANTY XD";

    const code =
      document.createElement("div");

    code.className =
      "code";

    code.textContent =
      "--------";

    const copy =
      document.createElement("button");

    copy.className =
      "copy";

    copy.type =
      "button";

    copy.textContent =
      "COPY CODE";

    copy.addEventListener(
      "click",
      async () => {

        const realCode =
          code.dataset.realCode || "";

        if (!realCode) {
          status.textContent =
            "Pairing code is not ready yet.";

          return;
        }

        try {

          await navigator.clipboard.writeText(
            realCode
          );

          status.textContent =
            "Pairing code copied!";

        } catch {

          status.textContent =
            "Unable to copy. Select the code manually.";

        }

      }
    );

    content.append(
      brand,
      code,
      copy
    );

  }

  /*
  |--------------------------------------------------------------------------
  | QR UI
  |--------------------------------------------------------------------------
  */

  else {

    const image =
      document.createElement("img");

    image.className =
      "qr-image";

    image.alt =
      "WhatsApp QR code";

    image.classList.add(
      "hidden"
    );

    const copy =
      document.createElement("button");

    copy.className =
      "copy";

    copy.type =
      "button";

    copy.textContent =
      "COPY QR IMAGE";

    copy.addEventListener(
      "click",
      async () => {

        if (!image.src) {
          status.textContent =
            "QR code is not ready yet.";

          return;
        }

        try {

          const response =
            await fetch(
              image.src
            );

          const blob =
            await response.blob();

          if (
            !navigator.clipboard ||
            !window.ClipboardItem
          ) {
            throw new Error(
              "Clipboard image support unavailable."
            );
          }

          await navigator.clipboard.write([
            new ClipboardItem({
              [blob.type]:
                blob
            })
          ]);

          status.textContent =
            "QR image copied!";

        } catch {

          status.textContent =
            "QR image copying is not supported by this browser.";

        }

      }
    );

    content.append(
      image,
      copy
    );
  }

  card.append(
    content,
    status
  );

  document
    .getElementById("resultList")
    .prepend(card);

  return {
    card,
    status,
    code:
      content.querySelector(
        ".code"
      ),
    image:
      content.querySelector(
        ".qr-image"
      )
  };
}

/*
|--------------------------------------------------------------------------
| Generate connection
|--------------------------------------------------------------------------
*/

async function generateConnection() {

  const currentMode =
    mode;

  const phone =
    document
      .getElementById("phone")
      .value
      .trim();

  if (
    currentMode === "code" &&
    !/^\\d{8,15}$/.test(phone)
  ) {

    alert(
      "Enter your phone number with country code, numbers only."
    );

    return;
  }

  const button =
    document.getElementById(
      "generate"
    );

  button.disabled =
    true;

  const originalText =
    button.textContent;

  button.textContent =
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

          headers:{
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
          () => {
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

    button.disabled =
      false;

    button.textContent =
      mode === currentMode
        ? originalText
        : (
          mode === "code"
            ? "GENERATE PAIRING CODE"
            : "GENERATE QR CODE"
        );
  }
}

/*
|--------------------------------------------------------------------------
| Check pairing status
|--------------------------------------------------------------------------
*/

async function checkStatus(request) {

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
    |--------------------------------------------------------------------------
    | FIXED PAIRING CODE HANDLING
    |--------------------------------------------------------------------------
    |
    | session-manager.js returns:
    |
    | pairingCode: "DVED GAGL"
    |
    | The old dashboard incorrectly checked:
    |
    | data.code
    |
    | We now correctly read:
    |
    | data.pairingCode
    |--------------------------------------------------------------------------
    */

    if (
      data.pairingCode &&
      request.view.code
    ) {

      const displayedCode =
        String(
          data.pairingCode
        )
        .trim()
        .replace(
          /\\s+/g,
          " "
        )
        .toUpperCase();

      const actualCode =
        displayedCode.replace(
          /\\s+/g,
          ""
        );

      request.view.code.dataset.realCode =
        actualCode;

      request.view.code.textContent =
        displayedCode;

      request.view.status.textContent =
        "Pairing code ready. Enter it in WhatsApp.";

    }

    /*
    |--------------------------------------------------------------------------
    | QR CODE
    |--------------------------------------------------------------------------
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

      request.view.status.textContent =
        "QR ready. Scan it using WhatsApp.";
    }

    /*
    |--------------------------------------------------------------------------
    | Connected
    |--------------------------------------------------------------------------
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

      return;
    }

    /*
    |--------------------------------------------------------------------------
    | Failed / logged out
    |--------------------------------------------------------------------------
    */

    if (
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

      return;
    }

    /*
    |--------------------------------------------------------------------------
    | QR ready
    |--------------------------------------------------------------------------
    */

    if (
      data.status === "qr"
    ) {

      request.view.status.textContent =
        "QR ready. Scan it using WhatsApp.";

      return;
    }

    /*
    |--------------------------------------------------------------------------
    | Pairing code ready
    |--------------------------------------------------------------------------
    */

    if (
      data.status === "code" ||
      data.pairingCode
    ) {

      request.view.status.textContent =
        "Pairing code ready. Enter it in WhatsApp.";

      return;
    }

    /*
    |--------------------------------------------------------------------------
    | Connecting
    |--------------------------------------------------------------------------
    */

    request.view.status.textContent =
      data.message ||
      data.error ||
      "Waiting for WhatsApp connection...";

  } catch (error) {

    request.view.status.textContent =
      error.message;

  }
}

/*
|--------------------------------------------------------------------------
| Finish request polling
|--------------------------------------------------------------------------
*/

function finishRequest(request) {

  if (
    request.timer
  ) {

    clearInterval(
      request.timer
    );

    request.timer =
      null;
  }

  activeRequests.delete(
    request.id
  );
}

</script>

</body>
</html>`);
  });

  /*
  |--------------------------------------------------------------------------
  | Start pairing
  |--------------------------------------------------------------------------
  */

  router.post(
    "/api/pair",
    async (req, res) => {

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
          !["code", "qr"].includes(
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
            phoneNumber:
              mode === "code"
                ? phoneNumber
                : null,
            pairingCode:
              null,
            code:
              null,
            qr:
              null,
            connected:
              false,
            message:
              "Starting WhatsApp connection...",
            createdAt:
              Date.now()
          }
        );

        try {

          const result =
            await manager.startPairingSession({
              requestId,
              mode,
              phoneNumber:
                mode === "code"
                  ? phoneNumber
                  : null
            });

          /*
          |--------------------------------------------------------------------------
          | IMPORTANT
          |--------------------------------------------------------------------------
          |
          | Keep pairingCode exactly as returned by session-manager.js.
          |
          */

          if (
            result &&
            typeof result === "object"
          ) {

            saveRequest(
              requestId,
              {
                requestId,

                mode:
                  result.mode ||
                  mode,

                status:
                  result.status ||
                  "starting",

                phoneNumber:
                  result.phoneNumber ||
                  phoneNumber ||
                  null,

                pairingCode:
                  result.pairingCode ||
                  null,

                /*
                 * Keep "code" as a compatibility alias.
                 * The dashboard now uses pairingCode.
                 */
                code:
                  result.pairingCode ||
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
                  null,

                error:
                  result.error ||
                  null,

                createdAt:
                  result.createdAt ||
                  Date.now()
              }
            );
          }

        } catch (error) {

          saveRequest(
            requestId,
            {
              status:
                "failed",

              message:
                "Could not start pairing. Please try again.",

              error:
                error?.message ||
                "Could not start pairing."
            }
          );

          throw error;
        }

        return res.json({
          requestId
        });

      } catch (error) {

        console.error(
          "Pairing request error:",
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
  | Pairing status
  |--------------------------------------------------------------------------
  */

  router.get(
    "/api/pair/status/:requestId",
    async (req, res) => {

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

        /*
        |--------------------------------------------------------------------------
        | Get clean status from session manager
        |--------------------------------------------------------------------------
        */

        const managerStatus =
          await manager.getPairingStatus(
            requestId
          );

        /*
        |--------------------------------------------------------------------------
        | Merge local + manager state
        |--------------------------------------------------------------------------
        */

        const status = {
          ...localStatus,
          ...(managerStatus || {})
        };

        /*
        |--------------------------------------------------------------------------
        | Normalize pairing code
        |--------------------------------------------------------------------------
        |
        | The manager uses pairingCode.
        |
        | Never lose it by relying only on "code".
        |--------------------------------------------------------------------------
        */

        if (
          status.pairingCode
        ) {

          status.pairingCode =
            String(
              status.pairingCode
            )
            .trim()
            .replace(
              /\s+/g,
              " "
            )
            .toUpperCase();

          /*
           * Compatibility alias.
           */
          status.code =
            status.pairingCode;
        }

        /*
        |--------------------------------------------------------------------------
        | Convert raw Baileys QR into PNG data URI
        |--------------------------------------------------------------------------
        */

        if (
          status.qr &&
          typeof status.qr === "string" &&
          !status.qr.startsWith("data:")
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

        /*
        |--------------------------------------------------------------------------
        | Save clean JSON-safe status
        |--------------------------------------------------------------------------
        */

        saveRequest(
          requestId,
          status
        );

        /*
        |--------------------------------------------------------------------------
        | Explicit response
        |--------------------------------------------------------------------------
        |
        | Only return dashboard-safe values.
        | Never return the Baileys socket/auth/session object.
        |--------------------------------------------------------------------------
        */

        return res.json({
          requestId:
            status.requestId ||
            requestId,

          mode:
            status.mode ||
            localStatus.mode,

          status:
            status.status ||
            "starting",

          phoneNumber:
            status.phoneNumber ||
            localStatus.phoneNumber ||
            null,

          pairingCode:
            status.pairingCode ||
            null,

          code:
            status.pairingCode ||
            status.code ||
            null,

          qr:
            status.qr ||
            null,

          connected:
            Boolean(
              status.connected
            ),

          message:
            status.message ||
            status.error ||
            null,

          error:
            status.error ||
            null,

          createdAt:
            status.createdAt ||
            localStatus.createdAt ||
            Date.now()
        });

      } catch (error) {

        console.error(
          "Pairing status error:",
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
