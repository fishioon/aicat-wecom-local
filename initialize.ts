import { createDecipheriv, createHash, randomInt } from "node:crypto";
import {
  readFileSync,
  statSync,
  existsSync,
  mkdtempSync,
  writeFileSync,
  rmSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { request as httpsRequest } from "node:https";
import { openDatabase } from "./sqlite";
import {
  MAX,
  fail,
  parse,
  integer,
  bytes,
  request,
  response,
  type KeyContext,
} from "./key-protocol";

const binaryHash =
  "079eabdc95281c62b4daf7f431124dff53caf5d11ccbe1f8715b2b2f56a4daf2";
function signature(path: string): string {
  const s = statSync(path, { bigint: true });
  return [s.ino, s.size, s.mtimeNs, s.ctimeNs].join(":");
}
function stable(path: string, limit = 128 * 1024 * 1024): Buffer {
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
export function configKey(binary: Buffer): Buffer {
  if (createHash("sha256").update(binary).digest("hex") !== binaryHash)
    fail("NATIVE_BINARY_CHANGED");
  let position = 32;
  const va = 0x10b6c63c9n;
  for (let i = 0; i < binary.readUInt32LE(16); i++) {
    const command = binary.readUInt32LE(position),
      length = binary.readUInt32LE(position + 4);
    if (length < 8 || position + length > binary.length) fail("MACHO_FORMAT");
    if (command === 25) {
      for (let j = 0; j < binary.readUInt32LE(position + 64); j++) {
        const section = position + 72 + 80 * j;
        const start = binary.readBigUInt64LE(section + 32),
          size = binary.readBigUInt64LE(section + 40);
        if (start <= va && va < start + size) {
          const offset = binary.readUInt32LE(section + 48) + Number(va - start);
          if (offset + 49 > binary.length) fail("MACHO_FORMAT");
          return Buffer.from(
            binary
              .subarray(offset, offset + 32)
              .map((value, index) => ((value ^ 128) - index) & 255),
          );
        }
      }
    }
    position += length;
  }
  return fail("CONFIG_CONSTANT_NOT_FOUND");
}
function json(data: Buffer): any {
  return JSON.parse(data.toString("utf8"));
}
export function decryptConfig(data: Buffer, key: Buffer): any {
  const cipher = createDecipheriv("aes-256-ecb", key, null);
  const plain = Buffer.concat([cipher.update(data), cipher.final()]);
  try {
    let text = "",
      quoted = false,
      escaped = false;
    for (const value of plain.toString("latin1")) {
      if (quoted && value.charCodeAt(0) < 32)
        text += "\\u" + value.charCodeAt(0).toString(16).padStart(4, "0");
      else text += value;
      if (value === '"' && !escaped) quoted = !quoted;
      escaped = value === "\\" && !escaped;
    }
    return JSON.parse(text).config;
  } finally {
    plain.fill(0);
  }
}
export function loadProfile(
  root = homedir(),
  onStage = (_stage: string) => {},
) {
  onStage("LOCAL_PROFILE");
  const container = join(root, "Library/Containers/com.tencent.WeWorkMac/Data");
  const profiles = join(container, "Documents/Profiles");
  const selection = json(stable(join(profiles, "setting.json"))).CurrentProfile;
  if (typeof selection !== "string" || !/^[0-9a-f]{32}$/i.test(selection))
    fail("PROFILE_SELECTOR");
  const document = json(stable(join(profiles, selection, "io_data.json")));
  const login = parse(base64(document.login_keys)),
    user = parse(base64(document.user_info));
  const vid = integer(login, 1),
    gid = integer(user, 24),
    corpid = integer(user, 13);
  if (
    vid !== integer(user, 1) ||
    vid <= 0n ||
    gid <= 0n ||
    corpid <= 0n ||
    vid === gid
  )
    fail("VID_PROFILE_IDENTITY_MISMATCH");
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
  const data = join(container, "Library/Application Support/WXWork/Data");
  if (json(stable(join(profiles, "setting.json"))).CurrentProfile !== selection)
    fail("PROFILE_CHANGED_NO_RETRY");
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
  };
}
export function loadContext(
  root = homedir(),
  onStage = (_stage: string) => {},
): KeyContext {
  const profile = loadProfile(root, onStage);
  onStage("CLIENT_BINARY");
  const app = "/Applications/企业微信.app/Contents";
  const key = configKey(stable(join(app, "MacOS/企业微信"), 512 * 1024 * 1024));
  try {
    const {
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
    } = profile;
    onStage("ACCOUNT_CONFIG");
    const global = decryptConfig(stable(join(data, "Global/Config.bin")), key);
    const account = decryptConfig(
      stable(join(data, String(vid), "Config.bin")),
      key,
    );
    if (
      String(global.QrcodeLoginUserId) !== String(vid) ||
      String(global.UserGidKey) !== String(gid) ||
      String(account.QrcodeLoginUserId) !== String(vid) ||
      !Buffer.from(global.DeviceIdKey, "latin1").equals(device)
    )
      fail("VID_NOT_CURRENT_OWN_ACCOUNT");
    const dbVersion = BigInt(account.DbKeyVerKey);
    if (dbVersion <= 0n || dbVersion >= 1n << 32n)
      fail("EXISTING_DB_VERSION_REQUIRED");
    onStage("CLIENT_VERSION");
    const info = json(
      execFileSync(
        "/usr/bin/plutil",
        ["-convert", "json", "-o", "-", join(app, "Info.plist")],
        { maxBuffer: MAX },
      ),
    );
    const version = Buffer.from(
      info.CFBundleShortVersionString + "." + info.CFBundleVersion,
    );
    if (
      version.toString() !== "5.0.13.95049" ||
      typeof info.IsGovVersion !== "boolean"
    )
      fail("VID_CLIENT_VERSION_CHANGED");
    if (
      json(stable(join(profiles, "setting.json"))).CurrentProfile !== selection
    )
      fail("PROFILE_CHANGED_NO_RETRY");
    return {
      vid,
      gid,
      corpid,
      device,
      sk2,
      hkey,
      ticket,
      dbVersion,
      version,
      dbPath: join(data, String(vid), "Data/message.db"),
      docker: Buffer.from(
        global.kDockerIdKey === "DOCKER_ID_APPLE_STORE"
          ? ""
          : (global.kDockerIdKey ?? ""),
        "latin1",
      ),
      language:
        global.kPreferedLanguageKey === "en"
          ? 1
          : global.kPreferedLanguageKey === "zh-HK"
            ? 2
            : 0,
      gov: Number(info.IsGovVersion),
    };
  } finally {
    key.fill(0);
  }
}
export function snapshot(source: string, target: string) {
  const files = [source, source + "-wal"];
  const signatures = files.map((file) =>
    existsSync(file) ? signature(file) : null,
  );
  if (!signatures[0]) fail("DATABASE_NOT_FOUND");
  const buffers = files.map((file, i) => (signatures[i] ? stable(file) : null));
  if (buffers[0]!.subarray(0, 16).equals(Buffer.from("SQLite format 3\0")))
    fail("DATABASE_ALREADY_PLAINTEXT");
  for (let i = 0; i < files.length; i++) {
    if ((existsSync(files[i]) ? signature(files[i]) : null) !== signatures[i])
      fail("DATABASE_CHANGED_NO_RETRY");
    if (buffers[i])
      writeFileSync(target + (i ? "-wal" : ""), buffers[i]!, {
        mode: 0o600,
        flag: "wx",
      });
  }
}
export function post(packet: Buffer, head: string): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const req = httpsRequest(
      {
        hostname: "i.work.weixin.qq.com",
        path: "/cgi-bin/key",
        port: 443,
        method: "POST",
        agent: false,
        rejectUnauthorized: true,
        headers: {
          "Content-Type": "application/x-protobuf",
          HeadHex: head,
          "Content-Length": packet.length,
          Connection: "close",
        },
      },
      (res) => {
        if (res.statusCode !== 200) {
          res.destroy();
          req.destroy();
          reject(Error("HTTP_REJECTED"));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on("data", (chunk: Buffer) => {
          size += chunk.length;
          if (size > MAX) req.destroy(Error("RESPONSE_SIZE"));
          else chunks.push(chunk);
        });
        res.on("end", () => resolve(Buffer.concat(chunks)));
        res.on("error", () => reject(Error("TRANSPORT_FAILED_NO_RETRY")));
      },
    );
    const timer = setTimeout(
      () => req.destroy(Error("TRANSPORT_TIMEOUT_NO_RETRY")),
      40000,
    );
    req.on("close", () => clearTimeout(timer));
    req.on("error", () => reject(Error("TRANSPORT_FAILED_NO_RETRY")));
    req.end(packet);
  });
}
export async function initialize(
  context: KeyContext,
  transport = post,
  onStage = (_stage: string) => {},
) {
  onStage("DATABASE_SNAPSHOT");
  const directory = mkdtempSync(join(tmpdir(), "aicat-wecom-init-"));
  let key: Buffer | undefined;
  try {
    const file = join(directory, "message.db");
    snapshot(context.dbPath, file);
    const sequence = randomInt(1, 0x7ffffffe);
    const prepared = request(context, sequence);
    onStage("KEY_QUERY");
    key = response(
      await transport(prepared.packet, prepared.head),
      context,
      sequence,
    );
    onStage("DATABASE_VERIFICATION");
    const db = openDatabase(file, key.toString("base64"));
    try {
      const check = db.query("PRAGMA quick_check").values();
      if (check.length !== 1 || check[0][0] !== "ok")
        fail("STOCK_QUICK_CHECK_FAILED");
      db.query("SELECT message_id FROM message_table LIMIT 0").all();
    } finally {
      db.close();
    }
    return {
      accountId: String(context.vid),
      dataDir: dirname(context.dbPath),
      key: key.toString("base64"),
    };
  } finally {
    key?.fill(0);
    context.sk2.fill(0);
    context.hkey.fill(0);
    context.ticket.fill(0);
    rmSync(directory, { recursive: true, force: true });
  }
}
if (import.meta.main) {
  let stage = "LOCAL_PREFLIGHT";
  const onStage = (value: string) => {
    stage = value;
  };
  try {
    if (process.getuid?.() === 0) fail("RUN_AS_NORMAL_USER_WITHOUT_SUDO");
    if (process.argv.includes("--account")) {
      const profile = loadProfile(undefined, onStage);
      process.stdout.write(
        JSON.stringify({
          accountId: String(profile.vid),
          dataDir: join(profile.data, String(profile.vid), "Data"),
          imageCacheDirectory: join(profile.profiles, profile.selection, "Caches", "Images"),
        }) + "\n",
      );
      process.exit(0);
    }
    const context = loadContext(undefined, onStage);
    if (process.argv.includes("--preflight")) {
      const directory = mkdtempSync(join(tmpdir(), "aicat-wecom-preflight-"));
      try {
        snapshot(context.dbPath, join(directory, "message.db"));
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
      process.stdout.write('{"preflight":true}\n');
    } else
      process.stdout.write(
        JSON.stringify(await initialize(context, post, onStage)) + "\n",
      );
  } catch (error) {
    const code =
      error instanceof Error && /^[A-Z][A-Z0-9_]+$/.test(error.message)
        ? error.message
        : stage +
          "_" +
          (error instanceof Error &&
          "code" in error &&
          typeof error.code === "string" &&
          /^[A-Z][A-Z0-9_]{0,60}$/.test(error.code)
            ? error.code
            : "RUNTIME_ERROR");
    process.stdout.write(JSON.stringify({ error: code }) + "\n");
    process.exitCode = 1;
  }
}
