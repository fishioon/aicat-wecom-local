import argparse
import runpy
import base64
from concurrent.futures import ThreadPoolExecutor, TimeoutError
import hashlib
import http.client
import json
import os
from pathlib import Path
import signal
import socket
import sqlite3
import struct
import subprocess
import time
import shlex
import urllib.error
import urllib.request
import presentation_fixture

INPUT = bytes.fromhex('00112233445566778899aabbccddeeff')
BASE64_KEY = base64.b64encode(INPUT).decode()

def rc4(key, data):
    state = list(range(256))
    j = 0
    for i in range(256):
        j = (j + state[i] + key[i % len(key)]) % 256
        state[i], state[j] = state[j], state[i]
    i = j = 0
    out = bytearray()
    for byte in data:
        i = (i + 1) % 256
        j = (j + state[i]) % 256
        state[i], state[j] = state[j], state[i]
        out.append(byte ^ state[(state[i] + state[j]) % 256])
    return bytes(out)

def derive(value):
    pad = bytes.fromhex('28bf4e5e4e758a4164004e56fffa01082e2e00b6d0683e802f0ca9fe6453697a')
    user = (value[:32] + pad)[:32]
    digest = hashlib.md5(pad).digest()
    for _ in range(50): digest = hashlib.md5(digest).digest()
    owner = user
    for i in range(20): owner = rc4(bytes(b ^ i for b in digest), owner)
    digest = hashlib.md5(user + owner).digest()
    for _ in range(50): digest = hashlib.md5(digest).digest()
    return digest

KEY = derive(INPUT)


def proto(text):
    body = text.encode()
    n, size = len(body), bytearray()
    while n >= 128:
        size.append((n & 127) | 128)
        n >>= 7
    size.append(n)
    return b'\x0a' + size + body


def media_envelope(kind, digest):
    def tlv(tag, value):
        return bytes((tag, len(value))) + value

    def integer(value):
        return tlv(2, bytes((value,)))

    descriptor = (
        integer(0) + integer(1) + integer(2) + integer(3) + integer(4)
        + tlv(4, b'927c0dc6-9231-4c63-adfd-1cb72e197425')
        + integer(0) + tlv(2, b'\x00\x80') + tlv(4, bytes.fromhex(digest))
        + integer(kind) + integer(0)
    )
    return tlv(48, integer(2) + tlv(4, tlv(48, descriptor)) + tlv(4, b'')).hex()


def encrypt_page(data, number):
    key = hashlib.md5(KEY + struct.pack('<I', number) + b'sAlT').hexdigest()
    z, words = number + 1, []
    for _ in range(4):
        q = z // 52774
        z = 40692 * (z - 52774 * q) - 3791 * q
        if z < 0:
            z += 2147483399
        words.append(z)
    iv = hashlib.md5(struct.pack('<4I', *words)).hexdigest()

    def aes(value):
        return subprocess.run(['openssl', 'enc', '-aes-128-cbc', '-K', key, '-iv', iv, '-nopad'], input=value, capture_output=True, check=True).stdout
    if number != 1:
        return aes(data)
    result = bytearray(aes(data[:16]) + aes(data[16:]))
    result[8:16], result[16:24] = result[16:24], data[16:24]
    return bytes(result)


def checksum(data, big, a=0, b=0):
    values = struct.unpack(('>' if big else '<') + 'I' * (len(data) // 4), data)
    for x, y in zip(values[::2], values[1::2]):
        a = (a + x + b) & 0xffffffff
        b = (b + y + a) & 0xffffffff
    return a, b


def publish(db, target):
    plain = db.read_bytes()
    size = int.from_bytes(plain[16:18], 'big')
    encrypted = b''.join(encrypt_page(plain[i:i+size], i//size+1) for i in range(0, len(plain), size))
    wal = bytearray(Path(str(db) + '-wal').read_bytes())
    if wal:
        big = int.from_bytes(wal[:4], 'big') == 0x377f0683
        a, b = checksum(wal[:24], big)
        wal[24:32] = struct.pack('>2I', a, b)
        for start in range(32, len(wal), size + 24):
            number = int.from_bytes(wal[start:start+4], 'big')
            wal[start+24:start+24+size] = encrypt_page(wal[start+24:start+24+size], number)
            a, b = checksum(wal[start:start+8], big, a, b)
            a, b = checksum(wal[start+24:start+24+size], big, a, b)
            wal[start+16:start+24] = struct.pack('>2I', a, b)
    for name, data in [('message.db', encrypted), ('message.db-wal', wal)]:
        destination = target / name
        if os.name == 'nt' and destination.exists():
            current = destination.read_bytes()
            if current == data:
                continue
            if name == 'message.db-wal' and data.startswith(current):
                with destination.open('ab') as stream:
                    stream.write(data[len(current):])
                continue
        temporary = target / (name + '.next')
        temporary.write_bytes(data)
        temporary.replace(destination)


def fixture_env(root, target, account='9007199254740995'):
    script = root / 'profile-fixture.ts'
    script.write_text('const profile='+json.dumps({'accountId':account,'dataDir':str(target),'key':BASE64_KEY,
                                                   'conversationSnapshot':str(root/'conv_snapshot'),'imageCacheDirectory':str(root/'image-cache')})+'; console.log(JSON.stringify(profile));')
    return {'AICAT_E2E_WECOM_INITIALIZER':str(script),'AICAT_E2E_BACKGROUND':'1'}


def account_state(home):
    return home / 'state/channels/wecom-local' / hashlib.sha256(b'9007199254740995').hexdigest()


def write_config(home, port, target, enabled=True, codex=None, account='9007199254740995'):
    value={'gateway':{'addr':'127.0.0.1:'+str(port)},'systemProxy':{'enabled':False},'extensions':{'traffic':{'enabled':False},'wecom-local':{'enabled':False}}}
    if enabled and not (account_state(home)/'account.json').exists():
        write_credentials(home, account=account, target=target)
    key='channel@wecom:'+account
    value['extensions'][key]={'enabled':enabled,'channel':{'plugin_id':'wecom-local','channel_id':'wecom','account_id':account}}
    value['roomDefaults']={'automatic':False}
    if codex:
        fixture_dir = Path(os.environ.get('AICAT_E2E_FIXTURES', Path(__file__).resolve().parents[2] / 'aicat/e2e/fixtures'))
        (codex.parent/'codex-protocol.cjs').write_bytes((fixture_dir/'codex-protocol.cjs').read_bytes())
        installer = os.environ.get('AICAT_E2E_INSTALLER', str(fixture_dir.parents[1] / 'bin/install-plugin-e2e'))
        providers = subprocess.check_output(['node', '-e', """
            const [, fixtures, root, home, installer, executable] = process.argv;
            console.log(JSON.stringify(require(fixtures + '/room-provider.cjs').seedRoomProvider(home)));
            const {startWithCodex} = require(fixtures + '/codex-launcher.cjs');
            const exec = require('node:util').promisify(require('node:child_process').execFile);
            delete process.env.AICAT_E2E_PLUGIN_VERSION;
            startWithCodex(root, env => exec(installer, [home, 'codex'], {env}), async () => {}, executable);
        """, str(fixture_dir), str(codex.parent), str(home), installer, str(codex)])
        value['providers']=json.loads(providers)
        value['roomDefaults']['agent']='codex'
        value['extensions']['codex']={'defaultModel':'fixture/room-a'}
    (home/'aicat.yaml').write_text(json.dumps(value))


def write_credentials(home, key=None, account=None, target=None):
    file=account_state(home)/'account.json'
    profile={'accountId':account,'dataDir':str(target)} if target else json.loads(file.read_text())
    file.parent.mkdir(mode=0o700,exist_ok=True,parents=True)
    temporary=file.with_suffix('.next')
    temporary.write_text(json.dumps({**profile,'key':BASE64_KEY if key is None else key}))
    temporary.chmod(0o600)
    temporary.replace(file)


def http_json(port, path, body=None, method=None):
    request=urllib.request.Request('http://127.0.0.1:'+str(port)+path,None if body is None else json.dumps(body).encode(),{'Content-Type':'application/json'},method=method)
    with urllib.request.urlopen(request,timeout=30) as response:
        data=response.read()
        return json.loads(data) if data else response.status


def room_of(port, conversation):
    return next((r for r in http_json(port,'/api/rooms') if r['conversation']==conversation),None)


def configure_room(port, conversation, **patch):
    room=room_of(port,conversation)
    settings={**room['settings'],**patch}
    assert http_json(port,'/api/rooms/'+room['id']+'/settings',settings,'PUT')==204
    return room['id']


def trigger(chat=False, regex=None, self_pattern=None):
    return {'chat':{'enabled':chat},'regex':{'enabled':regex is not None,'pattern':regex or ''},'self':{'enabled':self_pattern is not None,'pattern':self_pattern or ''}}


def runtime_events(log, message):
    result=[]
    if not log.exists():
        return result
    for line in log.read_text().splitlines():
        if 'msg="'+message not in line:
            continue
        result.append(dict(part.split('=',1) for part in shlex.split(line) if '=' in part))
    return result



def agent_inputs(trace):
    completed={(e['pid'],e['params']['turn']['id']):e['params']['turn']['status']
               for e in trace if e.get('method')=='turn/completed'}
    return [dict(message=m['msgid'],room_id=e['roomID'],status=completed.get((e['pid'],e['turnId']),'running'))
            for e in trace if e.get('method') in ('turn/start','turn/steer')
            for m in json.loads(e['params']['input'][0]['text'])['trigger_messages']]


def mcp_call(home, port, name, arguments, token=None):
    body=json.dumps({'jsonrpc':'2.0','id':'test','method':'tools/call','params':{'name':name,'arguments':arguments}}).encode()
    headers={'Content-Type':'application/json','Accept':'application/json, text/event-stream'}
    if token is not False:
        headers['Authorization']='Bearer '+(token or (home/'credentials/mcp-token').read_text().strip())
    url = 'http://127.0.0.1:'+str(port)+'/mcp'
    init = json.dumps({'jsonrpc':'2.0','id':'init','method':'initialize','params':{
        'protocolVersion':'2025-06-18','capabilities':{},'clientInfo':{'name':'wecom-local-e2e','version':'1'}
    }}).encode()
    try:
        connection = http.client.HTTPConnection('127.0.0.1', port, timeout=15)
        try:
            connection.request('POST', '/mcp', init, headers)
            with connection.getresponse() as response:
                payload = response.read()
                if response.status != 200:
                    return {'httpStatus': response.status}
                assert 'result' in json.loads(payload)
                headers['Mcp-Session-Id'] = response.headers['Mcp-Session-Id']
        finally:
            connection.close()
        request = urllib.request.Request(url, body, headers)
        with urllib.request.urlopen(request,timeout=125) as response:
            value=json.load(response)
    except urllib.error.HTTPError as error:
        return {'httpStatus':error.code}
    assert 'error' not in value,value
    result=value['result']
    if result.get('isError'):
        return {'isError':True,'text':result['content'][0]['text']}
    return result.get('structuredContent') or json.loads(result['content'][0]['text'])


def seed_cursor(home, target, account='9007199254740995', position='0', baseline=None):
    with sqlite3.connect(home / 'state/rooms.db') as db:
        db.execute("""create table if not exists channel_cursors (
          channel_id text not null, account_id text not null, source text not null, cursor text not null,
          primary key(channel_id,account_id,source))""")
        db.execute("""insert into channel_cursors(channel_id,account_id,source,cursor)
          values('wecom',?,'wecom-local',?) on conflict(channel_id,account_id,source)
          do update set cursor=excluded.cursor""",(account,str(position)))


def saved_cursor(home):
    if not (home / 'state/rooms.db').exists():
        return None
    with sqlite3.connect(home / 'state/rooms.db') as db:
        if not db.execute("select 1 from sqlite_master where type='table' and name='channel_cursors'").fetchone():
            return None
        row = db.execute("select cursor from channel_cursors where channel_id='wecom' and source='wecom-local' and account_id='9007199254740995'").fetchone()
        return row[0] if row and row[0] else None


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', default='bin/aicat-cli')
    parser.add_argument('--output')
    args = parser.parse_args()
    root = Path(args.output or ('build/wecom-local-e2e-' + time.strftime('%Y%m%d-%H%M%S'))).resolve()
    root.mkdir(parents=True, exist_ok=False)
    root.chmod(0o700)
    binary = Path(args.binary).resolve()
    home, target = root / 'home', root / 'database'
    home.mkdir(mode=0o700)
    target.mkdir(mode=0o700)
    report = {'passed': False, 'checks': [], 'command': ['python3', __file__, '--binary', str(binary), '--output', str(root)], 'binarySHA256': hashlib.sha256(binary.read_bytes()).hexdigest()}
    process, run, db = None, 0, None
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    account = '9007199254740995'
    direct_room = 'S:' + account + '_9007199254740997'
    other_peer = 9007199254740998
    other_room = 'S:' + account + '_' + str(other_peer)
    def room_dir(room):
        with sqlite3.connect(home / 'state/rooms.db') as db:
            row = db.execute('SELECT room_id FROM rooms WHERE conversation=?', (room,)).fetchone()
        return home / 'rooms' / row[0]
    (root / 'fixture-key.json').write_text(json.dumps({'key': BASE64_KEY,'accountId':account}))
    key_file = account_state(home) / 'account.json'
    key_file.parent.mkdir(parents=True,mode=0o700)
    open_requests = root / 'open-requests.jsonl'
    desktop_script = root / 'fake-desktop'
    desktop_script.write_text(
        '#!/usr/bin/python3\n'
        'import json, sys\n'
        'request = json.load(sys.stdin)\n'
        'assert set(request) == {"searchName"}\n'
        f'with open({str(open_requests)!r}, "a") as log:\n'
        '    log.write(json.dumps(request) + "\\n")\n'
        'print("opened")\n'
    )
    desktop_script.chmod(0o700)

    def save_keys(value=BASE64_KEY):
        write_credentials(home, value, account=account, target=target)

    def config(enabled=True, data_dir=target):
        write_config(home, port, data_dir, enabled, account=account)

    def lines(file):
        if not file.exists() or not file.is_file():
            return []
        return [json.loads(line) for line in file.read_text().splitlines()]

    def messages(room):
        return lines(room_dir(room) / 'context/messages.log')

    def cursor():
        return saved_cursor(home)

    def wait(predicate, description, seconds=25):
        deadline = time.monotonic() + seconds
        while time.monotonic() < deadline:
            if process is not None and process.poll() is not None:
                raise AssertionError('aicat exited: ' + str(process.returncode))
            if predicate():
                return
            time.sleep(.1)
        raise AssertionError('timeout: ' + description)

    def check(name, value):
        assert value, name
        report['checks'].append(name)
        print('PASS', name, flush=True)

    def start():
        nonlocal process, run
        run += 1
        with (root / ('serve-' + str(run) + '.log')).open('w') as log:
            process = subprocess.Popen([str(binary), 'serve', '--home', str(home)], stdout=log, stderr=subprocess.STDOUT, start_new_session=True, env={**os.environ, **fixture_env(root,target,account), 'AICAT_E2E_WECOM_SEND_SCRIPT': str(desktop_script)})
        wait(lambda: 'aicat ready at' in (root / ('serve-' + str(run) + '.log')).read_text(), 'application ready')

    def stop(crash=False):
        nonlocal process
        if process:
            if process.poll() is not None:
                code = process.returncode
                process = None
                raise AssertionError(('process exited before shutdown', code))
            os.killpg(process.pid, signal.SIGKILL if crash else signal.SIGTERM)
            code = process.wait(timeout=15)
            process = None
            if not crash:
                assert code == 0, ('shutdown', code)

    def insert(id, room, text, typ=2, flag=0, timestamp=1):
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (id, 9007199254740999, id, int(account) if flag & 2 else int(room.rsplit('_', 1)[1]), room, typ, timestamp, flag, proto(text)))
        db.commit()

    def write_contacts(sender_remark):
        presentation_fixture.write(root, target, {other_room:'项目协作', direct_room:'小虾'},
            colleague_remarks={9007199254740997:sender_remark,9007199254740998:'ai.项目协作'},
            extra_names={9007199254740998:'项目协作'}, employees=(9007199254740997,9007199254740998),
            work_emails={9007199254740997:['peer@example.test'],9007199254740998:['project@example.test']})

    try:
        db_path = root / 'plain-fixture.db'
        db = sqlite3.connect(db_path)
        db.executescript('PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE message_table(message_id INTEGER PRIMARY KEY,server_id INTEGER,sequence INTEGER,sender_id INTEGER,conversation_id TEXT,content_type INTEGER,send_time INTEGER,flag INTEGER,content BLOB);')
        insert(1, other_room, '历史会话消息')
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        insert(2, direct_room, '私聊消息')
        insert(3, other_room, '自己发出的消息', flag=2)
        insert(4, other_room, '图片元数据', typ=7)
        publish(db_path, target)
        write_contacts('ai.小虾')
        save_keys()
        config(False, target)
        start()
        time.sleep(1.2)
        check('disabled extension does not open local host or create Rooms', process.poll() is None and saved_cursor(home) is None and not (home / 'rooms').exists())
        stop()
        config()
        seed_cursor(home,target,account)
        write_contacts('ai.新备注')
        start()
        wait(lambda: cursor() == '4', 'initial import completes')
        check('reader imports initial Room messages', len(messages(other_room)) == 3)
        check('import resolves the sender through the Room profile', any(m['id']=='9007199254740997' and m.get('remark')=='ai.新备注' for m in room_of(port,direct_room)['room']['members']))
        check('WAL-only rows preserve exact sender IDs',len(messages(direct_room)) == 1 and messages(direct_room)[0]['from'] == '9007199254740997')
        check('decoded text, self and image reach Room history', messages(other_room)[0]['text']['content'] == '历史会话消息' and messages(other_room)[1]['from']==account and messages(other_room)[2]['msgtype']=='image')
        before = cursor()
        insert(5, other_room, '时间更早但本地 ID 更新的消息')
        publish(db_path, target)
        wait(lambda: cursor() == '5', 'incremental message')
        check('incremental cursor uses local ID instead of message timestamp', len(messages(other_room)) == 4)
        check('startup preserves message order', messages(other_room)[0]['msgid'] == 'wecom-local:1')
        stop()
        before_replay = messages(other_room)
        start()
        time.sleep(2)
        check('restart resumes cursor without replaying messages', cursor() == '5' and messages(other_room) == before_replay)
        stop()
        insert(6, direct_room, '轮换密钥后继续读取')
        publish(db_path,target)
        save_keys(base64.b64encode(bytes.fromhex('ff' * 16)).decode())
        start()
        time.sleep(2)
        check('invalid key does not advance cursor', cursor() == '5')
        stop()
        save_keys()
        start()
        wait(lambda: cursor() == '6', 'key recovery')
        check('restoring supplied key resumes without dropping messages', len(messages(direct_room)) == 2)
        insert(7, direct_room, 'WAL 校验恢复')
        publish(db_path, target)
        wal_file = target / 'message.db-wal'
        valid_wal = wal_file.read_bytes()
        wal_file.write_bytes(b'BAD!' + valid_wal[4:])
        time.sleep(2)
        check('invalid WAL header does not advance cursor', cursor() == '6')
        wal_file.write_bytes(valid_wal + b'torn-tail')
        wait(lambda: cursor() == '7', 'WAL recovery')
        check('valid committed WAL prefix survives torn tail', len(messages(direct_room)) == 3)
        stop()
        save_keys('not-base64')
        insert(8, direct_room, '修复配置密钥后续读')
        publish(db_path, target)
        start()
        time.sleep(2)
        check('malformed Base64 key does not advance cursor', cursor() == '7')
        stop()
        save_keys()
        start()
        wait(lambda: cursor() == '8', 'Base64 configuration recovery')
        db.execute('DELETE FROM message_table WHERE message_id>2')
        db.commit()
        publish(db_path, target)
        time.sleep(2)
        check('deleting messages below saved position does not rewind cursor', cursor() == '8')
        fixture_image = root / 'image-fixture.png'
        runpy.run_path(str(Path(__file__).with_name('wecom-local-image-probe.py')))['make_image'](fixture_image)
        image_bytes = fixture_image.read_bytes()
        image_md5 = hashlib.md5(image_bytes).hexdigest()
        voice_md5 = hashlib.md5(b'voice fixture').hexdigest()
        image_envelope = media_envelope(1, image_md5)
        voice_envelope = media_envelope(5, voice_md5)
        insert(9, other_room, image_envelope, typ=14)
        insert(10, other_room, voice_envelope, typ=16)
        insert(11, other_room, 'unparsed image fixture', typ=14)
        insert(12, other_room, image_envelope, typ=16)
        insert(13, other_room, image_envelope[:-2], typ=14)
        publish(db_path, target)
        wait(lambda: cursor() == '13', 'media messages reach Room')
        rows = {row['msgid'].removeprefix('wecom-local:'): row for row in messages(other_room)}
        media_id = rows['9']['image']['media_id']
        month = time.strftime('%Y-%m', time.localtime(1))
        check('type 14 transfer image reaches Room with a media reference',
              rows['9']['msgtype'] == 'image'
              and media_id
              and not rows['9']['image'].get('filesize') and 'voice' not in rows['9'])
        check('type 16 transfer voice reaches Room with a media reference',
              rows['10']['msgtype'] == 'voice' and rows['10']['voice'].get('media_id')
              and 'image' not in rows['10'])
        check('recognized media reaches Room as metadata without opaque transfer envelopes',
              all('text' not in row
                  for row in (rows['9'], rows['10'])))
        check('image and file metadata retain their category without inventing media references',
              [rows[id]['msgtype'] for id in ('11', '12', '13')] == ['image', 'file', 'image']
              and all('media_id' not in rows[id].get(rows[id]['msgtype'], {}) for id in ('11','12','13')))
        image_args = {'room_id': room_dir(other_room).name, 'media_id': media_id}
        time.sleep(0.5)
        check('image ingestion leaves the desktop alone', not open_requests.exists())
        ref = json.loads(base64.urlsafe_b64decode(media_id + '==='))
        assert ref == {'v': 2, 'roomid': other_room, 'msgid': '9'}
        forged = base64.urlsafe_b64encode(json.dumps({**ref, 'roomid': direct_room}).encode()).decode().rstrip('=')
        check('message absent from the named conversation is rejected before a desktop lookup',
              mcp_call(home, port, 'messages_get_media', {**image_args, 'media_id': forged}).get('isError')
              and not open_requests.exists())
        open_request = {'searchName': 'project@example.test'}
        started = time.monotonic()
        with ThreadPoolExecutor(max_workers=2) as pool:
            missing = pool.submit(mcp_call, home, port, 'messages_get_media', image_args)
            wait(lambda: lines(open_requests) == [open_request], 'first cache miss opens the Room')
            time.sleep(3)
            late_lookup = pool.submit(mcp_call, home, port, 'messages_get_media', image_args)
            check('on-demand retrieval returns unavailable after the cache wait expires',
                  missing.result().get('isError') and 'MEDIA_UNAVAILABLE' in missing.result()['text'] and time.monotonic() - started >= 11)
            check('a later concurrent lookup shares the original cache deadline',
                  late_lookup.result(timeout=2) == missing.result())
        check('a cache miss opens the authorized Room once and does not send a message',
              lines(open_requests) == [open_request])
        original = root/'image-cache'/month/(image_md5+'_HD')
        original.mkdir(parents=True)
        temporary = original/'image.png.wxworkdownload'
        temporary.write_bytes(image_bytes)
        completed_image = original / '企微原图 01'
        alias = original / image_md5
        with ThreadPoolExecutor(max_workers=2) as pool:
            pending = pool.submit(mcp_call, home, port, 'messages_get_media', image_args)
            concurrent = pool.submit(mcp_call, home, port, 'messages_get_media', image_args)
            try:
                pending.result(timeout=8.25)
                still_waiting = False
            except TimeoutError:
                still_waiting = not concurrent.done()
            check('concurrent retrievals keep waiting while only the native temporary file exists', still_waiting)
            temporary.rename(completed_image)
            alias.write_bytes(image_bytes)
            retrieved = pending.result()
            check('concurrent requests return the same Room attachment', concurrent.result() == retrieved)
        attempted_opens = [open_request, open_request]
        check('a new lookup after timeout opens again and its concurrent requests share one open',
              lines(open_requests) == attempted_opens)
        check('MCP retrieves the completed original with its entire filename and bytes',
              retrieved['status']=='available' and retrieved['filename']==completed_image.name
              and (room_dir(other_room)/retrieved['path']).read_bytes() == image_bytes)
        completed_image.unlink()
        alias.unlink()
        check('re-reading reuses the Room attachment without republishing the message',
              mcp_call(home, port, 'messages_get_media', image_args) == retrieved
              and sum(row['msgid'] == 'wecom-local:9' for row in messages(other_room)) == 1)
        cached_fixture = root / 'already-cached'
        cached_fixture.write_bytes(base64.b64decode('R0lGODlhBAADAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACAAAACwAAAAABAADAID/AAAAAP8CA4SPVgAh+QQADAAAACwAAAAABAADAID/AAAAAP8CA4yPVgA7'))
        cached_md5 = hashlib.md5(cached_fixture.read_bytes()).hexdigest()
        cached_original = root / 'image-cache' / month / (cached_md5 + '_HD') / cached_fixture.name
        cached_original.parent.mkdir(parents=True)
        cached_original.write_bytes(cached_fixture.read_bytes())
        insert(14, other_room, media_envelope(1, cached_md5), typ=14)
        publish(db_path, target)
        wait(lambda: cursor() == '14', 'cached image reaches Room')
        cached_args = {**image_args, 'media_id': next(m['image']['media_id'] for m in messages(other_room) if m['msgid']=='wecom-local:14')}
        cached_result = mcp_call(home, port, 'messages_get_media', cached_args)
        animation_dir = room_dir(other_room)
        check('an extensionless GIF in the WeCom cache keeps its original bytes',
              cached_result.get('status') == 'available' and cached_result.get('filename') == 'already-cached.gif'
              and (animation_dir / cached_result['path']).read_bytes() == cached_fixture.read_bytes()
              and 'frames' not in cached_result
              and lines(open_requests) == attempted_opens)
        forwarded = mcp_call(home, port, 'messages_get_media', {**cached_args, 'room_id': room_dir(direct_room).name})
        check('the same reference resolves in the receiving Room and caches independently',
              forwarded['status'] == 'available' and (room_dir(direct_room) / forwarded['path']).read_bytes() == cached_fixture.read_bytes())
        insert(15, direct_room, media_envelope(1, cached_md5), typ=14)
        publish(db_path, target)
        wait(lambda: cursor() == '15', 'second Room receives image metadata')
        lookup_args = {'room_id': room_dir(direct_room).name,
                       'media_id': next(m['image']['media_id'] for m in messages(direct_room) if m['msgid']=='wecom-local:15')}
        with db:
            db.execute('DELETE FROM message_table WHERE message_id=15')
        publish(db_path, target)
        try:
            denied = mcp_call(home, port, 'messages_get_media', lookup_args)
            check('cached bytes require a verifiable source message', denied.get('isError') and 'MEDIA_UNAVAILABLE' in denied['text'] and not denied.get('path') and lines(open_requests) == attempted_opens)
        finally:
            insert(15, direct_room, media_envelope(1, cached_md5), typ=14)
            publish(db_path, target)
        recovered = mcp_call(home, port, 'messages_get_media', lookup_args)
        check('another authorized Room retrieves its own copy after source message recovery',
              recovered['status'] == 'available'
              and (room_dir(direct_room) / recovered['path']).read_bytes() == cached_fixture.read_bytes()
              and lines(open_requests) == attempted_opens)
        file_bytes = b'<!doctype html><title>fixture</title><h1>hello</h1>'
        file_md5 = hashlib.md5(file_bytes).hexdigest()
        file_name = '复刻版.html'
        def pb_varint(n):
            out = bytearray()
            while n >= 128:
                out.append((n & 127) | 128); n >>= 7
            out.append(n)
            return bytes(out)
        def pb_bytes(num, data):
            return pb_varint(num * 8 + 2) + pb_varint(len(data)) + data
        file_proto = (
            pb_bytes(2, file_name.encode())
            + pb_varint(4 * 8) + pb_varint(len(file_bytes))
            + pb_bytes(10, file_md5.encode())
        )
        cached_file = root / 'Files' / month / file_md5 / file_name
        cached_file.parent.mkdir(parents=True, exist_ok=True)
        cached_file.write_bytes(file_bytes)
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (16, 9007199254740999, 16, other_peer, other_room, 15, 1, 0, file_proto))
        db.commit()
        publish(db_path, target)
        wait(lambda: cursor() == '16', 'protobuf file reaches Room')
        file_row = next(row for row in messages(other_room) if row.get('msgid') == 'wecom-local:16')
        def check_media(row, kind, metadata, filename, data):
            ref = row[kind]['media_id']
            check(f"{row['msgid']} exposes {kind} metadata", ref and row['msgtype'] == kind
                  and 'text' not in row and row[kind] == {**metadata, 'media_id': ref})
            result = mcp_call(home, port, 'messages_get_media', {'room_id': room_dir(other_room).name, 'media_id': ref})
            path = (room_dir(other_room) / result['path']).resolve()
            check(f"{row['msgid']} retrieves {filename} inside its Room", result['status'] == 'available'
                  and result['filename'] == filename and path.is_relative_to(room_dir(other_room).resolve())
                  and path.read_bytes() == data)

        check_media(file_row, 'file', {'filename': file_name, 'fileext': 'html', 'filesize': len(file_bytes)}, file_name, file_bytes)
        ext_video_bytes = b'\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  ext-video'
        ext_video_md5 = '174d32f6dc926269df35c1a44fd9e587'
        ext_video_proto = (
            pb_bytes(1, b'https://imunion.weixin.qq.com/cgi-bin/mmae-bin/tpdownloadmedia?param=sample')
            + pb_varint(3 * 8) + pb_varint(len(ext_video_bytes))
            + pb_varint(4 * 8) + pb_varint(40)
            + pb_bytes(9, ext_video_md5.encode())
        )
        cached_ext_video = root / 'Videos' / month / ext_video_md5 / (ext_video_md5 + '.mov')
        cached_ext_video.parent.mkdir(parents=True, exist_ok=True)
        cached_ext_video.write_bytes(ext_video_bytes)
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (17, 9007199254741000, 17, other_peer, other_room, 103, 1, 0, ext_video_proto))
        native_video_bytes = b'\x00\x00\x00\x14ftypqt  \x00\x00\x00\x00qt  native-video'
        native_video_md5 = hashlib.md5(native_video_bytes).hexdigest()
        native_video_file_id = '306902010204623060020100native-video-file-id'
        native_video_cache_key = hashlib.md5(native_video_file_id.encode()).hexdigest()
        native_video_proto = (
            pb_bytes(2, native_video_file_id.encode())
            + pb_varint(3 * 8) + pb_varint(len(native_video_bytes))
            + pb_varint(4 * 8) + pb_varint(7)
            + pb_bytes(9, native_video_md5.encode())
        )
        cached_native_video = root / 'Videos' / month / native_video_cache_key / (native_video_cache_key + '.mov')
        cached_native_video.parent.mkdir(parents=True, exist_ok=True)
        cached_native_video.write_bytes(native_video_bytes)
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (18, 9007199254741001, 18, other_peer, other_room, 23, 1, 0, native_video_proto))
        db.commit()
        publish(db_path, target)
        wait(lambda: cursor() == '18', 'protobuf videos reach Room')
        ext_video_row = next(row for row in messages(other_room) if row.get('msgid') == 'wecom-local:17')
        check_media(ext_video_row, 'video', {'filesize': len(ext_video_bytes), 'play_length': 40}, ext_video_md5 + '.mov', ext_video_bytes)
        native_video_row = next(row for row in messages(other_room) if row.get('msgid') == 'wecom-local:18')
        check_media(native_video_row, 'video', {'filesize': len(native_video_bytes), 'play_length': 7}, native_video_cache_key + '.mov', native_video_bytes)
        native_emotion_bytes = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP2sAAAAASUVORK5CYII=')
        native_emotion_md5 = hashlib.md5(native_emotion_bytes).hexdigest()
        native_emotion_url = 'https://wework.qpic.cn/wwpic3az/sample_native_emotion/0'
        native_emotion_url_md5 = hashlib.md5(native_emotion_url.encode()).hexdigest()
        native_emotion_proto = (
            pb_bytes(1, native_emotion_url.encode())
            + pb_varint(2 * 8) + pb_varint(1)
            + pb_varint(4 * 8) + pb_varint(len(native_emotion_bytes))
            + pb_bytes(6, native_emotion_md5.encode())
            + pb_varint(7 * 8) + pb_varint(475)
            + pb_varint(8 * 8) + pb_varint(449)
            + pb_varint(11 * 8) + pb_varint(2)
        )
        cached_native_emotion = root / 'Emotions' / month / native_emotion_md5 / (native_emotion_md5 + '.gif')
        cached_native_emotion.parent.mkdir(parents=True, exist_ok=True)
        cached_native_emotion.write_bytes(native_emotion_bytes)
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (19, 9007199254741002, 19, other_peer, other_room, 29, 1, 0, native_emotion_proto))
        ext_emotion_bytes = base64.b64decode('R0lGODlhBAADAAAAACH/C05FVFNDQVBFMi4wAwEAAAAh+QQACAAAACwAAAAABAADAID/AAAAAP8CA4SPVgAh+QQADAAAACwAAAAABAADAID/AAAAAP8CA4yPVgA7')
        ext_emotion_md5 = hashlib.md5(ext_emotion_bytes).hexdigest()
        ext_emotion_url = 'https://wework.qpic.cn/wwpic3az/wwwx_sample_ext_emotion/0'
        ext_emotion_url_md5 = hashlib.md5(ext_emotion_url.encode()).hexdigest()
        ext_emotion_proto = (
            pb_bytes(1, ext_emotion_url.encode())
            + pb_varint(2 * 8) + pb_varint(2)
            + pb_bytes(6, ext_emotion_md5.encode())
            + pb_varint(7 * 8) + pb_varint(240)
            + pb_varint(8 * 8) + pb_varint(240)
            + pb_bytes(9, '动画表情'.encode())
            + pb_varint(11 * 8) + pb_varint(102)
        )
        cached_ext_emotion = root / 'Emotions' / month / ext_emotion_url_md5 / (ext_emotion_url_md5 + '.gif')
        cached_ext_emotion.parent.mkdir(parents=True, exist_ok=True)
        cached_ext_emotion.write_bytes(ext_emotion_bytes)
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (20, 9007199254741003, 20, other_peer, other_room, 29, 1, 0, ext_emotion_proto))
        db.commit()
        publish(db_path, target)
        wait(lambda: cursor() == '20', 'protobuf emotions reach Room')
        native_emotion_row = next(row for row in messages(other_room) if row.get('msgid') == 'wecom-local:19')
        check_media(native_emotion_row, 'emotion', {'width': 475, 'height': 449, 'imagesize': len(native_emotion_bytes)}, native_emotion_md5 + '.png', native_emotion_bytes)
        ext_emotion_row = next(row for row in messages(other_room) if row.get('msgid') == 'wecom-local:20')
        check_media(ext_emotion_row, 'emotion', {'width': 240, 'height': 240}, ext_emotion_url_md5 + '.gif', ext_emotion_bytes)
        ext_hd_image_bytes = b'\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00ext-hd-image'
        ext_hd_image_md5 = hashlib.md5(ext_hd_image_bytes).hexdigest()
        ext_hd_preview_url = 'https://imunion.weixin.qq.com/cgi-bin/mmae-bin/tpdownloadmedia?param=ext_hd_preview'
        ext_hd_preview_md5 = hashlib.md5(ext_hd_preview_url.encode()).hexdigest()
        ext_hd_proto = (
            pb_varint(4 * 8) + pb_varint(len(ext_hd_image_bytes))
            + pb_bytes(10, ext_hd_image_md5.encode())
            + pb_bytes(26, ext_hd_preview_url.encode())
        )
        cached_ext_hd = root / 'image-cache' / month / (ext_hd_image_md5 + '_HD') / ext_hd_image_md5
        cached_ext_hd.parent.mkdir(parents=True, exist_ok=True)
        cached_ext_hd.write_bytes(ext_hd_image_bytes)
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (21, 9007199254741004, 21, other_peer, other_room, 101, 1, 0, ext_hd_proto))
        ext_preview_bytes = b'\xff\xd8\xff\xe0\x00\x10JFIF\x00\x01\x01\x00\x00\x01\x00\x01\x00\x00ext-preview-image'
        ext_preview_orig_md5 = 'b90c4cfd5370311636817228d5c8f9ad'
        ext_preview_url = 'https://imunion.weixin.qq.com/cgi-bin/mmae-bin/tpdownloadmedia?param=ext_preview_only'
        ext_preview_md5 = hashlib.md5(ext_preview_url.encode()).hexdigest()
        ext_preview_proto = (
            pb_varint(4 * 8) + pb_varint(159727)
            + pb_bytes(10, ext_preview_orig_md5.encode())
            + pb_bytes(26, ext_preview_url.encode())
        )
        cached_ext_preview = root / 'image-cache' / month / ext_preview_md5 / ext_preview_md5
        cached_ext_preview.parent.mkdir(parents=True, exist_ok=True)
        cached_ext_preview.write_bytes(ext_preview_bytes)
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (22, 9007199254741005, 22, other_peer, other_room, 101, 1, 0, ext_preview_proto))
        db.commit()
        publish(db_path, target)
        wait(lambda: cursor() == '22', 'external images reach Room')
        ext_hd_row = next(row for row in messages(other_room) if row.get('msgid') == 'wecom-local:21')
        check_media(ext_hd_row, 'image', {'filesize': len(ext_hd_image_bytes)}, ext_hd_image_md5, ext_hd_image_bytes)
        ext_preview_row = next(row for row in messages(other_room) if row.get('msgid') == 'wecom-local:22')
        check_media(ext_preview_row, 'image', {'filesize': 159727}, ext_preview_md5, ext_preview_bytes)
        ext_file_bytes = b'# external wechat file sample\n'
        ext_file_md5 = hashlib.md5(ext_file_bytes).hexdigest()
        ext_file_name = '外部清单.md'
        ext_file_proto = (
            pb_bytes(2, ext_file_name.encode())
            + pb_bytes(3, b'https://imunion.weixin.qq.com/cgi-bin/mmae-bin/tpdownloadmedia?param=ext_file')
            + pb_varint(4 * 8) + pb_varint(len(ext_file_bytes))
            + pb_bytes(10, ext_file_md5.encode())
        )
        cached_ext_file = root / 'Files' / month / ext_file_md5 / ext_file_name
        cached_ext_file.parent.mkdir(parents=True, exist_ok=True)
        cached_ext_file.write_bytes(ext_file_bytes)
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (23, 9007199254741006, 23, other_peer, other_room, 102, 1, 0, ext_file_proto))
        db.commit()
        publish(db_path, target)
        wait(lambda: cursor() == '23', 'external file reaches Room')
        ext_file_row = next(row for row in messages(other_room) if row.get('msgid') == 'wecom-local:23')
        check_media(ext_file_row, 'file', {'filename': ext_file_name, 'fileext': 'md', 'filesize': len(ext_file_bytes)}, ext_file_name, ext_file_bytes)
        check('Base64 input stays in private credential storage and out of YAML, logs and Room messages', (key_file.stat().st_mode & 0o777) == 0o600 and all(BASE64_KEY not in p.read_text() for p in [home/'aicat.yaml', *root.glob('serve-*.log'), *home.glob('rooms/*/context/messages.log')]))
        catalog = home / 'state/rooms.db'
        check('only the private Room catalog and no WeCom databases remain in app Home',
              list(home.rglob('*.db')) == [catalog] and (catalog.stat().st_mode & 0o777) == 0o600)
        check('Room logs are private', all((p.stat().st_mode & 0o777) == 0o600 for p in home.glob('rooms/*/context/messages.log')))
        stop()
        report['fixtureMessages'] = db.execute('SELECT COUNT(*) FROM message_table').fetchone()[0]
        resumed = root / 'resumed'
        resumed.mkdir()
        insert(24, direct_room, 'received while away')
        publish(db_path, resumed)
        report['passed'] = True
    except Exception as error:
        report['error'] = repr(error)
        raise
    finally:
        if process:
            stop(crash=True)
        if db:
            db.close()
        (root / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        print(root)


if __name__ == '__main__':
    main()
