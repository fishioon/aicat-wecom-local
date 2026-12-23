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
    group_room = 'R:100'
    email='peer+local@example.test'
    peer=9007199254740997
    coworker=9007199254740999
    def write_contacts(unnamed_remark=None, group_name='', work_emails=None, remark='ai.唯一测试会话'):
        remarks = {peer:remark}
        if work_emails is None: work_emails={peer:[email]}
        presentation_fixture.write(root, target, {test_room:'唯一测试会话', group_room:group_name, 'MAIL':'企业邮箱', 'Y:10115':'对外收款'}, colleague_remarks=remarks,
                                   employees=(peer,coworker),extra_names={coworker:'未建会话同事'},work_emails=work_emails,
                                   external_remarks={9007199254740998: ('', unnamed_remark or '')})
    write_contacts(work_emails={})
    next_id = 1
    def insert(text, room=test_room, flag=83886080, typ=0, outgoing=False, raw=None, sender_id=None, confirmed=True):
        nonlocal next_id
        if sender_id is None:
            sender_id = 9007199254740995 if outgoing else (int(room.rsplit('_', 1)[1]) if room.startswith('S:') else 0)
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)',(next_id,next_id if confirmed else 0,next_id,sender_id,room,typ,int(time.time()),flag,raw if raw is not None else native_proto(text)))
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
        return int(fixture.saved_cursor(home) or 0)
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
    def blocked(room, code):
        before=len(submitted())
        receipt=send('must not reach the script',room)
        errors=fixture.runtime_events(home/'logs/aicat.log','room message not confirmed')
        return (receipt.get('status')!='sent' and len(submitted())==before
                and any(e.get('request')==receipt['id'] and code in e.get('error','') for e in errors))
    try:
        start()
        room_id=fixture.room_of(port,test_room)['id']
        check('missing or wrong MCP authentication cannot execute sender',fixture.mcp_call(home,port,'messages_send',{'target_room_id':room_id,'text':'x'},False)['httpStatus']==401 and fixture.mcp_call(home,port,'messages_send',{'target_room_id':room_id,'text':'x'},'wrong')['httpStatus']==401 and not submitted())
        check('a missing employee mailbox logs the cause and does not fall back to the contact name or remark',
              blocked(room_id,'LOCAL_SEND_EMAIL_MISSING') and not submitted())
        check('unknown target Room and empty text are rejected before scripts',send('x',room='0'*32).get('isError') and send('  ').get('isError') and not submitted())
        write_contacts('ai.临时可接入')
        wait(lambda:(fixture.room_of(port,test_room) or {}).get('displayName')=='ai.唯一测试会话','conversation name')
        log_before=[m['msgid'] for m in contexts()]
        result=send('MCP reply 中文\n第二行')
        check('authenticated messages_send runs the script once with the mailbox resolved by the plugin and returns a sent receipt',result['status']=='sent' and submitted()==[{'searchName':email,'text':'MCP reply 中文\n第二行'}] and 'sendTarget' not in fixture.room_of(port,test_room)['settings'])
        check('Agent sends are recorded only in the runtime log, not in the Room message log',[m['msgid'] for m in contexts()]==log_before and any(e['room_id']==room_id and e['status']=='sent' for e in sent_log()))
        skipped = insert('old group message',room=group_room,sender_id=peer)
        wait(lambda:cursor()==next_id-1,'unmarked group skipped')
        check('unmarked groups advance the cursor without creating a Room',
              not fixture.room_of(port,group_room) and all(m['msgid']!=skipped for m in contexts()))
        again=send('MCP reply 中文\n第二行')
        check('a group whose only sender is the employee does not block a private reply',
              again.get('status')=='sent' and len(submitted())==2 and submitted()[1]==submitted()[0])
        check('each messages_send call sends exactly once without request deduplication',again['status']=='sent' and again['id']!=result['id'] and len(submitted())==2)
        write_contacts('ai.临时可接入',group_name='ai.唯一测试会话')
        presentation_fixture.snapshot(root, {group_room:'AI.invalid', 'R:101':' ai.marked'})
        for room in (group_room, 'R:101'):
            insert('invalid remark',room=room,sender_id=peer)
        wait(lambda:cursor()==next_id-1,'non-matching group remarks skipped')
        check('uppercase prefix, leading space and matching public title cannot admit a group',
              not fixture.room_of(port,group_room) and not fixture.room_of(port,'R:101'))
        write_contacts('ai.临时可接入',group_name='ai.唯一测试会话',work_emails={})
        check('the missing email error takes precedence even when another chat has the same title',
              blocked(room_id,'LOCAL_SEND_EMAIL_MISSING'))
        write_contacts('ai.临时可接入')
        presentation_fixture.snapshot(root, {group_room:'ai.claws'})
        allowed=insert('marked group message',room=group_room,sender_id=peer)
        wait(lambda:cursor()==next_id-1,'private group remark')
        group_id=fixture.room_of(port,group_room)['id']
        check('approval starts with new messages and uses the matching private remark for sends',
              [m['msgid'] for m in contexts() if m['roomid']==group_room]==[allowed]
              and send('matched group reply',room=group_id)['status']=='sent' and submitted()[-1]=={'searchName':'ai.claws','text':'matched group reply'})
        presentation_fixture.snapshot(root, {group_room:'ai.唯一测试会话'})
        check('a private group remark identical to a contact name blocks the ambiguous group send',
              blocked(group_id,'LOCAL_SEND_TARGET_AMBIGUOUS'))
        presentation_fixture.snapshot(root, {group_room:'ai.claws','R:104':'ai.CLAWS'})
        check('duplicate group remarks block sends even when the other group has no history',
              blocked(group_id,'LOCAL_SEND_TARGET_AMBIGUOUS'))
        presentation_fixture.snapshot(root, {group_room:'ai.claws'})
        echo=insert('MCP reply 中文\n第二行',outgoing=True)
        wait(lambda:cursor()==next_id-1,'database echo')
        row=next(m for m in contexts() if m['msgid']==echo)
        check('later DB echo enters the Room as a self platform message from the bound account',row['from']=='9007199254740995')
        stop();start()
        check('restart does not repeat prior sends',len(submitted())==3)
        check('reply to an unnamed group searches its full private remark',
              send('group reply',room=group_id)['status']=='sent' and submitted()[-1]=={'searchName':'ai.claws','text':'group reply'})
        presentation_fixture.snapshot(root, {group_room:'ai.改名'})
        check('a remark change resolves the new send target for the same Room',
              fixture.room_of(port,group_room)['id']==group_id and send('renamed group',room=group_id)['status']=='sent'
              and submitted()[-1]['searchName']=='ai.改名')
        snapshot=root/'conv_snapshot'
        snapshot.write_bytes(snapshot.read_bytes()[:4]+b'0'*32+snapshot.read_bytes()[36:])
        check('corrupt snapshot cannot reuse an old group target and does not block private replies',
              blocked(group_id,'LOCAL_SEND_REMARK_MISSING') and send('private during snapshot error')['status']=='sent')
        snapshot.unlink()
        check('missing snapshot cannot authorize a group',blocked(group_id,'LOCAL_SEND_REMARK_MISSING'))
        presentation_fixture.snapshot(root, {})
        check('removal immediately blocks sends from a previously admitted room',blocked(group_id,'LOCAL_SEND_REMARK_MISSING'))
        after_remove=insert('removed group message',room=group_room,sender_id=peer)
        wait(lambda:cursor()==next_id-1,'removed group skipped')
        check('removing a group remark stops incoming messages and outbound sends',
              all(m['msgid']!=after_remove for m in contexts()) and blocked(group_id,'LOCAL_SEND_REMARK_MISSING'))
        write_contacts('ai.临时可接入',group_name='ai.唯一测试会话',work_emails={peer:[email]})
        presentation_fixture.snapshot(root, {group_room:'ai.唯一测试会话'})
        check('a private reply uses the full employee mailbox despite a matching group name, without making the group target safe',
              send('private')['status']=='sent' and submitted()[-1]=={'searchName':email,'text':'private'}
              and blocked(group_id,'LOCAL_SEND_TARGET_AMBIGUOUS'))
        write_contacts('ai.临时可接入',work_emails={peer:[email]},remark='同事改名')
        check('a renamed contact retains the mailbox search',
              send('renamed')['status']=='sent' and submitted()[-1]['searchName']==email)
        write_contacts('ai.临时可接入',work_emails={peer:[email],coworker:[email.upper()]})
        check('the peer mailbox is used directly even if another employee record repeats it',
              send('direct lookup')['status']=='sent' and submitted()[-1]=={'searchName':email,'text':'direct lookup'})
        updated_email='updated@example.test'
        write_contacts('ai.临时可接入',work_emails={peer:[updated_email]})
        check('the next reply uses the current peer mailbox without a stale cached address',
              send('updated')['status']=='sent' and submitted()[-1]=={'searchName':updated_email,'text':'updated'})
        write_contacts('ai.临时可接入',work_emails={peer:[email,'different@example.test']})
        check('the first populated enterprise email field is used as supplied',
              send('first address')['status']=='sent' and submitted()[-1]['searchName']==email)
        write_contacts('ai.临时可接入',work_emails={peer:['employee@intranet']})
        check('the client field passes through without a mailbox format rule',
              send('local domain')['status']=='sent' and submitted()[-1]['searchName']=='employee@intranet')
        write_contacts('ai.临时可接入',work_emails={peer:['']},remark='同事有备注')
        check('an empty field after an earlier successful send logs the missing mailbox and never opens the client',
              blocked(room_id,'LOCAL_SEND_EMAIL_MISSING'))
        write_contacts('ai.临时可接入',work_emails={peer:[email]})
        mode.write_text('fail');count=len(submitted());failure=send('script failure')
        check('script failure is reported as unknown without leaking text or target',failure['status']=='unknown' and 'script failure' not in failure.get('error','') and '唯一测试会话' not in failure.get('error',''))
        check('the mailbox stays out of receipts, logs and Room data',email not in str(failure)
              and email not in (home/'logs/aicat.log').read_text()
              and all(email not in p.read_text() for p in (home/'rooms').rglob('*') if p.is_file()))
        write_contacts('ai.临时可接入')
        time.sleep(.5)
        check('unknown send is never retried automatically',len(submitted())==count+1)
        mode.write_text('hold');timeout_receipt=send('timed out')
        check('script timeout remains unknown',timeout_receipt['status']=='unknown')
        mode.write_text('normal');stop();start()
        check('timed-out send is not resubmitted after restart',len(submitted())==count+2)
        insert('admitted while the remark exists',room=unnamed_room)
        wait(lambda:fixture.room_of(port,unnamed_room),'new Room before remark removal')
        write_contacts('ai.唯一测试会话')
        external_id=fixture.room_of(port,unnamed_room)['id']
        check('matching contact remarks do not change the internal employee mailbox',
              send('internal')['status']=='sent' and submitted()[-1]['searchName']==email)
        check('an external reply reads the current remark using the unchanged original room ID',
              send('external',room=external_id)['status']=='sent' and submitted()[-1]['searchName']=='ai.唯一测试会话')
        write_contacts('普通备注好友')
        check('an external reply uses a plain non-ai remark when set',
              send('plain remark',room=external_id)['status']=='sent' and submitted()[-1]['searchName']=='普通备注好友')
        presentation_fixture.write(root, target, {test_room:'唯一测试会话', group_room:'', unnamed_room:'', 'MAIL':'企业邮箱', 'Y:10115':'对外收款'},
                                   colleague_remarks={peer:'ai.唯一测试会话'},
                                   employees=(peer,coworker), work_emails={peer:[email]},
                                   extra_names={coworker:'未建会话同事', 9007199254740998:'无备注新好友'},
                                   external_remarks={9007199254740998: ('', '')})
        check('an external reply without any remark falls back to the contact display name',
              send('no remark',room=external_id)['status']=='sent' and submitted()[-1]['searchName']=='无备注新好友')
        write_contacts()
        check('an external reply without remark or name is blocked before executing scripts',
              blocked(external_id,'LOCAL_SEND_TARGET_UNKNOWN'))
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
        check('MAIL and Y:<id> are admitted as read-only system rooms with structured info',fixture.room_of(port,'MAIL')['room']['type']=='system' and mail_msg['msgtype']=='system' and mail_msg['system']['title']=='账户验证' and fixture.room_of(port,'Y:10115')['room']['type']=='system' and pay_msg['msgtype']=='system' and pay_msg['system']['amount_fen']==100)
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
        mobile=next(m for m in contexts() if m.get('msgid')=='wecom-local:'+str(next_id-1))
        check('nested protobuf and 64-bit sender preserve exact text and direction',mobile['text']['content']=='mobile incoming is not outgoing' and mobile['from']=='9007199254740997')
        workspace=home/'rooms'/room_id
        (workspace/'output').mkdir(exist_ok=True)
        files={'示例，信件 #1 + 50%25.html':b'<!doctype html>'+b'x'*6691,'原始.bin':b'not an image\x00'+b'x'*(11<<20),'动图.gif':base64.b64decode('R0lGODlhBAADAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACAAAACwAAAAABAADAID/AAAAAP8CA4SPVgAh+QQADAAAACwAAAAABAADAID/AAAAAP8CA4yPVgA7')}
        def file_payload(name,content):
            return (presentation_fixture.field(2,name.encode())+b'\x20'+presentation_fixture.varint(len(content))
                    +presentation_fixture.field(10,hashlib.md5(content).hexdigest().encode()))
        for name,content in files.items():
            file=workspace/'output'/name;file.write_bytes(content)
            identity=file.stat()
            raw=file_payload(name,content)
            insert('',typ=102,outgoing=True,raw=raw)
            before=len(submitted())
            pending=executor.submit(fixture.mcp_call,home,port,'messages_send',{'target_room_id':room_id,'file':{'path':'output/'+name}})
            wait(lambda:len(submitted())==before+1,'file submission')
            sent_path=Path(submitted()[-1]['filePath'])
            insert('',typ=102,outgoing=True,raw=raw,confirmed=False)
            insert('',typ=102,raw=raw)
            insert('',room=group_room,typ=102,outgoing=True,raw=raw)
            insert('',typ=102,outgoing=True,raw=raw[:-32]+b'0'*32)
            time.sleep(.7)
            check('client can still open the original after script exit: '+name,
                  sent_path==file and sent_path.read_bytes()==content and not pending.done())
            if name.endswith('.gif'):
                echo=insert('',typ=29,outgoing=True,raw=presentation_fixture.field(6,hashlib.md5(content).hexdigest().encode()))
            else:
                echo=insert('',typ=102,outgoing=True,raw=raw)
            result=pending.result(timeout=20)
            check('only a matching new outgoing attachment confirms the submission: '+name+' '+json.dumps(result,ensure_ascii=False),
                  result.get('status')=='sent' and result.get('msgid')==echo and os.path.samestat(identity,file.stat())
                  and len(submitted())==before+1 and submitted()[-1]['searchName']==email and file.read_bytes()==content)
        presentation_fixture.snapshot(root,{group_room:'ai.附件验收'})
        name='示例，信件 #1 + 50%25.html'
        original=home/'rooms'/group_id/'output'/name
        original.parent.mkdir(exist_ok=True)
        original.write_bytes(files[name])
        before=len(submitted())
        pending=executor.submit(fixture.mcp_call,home,port,'messages_send',{'target_room_id':group_id,'file':{'path':'output/'+name}})
        wait(lambda:len(submitted())==before+1,'group attachment submission')
        unconfirmed=Path(submitted()[-1]['filePath'])
        insert('',room=group_room,typ=102,outgoing=True,confirmed=False,raw=file_payload(name,files[name]))
        result=pending.result(timeout=20)
        check('a group attachment without a server ID remains unknown and available, with no retry',
              result.get('status')=='unknown' and not result.get('msgid') and len(submitted())==before+1
              and submitted()[-1]['searchName']=='ai.附件验收' and unconfirmed==original and unconfirmed.read_bytes()==files[name])
        outside=root/'outside.bin';outside.write_bytes(b'outside')
        (workspace/'other-room').symlink_to(original.parent,target_is_directory=True)
        (workspace/'outside-link').symlink_to(outside)
        (workspace/'directory').mkdir()
        os.mkfifo(workspace/'pipe')
        before=len(submitted())
        (workspace/'空文件.dat').touch()
        for name in ('空文件.dat','../outside.bin',str(outside),'outside-link','other-room/示例，信件 #1 + 50%25.html','directory','pipe','missing.bin'):
            result=fixture.mcp_call(home,port,'messages_send',{'target_room_id':room_id,'file':{'path':name}})
            check('invalid file is rejected before executing the script: '+name,result.get('status')!='sent' and len(submitted())==before)
        result=fixture.mcp_call(home,port,'messages_send',{'target_room_id':room_id,'image':{'path':'动图.gif'}})
        check('the old image MCP argument is removed',result.get('isError') and len(submitted())==before)
        stop()
        def configure_patterns(direct, group):
            config=json.loads((home/'aicat.yaml').read_text())
            config['extensions']['wecom-local:local']['settings']={'direct_remark_pattern':direct,'group_remark_pattern':group}
            (home/'aicat.yaml').write_text(json.dumps(config))
        configure_patterns(r'^ok\.(new|employee)$', r'^team\.(reviewed|support)$')
        write_contacts('ok.new', remark='okXname')
        presentation_fixture.snapshot(root,{group_room:'teamXwrong'})
        start()
        check('restart preserves the Room original and no upload directory was created',
              original.read_bytes()==files[original.name] and not list((home/'state').rglob('uploads')))
        skipped=[insert('wrong colleague remark'),insert('wrong group remark',room=group_room,sender_id=peer),insert('self in excluded chat',outgoing=True)]
        admitted=[insert('matching contact',room=unnamed_room),insert('self in matching chat',room=unnamed_room,outgoing=True)]
        wait(lambda:cursor()==next_id-1,'regular expressions')
        check('direct regex checks peer remarks on incoming and self messages, respecting escaped dots',
              all(m['msgid'] not in skipped for m in contexts()) and all(any(m['msgid']==id for m in contexts()) for id in admitted)
              and blocked(group_id,'LOCAL_SEND_REMARK_MISSING'))
        write_contacts('plain', remark='ok.employee')
        presentation_fixture.snapshot(root,{group_room:'team.reviewed'})
        admitted=[insert('matching employee'),insert('matching group',room=group_room,sender_id=peer)]
        wait(lambda:cursor()==next_id-1,'updated remarks')
        check('matching employee and group remarks resume sync without replay',
              all(m['msgid'] not in skipped for m in contexts()) and all(any(m['msgid']==id for m in contexts()) for id in admitted)
              and send('custom group',room=group_id)['status']=='sent' and submitted()[-1]['searchName']=='team.reviewed')
        stop()
        configure_patterns('', '')
        presentation_fixture.snapshot(root,{group_room:'ai.group'})
        start()
        rejected=insert('all groups disabled',room=group_room,sender_id=peer)
        admitted=insert('all private chats',room=unnamed_room)
        wait(lambda:cursor()==next_id-1,'explicitly empty patterns')
        check('empty patterns allow all private chats but stop group sync and sends',
              all(m['msgid']!=rejected for m in contexts()) and any(m['msgid']==admitted for m in contexts())
              and blocked(group_id,'LOCAL_SEND_REMARK_MISSING'))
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
