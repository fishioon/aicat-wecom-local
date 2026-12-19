import {readFileSync, statSync} from "node:fs";
import {homedir} from "node:os";
import {join} from "node:path";
import {MAX, fail, parse, integer, bytes} from "./key-protocol";
const json = (data: Buffer) => JSON.parse(data.toString("utf8"));
export function signature(path: string): string {
  const s = statSync(path, { bigint: true });
  return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}
export function stable(path: string, limit = 128 * 1024 * 1024): Buffer {
  const before = signature(path);
  if (statSync(path).size > limit) fail("SOURCE_SIZE");
  const data = readFileSync(path);
  if (!data.equals(readFileSync(path)) || signature(path) !== before)
    fail("SOURCE_CHANGED_NO_RETRY");
  return data;
}
function base64(value: unknown): Buffer {
  if (typeof value !== "string" || value.length > MAX) fail("BASE64_FORMAT");
  const data = Buffer.from(value, "base64");
  if (data.toString("base64") !== value) fail("BASE64_FORMAT");
  return data;
}
function profilePaths(root: string) {
  if (process.platform === "win32") {
    const data = join(root, "Documents/WXWork");
    return { profiles: join(data, "Profiles"), data };
  }
  const container = join(root, "Library/Containers/com.tencent.WeWorkMac/Data");
  return { profiles: join(container, "Documents/Profiles"), data: join(container, "Library/Application Support/WXWork/Data") };
}

function selectedProfile(profiles: string) {
  const selection = json(stable(join(profiles, "setting.json"))).CurrentProfile;
  if (typeof selection !== "string" || !/^[0-9a-f]{32}$/i.test(selection))
    fail("PROFILE_SELECTOR");
  const document = json(stable(join(profiles, selection, "io_data.json")));
  const user = parse(base64(document.user_info));
  if (json(stable(join(profiles, "setting.json"))).CurrentProfile !== selection)
    fail("PROFILE_CHANGED_NO_RETRY");

  const vid = integer(user, 1), gid = integer(user, 24), corpid = integer(user, 13);
  if (vid <= 0n || gid <= 0n || corpid <= 0n || vid === gid)
    fail("VID_PROFILE_IDENTITY_MISMATCH");
  return { selection, document, vid, gid, corpid };
}

export function activeIdentity(profiles: string) {
  const { selection, vid, gid, corpid } = selectedProfile(profiles);
  return { profiles, selection, vid: String(vid), gid: String(gid), corpid: String(corpid) };
}

export type ActiveIdentity = ReturnType<typeof activeIdentity>;

export function requireActiveIdentity(expected: ActiveIdentity) {
  const current = activeIdentity(expected.profiles);
  if (current.selection !== expected.selection || current.vid !== expected.vid ||
      current.gid !== expected.gid || current.corpid !== expected.corpid)
    fail("LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED");
}

export function currentAccount(root: string) {
  const { profiles, data } = profilePaths(root);
  const identity = activeIdentity(profiles);
  const directory = join(profiles, identity.selection);
  return {
    identity, accountId: identity.vid, dataDir: join(data, identity.vid, "Data"),
    imageCacheDirectory: process.platform === "win32" ? undefined : join(directory, "Caches", "Images"),
    conversationSnapshot: join(directory, "conv_snapshot"),
  };
}

export function loadProfile(
  root = homedir(),
  onStage = (_stage: string) => {},
) {
  onStage("LOCAL_PROFILE");
  const { profiles, data } = profilePaths(root);
  const { selection, document, vid, gid, corpid } = selectedProfile(profiles);
  const login = parse(base64(document.login_keys));
  if (integer(login, 1) !== vid) fail("VID_PROFILE_IDENTITY_MISMATCH");
  const [device, sk2, hkey, ticket] = [6, 12, 14, 16].map((n) =>
    bytes(login, n),
  );
  if (
    device.length !== 36 ||
    sk2.length !== 16 ||
    hkey.length !== 16 ||
    !ticket.length
  )
    fail("VID_SAVED_CREDENTIAL_FORMAT");
  return {
    vid,
    gid,
    corpid,
    device,
    sk2,
    hkey,
    ticket,
    data,
    profiles,
    selection,
    imageCacheDirectory: process.platform === "win32" ? undefined : join(profiles, selection, "Caches", "Images"),
  };
}
