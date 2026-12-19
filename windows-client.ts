import {createHash} from "node:crypto";
import {execFileSync} from "node:child_process";
import {join} from "node:path";
import {loadProfile, stable} from "./client-profile";
import {fail, MAX, type KeyContext} from "./key-protocol";

export function windowsAccount(directory: string, gid: string, corpid: string) {
  const raw = stable(join(directory, "Config.cfg")).toString("utf8");
  const account = JSON.parse(raw, (name, value, context?: {source: string}) => {
    if (typeof value === "number" && (name === "LoginUserGlobalId" || name === "LoginCompanyId"))
      return context?.source ?? (Number.isSafeInteger(value) ? String(value) : null);
    return value;
  }).config;
  if (!account || !Object.hasOwn(account, "LoginCompanyId") || !account.LoginCompanyId)
    fail("LOCAL_COMPANY_ID_MISSING");
  if (account.LoginCompanyId !== corpid) fail("LOCAL_COMPANY_MISMATCH");
  if (Object.hasOwn(account, "LoginUserGlobalId") && account.LoginUserGlobalId !== gid)
    fail("VID_NOT_CURRENT_OWN_ACCOUNT");
  return account;
}

export function windowsContext(profile: ReturnType<typeof loadProfile>, onStage: (stage: string) => void): KeyContext {
  onStage("CLIENT_BINARY");
  const script = `$ErrorActionPreference='Stop';[Console]::OutputEncoding=[System.Text.Encoding]::UTF8;$paths=@(Get-Process WXWork|Select-Object -ExpandProperty Path -Unique);if($paths.Count -ne 1){throw 'Client not running'};$info=Get-Item -LiteralPath $paths[0];@{path=$info.FullName;version=$info.VersionInfo.ProductVersion}|ConvertTo-Json -Compress`;
  const executable = join(process.env.SystemRoot || "C:\\Windows", "System32/WindowsPowerShell/v1.0/powershell.exe");
  const client = JSON.parse(execFileSync(executable, ["-NoProfile", "-NonInteractive", "-EncodedCommand", Buffer.from(script, "utf16le").toString("base64")], {encoding:"utf8", windowsHide:true, timeout:15000, maxBuffer:MAX}));
  if (client.version !== "5.0.16.6016") fail("VID_CLIENT_VERSION_CHANGED");
  if (createHash("sha256").update(stable(client.path,512*1024*1024)).digest("hex") !== "f465a28e8bb0090b12632e2778b2b72995d4bab8efae5e101666ca1aa9ad752c") fail("NATIVE_BINARY_CHANGED");
  onStage("ACCOUNT_CONFIG");
  const account = windowsAccount(join(profile.data, String(profile.vid)), String(profile.gid), String(profile.corpid));
  if (typeof account.DbKeyVerKey !== "string" || !/^[1-9][0-9]*$/.test(account.DbKeyVerKey)) fail("EXISTING_DB_VERSION_REQUIRED");
  const dbVersion = BigInt(account.DbKeyVerKey);
  if (dbVersion >= 1n << 32n) fail("EXISTING_DB_VERSION_REQUIRED");
  if (JSON.parse(stable(join(profile.profiles,"setting.json")).toString("utf8")).CurrentProfile !== profile.selection) fail("PROFILE_CHANGED_NO_RETRY");
  return {
    vid:profile.vid, gid:profile.gid, corpid:profile.corpid,
    device:profile.device, sk2:profile.sk2, hkey:profile.hkey, ticket:profile.ticket,
    dbVersion, dbPath:join(profile.data,String(profile.vid),"Data/message.db"),
    version:Buffer.from(client.version), protocolVersion:65537,
    docker:Buffer.alloc(0), language:0, gov:0,
  };
}
