import fs from "node:fs";
import path from "node:path";
import { Source, digest, type LocalConfig, type Position } from "./source";
import { Sender } from "./sender";
import { openAccount } from "./account";
import { requireActiveIdentity, type ActiveIdentity } from "./client-profile";
import type { Presentation } from "./presentation";
import { GroupRemarksReader, readRoomRemarks } from "./room-remarks";
import { isGroupRoom, isSystemRoom } from "./content";
import { stageEmotion, stageFile, stageImage, waitForEmotion, waitForFile, waitForImage } from "./image-cache";
import { SelfProfileReader, profileDefaults } from "./self-profile";

const stateVersion = 2;

function validPosition(value: unknown): value is string {
  return typeof value === "string" && /^(0|[1-9][0-9]{0,18})$/.test(value) && BigInt(value) <= 9223372036854775807n;
}

export type API = {
  stateDirectory: string;
  configuration: Partial<LocalConfig>;
  userInitiated: boolean;
  native: { userHome: string; initializer?: string; sendScript?: string };
  signal: AbortSignal;
  updateRoom(presentation: Record<string, unknown>): Promise<unknown>;
  updateDefaults(template: ReturnType<typeof profileDefaults>): Promise<unknown>;
  publish(messages: Record<string, unknown>[]): Promise<unknown>;
  status(phase: string, error?: string): void;
};

export function createChannel(api: API) {
  const root = api.stateDirectory;
  let local: LocalConfig;
  let active: ActiveIdentity | undefined;
  let paused = false;
  let identity: string;
  let source: Source|undefined, sender: Sender|undefined;
  let cursor: Position={position:"0"}, baseline=0n;
  let closed=false, sending=false, timer: ReturnType<typeof setTimeout>|undefined;
  let polling: Promise<void>=Promise.resolve();
  let cursorFile="";
  let imageCacheDirectory: string | undefined;
  let fileCacheDirectory: string | undefined;
  let videoCacheDirectory: string | undefined;
  let voiceCacheDirectory: string | undefined;
  let emotionCacheDirectory: string | undefined;
  let selfProfile: SelfProfileReader;
  let groupRemarks: GroupRemarksReader;
  let profileVersion = "";
  const mediaLookups = new Map<string, { ready: Promise<boolean>; callers: number }>();
  const presentations=new Map<string,string>();
  let presented: Presentation[] | undefined;
  const publishedRooms = new WeakSet<Presentation>();
  let lastStatus: { phase: "connected" | "error"; error: string } | undefined;
  const accountChanged = "LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED";
  function pauseAccount(): never {
    if (!paused) {
      paused = true;
      clearTimeout(timer);
      sender?.close();
      source?.close();
      reportStatus("error", accountChanged);
    }
    throw Error(accountChanged);
  }
  function verifyAccount() {
    if (paused) throw Error(accountChanged);
    if (closed) throw Error("LOCAL_SENDER_CLOSED");
    if (!active) return;
    try {
      requireActiveIdentity(active);
    } catch {
      pauseAccount();
    }
  }
  function reportStatus(phase: "connected" | "error", error: string) {
    if (closed || (lastStatus?.phase === phase && lastStatus.error === error)) return;
    api.status(phase, error);
    lastStatus = { phase, error };
  }
  function store(file: string, value: unknown) {
    const temp=file+".next",fd=fs.openSync(temp,"w",0o600);
    try {fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
    fs.renameSync(temp,file);
    const dir = fs.openSync(root, "r");
    try {
      fs.fsyncSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    } finally {
      fs.closeSync(dir);
    }
  }
  function read(file: string, error: string) {
    const data = fs.readFileSync(file, "utf8");
    try {return JSON.parse(data);} catch {throw Error(error);}
  }
  function save(next: Position) {store(cursorFile,{version:stateVersion,identity,position:next.position});}
  async function poll() {
    if(closed || paused || !source) return;
    let delay=1000;
    try {
      verifyAccount();
      let profileIssue = "";
      try {
        const defaults = profileDefaults(selfProfile.read());
        const version = JSON.stringify(defaults);
        if (version !== profileVersion) {
          await api.updateDefaults(defaults);
          profileVersion = version;
        }
      } catch (error) {
        profileIssue = error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "LOCAL_SELF_PROFILE_UNAVAILABLE";
      }
      if (paused || closed) return;
      const groups = groupRemarks.read();
      if (groupRemarks.unavailable) profileIssue ||= "LOCAL_GROUP_REMARKS_UNAVAILABLE";
      const rows=source.updates(cursor, groups);
      const current = source.presentations(groups);
      const changed = current && current !== presented ? current
        .filter(presentation => !publishedRooms.has(presentation))
        .map(presentation => ({ presentation, signature: JSON.stringify(presentation) }))
        .filter(({ presentation, signature }) => presentations.get(presentation.roomid) !== signature) : [];
      const { admitted, senderRemarks, identities } = readRoomRemarks(local, [
        ...rows.flatMap(({ message }) => message ? [message.roomid] : []),
        ...changed.map(({ presentation }) => presentation.roomid),
      ], rows.flatMap(({ message }) => message?.from && !message.self && message.sender_kind !== "room" ? [message.from] : []), groups);
      for(const { presentation, signature } of changed) {
        if(!admitted.has(presentation.roomid)) continue;
        verifyAccount();
        await api.updateRoom(presentation);
        presentations.set(presentation.roomid,signature);
        publishedRooms.add(presentation);
      }
      presented = current;
      if (closed) return;
      const messages = [];
      for (const row of rows) {
        const message = row.message;
        if (!message || !admitted.has(message.roomid)) continue;
        const historical = BigInt(row.cursor.position) <= baseline || !message.from || message.sender_kind === "room";
        const remark = !message.self && message.sender_kind !== "room" ? senderRemarks.get(message.from) : undefined;
        const identity = !historical && !message.self && message.sender_kind !== "room" ? identities.get(message.from) : undefined;
        messages.push({
          ...message,
          ...(identity && { sender_identity: identity }),
          ...(historical ? { historical: true } : {}),
          ...(remark === undefined ? {} : { sender_remark: remark }),
        });
      }
      if (rows.length) {
        verifyAccount();
        if (messages.length) await api.publish(messages);
        const next = rows[rows.length - 1].cursor;
        save(next);
        cursor = next;
        delay = 10;
      }
      if (!paused) reportStatus("connected", profileIssue);
    } catch(error) {
      if (paused) return;
      reportStatus("error", error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "LOCAL_DATABASE_READ_FAILED");
    }
    if(!closed && !paused) timer=setTimeout(()=>{polling=poll();},delay);
  }
  return {
    async open() {
      const { profile, configuration } = await openAccount(api.configuration, api.native.userHome, api.native.initializer, api.userInitiated);
      active = profile.identity;
      local = configuration;
      identity = digest(local.accountId + "\0" + local.dataDir);
      const sourceIdentity = "aicat-channel://wecom-local/" + identity;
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
      fs.mkdirSync(root,{recursive:true,mode:0o700});
      source=new Source(local);
      source.refresh();
      sender = new Sender(
        (roomid) => source?.conversationName(roomid, groupRemarks.read()) ?? "",
        api.native.sendScript, verifyAccount, pauseAccount,
        active && { profiles: active.profiles, selection: active.selection },
      );
      const latest=source.latestCursor();
      cursorFile=path.join(root,"cursor-"+identity+".json");
      const baselineFile=path.join(root,"automation-"+digest(sourceIdentity)+".json");
      const saved = fs.existsSync(cursorFile) ? read(cursorFile, "INVALID_SAVED_CURSOR") : undefined;
      const legacy = saved?.version === 1;
      if (saved !== undefined && (saved?.identity !== identity || !validPosition(saved.position) ||
          (!legacy && saved.version !== stateVersion)))
        throw Error("INVALID_SAVED_CURSOR");
      const automation = fs.existsSync(baselineFile) ? read(baselineFile, "INVALID_AUTOMATION_BASELINE") : undefined;
      if (automation !== undefined && (!validPosition(automation?.position) ||
          (automation.version !== stateVersion && !(legacy && automation.version === undefined))))
        throw Error("INVALID_AUTOMATION_BASELINE");
      cursor = saved ? {position: saved.position} : latest;
      if (legacy && !source.matchesLegacyCursor(saved.position, saved.anchor)) {
        if (!api.userInitiated || saved.position === "0" || typeof saved.anchor !== "string" ||
            !/^[0-9a-f]{64}$/.test(saved.anchor)) throw Error("INVALID_SAVED_CURSOR");
        const backup = cursorFile + ".v1";
        if (!fs.existsSync(backup)) store(backup, {cursor: saved, automation});
        cursor = latest;
      }
      verifyAccount();
      const start = legacy || !automation ? latest.position : automation.position;
      if (legacy || !automation) store(baselineFile, {version: stateVersion, position: start});
      if (legacy || !saved) save(cursor);
      baseline = BigInt(start);
      timer=setTimeout(()=>{polling=poll();},0);
      return {values: local};
    },
    async send(event: unknown) {
      if(closed || sending || !sender || !source) throw Error("LOCAL_SEND_NOT_READY");
      verifyAccount();
      sending=true;
      try {
        const data = (event as { data?: { roomid?: string } } | null)?.data;
        if (typeof data?.roomid === "string" && isSystemRoom(data.roomid)) {
          throw Error("LOCAL_SEND_TARGET_UNSUPPORTED");
        }
        return await sender.send(event);
      } finally {sending=false;}
    },
    async getMedia({ roomid, msgtype, media_id, directory }: { roomid?: string; msgtype?: string; media_id: string; directory: string }) {
      if (closed || paused) return null;
      verifyAccount();
      if (!["image", "voice", "file", "video", "emotion"].includes(msgtype ?? "")) return null;
      const isFile = msgtype === "file" || msgtype === "video" || msgtype === "voice";
      const isEmotion = msgtype === "emotion";
      const cache = msgtype === "voice" ? voiceCacheDirectory : msgtype === "file"
        ? fileCacheDirectory
        : msgtype === "video"
          ? videoCacheDirectory
          : isEmotion
            ? emotionCacheDirectory
            : imageCacheDirectory;
      const allowed = () => !roomid || !isGroupRoom(roomid) || groupRemarks.read().has(roomid);
      if (closed || !cache || !allowed()) return null;
      const stage = isFile ? stageFile : isEmotion ? stageEmotion : stageImage;
      const waitFor = isFile ? waitForFile : isEmotion ? waitForEmotion : waitForImage;
      const cached = await stage(cache, media_id, directory);
      verifyAccount();
      if (cached || !roomid) return cached;
      const key = (msgtype || "image") + "\0" + roomid + "\0" + media_id;
      let lookup = mediaLookups.get(key);
      if (!lookup) {
        const ready = (async () => {
          if (!sending) await sender?.openConversation(roomid)?.catch(() => {});
          if (closed || paused) return false;
          return waitFor(cache, media_id, api.signal);
        })();
        lookup = { ready, callers: 0 };
        mediaLookups.set(key, lookup);
      }
      lookup.callers++;
      try {
        if (!(await lookup.ready) || closed || paused || !allowed()) return null;
        verifyAccount();
        const result = await stage(cache, media_id, directory);
        verifyAccount();
        return result;
      } finally {
        lookup.callers--;
        if (lookup.callers === 0) mediaLookups.delete(key);
      }
    },
    async close() {
      closed=true;if(timer)clearTimeout(timer);sender?.close();
      await polling.catch(()=>{});source?.close();source=undefined;
    },
  };
}
