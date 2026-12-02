
"use strict";

const WELCOME_IMAGE = "https://i.ibb.co/q3Ygtv02/welcome.jpg";

const WELCOME_TEXT = `
╭━━━〔 SCANTY XMD 〕━━━╮
┃
┃ Welcome to SCANTY XMD 🌹
┃
┃ Your multi-user WhatsApp
┃ mini bot is now active.
┃
┃ Type .menu to view commands.
┃
┃ Developer: 233538573022
┃
╰━━━━━━━━━━━━━━━━━━╯
`.trim();

async function sendWelcome(sock, jid) {
  if (!sock || !jid) {
    console.error("Welcome message skipped: socket or recipient missing.");
    return false;
  }

  try {
    await sock.sendMessage(jid, {
      image: { url: WELCOME_IMAGE },
      caption: WELCOME_TEXT
    });

    console.log(`SCANTY XMD welcome message sent to ${jid}`);
    return true;
  } catch (error) {
    console.error(
      `SCANTY XMD welcome message failed for ${jid}:`,
      error.message
    );

    return false;
  }
}

module.exports = {
  sendWelcome,
  WELCOME_IMAGE,
  WELCOME_TEXT
};
