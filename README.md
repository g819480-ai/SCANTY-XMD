# SCANTY XMD
<!-- Verified on DartNode: DNOS-4CEC8412 -->
A single Node.js process serves multiple independent WhatsApp accounts. Authentication state, settings, and group ban records are isolated per internal account record and persisted in MongoDB. This project is not integrated with SCANTY HOST.

## Requirements

- Node.js 22.x
- MongoDB reachable by the application
- A stable `AUTH_ENCRYPTION_KEY` with at least 32 characters

## Configuration

Copy `.env.example` to `.env` and set `MONGODB_URI`, `MONGODB_DB`, and a securely generated `AUTH_ENCRYPTION_KEY`. Generate one, for example, with `openssl rand -base64 48`. Keep this secret stable and securely backed up. Existing plaintext auth records remain readable for backward compatibility; subsequent auth saves are encrypted. Do not lose or rotate the key without an explicit key-rotation migration.

`PORT` defaults to 3000. `PAIRING_CODE_DELAY` defaults to 3000 milliseconds. `BOT_NAME`, `PREFIX`, and `OWNER_NUMBER` are retained as deployment settings; per-account bot settings are stored independently in MongoDB.

## Install and start

```sh
npm install
npm start
```

The application connects to MongoDB before restoring registered WhatsApp sessions or opening the HTTP listener. `GET /health` reports application/database readiness without exposing customer data. Deploy one instance for the shared service; running multiple active instances without a distributed socket lease is not supported.

## Pairing

Open the root URL to use the existing mobile-friendly pairing page. Select QR or pair-code mode. Pair-code mode accepts an international number containing 8–15 digits, country code included. Pairing codes and QR codes are sensitive: only share them with the account owner. WhatsApp may impose its own restrictions; this application does not bypass them.

Auth records retain their original MongoDB `userId`; connected WhatsApp identities are tracked by the persisted owner JID. This avoids changing the ID used by an active Baileys auth-state adapter and prevents an existing target record from being overwritten during QR pairing. Existing customer data and credentials are not deleted by pairing requests.

## Commands

The linked account can use `.ping`, `.alive`, `.menu`, `.settings`, `.save`, `.vv`, `.ban`, and `.unban`. Settings and bans are scoped to that auth record. Group moderation commands require appropriate WhatsApp group privileges. Media commands depend on the quoted media still being available to WhatsApp/Baileys.

## Security and operations

- Protect MongoDB with authentication, network controls, and TLS where applicable.
- Protect `.env`; do not commit secrets or expose pairing codes.
- Back up MongoDB and `AUTH_ENCRYPTION_KEY` together.
- `npm install` creates/resolves a dependency lockfile when one is not committed; commit and deploy the resulting `package-lock.json` for reproducible production installs.
- Graceful SIGINT/SIGTERM closes the HTTP server, WhatsApp sockets, and MongoDB connection.

A live WhatsApp connection is required to validate pairing, message delivery, media downloads, group administration, and reconnect behavior.
