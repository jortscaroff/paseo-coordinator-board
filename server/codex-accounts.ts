import type { PluginHandlerContext, PluginServerContext } from "@getpaseo/plugin/server";
import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { lstat, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { z } from "zod";
import { cancelCodexSignIn, finishCodexSignIn, startCodexSignIn, type CodexSignIn, type CodexSignInMethod } from "../shared/codex-accounts";

type Config = PluginHandlerContext["paseo"]["config"];
const signInLifetime = 15 * 60_000;
const requestTimeout = 20_000;
const connectionError = "Codex에 연결할 수 없습니다. Paseo 호스트의 Codex CLI를 확인해 주세요. / Could not connect to Codex. Check the Codex CLI on the Paseo host.";
const loginError = "Codex 로그인을 시작할 수 없습니다. 다른 로그인 방식을 시도해 주세요. / Could not start Codex sign-in. Try the other sign-in method.";

const rpcReply = z.object({ id: z.number(), result: z.unknown() });
const officialUrl = z.url().refine(value => new URL(value).origin === "https://auth.openai.com");
const authChallenge = z.discriminatedUnion("type", [
  z.object({ type: z.literal("chatgpt"), authUrl: officialUrl }),
  z.object({ type: z.literal("chatgptDeviceCode"), verificationUrl: officialUrl, userCode: z.string().min(1).max(32) }),
]);
const accountProfile = z.object({ extends: z.literal("codex"), env: z.object({ CODEX_HOME: z.string() }) });
const accountResult = z.object({ account: z.object({ type: z.string() }).nullable() });

class CodexLogin {
  private readonly child;
  private readonly pending = new Map<number, (result: unknown) => void>();
  private sequence = 0;
  private closed = false;
  private readonly expiry;

  constructor(directory: string, onClose: () => void) {
    const env: NodeJS.ProcessEnv = { ...process.env, CODEX_HOME: directory };
    for (const key of ["OPENAI_API_KEY", "CODEX_API_KEY", "CODEX_ACCESS_TOKEN", "OPENAI_BASE_URL"]) delete env[key];
    this.child = spawn("codex", ["app-server", "--listen", "stdio://", "-c", 'cli_auth_credentials_store="file"'], {
      cwd: directory, env, shell: false, stdio: ["pipe", "pipe", "ignore"], windowsHide: true,
    });
    const lines = createInterface({ input: this.child.stdout });
    lines.on("line", line => {
      let message: unknown;
      try { message = JSON.parse(line); } catch { return; }
      const reply = rpcReply.safeParse(message);
      if (reply.success) this.pending.get(reply.data.id)?.(reply.data.result);
    });
    this.child.stdin.on("error", () => this.close());
    this.child.once("error", () => this.close());
    this.child.once("close", () => {
      lines.close();
      this.close();
      onClose();
    });
    this.expiry = setTimeout(() => this.close(), signInLifetime);
    this.expiry.unref();
  }

  private request(method: string, params: object): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error(connectionError));
    const id = ++this.sequence;
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(() => {
        this.close();
      }, requestTimeout);
      this.pending.set(id, result => {
        clearTimeout(timeout);
        this.pending.delete(id);
        if (result === undefined) reject(new Error(method === "account/login/start" ? loginError : connectionError));
        else resolve(result);
      });
      this.child.stdin.write(JSON.stringify({ id, method, params }) + "\n");
    });
  }

  async start(method: CodexSignInMethod): Promise<CodexSignIn> {
    await this.request("initialize", { clientInfo: { name: "paseo-coordinator-board", version: "1" } });
    this.child.stdin.write('{"method":"initialized"}\n');
    if (await this.signedIn()) return { kind: "signed-in" };
    const challenge = authChallenge.safeParse(await this.request("account/login/start", {
      type: method === "device" ? "chatgptDeviceCode" : "chatgpt",
    }));
    if (!challenge.success) throw new Error(loginError);
    return challenge.data.type === "chatgptDeviceCode"
      ? { kind: "device", url: challenge.data.verificationUrl, code: challenge.data.userCode }
      : { kind: "browser", url: challenge.data.authUrl };
  }

  async signedIn() {
    const response = accountResult.safeParse(await this.request("account/read", { refreshToken: false }));
    if (!response.success) throw new Error(connectionError);
    return response.data.account?.type === "chatgpt";
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.expiry);
    for (const complete of this.pending.values()) complete(undefined);
    this.child.stdin.destroy();
    this.child.kill();
  }
}

function identity(home: string, name: string) {
  const normalized = name.normalize("NFKC").toLowerCase();
  const slug = normalized.replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 28) || "profile";
  const hash = createHash("sha256").update(normalized).digest("hex").slice(0, 12);
  const provider = `codex-account-${slug}-${hash}`;
  const directory = join(home, provider);
  return { provider, directory };
}

async function profileExists(config: Config, provider: string, directory: string, name: string) {
  const providers = (await config.get()).config.providers ?? {};
  const entry = providers[provider];
  const profile = accountProfile.safeParse(entry);
  if (profile.success && profile.data.env.CODEX_HOME === directory) return true;
  const label = name.normalize("NFKC").toLowerCase();
  if (entry || label === "codex" || Object.values(providers).some(entry =>
    typeof entry.label === "string" && entry.label.normalize("NFKC").toLowerCase() === label)) {
    throw new Error("이미 사용 중인 실행기 이름입니다. 다른 이름을 선택해 주세요. / This provider name is already in use. Choose another name.");
  }
  return false;
}

export function registerCodexAccounts(server: PluginServerContext, home: string) {
  const profiles = join(home, "provider-homes");
  const signIns = new Map<string, { login: CodexLogin; challenge: Promise<CodexSignIn> }>();
  const starting = new Set<string>();

  server.handle(startCodexSignIn, async ({ name, method }, { paseo }): Promise<CodexSignIn> => {
    const { provider, directory } = identity(profiles, name);
    const existing = signIns.get(provider);
    if (existing) return existing.challenge;
    if (starting.has(provider)) throw new Error("로그인을 준비하고 있습니다. / Sign-in is being prepared.");
    starting.add(provider);
    try {
      if (await profileExists(paseo.config, provider, directory, name)) return { kind: "signed-in" };
      await mkdir(directory, { recursive: true, mode: 0o700 });
      if (!(await lstat(directory)).isDirectory()) throw new Error(connectionError);
      const login = new CodexLogin(directory, () => {
        if (signIns.get(provider)?.login === login) signIns.delete(provider);
      });
      const challenge = login.start(method).catch(error => {
        signIns.delete(provider);
        login.close();
        throw error;
      });
      signIns.set(provider, { login, challenge });
      return await challenge;
    } finally {
      starting.delete(provider);
    }
  });
  server.handle(finishCodexSignIn, async ({ name }, { paseo }) => {
    const { provider, directory } = identity(profiles, name);
    const signIn = signIns.get(provider);
    if (!await profileExists(paseo.config, provider, directory, name)) {
      if (!signIn) throw new Error("로그인이 만료되었습니다. 다시 시작해 주세요. / Sign-in expired. Start it again.");
      await signIn.challenge;
      if (!await signIn.login.signedIn()) return { kind: "waiting" } as const;
      if (signIns.get(provider) !== signIn) {
        throw new Error("로그인이 취소되었습니다. 다시 시작해 주세요. / Sign-in was cancelled. Start it again.");
      }
      const { config } = await paseo.config.patch({
        providers: { [provider]: { extends: "codex", label: name, env: { CODEX_HOME: directory } } },
      });
      const profile = accountProfile.safeParse(config.providers?.[provider]);
      if (!profile.success || profile.data.env.CODEX_HOME !== directory) {
        throw new Error("Paseo에서 실행기 등록을 확인할 수 없습니다. / Paseo did not confirm provider registration.");
      }
    }
    signIns.delete(provider);
    signIn?.login.close();
    return { kind: "added", provider } as const;
  });
  server.handle(cancelCodexSignIn, ({ name }) => {
    const { provider } = identity(profiles, name);
    signIns.get(provider)?.login.close();
    signIns.delete(provider);
    return {};
  });

  return () => {
    for (const { login } of signIns.values()) login.close();
    signIns.clear();
  };
}
