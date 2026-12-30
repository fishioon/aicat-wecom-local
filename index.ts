import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Source, type LocalConfig } from "./source";
import { Sender } from "./sender";
import { InactiveAccount, openAccount } from "./account";
import { accountDisplay } from "./self-profile";
import { identityGuard } from "./client-profile";
import { GroupRemarksReader, compileRemarkPattern, readSenderIdentities } from "./room-remarks";
import { isGroupRoom, isSystemRoom } from "./content";
import { stageEmotion, stageFile, stageImage, waitForEmotion, waitForFile, waitForImage } from "./image-cache";
import { resolveChannelsVideo } from "./channels-resolve";
import { downloadChannelsVideo } from "./channels-video";

const root = process.env.AICAT_STATE_DIR || path.join(os.tmpdir(), "aicat-wecom-local");
const token = process.env.AICAT_TOKEN || "";
const portFile = process.env.AICAT_PORT_FILE || "";
const userHome = process.env.AICAT_USER_HOME || os.homedir();
const shared = process.env.AICAT_SHARED_PROCESS === "1";
const boundAccountId = process.env.AICAT_ACCOUNT_ID ?? "";
const initializerPath = process.env.AICAT_NATIVE_INITIALIZER;
const sendScriptPath = process.env.AICAT_NATIVE_SEND_SCRIPT;
const expectedAuth = token ? Buffer.from("Bearer " + token) : null;
const identityIntervalMs = 5_000;
const maxFile = 32 * 1024 * 1024;
const longPollMs = 30000;

const json = (value: unknown, status = 200) =>
  Response.json(value, { status, headers: { "Cache-Control": "no-store" } });
const fail = (error: string, status = 400) => json({ error }, status);

function validPosition(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

const directory = (id: string) => path.join(root, createHash("sha256").update(id).digest("hex"));
const roomsDir = process.env.AICAT_ROOMS_DIR;
type RecentRequest = { createdAt: number; confirmed?: { msgid?: string } };
function readSavedConfig(id: string): Partial<LocalConfig> {
  const accountFile = path.join(directory(id), "account.json");
  try {
    if (fs.existsSync(accountFile)) {
      return JSON.parse(fs.readFileSync(accountFile, "utf8")) as Partial<LocalConfig>;
    }
  } catch {}
  return {};
}

function saveConfig(cfg: LocalConfig) {
  const stateDir = directory(cfg.accountId);
  fs.mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  const accountFile = path.join(stateDir, "account.json");
  const temp = accountFile + ".next";
  fs.writeFileSync(temp, JSON.stringify(cfg), { mode: 0o600 });
  fs.renameSync(temp, accountFile);
}

function mediaOutput(dir: string) {
  if (!roomsDir || !path.isAbsolute(dir)) return false;
  const relative = path.relative(roomsDir, dir);
  const parts = relative.split(path.sep);
  if (parts.length !== 3 || !/^[a-zA-Z0-9_-]{1,255}$/.test(parts[0]) ||
      parts[1] !== "attachments" || !/^\.media-[0-9a-f]{32}$/.test(parts[2])) return false;
  return fs.realpathSync(dir) === path.join(fs.realpathSync(roomsDir), relative) && fs.readdirSync(dir).length === 0;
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

type Account = Awaited<ReturnType<typeof openAccount>>;

function createSession(
  { profile, configuration: local }: Account, sessionToken: Buffer, follow: boolean,
  groupRemarkPattern: RegExp | null,
) {
  const stateDir = directory(local.accountId);
  const active = profile.identity;
  const checkIdentity = active ? identityGuard(active) : undefined;
  const groupRemarks = new GroupRemarksReader(profile.conversationSnapshot);
  const source = new Source(local);
  const recentRequests = new Map<string, RecentRequest>();
  let paused = false;
  let lastIdentityCheck = 0;
  let imageCacheDirectory: string | undefined;
  let fileCacheDirectory: string | undefined;
  let videoCacheDirectory: string | undefined;
  let voiceCacheDirectory: string | undefined;
  let emotionCacheDirectory: string | undefined;
  let uiQueue = Promise.resolve();
  let pendingSends = 0;
  const pendingOpens = new Map<string, Promise<void>>();
  const mediaLookups = new Map<string, { ready: Promise<boolean>; callers: number }>();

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
  const sender = new Sender(
    (roomid) => source.conversationName(roomid, groupRemarks.read(), groupRemarkPattern),
    sendScriptPath,
    verifyAccount,
    pauseAccount,
    active && { profiles: active.profiles, selection: active.selection },
  );

  function close() {
    if (paused) return;
    paused = true;
    sender.close();
    source.close();
  }

  function pauseAccount(): never {
    close();
    if (!shared && !boundAccountId) throw Error("LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED");
    throw Error(follow ? "ACCOUNT_INACTIVE" : "ACCOUNT_REENABLE_REQUIRED");
  }

  function verifyAccount(force = false) {
    if (paused) pauseAccount();
    try {
      checkIdentity?.(force);
      lastIdentityCheck = performance.now();
    } catch {
      pauseAccount();
    }
  }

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
        await sender.openConversation(roomid)?.catch(() => {});
      }).finally(() => {
        if (pendingOpens.get(roomid) === run) pendingOpens.delete(roomid);
      });
      pendingOpens.set(roomid, run);
    }
    return run;
  }

  async function waitForFileReceipt(db: Source, roomid: string, after: bigint, file: string, md5: string, signal: AbortSignal) {
    const deadline = performance.now() + 10_000;
    while (!signal.aborted && !paused) {
      verifyAccount();
      const id = db.confirmedFile(roomid, after, path.basename(file), md5);
      if (id) return id;
      const remaining = deadline - performance.now();
      if (remaining <= 0) break;
      await sleep(Math.min(remaining, 500), undefined, { signal }).catch(() => {});
    }
  }

  function checkSessionAuth(request: Request) {
    const auth = request.headers.get("authorization") ?? "";
    if (!auth.startsWith("Bearer ")) throw Error("SERVICE_UNAUTHORIZED");
    const raw = Buffer.from(auth.slice(7));
    if (raw.length !== sessionToken.length || !timingSafeEqual(raw,sessionToken)) {
      throw Error("SERVICE_UNAUTHORIZED");
    }
    if (paused) pauseAccount();
  }

  function pollOnce(rawCursor: string) {
    if (paused) pauseAccount();
    if (rawCursor && !validPosition(rawCursor)) throw Error("INVALID_CURSOR");
    let position, rows;
    try {
      position = rawCursor || source.latestCursor().position;
      rows = source.poll({ position });
    } catch (error) {
      verifyAccount(true);
      throw error;
    }
    if (!rows.length) {
      if (performance.now() - lastIdentityCheck > identityIntervalMs) verifyAccount();
      return { cursor: position, messages: [] as Record<string, unknown>[] };
    }
    const accountId = local.accountId;
    const identities = readSenderIdentities(
      local,
      rows.flatMap(({ message }) => (message?.from && message.from !== accountId ? [message.from] : [])),
    );
    const messages: Record<string, unknown>[] = [];
    let next = position;
    let bytes = 0;
    for (const row of rows) {
      const message = row.message;
      if (!message) {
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

  async function handleGetMedia(reference: string, tmp: string, signal: AbortSignal) {
    verifyAccount(true);
    const meta = source.resolveMedia(reference);
    if (!meta) return fail("MEDIA_UNAVAILABLE", 404);
    const { roomid, msgtype, mediaID } = meta;
    if (msgtype === "sphfeed") {
      try {
        const url = await resolveChannelsVideo(mediaID, active && path.join(active.profiles, active.selection), local.accountId);
        verifyAccount(true);
        const filename = await downloadChannelsVideo(url, tmp, signal);
        verifyAccount(true);
        return json({ filename });
      } catch {
        return fail("MEDIA_UNAVAILABLE", 404);
      }
    }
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
    return json({ filename: staged.path });
  }

  async function handle(request: Request, route: string, url: URL) {
    if (request.method === "GET" && route === "messages") {
      checkSessionAuth(request);
      const cursor = url.searchParams.get("cursor") ?? "";
      const deadline = Date.now() + longPollMs;
      while (true) {
        const result = pollOnce(cursor);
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
      if (!roomid) return fail("INVALID_REQUEST", 400);
      const groups = groupRemarks.read();
      let presentations;
      try {
        presentations = source.presentations(groups);
      } catch (error) {
        verifyAccount(true);
        throw error;
      }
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
      const output = url.searchParams.get("output_dir") ?? "";
      if (!mediaID || !mediaOutput(output)) return fail("INVALID_REQUEST", 400);
      return handleGetMedia(mediaID, output, request.signal);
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

  verifyAccount();
  return { handle, close, sessionToken, accountId: local.accountId };
}

let session: ReturnType<typeof createSession> | undefined;

async function connect(request: Request) {
  const auth = Buffer.from(request.headers.get("authorization") ?? "");
  if (!expectedAuth || auth.length !== expectedAuth.length || !timingSafeEqual(auth, expectedAuth)) {
    return fail("SERVICE_UNAUTHORIZED", 401);
  }
  const body = (await request.json()) as { config?: Record<string, unknown>; account_id?: string; probe?: boolean };
  const group = compileRemarkPattern(body.config?.group_remark_pattern);
  const follow = body.config?.follow_company !== false;
  const expected = shared ? body.account_id ?? "" : boundAccountId;
  const probe = shared && body.probe === true;
  if (shared && !probe && !expected) return fail("INVALID_REQUEST", 400);
  const inactive = (id: string) => json({
    error: follow ? "ACCOUNT_INACTIVE" : "ACCOUNT_REENABLE_REQUIRED", active_account_id: id,
  }, 409);
  if (shared && !probe && session && session.accountId !== expected) return inactive(session.accountId);
  let account: Account;
  try {
    account = await openAccount(readSavedConfig, userHome, initializerPath, expected);
  } catch (error) {
    if (error instanceof InactiveAccount) return inactive(error.activeAccountId);
    throw error;
  }
  const local = account.configuration;
  saveConfig(local);
  const display = accountDisplay(local);
  const token = Buffer.from(randomBytes(24).toString("hex"));
  if (!probe && !request.signal.aborted) {
    session?.close();
    session = createSession(account, token, follow, group);
  }
  return json({
    channel_id: "wecom", ...display, organization_id: local.corpId, name: "企业微信客户端", token: token.toString(),
    capabilities: ["rooms", "send", "media", "local_media", "local_file"], account_id: local.accountId,
  });
}

async function api(request: Request, url: URL) {
  const route = url.pathname.slice(4);
  if (request.method === "POST" && route === "connect") return connect(request);
  if (!session) return fail("SERVICE_UNAUTHORIZED", 401);
  if (shared && request.method === "POST" && route === "disconnect") {
    const expected = Buffer.from("Bearer " + session.sessionToken);
    const auth = Buffer.from(request.headers.get("authorization") ?? "");
    if (auth.length !== expected.length || !timingSafeEqual(auth, expected)) return fail("SERVICE_UNAUTHORIZED", 401);
    session.close();
    session = undefined;
    return json({});
  }
  return session.handle(request, route, url);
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
      if (code === "ACCOUNT_INACTIVE" || code === "ACCOUNT_REENABLE_REQUIRED") return fail(code, 409);
      if (code === "LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED") return fail(code, 409);
      if (code === "LOCAL_PROFILE_ENOENT" || code === "DATABASE_NOT_FOUND") return fail(code, 503);
      if (
        e instanceof SyntaxError ||
        code === "INVALID_REQUEST" ||
        code === "INVALID_CURSOR" ||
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
  session?.close();
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
