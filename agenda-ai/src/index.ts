import { config } from "./config.js";
import { migrate } from "./db/migrate.js";
import { pool } from "./db/index.js";
import { startOAuthServer } from "./auth/oauth.js";
import { createBot } from "./telegram/bot.js";

async function main(): Promise<void> {
  await migrate();

  const server = await startOAuthServer();
  console.log(`OAuth callback ouvindo em ${config.OAUTH_REDIRECT_URI}`);

  const bot = createBot();
  const me = await bot.api.getMe();
  console.log(`Bot @${me.username} no ar. Modelo: ${config.ANTHROPIC_MODEL}`);

  const shutdown = async (signal: string) => {
    console.log(`\n${signal} recebido, encerrando...`);
    await bot.stop();
    await server.close();
    await pool.end();
    process.exit(0);
  };
  process.once("SIGINT", () => void shutdown("SIGINT"));
  process.once("SIGTERM", () => void shutdown("SIGTERM"));

  await bot.start();
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
