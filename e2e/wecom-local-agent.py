import argparse,base64,importlib.util,json,os,signal,socket,sqlite3,subprocess,threading,time,hashlib,shlex
from pathlib import Path
import presentation_fixture
import message_content_fixture
spec=importlib.util.spec_from_file_location('send_fixture',Path(__file__).with_name('wecom-local-send.py'))
base=importlib.util.module_from_spec(spec);spec.loader.exec_module(base)
fixture=base.fixture

def main():
 p=argparse.ArgumentParser();p.add_argument('--binary',default='bin/aicat-cli-e2e');p.add_argument('--output');p.add_argument('--only-replies',action='store_true');p.add_argument('--only-payments',action='store_true');args=p.parse_args()
 os.umask(0o077)
 root=Path(args.output or ('build/wecom-local-agent-'+time.strftime('%Y%m%d-%H%M%S'))).resolve();root.mkdir(parents=True,exist_ok=False)
 home=root/'home';target=root/'database';home.mkdir();target.mkdir()
 binary=Path(args.binary).resolve();runtime=binary.parent/'channel-host'
 account='9007199254740995';peer='9007199254740997';chat='S:'+account+'_'+peer
 excluded_peer='9007199254740998';excluded_chat='S:'+excluded_peer+'_'+account
 external_peer='9007199254740999';external_chat='S:'+account+'_'+external_peer
 foreign_peer='9007199254741000';foreign_chat='S:'+account+'_'+foreign_peer
 group_chat='R:100';unremarked_peer='9007199254741001';external_remark='ai.externalmember'
 peer_email='privatereply@example.test'
 def write_contacts(remark, excluded_remark='AI.非匹配'):
  presentation_fixture.write(root,target,{chat:'私聊',excluded_chat:'ai.会话标题',external_chat:'外部会话',group_chat:'企微群'},group_remarks={group_chat:'ai.企微群'},
   colleague_remarks={int(peer):remark,int(foreign_peer):'ai.外企备注'},
   external_remarks={int(external_peer):('外部旧备注',external_remark), int(excluded_peer):(excluded_remark,'')},
   employees=(int(peer),int(excluded_peer),int(external_peer)), work_emails={int(peer):[peer_email],int(external_peer):['external@example.test']}, foreign_employees=(int(foreign_peer),),
   extra_names={int(excluded_peer):'ai.普通昵称',int(external_peer):'外部联系人',int(foreign_peer):'外企人员',int(unremarked_peer):'ai.仅昵称'})
 with socket.socket() as listener:listener.bind(('127.0.0.1',0));port=listener.getsockname()[1]
 fake=root/'codex-local-agent.cjs';fake.write_bytes(Path(__file__).with_name('fixtures').joinpath('codex-local-agent.cjs').read_bytes())
 codex=root/'codex';codex.write_text('#!/bin/sh\nexec '+shlex.quote(str(runtime/'bun'))+' '+shlex.quote(str(fake))+' "$@"\n');codex.chmod(0o700)
 script=root/'send-script';script.write_text('#!/usr/bin/python3\nimport hashlib,json,sys\nfrom pathlib import Path\np=Path('+repr(str(root/'submissions.jsonl'))+')\nrequest=json.load(sys.stdin)\nif "filePath" in request:data=Path(request["filePath"]).read_bytes();request["sha256"]=hashlib.sha256(data).hexdigest();request["md5"]=hashlib.md5(data).hexdigest()\nwith p.open("a") as f:f.write(json.dumps(request)+"\\n")\n');script.chmod(0o700)
 fixture.write_config(home,port,target,codex=codex);fixture.write_credentials(home)
 if args.only_payments:
  config=json.loads((home/'aicat.yaml').read_text())
  config['roomDefaults'].pop('automatic')
  (home/'aicat.yaml').write_text(json.dumps(config))
 plain=root/'plain.db';db=sqlite3.connect(plain,check_same_thread=False);lock=threading.RLock()
 db.executescript('PRAGMA page_size=4096;PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE message_table(message_id INTEGER PRIMARY KEY,server_id INTEGER,sequence INTEGER,sender_id INTEGER,conversation_id TEXT,content_type INTEGER,send_time INTEGER,flag INTEGER,content BLOB,client_id TEXT,extra_content BLOB);')
 sequence=0
 def insert(text,room=chat,own=False,age=0,typ=0,sender=None,flush=True,client_id=None,extra=None):
  nonlocal sequence
  sender = account if own else sender or {external_chat:external_peer, foreign_chat:foreign_peer, excluded_chat:excluded_peer}.get(room,peer)
  with lock:
   sequence+=1;id=sequence
   db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?,?,?)',(id,id,id,int(sender),room,typ,int(time.time())-age,83886080,text if isinstance(text,bytes) else base.native_proto(text),client_id,extra))
   if flush:
    db.commit();fixture.publish(plain,target)
   return str(id)
 insert('recent history must not trigger')
 insert('internal control row',room='')
 insert('excluded chat history',room=excluded_chat)
 write_contacts('小虾')
 def lines(file):
  if not file.exists():return []
  data=file.read_text();return [json.loads(x) for x in data[:data.rfind('\n')+1].splitlines()]
 def submissions():return lines(root/'submissions.jsonl')
 def trace():return lines(root/'codex-trace.jsonl')
 def contexts():return [x for f in home.glob('rooms/*/context/messages.log') if f.is_file() for x in lines(f)]
 def guide_for(room_id):
  guide=home/'cache'/'message-format.md'
  instructions=[x['params']['developerInstructions'] for x in trace() if x.get('method') in ('thread/start','thread/resume') and x['params']['cwd']==str(home/'rooms'/room_id)]
  assert instructions and all(str(guide) in text and 'Room prompt:' not in text for text in instructions)
  return guide.read_text()
 def agent_message(id):
  for event in trace():
   if event.get('method') in ('turn/start','turn/steer'):
    payload=json.loads(event['params']['input'][0]['text'])
    for message in payload['trigger_messages']:
     if message['msgid']=='wecom-local:'+id:return message
  raise AssertionError('missing Agent message '+id)
 def turns():return fixture.agent_inputs(trace()[offset:])
 def cursor():
  value=fixture.saved_cursor(home)
  return {'position':value} if value else {}
 def wait(fn,label,seconds=25):
  deadline=time.monotonic()+seconds
  while time.monotonic()<deadline:
   if process is not None and process.poll() is not None:raise AssertionError('aicat exited')
   if errors:raise AssertionError(errors)
   if fn():return
   time.sleep(.1)
  raise AssertionError('timeout: '+label)
 def completed(id,status='completed'):return any(t['message']=='wecom-local:'+id and t['status']==status for t in turns())
 def echoed(text):return [m for m in contexts() if m.get('from')==account and m.get('text',{}).get('content')==text]
 process=None;run=0;done=threading.Event();release_echo=threading.Event();errors=[]
 def writer():
  handled=0
  while not done.wait(.05):
   try:
    rows=submissions()
    for row in rows[handled:]:
     assert row['searchName'] in (peer_email,'ai.externalmember','ai.企微群')
     reply_room={'ai.externalmember':external_chat,'ai.企微群':group_chat}.get(row['searchName'],chat)
     if 'filePath' in row:
      if not (root/'skip-image-echo').exists():
       image_md5=row['md5']
       insert(fixture.media_envelope(1,image_md5),room=reply_room,own=True,typ=14)
     else:
      if 'delayed-echo' in row['text'] and not release_echo.wait(25):raise AssertionError('delayed echo was not released')
      insert(row['text'],room=reply_room,own=True)
     handled+=1
   except Exception as e:errors.append(repr(e));return
 thread=threading.Thread(target=writer);thread.start()
 offset=0
 def start():
  nonlocal process,run,offset
  offset=len(trace())
  run+=1
  with (root/('serve-'+str(run)+'.log')).open('w') as log:
   process=subprocess.Popen([str(binary),'serve','--home',str(home)],stdout=log,stderr=subprocess.STDOUT,start_new_session=True,env={**os.environ,**fixture.fixture_env(root,target),'AICAT_E2E_WECOM_SEND_SCRIPT':str(script)})
  wait(lambda:'aicat ready at' in (root/('serve-'+str(run)+'.log')).read_text(),'app ready')
  wait(lambda:int(cursor().get('position',-1))==sequence,'import caught up')
 def stop():
  nonlocal process
  if process:
   process.send_signal(signal.SIGTERM);code=process.wait(timeout=20);process=None;assert code==0
 def settled():
  wait(lambda:len([r for r in submissions()])==sum(1 for m in contexts() if m.get('from')==account and m.get('text',{}).get('content','').startswith('自动回复 ')) and int(cursor()['position'])==sequence,'reply echoes settled');time.sleep(.6)
 def own_trigger(text):
  before=len(turns());sent=len(submissions());id=insert(text,own=True)
  wait(lambda:completed(id),'self trigger '+text);wait(lambda:len(echoed('自动回复 '+text))==1,'self reply echo');settled()
  return id,before,sent
 report={'passed':False,'checks':[],'binarySHA256':hashlib.sha256(binary.read_bytes()).hexdigest(),'command':['python3',__file__,'--binary',str(binary),'--output',str(root)],'coverage':'Whole chain: plugin reads real encrypted DB/WAL and submits to aicat Room, Room triggers chat/self rules, Codex app-server protocol fixture calls authenticated aicat HTTP MCP messages_send, plugin send script boundary fixture, and outgoing DB echo returns to the Room. No native UI or real messages.'}
 def check(name,condition=True):assert condition,name;report['checks'].append(name);print('PASS',name,flush=True)
 try:
  start()
  check('no Room is created before the first message',not fixture.http_json(port,'/api/rooms'))
  write_contacts('小虾新备注')
  check('first activation starts at the latest database row without importing history or starting Agent',not contexts() and not turns() and not trace())
  if args.only_payments:
   report['command'].append('--only-payments')
   from payment_fixture import transfer, redpacket
   def payment_settled():
    wait(lambda:int(cursor()['position'])==sequence and all(echoed(row['text']) for row in submissions()),'payment echoes settled');time.sleep(.6)
   for typ,payload,kind,body,reply in [
    (588,transfer(1,2000),'transfer',{'amount_fen':2000,'status':'pending'},'转账待收款：20.00 元'),
    (589,transfer(2,2000),'transfer',{'amount_fen':2000,'status':'received'},'转账状态：已收款，20.00 元'),
    (26,redpacket(),'redpacket',{'wish':'恭喜发财，大吉大利'},'收到红包消息：恭喜发财，大吉大利；领取状态未知'),
   ]:
    mid=insert(payload,typ=typ)
    wait(lambda:completed(mid) and echoed(reply),'payment reaches Agent and MCP reply')
    stored=next(m for m in contexts() if m['msgid']=='wecom-local:'+mid);incoming=agent_message(mid)
    check(kind+' '+str(typ)+' keeps verified fields through encrypted DB, Room and Agent',stored['msgtype']==kind and incoming['msgtype']==kind and stored[kind]==body and incoming[kind]==body and 'text' not in stored and 'text' not in incoming)
    payment_settled()
   check('new admitted direct Room processes payment without manually enabling automation',fixture.room_of(port,chat)['settings']['automatic'])
   payments=guide_for(fixture.room_of(port,chat)['id'])
   check('shared message reference describes receipt states and amounts',all(term in payments for term in ('transfer.status','pending','received','amount_fen','redpacket.totalamount')))
   count=len(turns());sent=len(submissions());own=insert(transfer(2,2000),typ=589,own=True)
   wait(lambda:any(m['msgid']=='wecom-local:'+own for m in contexts()),'own receipt persisted');payment_settled()
   check('own collection receipt is preserved without triggering a reply loop',len(turns())==count and len(submissions())==sent and next(m for m in contexts() if m['msgid']=='wecom-local:'+own)['transfer']['status']=='received')
   for typ,payload in [(588,transfer(2,2000)),(589,transfer(1,2000)),(588,transfer(1,2000)[:-1]),(26,base.native_proto('红包'))]:
    mid=insert(payload,typ=typ,own=True);wait(lambda:any(m['msgid']=='wecom-local:'+mid for m in contexts()),'unknown payment shape persisted')
    stored=next(m for m in contexts() if m['msgid']=='wecom-local:'+mid)
    check('unverified payment shape remains unknown '+str(mid),stored['msgtype']=='unknown' and 'transfer' not in stored and 'redpacket' not in stored and 'text' not in stored)
   check('payment replies use authenticated MCP and one channel send each',len(submissions())==3 and len([x for x in trace() if x.get('kind')=='mcp_result' and x.get('name')=='messages_send' and x.get('ok')])==3)
   report['passed']=True
   return
  insert('message before automation');wait(lambda:fixture.room_of(port,chat),'Room created')
  time.sleep(.3);check('new messages reach the Room but do not start Agent before the Room enables automation',len(contexts())==1 and not turns() and not trace())
  room_id=fixture.configure_room(port,chat,automatic=True)
  check('the host default Room trigger applies when the package declares no Room template',all(fixture.room_of(port,chat)['settings']['trigger'].get(k)==v for k,v in fixture.trigger(chat=True).items()))
  if args.only_replies:
   def quote(client):
    raw=client.encode()
    fields=bytes([18,len(raw)])+raw+b'\x52\x06@other'
    return b'\xd2\x3e'+bytes([len(fields)])+fields
   url='https://article.fixture.invalid/original'
   card=('<msg><appmsg><title>原文章</title><url>'+url+'</url></appmsg></msg>').encode()
   parent=insert(card,typ=20,own=True,client_id='direct-parent')
   insert('other conversation',room=group_chat,own=True,client_id='direct-parent')
   insert('not the parent',own=True,client_id='newer-text')
   wait(lambda:int(cursor()['position'])==sequence,'article and decoy in history')
   request=insert('收藏引用文章',extra=quote('direct-parent'))
   wait(lambda:completed(request),'quoted article turn')
   incoming=agent_message(request)
   check('the inbound quote keeps its text and identifies the unique earlier article in this Room',incoming.get('reply_to')=='wecom-local:'+parent and incoming['text']['content']=='收藏引用文章' and not incoming.get('mention_ids'))
   wait(lambda:echoed('自动回复 '+url),'Agent looks up the original article by reply_to and replies with its URL')
   check('the observed outgoing message uses the URL from the referenced card')
   def wire(number, payload):
    def varint(n):
     value=bytearray()
     while n>=128:
      value.append((n&127)|128);n >>= 7
     value.append(n);return bytes(value)
    return varint(number*8+2)+varint(len(payload))+payload
   def wire_varint(number, value):
    def varint(n):
     out=bytearray()
     while n>=128:
      out.append((n&127)|128);n >>= 7
     out.append(n);return bytes(out)
    return varint(number*8)+varint(value)
   source_url='https://mp.weixin.qq.com/s?__biz=fixture&mid=1&sn=fixture%2B'
   preview='https://mmbiz.qpic.cn/sz_mmbiz_jpg/'+('p'*120)+'/0?wx_fmt=jpeg'
   heading=wire(3,'分享的原文标题'.encode())
   thumb=wire(7,wire(1,preview.encode()))
   article_link=wire(1,source_url.encode())
   def card_fields(label,payload,typ=13):
    record=insert(payload,typ=typ,own=True,client_id=label)
    wait(lambda:any(m['msgid']=='wecom-local:'+record for m in contexts()),label)
    return next(m for m in contexts() if m['msgid']=='wecom-local:'+record)
   forwarded=card_fields('native-article',article_link+heading+thumb)
   external_url='https://x.com/fixture/status/1/photo/1?s=12'
   external_desc='测试外部摘要第一行\n\n测试外部摘要第二行'
   external_card=card_fields('native-external-link',wire(1,external_url.encode())+wire(2,preview.encode())+wire(3,b'')+wire(4,external_desc.encode()))
   feed_url='https://channels.weixin.qq.com/finder-preview/pages/feed?eid=export%2Ffixture123&token=0'
   feed=card_fields('native-channels',wire(1,feed_url.encode())+wire(2,preview.encode())+wire(3,'[视频号]测试视频\n完整说明'.encode())+wire(4,'测试作者'.encode()))
   request=insert('帮我总结下这个视频讲的技术')
   wait(lambda:completed(request),'video summary follow-up reaches the Agent')
   guide=guide_for(room_id)
   check('video follow-up references the shared media guide',agent_message(request)['text']['content']=='帮我总结下这个视频讲的技术' and all(term in guide for term in ('sphfeed.media_id','messages_get_media')))
   weapp_card=card_fields('native-weapp',wire(107,wire(1,b'gh_fixture@app')+wire(7,'测试小程序卡片'.encode())+wire(8,'测试小程序说明'.encode())+wire(10,'企业微盘'.encode())),typ=78)
   shop_url='https://channels.weixin.qq.com/shop?productId=1'
   shop_card=card_fields('native-shop',wire(8,preview.encode())+wire(9,'测试课程'.encode())+wire(13,'测试店铺'.encode())+wire(50,wire(2,shop_url.encode())),typ=597)
   wedrive_url='https://drive.weixin.qq.com/s?k=fixture'
   wedrive_card=card_fields('native-wedrive',wire(2,'演示.mp4'.encode())+wire(34,wire(2,wire(1,wedrive_url.encode())+wire(2,preview.encode())+wire(3,'演示.mp4'.encode())+wire(4,b'7 MB'))),typ=221)
   mixed_md5='7e893afe11d2797faf2284bfb245aed8'
   mixed_img=wire(1,wire_varint(5,14)+wire(103,wire_varint(4,12345)+wire(10,mixed_md5.encode())))
   mixed_txt=wire(1,wire_varint(5,2)+wire(101,base.native_proto('看看这个图片')))
   mixed_card=card_fields('native-mixed',mixed_img+mixed_txt,typ=123)
   record_item=wire(1,wire_varint(2,1788573901)+wire_varint(5,2)+wire(6,'测试成员'.encode())+wire(101,base.native_proto('转发文本内容')))
   record_card=card_fields('native-chatrecord',record_item+wire(2,b'Group Chat History'),typ=4)
   news_url='https://work.weixin.qq.com/nl/act/p/fixture'
   news_card=card_fields('native-news',wire(1,wire(1,'版本更新'.encode())+wire(2,preview.encode())+wire(3,'新功能说明'.encode())+wire(5,news_url.encode())),typ=31)
   live_url='https://open.work.weixin.qq.com/live_subscribe?roomid=1'
   live_card=card_fields('native-live',wire(4,wire(1,'功能讲解'.encode())+wire(2,'联合发布'.encode())+wire(3,preview.encode())+wire(4,live_url.encode())),typ=676)
   stats_json=json.dumps({'header':{'title':'联系客户统计 12.2'},'content':{'title':'总客户18位，新增客户1位，收款0元'},'info_list':[{'title':'高意向客户','sub_title':'2'}],'button':{'interaction':{'url':news_url}}},ensure_ascii=False).encode()
   stats_card=card_fields('native-stats',wire(1,'联系客户统计 12.2'.encode())+wire(2,stats_json),typ=573)
   collect_card=card_fields('native-collect',wire_varint(3,100)+wire(6,'今日我收款2笔，共2.00元'.encode())+wire(14,'收款通知：你已收款1.00元'.encode())+wire(16,'收款单'.encode()),typ=539)
   mail_notice=card_fields('native-mail-notice',wire(1,b'noreply@example.invalid')+wire(3,'账户验证'.encode())+wire(4,'请验证邮箱'.encode())+wire(9,b'user@example.invalid'),typ=10)
   refund_notice=card_fields('native-refund',wire(1,'已成功退款'.encode())+wire_varint(4,28800),typ=547)
   perm_notice=card_fields('native-perm',wire(1,'管理员已配置权限'.encode())+wire(2,'可使用客户群工具'.encode()),typ=111)
   feed_id=feed['mixed']['item'][0]['sphfeed']['media_id']
   feed_ref=json.loads(base64.urlsafe_b64decode(feed_id+'==='))
   check('Channels media reference identifies the original conversation and message',
         feed_ref['roomid']==chat and feed_ref['msgid']==feed['msgid'].split(':')[1] and 'key' not in feed_ref)
   check('Channels card keeps its author, description and preview link in distinct typed items',
         feed['msgtype']=='mixed' and feed['mixed']['item']==[
          {'msgtype':'sphfeed','sphfeed':{'media_id':feed_id,'sph_name':'测试作者','feed_desc':'[视频号]测试视频\n完整说明'}},
          {'msgtype':'link','link':{'title':'测试视频','description':'[视频号]测试视频\n完整说明','link_url':feed_url,'image_url':preview}}]
         and 'sphfeed' not in feed and 'link' not in feed)
   channels=fixture.mcp_call(home,port,'messages_get_media',{'room_id':room_id,'media_id':feed['mixed']['item'][0]['sphfeed']['media_id']})
   check('Channels without a signed-in profile fails without caching partial data',channels.get('isError') and 'MEDIA_UNAVAILABLE' in channels['text'] and not list((home/'rooms'/room_id/'attachments').glob('.media-*')))
   check('native forwarded link exposes its exact original URL and title without synthetic text',forwarded['msgtype']=='link' and forwarded['link']=={'title':'分享的原文标题','link_url':source_url,'image_url':preview} and 'text' not in forwarded and 'media_status' not in forwarded)
   check('native external link with field 2 cover exposes its exact original URL and multiline description',external_card['msgtype']=='link' and external_card['link']=={'description':external_desc,'link_url':external_url,'image_url':preview} and 'text' not in external_card and 'media_status' not in external_card)
   check('weapp card exposes official weapp fields without synthetic text',weapp_card['msgtype']=='weapp' and weapp_card['weapp']=={'title':'测试小程序卡片','description':'测试小程序说明','username':'gh_fixture@app','displayname':'企业微盘'} and 'text' not in weapp_card and 'media_status' not in weapp_card)
   check('shop card and wedrive card expose link fields without synthetic text',shop_card['msgtype']=='link' and shop_card['link']=={'title':'测试课程','description':'测试店铺','link_url':shop_url,'image_url':preview} and wedrive_card['msgtype']=='link' and wedrive_card['link']=={'title':'演示.mp4','description':'7 MB','link_url':wedrive_url,'image_url':preview} and 'text' not in shop_card and 'text' not in wedrive_card)
   image,text=mixed_card['mixed']['item']
   check('mixed message exposes ordered image and text items without top-level text',
         mixed_card['msgtype']=='mixed' and image['msgtype']=='image' and image['image']['filesize']==12345
         and set(image['image'])=={'filesize','media_id'} and image['image']['media_id']
         and text=={'msgtype':'text','text':{'content':'看看这个图片'}} and 'text' not in mixed_card)
   check('chatrecord exposes title and nested text item without top-level text',record_card['msgtype']=='chatrecord' and record_card['chatrecord']=={'title':'Group Chat History','item':[{'msgtype':'text','msgtime':1788573901000,'text':{'content':'转发文本内容'}}]} and 'text' not in record_card)
   check('official news and live pushes expose news.item without top-level text',news_card['msgtype']=='news' and news_card['news']=={'item':[{'title':'版本更新','description':'新功能说明','url':news_url,'picurl':preview}]} and live_card['msgtype']=='news' and live_card['news']=={'item':[{'title':'功能讲解','description':'联合发布','url':live_url,'picurl':preview}]} and 'text' not in news_card and 'text' not in live_card)
   check('system notifications expose structured info without synthetic text',stats_card['msgtype']=='system' and stats_card['system']=={'title':'联系客户统计 12.2','description':'总客户18位，新增客户1位，收款0元','item':[{'title':'高意向客户','value':'2'}],'url':news_url} and collect_card['msgtype']=='system' and collect_card['system']=={'title':'收款通知：你已收款1.00元','description':'今日我收款2笔，共2.00元','amount_fen':100,'source':'收款单'} and mail_notice['msgtype']=='system' and mail_notice['system']=={'title':'账户验证','description':'请验证邮箱','from':'noreply@example.invalid','to':'user@example.invalid'} and refund_notice['msgtype']=='system' and refund_notice['system']=={'title':'已成功退款','amount_fen':28800} and perm_notice['msgtype']=='system' and perm_notice['system']=={'title':'管理员已配置权限','description':'可使用客户群工具'} and all('text' not in row and 'media_status' not in row for row in (stats_card,collect_card,mail_notice,refund_notice,perm_notice)))
   def restart():
    stop();start()
    card_fields('after-restart',base.native_proto('resumed'),typ=2)
   message_content_fixture.verify(card_fields, insert, wait, completed, agent_message, check, wire, wire_varint, base.native_proto, fixture.mcp_call, home, port, room_id, root, fixture.media_envelope, restart)
   request=insert('收藏引用文章',extra=quote('native-article'))
   wait(lambda:completed(request) and echoed('自动回复 '+source_url),'Agent follows reply_to to the native article URL')
   request=insert('收藏引用文章',extra=quote('native-external-link'))
   wait(lambda:completed(request) and echoed('自动回复 '+external_url),'Agent follows reply_to to the native external link URL')
   for label,payload in [('preview only',heading+thumb),('preview as target',wire(1,preview.encode())+heading),('ambiguous target',article_link+wire(1,b'https://example.org/other')+thumb),('invalid target',wire(1,b'javascript:alert(1)')+thumb)]:
    partial=card_fields(label,payload)
    check(label+' preserves an explicit URL and never invents an article link',partial['msgtype']=='link' and partial['link'].get('link_url','')==(preview if label=='preview as target' else '') and partial['link']['image_url']==preview and 'text' not in partial and 'media_status' not in partial)
   request=insert('存到我的知识库',extra=quote('preview only'))
   wait(lambda:completed(request) and echoed('要收藏这张图片，还是发文章链接或正文？'),'preview clarification reaches the outgoing channel')
   check('Room inherits no WeCom prompt and uses the shared link fields',not fixture.room_of(port,chat)['settings'].get('prompt') and all(term in guide_for(room_id) for term in ('link_url','image_url')))
   insert('outside',room=group_chat,own=True,client_id='outside')
   insert('dupe one',own=True,client_id='dupe')
   insert('dupe two',own=True,client_id='dupe')
   for label,extra in [('ordinary',None),('duplicate',quote('dupe')),('other room',quote('outside')),('malformed',quote('dupe')[:-1]),('future',quote('future'))]:
    current=insert(label,extra=extra,own=True,flush=label!='future')
    if label=='future':insert('later',own=True,client_id='future')
    wait(lambda:any(m['msgid']=='wecom-local:'+current for m in contexts()),label)
    row=next(m for m in contexts() if m['msgid']=='wecom-local:'+current)
    check(label+' preserves plain text without a guessed parent',row['text']['content']==label and 'reply_to' not in row)
   report['passed']=True
   return
  own=insert('#ai own text while self is off',own=True)
  insert('old incoming',age=700)
  skipped=insert('unremarked external contact direct message',room=excluded_chat,sender=excluded_peer)
  foreign=insert('other company with native userid',room=foreign_chat)
  external=insert('external Room uses raw external remark',room=external_chat)
  insert('internal control row after startup',room='')
  wait(lambda:int(cursor()['position'])==sequence,'synced direct rooms');time.sleep(.5)
  check('an external contact without lower-case ai. remark syncs into a Room without sender_identity',
        fixture.room_of(port,excluded_chat) and any(m.get('msgid')=='wecom-local:'+skipped and 'sender_identity' not in m for m in contexts()))
  check('a contact from a different company syncs into a Room without sender_identity',
        fixture.room_of(port,foreign_chat) and any(m.get('msgid')=='wecom-local:'+foreign and 'sender_identity' not in m for m in contexts()))
  check('external contact Room uses its raw relation remark', fixture.room_of(port,external_chat)['room']['name']=='ai.externalmember' and any(m.get('msgid')=='wecom-local:'+external for m in contexts()))
  external_row=next(m for m in contexts() if m['msgid']=='wecom-local:'+external)
  check('server-written external remark supplies its member identity under the receiving company', external_row['sender_identity']=={'authority':str(presentation_fixture.CORP),'subject':'externalmember'})
  write_contacts('小虾新备注','ai.刚加入')
  admitted=insert('only future messages after a remark change',room=excluded_chat,sender=excluded_peer)
  wait(lambda:any(m.get('msgid')=='wecom-local:'+admitted for m in contexts()) and int(cursor()['position'])==sequence,'remark updated Room')
  admitted_row=next(m for m in contexts() if m['msgid']=='wecom-local:'+admitted)
  check('adding an ai. remark supplies sender_identity on later messages while keeping prior history',
        [m['msgid'] for m in contexts() if m['roomid']==excluded_chat]==['wecom-local:'+skipped,'wecom-local:'+admitted]
        and admitted_row.get('sender_identity')=={'authority':str(presentation_fixture.CORP),'subject':'刚加入'})
  check('external contacts supply their Room name',fixture.room_of(port,excluded_chat)['room']['name']=='AI.非匹配')
  remark_db=target/'user.db'
  unreadable=target/'remarks-invalid'
  unreadable.write_bytes(b'broken fixture database')
  unreadable.replace(remark_db)
  held_cursor=cursor()['position']
  pending=insert('read error keeps its cursor',room=excluded_chat)
  wait(lambda:any(event.get('phase')=='error' for event in fixture.runtime_events(root/('serve-'+str(run)+'.log'),'message channel status')),'remark read error')
  check('unreadable remark database pauses delivery with the cursor intact', cursor()['position']==held_cursor and all(m.get('msgid')!='wecom-local:'+pending for m in contexts()))
  write_contacts('小虾新备注','ai.刚加入')
  wait(lambda:any(m.get('msgid')=='wecom-local:'+pending for m in contexts()),'remark reading recovers')
  own_row=next(m for m in contexts() if m.get('msgid')=='wecom-local:'+own)
  check('own messages never carry a private sender identity', all('sender_identity' not in m for m in contexts() if m.get('from')==account))
  check('own messages identify the bound account',own_row['from']==account)
  check('own messages with self disabled, stale and non-automatic Room messages never trigger Agent',not turns() and not submissions())
  first=insert('auto-one');wait(lambda:completed(first),'automatic MCP reply')
  check('employee identity reaches model input unchanged', agent_message(first)['sender_identity']=={'authority':str(presentation_fixture.CORP),'subject':'employee-'+peer})
  wait(lambda:len(echoed('自动回复 auto-one'))==1,'own reply read');settled()
  call=next(x for x in trace() if x.get('kind')=='mcp_result' and x['name']=='messages_send')
  check('whole chain: plugin message reaches Room, chat trigger starts Agent, Agent calls aicat MCP messages_send and the script receives the employee mailbox',submissions()==[{'searchName':peer_email,'text':'自动回复 auto-one'}] and call['ok'] and call['result']['status']=='sent')
  check('the mailbox is private to the search script, while Room and Agent use the remark and native identity',
        peer_email not in json.dumps([fixture.room_of(port,chat),trace(),contexts()]) and peer_email not in (home/'logs/aicat.log').read_text())
  sent=fixture.runtime_events(home/'logs/aicat.log','room message sent')
  check('Agent send is recorded in the runtime log with the Room',any(e['room_id']==room_id and e['status']=='sent' for e in sent))
  check('the Agent reply returns to the Room only as a self DB echo and does not trigger again',len(turns())==1 and len(submissions())==1 and all(m.get('msgid') for m in contexts()))
  check('Room profile resolves the message sender',any(u['id']==agent_message(first)['from'] and u.get('remark')=='小虾新备注' for u in fixture.room_of(port,chat)['room']['members']))
  held=insert('hold-agent');wait(lambda:completed(held,'running'),'active turn before steer')
  follow=insert('release-agent');wait(lambda:completed(held) and completed(follow),'steered messages');settled()
  check('active Room uses existing turn/steer with full trigger messages',any(x.get('method')=='turn/steer' and 'release-agent' in json.dumps(x,ensure_ascii=False) for x in trace()) and len(submissions())==2)
  failed=insert('auth-error');wait(lambda:completed(failed),'MCP rejection')
  check('Agent reply really traverses MCP authentication; rejected calls do not execute the sender',len(submissions())==2 and any(x.get('kind')=='mcp_result' and x['status']==401 for x in trace()))
  recovered=insert('auth-recovered');wait(lambda:completed(recovered),'MCP recovered');settled()
  check('new messages continue after a rejected reply without replaying it',len(submissions())==3)
  mark=len(trace());forged=insert('forged-target');wait(lambda:completed(forged),'forged target');time.sleep(.3)
  check('messages_send to an unknown Room is rejected without reaching the sender',len(submissions())==3 and [x['ok'] for x in trace()[mark:] if x.get('kind')=='mcp_result']==[False] and any(x.get('kind')=='mcp_call' and x['arguments']['target_room_id']=='not-a-room' for x in trace()[mark:]))
  before=len(turns());delayed=insert('delayed-echo');began=time.monotonic();wait(lambda:completed(delayed),'script completion before database echo',seconds=10)
  report['taskCompletionBeforeEchoMs']=round((time.monotonic()-began)*1000,2)
  check('Agent turn completes from the MCP receipt while its self DB echo is withheld, and the send is absent from messages.log',not echoed('自动回复 delayed-echo') and len(turns())==before+1)
  release_echo.set();wait(lambda:echoed('自动回复 delayed-echo'),'later self echo');settled()
  check('later database echo enters Room exactly once as self and never reruns the completed task',len(echoed('自动回复 delayed-echo'))==1 and len(turns())==before+1)
  fixture.configure_room(port,chat,trigger=fixture.trigger(chat=True,self_pattern='^#ai '))
  before=len(turns());sent_before=len(submissions())
  plain_own=insert('plain own text',own=True);wait(lambda:int(cursor()['position'])==sequence,'plain own');time.sleep(.6)
  check('with self enabled, own messages that do not match the self pattern do not trigger',len(turns())==before and len(submissions())==sent_before)
  peer_cmd=insert('#ai from peer is only chat');wait(lambda:completed(peer_cmd),'peer chat');settled()
  check('a matching direct message from the peer receives a single reply',len(submissions())==sent_before+1 and submissions()[-1]['text']=='自动回复 #ai from peer is only chat')
  id,before,sent_before=own_trigger('#ai own command')
  check('own message matching the self pattern triggers Agent',submissions()[-1]=={'searchName':peer_email,'text':'自动回复 #ai own command'})
  check('the echoed Agent reply does not match the self pattern and does not retrigger',len(turns())==before+1 and len(submissions())==sent_before+1)
  fixture.configure_room(port,chat,trigger=fixture.trigger(chat=True))
  before=len(turns());off=insert('#ai own command after disabling',own=True);wait(lambda:int(cursor()['position'])==sequence,'self off');time.sleep(.6)
  check('disabling the self rule stops own messages from triggering',len(turns())==before)
  count=len(submissions());stop();start();time.sleep(.5)
  check('restart does not replay inputs or repeat replies',not turns() and len(submissions())==count)
  held=insert('hold-agent-crash');wait(lambda:completed(held,'running'),'held turn')
  count=len(submissions());pids={r['pid'] for r in trace()}
  os.killpg(process.pid,signal.SIGKILL);process.wait(timeout=10);process=None
  for pid in pids:
   try:os.killpg(pid,signal.SIGKILL)
   except (ProcessLookupError,PermissionError):pass
  start();time.sleep(.3)
  check('restart discards interrupted turns without another reply',not turns() and len(submissions())==count)
  final=insert('after-crash');wait(lambda:completed(final),'post-crash turn');settled()
  check('the resumed Room processes a new message after crash without replaying history',len(submissions())==count+1)
  media=insert('media',typ=29);wait(lambda:completed(media),'media turn');settled()
  check('non-text messages trigger through the chat rule like text messages',len(submissions())==count+2)

  aicat_log=(home/'logs/aicat.log').read_text()
  check('runtime logs contain info and error independently of message history','level=INFO' in aicat_log and base.fixture.BASE64_KEY not in aicat_log)
  assert not errors,errors
  fixture.configure_room(port,external_chat,automatic=True)
  question=insert('external-auto',room=external_chat);wait(lambda:completed(question),'external contact automatic reply');settled()
  check('both the same-company employee without an ai remark and the external contact with an ai remark receive replies through MCP',submissions()[-1]=={'searchName':'ai.externalmember','text':'自动回复 external-auto'})
  check('external sender keeps its native ID',agent_message(question)['from']==external_peer)
  insert('group ready',room=group_chat);wait(lambda:fixture.room_of(port,group_chat),'group Room created')
  fixture.configure_room(port,group_chat,automatic=True,trigger=fixture.trigger(regex='^group-remark'))
  group_external=insert('group-remark external',room=group_chat,sender=external_peer);wait(lambda:completed(group_external),'group external sender');settled()
  group_employee=insert('group-remark employee',room=group_chat,sender=peer);wait(lambda:completed(group_employee),'group employee sender');settled()
  group_unremarked=insert('group-remark unremarked',room=group_chat,sender=unremarked_peer);wait(lambda:completed(group_unremarked),'group unremarked sender');settled()
  check('group inputs identify each sender',agent_message(group_external)['from']==external_peer and agent_message(group_unremarked)['from']==unremarked_peer)
  check('group messages carry verified sender_identity for company employees and ai.-remarked externals only',
        agent_message(group_external)['sender_identity']=={'authority':str(presentation_fixture.CORP),'subject':'externalmember'}
        and agent_message(group_employee)['sender_identity']=={'authority':str(presentation_fixture.CORP),'subject':'employee-'+peer}
        and 'sender_identity' not in agent_message(group_unremarked))
  mark=len(trace())
  second_log=home/'rooms'/fixture.room_of(port,external_chat)['id']/'context/messages.log'
  kept=second_log.with_suffix('.kept')
  second_log.rename(kept);second_log.mkdir()
  first_part=insert('batch request',flush=False)
  other=insert('other Room request',room=external_chat,flush=False)
  context_only=insert('own context only',own=True,flush=False)
  last_part=insert('batch hold-agent',flush=False)
  ignored_batch=insert('unmatched group text',room=group_chat)
  wait(lambda:completed(last_part,'running') and any(m['msgid']=='wecom-local:'+ignored_batch for m in contexts()),'healthy Rooms complete publish')
  assert int(cursor()['position'])<int(ignored_batch)
  second_log.rmdir();kept.rename(second_log)
  def batch_inputs():
   return [[m['msgid'].removeprefix('wecom-local:') for m in json.loads(e['params']['input'][0]['text'])['trigger_messages']]
           for e in trace()[mark:] if e.get('method') in ('turn/start','turn/steer')]
  wait(lambda:completed(other) and int(cursor()['position'])>=int(ignored_batch),'retry failed Room before advancing cursor')
  check('a storage retry only repeats the failed Room',
        batch_inputs()==[[first_part,last_part],[other]] and
        all(sum(m['msgid']=='wecom-local:'+i for m in contexts())==1 for i in [first_part,context_only,last_part,ignored_batch,other]))
  next_other=insert('next Room request',room=external_chat)
  wait(lambda:completed(next_other),'next message reaches the restored Room')
  check('subsequent messages reach the restored Room once',batch_inputs()==[[first_part,last_part],[other],[next_other]])
  follow_one=insert('batch followup',flush=False)
  follow_two=insert('release batch')
  wait(lambda:completed(follow_two) and completed(first_part),'next batch steered into active turn')
  check('the next publish is a separate ordered input to the active Room',batch_inputs()[-1]==[follow_one,follow_two] and len(batch_inputs())==4)
  before=len(submissions());mark=len(trace())
  image=insert('发一张图');wait(lambda:completed(image),'Agent image send')
  wait(lambda:any(row.get('from')==account and row['msgtype']=='image' for row in contexts()),'own image echo')
  receipt=next(r['result'] for r in trace()[mark:] if r.get('kind')=='mcp_result' and r['name']=='messages_send')
  submission=submissions()[-1]
  expected=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP2sAAAAASUVORK5CYII=')
  check('Agent sends one Room image with the correct bytes and confirms its outgoing database row',
        len(submissions())==before+1 and submission['searchName']==peer_email and submission['sha256']==hashlib.sha256(expected).hexdigest()
        and receipt['status']=='sent' and any(m['msgid']==receipt['msgid'] and m['msgtype']=='image' for m in contexts())
        and Path(submission['filePath'])==home/'rooms'/room_id/'output'/('回复-'+image+'.png') and Path(submission['filePath']).read_bytes()==expected)
  (root/'skip-image-echo').touch()
  before=len(submissions());mark=len(trace())
  unconfirmed=insert('发一张图');wait(lambda:completed(unconfirmed),'image without a database echo')
  failed_receipt=next(r['result'] for r in trace()[mark:] if r.get('kind')=='mcp_result' and r['name']=='messages_send')
  check('A missing outgoing image row remains unknown without resubmission',
        failed_receipt['status']=='unknown' and len(submissions())==before+1 and Path(submissions()[-1]['filePath']).is_file()
        and submissions()[-1]['filePath']!=submission['filePath'] and Path(submission['filePath']).read_bytes()==expected)
  gif_bytes=base64.b64decode('R0lGODlhBAADAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACAAAACwAAAAABAADAID/AAAAAP8CA4SPVgAh+QQADAAAACwAAAAABAADAID/AAAAAP8CA4yPVgA7')
  gif_hash=hashlib.md5(gif_bytes).hexdigest()
  cached_gif=root/'image-cache'/time.strftime('%Y-%m')/(gif_hash+'_HD')/'group-animation'
  cached_gif.parent.mkdir(parents=True)
  cached_gif.write_bytes(gif_bytes)
  gif_id=insert(fixture.media_envelope(1,gif_hash),typ=14)
  wait(lambda:any(m.get('msgid')=='wecom-local:'+gif_id for m in contexts()),'GIF in Room history')
  question=insert('看企微 GIF')
  wait(lambda:completed(question) and echoed('已收到 GIF 原件'),'Agent reads GIF and replies')
  gif_result=next(r['result'] for r in trace() if r.get('kind')=='mcp_result' and r['name']=='messages_get_media')
  check('Agent reads a WeCom GIF through MCP and explicitly replies through the channel',
        gif_result['filename']=='group-animation.gif' and 'frames' not in gif_result
        and (home/'rooms'/room_id/gif_result['path']).read_bytes()==gif_bytes)
  video_bytes=b'\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  quoted-video'
  video_md5='274d32f6dc926269df35c1a44fd9e588'
  video_month=time.strftime('%Y-%m')
  cached_video=root/'Videos'/video_month/video_md5/(video_md5+'.mov')
  cached_video.parent.mkdir(parents=True,exist_ok=True)
  cached_video.write_bytes(video_bytes)
  def pb_v(n):
   out=bytearray()
   while n>=128:out.append((n&127)|128);n>>=7
   out.append(n);return bytes(out)
  def pb_b(num,data):return pb_v(num*8+2)+pb_v(len(data))+data
  video_payload=pb_b(1,b'https://imunion.weixin.qq.com/cgi-bin/mmae-bin/tpdownloadmedia?param=quoted')+pb_v(3*8)+pb_v(len(video_bytes))+pb_v(4*8)+pb_v(40)+pb_b(9,video_md5.encode())
  video_id=insert(video_payload,typ=103,client_id='video-quote-parent')
  wait(lambda:any(m.get('msgid')=='wecom-local:'+video_id for m in contexts()),'video in Room history')
  video_mark=len(trace())
  video_quote=insert('看引用视频',extra=pb_b(1002,pb_b(2,b'video-quote-parent')))
  wait(lambda:completed(video_quote) and echoed('已收到引用视频原件'),'Agent reads quoted video and replies')
  video_result=next(r['result'] for r in trace()[video_mark:] if r.get('kind')=='mcp_result' and r['name']=='messages_get_media')
  check('Agent follows reply_to to a quoted chat video, pulls the cached video through MCP and replies through the channel',
        video_result['filename']==video_md5+'.mov'
        and (home/'rooms'/room_id/video_result['path']).read_bytes()==video_bytes)
  emotion_bytes=expected
  emotion_md5=hashlib.md5(emotion_bytes).hexdigest()
  emotion_url='https://wework.qpic.cn/wwpic3az/agent_emotion_sample/0'
  cached_emotion=root/'Emotions'/video_month/emotion_md5/(emotion_md5+'.gif')
  cached_emotion.parent.mkdir(parents=True,exist_ok=True)
  cached_emotion.write_bytes(emotion_bytes)
  emotion_payload=(
   pb_b(1,emotion_url.encode())
   +pb_v(2*8)+pb_v(1)
   +pb_v(4*8)+pb_v(len(emotion_bytes))
   +pb_b(6,emotion_md5.encode())
   +pb_v(7*8)+pb_v(475)
   +pb_v(8*8)+pb_v(449)
  )
  emotion_id=insert(emotion_payload,typ=29)
  wait(lambda:any(m.get('msgid')=='wecom-local:'+emotion_id for m in contexts()),'emotion in Room history')
  emotion_mark=len(trace())
  emotion_question=insert('改这张表情')
  wait(lambda:completed(emotion_question) and echoed('已收到表情 PNG 原件'),'Agent reads custom emotion and replies')
  emotion_result=next(r['result'] for r in trace()[emotion_mark:] if r.get('kind')=='mcp_result' and r['name']=='messages_get_media')
  check('Agent reads a custom PNG emotion through MCP with normalized extension and explicitly replies through the channel',
        emotion_result['filename']==emotion_md5+'.png'
        and (home/'rooms'/room_id/emotion_result['path']).read_bytes()==emotion_bytes)
  ext_img_bytes=b'\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00quoted-ext-image'
  ext_img_orig_md5='c90c4cfd5370311636817228d5c8f9ae'
  ext_img_preview_url='https://imunion.weixin.qq.com/cgi-bin/mmae-bin/tpdownloadmedia?param=agent_quoted_ext_img'
  ext_img_preview_md5=hashlib.md5(ext_img_preview_url.encode()).hexdigest()
  cached_ext_img=root/'image-cache'/video_month/ext_img_preview_md5/ext_img_preview_md5
  cached_ext_img.parent.mkdir(parents=True,exist_ok=True)
  cached_ext_img.write_bytes(ext_img_bytes)
  ext_img_payload=(
   pb_v(4*8)+pb_v(159727)
   +pb_b(10,ext_img_orig_md5.encode())
   +pb_b(26,ext_img_preview_url.encode())
  )
  ext_img_id=insert(ext_img_payload,typ=101,client_id='ext-image-quote-parent')
  wait(lambda:any(m.get('msgid')=='wecom-local:'+ext_img_id for m in contexts()),'external image in Room history')
  ext_img_mark=len(trace())
  ext_img_quote=insert('看引用外部图',extra=pb_b(1002,pb_b(2,b'ext-image-quote-parent')))
  wait(lambda:completed(ext_img_quote) and echoed('已收到引用外部图片'),'Agent reads quoted external image and replies')
  ext_img_result=next(r['result'] for r in trace()[ext_img_mark:] if r.get('kind')=='mcp_result' and r['name']=='messages_get_media')
  check('Agent follows reply_to to a quoted external WeChat image (content_type 101), pulls the cached preview through MCP and replies through the channel',
        ext_img_result['filename']==ext_img_preview_md5
        and (home/'rooms'/room_id/ext_img_result['path']).read_bytes()==ext_img_bytes)
  assert not errors,errors
  report['tasks']=len(turns());report['automaticReplies']=len(submissions());report['passed']=True
 finally:
  stop();done.set();release_echo.set();thread.join();db.close();(root/'report.json').write_text(json.dumps(report,indent=2)+'\n');print(root)
if __name__=='__main__':main()
