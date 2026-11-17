import fs from "node:fs";
import path from "node:path";
import { Source, digest, type Position } from "./source";
import { Sender } from "./sender";
import { readProfile } from "./prepare.mjs";

type API = {
  stateDirectory: string;
  configuration: { accountId: string; dataDir: string; key: string };
  native: { sqliteLibrary: string; userHome: string; initializer?: string; sendScript?: string };
  signal: AbortSignal;
  updateRoom?(presentation: Record<string, unknown>): Promise<unknown>;
  publish(message: Record<string, unknown>): Promise<unknown>;
  status(phase: string, error?: string): void;
};

export function createChannel(api: API) {
  const root=api.stateDirectory, local=api.configuration;
  const identity=digest(local.accountId+"\0"+path.normalize(local.dataDir));
  const sourceIdentity="aicat-channel://wecom-local/"+identity;
  let source: Source|undefined, sender: Sender|undefined;
  let cursor: Position={position:"0",anchor:""}, baseline=0n;
  let closed=false, sending=false, timer: ReturnType<typeof setTimeout>|undefined;
  let polling: Promise<void>=Promise.resolve();
  let cursorFile="";
  const presentations=new Map<string,string>();
  function store(file: string, value: unknown) {
    const temp=file+".next",fd=fs.openSync(temp,"w",0o600);
    try {fs.writeFileSync(fd,JSON.stringify(value));fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
    fs.renameSync(temp,file);
    const dir=fs.openSync(root,"r");try {fs.fsyncSync(dir);} finally {fs.closeSync(dir);}
  }
  function read(file: string) {return JSON.parse(fs.readFileSync(file,"utf8"));}
  function save(next: Position) {store(cursorFile,{version:1,identity,...next});}
  async function poll() {
    if(closed || !source) return;
    let delay=1000;
    try {
      const rows=source.updates(cursor);
      if(api.updateRoom) for(const presentation of source.presentations()) {
        const signature=JSON.stringify(presentation);
        if(presentations.get(presentation.roomid)===signature) continue;
        await api.updateRoom(presentation);
        presentations.set(presentation.roomid,signature);
      }
      api.status("connected");
      for(const row of rows) {
        if(closed) break;
        const message=row.message as Record<string, unknown>;
        const localID=typeof message.local_id==="string" ? message.local_id : "0";
        const historical=BigInt(localID)<=baseline || !message.from || message.sender_kind==="room";
        await api.publish({...message,...(historical ? {historical:true} : {})});
        save(row.cursor);cursor=row.cursor;
      }
      if(rows.length) delay=10;
    } catch(error) {
      if(!closed) api.status("error",error instanceof Error && /^[A-Z_]+$/.test(error.message) ? error.message : "LOCAL_DATABASE_READ_FAILED");
    }
    if(!closed) timer=setTimeout(()=>{polling=poll();},delay);
  }
  return {
    open() {
      if(api.native.sqliteLibrary) process.env.AICAT_SQLITE3MC_LIBRARY=api.native.sqliteLibrary;
      const profile=readProfile(api.native.initializer,api.native.userHome);
      if(profile.accountId!==local.accountId || path.normalize(profile.dataDir)!==path.normalize(local.dataDir))
        throw Error("LOCAL_ACCOUNT_CHANGED_REENABLE_REQUIRED");
      fs.mkdirSync(root,{recursive:true,mode:0o700});
      for(const name of fs.readdirSync(path.dirname(root))) {
        if(!/^(cursor-|message-format-|automation-).+\.json$/.test(name)) continue;
        const target=path.join(root,name);
        if(!fs.existsSync(target)) {fs.copyFileSync(path.join(path.dirname(root),name),target);fs.chmodSync(target,0o600);}
      }
      source=new Source(local);source.refresh();sender=new Sender((roomid)=>source?.conversationName(roomid) ?? "",api.native.sendScript);
      const latest=source.latestCursor();
      cursorFile=path.join(root,"cursor-"+identity+".json");
      const existing=fs.existsSync(cursorFile);
      if(existing) {
        const value=read(cursorFile);
        if(value.version!==1 || value.identity!==identity || typeof value.position!=="string" || typeof value.anchor!=="string") throw Error("INVALID_SAVED_CURSOR");
        cursor={position:value.position,anchor:value.anchor};
      } else {cursor=latest;save(cursor);}
      const formatFile=path.join(root,"message-format-"+identity+".json");
      if(!fs.existsSync(formatFile)) store(formatFile,{version:1,metadataAfter:existing ? source.latestPosition() : "0"});
      const format=read(formatFile);
      if(format.version!==1 || typeof format.metadataAfter!=="string") throw Error("INVALID_MESSAGE_FORMAT_STATE");
      source.useMessageMetadataAfter(format.metadataAfter);
      const baselineFile=path.join(root,"automation-"+digest(sourceIdentity)+".json");
      if(!fs.existsSync(baselineFile)) store(baselineFile,{position:latest.position});
      const saved=read(baselineFile);
      if(typeof saved.position!=="string" || !/^\d+$/.test(saved.position)) throw Error("INVALID_AUTOMATION_BASELINE");
      baseline=BigInt(saved.position);
      timer=setTimeout(()=>{polling=poll();},0);
      return {opened:true};
    },
    async send(event: unknown) {
      if(closed || sending || !sender) throw Error("LOCAL_SEND_NOT_READY");
      sending=true;
      try {return await sender.send(event);} finally {sending=false;}
    },
    observe() {return {position:cursor.position,baseline:baseline.toString(),accountId:local.accountId};},
    async close() {
      closed=true;if(timer)clearTimeout(timer);sender?.close();
      await polling.catch(()=>{});source?.close();source=undefined;
    },
  };
}
