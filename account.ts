import { spawnSync } from "node:child_process";
import path from "node:path";
import { initialize, loadContext } from "./initialize";
import { currentAccount, requireActiveIdentity, type ActiveIdentity } from "./client-profile";
import { windowsAccount } from "./windows-client";
import type { LocalConfig } from "./source";

type Profile = {
  identity?: ActiveIdentity;
  accountId: string;
  dataDir: string;
  conversationSnapshot?: string;
  imageCacheDirectory?: string;
  fileCacheDirectory?: string;
  videoCacheDirectory?: string;
  emotionCacheDirectory?: string;
};

function fixtureResult(script: string, home: string, args: string[]) {
  const result = spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8", env: { ...process.env, HOME: home }, timeout: 45000, maxBuffer: 1024 * 1024,
  });
  const value = JSON.parse(result.stdout || "{}");
  if (typeof value.error === "string") throw Error(value.error);
  if (result.error || result.status !== 0) throw Error("INITIALIZER_FAILED");
  return value;
}

export class InactiveAccount extends Error {
  constructor(readonly activeAccountId: string) {
    super("ACCOUNT_INACTIVE");
  }
}

function publicError(error: unknown, stage: string): Error {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)
    ? error.message
    : stage + "_" + (error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "RUNTIME_ERROR");
  return Error(/^[A-Z][A-Z0-9_]{0,99}$/.test(code) ? code : "LOCAL_DATABASE_OPEN_FAILED");
}

export async function openAccount(
  readSaved: (accountId: string) => Partial<LocalConfig>, userHome: string, initializer: string | undefined, expectedAccountId: string,
): Promise<{ profile: Profile; configuration: LocalConfig }> {
  let stage = "LOCAL_PROFILE";
  const onStage = (value: string) => { stage = value; };
  try {
    if (process.getuid?.() === 0) throw Error("RUN_AS_NORMAL_USER_WITHOUT_SUDO");
    const profile: Profile = initializer ? fixtureResult(initializer, userHome, ["--account"]) : currentAccount(userHome);
    if (typeof profile.accountId !== "string" || !profile.accountId ||
        typeof profile.dataDir !== "string" || !path.isAbsolute(profile.dataDir)) throw Error("INVALID_LOCAL_PROFILE");
    if (expectedAccountId && profile.accountId !== expectedAccountId) throw new InactiveAccount(profile.accountId);
    const dataDir = path.normalize(profile.dataDir);
    const previous = readSaved(profile.accountId);
    const bound = previous.accountId === profile.accountId && !!previous.dataDir && path.relative(dataDir, previous.dataDir) === "";
    const identity = profile.identity;
    if ((previous.corpId && previous.corpId !== identity?.corpid) ||
        (previous.gid && previous.gid !== identity?.gid)) throw Error("LOCAL_COMPANY_MISMATCH");
    let key = previous.key;
    if (!key || !bound) {
      let result;
      if (initializer) {
        result = fixtureResult(initializer, userHome, []);
      } else {
        const context = loadContext(userHome, onStage);
        if (!identity || String(context.vid) !== identity.vid || String(context.gid) !== identity.gid ||
            String(context.corpid) !== identity.corpid) throw Error("LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED");
        requireActiveIdentity(identity);
        result = await initialize(context, undefined, onStage);
      }
      if (result.accountId !== profile.accountId || path.normalize(result.dataDir || "") !== dataDir)
        throw Error("LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED");
      key = result.key;
    } else if (!initializer && identity && process.platform === "win32") {
      onStage("ACCOUNT_CONFIG");
      windowsAccount(path.dirname(dataDir), identity.gid, identity.corpid);
    }
    if (identity) requireActiveIdentity(identity);
    if (typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(key)) throw Error("INVALID_BASE64_KEY");
    return { profile, configuration: {
      accountId: profile.accountId, dataDir, key, corpId: identity?.corpid, gid: identity?.gid,
    } };
  } catch (error) {
    if (error instanceof InactiveAccount) throw error;
    throw publicError(error, stage);
  }
}
