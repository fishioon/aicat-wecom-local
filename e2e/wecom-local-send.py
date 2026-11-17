import argparse
import concurrent.futures
import hashlib
import importlib.util
import json
import os
from pathlib import Path
import signal
import socket
import sqlite3
import subprocess
import time
import presentation_fixture

spec = importlib.util.spec_from_file_location('local_fixture', Path(__file__).with_name('wecom-local.py'))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def native_proto(text):
    def field(tag, payload):
        n=len(payload)
        size=bytearray()
        while n>=128:
            size.append((n&127)|128)
            n>>=7
        size.append(n)
        return bytes([tag<<3|2])+size+payload
    return field(1,b'\x08\x00'+field(2,field(1,text.encode())))


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', default='bin/aicat-cli-e2e')
    parser.add_argument('--output')
    args = parser.parse_args()
    os.umask(0o077)
    root = Path(args.output or ('build/wecom-local-send-' + time.strftime('%Y%m%d-%H%M%S'))).resolve()
    root.mkdir(parents=True, exist_ok=False)
    home, target = root / 'home', root / 'database'
    home.mkdir()
    target.mkdir()
    binary = Path(args.binary).resolve()
    report = {'passed': False, 'checks': [], 'command': ['python3', __file__, '--binary', str(binary), '--output', str(root)], 'coverage': 'Real MCP authentication and messages_send, Bun host, stock SQLite3MC, encrypted DB/WAL and Room storage; native UI execution replaced at the script boundary. No native UI or real messages.', 'binarySHA256': hashlib.sha256(binary.read_bytes()).hexdigest()}
    process = None
    run = 0
    executor = concurrent.futures.ThreadPoolExecutor(max_workers=3)
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    fixture.write_config(home, port, target)
    fixture.write_credentials(home)
    requests = root/'script-requests.jsonl'
    mode = root/'script-mode'
    mode.write_text('normal')
    script = root/'fake-send'
    script.write_text('#!/usr/bin/python3\nimport json,sys,time\nfrom pathlib import Path\nroot=Path('+repr(str(root))+')\nrequest=json.load(sys.stdin)\nwith (root/"script-requests.jsonl").open("a") as f:f.write(json.dumps(request)+"\\n")\nmode=(root/"script-mode").read_text()\nif mode=="hold":time.sleep(60)\nif mode=="slow":time.sleep(2)\nif mode=="fail":\n print(request["text"]+" "+request["searchName"],file=sys.stderr)\n sys.exit(23)\nprint("submitted")\n')
    script.chmod(0o700)
    plain = root/'plain-fixture.db'
    db = sqlite3.connect(plain)
    db.executescript('PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE message_table(message_id INTEGER PRIMARY KEY,server_id INTEGER,sequence INTEGER,sender_id INTEGER,conversation_id TEXT,content_type INTEGER,send_time INTEGER,flag INTEGER,content BLOB);')
    next_id = 1
    def insert(text, room='test-room', flag=83886080, typ=0, outgoing=False):
        nonlocal next_id
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)',(next_id,next_id,next_id,9007199254740995 if outgoing else 9007199254740997,room,typ,int(time.time()),flag,native_proto(text)))
        next_id += 1
        db.commit()
        fixture.publish(plain,target)
        return 'wecom-local:'+str(next_id-1)
    insert('initial incoming')
    fixture.legacy_cursor(home,target)

    def contexts():
        return [json.loads(line) for file in (home/'rooms').glob('*/context/messages.log') for line in file.read_text().splitlines()]
    def submitted():
        return [json.loads(line) for line in requests.read_text().splitlines()] if requests.exists() else []
    def cursor():
        files=list((home/'state/wecom-local').glob('*/cursor-*.json'))
        return int(json.loads(files[0].read_text())['position']) if files else 0
    def sent_log():
        return fixture.runtime_events(home/'logs/aicat.log','room message sent')
    def wait(fn, description, timeout=30):
        deadline=time.monotonic()+timeout
        while time.monotonic()<deadline:
            if process is not None and process.poll() is not None:
                raise AssertionError('aicat exited')
            if fn():return
            time.sleep(.1)
        raise AssertionError('timeout: '+description)
    def check(name, condition=True):
        assert condition,name
        report['checks'].append(name)
        print('PASS',name,flush=True)
    def start():
        nonlocal process,run
        run+=1
        with (root/('serve-'+str(run)+'.log')).open('w') as log:
            process=subprocess.Popen([str(binary),'serve','--home',str(home)],stdout=log,stderr=subprocess.STDOUT,start_new_session=True,env={**os.environ,**fixture.fixture_env(root,target),'AICAT_E2E_WECOM_SEND_SCRIPT':str(script)})
        wait(lambda:'aicat ready at' in (root/('serve-'+str(run)+'.log')).read_text(),'app ready')
        wait(lambda:cursor()==next_id-1,'DB import')
        time.sleep(.3)
    def stop(crash=False):
        nonlocal process
        if process:
            os.killpg(process.pid,signal.SIGKILL if crash else signal.SIGTERM)
            code=process.wait(timeout=15)
            process=None
            if not crash:assert code==0
    def send(text, reply_to=None, room=None):
        arguments={'target_room_id':room or room_id,'text':text}
        if reply_to is not None:arguments['reply_to']=reply_to
        return fixture.mcp_call(home,port,'messages_send',arguments)
    try:
        start()
        room_id=fixture.room_of(port,'test-room')['id']
        check('missing or wrong MCP authentication cannot execute sender',fixture.mcp_call(home,port,'messages_send',{'target_room_id':room_id,'text':'x'},False)['httpStatus']==401 and fixture.mcp_call(home,port,'messages_send',{'target_room_id':room_id,'text':'x'},'wrong')['httpStatus']==401 and not submitted())
        missing=send('no conversation name')
        check('conversation without a name in the client database returns a non-sent receipt and never runs the script',missing.get('status')!='sent' and not submitted())
        check('unknown target Room and empty text are rejected before scripts',send('x',room='0'*64).get('isError') and send('  ').get('isError') and not submitted())
        presentation_fixture.write(root,target,{'test-room':'唯一测试会话'})
        wait(lambda:any(json.loads(p.read_text()).get('name')=='唯一测试会话' for p in home.glob('rooms/*/presentation.json')),'conversation name')
        log_before=[m['msgid'] for m in contexts()]
        result=send('MCP reply 中文\n第二行')
        check('authenticated messages_send runs the script once with the conversation name resolved by the plugin and returns client_script confirmation',result['status']=='sent' and result['result']['confirmation']=='client_script' and 'messageId' not in result['result'] and submitted()==[{'searchName':'唯一测试会话','text':'MCP reply 中文\n第二行'}] and 'sendTarget' not in fixture.room_of(port,'test-room')['settings'])
        check('Agent sends are recorded only in the runtime log, not in the Room message log',[m['msgid'] for m in contexts()]==log_before and any(e['room']==room_id and e['status']=='sent' for e in sent_log()))
        again=send('MCP reply 中文\n第二行')
        check('each messages_send call sends exactly once without request deduplication',again['status']=='sent' and again['id']!=result['id'] and len(submitted())==2)
        incoming=log_before[0]
        send('reply with valid target',reply_to=incoming)
        send('reply with unknown target',reply_to='wecom-local:999999')
        ignored=fixture.runtime_events(home/'logs/aicat.log','room message reply target ignored')
        check('reply_to is kept only when it names a platform message in the target Room',len(submitted())==4 and [e['replyTo'] for e in ignored]==['wecom-local:999999'] and any(e['replyTo']==incoming for e in sent_log()))
        echo=insert('MCP reply 中文\n第二行',outgoing=True)
        wait(lambda:cursor()==next_id-1,'database echo')
        row=next(m for m in contexts() if m['msgid']==echo)
        check('later DB echo enters the Room as a self platform message from the bound account',row.get('self') and row['from']=='9007199254740995' and not row.get('historical'))
        stop();start()
        check('restart resolves the same conversation name and does not repeat sends',len(submitted())==4)
        mode.write_text('fail');count=len(submitted());failure=send('script failure')
        check('script failure is reported as unknown without leaking text or target',failure['status']=='unknown' and 'script failure' not in failure.get('error','') and '唯一测试会话' not in failure.get('error',''))
        time.sleep(.5)
        check('unknown send is never retried automatically',len(submitted())==count+1)
        mode.write_text('hold');timeout_receipt=send('timed out')
        check('script timeout remains unknown',timeout_receipt['status']=='unknown')
        mode.write_text('normal');stop();start()
        check('timed-out send is not resubmitted after restart',len(submitted())==count+2)
        unnamed=insert('incoming without a name',room='unnamed-room');wait(lambda:fixture.room_of(port,'unnamed-room'),'unnamed Room')
        before=len(submitted());unknown=send('to unnamed',room=fixture.room_of(port,'unnamed-room')['id'])
        check('a Room whose conversation name cannot be resolved is not sent and the script is not executed',unknown.get('status')!='sent' and len(submitted())==before and submitted()[-1]['searchName']=='唯一测试会话')
        mode.write_text('slow');before=len(submitted())
        first=executor.submit(send,'parallel first')
        wait(lambda:len(submitted())==before+1,'first concurrent submission')
        second=executor.submit(send,'parallel second')
        time.sleep(.3);assert len(submitted())==before+1
        assert first.result(timeout=30)['status']=='sent'
        assert second.result(timeout=30)['status']=='sent'
        check('concurrent requests serialize native scripts',len(submitted())==before+2)
        mode.write_text('normal');insert('mobile incoming is not outgoing',flag=131090)
        wait(lambda:cursor()==next_id-1,'mobile incoming direction')
        mobile=next(m for m in contexts() if m.get('local_id')==str(next_id-1))
        check('nested protobuf and 64-bit sender preserve exact text and direction',mobile['text']['content']=='mobile incoming is not outgoing' and not mobile.get('self') and mobile['from']=='9007199254740997')
        check('no outbound ledger, delivery files, durable tasks or message journals are created',not list(home.glob('rooms/*/outbound')) and not list(home.glob('rooms/*/deliveries')) and not list(home.glob('rooms/*/tasks/*')) and not list(home.glob('rooms/*/messages.jsonl')) and all(m.get('local_id') for m in contexts()))
        stop()
        for log in [*root.glob('serve-*.log'),home/'logs/aicat.log']:assert fixture.BASE64_KEY not in log.read_text()
        report['scriptCalls']=len(submitted());report['passed']=True
    except Exception as error:
        report['error']=repr(error)
        raise
    finally:
        stop()
        executor.shutdown(wait=True,cancel_futures=True)
        db.close()
        (root/'report.json').write_text(json.dumps(report,indent=2)+'\n')
        print(root)

if __name__=='__main__':main()
