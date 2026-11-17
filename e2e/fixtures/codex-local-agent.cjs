const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const root=path.dirname(process.argv[1]);
const trace=x=>fs.appendFileSync(path.join(root,'codex-trace.jsonl'),JSON.stringify({...x,pid:process.pid})+'\n');
const emit=x=>process.stdout.write(JSON.stringify(x)+'\n');
const threads=new Map(),active=new Map();let seq=0,mcpID=100;
function section(text,name,next){const value=text.split('\n'+name+':\n')[1]??text.split(name+':\n')[1];return JSON.parse(next?value.split('\n'+next+':\n')[0]:value);}
function mcpURL(){
 for(const value of process.argv)if(value.startsWith('mcp_servers.aicat.url='))return JSON.parse(value.slice('mcp_servers.aicat.url='.length));
 throw Error('missing aicat MCP URL');
}
async function tool(name,args,token=process.env.AICAT_MCP_TOKEN){
 trace({kind:'mcp_call',name,arguments:args});
 let status=0,payload=null;
 try{
  const response=await fetch(mcpURL(),{method:'POST',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json',Accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:++mcpID,method:'tools/call',params:{name,arguments:args}})});
  status=response.status;payload=await response.json().catch(()=>null);
 }catch(error){payload={error:String(error)};}
 const ok=status===200&&!payload?.error&&!payload?.result?.isError;
 const result=ok?(payload.result.structuredContent??JSON.parse(payload.result.content[0].text)):null;
 trace({kind:'mcp_result',name,status,ok,result,payload:ok?undefined:payload});
 return result;
}
function finish(thread){
 const turn=active.get(thread);if(!turn)return;
 emit({method:'item/completed',params:{threadId:thread,turnId:turn.id,item:{type:'agentMessage',id:'ordinary',phase:'final_answer',text:'ordinary output must not be forwarded'}}});
 emit({method:'turn/completed',params:{threadId:thread,turn:{id:turn.id,status:'completed'}}});
 active.delete(thread);
}
async function process_(thread){
 const turn=active.get(thread);if(!turn)return;
 const message=turn.messages.at(-1),content=message.text.content;
 if(content.includes('hold-agent'))return;
 if(content==='forged-target'){await tool('messages_send',{target_room_id:'not-a-room',text:'forged'});return finish(thread);}
 if(content==='auth-error'){await tool('messages_send',{target_room_id:turn.room,text:'自动回复 '+content},'wrong-token');return finish(thread);}
 if(content==='bogus-reply-to'){await tool('messages_send',{target_room_id:turn.room,text:'自动回复 '+content,reply_to:'wecom-local:not-in-room'});return finish(thread);}
 await tool('messages_send',{target_room_id:turn.room,text:'自动回复 '+content,reply_to:message.msgid});
 finish(thread);
}
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),p=m.params;trace(m);
 if(!m.method)return;
 if(m.method==='initialize')return emit({id:m.id,result:{userAgent:'fixture'}});
 if(m.method==='initialized')return;
 if(m.method==='model/list')return emit({id:m.id,result:{data:[{model:'fixture',displayName:'Fixture',isDefault:true}],nextCursor:null}});
 if(['thread/start','thread/resume'].includes(m.method)){
  if(!p.developerInstructions||!p.developerInstructions.includes('context/messages.log'))throw Error('missing message log policy');
  const id=p.threadId||'thread-'+process.pid+'-'+ ++seq;threads.set(id,p);
  return emit({id:m.id,result:{thread:{id},model:p.model||'fixture'}});
 }
 if(m.method==='turn/start'){
  const text=p.input[0].text,messages=section(text,'trigger_messages','requesters');
  const history=fs.readFileSync(path.join(threads.get(p.threadId).cwd,'context/messages.log'),'utf8').trim().split('\n').map(JSON.parse);
  if(history.some(row=>row.event||row.status||!row.msgid||!row.local_id))throw Error('history is not plain platform messages');
  for(const message of messages)if(!history.some(row=>row.msgid===message.msgid))throw Error('trigger missing from history');
  const id='turn-'+ ++seq;active.set(p.threadId,{id,messages,room:section(text,'source_room').id});
  emit({id:m.id,result:{turn:{id}}});return setTimeout(()=>process_(p.threadId),100);
 }
 if(m.method==='turn/steer'){
  const turn=active.get(p.threadId);
  if(!turn||turn.id!==p.expectedTurnId)return emit({id:m.id,error:{code:-1,message:'no active turn'}});
  turn.messages.push(...section(p.input[0].text,'trigger_messages','requesters'));emit({id:m.id,result:{}});return setTimeout(()=>process_(p.threadId),100);
 }
 if(m.method==='turn/interrupt'){active.delete(p.threadId);return emit({id:m.id,result:{}});}
 if(m.method==='thread/unsubscribe'){threads.delete(p.threadId);return emit({id:m.id,result:{status:'unsubscribed'}});}
 if(m.id)emit({id:m.id,result:{}});
});
