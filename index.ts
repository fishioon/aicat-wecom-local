import fs from "node:fs";
import path from "node:path";
import { Source, digest, type Position } from "./source";
import { Sender } from "./sender";
import { readProfile } from "./prepare.mjs";
import type { Presentation } from "./presentation";
import { readRoomRemarks } from "./room-remarks";
import { isSystemRoom } from "./content";
import { stageEmotion, stageFile, stageImage, waitForEmotion, waitForFile, waitForImage } from "./image-cache";
import { SelfProfileReader, profileDefaults } from "./self-profile";

const stateVersion = 2;

type API = {
  stateDirectory: string;
  configuration: { accountId: string; dataDir: string; key: string };
  native: { sqliteLibrary: string; userHome: string; initializer?: string; sendScript?: string };
  signal: AbortSignal;
  updateRoom?(presentation: Record<string, unknown>): Promise<unknown>;
  updateDefaults?(template: ReturnType<typeof profileDefaults>): Promise<unknown>;
  publish(messages: Record<string, unknown>[]): Promise<unknown>;
  status(phase: string, error?: string): void;
};

export function createChannel(api: API) {
  const root=api.stateDirectory, local=api.configuration;
  const identity=digest(local.accountId+"\0"+path.normalize(local.dataDir));
  const sourceIdentity="aicat-channel://wecom-local/"+identity;
  let source: Source|undefined, sender: Sender|undefined;
  let cursor: Position={position:"0"}, baseline=0n;
  let closed=false, sending=false, timer: ReturnType<typeof setTimeout>|undefined;
  let polling: Promise<void>=Promise.resolve();
  let cursorFile="";
  let imageCacheDirectory: string | undefined;
  let fileCacheDirectory: string | undefined;
  let videoCacheDirectory: string | undefined;
  let emotionCacheDirectory: string | undefined;
  const selfProfile = new SelfProfileReader(local);
  let profileVersion = "";
  const mediaLookups = new Map<string, { ready: Promise<boolean>; callers: number }>();
  const presentations=new Map<string,string>();
  let presented: Presentation[] | undefined;
  const publishedRooms = new WeakSet<Presentation>();
  let lastStatus: { phase: "connected" | "error"; error: string } | undefined;
  function reportStatus(phase: "connected" | "error", error: string) {
    if (closed || (lastStatus?.phase === phase && lastStatus.error === error)) return;
    api.status(phase, error);
    lastStatus = { phase, error };
  }
  function store(file: string, value: unknown) {
    const temp=file+".next",fd=fs.openSync(temp,"w",0o600);
    try {fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
    fs.renameSync(temp,file);
    const dir=fs.openSync(root,"r");try {fs.fsyncSync(dir);} finally {fs.closeSync(dir);}
  }
  function read(file: string) {return JSON.parse(fs.readFileSync(file,"utf8"));}
  function save(next: Position) {store(cursorFile,{version:stateVersion,identity,position:next.position});}
  async function poll() {
    if(closed || !source) return;
    let delay=1000;
    try {
      let profileIssue = "";
      if (api.updateDefaults) {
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
      }
      const rows=source.updates(cursor);
      const current = api.updateRoom ? source.presentations() : undefined;
      const changed = current && current !== presented ? current
        .filter(presentation => !publishedRooms.has(presentation))
        .map(presentation => ({ presentation, signature: JSON.stringify(presentation) }))
        .filter(({ presentation, signature }) => presentations.get(presentation.roomid) !== signature) : [];
      const { admitted, senderRemarks, identities } = readRoomRemarks(local, [
        ...rows.flatMap(({ message }) => message ? [message.roomid] : []),
        ...changed.map(({ presentation }) => presentation.roomid),
      ], rows.flatMap(({ message }) => message?.from && !message.self && message.sender_kind !== "room" ? [message.from] : []));
      if(api.updateRoom) for(const { presentation, signature } of changed) {
        if(!admitted.has(presentation.roomid)) continue;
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
        const identity = identities.get(message.roomid);
        messages.push({
          ...message,
          ...(!historical && !message.self && identity && identity.peer === message.from && { sender_identity: { authority: identity.authority, subject: identity.subject } }),
          ...(historical ? { historical: true } : {}),
          ...(remark === undefined ? {} : { sender_remark: remark }),
        });
      }
      if (messages.length) await api.publish(messages);
      if (rows.length) {
        const next = rows[rows.length - 1].cursor;
        save(next);
        cursor = next;
        delay = 10;
      }
      reportStatus("connected", profileIssue);
    } catch(error) {
      reportStatus("error", error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "LOCAL_DATABASE_READ_FAILED");
    }
    if(!closed) timer=setTimeout(()=>{polling=poll();},delay);
  }
  async function confirmImage(reader: Source, roomID: string, after: Position) {
    const deadline = performance.now() + 10_000;
    while (!closed && !api.signal.aborted && performance.now() < deadline) {
      const messageId = reader.confirmedImage(roomID, after);
      if (messageId) return messageId;
      await Bun.sleep(250);
    }
    throw Error("LOCAL_SEND_IMAGE_UNCONFIRMED");
  }
  return {
    open() {
      if(api.native.sqliteLibrary) process.env.AICAT_SQLITE3MC_LIBRARY=api.native.sqliteLibrary;
      const profile=readProfile(api.native.initializer,api.native.userHome);
      if(profile.accountId!==local.accountId || path.normalize(profile.dataDir)!==path.normalize(local.dataDir))
        throw Error("LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED");
      if (typeof profile.imageCacheDirectory === "string" && path.isAbsolute(profile.imageCacheDirectory)) {
        imageCacheDirectory = profile.imageCacheDirectory;
        const caches = path.dirname(profile.imageCacheDirectory);
        fileCacheDirectory = path.join(caches, "Files");
        videoCacheDirectory = path.join(caches, "Videos");
        emotionCacheDirectory = path.join(caches, "Emotions");
      }
      if (typeof profile.fileCacheDirectory === "string" && path.isAbsolute(profile.fileCacheDirectory))
        fileCacheDirectory = profile.fileCacheDirectory;
      if (typeof profile.videoCacheDirectory === "string" && path.isAbsolute(profile.videoCacheDirectory))
        videoCacheDirectory = profile.videoCacheDirectory;
      if (typeof profile.emotionCacheDirectory === "string" && path.isAbsolute(profile.emotionCacheDirectory))
        emotionCacheDirectory = profile.emotionCacheDirectory;
      fs.mkdirSync(root,{recursive:true,mode:0o700});
      for(const name of fs.readdirSync(path.dirname(root))) {
        if(/^(cursor-|message-format-|automation-).+\.json$/.test(name))
          fs.rmSync(path.join(path.dirname(root),name),{force:true});
      }
      for(const name of fs.readdirSync(root)) {
        if(/^message-format-.+\.json$/.test(name))
          fs.rmSync(path.join(root,name),{force:true});
      }
      source=new Source(local);source.refresh();sender=new Sender((roomid)=>source?.conversationName(roomid) ?? "",api.native.sendScript);
      const latest=source.latestCursor();
      cursorFile=path.join(root,"cursor-"+identity+".json");
      const baselineFile=path.join(root,"automation-"+digest(sourceIdentity)+".json");
      if(fs.existsSync(cursorFile)) {
        const value=read(cursorFile);
        if(value?.version===1) {
          fs.rmSync(cursorFile,{force:true});
          fs.rmSync(baselineFile,{force:true});
        } else {
          if(value.version!==stateVersion || value.identity!==identity || typeof value.position!=="string" || !/^(0|[1-9][0-9]*)$/.test(value.position)) throw Error("INVALID_SAVED_CURSOR");
          cursor={position:value.position};
        }
      }
      if(!fs.existsSync(cursorFile)) {cursor=latest;save(cursor);}
      if(fs.existsSync(baselineFile)) {
        const existingBaseline=read(baselineFile);
        if(existingBaseline?.version!==stateVersion) fs.rmSync(baselineFile,{force:true});
      }
      if(!fs.existsSync(baselineFile)) store(baselineFile,{version:stateVersion,position:latest.position});
      const saved=read(baselineFile);
      if(saved.version!==stateVersion || typeof saved.position!=="string" || !/^\d+$/.test(saved.position)) throw Error("INVALID_AUTOMATION_BASELINE");
      baseline=BigInt(saved.position);
      timer=setTimeout(()=>{polling=poll();},0);
      return {opened:true};
    },
    async send(event: unknown) {
      if(closed || sending || !sender || !source) throw Error("LOCAL_SEND_NOT_READY");
      sending=true;
      try {
        const data = (event as { data?: { roomid?: string; msgtype?: string } } | null)?.data;
        if (typeof data?.roomid === "string" && isSystemRoom(data.roomid)) {
          throw Error("LOCAL_SEND_TARGET_UNSUPPORTED");
        }
        const imageRoom = data?.msgtype === "image" && typeof data.roomid === "string" ? data.roomid : "";
        const after = imageRoom ? source.latestCursor() : undefined;
        const result = await sender.send(event);
        if (!after) return result;
        const messageId = await confirmImage(source, imageRoom, after);
        return { ...result, confirmation: "client_database", messageId };
      } finally {sending=false;}
    },
    observe() {return {position:cursor.position,baseline:baseline.toString(),accountId:local.accountId};},
    async getMedia({ roomid, msgtype, media_id, directory }: { roomid?: string; msgtype?: string; media_id: string; directory: string }) {
      const isFile = msgtype === "file" || msgtype === "video";
      const isEmotion = msgtype === "emotion";
      const cache = msgtype === "file"
        ? fileCacheDirectory
        : msgtype === "video"
          ? videoCacheDirectory
          : isEmotion
            ? emotionCacheDirectory
            : imageCacheDirectory;
      if (closed || !cache) return null;
      const stage = isFile ? stageFile : isEmotion ? stageEmotion : stageImage;
      const waitFor = isFile ? waitForFile : isEmotion ? waitForEmotion : waitForImage;
      const cached = await stage(cache, media_id, directory);
      if (cached || closed || !roomid) return cached;
      const key = (msgtype || "image") + "\0" + roomid + "\0" + media_id;
      let lookup = mediaLookups.get(key);
      if (!lookup) {
        const ready = (async () => {
          if (!sending) await sender?.openConversation(roomid)?.catch(() => {});
          return waitFor(cache, media_id, api.signal);
        })();
        lookup = { ready, callers: 0 };
        mediaLookups.set(key, lookup);
      }
      lookup.callers++;
      try {
        if (!(await lookup.ready) || closed) return null;
        return await stage(cache, media_id, directory);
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
