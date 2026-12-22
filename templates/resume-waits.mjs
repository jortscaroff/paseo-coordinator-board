import { constants } from "node:fs";
import { randomUUID } from "node:crypto";
import { createRequire } from "node:module";
import { open, realpath } from "node:fs/promises";
import { isAbsolute, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";

// Host-scheduler entry point for a cold, idle daemon. Normal notifications come from the Board.
const [cli, home, mode] = process.argv.slice(2);
if (!cli || !home || !isAbsolute(cli) || !isAbsolute(home) || (mode !== undefined && mode !== "--once")) {
  throw new Error("Usage: node resume-waits.mjs <absolute-paseo-cli> <absolute-daemon-home> [--once]");
}

async function needsRecovery() {
  let file;
  try {
    file = await open(join(home, "plugin-data", "coordinator-board", "waits.json"),
      constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
    const stat = await file.stat();
    if (!stat.isFile() || stat.size > 2 * 1024 * 1024) throw new Error("Invalid Board wait ledger");
    const ledger = JSON.parse(await file.readFile("utf8"));
    if (ledger.version !== 1 || !Array.isArray(ledger.waits)) throw new Error("Unknown Board wait ledger");
    return ledger.waits.some(wait => wait.status === "watching" || wait.status === "ready");
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  } finally {
    await file?.close();
  }
}

async function resume() {
  const fromCli = createRequire(await realpath(cli));
  const moduleUrl = specifier => pathToFileURL(fromCli.resolve(specifier)).href;
  const [{ createHostClient }, { waitForDaemonReady, readLocalCredentialForTarget }] = await Promise.all([
    import(moduleUrl("@getpaseo/client/node")), import(moduleUrl("@getpaseo/server/daemon-control")),
  ]);
  const { listen } = await waitForDaemonReady(home, { timeoutMs: 5000 });
  const client = createHostClient(listen, {
    clientId: randomUUID(), clientType: "cli", connectTimeoutMs: 5000, reconnect: { enabled: false },
    localCredential: () => readLocalCredentialForTarget(home, listen) ?? undefined,
  });
  let timer;
  try {
    await client.connect();
    const result = await Promise.race([
      client.invokePluginRpc("coordinator-board", "board.resume-waits", {}),
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error("Board wait check timed out")), 15000); }),
    ]);
    if (!Number.isSafeInteger(result?.active) || result.active < 0) throw new Error("Invalid Board wait response");
    return result.active;
  } finally {
    clearTimeout(timer);
    await client.close();
  }
}

while (await needsRecovery()) {
  try {
    if (await resume() === 0 || mode === "--once") break;
  } catch {
    if (mode === "--once") throw new Error("Could not resume local Board waits");
  }
  // Release the connection between checks, including while the host is restarting.
  await delay(30_000);
}
