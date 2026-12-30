#!/usr/bin/env bun
import {
  constants,
  createCipheriv,
  createDecipheriv,
  publicEncrypt,
  randomBytes,
  randomInt,
  timingSafeEqual,
} from "node:crypto";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { Socket } from "node:net";
import { homedir } from "node:os";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { bytes, integer, parse } from "./key-protocol";

const PREVIEW = "https://channels.weixin.qq.com/finder-preview/pages/feed";
const DEFAULT_GATEWAY = "112.60.24.249";
const DEFAULT_PORT = 8080;
const FNV_OFFSET = 0x811c9dc5;
const FNV_PRIME = 0x01000193;
const SERVER_PUBLIC_KEY = `-----BEGIN PUBLIC KEY-----
MIGfMA0GCSqGSIb3DQEBAQUAA4GNADCBiQKBgQCl7nQKOx7qVPyGITJ8SREeZBA2
6IELzT7W0RURuiV7hg/oSravXEAYvbutflCBXjVCSlGI+cy1sVKIZqpeKRRuqAOf
H2YY9BlHMf12atPREI6gazaP7yVHxpVOAFg6keO/7dZk5f1bP9jUNuMHI9LmeUkf
U4pxyqU4OAuJBVirvwIDAQAB
-----END PUBLIC KEY-----`;

class ResolveError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.code = code;
  }
}

type NodeCredentials = {
  uid: bigint;
  sessionField: Buffer | bigint;
  corpid: bigint;
  gid: bigint;
  ticket: Buffer;
  headerKey: Buffer;
  bodyKey: Buffer;
  version: Buffer;
};

function varint(value: number | bigint): Buffer {
  let n = typeof value === "bigint" ? value : BigInt(value);
  if (n < 0n) n = (1n << 64n) + n;
  if (n < 0n || n > 0xffffffffffffffffn) throw new ResolveError("PROTOCOL_ERROR", "varint out of range");
  const out: number[] = [];
  while (n > 0x7fn) {
    out.push(Number((n & 0x7fn) | 0x80n));
    n >>= 7n;
  }
  out.push(Number(n));
  return Buffer.from(out);
}

function lengthDelimited(field: number, value: Buffer): Buffer {
  return Buffer.concat([varint((BigInt(field) << 3n) | 2n), varint(value.length), value]);
}

function encodeFields(fields: Record<number, Buffer | number | bigint>): Buffer {
  const parts: Buffer[] = [];
  for (const key of Object.keys(fields).map(Number).sort((a, b) => a - b)) {
    const value = fields[key];
    if (Buffer.isBuffer(value)) parts.push(lengthDelimited(key, value));
    else parts.push(varint(BigInt(key) << 3n), varint(value));
  }
  return Buffer.concat(parts);
}

function fnv1a32(data: Buffer, seed = FNV_OFFSET): number {
  let value = (seed || FNV_OFFSET) >>> 0;
  for (let i = 0; i < data.length; i++) {
    value = Math.imul((value ^ data[i]) >>> 0, FNV_PRIME) >>> 0;
  }
  return value >>> 0;
}

function encryptCLSWW(payload: Buffer, key: Buffer): Buffer {
  const iv = randomBytes(16);
  const tail = Buffer.alloc(4);
  tail.writeUInt32LE(randomBytes(4).readUInt32LE(0) & 0x7fffffff, 0);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(fnv1a32(tail, fnv1a32(payload)), 0);
  const plain = Buffer.concat([payload, tail, checksum]);
  const cipher = createCipheriv("aes-128-cbc", key.subarray(0, 16), iv);
  return Buffer.concat([iv, cipher.update(plain), cipher.final()]);
}

function decryptCLSWW(ciphertext: Buffer, key: Buffer): Buffer {
  if (ciphertext.length < 32 || ciphertext.length % 16 !== 0) {
    throw new ResolveError("PROTOCOL_ERROR", "密文长度无效");
  }
  const iv = ciphertext.subarray(0, 16);
  const decipher = createDecipheriv("aes-128-cbc", key.subarray(0, 16), iv);
  const plain = Buffer.concat([decipher.update(ciphertext.subarray(16)), decipher.final()]);
  if (plain.length < 8) throw new ResolveError("PROTOCOL_ERROR", "解密载荷过短");
  const expected = plain.subarray(plain.length - 4);
  const tail = plain.subarray(plain.length - 8, plain.length - 4);
  const body = plain.subarray(0, plain.length - 8);
  const actual = Buffer.alloc(4);
  actual.writeUInt32BE(fnv1a32(tail, fnv1a32(body)), 0);
  if (!timingSafeEqual(expected, actual)) {
    throw new ResolveError("PROTOCOL_ERROR", "企微报文校验和不一致");
  }
  return body;
}

function buildPacket(
  headerBuilder: (bodyLength: number) => Buffer,
  body: Buffer,
  headerKey: Buffer,
  bodyKey: Buffer,
): Buffer {
  const bodyWire = encryptCLSWW(body, bodyKey);
  const headWire = encryptCLSWW(headerBuilder(bodyWire.length), headerKey);
  const headLen = Buffer.alloc(4);
  headLen.writeUInt32BE(headWire.length, 0);
  return Buffer.concat([Buffer.from([0x2f]), headLen, headWire, bodyWire, Buffer.from([0x2f])]);
}

function unpackPacket(packet: Buffer, headerKey: Buffer, bodyKey: Buffer): { header: Buffer; body: Buffer } {
  if (
    packet.length < 6 ||
    (packet[0] !== 0x1f && packet[0] !== 0x2f) ||
    (packet[packet.length - 1] !== 0x1f && packet[packet.length - 1] !== 0x2f)
  ) {
    throw new ResolveError("PROTOCOL_ERROR", "企微响应报文标记无效");
  }
  const headLen = packet.readUInt32BE(1);
  const end = 5 + headLen;
  if (end > packet.length - 1) throw new ResolveError("PROTOCOL_ERROR", "企微响应头长度越界");
  const headWire = packet.subarray(5, end);
  const bodyWire = packet.subarray(end, packet.length - 1);
  const header = packet[0] === 0x2f ? decryptCLSWW(headWire, headerKey) : headWire;
  const body = decryptCLSWW(bodyWire, bodyKey);
  return { header, body };
}

function readWeComVersion(): Buffer {
  try {
    const raw = execFileSync(
      "/usr/bin/plutil",
      ["-convert", "json", "-o", "-", "/Applications/企业微信.app/Contents/Info.plist"],
      { encoding: "utf8", timeout: 5000 },
    );
    const info = JSON.parse(raw) as { CFBundleShortVersionString?: string; CFBundleVersion?: string };
    if (!info.CFBundleShortVersionString || !info.CFBundleVersion) {
      throw new ResolveError("PROFILE_UNAVAILABLE", "无法读取企业微信版本号");
    }
    return Buffer.from(`${info.CFBundleShortVersionString}.${info.CFBundleVersion}`, "utf8");
  } catch (error) {
    if (error instanceof ResolveError) throw error;
    throw new ResolveError("PROFILE_UNAVAILABLE", "未找到本地企业微信客户端或版本号不可读");
  }
}

function readNodeCredentials(profileDir?: string, userHome = homedir()): NodeCredentials {
  let targetDir = profileDir;
  if (!targetDir) {
    const profiles = join(userHome, "Library/Containers/com.tencent.WeWorkMac/Data/Documents/Profiles");
    let selection: string;
    try {
      const setting = JSON.parse(readFileSync(join(profiles, "setting.json"), "utf8")) as { CurrentProfile?: string };
      if (typeof setting.CurrentProfile !== "string" || !/^[0-9a-f]{32}$/i.test(setting.CurrentProfile)) {
        throw new Error();
      }
      selection = setting.CurrentProfile;
    } catch {
      throw new ResolveError("PROFILE_UNAVAILABLE", "无法定位当前登录的企业微信 Profile");
    }
    targetDir = join(profiles, selection);
  }
  let ioData: { login_keys?: string; user_info?: string };
  try {
    ioData = JSON.parse(readFileSync(join(targetDir, "io_data.json"), "utf8")) as {
      login_keys?: string;
      user_info?: string;
    };
  } catch {
    throw new ResolveError("PROFILE_UNAVAILABLE", "无法读取企业微信本地登录凭据文件");
  }
  if (typeof ioData.login_keys !== "string" || typeof ioData.user_info !== "string") {
    throw new ResolveError("AUTH_INVALID", "企业微信登录凭据缺少必要字段");
  }
  try {
    const login = parse(Buffer.from(ioData.login_keys, "base64"));
    const user = parse(Buffer.from(ioData.user_info, "base64"));
    const uid = integer(login, 1);
    const userUid = integer(user, 1);
    const sessionEntries = login.get(6);
    if (!sessionEntries?.length) throw new Error();
    const sessionField = sessionEntries[sessionEntries.length - 1].value;
    const bodyKey = bytes(login, 12);
    const headerKey = bytes(login, 14);
    const ticket = bytes(login, 16);
    const corpid = integer(user, 13);
    const gid = integer(user, 24);
    if (uid !== userUid || bodyKey.length !== 16 || headerKey.length !== 16 || ticket.length === 0) {
      throw new Error();
    }
    return { uid, sessionField, corpid, gid, ticket, headerKey, bodyKey, version: readWeComVersion() };
  } catch (error) {
    if (error instanceof ResolveError) throw error;
    throw new ResolveError("AUTH_INVALID", "企业微信本地登录态无效或已失效");
  }
}

function normalizeSource(urlArg?: string, eidArg?: string): { original: string; eid: string } {
  let eid = eidArg ?? "";
  if (urlArg) {
    let parsed: URL;
    try {
      parsed = new URL(urlArg);
    } catch {
      throw new ResolveError("UNSUPPORTED_SOURCE", "视频号链接格式无效");
    }
    if (
      parsed.protocol !== "https:" ||
      parsed.hostname !== "channels.weixin.qq.com" ||
      (parsed.port !== "" && parsed.port !== "443") ||
      parsed.username !== "" ||
      parsed.password !== ""
    ) {
      throw new ResolveError("UNSUPPORTED_SOURCE", "需要企微卡片中的 channels.weixin.qq.com 原始链接或 eid");
    }
    eid = parsed.searchParams.get("eid") ?? "";
  }
  if (!/^export\/[A-Za-z0-9_+=/-]{8,2048}$/.test(eid)) {
    throw new ResolveError("UNSUPPORTED_SOURCE", "需要原始 export/... eid；不支持 sph 短链接");
  }
  const encodedEid = eid.split("/").map(encodeURIComponent).join("/");
  const original = urlArg || `${PREVIEW}?eid=${encodedEid}&token=0&is_fallback=1`;
  return { original, eid };
}

function gapEncrypt(raw: Buffer, key32: Buffer): Buffer {
  const cipher = createCipheriv("aes-128-cbc", key32.subarray(0, 16), key32.subarray(16, 32));
  return Buffer.concat([cipher.update(raw), cipher.final()]);
}

function gapDecrypt(raw: Buffer, key32: Buffer): Buffer {
  const decipher = createDecipheriv("aes-128-cbc", key32.subarray(0, 16), key32.subarray(16, 32));
  return Buffer.concat([decipher.update(raw), decipher.final()]);
}

function gapFrame(kind: number, seq: number, body: Buffer): Buffer {
  let sum = 0;
  for (let i = 0; i < body.length; i++) sum = (sum + body[i]) & 0xff;
  const header = Buffer.alloc(14);
  header.writeUInt8(1, 0);
  header.writeUInt16BE(14, 1);
  header.writeUInt16BE(kind, 3);
  header.writeUInt16BE(seq & 0xffff, 5);
  header.writeUInt32BE(body.length, 7);
  header.writeUInt8(sum, 11);
  header.writeUInt16BE(randomInt(65536), 12);
  return Buffer.concat([header, body]);
}

function parseTransferItems(raw: Buffer): Array<{ uid: bigint; packet: Buffer }> {
  if (raw.length < 2) throw new ResolveError("PROTOCOL_ERROR", "传输帧载荷过短");
  const count = raw.readUInt16BE(0);
  let offset = 2;
  const items: Array<{ uid: bigint; packet: Buffer }> = [];
  for (let i = 0; i < count; i++) {
    if (offset + 14 > raw.length) throw new ResolveError("PROTOCOL_ERROR", "传输条目头不完整");
    const h = raw.readUInt16BE(offset);
    const n = raw.readUInt32BE(offset + 2);
    const uid = raw.readBigUInt64BE(offset + 6);
    if (h !== 14 && h !== 16) throw new ResolveError("PROTOCOL_ERROR", "未知传输条目头长度");
    const extra = h === 16 ? raw.readUInt16BE(offset + 14) : 0;
    const end = offset + h + n + extra;
    if (end > raw.length) throw new ResolveError("PROTOCOL_ERROR", "传输条目被截断");
    items.push({ uid, packet: raw.subarray(offset + h, offset + h + n) });
    offset = end;
  }
  if (offset !== raw.length) throw new ResolveError("PROTOCOL_ERROR", "传输条目尾部存在多余字节");
  return items;
}

class GapClient {
  private socket = new Socket();
  private buffer = Buffer.alloc(0);
  private waiters: Array<{ need: number; resolve: (buf: Buffer) => void; reject: (err: Error) => void }> = [];
  private closedError: Error | undefined;
  private sequence = randomInt(1, 60001);
  key = randomBytes(32);

  async connect(host: string, port: number, timeoutMs: number): Promise<void> {
    this.socket.setTimeout(timeoutMs);
    this.socket.on("data", (chunk: Buffer) => {
      this.buffer = Buffer.concat([this.buffer, chunk]);
      this.flush();
    });
    this.socket.on("error", (err) => this.fail(new ResolveError("NETWORK_ERROR", `企微连接失败: ${err.message}`)));
    this.socket.on("timeout", () => {
      this.socket.destroy();
      this.fail(new ResolveError("NETWORK_ERROR", "企微解析服务连接超时"));
    });
    this.socket.on("close", () => this.fail(new ResolveError("NETWORK_ERROR", "企微解析连接已关闭")));
    await new Promise<void>((resolve, reject) => {
      this.socket.once("connect", () => resolve());
      this.socket.once("error", (err) => reject(new ResolveError("NETWORK_ERROR", `企微连接失败: ${err.message}`)));
      this.socket.connect(port, host);
    });
  }

  close(): void {
    this.socket.destroy();
  }

  private fail(err: Error): void {
    if (this.closedError) return;
    this.closedError = err;
    while (this.waiters.length) this.waiters.shift()!.reject(err);
  }

  private flush(): void {
    while (this.waiters.length && this.buffer.length >= this.waiters[0].need) {
      const waiter = this.waiters.shift()!;
      const chunk = this.buffer.subarray(0, waiter.need);
      this.buffer = this.buffer.subarray(waiter.need);
      waiter.resolve(chunk);
    }
  }

  private recvExact(n: number): Promise<Buffer> {
    if (n < 0 || n > 16 * 1024 * 1024) {
      return Promise.reject(new ResolveError("PROTOCOL_ERROR", "响应帧大小异常"));
    }
    if (this.buffer.length >= n) {
      const chunk = this.buffer.subarray(0, n);
      this.buffer = this.buffer.subarray(n);
      return Promise.resolve(chunk);
    }
    if (this.closedError) return Promise.reject(this.closedError);
    return new Promise((resolve, reject) => {
      this.waiters.push({ need: n, resolve, reject });
    });
  }

  sendRaw(cipher: Buffer): void {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(cipher.length, 0);
    this.socket.write(Buffer.concat([len, cipher]));
  }

  async receive(): Promise<Buffer> {
    const len = (await this.recvExact(4)).readUInt32BE(0);
    return gapDecrypt(await this.recvExact(len), this.key);
  }

  async handshake(): Promise<void> {
    const now = Date.now();
    const head = Buffer.alloc(12);
    head.writeUInt8(1, 0);
    head.writeUInt16BE(52, 1);
    head.writeUInt16BE(0x8000, 3);
    head.writeUInt16BE(this.sequence & 0xffff, 5);
    head.writeUInt32BE(0, 7);
    head.writeUInt8(0, 11);
    const ts = Buffer.alloc(8);
    ts.writeUInt32BE(Math.floor(now / 1000), 0);
    ts.writeUInt32BE(now % 1000, 4);
    const plain = Buffer.concat([head, this.key, ts]);
    const cipher = publicEncrypt({ key: SERVER_PUBLIC_KEY, padding: constants.RSA_PKCS1_PADDING }, plain);
    this.sendRaw(cipher);
    const rsp = await this.receive();
    if (rsp.length !== 56 || rsp[0] !== 1 || rsp.readUInt16BE(3) !== 0x8000) {
      throw new ResolveError("PROTOCOL_ERROR", "企微握手响应无效");
    }
    const status = rsp.readUInt32BE(20);
    const newKey = rsp.subarray(24, 56);
    let sum = 0;
    for (let i = 0; i < newKey.length; i++) sum = (sum + newKey[i]) & 0xff;
    if (status !== 0 || rsp[11] !== sum) {
      throw new ResolveError("PROTOCOL_ERROR", "企微握手状态或校验失败");
    }
    this.key = Buffer.from(newKey);
  }

  async connectBiz(): Promise<void> {
    this.sequence = (this.sequence + 1) & 0xffff;
    const body = Buffer.alloc(20);
    body.writeBigUInt64BE(0n, 0);
    body.writeUInt32BE(0, 8);
    body.writeUInt32BE(0, 12);
    body.writeUInt16BE(6, 16);
    body.writeUInt16BE(2, 18);
    this.sendRaw(gapEncrypt(gapFrame(9, this.sequence, body), this.key));
    const rsp = await this.receive();
    const head = rsp.readUInt16BE(1);
    const rspBody = rsp.subarray(head);
    const kind = rsp.readUInt16BE(3);
    const status = rspBody.length >= 4 ? rspBody.readUInt32BE(0) : -1;
    if (kind !== 10 || status !== 0) {
      throw new ResolveError("PROTOCOL_ERROR", "企微业务通道建立失败");
    }
  }

  sendTransfer(uid: bigint, packet: Buffer): void {
    this.sequence = (this.sequence + 1) & 0xffff;
    const header = Buffer.alloc(16);
    header.writeUInt16BE(1, 0);
    header.writeUInt16BE(14, 2);
    header.writeUInt32BE(packet.length, 4);
    header.writeBigUInt64BE(uid, 8);
    this.sendRaw(gapEncrypt(gapFrame(11, this.sequence, Buffer.concat([header, packet])), this.key));
  }
}

function buildConversionPacket(creds: NodeCredentials, url: string) {
  const sequence = randomInt(1, 65536);
  const transaction = (BigInt(Math.floor(Date.now() / 1000)) << 32n) | BigInt(randomBytes(4).readUInt32BE(0));
  const business = lengthDelimited(1, Buffer.from(url, "utf8"));
  const compressed = deflateSync(business);
  const packet = buildPacket(
    (bodyLength) =>
      encodeFields({
        1: 1,
        2: 6,
        3: creds.uid,
        4: 65538,
        5: 1102,
        6: sequence,
        7: bodyLength,
        8: creds.sessionField,
        9: creds.version,
        10: creds.corpid,
        11: creds.ticket,
        12: 1,
        13: 1,
        14: Buffer.alloc(0),
        15: 0,
        16: creds.gid,
        17: 0,
        23: transaction,
      }),
    compressed,
    creds.headerKey,
    creds.bodyKey,
  );
  return { packet, sequence };
}

function decodeConversionResponse(creds: NodeCredentials, packet: Buffer): {
  cmd: bigint;
  sequence: bigint;
  playUrl: string;
} {
  const opened = unpackPacket(packet, creds.headerKey, creds.bodyKey);
  const header = parse(opened.header);
  const cmd = integer(header, 5);
  const sequence = integer(header, 6);
  const headErr = header.has(7) ? integer(header, 7) : 0n;
  let body = opened.body;
  if (body.length > 0 && body[0] === 0x78) body = inflateSync(body);
  const wrapped = parse(body);
  const envelope = parse(bytes(wrapped, 1));
  const envErr = envelope.has(1) ? integer(envelope, 1) : 0n;
  if (headErr !== 0n || envErr !== 0n) {
    throw new ResolveError("RESOLUTION_FAILED", `企微链接解析返回错误 (${headErr}/${envErr})`);
  }
  const rsp = parse(bytes(wrapped, 2));
  for (const itemField of rsp.get(1) ?? []) {
    if (itemField.wire !== 2 || !Buffer.isBuffer(itemField.value)) continue;
    const item = parse(itemField.value);
    if (item.has(1)) {
      return { cmd, sequence, playUrl: bytes(item, 1).toString("utf8") };
    }
  }
  return { cmd, sequence, playUrl: "" };
}

async function resolvePlayUrl(creds: NodeCredentials, original: string, gateway: string, port: number): Promise<string> {
  const client = new GapClient();
  try {
    await client.connect(gateway, port, 10_000);
    await client.handshake();
    await client.connectBiz();
    const request = buildConversionPacket(creds, original);
    client.sendTransfer(creds.uid, request.packet);
    const deadline = Date.now() + 15_000;
    for (let i = 0; i < 10 && Date.now() < deadline; i++) {
      const response = await client.receive();
      if (response.length < 14) throw new ResolveError("PROTOCOL_ERROR", "企微响应帧过短");
      const headSize = response.readUInt16BE(1);
      const kind = response.readUInt16BE(3);
      const sequence = response.readUInt16BE(5);
      const bodyLen = response.readUInt32BE(7);
      const body = response.subarray(headSize);
      let sum = 0;
      for (let j = 0; j < body.length; j++) sum = (sum + body[j]) & 0xff;
      if (response[0] !== 1 || headSize !== 14 || body.length !== bodyLen || response[11] !== sum) {
        throw new ResolveError("PROTOCOL_ERROR", "企微响应帧校验失败");
      }
      if (kind === 12) continue;
      if (kind !== 7 && kind !== 11) {
        throw new ResolveError("PROTOCOL_ERROR", "企微返回了未支持的响应类型");
      }
      client.sendRaw(gapEncrypt(gapFrame(kind === 7 ? 8 : 12, sequence, Buffer.alloc(0)), client.key));
      for (const item of parseTransferItems(body)) {
        if (item.uid !== creds.uid) continue;
        const decoded = decodeConversionResponse(creds, item.packet);
        if (decoded.sequence !== BigInt(request.sequence)) continue;
        if (decoded.cmd !== 1102n) throw new ResolveError("PROTOCOL_ERROR", "企微响应业务编号不匹配");
        if (decoded.playUrl) return decoded.playUrl;
      }
    }
    throw new ResolveError("RESOLUTION_FAILED", "未取得视频播放链接，请稍后重试");
  } finally {
    client.close();
  }
}

function parseArgs(argv: string[]) {
  let url: string | undefined;
  let eid: string | undefined;
  let profile: string | undefined;
  let gateway = process.env.WECOM_GAP_HOST || DEFAULT_GATEWAY;
  let port = Number(process.env.WECOM_GAP_PORT || DEFAULT_PORT);
  let check = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--check") check = true;
    else if (arg === "--url") url = argv[++i];
    else if (arg === "--eid") eid = argv[++i];
    else if (arg === "--profile") profile = argv[++i];
    else if (arg === "--gateway") gateway = argv[++i];
    else if (arg === "--port") port = Number(argv[++i]);
    else throw new ResolveError("INVALID_ARGS", `未知参数: ${arg}`);
  }
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new ResolveError("INVALID_ARGS", "无效的网关端口");
  }
  return { url, eid, profile, gateway, port, check };
}

async function main() {
  try {
    const args = parseArgs(process.argv.slice(2));
    const creds = readNodeCredentials(args.profile);
    if (args.check) {
      process.stdout.write(JSON.stringify({ status: "ready", version: creds.version.toString("utf8") }) + "\n");
      return;
    }
    if ((!args.url && !args.eid) || (args.url && args.eid)) {
      throw new ResolveError("INVALID_ARGS", "请提供 --url 或 --eid（二选一）");
    }
    const { original, eid } = normalizeSource(args.url, args.eid);
    const playUrl = await resolvePlayUrl(creds, original, args.gateway, args.port);
    let parsed: URL;
    try {
      parsed = new URL(playUrl);
    } catch {
      throw new ResolveError("RESOLUTION_FAILED", "服务器返回的播放链接无效");
    }
    const token = parsed.searchParams.get("token");
    if (parsed.protocol !== "https:" || parsed.hostname !== "channels.weixin.qq.com" || !token || token === "0") {
      throw new ResolveError("RESOLUTION_FAILED", "服务器未返回带有效 token 的视频号播放链接");
    }
    process.stdout.write(JSON.stringify({ status: "ok", play_url: playUrl, source_url: original, eid }) + "\n");
  } catch (error) {
    const err =
      error instanceof ResolveError
        ? { code: error.code, message: error.message }
        : { code: "RESOLVE_FAILED", message: error instanceof Error ? error.message : "视频号链接解析失败" };
    process.stdout.write(JSON.stringify({ status: "failed", ...err }) + "\n");
    process.exitCode = 1;
  }
}

export async function resolveChannelsVideo(eid: string, profile: string | undefined, account: string) {
  if (!profile || process.platform !== "darwin") throw Error("MEDIA_UNAVAILABLE");
  const { original } = normalizeSource(undefined, eid);
  const creds = readNodeCredentials(profile);
  if (String(creds.uid) !== account) throw Error("ACCOUNT_INACTIVE");
  return resolvePlayUrl(creds, original, DEFAULT_GATEWAY, DEFAULT_PORT);
}

if (import.meta.main) await main();
