# MailBotWatcher

A small Discord bot that watches an IMAP mailbox and posts an alert in a channel each time a new mail arrives.

Each alert shows the **sender**, the **subject** and the **reception time**. The body of the mail is never read, and the mail is left untouched in the mailbox (not marked as read, not moved).

## How it works

- The bot connects to the mailbox over IMAP and waits for new mail with IMAP IDLE (handled by [imapflow](https://imapflow.com)), so alerts are near-instant and there is no polling.
- On the first connection, the mails already in the mailbox are ignored: only mails that arrive afterwards trigger an alert.
- If the connection drops, the bot reconnects on its own (waiting 10 s, then doubling the delay up to 5 min) and catches up on the mails received during the outage.
- Sender and subject are controlled by whoever sends the mail, so markdown is escaped, the text is truncated and Discord mentions are disabled (an incoming mail cannot ping `@everyone`).
- A failed alert does not block the following ones, and an unreachable mail server does not stop the bot from starting.

## Requirements

- **Node.js 22.18 or later** (the sources are TypeScript files that Node runs directly in development).
- A **Discord bot** and its token.
- An **IMAP account** (host, user and password). Providers such as Gmail or Outlook usually require an app password instead of your normal password.

## Setup

### 1. Create the Discord bot

1. Create an application in the [Discord Developer Portal](https://discord.com/developers/applications), add a bot to it and copy its **token**.
2. Invite the bot to your server with the `bot` scope and the **View Channel** and **Send Messages** permissions. No privileged intent is needed.
3. Enable Developer Mode in Discord (User Settings → Advanced), then right-click the channel for the alerts → **Copy Channel ID**.

### 2. Install and configure

```bash
git clone https://github.com/Slownover/MailBotWatcher.git
cd MailBotWatcher
npm install
cp .env.example .env
```

Fill in `.env` (see [Configuration](#configuration)). This file contains secrets and is ignored by Git: never commit it.

### 3. Run

```bash
# Development: runs the TypeScript sources and restarts on every change
npm run dev

# Production: compile, then run the compiled code
npm run build
node dist/index.js
```

The bot reads `.env` from the directory it is started in. When everything is fine, the logs look like this:

```
Connected as MailBot#1234
mailWatcher: connected to INBOX, ignoring mails up to UID 42
```

Stop it with `Ctrl+C` (or `SIGTERM`): the IMAP connection is closed cleanly.

## Configuration

All settings are environment variables, read from `.env`.

| Variable          | Required | Default | Description                                                        |
| ----------------- | :------: | ------- | ------------------------------------------------------------------ |
| `DISCORD_TOKEN`   |   yes    |         | Token of the Discord bot.                                          |
| `MAIL_HOST`       |   yes    |         | IMAP server host name, e.g. `imap.example.com`.                    |
| `MAIL_USER`       |   yes    |         | IMAP login.                                                        |
| `MAIL_PASSWORD`   |   yes    |         | IMAP password (or app password).                                   |
| `MAIL_CHANNEL_ID` |   yes    |         | ID of the Discord channel where alerts are posted.                 |
| `MAIL_ENABLED`    |    no    | `true`  | Set to `false` to start the bot without watching the mailbox.      |
| `MAIL_PORT`       |    no    | `993`   | IMAP port (`143` when `MAIL_SECURE=false`).                        |
| `MAIL_SECURE`     |    no    | `true`  | Use TLS from the start of the connection. Set to `false` to disable it. |
| `MAIL_MAILBOX`    |    no    | `INBOX` | Name of the mailbox (folder) to watch.                             |

If a required `MAIL_*` variable is missing, or the bot cannot post in `MAIL_CHANNEL_ID`, the mail watcher logs the reason and does not start.

## Limitations

- **One account, one mailbox, one channel.**
- **The state is kept in memory.** Mails received while the bot is stopped are not alerted when it starts again, because the first connection always ignores what is already in the mailbox. A reconnection after a network drop, on the other hand, catches up.
- If the server recreates the mailbox (its `UIDVALIDITY` changes), the bot starts over from the current state and ignores the existing mails.

## Project structure

```
src/
├── index.ts        Discord client, startup and graceful shutdown
└── mailWatcher.ts  IMAP connection, new-mail detection, reconnection, alert message
```

## Tech stack

[TypeScript](https://www.typescriptlang.org), [discord.js](https://discord.js.org) v14 (alerts are sent as Components V2 messages), [imapflow](https://imapflow.com) and [dotenv](https://github.com/motdotla/dotenv).

## License

[MIT](LICENSE) © Slownover
