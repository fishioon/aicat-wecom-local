const fs=require('node:fs'),path=require('node:path'),readline=require('node:readline');
const root=path.dirname(process.argv[1]);
const trace=x=>fs.appendFileSync(path.join(root,'codex-trace.jsonl'),JSON.stringify({...x,pid:process.pid})+'\n');
const emit=x=>{if(x.method==='turn/completed')trace(x);process.stdout.write(JSON.stringify(x)+'\n')};
const threads=new Map(),active=new Map();let seq=0,mcpID=100;
const {callTool, roomIDFromInstructions}=require('./codex-protocol.cjs');
const headersByRoom=new Map();
async function tool(name,args,token){
 trace({kind:'mcp_call',name,arguments:args});
 let status=0,payload=null;
 try{
  const headers={...headersByRoom.get(args.target_room_id??args.room_id)};
  if(token)headers.Authorization='Bearer '+token;
  ({status,payload}=await callTool(++mcpID,name,args,headers));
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
 const message=turn.messages.at(-1),content=message.text?.content??'';
 if(content.includes('hold-agent'))return;
 if(message.msgtype==='transfer'){
  const payment=message.transfer;
  const label=payment.status==='pending'?'转账待收款：':'转账状态：已收款，';
  await tool('messages_send',{target_room_id:turn.room,text:label+(payment.amount_fen/100).toFixed(2)+' 元'});
  return finish(thread);
 }
 if(message.msgtype==='redpacket'){
  await tool('messages_send',{target_room_id:turn.room,text:'收到红包消息：'+message.redpacket.wish+'；领取状态未知'});
  return finish(thread);
 }
 if(content==='发一张图'){
  const filename='output/回复-'+message.msgid.split(':').at(-1)+'.png';
  fs.writeFileSync(path.join(threads.get(thread).cwd,filename),Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP2sAAAAASUVORK5CYII=','base64'));
  await tool('messages_send',{target_room_id:turn.room,file:{path:filename}});
  return finish(thread);
 }
 if(content==='存到我的知识库' && message.reply_to){
  const config=threads.get(thread);
  const history=fs.readFileSync(path.join(config.cwd,'context/messages.log'),'utf8').trim().split('\n').map(JSON.parse);
  const source=history.find(row=>row.msgid===message.reply_to);
  const guide=path.resolve(config.cwd,'../../cache/message-format.md');
  if(source?.link?.image_url && !source.link.link_url && config.developerInstructions.includes(guide) && fs.readFileSync(guide,'utf8').includes('image_url')){
   await tool('messages_send',{target_room_id:turn.room,text:'要收藏这张图片，还是发文章链接或正文？'});
   return finish(thread);
  }
 }
 if(content==='收藏引用文章'){
  const cwd=threads.get(thread).cwd;
  const history=fs.readFileSync(path.join(cwd,'context/messages.log'),'utf8').trim().split('\n').map(JSON.parse);
  const article=history.find(row=>row.msgid===message.reply_to);
  await tool('messages_send',{target_room_id:turn.room,text:'自动回复 '+(article?.link?.link_url || '未找到引用')});
  return finish(thread);
 }
 if(content==='看企微 GIF'){
  const cwd=threads.get(thread).cwd;
  const history=fs.readFileSync(path.join(cwd,'context/messages.log'),'utf8').trim().split('\n').map(JSON.parse);
  const image=history.findLast(row=>row.image?.media_id);
  const resolved=await tool('messages_get_media',{room_id:turn.room,media_id:image.image.media_id});
  const original=fs.readFileSync(path.join(cwd,resolved.path));
  if(!/^GIF8[79]a$/.test(original.subarray(0,6).toString('ascii')))throw new Error('expected original GIF');
  await tool('messages_send',{target_room_id:turn.room,text:'已收到 GIF 原件'});
  return finish(thread);
 }
 if(content==='看引用视频' && message.reply_to){
  const cwd=threads.get(thread).cwd;
  const history=fs.readFileSync(path.join(cwd,'context/messages.log'),'utf8').trim().split('\n').map(JSON.parse);
  const video=history.find(row=>row.msgid===message.reply_to);
  if(video?.msgtype!=='video' || !video.video?.media_id)throw new Error('expected quoted video media_id');
  const resolved=await tool('messages_get_media',{room_id:turn.room,media_id:video.video.media_id});
  const original=fs.readFileSync(path.join(cwd,resolved.path));
  if(!original.subarray(4,8).equals(Buffer.from('ftyp')))throw new Error('expected video container bytes');
  await tool('messages_send',{target_room_id:turn.room,text:'已收到引用视频原件'});
  return finish(thread);
 }
 if(content==='改这张表情'){
  const cwd=threads.get(thread).cwd;
  const history=fs.readFileSync(path.join(cwd,'context/messages.log'),'utf8').trim().split('\n').map(JSON.parse);
  const emotion=history.findLast(row=>row.msgtype==='emotion' && row.emotion?.media_id);
  if(!emotion)throw new Error('expected emotion media_id');
  const resolved=await tool('messages_get_media',{room_id:turn.room,media_id:emotion.emotion.media_id});
  const original=fs.readFileSync(path.join(cwd,resolved.path));
  if(!original.subarray(0,8).equals(Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a])))throw new Error('expected PNG emotion bytes');
  await tool('messages_send',{target_room_id:turn.room,text:'已收到表情 PNG 原件'});
  return finish(thread);
 }
 if(content==='看引用外部图' && message.reply_to){
  const cwd=threads.get(thread).cwd;
  const history=fs.readFileSync(path.join(cwd,'context/messages.log'),'utf8').trim().split('\n').map(JSON.parse);
  const image=history.find(row=>row.msgid===message.reply_to);
  if(image?.msgtype!=='image' || !image.image?.media_id)throw new Error('expected quoted external image media_id');
  const resolved=await tool('messages_get_media',{room_id:turn.room,media_id:image.image.media_id});
  const original=fs.readFileSync(path.join(cwd,resolved.path));
  if(!original.subarray(0,3).equals(Buffer.from([0xff,0xd8,0xff])))throw new Error('expected JPEG external image bytes');
  await tool('messages_send',{target_room_id:turn.room,text:'已收到引用外部图片'});
  return finish(thread);
 }
 if(content==='forged-target'){await tool('messages_send',{target_room_id:'not-a-room',text:'forged'});return finish(thread);}
 if(content==='auth-error'){await tool('messages_send',{target_room_id:turn.room,text:'自动回复 '+content},'wrong-token');return finish(thread);}
 await tool('messages_send',{target_room_id:turn.room,text:'自动回复 '+(content||message.msgtype)});
 finish(thread);
}
readline.createInterface({input:process.stdin}).on('line',line=>{
 const m=JSON.parse(line),p=m.params;if(!['turn/start','turn/steer'].includes(m.method))trace(m);
 if(!m.method)return;
 if(m.method==='initialize')return emit({id:m.id,result:{userAgent:'fixture'}});
 if(m.method==='initialized')return;
 if(m.method==='model/list')return emit({id:m.id,result:{data:[{model:'fixture',displayName:'Fixture',isDefault:true}],nextCursor:null}});
 if(['thread/start','thread/resume'].includes(m.method)){
  if(!p.developerInstructions||!p.developerInstructions.includes('context/messages.log'))throw Error('missing message log policy');
  const roomID=roomIDFromInstructions(p.developerInstructions);
  const prefix='mcp_servers.aicat.http_headers.';
  headersByRoom.set(roomID,Object.fromEntries(Object.entries(p.config??{}).filter(([k])=>k.startsWith(prefix)).map(([k,v])=>[k.slice(prefix.length),v])));
  const id=p.threadId||'thread-'+process.pid+'-'+ ++seq;
  threads.set(id, {...p, roomID});
  return emit({id:m.id,result:{thread:{id},model:p.model||'fixture'}});
 }
 if(m.method==='turn/start'){
  const {trigger_messages: messages}=JSON.parse(p.input[0].text);
  const thread=threads.get(p.threadId);
  const history=fs.readFileSync(path.join(thread.cwd,'context/messages.log'),'utf8').trim().split('\n').map(JSON.parse);
  if(history.some(row=>row.status||!row.msgid))throw Error('history is not plain platform messages');
  for(const message of messages)if(!history.some(row=>row.msgid===message.msgid))throw Error('trigger missing from history');
  const id='turn-'+ ++seq;active.set(p.threadId,{id,messages,room:thread.roomID});
  trace({...m,roomID:thread.roomID,turnId:id});
  emit({id:m.id,result:{turn:{id}}});return setTimeout(()=>process_(p.threadId),100);
 }
 if(m.method==='turn/steer'){
  const turn=active.get(p.threadId);
  if(!turn||turn.id!==p.expectedTurnId)return emit({id:m.id,error:{code:-1,message:'no active turn'}});
  turn.messages.push(...JSON.parse(p.input[0].text).trigger_messages);
  trace({...m,roomID:turn.room,turnId:turn.id});
  emit({id:m.id,result:{}});return setTimeout(()=>process_(p.threadId),100);
 }
 if(m.method==='turn/interrupt'){active.delete(p.threadId);return emit({id:m.id,result:{}});}
 if(m.method==='thread/unsubscribe'){threads.delete(p.threadId);return emit({id:m.id,result:{status:'unsubscribed'}});}
 if(m.id)emit({id:m.id,result:{}});
});
