import {clientVersion, loadProfile, stable} from "./client-profile";
import {windowsContext} from "./windows-client";
export {loadProfile};
import { createDecipheriv, randomInt } from "node:crypto";
import { closeSync, fstatSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, dirname } from "node:path";
import { execFileSync } from "node:child_process";
import { request as httpsRequest } from "node:https";
import { openDatabase } from "./sqlite";
import {
  MAX,
  fail,
  request,
  response,
  type KeyContext,
} from "./key-protocol";

const uuidPattern =
  /^[0-9A-F]{8}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{4}-[0-9A-F]{12}$/i;
function isBase64Char(code: number): boolean {
  return (
    (code >= 0x30 && code <= 0x39) ||
    (code >= 0x41 && code <= 0x5a) ||
    (code >= 0x61 && code <= 0x7a) ||
    code === 0x2b ||
    code === 0x2f
  );
}
function scanMacho64(slice: Buffer, matches: Set<string>) {
  if (slice.length < 32 || slice.readUInt32LE(0) !== 0xfeedfacf) return;
  const decoded = Buffer.allocUnsafe(48);
  let position = 32;
  for (let i = 0; i < slice.readUInt32LE(16); i++) {
    if (position + 8 > slice.length) fail("MACHO_FORMAT");
    const command = slice.readUInt32LE(position),
      length = slice.readUInt32LE(position + 4);
    if (length < 8 || position + length > slice.length) fail("MACHO_FORMAT");
    if (command === 25) {
      const segname = slice
        .toString("latin1", position + 8, position + 24)
        .replace(/\0.*$/, "");
      if (segname === "__TEXT") {
        const count = slice.readUInt32LE(position + 64);
        for (let j = 0; j < count; j++) {
          const section = position + 72 + 80 * j;
          if (section + 80 > position + length) fail("MACHO_FORMAT");
          const sectname = slice
            .toString("latin1", section, section + 16)
            .replace(/\0.*$/, "");
          if (sectname !== "__const") continue;
          const size = Number(slice.readBigUInt64LE(section + 40)),
            offset = slice.readUInt32LE(section + 48);
          if (offset + size > slice.length) fail("MACHO_FORMAT");
          const end = offset + size - 49;
          for (let p = offset; p <= end; p++) {
            if (slice[p + 48] !== 0xb0) continue;
            let ok = true;
            for (let k = 0; k < 48; k++) {
              const value = ((slice[p + k] ^ 128) - k) & 255;
              if (!isBase64Char(value)) {
                ok = false;
                break;
              }
              decoded[k] = value;
            }
            if (!ok) continue;
            const text = decoded.toString("latin1");
            if (uuidPattern.test(Buffer.from(text, "base64").toString("latin1")))
              matches.add(text.slice(0, 32));
          }
        }
      }
    }
    position += length;
  }
}
export function configKey(binary: Buffer): Buffer {
  if (binary.length < 32) fail("MACHO_FORMAT");
  const matches = new Set<string>();
  if (binary.readUInt32BE(0) === 0xcafebabe) {
    const count = binary.readUInt32BE(4);
    if (8 + count * 20 > binary.length) fail("MACHO_FORMAT");
    for (let i = 0; i < count; i++) {
      const entry = 8 + i * 20;
      const offset = binary.readUInt32BE(entry + 8),
        size = binary.readUInt32BE(entry + 12);
      if (offset + size > binary.length) fail("MACHO_FORMAT");
      scanMacho64(binary.subarray(offset, offset + size), matches);
    }
  } else {
    scanMacho64(binary, matches);
  }
  if (matches.size !== 1) return fail("CONFIG_CONSTANT_NOT_FOUND");
  return Buffer.from([...matches][0], "latin1");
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
export function loadContext(
  root = homedir(),
  onStage = (_stage: string) => {},
): KeyContext {
  const profile = loadProfile(root, onStage);
  if (process.platform === "win32") return windowsContext(profile, onStage);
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
    const version = clientVersion(
      `${info.CFBundleShortVersionString}.${info.CFBundleVersion}`,
    );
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
      gov: info.IsGovVersion === true ? 1 : 0,
    };
  } finally {
    key.fill(0);
  }
}
function databaseIdentity(file: string) {
  const info = statSync(file, { bigint: true, throwIfNoEntry: false });
  if (!info) return fail("DATABASE_NOT_FOUND");
  const wal = statSync(file + "-wal", { throwIfNoEntry: false });
  if (!info.isFile() || (wal && !wal.isFile())) fail("DATABASE_NOT_REGULAR");
  return [info.dev, info.ino].join(":");
}

function inspectDatabase(file: string) {
  const identity = databaseIdentity(file);
  const fd = openSync(file, "r");
  try {
    const info = fstatSync(fd, { bigint: true });
    if ([info.dev, info.ino].join(":") !== identity) fail("DATABASE_CHANGED_NO_RETRY");
    const header = Buffer.alloc(16);
    if (readSync(fd, header, 0, header.length, 0) !== header.length)
      fail("DATABASE_INTEGRITY_CHECK_FAILED");
    if (header.equals(Buffer.from("SQLite format 3\0"))) fail("DATABASE_ALREADY_PLAINTEXT");
    return identity;
  } finally {
    closeSync(fd);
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
  onStage("DATABASE_PREFLIGHT");
  let key: Buffer | undefined;
  try {
    const file = context.dbPath;
    const identity = inspectDatabase(file);
    const sequence = randomInt(1, 0x7ffffffe);
    const prepared = request(context, sequence);
    onStage("KEY_QUERY");
    key = response(
      await transport(prepared.packet, prepared.head),
      context,
      sequence,
    );
    onStage("DATABASE_VERIFICATION");
    if (databaseIdentity(file) !== identity) fail("DATABASE_CHANGED_NO_RETRY");
    const db = openDatabase(file, key.toString("base64"));
    try {
      db.exec("BEGIN");
      db.query("SELECT message_id FROM message_table ORDER BY message_id DESC LIMIT 1").get();
      db.exec("ROLLBACK");
      if (databaseIdentity(file) !== identity) fail("DATABASE_CHANGED_NO_RETRY");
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
          imageCacheDirectory: profile.imageCacheDirectory,
        }) + "\n",
      );
      process.exit(0);
    }
    const context = loadContext(undefined, onStage);
    if (process.argv.includes("--preflight")) {
      inspectDatabase(context.dbPath);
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
