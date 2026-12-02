const WELCOME_IMAGE =
  "https://i.ibb.co/q3Ygtv02/welcome.jpg";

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
  try {
    await sock.sendMessage(jid, {
      image: {
        url: WELCOME_IMAGE
      },
      caption: WELCOME_TEXT
    });

    console.log(`Welcome message sent to ${jid}`);
  } catch (error) {
    console.error(
      `Failed to send welcome message to ${jid}:`,
      error.message
    );
  }
}

module.exports = {
  sendWelcome,
  WELCOME_IMAGE,
  WELCOME_TEXT
};
