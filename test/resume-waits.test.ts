import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

const scratch: string[] = [];
afterEach(async () => { await Promise.all(scratch.splice(0).map(path => rm(path, { recursive: true, force: true }))); });

test("the local recovery command contacts only its own Board when its wait ledger needs reconciliation", async () => {
  const root = await mkdtemp(join(tmpdir(), "board-wait-recovery-"));
  scratch.push(root);
  const home = join(root, "daemon");
  const ledger = join(home, "plugin-data", "coordinator-board");
  const cli = join(root, "cli", "bin", "paseo");
  const library = join(root, "cli", "node_modules", "@getpaseo");
  const recorded = join(home, "connection.json");
  await Promise.all([mkdir(ledger, { recursive: true }), mkdir(join(root, "cli", "bin"), { recursive: true }), mkdir(library, { recursive: true })]);
  const run = () => spawnSync(process.execPath, [join(import.meta.dir, "../templates/resume-waits.mjs"), cli, home, "--once"], { encoding: "utf8", timeout: 10000 });

  // The missing executable is intentional. Empty or settled ledgers never open a host connection.
  expect(run().status).toBe(0);
  await writeFile(join(ledger, "waits.json"), JSON.stringify({ version: 1, waits: [{ status: "unconfirmed" }] }));
  expect(run().status).toBe(0);
  await writeFile(cli, "");
  async function fakeExport(name: string, entry: string, code: string) {
    const directory = join(library, name);
    await mkdir(directory);
    await writeFile(join(directory, "package.json"), JSON.stringify({ type: "module", exports: { ["./" + entry]: "./entry.mjs" } }));
    await writeFile(join(directory, "entry.mjs"), code);
  }
  await fakeExport("server", "daemon-control", `
    export async function waitForDaemonReady(home) { return {listen: home}; }
    export function readLocalCredentialForTarget() { return "test-fixture"; }`);
  await fakeExport("client", "node", `
    import { writeFile } from "node:fs/promises";
    import { join } from "node:path";
    export function createHostClient(home, options) {
      return {
        async connect() { if (options.localCredential() !== "test-fixture") throw new Error("Missing local fixture credential"); },
        async invokePluginRpc(plugin, method, input) {
          await writeFile(join(home, "connection.json"), JSON.stringify({home, plugin, method, input}));
          return {active: 1};
        },
        async close() {}
      };
    }`);
  for (const status of ["ready", "watching"]) {
    await writeFile(join(ledger, "waits.json"), JSON.stringify({ version: 1, waits: [{ status }] }));
    expect(run().status).toBe(0);
    expect(JSON.parse(await readFile(recorded, "utf8"))).toEqual({ home, plugin: "coordinator-board", method: "board.resume-waits", input: {} });
    await rm(recorded);
  }
});
