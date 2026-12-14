import "dotenv/config";

import { Client, Events, GatewayIntentBits } from "discord.js";

import { startMailWatcher, stopMailWatcher } from "./mailWatcher.ts";

const client = new Client({
  intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildMessages],
});

const token = process.env.DISCORD_TOKEN;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  await stopMailWatcher();
  await client.destroy();
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("unhandledRejection", (reason) => {
  console.error(reason);
});
process.on("uncaughtException", (err) => {
  console.error(err);
});

client.once(Events.ClientReady, async () => {
  console.log(`Connected as ${client.user?.tag}`);
  await startMailWatcher(client);
});

(async () => {
  if (!token)
    return console.log("Please define DISCORD_TOKEN in the .env file !");
  try {
    await client.login(token);
  } catch (err) {
    console.error(err);
    process.exit(1);
  }
})();
