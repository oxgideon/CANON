/** Anchors all receipts not yet committed. Sends a transaction from CHECKPOINT_PRIVATE_KEY. */
import { buildApp } from "../app.js";
import { loadConfig } from "../config.js";
import { openStore } from "../db/store.js";

const config = loadConfig({ ...process.env, CHECKPOINT_INTERVAL_SECONDS: "0" });
const { app, service } = await buildApp(config, await openStore(config.env.DATABASE_URL));
try {
  for (let count = 0; ; count++) {
    const checkpoint = await service.checkpoints.commit();
    if (!checkpoint) {
      if (count === 0) console.log("No receipts are waiting to be checkpointed.");
      break;
    }
    console.log(`Checkpoint ${checkpoint.onchainId}: ${checkpoint.leafCount} receipts, root ${checkpoint.root}, tx ${checkpoint.transactionHash ?? "unknown"}`);
  }
} catch (error) {
  console.error(`Checkpoint failed: ${(error as Error).message}`);
  process.exitCode = 1;
} finally {
  await app.close();
}
