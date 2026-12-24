import { buildApp } from "./app.js";
import { type Config, loadConfig } from "./config.js";
import { openStore } from "./db/store.js";

let config: Config;
try {
  config = loadConfig(process.env);
} catch (error) {
  console.error((error as Error).message);
  process.exit(1);
}
const store = await openStore(config.env.DATABASE_URL, { onConnectionLost: ({ message }) => app.log.warn({ message }, "a database connection was lost") });
const { app } = await buildApp(config, store);
for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => void app.close().then(() => process.exit(0)));
await app.listen({ host: config.env.HOST, port: config.env.PORT });
