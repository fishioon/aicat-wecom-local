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
 own_name='自己';own_avatar='https://avatars.fixture.test/self.png'
 own_description='我是虾虾，私云科技的 AI 助理。';own_description_field=53;conflicting_description=None
 def write_contacts(remark, excluded_remark='AI.非匹配'):
  presentation_fixture.write(root,target,{chat:'私聊',excluded_chat:'ai.会话标题',external_chat:'外部会话',group_chat:'企微群'},group_remarks={group_chat:'ai.企微群'},
   colleague_remarks={int(peer):remark,int(foreign_peer):'ai.外企备注'},
   external_remarks={int(external_peer):('外部旧备注',external_remark), int(excluded_peer):(excluded_remark,'')},
   employees=(int(peer),int(excluded_peer),int(external_peer)), work_emails={int(peer):[peer_email],int(external_peer):['external@example.test']}, foreign_employees=(int(foreign_peer),),
   extra_names={int(excluded_peer):'ai.普通昵称',int(external_peer):'外部联系人',int(foreign_peer):'外企人员',int(unremarked_peer):'ai.仅昵称'}, self_name=own_name, self_avatar=own_avatar, self_description=own_description, self_description_field=own_description_field, conflicting_description=conflicting_description)
 with socket.socket() as listener:listener.bind(('127.0.0.1',0));port=listener.getsockname()[1]
 fake=root/'codex-local-agent.cjs';fake.write_bytes(Path(__file__).with_name('fixtures').joinpath('codex-local-agent.cjs').read_bytes())
 codex=root/'codex';codex.write_text('#!/bin/sh\nexec '+shlex.quote(str(runtime/'bun'))+' '+shlex.quote(str(fake))+' "$@"\n');codex.chmod(0o700)
 script=root/'send-script';script.write_text('#!/usr/bin/python3\nimport hashlib,json,sys\nfrom pathlib import Path\np=Path('+repr(str(root/'submissions.jsonl'))+')\nrequest=json.load(sys.stdin)\nif "filePath" in request:request["sha256"]=hashlib.sha256(Path(request["filePath"]).read_bytes()).hexdigest()\nwith p.open("a") as f:f.write(json.dumps(request)+"\\n")\n');script.chmod(0o700)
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
  sender = account if own else sender or {external_chat:external_peer, foreign_chat:foreign_peer}.get(room,peer)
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
 def contexts():return [x for f in home.glob('rooms/*/context/messages.log') for x in lines(f)]
 def agent_message(id):
  for event in trace():
   if event.get('method') in ('turn/start','turn/steer'):
    payload=json.loads(event['params']['input'][0]['text'])
    for message in payload['trigger_messages']:
     if message['msgid']=='wecom-local:'+id:return message
  raise AssertionError('missing Agent message '+id)
 def tasks():return fixture.runtime_tasks(root/('serve-'+str(run)+'.log'))
 def cursor():
  files=list((home/'state/wecom-local').glob('*/cursor-*.json'));return json.loads(files[0].read_text()) if files else {}
 def wait(fn,label,seconds=25):
  deadline=time.monotonic()+seconds
  while time.monotonic()<deadline:
   if process is not None and process.poll() is not None:raise AssertionError('aicat exited')
   if fn():return
   time.sleep(.1)
  raise AssertionError('timeout: '+label)
 def completed(id,status='completed'):return any(t['trigger'].get('local_id')==id and t['status']==status for t in tasks())
 def echoed(text):return [m for m in contexts() if m.get('self') and m.get('text',{}).get('content')==text]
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
       image_md5=hashlib.md5(Path(row['filePath']).read_bytes()).hexdigest()
       insert(fixture.media_envelope(1,image_md5),room=reply_room,own=True,typ=14)
     else:
      if 'delayed-echo' in row['text'] and not release_echo.wait(25):raise AssertionError('delayed echo was not released')
      insert(row['text'],room=reply_room,own=True)
     handled+=1
   except Exception as e:errors.append(repr(e));return
 thread=threading.Thread(target=writer);thread.start()
 def start():
  nonlocal process,run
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
  wait(lambda:len([r for r in submissions()])==sum(1 for m in contexts() if m.get('self') and m.get('text',{}).get('content','').startswith('自动回复 ')) and int(cursor()['position'])==sequence,'reply echoes settled');time.sleep(.6)
 def own_trigger(text):
  before=len(tasks());sent=len(submissions());id=insert(text,own=True)
  wait(lambda:completed(id),'self trigger '+text);wait(lambda:len(echoed('自动回复 '+text))==1,'self reply echo');settled()
  return id,before,sent
 report={'passed':False,'checks':[],'binarySHA256':hashlib.sha256(binary.read_bytes()).hexdigest(),'command':['python3',__file__,'--binary',str(binary),'--output',str(root)],'coverage':'Whole chain: plugin reads real encrypted DB/WAL and submits to aicat Room, Room triggers chat/self rules, Codex app-server protocol fixture calls authenticated aicat HTTP MCP messages_send, plugin send script boundary fixture, and outgoing DB echo returns to the Room. No native UI or real messages.'}
 def check(name,condition=True):assert condition,name;report['checks'].append(name);print('PASS',name,flush=True)
 try:
  def room_db_rows():
   import sqlite3
   db=home/'rooms.db'
   if not db.exists():return []
   with sqlite3.connect(db) as conn:
    conn.row_factory=sqlite3.Row
    return [dict(r) for r in conn.execute('SELECT id,name,runtime_json FROM rooms')]
  start();time.sleep(.5)
  metadata_rows=room_db_rows()
  check('blank internal conversation rows are not exported or allowed to block presentation sync',len(metadata_rows)==1)
  check('real encrypted contacts/session metadata reaches isolated Room presentation without replaying messages', any(r['name']=='小虾' for r in metadata_rows))
  before_log={str(p):p.read_bytes() for p in home.glob('rooms/*/context/messages.log')}
  write_contacts('小虾新备注')
  wait(lambda:any(r['name']=='小虾新备注' for r in room_db_rows()),'metadata-only contact rename')
  check('metadata-only contact/group renames do not append messages or start Agent',before_log=={str(p):p.read_bytes() for p in home.glob('rooms/*/context/messages.log')} and not tasks() and not trace())
  check('first activation starts at the latest database row without importing history or starting Agent',not contexts() and not tasks() and not trace())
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
    stored=next(m for m in contexts() if m['local_id']==mid);incoming=agent_message(mid)
    check(kind+' '+str(typ)+' keeps verified fields through encrypted DB, Room and Agent',stored['msgtype']==kind and incoming['msgtype']==kind and stored[kind]==body and incoming[kind]==body and 'text' not in stored and 'text' not in incoming)
    payment_settled()
   check('new admitted direct Room processes payment without manually enabling automation',fixture.room_of(port,chat)['settings']['automatic'])
   check('payment instructions distinguish pending, received and unknown redpacket claim status',any('transfer.status=pending' in x.get('params',{}).get('developerInstructions','') and '平台消息不代表你已执行收款或业务充值' in x.get('params',{}).get('developerInstructions','') for x in trace()))
   count=len(tasks());sent=len(submissions());own=insert(transfer(2,2000),typ=589,own=True)
   wait(lambda:any(m['local_id']==own for m in contexts()),'own receipt persisted');payment_settled()
   check('own collection receipt is preserved without triggering a reply loop',len(tasks())==count and len(submissions())==sent and next(m for m in contexts() if m['local_id']==own)['transfer']['status']=='received')
   for typ,payload in [(588,transfer(2,2000)),(589,transfer(1,2000)),(588,transfer(1,2000)[:-1]),(26,base.native_proto('红包'))]:
    mid=insert(payload,typ=typ,own=True);wait(lambda:any(m['local_id']==mid for m in contexts()),'unknown payment shape persisted')
    stored=next(m for m in contexts() if m['local_id']==mid)
    check('unverified payment shape remains unknown '+str(mid),stored['msgtype']=='unknown' and 'transfer' not in stored and 'redpacket' not in stored and 'text' not in stored)
   check('payment replies use authenticated MCP and one channel send each',len(submissions())==3 and len([x for x in trace() if x.get('kind')=='mcp_result' and x.get('name')=='messages_send' and x.get('ok')])==3)
   report['passed']=True
   return
  insert('message before automation');wait(lambda:fixture.room_of(port,chat),'Room created')
  time.sleep(.3);check('new messages reach the Room but do not start Agent before the Room enables automation',len(contexts())==1 and not tasks() and not trace())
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
    wait(lambda:any(m['local_id']==record for m in contexts()),label)
    return next(m for m in contexts() if m['local_id']==record)
   forwarded=card_fields('native-article',article_link+heading+thumb)
   external_url='https://x.com/fixture/status/1/photo/1?s=12'
   external_desc='测试外部摘要第一行\n\n测试外部摘要第二行'
   external_card=card_fields('native-external-link',wire(1,external_url.encode())+wire(2,preview.encode())+wire(3,b'')+wire(4,external_desc.encode()))
   feed_url='https://channels.weixin.qq.com/finder-preview/pages/feed?eid=export%2Ffixture&token=0'
   feed=card_fields('native-channels',wire(1,feed_url.encode())+wire(2,preview.encode())+wire(3,'[视频号]测试视频\n完整说明'.encode())+wire(4,'测试作者'.encode()))
   request=insert('帮我总结下这个视频讲的技术')
   wait(lambda:completed(request),'video summary follow-up reaches the Agent')
   check('video summary follow-up reaches the Room Agent with Channels playback guidance',
         agent_message(request)['text']['content']=='帮我总结下这个视频讲的技术'
         and any(frame.get('method') in ('thread/start','thread/resume')
                 and all(term in frame['params']['developerInstructions'] for term in ('roomid: '+room_id,'sphfeed','播放原卡片'))
                 for frame in trace()))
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
   check('Channels card keeps the original preview link, author and multiline description',feed['msgtype']=='sphfeed' and feed['sphfeed']=={'sph_name':'测试作者','feed_desc':'[视频号]测试视频\n完整说明'} and feed['link']['link_url']==feed_url and feed['link']['image_url']==preview and 'text' not in feed)
   check('native forwarded link exposes its exact original URL and title without synthetic text',forwarded['msgtype']=='link' and forwarded['action']=='send' and forwarded['link']=={'title':'分享的原文标题','description':'','link_url':source_url,'image_url':preview} and 'text' not in forwarded and 'media_status' not in forwarded)
   check('native external link with field 2 cover exposes its exact original URL and multiline description',external_card['msgtype']=='link' and external_card['action']=='send' and external_card['link']=={'title':'','description':external_desc,'link_url':external_url,'image_url':preview} and 'text' not in external_card and 'media_status' not in external_card)
   check('weapp card exposes official weapp fields without synthetic text',weapp_card['msgtype']=='weapp' and weapp_card['weapp']=={'title':'测试小程序卡片','description':'测试小程序说明','username':'gh_fixture@app','displayname':'企业微盘'} and 'text' not in weapp_card and 'media_status' not in weapp_card)
   check('shop card and wedrive card expose link fields without synthetic text',shop_card['msgtype']=='link' and shop_card['link']=={'title':'测试课程','description':'测试店铺','link_url':shop_url,'image_url':preview} and wedrive_card['msgtype']=='link' and wedrive_card['link']=={'title':'演示.mp4','description':'7 MB','link_url':wedrive_url,'image_url':preview} and 'text' not in shop_card and 'text' not in wedrive_card)
   check('mixed message exposes ordered image and text items without top-level text',mixed_card['msgtype']=='mixed' and mixed_card['mixed']=={'item':[{'type':'image','content':json.dumps({'md5sum':mixed_md5,'filesize':12345,'media_id':time.strftime('%Y-%m')+':'+mixed_md5},separators=(',',':'))},{'type':'text','content':json.dumps({'content':'看看这个图片'},ensure_ascii=False,separators=(',',':'))}]} and 'text' not in mixed_card)
   check('chatrecord exposes title and nested text item without top-level text',record_card['msgtype']=='chatrecord' and record_card['chatrecord']=={'title':'Group Chat History','item':[{'type':'ChatRecordText','msgtime':1788573901,'content':json.dumps({'content':'转发文本内容'},ensure_ascii=False,separators=(',',':'))}]} and 'text' not in record_card)
   check('official news and live pushes expose info.item without top-level text',news_card['msgtype']=='news' and news_card['info']=={'item':[{'title':'版本更新','description':'新功能说明','url':news_url,'picurl':preview}]} and live_card['msgtype']=='news' and live_card['info']=={'item':[{'title':'功能讲解','description':'联合发布','url':live_url,'picurl':preview}]} and 'text' not in news_card and 'text' not in live_card)
   check('system notifications expose structured info without synthetic text',stats_card['msgtype']=='system' and stats_card['info']=={'title':'联系客户统计 12.2','description':'总客户18位，新增客户1位，收款0元','item':[{'title':'高意向客户','value':'2'}],'url':news_url} and collect_card['msgtype']=='system' and collect_card['info']=={'title':'收款通知：你已收款1.00元','description':'今日我收款2笔，共2.00元','amount_fen':100,'source':'收款单'} and mail_notice['msgtype']=='system' and mail_notice['info']=={'title':'账户验证','description':'请验证邮箱','from':'noreply@example.invalid','to':'user@example.invalid'} and refund_notice['msgtype']=='system' and refund_notice['info']=={'title':'已成功退款','amount_fen':28800} and perm_notice['msgtype']=='system' and perm_notice['info']=={'title':'管理员已配置权限','description':'可使用客户群工具'} and all('text' not in row and 'media_status' not in row for row in (stats_card,collect_card,mail_notice,refund_notice,perm_notice)))
   message_content_fixture.verify(card_fields, insert, wait, completed, agent_message, check, wire, wire_varint, base.native_proto, fixture.mcp_call, home, port, room_id, root, fixture.media_envelope)
   request=insert('收藏引用文章',extra=quote('native-article'))
   wait(lambda:completed(request) and echoed('自动回复 '+source_url),'Agent follows reply_to to the native article URL')
   request=insert('收藏引用文章',extra=quote('native-external-link'))
   wait(lambda:completed(request) and echoed('自动回复 '+external_url),'Agent follows reply_to to the native external link URL')
   for label,payload in [('preview only',heading+thumb),('preview as target',wire(1,preview.encode())+heading),('ambiguous target',article_link+wire(1,b'https://example.org/other')+thumb),('invalid target',wire(1,b'javascript:alert(1)')+thumb)]:
    partial=card_fields(label,payload)
    check(label+' preserves an explicit URL and never invents an article link',partial['msgtype']=='link' and partial['link']['link_url']==(preview if label=='preview as target' else '') and partial['link']['image_url']==preview and 'text' not in partial and 'media_status' not in partial)
   request=insert('存到我的知识库',extra=quote('preview only'))
   wait(lambda:completed(request) and echoed('要收藏这张图片，还是发文章链接或正文？'),'preview clarification reaches the outgoing channel')
   check('Agent received the confirmation rule in trusted Room instructions',any('得到答复前不要写入知识库' in frame.get('params',{}).get('developerInstructions','') for frame in trace()))
   insert('outside',room=group_chat,own=True,client_id='outside')
   insert('dupe one',own=True,client_id='dupe')
   insert('dupe two',own=True,client_id='dupe')
   for label,extra in [('ordinary',None),('duplicate',quote('dupe')),('other room',quote('outside')),('malformed',quote('dupe')[:-1]),('future',quote('future'))]:
    current=insert(label,extra=extra,own=True,flush=label!='future')
    if label=='future':insert('later',own=True,client_id='future')
    wait(lambda:any(m['local_id']==current for m in contexts()),label)
    row=next(m for m in contexts() if m['local_id']==current)
    check(label+' preserves plain text without a guessed parent',row['text']['content']==label and 'reply_to' not in row)
   report['passed']=True
   return
  own=insert('#ai own text while self is off',own=True)
  insert('old incoming',age=700)
  skipped=insert('qualified sender in unqualified Room',room=excluded_chat)
  foreign=insert('other company with native userid',room=foreign_chat)
  external=insert('external Room uses raw external remark',room=external_chat)
  insert('internal control row after startup',room='')
  wait(lambda:int(cursor()['position'])==sequence,'ignored messages');time.sleep(.5)
  check('an explicit external contact requires a lower-case ai. remark even when native identity or an ai. nickname is available', not fixture.room_of(port,excluded_chat) and all(m.get('local_id')!=skipped for m in contexts()))
  check('a native userid from a different company does not admit the Room', not fixture.room_of(port,foreign_chat) and all(m.get('local_id')!=foreign for m in contexts()))
  check('external contact Room uses its raw relation remark', fixture.room_of(port,external_chat)['presentation']['name']=='ai.externalmember' and any(m.get('local_id')==external for m in contexts()))
  external_row=next(m for m in contexts() if m['local_id']==external)
  check('server-written external remark supplies its member identity under the receiving company', external_row['sender_identity']=={'authority':str(presentation_fixture.CORP),'subject':'externalmember'})
  write_contacts('小虾新备注','ai.刚加入')
  admitted=insert('only future messages after a remark change',room=excluded_chat,sender=excluded_peer)
  wait(lambda:fixture.room_of(port,excluded_chat) and int(cursor()['position'])==sequence,'newly admitted Room')
  check('a remark change admits later rows without replaying an already filtered row', [m['local_id'] for m in contexts() if m['roomid']==excluded_chat]==[admitted])
  check('external contacts can supply their original remarks field', next(m for m in contexts() if m['local_id']==admitted)['sender_remark']=='ai.刚加入')
  remark_db=target/'user.db'
  unreadable=target/'remarks-invalid'
  unreadable.write_bytes(b'broken fixture database')
  unreadable.replace(remark_db)
  held_cursor=cursor()['position']
  pending=insert('read error keeps its cursor',room=excluded_chat)
  wait(lambda:any(event.get('phase')=='error' for event in fixture.runtime_events(root/('serve-'+str(run)+'.log'),'message channel status')),'remark read error')
  check('unreadable remark database pauses delivery with the cursor intact', cursor()['position']==held_cursor and all(m.get('local_id')!=pending for m in contexts()))
  write_contacts('小虾新备注','ai.刚加入')
  wait(lambda:any(m.get('local_id')==pending for m in contexts()),'remark reading recovers')
  own_row=next(m for m in contexts() if m.get('local_id')==own)
  check('self and historical messages never carry a private sender identity', all('sender_identity' not in m for m in contexts() if m.get('self') or m.get('historical')))
  check('own account messages are published with self non-historical platform messages',own_row.get('self') and own_row['from']==account and not own_row.get('historical'))
  check('own messages with self disabled, stale and non-automatic Room messages never trigger Agent',not tasks() and not submissions())
  first=insert('auto-one');wait(lambda:completed(first),'automatic MCP reply')
  check('employee identity reaches model input unchanged', agent_message(first)['sender_identity']=={'authority':str(presentation_fixture.CORP),'subject':'employee-'+peer})
  wait(lambda:len(echoed('自动回复 auto-one'))==1,'own reply read');settled()
  call=next(x for x in trace() if x.get('kind')=='mcp_result' and x['name']=='messages_send')
  check('whole chain: plugin message reaches Room, chat trigger starts Agent, Agent calls aicat MCP messages_send and the script receives the employee mailbox',submissions()==[{'searchName':peer_email,'text':'自动回复 auto-one'}] and call['ok'] and call['result']['status']=='sent' and call['result']['result']['confirmation']=='client_script')
  check('the mailbox is private to the search script, while Room and Agent use the remark and native identity',
        peer_email not in json.dumps([fixture.room_of(port,chat),trace(),contexts()]) and peer_email not in (home/'logs/aicat.log').read_text())
  sent=fixture.runtime_events(home/'logs/aicat.log','room message sent')
  check('Agent send is recorded in the runtime log with the Room',any(e['room_id']==room_id and e['status']=='sent' for e in sent))
  check('the Agent reply returns to the Room only as a self DB echo and does not trigger again',len(tasks())==1 and len(submissions())==1 and all(m.get('local_id') for m in contexts()))
  check('Agent receives the actual colleague remark and self echoes omit it',agent_message(first)['sender_remark']=='小虾新备注' and 'sender_remark' not in echoed('自动回复 auto-one')[0])
  first_thread=next(frame['params']['threadId'] for frame in trace() if frame.get('method')=='turn/start' and frame['params'].get('clientUserMessageId')=='wecom-local:'+first)
  check('current account name, avatar and named personal biography reach the first Agent turn',any(frame.get('method')=='thread/start' and own_description in frame['params']['developerInstructions'] for frame in trace()) and fixture.room_of(port,chat)['settings']['context']['self_avatar']==own_avatar)
  before_profile_tasks=len(tasks());before_profile_log=len(contexts())
  own_name='虾虾工作';own_avatar='https://avatars.fixture.test/work.png';own_description='先给结论，简洁回复，不重复总结。';own_description_field=90;write_contacts('小虾新备注','ai.刚加入')
  wait(lambda:'虾虾工作' in fixture.room_of(port,chat)['settings']['prompt'],'account profile refresh')
  check('own profile changes update defaults without publishing chat or triggering Agent',len(tasks())==before_profile_tasks and len(contexts())==before_profile_log and fixture.room_of(port,chat)['settings']['context']['self_avatar']==own_avatar)
  check('both proven SelfAttrInfo collections support a personal biography update',own_description in fixture.room_of(port,chat)['settings']['prompt'])
  fixture.configure_room(port,chat,prompt='ROOM_PERSONA_OVERRIDE')
  own_description='新的渠道身份说明';write_contacts('小虾新备注','ai.刚加入')
  def account_defaults():
   files=list((home/'state/channel-defaults').glob('*.json'))
   return json.loads(files[0].read_text()) if files else {}
  wait(lambda:own_description in account_defaults().get('prompt',''),'overridden channel biography updates')
  check('a Room prompt overrides a changed account biography',fixture.room_of(port,chat)['settings']['prompt']=='ROOM_PERSONA_OVERRIDE')
  fixture.configure_room(port,chat,prompt=account_defaults()['prompt'])
  own_description='';write_contacts('小虾新备注','ai.刚加入')
  wait(lambda:'新的渠道身份说明' not in fixture.room_of(port,chat)['settings']['prompt'],'biography clearing')
  check('clearing a personal biography removes its prior prompt content without resetting the Room',json.loads(next(r['runtime_json'] for r in room_db_rows() if r['id']==room_id))['threadId']==first_thread)
  profile_errors=sum(event.get('level')=='ERROR' for event in fixture.runtime_events(root/('serve-'+str(run)+'.log'),'message channel status'))
  conflicting_description='冲突的另一份个人简介';write_contacts('小虾新备注','ai.刚加入')
  wait(lambda:sum(event.get('level')=='ERROR' for event in fixture.runtime_events(root/('serve-'+str(run)+'.log'),'message channel status'))>profile_errors,'conflicting biography error')
  check('conflicting named biographies retain the last successful defaults instead of choosing one',conflicting_description not in account_defaults()['prompt'])
  held=insert('hold-agent');wait(lambda:completed(held,'running'),'active task while the profile is inconsistent')
  check('profile synchronization errors keep the message pipeline running on the last successful defaults',completed(held,'running'))
  conflicting_description=None;write_contacts('小虾新备注','ai.刚加入')
  check('the next task updates the same thread with the new account identity',any(frame.get('method')=='thread/inject_items' and frame['params']['threadId']==first_thread and any(item.get('role')=='developer' and '虾虾工作' in item['content'][0]['text'] for item in frame['params']['items']) for frame in trace()))
  follow=insert('release-agent');wait(lambda:completed(held) and completed(follow),'steered messages');settled()
  check('active Room uses existing turn/steer with full trigger messages',any(x.get('method')=='turn/steer' and 'release-agent' in json.dumps(x,ensure_ascii=False) for x in trace()) and len(submissions())==2)
  failed=insert('auth-error');wait(lambda:completed(failed),'MCP rejection')
  check('Agent reply really traverses MCP authentication; rejected calls do not execute the sender',len(submissions())==2 and any(x.get('kind')=='mcp_result' and x['status']==401 for x in trace()))
  recovered=insert('auth-recovered');wait(lambda:completed(recovered),'MCP recovered');settled()
  check('new messages continue after a rejected reply without replaying it',len(submissions())==3)
  mark=len(trace());forged=insert('forged-target');wait(lambda:completed(forged),'forged target');time.sleep(.3)
  check('messages_send to an unknown Room is rejected without reaching the sender',len(submissions())==3 and [x['ok'] for x in trace()[mark:] if x.get('kind')=='mcp_result']==[False] and any(x.get('kind')=='mcp_call' and x['arguments']['target_room_id']=='not-a-room' for x in trace()[mark:]))
  before=len(tasks());delayed=insert('delayed-echo');began=time.monotonic();wait(lambda:completed(delayed),'script completion before database echo',seconds=10)
  report['taskCompletionBeforeEchoMs']=round((time.monotonic()-began)*1000,2)
  check('Agent task completes from the MCP receipt while its self DB echo is withheld, and the send is absent from messages.log',not echoed('自动回复 delayed-echo') and len(tasks())==before+1)
  release_echo.set();wait(lambda:echoed('自动回复 delayed-echo'),'later self echo');settled()
  check('later database echo enters Room exactly once as self and never reruns the completed task',len(echoed('自动回复 delayed-echo'))==1 and len(tasks())==before+1)
  fixture.configure_room(port,chat,trigger=fixture.trigger(chat=True,self_pattern='^#ai '))
  before=len(tasks());sent_before=len(submissions())
  plain_own=insert('plain own text',own=True);wait(lambda:int(cursor()['position'])==sequence,'plain own');time.sleep(.6)
  check('with self enabled, own messages that do not match the self pattern do not trigger',len(tasks())==before and len(submissions())==sent_before)
  peer_cmd=insert('#ai from peer is only chat');wait(lambda:completed(peer_cmd),'peer chat');settled()
  check('a matching direct message from the peer receives a single reply',len(submissions())==sent_before+1 and submissions()[-1]['text']=='自动回复 #ai from peer is only chat')
  id,before,sent_before=own_trigger('#ai own command')
  check('own message matching the self pattern triggers Agent',submissions()[-1]=={'searchName':peer_email,'text':'自动回复 #ai own command'})
  check('the echoed Agent reply does not match the self pattern and does not retrigger',len(tasks())==before+1 and len(submissions())==sent_before+1)
  fixture.configure_room(port,chat,trigger=fixture.trigger(chat=True))
  before=len(tasks());off=insert('#ai own command after disabling',own=True);wait(lambda:int(cursor()['position'])==sequence,'self off');time.sleep(.6)
  check('disabling the self rule stops own messages from triggering',len(tasks())==before)
  stop();start();time.sleep(.5);count=len(submissions())
  check('restart does not restore runtime tasks or repeat replies',not tasks())
  held=insert('hold-agent-crash');wait(lambda:completed(held,'running'),'held task')
  count=len(submissions());pids={r['pid'] for r in trace()}
  os.killpg(process.pid,signal.SIGKILL);process.wait(timeout=10);process=None
  for pid in pids:
   try:os.killpg(pid,signal.SIGKILL)
   except (ProcessLookupError,PermissionError):pass
  start();time.sleep(.3)
  check('restart discards interrupted work without task recovery or another reply',not tasks() and len(submissions())==count)
  final=insert('after-crash');wait(lambda:completed(final),'post-crash task');settled()
  check('the resumed Room processes a new message after crash without replaying history',len(submissions())==count+1)
  media=insert('media',typ=29);wait(lambda:completed(media),'media task');settled()
  check('non-text messages trigger through the chat rule like text messages',len(submissions())==count+2)
  check('Agent reads the single plain message log without journal, outbound ledger or task files',not list(home.glob('rooms/*/messages.jsonl')) and not list(home.glob('rooms/*/outbound')) and not list(home.glob('rooms/*/tasks/*.json')))
  aicat_log=(home/'logs/aicat.log').read_text()
  check('runtime logs contain info and error independently of message history','level=INFO' in aicat_log and base.fixture.BASE64_KEY not in aicat_log)
  assert not errors,errors
  fixture.configure_room(port,external_chat,automatic=True)
  question=insert('external-auto',room=external_chat);wait(lambda:completed(question),'external contact automatic reply');settled()
  check('both the same-company employee without an ai remark and the external contact with an ai remark receive replies through MCP',submissions()[-1]=={'searchName':'ai.externalmember','text':'自动回复 external-auto'})
  check('the external sender keeps its local ID and its raw preferred remark reaches Room and Agent',agent_message(question)['from']==external_peer and agent_message(question)['sender_remark']==external_remark and next(m for m in contexts() if m['local_id']==question)['sender_remark']==external_remark)
  insert('group ready',room=group_chat);wait(lambda:fixture.room_of(port,group_chat),'group Room created')
  fixture.configure_room(port,group_chat,automatic=True,trigger=fixture.trigger(regex='^group-remark'))
  group_external=insert('group-remark external',room=group_chat,sender=external_peer);wait(lambda:completed(group_external),'group external sender');settled()
  group_employee=insert('group-remark employee',room=group_chat,sender=peer);wait(lambda:completed(group_employee),'group employee sender');settled()
  group_unremarked=insert('group-remark unremarked',room=group_chat,sender=unremarked_peer);wait(lambda:completed(group_unremarked),'group unremarked sender');settled()
  check('group Agent inputs use each actual sender and omit remarks for display names alone',agent_message(group_external)['sender_remark']==external_remark and agent_message(group_unremarked)['from']==unremarked_peer and 'sender_remark' not in agent_message(group_unremarked))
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
  wait(lambda:completed(last_part,'running') and int(cursor()['position'])>=int(ignored_batch),'healthy Rooms complete publish')
  second_log.rmdir();kept.rename(second_log)
  def batch_inputs():
   return [[m['msgid'].removeprefix('wecom-local:') for m in json.loads(e['params']['input'][0]['text'])['trigger_messages']]
           for e in trace()[mark:] if e.get('method') in ('turn/start','turn/steer')]
  check('one Room write failure is logged once while healthy Rooms retain context and dispatch in order',
        [row['conversation'] for row in fixture.runtime_events(root/('serve-'+str(run)+'.log'),'room message write failed')]==[external_chat] and
        batch_inputs()==[[first_part,last_part]] and
        all(any(m['local_id']==i for m in contexts()) for i in [context_only,ignored_batch]))
  next_other=insert('next Room request',room=external_chat)
  wait(lambda:completed(next_other),'next message reaches the restored Room')
  check('the failed message is neither written nor dispatched after storage is restored',
        all(m['local_id']!=other for m in lines(second_log)) and batch_inputs()==[[first_part,last_part],[next_other]])
  follow_one=insert('batch followup',flush=False)
  follow_two=insert('release batch')
  wait(lambda:completed(follow_two) and completed(first_part),'next batch steered into active turn')
  check('the next publish is a separate ordered input to the active Room',batch_inputs()[-1]==[follow_one,follow_two] and len(batch_inputs())==3)
  before=len(submissions());mark=len(trace())
  image=insert('发一张图');wait(lambda:completed(image),'Agent image send')
  wait(lambda:any(row.get('self') and row['msgtype']=='image' for row in contexts()),'own image echo')
  receipt=next(r['result'] for r in trace()[mark:] if r.get('kind')=='mcp_result' and r['name']=='messages_send')
  submission=submissions()[-1]
  expected=base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP2sAAAAASUVORK5CYII=')
  check('Agent sends one Room image with the correct bytes and returns the script execution result',
        len(submissions())==before+1 and submission['searchName']==peer_email and submission['sha256']==hashlib.sha256(expected).hexdigest()
        and receipt['result']['confirmation']=='client_script' and 'messageId' not in receipt['result']
        and Path(submission['filePath']).resolve()==(home/'rooms'/room_id/'回复.png').resolve()
        and Path(submission['filePath']).read_bytes()==expected)
  (root/'skip-image-echo').touch()
  before=len(submissions());mark=len(trace())
  unconfirmed=insert('发一张图');wait(lambda:completed(unconfirmed),'image without a database echo')
  failed_receipt=next(r['result'] for r in trace()[mark:] if r.get('kind')=='mcp_result' and r['name']=='messages_send')
  check('An image returns the script execution result without waiting for an outgoing database row',
        failed_receipt['status']=='sent' and failed_receipt['result']['confirmation']=='client_script' and len(submissions())==before+1)
  gif_bytes=base64.b64decode('R0lGODlhBAADAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACAAAACwAAAAABAADAID/AAAAAP8CA4SPVgAh+QQADAAAACwAAAAABAADAID/AAAAAP8CA4yPVgA7')
  gif_hash=hashlib.md5(gif_bytes).hexdigest()
  cached_gif=root/'image-cache'/time.strftime('%Y-%m')/(gif_hash+'_HD')/'group-animation'
  cached_gif.parent.mkdir(parents=True)
  cached_gif.write_bytes(gif_bytes)
  gif_id=insert(fixture.media_envelope(1,gif_hash),typ=14)
  wait(lambda:any(m.get('local_id')==gif_id for m in contexts()),'GIF in Room history')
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
  wait(lambda:any(m.get('local_id')==video_id for m in contexts()),'video in Room history')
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
  wait(lambda:any(m.get('local_id')==emotion_id for m in contexts()),'emotion in Room history')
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
  wait(lambda:any(m.get('local_id')==ext_img_id for m in contexts()),'external image in Room history')
  ext_img_mark=len(trace())
  ext_img_quote=insert('看引用外部图',extra=pb_b(1002,pb_b(2,b'ext-image-quote-parent')))
  wait(lambda:completed(ext_img_quote) and echoed('已收到引用外部图片'),'Agent reads quoted external image and replies')
  ext_img_result=next(r['result'] for r in trace()[ext_img_mark:] if r.get('kind')=='mcp_result' and r['name']=='messages_get_media')
  check('Agent follows reply_to to a quoted external WeChat image (content_type 101), pulls the cached preview through MCP and replies through the channel',
        ext_img_result['filename']==ext_img_preview_md5
        and (home/'rooms'/room_id/ext_img_result['path']).read_bytes()==ext_img_bytes)
  assert not errors,errors
  report['tasks']=len(tasks());report['automaticReplies']=len(submissions());report['passed']=True
 finally:
  stop();done.set();release_echo.set();thread.join();db.close();(root/'report.json').write_text(json.dumps(report,indent=2)+'\n');print(root)
if __name__=='__main__':main()
