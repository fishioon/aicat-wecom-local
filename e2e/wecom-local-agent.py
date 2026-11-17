import argparse,importlib.util,json,os,signal,socket,sqlite3,subprocess,threading,time,hashlib,shlex
from pathlib import Path
import presentation_fixture
spec=importlib.util.spec_from_file_location('send_fixture',Path(__file__).with_name('wecom-local-send.py'))
base=importlib.util.module_from_spec(spec);spec.loader.exec_module(base)
fixture=base.fixture

def main():
 p=argparse.ArgumentParser();p.add_argument('--binary',default='bin/aicat-cli-e2e');p.add_argument('--output');args=p.parse_args()
 os.umask(0o077)
 root=Path(args.output or ('build/wecom-local-agent-'+time.strftime('%Y%m%d-%H%M%S'))).resolve();root.mkdir(parents=True,exist_ok=False)
 home=root/'home';target=root/'database';home.mkdir();target.mkdir()
 binary=Path(args.binary).resolve();runtime=binary.parent/'channel-host'
 account='9007199254740995';peer='9007199254740997';chat='S:'+account+'_'+peer
 with socket.socket() as listener:listener.bind(('127.0.0.1',0));port=listener.getsockname()[1]
 fake=root/'codex-local-agent.cjs';fake.write_bytes(Path(__file__).with_name('fixtures').joinpath('codex-local-agent.cjs').read_bytes())
 codex=root/'codex';codex.write_text('#!/bin/sh\nexec '+shlex.quote(str(runtime/'bun'))+' '+shlex.quote(str(fake))+' "$@"\n');codex.chmod(0o700)
 script=root/'send-script';script.write_text('#!/usr/bin/python3\nimport json,sys\nfrom pathlib import Path\np=Path('+repr(str(root/'submissions.jsonl'))+')\nwith p.open("a") as f:f.write(json.dumps(json.load(sys.stdin))+"\\n")\n');script.chmod(0o700)
 fixture.write_config(home,port,target,codex=codex);fixture.write_credentials(home)
 plain=root/'plain.db';db=sqlite3.connect(plain,check_same_thread=False);lock=threading.RLock()
 db.executescript('PRAGMA page_size=4096;PRAGMA journal_mode=WAL;PRAGMA wal_autocheckpoint=0;CREATE TABLE message_table(message_id INTEGER PRIMARY KEY,server_id INTEGER,sequence INTEGER,sender_id INTEGER,conversation_id TEXT,content_type INTEGER,send_time INTEGER,flag INTEGER,content BLOB);')
 sequence=0
 def insert(text,room=chat,own=False,age=0,typ=0):
  nonlocal sequence
  with lock:
   sequence+=1;id=sequence
   db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)',(id,id,id,int(account) if own else int(peer),room,typ,int(time.time())-age,83886080,base.native_proto(text)))
   db.commit();fixture.publish(plain,target);return str(id)
 insert('recent history must not trigger')
 insert('internal control row',room='')
 presentation_fixture.write(root,target,{chat:'私聊','unconfigured':'未配置会话'})
 def lines(file):
  if not file.exists():return []
  data=file.read_text();return [json.loads(x) for x in data[:data.rfind('\n')+1].splitlines()]
 def submissions():return lines(root/'submissions.jsonl')
 def trace():return lines(root/'codex-trace.jsonl')
 def contexts():return [x for f in home.glob('rooms/*/context/messages.log') for x in lines(f)]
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
 def task(id):return next((t for t in tasks() if t['trigger'].get('local_id')==id),None)
 def completed(id,status='completed'):return any(t['trigger'].get('local_id')==id and t['status']==status for t in tasks())
 def echoed(text):return [m for m in contexts() if m.get('self') and m['text']['content']==text]
 process=None;run=0;done=threading.Event();release_echo=threading.Event();errors=[]
 def writer():
  handled=0
  while not done.wait(.05):
   try:
    rows=submissions()
    for row in rows[handled:]:
     assert row['searchName']=='小虾新备注'
     if 'delayed-echo' in row['text'] and not release_echo.wait(25):raise AssertionError('delayed echo was not released')
     insert(row['text'],own=True);handled+=1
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
  wait(lambda:len([r for r in submissions()])==sum(1 for m in contexts() if m.get('self') and m['text']['content'].startswith('自动回复 ')) and int(cursor()['position'])==sequence,'reply echoes settled');time.sleep(.6)
 def own_trigger(text):
  before=len(tasks());sent=len(submissions());id=insert(text,own=True)
  wait(lambda:completed(id),'self trigger '+text);wait(lambda:len(echoed('自动回复 '+text))==1,'self reply echo');settled()
  return id,before,sent
 report={'passed':False,'checks':[],'binarySHA256':hashlib.sha256(binary.read_bytes()).hexdigest(),'command':['python3',__file__,'--binary',str(binary),'--output',str(root)],'coverage':'Whole chain: plugin reads real encrypted DB/WAL and submits to aicat Room, Room triggers chat/self rules, Codex app-server protocol fixture calls authenticated aicat HTTP MCP messages_send, plugin send script boundary fixture, and outgoing DB echo returns to the Room. No native UI or real messages.'}
 def check(name,condition=True):assert condition,name;report['checks'].append(name);print('PASS',name,flush=True)
 try:
  start();time.sleep(.5)
  metadata_files=list(home.glob('rooms/*/presentation.json'))
  check('blank internal conversation rows are not exported or allowed to block presentation sync',len(metadata_files)==1)
  check('real encrypted contacts/session metadata reaches isolated Room presentation without replaying messages', any(json.loads(p.read_text()).get('name')=='小虾' for p in metadata_files))
  before_log={str(p):p.read_bytes() for p in home.glob('rooms/*/context/messages.log')}
  presentation_fixture.write(root,target,{chat:'私聊','unconfigured':'未配置会话'},'小虾新备注')
  wait(lambda:any(json.loads(p.read_text()).get('name')=='小虾新备注' for p in home.glob('rooms/*/presentation.json')),'metadata-only contact rename')
  check('metadata-only contact/group renames do not append messages or start Agent',before_log=={str(p):p.read_bytes() for p in home.glob('rooms/*/context/messages.log')} and not tasks() and not trace())
  check('first activation starts at the latest database row without importing history or starting Agent',not contexts() and not tasks() and not trace())
  insert('message before automation');wait(lambda:fixture.room_of(port,chat),'Room created')
  time.sleep(.3);check('new messages reach the Room but do not start Agent before the Room enables automation',len(contexts())==1 and not tasks() and not trace())
  room_id=fixture.configure_room(port,chat,automatic=True)
  check('the host default Room trigger applies when the package declares no Room template',fixture.room_of(port,chat)['settings']['trigger']==fixture.trigger(chat=True))
  own=insert('#ai own text while self is off',own=True);insert('old incoming',age=700);insert('other Room',room='unconfigured');insert('media',typ=29)
  wait(lambda:int(cursor()['position'])==sequence,'ignored messages');time.sleep(.5)
  own_row=next(m for m in contexts() if m.get('local_id')==own)
  check('own account messages are published with self non-historical platform messages',own_row.get('self') and own_row['from']==account and not own_row.get('historical'))
  check('own messages with self disabled, stale, non-text and non-automatic Room messages never trigger Agent',not tasks() and not submissions())
  first=insert('auto-one');wait(lambda:completed(first),'automatic MCP reply')
  wait(lambda:len(echoed('自动回复 auto-one'))==1,'own reply read');settled()
  first_message=next(m for m in contexts() if m.get('local_id')==first)
  call=next(x for x in trace() if x.get('kind')=='mcp_result' and x['name']=='messages_send')
  check('whole chain: plugin message reaches Room, chat trigger starts Agent, Agent calls aicat MCP messages_send and the plugin script sends to the contact name it resolved from the client database',task(first)['triggerReason']=='chat' and submissions()==[{'searchName':'小虾新备注','text':'自动回复 auto-one'}] and call['ok'] and call['result']['status']=='sent' and call['result']['result']['confirmation']=='client_script')
  sent=fixture.runtime_events(home/'logs/aicat.log','room message sent')
  check('Agent send is recorded in the runtime log with the Room and a reply_to that names the trigger message',any(e['room']==room_id and e['replyTo']==first_message['msgid'] and e['status']=='sent' for e in sent))
  check('the Agent reply returns to the Room only as a self DB echo and does not trigger again',len(tasks())==1 and len(submissions())==1 and all(m.get('local_id') for m in contexts()))
  held=insert('hold-agent');wait(lambda:completed(held,'running'),'active task')
  follow=insert('release-agent');wait(lambda:completed(held) and completed(follow),'steered messages');settled()
  check('active Room uses existing turn/steer with full trigger messages',any(x.get('method')=='turn/steer' and 'release-agent' in json.dumps(x,ensure_ascii=False) for x in trace()) and len(submissions())==2)
  failed=insert('auth-error');wait(lambda:completed(failed),'MCP rejection')
  check('Agent reply really traverses MCP authentication; rejected calls do not execute the sender',len(submissions())==2 and any(x.get('kind')=='mcp_result' and x['status']==401 for x in trace()))
  recovered=insert('auth-recovered');wait(lambda:completed(recovered),'MCP recovered');settled()
  check('new messages continue after a rejected reply without replaying it',len(submissions())==3)
  mark=len(trace());forged=insert('forged-target');wait(lambda:completed(forged),'forged target');time.sleep(.3)
  check('messages_send to an unknown Room is rejected without reaching the sender',len(submissions())==3 and [x['ok'] for x in trace()[mark:] if x.get('kind')=='mcp_result']==[False] and any(x.get('kind')=='mcp_call' and x['arguments']['target_room_id']=='not-a-room' for x in trace()[mark:]))
  bogus=insert('bogus-reply-to');wait(lambda:completed(bogus),'bogus reply target');settled()
  check('reply_to outside the target Room is dropped while the message is still sent once',len(submissions())==4 and any(e['replyTo']=='wecom-local:not-in-room' for e in fixture.runtime_events(home/'logs/aicat.log','room message reply target ignored')))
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
  check('messages from others never trigger through the self rule',task(peer_cmd)['triggerReason']=='chat')
  id,before,sent_before=own_trigger('#ai own command')
  check('own message matching the self pattern triggers Agent with reason self',task(id)['triggerReason']=='self' and submissions()[-1]=={'searchName':'小虾新备注','text':'自动回复 #ai own command'})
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
  check('Agent reads the single plain message log without journal, outbound ledger or task files',not list(home.glob('rooms/*/messages.jsonl')) and not list(home.glob('rooms/*/outbound')) and not list(home.glob('rooms/*/tasks/*.json')))
  aicat_log=(home/'logs/aicat.log').read_text()
  check('runtime logs contain info and error independently of message history','level=INFO' in aicat_log and base.fixture.BASE64_KEY not in aicat_log)
  assert not errors,errors
  report['tasks']=len(tasks());report['automaticReplies']=len(submissions());report['passed']=True
 finally:
  stop();done.set();release_echo.set();thread.join();db.close();(root/'report.json').write_text(json.dumps(report,indent=2)+'\n');print(root)
if __name__=='__main__':main()
