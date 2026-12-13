import { spawnSync } from "node:child_process";
import path from "node:path";
import { initialize, loadContext } from "./initialize";
import { currentAccount } from "./client-profile";
import type { LocalConfig } from "./source";

type Profile = {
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

function publicError(error: unknown, stage: string): Error {
  const code = error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)
    ? error.message
    : stage + "_" + (error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "RUNTIME_ERROR");
  return Error(/^[A-Z][A-Z0-9_]{0,99}$/.test(code) ? code : "LOCAL_DATABASE_OPEN_FAILED");
}

function configuredAccount(previous: Partial<LocalConfig>): Profile {
  const { accountId, dataDir } = previous;
  if (!accountId || !dataDir || !/^[1-9]\d*$/.test(accountId))
    throw Error("LOCAL_DATABASE_CONFIGURATION_REQUIRED");
  if (!path.isAbsolute(dataDir) || path.basename(path.dirname(dataDir)) !== accountId || path.basename(dataDir) !== "Data")
    throw Error("LOCAL_DATABASE_DIRECTORY_MISMATCH");
  return { accountId, dataDir };
}

export async function openAccount(
  previous: Partial<LocalConfig>, userHome: string, initializer: string | undefined, userInitiated: boolean,
): Promise<{ profile: Profile; configuration: LocalConfig }> {
  let stage = "LOCAL_PROFILE";
  const onStage = (value: string) => { stage = value; };
  try {
    if (process.getuid?.() === 0) throw Error("RUN_AS_NORMAL_USER_WITHOUT_SUDO");
    const current = initializer ? fixtureResult(initializer, userHome, ["--account"]) : currentAccount(userHome);
    const profile: Profile = current ?? configuredAccount(previous);
    if (typeof profile.accountId !== "string" || !profile.accountId ||
        typeof profile.dataDir !== "string" || !path.isAbsolute(profile.dataDir)) throw Error("INVALID_LOCAL_PROFILE");
    const dataDir = path.normalize(profile.dataDir);
    const bound = previous.accountId === profile.accountId && !!previous.dataDir && path.relative(dataDir, previous.dataDir) === "";
    const firstBinding = userInitiated && !previous.accountId && !previous.dataDir;
    let key = previous.key;
    if (!key || !(bound || firstBinding)) {
      if (!current) throw Error("LOCAL_DATABASE_KEY_REQUIRED");
      if (!userInitiated) throw Error("LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED");
      const result = initializer ? fixtureResult(initializer, userHome, []) : await initialize(loadContext(userHome, onStage), undefined, onStage);
      if (result.accountId !== profile.accountId || path.normalize(result.dataDir || "") !== dataDir)
        throw Error("LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED");
      key = result.key;
    }
    if (typeof key !== "string" || !/^[A-Za-z0-9+/]{22}==$/.test(key)) throw Error("INVALID_BASE64_KEY");
    return { profile, configuration: { accountId: profile.accountId, dataDir, key } };
  } catch (error) {
    throw publicError(error, stage);
  }
}
