import { MessageFlags, ContainerBuilder } from "discord.js";
import type { Client, SendableChannels } from "discord.js";

import { ImapFlow } from "imapflow";
import type { FetchMessageObject, MessageEnvelopeObject } from "imapflow";

// Read at import time: the .env file must be loaded before this module.
const secure = process.env.MAIL_SECURE !== "false";
const mail = {
  enabled: process.env.MAIL_ENABLED !== "false",
  host: process.env.MAIL_HOST ?? "",
  port: Number(process.env.MAIL_PORT) || (secure ? 993 : 143),
  secure,
  user: process.env.MAIL_USER ?? "",
  password: process.env.MAIL_PASSWORD ?? "",
  mailbox: process.env.MAIL_MAILBOX || "INBOX",
  channelId: process.env.MAIL_CHANNEL_ID ?? "",
};

const MAX_FROM_LENGTH = 120;
const MAX_SUBJECT_LENGTH = 200;
const RECONNECT_BASE_DELAY_MS = 10_000;
const RECONNECT_MAX_DELAY_MS = 5 * 60_000;

/** Where alerts are posted. Set before the mailbox is opened. */
let alertChannel: SendableChannels;

/** Current IMAP connection, `null` while disconnected. */
let imapClient: ImapFlow | null = null;

/**
 * Last UID already handled: where to resume from, kept in memory. `null` until
 * the first connection; 0 is a valid value, for a mailbox that never got a mail.
 */
let lastSeenUid: number | null = null;

/** UIDVALIDITY of the watched mailbox, to detect one recreated by the server. */
let lastUidValidity: bigint | null = null;

/** Prevents two runs from overlapping on a burst of mails. */
let processing = false;

let reconnectTimer: NodeJS.Timeout | undefined;
let reconnectDelayMs = RECONNECT_BASE_DELAY_MS;

/** Tells a deliberate shutdown apart from a network drop. */
let closing = false;

/**
 * Escapes markdown and truncates a mail header.
 *
 * Sender and subject are controlled by whoever sends the mail. `>` is left
 * out on purpose: it only makes a quote at the start of a line, which these
 * values never are. Bare URLs stay clickable; pings are blocked separately by
 * the empty `allowedMentions`.
 */
function sanitize(value: string | Date | undefined, maxLength: number): string {
  return String(value ?? "")
    .replace(/[`*_~|]/g, "\\$&")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

/** Makes an IMAP error readable: firewall, bad credentials, refused port... */
function describeError(err: unknown): string {
  const error = err as
    | (Error & {
        code?: string;
        authenticationFailed?: boolean;
        serverResponseCode?: string;
      })
    | undefined;

  const hints: Record<string, string> = {
    ETIMEDOUT: "IMAP port unreachable from this host (firewall or blocked IMAP)",
    EHOSTUNREACH: "mail host unreachable (DNS or firewall)",
    ENOTFOUND: "IMAP host name not found",
    ECONNREFUSED: "connection refused on IMAP port",
    NoConnection: "IMAP client not connected",
    EConnectionClosed: "connection closed by the server",
    LockTimeout: "inbox lock timeout",
  };

  const code = error?.code;
  const hint = code ? hints[code] : undefined;

  const parts = [error?.message ?? "unknown error"];
  if (code) parts.push(`[${code}]`);
  if (error?.authenticationFailed)
    parts.push("[credentials refused: check MAIL_USER/MAIL_PASSWORD]");
  else if (error?.serverResponseCode)
    parts.push(`[server: ${error.serverResponseCode}]`);
  if (hint) parts.push(`→ ${hint}`);

  return parts.join(" ");
}

/** Posts one mail to the alert channel. */
async function sendAlert(envelope: MessageEnvelopeObject): Promise<void> {
  // The display name is what readers want; the address is only a fallback.
  const sender = (envelope.from ?? [])
    .map((entry) => entry?.name || entry?.address || "")
    .filter(Boolean)
    .join(", ");

  const receivedAt = new Date(envelope.date ?? Date.now());
  const timestamp = Number.isNaN(receivedAt.getTime())
    ? "unknown"
    : `<t:${Math.floor(receivedAt.getTime() / 1000)}:F>`;

  await alertChannel.send({
    components: [
      new ContainerBuilder()
        .addTextDisplayComponents((t) => t.setContent("## 📧 **New mail**"))
        .addSeparatorComponents((s) => s)
        .addTextDisplayComponents((t) =>
          t.setContent(
            `**From:** ${sanitize(sender || "unknown", MAX_FROM_LENGTH)}\n` +
              `**Subject:** ${sanitize(envelope.subject || "(no subject)", MAX_SUBJECT_LENGTH)}`,
          ),
        )
        .addSeparatorComponents((s) => s)
        .addTextDisplayComponents((t) =>
          t.setContent(`-# **Received:** ${timestamp}`),
        ),
    ],
    flags: MessageFlags.IsComponentsV2,
    allowedMentions: { parse: [] },
  });
}

/**
 * Handles the mails that arrived since the last known UID.
 *
 * Loops instead of doing a single pass: mails can arrive while we are sending
 * alerts, and their `exists` event is ignored because `processing` is still
 * true. The next round picks them up.
 */
async function handleExists(): Promise<void> {
  if (processing) return;
  // Without a starting point, we would alert the whole mailbox.
  if (lastSeenUid === null) return;
  processing = true;

  try {
    for (;;) {
      const client = imapClient;
      if (!client) return;

      // Released before sending alerts, so it is not held during a network call.
      const lock = await client.getMailboxLock(mail.mailbox);
      const messages: FetchMessageObject[] = [];
      try {
        // `mailbox.uidNext` is not used as a guard: many servers never refresh
        // it. They may also return a UID below the range (`17:*` can give
        // message 16), hence the filter, which prevents duplicates.
        for await (const message of client.fetch(
          { uid: `${lastSeenUid + 1}:*` },
          { uid: true, envelope: true },
        )) {
          if (message.uid > lastSeenUid) messages.push(message);
        }
      } finally {
        lock.release();
      }

      if (messages.length === 0) return;

      for (const message of messages) {
        lastSeenUid = message.uid;
        try {
          await sendAlert(message.envelope ?? {});
          console.log(`mailWatcher: alert sent (UID ${message.uid})`);
        } catch (err) {
          // One failed alert must not block the next ones.
          console.error(
            `mailWatcher: alert failed (UID ${message.uid}):`,
            describeError(err),
          );
        }
      }
    }
  } catch (err) {
    console.error("mailWatcher: processing interrupted:", describeError(err));
  } finally {
    processing = false;
  }
}

/** Opens the IMAP connection and listens. imapflow handles IDLE on its own. */
async function connect(): Promise<void> {
  const client = new ImapFlow({
    host: mail.host,
    port: mail.port,
    secure: mail.secure,
    auth: { user: mail.user, pass: mail.password },
    logger: false,
  });
  imapClient = client;

  client.on("error", (err) => {
    console.error("mailWatcher: IMAP error:", describeError(err));
  });

  client.on("exists", () => {
    void handleExists();
  });

  client.on("close", () => {
    if (closing) return;
    imapClient = null;
    scheduleReconnect();
  });

  await client.connect();

  const lock = await client.getMailboxLock(mail.mailbox);
  const mailbox = client.mailbox;
  lock.release();
  if (!mailbox) throw new Error(`mailbox ${mail.mailbox} could not be opened`);

  // A new UIDVALIDITY means the mailbox was recreated: old UIDs are meaningless.
  if (mailbox.uidValidity !== lastUidValidity) {
    if (lastSeenUid !== null)
      console.warn("mailWatcher: UIDVALIDITY changed, starting over");
    lastUidValidity = mailbox.uidValidity;
    lastSeenUid = null;
  }

  // On the first connection, mails already there are ignored, otherwise every
  // restart would replay the history. Reconnections resume from `lastSeenUid`
  // to catch up on what arrived during the outage.
  lastSeenUid ??= mailbox.uidNext - 1;

  reconnectDelayMs = RECONNECT_BASE_DELAY_MS;

  console.log(
    `mailWatcher: connected to ${mail.mailbox}, ignoring mails up to UID ${lastSeenUid}`,
  );

  // Opening a mailbox emits no `exists` event: fetch what arrived meanwhile.
  void handleExists();
}

/** Schedules a reconnection with a growing delay. */
function scheduleReconnect(): void {
  if (reconnectTimer) return;

  const delay = reconnectDelayMs;
  reconnectDelayMs = Math.min(reconnectDelayMs * 2, RECONNECT_MAX_DELAY_MS);

  console.warn(`mailWatcher: reconnecting in ${Math.round(delay / 1000)}s`);

  reconnectTimer = setTimeout(() => {
    reconnectTimer = undefined;
    connect().catch((err) => {
      console.error("mailWatcher: connection failed:", describeError(err));
      scheduleReconnect();
    });
  }, delay);
}

/** Starts watching. Call once, when the bot is ready. */
export async function startMailWatcher(client: Client): Promise<void> {
  if (!mail.enabled) {
    console.warn("mailWatcher: disabled (MAIL_ENABLED=false)");
    return;
  }

  const missing = [
    "MAIL_HOST",
    "MAIL_USER",
    "MAIL_PASSWORD",
    "MAIL_CHANNEL_ID",
  ].filter((name) => !process.env[name]);
  if (missing.length > 0) {
    console.error(`mailWatcher: missing in .env: ${missing.join(", ")}`);
    return;
  }

  // Checked before opening the mailbox: a mail that cannot be posted is lost.
  const channel = await client.channels.fetch(mail.channelId).catch((err) => {
    console.error("mailWatcher:", describeError(err));
    return null;
  });
  if (!channel?.isSendable()) {
    console.error(
      `mailWatcher: cannot post in channel ${mail.channelId}, check MAIL_CHANNEL_ID and the bot's access`,
    );
    return;
  }
  alertChannel = channel;

  await connect().catch((err) => {
    // An unreachable mail server must not stop the bot from starting.
    console.error("mailWatcher: first connection failed:", describeError(err));
    scheduleReconnect();
  });
}

/** Closes the connection without reconnecting, so that Node can exit. */
export async function stopMailWatcher(): Promise<void> {
  closing = true;
  clearTimeout(reconnectTimer);
  reconnectTimer = undefined;
  const client = imapClient;
  if (client) await client.logout().catch(() => client.close());
}
