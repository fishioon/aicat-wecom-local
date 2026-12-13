import argparse,hashlib,importlib.util,json,os,shlex,signal,socket,sqlite3,subprocess,threading,time
from pathlib import Path
from urllib.parse import quote
import presentation_fixture

spec=importlib.util.spec_from_file_location('send_fixture',Path(__file__).with_name('wecom-local-send.py'));base=importlib.util.module_from_spec(spec);spec.loader.exec_module(base)
def vint(value):
 out=bytearray()
 while value>=128:out.append((value&127)|128);value>>=7
 out.append(value);return bytes(out)
def field(number,data):return vint(number*8+2)+vint(len(data))+data
def content(text,mentions):
 out=b''
 for id,label in mentions:out+=field(1,b'\x08\x05'+field(2,b'\x08'+vint(int(id))+field(2,label.encode())))
 return out+base.native_proto(text)
def wechat_content(text,mentions,emoji=''):
 out=b'';prefix=''
 for id,label in mentions:
  out+=field(1,b'\x08\x0a'+field(2,b'\x08'+vint(int(id))+field(2,label.encode())))
  prefix+='@'+label+'\u2005'
 out+=base.native_proto(prefix+text)
 if emoji:out+=field(1,b'\x08\x03'+field(2,field(1,emoji.encode())))
 return out

def main():
 p=argparse.ArgumentParser();p.add_argument('--binary',default='bin/aicat-cli-e2e');p.add_argument('--output');a=p.parse_args();os.umask(0o077)
 root=Path(a.output or 'build/wecom-local-triggers-'+time.strftime('%Y%m%d-%H%M%S')).resolve();root.mkdir(parents=True,exist_ok=False)
 home=root/'home';target=root/'database';home.mkdir();target.mkdir();binary=Path(a.binary).resolve();runtime=binary.parent/'channel-host'
 account='9007199254740995';peer='9007199254740997';direct='S:'+account+'_'+peer
 other_peer='9007199254740998';other_direct='S:'+account+'_'+other_peer
 routes={'R:100':'Group','R:300':'Regex only','R:500':'Disabled','unknown-room':'ai.Unknown',direct:'ai.小虾',other_direct:'ai.Disabled direct','R:999':'Not automatic'}
 with socket.socket() as listener:listener.bind(('127.0.0.1',0));port=listener.getsockname()[1]
 T=base.fixture.trigger
 rules={'R:100':T(chat=True,regex='(?i)wake|助手',self_pattern=r'^/ai\b'),'R:300':T(regex='(?i)wake|助手'),'R:500':T(),direct:T(chat=True),other_direct:T()}
 base.fixture.write_config(home,port,target,codex=root/'codex',account=account);base.fixture.write_credentials(home)
 (root/'codex-local-agent.cjs').write_bytes(Path(__file__).with_name('fixtures').joinpath('codex-local-agent.cjs').read_bytes())
 (root/'codex').write_text('#!/bin/sh\nexec '+shlex.quote(str(runtime/'bun'))+' '+shlex.quote(str(root/'codex-local-agent.cjs'))+' "$@"\n');(root/'codex').chmod(0o700)
 script=root/'send-script';script.write_text('#!/usr/bin/python3\nimport json,sys\nfrom pathlib import Path\nwith Path('+repr(str(root/'submissions.jsonl'))+').open("a") as f:f.write(json.dumps(json.load(sys.stdin))+"\\n")\n');script.chmod(0o700)
 plain=root/'plain.db';db=sqlite3.connect(plain,check_same_thread=False);lock=threading.RLock();seq=0
 db.executescript('PRAGMA page_size=4096;PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE message_table(message_id INTEGER PRIMARY KEY,server_id INTEGER,sequence INTEGER,sender_id INTEGER,conversation_id TEXT,content_type INTEGER,send_time INTEGER,flag INTEGER,content BLOB);')
 def insert(text,room='R:100',mentions=(),own=False,age=0,typ=0,raw=None,sender=None):
  nonlocal seq
  with lock:
   seq+=1;id=str(seq)
   db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)',(seq,seq,seq,int(sender or (account if own else peer)),room,typ,int(time.time())-age,83886080,raw if raw is not None else content(text,mentions)))
   db.commit();base.fixture.publish(plain,target);return id
 employee_emails={direct:'peer@example.test',other_direct:'second@example.test'}
 group_remarks={room:'ai.'+name for room,name in routes.items() if room.startswith('R:')}
 for room in routes:insert('initial history',room=room)
 presentation_fixture.write(root,target,{room:('Direct session' if room==direct else name) for room,name in routes.items()},
  group_remarks=group_remarks, work_emails={int(peer):[employee_emails[direct]],int(other_peer):[employee_emails[other_direct]]},
  colleague_remarks={int(peer):routes[direct],int(other_peer):routes[other_direct]},extra_names={int(other_peer):"Second employee"},employees=(int(peer),int(other_peer)))
 initial=seq;identity=hashlib.sha256((account+'\0'+str(target)).encode()).hexdigest();state=home/'state/wecom-local';state.mkdir(parents=True)
 base.fixture.seed_cursor(home,target,account,position='0',baseline=initial)
 process=None;run=0;stop_writer=threading.Event();errors=[]
 def lines(file):
  if not file.exists():return []
  raw=file.read_text();return [json.loads(x) for x in raw[:raw.rfind('\n')+1].splitlines()]
 def submissions():return lines(root/'submissions.jsonl')
 def tasks():return base.fixture.runtime_tasks(root/('serve-'+str(run)+'.log'))
 def contexts():return [x for f in home.glob('rooms/*/context/messages.log') for x in lines(f)]
 def cursor():
  f=next(state.glob('*/cursor-'+identity+'.json'),None);return int(json.loads(f.read_text())['position']) if f else -1
 def completed(id):return any(t['trigger'].get('local_id')==id and t['status']=='completed' for t in tasks())
 def wait(fn,label,seconds=25):
  deadline=time.monotonic()+seconds
  while time.monotonic()<deadline:
   if process and process.poll() is not None:raise AssertionError('aicat exited')
   if fn():return
   time.sleep(.05)
  raise AssertionError('timeout: '+label)
 def writer():
  done=0;reverse={name:room for room,name in {**group_remarks,**employee_emails}.items()}
  while not stop_writer.wait(.05):
   try:
    for row in submissions()[done:]:insert(row['text'],room=reverse[row['searchName']],own=True);done+=1
   except Exception as e:errors.append(repr(e));return
 thread=threading.Thread(target=writer);thread.start()
 def start():
  nonlocal process,run
  run+=1
  with (root/('serve-'+str(run)+'.log')).open('w') as log:process=subprocess.Popen([str(binary),'serve','--home',str(home)],stdout=log,stderr=subprocess.STDOUT,start_new_session=True,env={**os.environ,**base.fixture.fixture_env(root,target),'AICAT_E2E_WECOM_SEND_SCRIPT':str(script)})
  wait(lambda:'aicat ready at' in (root/('serve-'+str(run)+'.log')).read_text(),'ready');wait(lambda:cursor()==seq,'source import')
 def stop():
  nonlocal process
  if process:os.killpg(process.pid,signal.SIGTERM);assert process.wait(timeout=20)==0;process=None
 report={'passed':False,'checks':[],'binarySHA256':hashlib.sha256(binary.read_bytes()).hexdigest(),'coverage':'Real encrypted DB/WAL, TS message metadata parser, per-Room chat/regex/self triggers, Room and runtime tasks, Codex protocol fixture, authenticated HTTP MCP and script boundary fixture. No native UI or real sends.','command':['python3',__file__,'--binary',str(binary),'--output',str(root)]}
 def check(name,ok=True):assert ok,name;report['checks'].append(name);print('PASS',name,flush=True)
 def ignored(name,**kwargs):
  before=len(tasks());id=insert(name,**kwargs);wait(lambda:cursor()>=int(id),'ignored input');time.sleep(.15);assert len(tasks())==before,name
  return next(m for m in contexts() if m.get('local_id')==id)
 def triggers(name,**kwargs):
  before=len(tasks());id=insert(name,**kwargs);wait(lambda:completed(id),'trigger '+name)
  incoming=next(m for m in contexts() if m.get('local_id')==id)
  wait(lambda:any(m.get('self') and m['roomid']==incoming['roomid'] and m.get('text',{}).get('content','')=='自动回复 '+(incoming.get('text',{}).get('content') or incoming['msgtype']) for m in contexts()),'reply echo');wait(lambda:cursor()==seq,'source caught up');time.sleep(.4)
  matched=[t for t in tasks() if t['trigger'].get('local_id')==id];assert len(matched)==1 and len(tasks())==before+1,(name,matched)
  return next(m for m in contexts() if m.get('local_id')==id)
 try:
  start();check('v2 baseline imports initial history with full room metadata and starts no tasks',not tasks() and all(m.get('historical') for m in contexts()))
  check('groups with ai. remarks enter as Rooms under their remarks, and unrecognized conversation IDs do not enter',
   base.fixture.room_of(port,'R:100')['presentation']['name']=='ai.Group' and not base.fixture.room_of(port,'unknown-room'))
  for room,rule in rules.items():
   base.fixture.configure_room(port,room,automatic=True,trigger=rule)
  ignored('ordinary group text');ignored('@AI CAD literal text');ignored('mention another account',mentions=[(peer,'AI CAD')]);ignored('wechat mention another account',typ=2,raw=wechat_content('other peer',[(peer,'AI CAD')]))
  unknown=insert('mention in unknown type',room='unknown-room',mentions=[(account,'AI CAD')]);wait(lambda:cursor()>=int(unknown),'unknown conversation skipped')
  check('unknown conversation with a matching mention is skipped while the cursor advances',not any(m.get('local_id')==unknown for m in contexts()))
  ignored('wake not automatic',room='R:999',mentions=[(account,'AI CAD')]);ignored('chat disabled direct',room=other_direct)
  check('unmatched group text, literal names, other accounts, non-automatic Rooms and chat-disabled direct messages enter Room without Agent work',not tasks() and not submissions())
  m=triggers('private request',room=direct);check('chat rule triggers on direct messages from others',m['room_type']=='direct')
  m=triggers('mention current account',mentions=[(account,'AI CAD')]);check('chat rule triggers on group messages whose native mention segment names the account ID',m['mention_ids']==[account] and m['mention_status']=='parsed' and m['text']['content']=='@AI CADmention current account')
  m=triggers('wechat external mention',typ=2,raw=wechat_content('wechat external mention',[(account,'AI CAD')],emoji='[捂脸]'));check('chat rule triggers on WeChat external group kind-10 mentions with inline emoji without duplicating @ prefix',m['mention_ids']==[account] and m['mention_status']=='parsed' and m['text']['content']=='@AI CAD\u2005wechat external mention[捂脸]')
  m=ignored('everyone mention',mentions=[('0','所有人')]);check('group-wide mention text is preserved without a chat trigger',m['text']['content']=='@所有人everyone mention' and not m.get('mention_ids'))
  m=triggers('all mention with wake',room='R:300',mentions=[('0','所有人')]);check('group-wide mention text can still match a Room regex',m['text']['content']=='@所有人all mention with wake' and not m.get('mention_ids'))
  triggers('wAkE case insensitive');check('regex rule matches messages from others with the configured pattern')
  triggers('wake 助手 two matches',room='R:300');check('multiple matches of one pattern create one task')
  triggers('wake plus mention',mentions=[(account,'AI CAD')]);check('chat and regex are OR-ed and create one task')
  ignored('mention with chat disabled',room='R:300',mentions=[(account,'AI CAD')]);check('Rooms are independent: chat disabled ignores mentions when regex does not match')
  ignored('wake disabled everything',room='R:500',mentions=[(account,'AI CAD')]);check('a Room with every rule off creates no tasks')
  ignored('unrecognized payload',raw=base.fixture.proto('literal @'+account+' is not metadata'));check('unsupported protobuf does not turn literal account digits into a mention')
  triggers('fallback keyword',raw=base.fixture.proto('WAKE legacy text encoding'));check('regex matching remains available when mention metadata cannot be parsed')
  ignored('/ai from peer',sender=peer);check('self rule never matches messages from others')
  ignored('wake own text',own=True,mentions=[(account,'AI CAD')]);check('chat and regex rules never match own self messages')
  m=triggers('/ai own command',own=True);check('self rule triggers on own self messages matching its pattern, and the echoed Agent reply does not retrigger',m.get('self') and m['from']==account)
  ignored('/ai own in Room without self',room='R:300',own=True);check('own messages do not trigger in Rooms without the self rule')
  ignored('wake stale',age=700);ignored('wake future',age=-120);ignored('wake missing sender',sender='0')
  check('stale, future and missing-sender filters still precede trigger matching')
  m=ignored('wake file',typ=15,raw=b'<msg><appmsg><title>wake-report.pdf</title></appmsg></msg>');check('regex rules only match text messages and ignore non-text payloads',m['msgtype']=='file' and 'text' not in m and m['file']['filename']=='wake-report.pdf')
  subject='项目审阅';abstract='请看附件中的修订稿'
  url='https://exmail.qq.com/cgi-bin/readmail?mailcode=fixture%2B01&t=wxwork_normal_sharemail'
  opaque=field(5,b'opaque-fixture-mail-buffer-'*16)
  mail=field(1,subject.encode())+field(4,abstract.encode())+opaque
  native=field(1,b'forwarded.eml')+field(2048,b'future metadata')+field(1003,mail+field(9,url.encode()))
  expected={'title':subject,'description':abstract,'link_url':url,'image_url':''}
  stored=ignored('own forwarded mail',room=direct,own=True,typ=8,raw=native)
  check('a forwarded mailbox link is recognized in Room history with the self trigger disabled',
        stored.get('self') and stored['msgtype']=='link' and stored['action']=='send' and stored.get('link')==expected
        and 'text' not in stored and 'media_status' not in stored and 'file' not in stored)
  base.fixture.configure_room(port,'R:500',automatic=True,trigger=T(self_pattern=r'^项目审阅'))
  skipped_self=ignored('own forwarded mail with self rule',room='R:500',own=True,typ=8,raw=native)
  check('self regex rule only matches text messages and does not trigger on non-text link payloads',
        skipped_self['msgtype']=='link' and skipped_self.get('link')==expected and 'text' not in skipped_self)
  triggered=triggers('peer forwarded mail in direct chat',room=direct,sender=peer,typ=8,raw=native)
  prompts=[item for event in lines(root/'codex-trace.jsonl') if event.get('method') in ('turn/start','turn/steer')
           for item in json.loads(event['params']['input'][0]['text'])['trigger_messages'] if item['msgid']==triggered['msgid']]
  check('direct chat sends one structured link to the Agent without synthetic text and its explicit MCP reply returns to the Room',
        len(prompts)==1 and prompts[0]['msgtype']=='link' and prompts[0]['action']=='send' and prompts[0]['link']==expected
        and 'text' not in prompts[0] and not prompts[0].get('self') and 'opaque-fixture' not in json.dumps(prompts))
  wrapped='https://open.weixin.qq.com/connect/oauth2/authorize?redirect_uri='+quote(url,safe='')
  web=ignored('web mail card',room=direct,own=True,typ=13,
              raw=field(1,wrapped.encode())+field(3,subject.encode())+field(4,abstract.encode()))
  check('a web mail link preserves the complete original redirect URL and its own subject and abstract without synthetic text',
        web['msgtype']=='link' and web.get('link')=={**expected,'link_url':wrapped} and 'text' not in web and 'media_status' not in web)
  direct_link=ignored('direct web mail card',room=direct,own=True,typ=13,
                      raw=field(1,url.encode())+field(3,subject.encode())+field(4,abstract.encode()))
  check('a direct web mail link preserves the original encoded mail URL',direct_link['msgtype']=='link' and direct_link.get('link')==expected and 'text' not in direct_link)
  partial=ignored('mail without a forward URL',room=direct,own=True,typ=15,raw=field(1003,mail))
  check('a mail link with no forward URL retains its subject and abstract without exposing the opaque mail buffer',
        partial['msgtype']=='link' and partial.get('link')=={**expected,'link_url':''}
        and 'text' not in partial and 'media_status' not in partial)
  ordinary=ignored('ordinary file',room=direct,own=True,typ=15,raw=field(1,b'forwarded.eml')+field(4,url.encode()))
  broken=ignored('truncated mail extension',room=direct,own=True,typ=15,raw=native[:-1])
  unrelated=ignored('mail address only in a link description',room=direct,own=True,typ=13,
                    raw=field(1,b'https://example.org/article')+field(3,subject.encode())+field(4,url.encode()))
  check('ordinary files, truncated extensions and unrelated links keep their original message types',
        [r['msgtype'] for r in (ordinary,broken,unrelated)]==['file','file','link']
        and all('link' not in r for r in (ordinary,broken))
        and unrelated['link']['link_url']=='https://example.org/article')
  check('each task sends once through MCP and self echoes never trigger Agent',len(tasks())==len(submissions()) and not errors)
  before=len(contexts());calls=len(submissions())
  presentation_fixture.snapshot(root, {})
  revoked=insert('wake after removal',mentions=[(account,'AI CAD')])
  wait(lambda:cursor()>=int(revoked),'revoked group with matching mention')
  check('a revoked group cannot trigger via mention or regex even if the Room is automatic',
        len(contexts())==before and len(tasks())==calls and len(submissions())==calls)
  presentation_fixture.snapshot(root,group_remarks)
  stop();start()
  check('normal restart resumes the saved cursor without repeating tasks or sends',len(contexts())==before and not tasks() and len(submissions())==calls)
  check('no duplicate message journal, durable tasks or outbound ledgers are created',not list(home.glob('rooms/*/messages.jsonl')) and not list(home.glob('rooms/*/tasks/*.json')) and not list(home.glob('rooms/*/outbound')))
  for log in root.glob('serve-*.log'):assert base.fixture.BASE64_KEY not in log.read_text()
  report['tasks']=len(tasks());report['scriptCalls']=len(submissions());report['passed']=True
 finally:
  stop();stop_writer.set();thread.join(timeout=5);db.close();(root/'report.json').write_text(json.dumps(report,indent=2)+'\n');print(root)
if __name__=='__main__':main()
