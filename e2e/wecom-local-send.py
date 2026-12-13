import argparse
import base64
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
    test_room = 'S:9007199254740995_9007199254740997'
    unnamed_room = 'S:9007199254740995_9007199254740998'
    def write_contacts(unnamed_remark=None):
        remarks = {9007199254740997:'ai.唯一测试会话'}
        presentation_fixture.write(root, target, {test_room:'唯一测试会话', 'MAIL':'企业邮箱', 'Y:10115':'对外收款'}, colleague_remarks=remarks, employees=tuple(remarks),
                                   external_remarks={9007199254740998: ('', unnamed_remark or '')})
    write_contacts()
    (target / 'session.db').unlink()
    next_id = 1
    def insert(text, room=test_room, flag=83886080, typ=0, outgoing=False, raw=None):
        nonlocal next_id
        sender_id = 9007199254740995 if outgoing else (int(room.rsplit('_', 1)[1]) if room.startswith('S:') else 0)
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)',(next_id,next_id,next_id,sender_id,room,typ,int(time.time()),flag,raw if raw is not None else native_proto(text)))
        next_id += 1
        db.commit()
        fixture.publish(plain,target)
        return 'wecom-local:'+str(next_id-1)
    insert('initial incoming')
    fixture.seed_cursor(home,target)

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
        wait(lambda:any(event.get('phase') == 'connected' and event.get('channel') == 'wecom-local'
                        for event in fixture.runtime_events(root/('serve-'+str(run)+'.log'), 'message channel status')),
             'WeCom channel connected')
    def stop(crash=False):
        nonlocal process
        if process:
            os.killpg(process.pid,signal.SIGKILL if crash else signal.SIGTERM)
            code=process.wait(timeout=15)
            process=None
            if not crash:assert code==0
    def send(text, room=None):
        arguments={'target_room_id':room or room_id,'text':text}
        return fixture.mcp_call(home,port,'messages_send',arguments)
    try:
        start()
        room_id=fixture.room_of(port,test_room)['id']
        check('missing or wrong MCP authentication cannot execute sender',fixture.mcp_call(home,port,'messages_send',{'target_room_id':room_id,'text':'x'},False)['httpStatus']==401 and fixture.mcp_call(home,port,'messages_send',{'target_room_id':room_id,'text':'x'},'wrong')['httpStatus']==401 and not submitted())
        missing=send('no conversation name')
        check('conversation without a name in the client database returns a non-sent receipt and never runs the script',missing.get('status')!='sent' and not submitted())
        check('unknown target Room and empty text are rejected before scripts',send('x',room='0'*64).get('isError') and send('  ').get('isError') and not submitted())
        write_contacts('ai.临时可接入')
        wait(lambda:any(json.loads(p.read_text()).get('name')=='ai.唯一测试会话' for p in home.glob('rooms/*/presentation.json')),'conversation name')
        log_before=[m['msgid'] for m in contexts()]
        result=send('MCP reply 中文\n第二行')
        check('authenticated messages_send runs the script once with the conversation name resolved by the plugin and returns client_script confirmation',result['status']=='sent' and result['result']['confirmation']=='client_script' and 'messageId' not in result['result'] and submitted()==[{'searchName':'ai.唯一测试会话','text':'MCP reply 中文\n第二行'}] and 'sendTarget' not in fixture.room_of(port,test_room)['settings'])
        check('Agent sends are recorded only in the runtime log, not in the Room message log',[m['msgid'] for m in contexts()]==log_before and any(e['room']==room_id and e['status']=='sent' for e in sent_log()))
        again=send('MCP reply 中文\n第二行')
        check('each messages_send call sends exactly once without request deduplication',again['status']=='sent' and again['id']!=result['id'] and len(submitted())==2)
        echo=insert('MCP reply 中文\n第二行',outgoing=True)
        wait(lambda:cursor()==next_id-1,'database echo')
        row=next(m for m in contexts() if m['msgid']==echo)
        check('later DB echo enters the Room as a self platform message from the bound account',row.get('self') and row['from']=='9007199254740995' and not row.get('historical'))
        stop();start()
        check('restart resolves the same conversation name and does not repeat sends',len(submitted())==2)
        mode.write_text('fail');count=len(submitted());failure=send('script failure')
        check('script failure is reported as unknown without leaking text or target',failure['status']=='unknown' and 'script failure' not in failure.get('error','') and '唯一测试会话' not in failure.get('error',''))
        time.sleep(.5)
        check('unknown send is never retried automatically',len(submitted())==count+1)
        mode.write_text('hold');timeout_receipt=send('timed out')
        check('script timeout remains unknown',timeout_receipt['status']=='unknown')
        mode.write_text('normal');stop();start()
        check('timed-out send is not resubmitted after restart',len(submitted())==count+2)
        insert('admitted while the remark exists',room=unnamed_room)
        wait(lambda:fixture.room_of(port,unnamed_room),'new Room before remark removal')
        write_contacts()
        before=len(submitted());unknown=send('to unnamed',room=fixture.room_of(port,unnamed_room)['id'])
        check('a Room whose conversation name cannot be resolved is not sent and the script is not executed',unknown.get('status')!='sent' and len(submitted())==before and submitted()[-1]['searchName']=='ai.唯一测试会话')
        insert('',room='MAIL',typ=10,raw=b'\x0a\x17noreply@example.invalid\x1a\x0c\xe8\xb4\xa6\xe6\x88\xb7\xe9\xaa\x8c\xe8\xaf\x81')
        insert('',room='Y:10115',typ=539,raw=b'\x18\x64\x72\x16\xe6\x94\xb6\xe6\xac\xbe\xe9\x80\x9a\xe7\x9f\xa5\xef\xbc\x9a1.00\xe5\x85\x83')
        insert('',room='Y:10291',typ=539,raw=b'\x72\x07Receipt')
        wait(lambda:fixture.room_of(port,'MAIL') and fixture.room_of(port,'Y:10115'),'system notification rooms admitted')
        wait(lambda:(fixture.room_of(port,'Y:10115') or {}).get('displayName')=='对外收款'
             and (fixture.room_of(port,'Y:10291') or {}).get('displayName')=='应用通知 · 10291',
             'app Rooms use platform names with a notification label fallback')
        for conversation in ('Y:10115', 'Y:10291'):
            summary = fixture.room_of(port, conversation)
            details = fixture.http_json(port, '/api/rooms/' + summary['id'])
            assert details['conversation'] == conversation and details['displayName'] == summary['displayName']
        check('app Room list and details show the platform name or notification label and retain the application IDs')
        mail_msg=next(m for m in contexts() if m['roomid']=='MAIL')
        pay_msg=next(m for m in contexts() if m['roomid']=='Y:10115')
        check('MAIL and Y:<id> are admitted as read-only system rooms with structured info',mail_msg['room_type']=='system' and mail_msg['msgtype']=='system' and mail_msg['info']['title']=='账户验证' and pay_msg['room_type']=='system' and pay_msg['msgtype']=='system' and pay_msg['info']['amount_fen']==100)
        before=len(submitted())
        mail_send=send('do not send to mail',room=fixture.room_of(port,'MAIL')['id'])
        app_send=send('do not send to app',room=fixture.room_of(port,'Y:10115')['id'])
        check('outbound sends to MAIL and Y:<id> system rooms are rejected before executing scripts',mail_send.get('status')!='sent' and app_send.get('status')!='sent' and len(submitted())==before and (home/'logs/aicat.log').read_text().count('LOCAL_SEND_TARGET_UNSUPPORTED')>=2)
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
        workspace=home/'rooms'/room_id
        files={'原始.bin':b'not an image\x00'+b'x'*(11<<20),'空文件.dat':b'','动图.gif':base64.b64decode('R0lGODlhBAADAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACAAAACwAAAAABAADAID/AAAAAP8CA4SPVgAh+QQADAAAACwAAAAABAADAID/AAAAAP8CA4yPVgA7')}
        for name,content in files.items():
            file=workspace/name;file.write_bytes(content)
            before=len(submitted())
            result=fixture.mcp_call(home,port,'messages_send',{'target_room_id':room_id,'file':{'path':name}})
            check('file MCP forwards the original path without format or size restrictions: '+name+' '+json.dumps(result,ensure_ascii=False),
                  result.get('status')=='sent' and result['result']['confirmation']=='client_script'
                  and len(submitted())==before+1 and submitted()[-1]=={'searchName':'ai.唯一测试会话','filePath':str(file)}
                  and file.read_bytes()==content)
        outside=root/'outside.bin';outside.write_bytes(b'outside')
        (workspace/'outside-link').symlink_to(outside)
        (workspace/'directory').mkdir()
        os.mkfifo(workspace/'pipe')
        before=len(submitted())
        for name in ('../outside.bin',str(outside),'outside-link','directory','pipe','missing.bin'):
            result=fixture.mcp_call(home,port,'messages_send',{'target_room_id':room_id,'file':{'path':name}})
            check('invalid file is rejected before executing the script: '+name,result.get('status')!='sent' and len(submitted())==before)
        result=fixture.mcp_call(home,port,'messages_send',{'target_room_id':room_id,'image':{'path':'动图.gif'}})
        check('the old image MCP argument is removed',result.get('isError') and len(submitted())==before)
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
