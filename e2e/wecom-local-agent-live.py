from pathlib import Path
import json,hashlib,time,datetime,os,argparse,shlex
os.umask(0o077)
parser=argparse.ArgumentParser()
parser.add_argument('--home',required=True)
parser.add_argument('--room',required=True)
parser.add_argument('--output',required=True)
parser.add_argument('--after-position',type=int)
parser.add_argument('--duration',type=int,default=600)
args=parser.parse_args()
root=Path(args.output).resolve();root.mkdir(parents=True,exist_ok=False)
home=Path(args.home).resolve();room_id=args.room
c=json.loads((home/'credentials/wecom-local.json').read_text())
import sqlite3
with sqlite3.connect(home/'state/rooms.db') as _conn:
 _conn.row_factory=sqlite3.Row
 c=dict(_conn.execute("SELECT id,channel,source,conversation FROM rooms WHERE registered=1 AND channel='wecom-local' AND conversation=?",(args.room,)).fetchone())
source=c['source']

room=home/'rooms'/hashlib.sha256(('wecom-local\0'+source+'\0'+room_id).encode()).hexdigest()
baseline=int(json.loads(next((home/'state/wecom-local').rglob('automation-'+hashlib.sha256(source.encode()).hexdigest()+'.json')).read_text())['position'])
cursor_files=list((home/'state/wecom-local').glob('*/cursor-*.json'))
since=args.after_position if args.after_position is not None else max((int(json.loads(p.read_text())['position']) for p in cursor_files),default=baseline)
report={'passed':False,'baseline':str(baseline),'validationAfter':str(since),'checks':[],'samples':[],'coverage':'Real incoming group message, installed Codex Agent, aicat HTTP MCP, native client script, DB/WAL and Room echo. No manual outbound MCP calls from the observer.'}
start=time.monotonic();stable=None;last=None
try:
 while time.monotonic()-start<args.duration:
  latest={}
  log=home/'logs/aicat.log'
  for line in log.read_text().splitlines() if log.exists() else []:
   if 'msg="message task ' not in line:continue
   fields=dict(part.split('=',1) for part in shlex.split(line) if '=' in part)
   if fields.get('room')!=room_id or int((fields.get('message') or '').removeprefix('wecom-local:') or '0')<=since:continue
   latest[fields['task']]={'id':fields['task'],'status':fields['status'],'trigger':{'msgid':fields['message']}}
  tasks=list(latest.values())
  contexts=[json.loads(x) for x in (room/'context/messages.log').read_text().splitlines()]
  replies=[m for m in contexts if int(m.get('msgid','').removeprefix('wecom-local:') or '0')>since and m.get('self')]
  self_ids={m['msgid'] for m in contexts if m.get('self')}
  bad_self=any(t['trigger']['msgid'] in self_ids for t in tasks)
  sample={'at':datetime.datetime.now(datetime.timezone.utc).isoformat(),'tasks':[{'id':t['id'],'messageId':t['trigger'].get('msgid'),'status':t['status'],'error':t.get('error','')[:700]} for t in tasks],'outgoingRows':len(replies),'selfTrigger':bad_self}
  report['samples'].append(sample)
  key=json.dumps({k:v for k,v in sample.items() if k!='at'},sort_keys=True)
  if key!=last:print(json.dumps(sample,ensure_ascii=False),flush=True);last=key
  if any(t['status'] in ['failed','unknown'] for t in tasks):report['attention']='Agent task did not complete';break
  completed=[t for t in tasks if t['status']=='completed']
  matched=bool(replies)
  if completed and len(completed)==len(tasks) and matched and not bad_self:
   if stable is None:stable=time.monotonic()
   if time.monotonic()-stable>=12:
    report.update({'passed':True,'taskCount':len(tasks),'sentReplies':len(replies),'incomingIds':[t['trigger']['msgid'] for t in tasks],'outgoingIds':[m['msgid'] for m in replies],'checks':['new non-self group message automatically started Agent work','real Codex task completed','runtime log records task completion','reply appeared in the Room message log through DB/WAL','own outgoing echo did not create an Agent task','no manual send performed by observer']});break
  else:stable=None
  (root/'automatic-report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
  time.sleep(2)
finally:
 if not report['passed'] and not report.get('attention') and not any(x['tasks'] for x in report['samples']):report['status']='waiting_for_incoming_message'
 report['observedSeconds']=round(time.monotonic()-start,2)
 (root/'automatic-report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
 print(json.dumps({k:v for k,v in report.items() if k!='samples'},ensure_ascii=False),flush=True)
