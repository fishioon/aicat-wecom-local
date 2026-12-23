import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Source, type LocalConfig } from "./source";
import { Sender } from "./sender";
import { openAccount } from "./account";
import { identityGuard } from "./client-profile";
import { GroupRemarksReader, compileRemarkPattern, readRoomRemarks, matchesRemark } from "./room-remarks";
import { isGroupRoom, isSystemRoom } from "./content";
import { hasCachedImage, stageEmotion, stageFile, stageImage, waitForEmotion, waitForFile, waitForImage } from "./image-cache";

const root = process.env.AICAT_STATE_DIR || path.join(os.tmpdir(), "aicat-wecom-local");
const token = process.env.AICAT_TOKEN || "";
const portFile = process.env.AICAT_PORT_FILE || "";
const userHome = process.env.AICAT_USER_HOME || os.homedir();
const initializerPath = process.env.AICAT_NATIVE_INITIALIZER;
const sendScriptPath = process.env.AICAT_NATIVE_SEND_SCRIPT;
const expectedAuth = token ? Buffer.from("Bearer " + token) : null;
const FIXED_USERNAME = "local";
let sessionToken: Buffer | undefined;
const maxFile = 32 * 1024 * 1024;
const longPollMs = 30000;

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error: string, status = 400) => json({ error }, status);

function validPosition(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

let stateDir: string;
const directory = (id: string) => path.join(root, createHash("sha256").update(id).digest("hex"));
const roomsDir = process.env.AICAT_ROOMS_DIR;
type RecentRequest = { createdAt: number; confirmed?: { msgid?: string } };
const recentRequests = new Map<string, RecentRequest>();

let local: LocalConfig | undefined;
let checkIdentity: ReturnType<typeof identityGuard> | undefined;
let paused = false;
let source: Source | undefined;
let sender: Sender | undefined;
let groupRemarks: GroupRemarksReader | undefined;
let directRemarkPattern: RegExp | null = null;
let groupRemarkPattern: RegExp | null = compileRemarkPattern(undefined);
let imageCacheDirectory: string | undefined;
let fileCacheDirectory: string | undefined;
let videoCacheDirectory: string | undefined;
let voiceCacheDirectory: string | undefined;
let emotionCacheDirectory: string | undefined;
let uiQueue = Promise.resolve();
let pendingSends = 0;
const pendingOpens = new Map<string, Promise<void>>();
const mediaLookups = new Map<string, { ready: Promise<boolean>; callers: number }>();

function enqueueUI<T>(task: () => Promise<T>): Promise<T> {
  const run = uiQueue.then(task);
  uiQueue = run.then(() => {}, () => {});
  return run;
}

function scheduleOpenConversation(roomid: string): Promise<void> {
  let run = pendingOpens.get(roomid);
  if (!run) {
    run = enqueueUI(async () => {
      if (paused) return;
      await sender?.openConversation(roomid)?.catch(() => {});
    }).finally(() => {
      if (pendingOpens.get(roomid) === run) pendingOpens.delete(roomid);
    });
    pendingOpens.set(roomid, run);
  }
  return run;
}

function prewarmImageChats(messages: Record<string, unknown>[]) {
  if (!local || !source || !imageCacheDirectory || paused) return;
  const rooms = new Set<string>();
  for (const msg of messages) {
    const roomid = typeof msg.roomid === "string" ? msg.roomid : "";
    if (!roomid || msg.from === local.accountId || msg.msgtype !== "image") continue;
    const ref = typeof (msg.image as { media_id?: unknown } | undefined)?.media_id === "string"
      ? (msg.image as { media_id: string }).media_id
      : "";
    if (!ref) continue;
    const meta = source.resolveMedia(ref);
    if (!meta || hasCachedImage(imageCacheDirectory, meta.mediaID)) continue;
    rooms.add(roomid);
  }
  for (const roomid of rooms) {
    void scheduleOpenConversation(roomid);
  }
}

function readSavedConfig(id: string): Partial<LocalConfig> {
  const current = path.join(directory(id), "account.json");
  const accountFile = fs.existsSync(current) ? current : path.join(directory(FIXED_USERNAME), "account.json");
  try {
    if (fs.existsSync(accountFile)) {
      return JSON.parse(fs.readFileSync(accountFile, "utf8")) as Partial<LocalConfig>;
    }
  } catch {}
  return {};
}

function saveConfig(cfg: LocalConfig) {
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const accountFile = path.join(stateDir, "account.json");
  const temp = accountFile + ".next";
  fs.writeFileSync(temp, JSON.stringify(cfg), { mode: 0o600 });
  fs.renameSync(temp, accountFile);
}

function pauseAccount(): never {
  if (!paused) {
    paused = true;
    sessionToken = undefined;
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

async function originalFile(mediaID: string) {
  if (!roomsDir || !path.isAbsolute(roomsDir) || !mediaID.startsWith("file:///")) return;
  try {
    const url = new URL(mediaID);
    if (url.host || url.search || url.hash) return;
    const file = fileURLToPath(url);
    const relative = path.relative(roomsDir, file);
    const parts = relative.split(path.sep);
    if (parts.length < 2 || !/^[a-zA-Z0-9_-]{1,255}$/.test(parts[0]) || path.isAbsolute(relative)) return;
    let parent = roomsDir;
    for (const dir of parts.slice(0, -1)) {
      parent = path.join(parent, dir);
      if (!fs.lstatSync(parent).isDirectory()) return;
    }
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || !stat.size || stat.size > maxFile) return;
    const hash = createHash("md5");
    for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
    const current = fs.lstatSync(file);
    if (!current.isFile() || current.dev !== stat.dev || current.ino !== stat.ino ||
        current.size !== stat.size || current.mtimeMs !== stat.mtimeMs) return;
    return { file, md5: hash.digest("hex") };
  } catch {
    return;
  }
}

async function waitForFileReceipt(db: Source, roomid: string, after: bigint, file: string, md5: string, signal: AbortSignal) {
  const deadline = performance.now() + 10_000;
  while (!signal.aborted && db === source && !paused) {
    verifyAccount();
    const id = db.confirmedFile(roomid, after, path.basename(file), md5);
    if (id) return id;
    const remaining = deadline - performance.now();
    if (remaining <= 0) break;
    await sleep(Math.min(remaining, 500), undefined, { signal }).catch(() => {});
  }
}

async function ensureConnected() {
  if (local && source && !paused) {
    verifyAccount();
    return;
  }
  paused = false;
  const { profile, configuration } = await openAccount(readSavedConfig, userHome, initializerPath, true);
  const active = profile.identity;
  checkIdentity = active ? identityGuard(active) : undefined;
  local = configuration;
  stateDir = directory(local.accountId);
  saveConfig(configuration);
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
    (roomid) => source?.conversationName(roomid, groupRemarks?.read() ?? new Map(), groupRemarkPattern) ?? "",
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
  if (!sessionToken || raw.length !== sessionToken.length || !timingSafeEqual(raw,sessionToken)) {
    throw Error("SERVICE_UNAUTHORIZED");
  }
  verifyAccount();
}

async function pollOnce(rawCursor: string) {
  if (!local || !source || !groupRemarks) throw Error("LOCAL_DATABASE_NOT_CONNECTED");
  verifyAccount();
  const groups = groupRemarks.read();
  const position = rawCursor ? (validPosition(rawCursor) ? rawCursor : (() => { throw Error("INVALID_CURSOR"); })()) : source.latestCursor().position;
  const { rows } = source.poll({ position }, groups, groupRemarkPattern);
  if (!rows.length) {
    return { cursor: position, messages: [] as Record<string, unknown>[] };
  }
  const accountId = local.accountId;
  const { peers, senderRemarks, identities } = readRoomRemarks(
    local,
    rows.flatMap(({ message }) => (message ? [message.roomid] : [])),
    rows.flatMap(({ message }) => (message?.from && message.from !== accountId ? [message.from] : [])),
    groups,
  );
  const messages: Record<string, unknown>[] = [];
  let next = position;
  let bytes = 0;
  for (const row of rows) {
    const message = row.message;
    const peer = message && peers.get(message.roomid);
    if (!message || (directRemarkPattern && peer && !matchesRemark(senderRemarks.get(peer), directRemarkPattern))) {
      next = row.cursor.position;
      continue;
    }
    const identity = message.from && message.from !== accountId ? identities.get(message.from) : undefined;
    const out: Record<string, unknown> = {
      ...message,
      ...(identity && { sender_identity: identity }),
    };
    const size = Buffer.byteLength(JSON.stringify(out));
    if (messages.length && bytes + size > 3 << 20) break;
    bytes += size;
    next = row.cursor.position;
    messages.push(out);
  }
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
  };
  if (!body || typeof body.roomid !== "string" || !body.roomid || typeof body.request_id !== "string" || !body.request_id) {
    return fail("INVALID_REQUEST", 400);
  }
  if (isSystemRoom(body.roomid)) return fail("LOCAL_SEND_TARGET_UNSUPPORTED", 400);
  const now = Date.now();
  for (const [id, entry] of recentRequests) {
    if (now - entry.createdAt > 600_000) recentRequests.delete(id);
  }
  const previous = recentRequests.get(body.request_id);
  if (previous) return previous.confirmed ? json(previous.confirmed) : fail("LOCAL_SEND_UNCONFIRMED", 503);
  if (request.signal.aborted) return fail("LOCAL_SEND_ABORTED", 503);
  if (body.msgtype === "text") {
    await sender.send(body);
    recentRequests.set(body.request_id, { createdAt: now, confirmed: {} });
    return json({});
  }
  if (body.msgtype !== "file" || typeof body.file?.media_id !== "string") return fail("INVALID_REQUEST", 400);
  const original = await originalFile(body.file.media_id);
  if (!original) return fail("MEDIA_UNAVAILABLE", 400);
  checkSessionAuth(request);
  if (request.signal.aborted) return fail("LOCAL_SEND_ABORTED", 503);

  const db = source;
  const after = BigInt(db.latestPosition());
  const receipt: RecentRequest = { createdAt: now };
  recentRequests.set(body.request_id, receipt);
  await sender.send({ roomid: body.roomid, msgtype: "file", file: { path: original.file } });
  const msgid = await waitForFileReceipt(db, body.roomid, after, original.file, original.md5, request.signal);
  if (!msgid) return fail("LOCAL_SEND_UNCONFIRMED", 503);
  receipt.confirmed = { msgid };
  return json(receipt.confirmed);
}

async function handleGetMedia(reference: string, signal: AbortSignal) {
  if (!local || !source || !groupRemarks) return fail("LOCAL_DATABASE_NOT_CONNECTED", 503);
  verifyAccount();
  const meta = source.resolveMedia(reference);
  if (!meta) return fail("MEDIA_UNAVAILABLE", 404);
  const { roomid, msgtype, mediaID } = meta;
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
  if (!cache) return fail("MEDIA_UNAVAILABLE", 404);

  const stage = isFile ? stageFile : isEmotion ? stageEmotion : stageImage;
  const waitFor = isFile ? waitForFile : isEmotion ? waitForEmotion : waitForImage;
  const tmp = fs.mkdtempSync(path.join(stateDir, "media-"));
  try {
    let staged = await stage(cache, mediaID, tmp);
    verifyAccount();
    if (!staged) {
      const key = msgtype + "\0" + roomid + "\0" + mediaID;
      let lookup = mediaLookups.get(key);
      if (!lookup) {
        const ready = (async () => {
          await scheduleOpenConversation(roomid);
          if (paused) return false;
          return waitFor(cache, mediaID, signal);
        })();
        lookup = { ready, callers: 0 };
        mediaLookups.set(key, lookup);
      }
      lookup.callers++;
      try {
        if ((await lookup.ready) && !paused) {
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
        "Content-Disposition": `attachment; filename*=UTF-8''${encodeURIComponent(path.basename(staged.path)).replace(/['()*]/g, c => "%" + c.charCodeAt(0).toString(16))}`,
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
    const auth = Buffer.from(request.headers.get("authorization") ?? "");
    if (!expectedAuth || auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) {
      return fail("SERVICE_UNAUTHORIZED", 401);
    }
    const body = (await request.json().catch(() => ({}))) as { username?: string; config?: Record<string, unknown> };
    const username = typeof body.username === "string" ? body.username.trim() : "";
    if (username !== FIXED_USERNAME) return fail("INVALID_REQUEST", 400);
    const nextDirect = compileRemarkPattern(body.config?.direct_remark_pattern, "direct");
    const nextPattern = compileRemarkPattern(body.config?.group_remark_pattern);
    await ensureConnected();
    directRemarkPattern = nextDirect;
    groupRemarkPattern = nextPattern;
    sessionToken ??= Buffer.from(randomBytes(24).toString("hex"));
    return json({
      channel_id: "wecom-local",
      username: FIXED_USERNAME,
      name: "企业微信客户端",
      token: sessionToken.toString(),
      capabilities: ["rooms", "send", "media", "local_file"],
      account_id: local!.accountId,
    });
  }

  if (request.method === "GET" && route === "messages") {
    checkSessionAuth(request);
    const cursor = url.searchParams.get("cursor") ?? "";
    const deadline = Date.now() + longPollMs;
    while (true) {
      const result = await pollOnce(cursor);
      if (result.messages.length > 0 || result.cursor !== cursor || Date.now() >= deadline) {
        if (result.messages.length > 0) prewarmImageChats(result.messages);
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
    const groups = groupRemarks.read();
    const { presentations } = source.poll({ position: source.latestCursor().position }, groups, groupRemarkPattern);
    const found = presentations?.find((p) => p.roomid === roomid);
    if (!found) return fail("ROOM_NOT_FOUND", 404);
    const members = Object.entries(found.members ?? {}).map(([id, m]) => ({
      id,
      name: m.name,
      ...(m.avatar ? { avatar: m.avatar } : {}),
      ...(m.remark ? { remark: m.remark } : {}),
    }));
    return json({
      id: found.roomid,
      type: found.kind || (isGroupRoom(found.roomid) ? "group" : "direct"),
      name: found.name,
      ...(found.avatar ? { avatar: found.avatar } : {}),
      members,
    });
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
    const run = enqueueUI(() => handleSend(request));
    const release = () => {
      pendingSends--;
    };
    run.then(release, release);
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
      if (
        e instanceof SyntaxError ||
        code === "INVALID_REQUEST" ||
        code === "INVALID_CURSOR" ||
        code === "INVALID_DIRECT_REMARK_PATTERN" ||
        code === "INVALID_GROUP_REMARK_PATTERN" ||
        code === "LOCAL_SEND_REMARK_MISSING" ||
        code === "LOCAL_SEND_EMAIL_MISSING" ||
        code === "LOCAL_SEND_TARGET_UNKNOWN" ||
        code === "LOCAL_SEND_TARGET_AMBIGUOUS"
      ) return fail(code || "INVALID_REQUEST", 400);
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
