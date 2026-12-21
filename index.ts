import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Source, type LocalConfig } from "./source";
import { Sender } from "./sender";
import { openAccount } from "./account";
import { identityGuard } from "./client-profile";
import { GroupRemarksReader, readRoomRemarks } from "./room-remarks";
import { isGroupRoom, isSystemRoom } from "./content";
import { stageEmotion, stageFile, stageImage, waitForEmotion, waitForFile, waitForImage } from "./image-cache";
import { SelfProfileReader } from "./self-profile";

const stateDir = process.env.AICAT_STATE_DIR || path.join(os.tmpdir(), "aicat-wecom-local");
const token = process.env.AICAT_TOKEN || "";
const portFile = process.env.AICAT_PORT_FILE || "";
const userHome = process.env.AICAT_USER_HOME || os.homedir();
const initializerPath = process.env.AICAT_NATIVE_INITIALIZER;
const sendScriptPath = process.env.AICAT_NATIVE_SEND_SCRIPT;
const expectedAuth = token ? Buffer.from("Bearer " + token) : null;
const FIXED_USERNAME = "local";
const sessions = new Map<string, { token: Buffer; account: string }>();
const maxFile = 32 * 1024 * 1024;
const longPollMs = 30000;

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error: string, status = 400) => json({ error }, status);

function validPosition(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

const accountFile = path.join(stateDir, "account.json");
const uploadsDir = path.join(stateDir, "uploads");
const uploadedMedia = new Map<string, { file: string; dir: string; createdAt: number }>();
const recentRequests = new Map<string, number>();

let local: LocalConfig | undefined;
let checkIdentity: ReturnType<typeof identityGuard> | undefined;
let paused = false;
let source: Source | undefined;
let sender: Sender | undefined;
let selfProfile: SelfProfileReader | undefined;
let groupRemarks: GroupRemarksReader | undefined;
let imageCacheDirectory: string | undefined;
let fileCacheDirectory: string | undefined;
let videoCacheDirectory: string | undefined;
let voiceCacheDirectory: string | undefined;
let emotionCacheDirectory: string | undefined;
let sending = false;
let sendQueue = Promise.resolve();
let pendingSends = 0;
const mediaLookups = new Map<string, { ready: Promise<boolean>; callers: number }>();
const mediaMeta = new Map<string, { roomid: string; msgtype: string }>();

function readSavedConfig(): Partial<LocalConfig> {
  try {
    if (fs.existsSync(accountFile)) {
      return JSON.parse(fs.readFileSync(accountFile, "utf8")) as Partial<LocalConfig>;
    }
  } catch {}
  return {};
}

function saveConfig(cfg: LocalConfig) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const temp = accountFile + ".next";
  fs.writeFileSync(temp, JSON.stringify(cfg), { mode: 0o600 });
  fs.renameSync(temp, accountFile);
}

function pauseAccount(): never {
  if (!paused) {
    paused = true;
    sender?.close();
    source?.close();
  }
  throw Error("LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED");
}

function verifyAccount(force = false) {
  if (paused) throw Error("LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED");
  try {
    checkIdentity?.(force);
  } catch {
    pauseAccount();
  }
}

function rememberRequest(id: string): boolean {
  const now = Date.now();
  for (const [k, ts] of recentRequests) {
    if (now - ts > 600000) recentRequests.delete(k);
  }
  if (recentRequests.has(id)) return false;
  recentRequests.set(id, now);
  return true;
}

function cleanupUploads() {
  const now = Date.now();
  for (const [id, entry] of uploadedMedia) {
    if (now - entry.createdAt > 600000) {
      uploadedMedia.delete(id);
      fs.rmSync(entry.dir, { recursive: true, force: true });
    }
  }
}

function parseUploadFilename(disposition: string | null): string {
  if (disposition) {
    const match = /filename\*?=(?:UTF-8'')?"?([^";\r\n]+)"?/i.exec(disposition);
    if (match) {
      const candidate = path.basename(decodeURIComponent(match[1]).trim());
      if (candidate && !["", ".", ".."].includes(candidate) && !/[\\/\x00-\x1f]/.test(candidate)) {
        return candidate;
      }
    }
  }
  return "attachment.bin";
}

function recordMediaMeta(message: Record<string, unknown>) {
  const roomid = typeof message.roomid === "string" ? message.roomid : "";
  const msgtype = typeof message.msgtype === "string" ? message.msgtype : "";
  if (!roomid || !msgtype) return;
  const field = message[msgtype] as { media_id?: string } | undefined;
  if (field && typeof field.media_id === "string" && field.media_id) {
    mediaMeta.set(field.media_id, { roomid, msgtype });
    if (mediaMeta.size > 4096) {
      const first = mediaMeta.keys().next().value;
      if (first) mediaMeta.delete(first);
    }
  }
}

async function ensureConnected() {
  if (local && source && !paused) {
    verifyAccount();
    return;
  }
  paused = false;
  const saved = readSavedConfig();
  const { profile, configuration } = await openAccount(saved, userHome, initializerPath, true);
  const active = profile.identity;
  checkIdentity = active ? identityGuard(active) : undefined;
  local = configuration;
  saveConfig(configuration);
  selfProfile = new SelfProfileReader(local);
  groupRemarks = new GroupRemarksReader(profile.conversationSnapshot);
  if (typeof profile.imageCacheDirectory === "string" && path.isAbsolute(profile.imageCacheDirectory)) {
    imageCacheDirectory = profile.imageCacheDirectory;
    const caches = path.dirname(profile.imageCacheDirectory);
    fileCacheDirectory = path.join(caches, "Files");
    videoCacheDirectory = path.join(caches, "Videos");
    voiceCacheDirectory = path.join(caches, "Voices");
    emotionCacheDirectory = path.join(caches, "Emotions");
  }
  if (typeof profile.fileCacheDirectory === "string" && path.isAbsolute(profile.fileCacheDirectory))
    fileCacheDirectory = profile.fileCacheDirectory;
  if (typeof profile.videoCacheDirectory === "string" && path.isAbsolute(profile.videoCacheDirectory))
    videoCacheDirectory = profile.videoCacheDirectory;
  if (typeof profile.emotionCacheDirectory === "string" && path.isAbsolute(profile.emotionCacheDirectory))
    emotionCacheDirectory = profile.emotionCacheDirectory;
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  source?.close();
  source = new Source(local);
  sender?.close();
  sender = new Sender(
    (roomid) => source?.conversationName(roomid, groupRemarks?.read() ?? new Map()) ?? "",
    sendScriptPath,
    verifyAccount,
    pauseAccount,
    active && { profiles: active.profiles, selection: active.selection },
  );
  verifyAccount();
}

function checkSessionAuth(request: Request) {
  if (!local || !source) throw Error("LOCAL_DATABASE_NOT_CONNECTED");
  const auth = request.headers.get("authorization") ?? "";
  if (!auth.startsWith("Bearer ")) throw Error("SERVICE_UNAUTHORIZED");
  const raw = Buffer.from(auth.slice(7));
  let boundAccount: string | null = null;
  for (const sess of sessions.values()) {
    if (raw.length === sess.token.length && timingSafeEqual(raw, sess.token)) {
      boundAccount = sess.account;
      break;
    }
  }
  if (!boundAccount) throw Error("SERVICE_UNAUTHORIZED");
  if (boundAccount !== local.accountId) throw Error("LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED");
  verifyAccount();
}

async function pollOnce(rawCursor: string) {
  if (!local || !source || !groupRemarks) throw Error("LOCAL_DATABASE_NOT_CONNECTED");
  verifyAccount();
  const groups = groupRemarks.read();
  const position = rawCursor ? (validPosition(rawCursor) ? rawCursor : (() => { throw Error("INVALID_CURSOR"); })()) : source.latestCursor().position;
  const { rows } = source.poll({ position }, groups);
  if (!rows.length) {
    return { cursor: position, messages: [] as Record<string, unknown>[] };
  }
  const { admitted, senderRemarks, identities } = readRoomRemarks(
    local,
    rows.flatMap(({ message }) => (message ? [message.roomid] : [])),
    rows.flatMap(({ message }) => (message?.from && !message.self && message.sender_kind !== "room" ? [message.from] : [])),
    groups,
  );
  const messages: Record<string, unknown>[] = [];
  for (const row of rows) {
    const message = row.message;
    if (!message || !admitted.has(message.roomid)) continue;
    const remark = !message.self && message.sender_kind !== "room" ? senderRemarks.get(message.from) : undefined;
    const identity = !message.self && message.sender_kind !== "room" ? identities.get(message.from) : undefined;
    const out: Record<string, unknown> = {
      ...message,
      ...(identity && { sender_identity: identity }),
      ...(remark === undefined ? {} : { sender_remark: remark }),
    };
    recordMediaMeta(out);
    messages.push(out);
  }
  const next = rows[rows.length - 1].cursor.position;
  return { cursor: next, messages };
}

async function handleSend(request: Request) {
  if (!sender || !source || !local) return fail("LOCAL_SEND_NOT_READY", 503);
  checkSessionAuth(request);
  const body = (await request.json()) as {
    request_id?: string;
    roomid?: string;
    msgtype?: string;
    text?: { content?: string };
    file?: { media_id?: string };
    image?: { media_id?: string };
  };
  if (!body || typeof body.roomid !== "string" || !body.roomid || typeof body.request_id !== "string" || !body.request_id) {
    return fail("INVALID_REQUEST", 400);
  }
  if (isSystemRoom(body.roomid)) return fail("LOCAL_SEND_TARGET_UNSUPPORTED", 400);
  if (!rememberRequest(body.request_id)) return json({});

  sending = true;
  try {
    if (body.msgtype === "text") {
      const res = await sender.send(body);
      return json({ msgid: (res as { messageId?: string })?.messageId });
    }
    if (body.msgtype === "file" || body.msgtype === "image") {
      const mediaID = body.msgtype === "file" ? body.file?.media_id : body.image?.media_id;
      const uploaded = typeof mediaID === "string" ? uploadedMedia.get(mediaID) : undefined;
      if (!uploaded || !fs.existsSync(uploaded.file)) {
        recentRequests.delete(body.request_id);
        return fail("MEDIA_UNAVAILABLE", 400);
      }
      const res = await sender.send({ ...body, msgtype: "file", file: { path: uploaded.file } });
      uploadedMedia.delete(mediaID!);
      fs.rmSync(uploaded.dir, { recursive: true, force: true });
      return json({ msgid: (res as { messageId?: string })?.messageId });
    }
    recentRequests.delete(body.request_id);
    return fail("INVALID_REQUEST", 400);
  } catch (e) {
    recentRequests.delete(body.request_id);
    throw e;
  } finally {
    sending = false;
  }
}

async function handleGetMedia(mediaID: string, signal: AbortSignal) {
  if (!local || !groupRemarks) return fail("LOCAL_DATABASE_NOT_CONNECTED", 503);
  verifyAccount();
  const meta = mediaMeta.get(mediaID);
  const msgtype = meta?.msgtype || "image";
  const roomid = meta?.roomid || "";
  const isFile = msgtype === "file" || msgtype === "video" || msgtype === "voice";
  const isEmotion = msgtype === "emotion";
  const cache =
    msgtype === "voice"
      ? voiceCacheDirectory
      : msgtype === "file"
        ? fileCacheDirectory
        : msgtype === "video"
          ? videoCacheDirectory
          : isEmotion
            ? emotionCacheDirectory
            : imageCacheDirectory;
  const allowed = () => !roomid || !isGroupRoom(roomid) || groupRemarks!.read().has(roomid);
  if (!cache || !allowed()) return fail("MEDIA_UNAVAILABLE", 404);

  const stage = isFile ? stageFile : isEmotion ? stageEmotion : stageImage;
  const waitFor = isFile ? waitForFile : isEmotion ? waitForEmotion : waitForImage;
  const tmp = fs.mkdtempSync(path.join(stateDir, "media-"));
  try {
    let staged = await stage(cache, mediaID, tmp);
    verifyAccount();
    if (!staged && roomid) {
      const key = msgtype + "\0" + roomid + "\0" + mediaID;
      let lookup = mediaLookups.get(key);
      if (!lookup) {
        const ready = (async () => {
          if (!sending) await sender?.openConversation(roomid)?.catch(() => {});
          if (paused) return false;
          return waitFor(cache, mediaID, signal);
        })();
        lookup = { ready, callers: 0 };
        mediaLookups.set(key, lookup);
      }
      lookup.callers++;
      try {
        if ((await lookup.ready) && !paused && allowed()) {
          verifyAccount();
          staged = await stage(cache, mediaID, tmp);
          verifyAccount();
        }
      } finally {
        lookup.callers--;
        if (lookup.callers === 0) mediaLookups.delete(key);
      }
    }
    if (!staged) return fail("MEDIA_UNAVAILABLE", 404);
    const full = path.join(tmp, staged.path);
    const data = fs.readFileSync(full);
    return new Response(data, {
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": `attachment; filename="${path.basename(staged.path)}"`,
        "Cache-Control": "no-store",
      },
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function api(request: Request, url: URL) {
  const route = url.pathname.slice(4);

  if (request.method === "POST" && route === "connect") {
    if (expectedAuth) {
      const auth = Buffer.from(request.headers.get("authorization") ?? "");
      if (auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) {
        return fail("SERVICE_UNAUTHORIZED", 401);
      }
    }
    const body = (await request.json().catch(() => ({}))) as { username?: string };
    const username = typeof body.username === "string" ? body.username.trim() : "";
    if (username !== FIXED_USERNAME) return fail("INVALID_REQUEST", 400);
    await ensureConnected();
    let name = "";
    let avatar = "";
    try {
      const p = selfProfile?.read();
      if (p) {
        name = p.name;
        avatar = p.avatar;
      }
    } catch {}
    const sessionToken = randomBytes(24).toString("hex");
    sessions.set(FIXED_USERNAME, { token: Buffer.from(sessionToken), account: local!.accountId });
    return json({
      channel_id: "wecom-local",
      username: FIXED_USERNAME,
      name: "企业微信客户端",
      token: sessionToken,
      capabilities: ["rooms", "send", "media"],
      me: { id: local!.accountId, ...(name ? { name } : {}), ...(avatar ? { avatar } : {}) },
    });
  }

  if (request.method === "GET" && route === "messages") {
    checkSessionAuth(request);
    const cursor = url.searchParams.get("cursor") ?? "";
    const deadline = Date.now() + longPollMs;
    while (true) {
      const result = await pollOnce(cursor);
      if (result.messages.length > 0 || result.cursor !== cursor || Date.now() >= deadline) {
        return json(result);
      }
      if (request.signal.aborted) return json(result);
      await sleep(500, undefined, { signal: request.signal }).catch(() => {});
      if (request.signal.aborted) return json(result);
    }
  }

  if (request.method === "GET" && route === "room") {
    checkSessionAuth(request);
    const roomid = url.searchParams.get("roomid") ?? "";
    if (!roomid || !source || !groupRemarks) return fail("INVALID_REQUEST", 400);
    const { presentations } = source.poll({ position: source.latestCursor().position }, groupRemarks.read());
    const found = presentations?.find((p) => p.roomid === roomid);
    if (!found) return fail("ROOM_NOT_FOUND", 404);
    const members = Object.entries(found.members ?? {}).map(([id, m]) => ({
      id,
      name: m.name,
      ...(m.avatar ? { avatar: m.avatar } : {}),
    }));
    return json({
      id: found.roomid,
      type: found.kind || (isGroupRoom(found.roomid) ? "group" : "direct"),
      name: found.name,
      ...(found.avatar ? { avatar: found.avatar } : {}),
      members,
    });
  }

  if (request.method === "POST" && route === "media") {
    checkSessionAuth(request);
    cleanupUploads();
    const data = new Uint8Array(await request.arrayBuffer());
    if (data.byteLength === 0 || data.byteLength > maxFile) return fail("INVALID_REQUEST", 400);
    const filename = parseUploadFilename(request.headers.get("content-disposition"));
    const mediaID = "up_" + randomBytes(12).toString("hex");
    const dir = path.join(uploadsDir, mediaID);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(dir, filename);
    await Bun.write(target, data);
    uploadedMedia.set(mediaID, { file: target, dir, createdAt: Date.now() });
    return json({ media_id: mediaID });
  }

  if (request.method === "GET" && route === "media") {
    checkSessionAuth(request);
    const mediaID = url.searchParams.get("media_id") ?? "";
    if (!mediaID) return fail("INVALID_REQUEST", 400);
    return handleGetMedia(mediaID, request.signal);
  }

  if (request.method === "POST" && route === "messages") {
    if (pendingSends >= 16) return fail("SEND_BUSY", 429);
    pendingSends++;
    const run = sendQueue.then(() => handleSend(request));
    const release = () => {
      pendingSends--;
    };
    sendQueue = run.then(release, release);
    return run;
  }

  return fail("NOT_FOUND", 404);
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  idleTimeout: 120,
  maxRequestBodySize: maxFile + 65536,
  async fetch(request) {
    const url = new URL(request.url);
    if (!url.pathname.startsWith("/v1/")) return fail("NOT_FOUND", 404);
    try {
      return await api(request, url);
    } catch (e) {
      const code = e instanceof Error ? e.message : "";
      if (code === "SERVICE_UNAUTHORIZED") return fail(code, 401);
      if (code === "LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED") return fail(code, 409);
      if (code === "LOCAL_PROFILE_ENOENT" || code === "DATABASE_NOT_FOUND") return fail(code, 503);
      if (e instanceof SyntaxError || code === "INVALID_REQUEST" || code === "INVALID_CURSOR") return fail(code || "INVALID_REQUEST", 400);
      return fail(code || "LOCAL_DATABASE_READ_FAILED", 500);
    }
  },
});

if (portFile) {
  const temp = portFile + ".next";
  fs.writeFileSync(temp, `http://127.0.0.1:${server.port}\n`, { mode: 0o600 });
  fs.renameSync(temp, portFile);
}

function shutdown() {
  void server.stop(true);
  sender?.close();
  source?.close();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
