import argparse
import base64
import hashlib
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
        temporary = target / (name + '.next')
        temporary.write_bytes(data)
        temporary.replace(target / name)


def fixture_env(root, target, account='9007199254740995'):
    script = root / 'profile-fixture.ts'
    script.write_text('const profile='+json.dumps({'accountId':account,'dataDir':str(target),'key':BASE64_KEY})+'; console.log(JSON.stringify(profile));')
    return {'AICAT_E2E_WECOM_INITIALIZER':str(script),'AICAT_E2E_BACKGROUND':'1'}


def write_config(home, port, target, enabled=True, codex=None, account='9007199254740995'):
    value={'gateway':{'addr':'127.0.0.1:'+str(port)},'systemProxy':{'enabled':False},'extensions':{'traffic':{'enabled':False},'wecom-local':{'enabled':enabled,'settings':{'accountId':account,'dataDir':str(target)}}}}
    if codex:
        value['messageExecution']={'codexBinary':str(codex)}
    (home/'aicat.yaml').write_text(json.dumps(value))


def write_credentials(home, key=None):
    file=home/'credentials/wecom-local.json'
    file.parent.mkdir(mode=0o700,exist_ok=True)
    temporary=file.with_suffix('.next')
    temporary.write_text(json.dumps({'accountId':'local','values':{'key':BASE64_KEY if key is None else key}}))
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


def runtime_tasks(log):
    result={}
    for fields in runtime_events(log,'message task '):
        result[fields['task']]={'id':fields['task'],'status':fields['status'],'trigger':{'msgid':fields['message'],'local_id':fields['localID'],'roomid':fields['room']},'triggerReason':fields['reason']}
    return list(result.values())


def mcp_call(home, port, name, arguments, token=None):
    body=json.dumps({'jsonrpc':'2.0','id':'test','method':'tools/call','params':{'name':name,'arguments':arguments}}).encode()
    headers={'Content-Type':'application/json','Accept':'application/json, text/event-stream'}
    if token is not False:
        headers['Authorization']='Bearer '+(token or (home/'mcp-token').read_text().strip())
    request=urllib.request.Request('http://127.0.0.1:'+str(port)+'/mcp',body,headers)
    try:
        with urllib.request.urlopen(request,timeout=125) as response:
            value=json.load(response)
    except urllib.error.HTTPError as error:
        return {'httpStatus':error.code}
    assert 'error' not in value,value
    result=value['result']
    if result.get('isError'):
        return {'isError':True,'text':result['content'][0]['text']}
    return result.get('structuredContent') or json.loads(result['content'][0]['text'])


def legacy_cursor(home, target, account='9007199254740995'):
    identity=hashlib.sha256((account+'\0'+str(target)).encode()).hexdigest()
    state=home/'state/wecom-local'
    state.mkdir(parents=True,exist_ok=True)
    (state/('cursor-'+identity+'.json')).write_text(json.dumps({'version':1,'identity':identity,'position':'0','anchor':''}))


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
    source = 'aicat-channel://wecom-local/' + hashlib.sha256((account + '\0' + str(target)).encode()).hexdigest()
    room_dir = lambda room: home / 'rooms' / hashlib.sha256(('wecom-local\0' + source + '\0' + room).encode()).hexdigest()
    (root / 'fixture-key.json').write_text(json.dumps({'key': BASE64_KEY,'accountId':account}))
    key_file = home / 'credentials/wecom-local.json'
    key_file.parent.mkdir(mode=0o700)

    def save_keys(value=BASE64_KEY):
        write_credentials(home, value)

    def config(enabled=True, data_dir=target):
        write_config(home, port, data_dir, enabled, account=account)

    def lines(file):
        if not file.exists() or not file.is_file():
            return []
        return [json.loads(line) for line in file.read_text().splitlines()]

    def messages(room):
        return lines(room_dir(room) / 'context/messages.log')

    def events(room):
        return lines(room_dir(room) / 'context/messages.log')

    def cursor():
        files = list((home / 'state/wecom-local').glob('*/cursor-*.json'))
        return json.loads(files[0].read_text()) if files else {}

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
            process = subprocess.Popen([str(binary), 'serve', '--home', str(home)], stdout=log, stderr=subprocess.STDOUT, start_new_session=True, env={**os.environ, **fixture_env(root,target,account)})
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
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (id, 9007199254740999, id, int(account) if flag & 2 else 9007199254740997, room, typ, timestamp, flag, proto(text)))
        db.commit()

    try:
        db_path = root / 'plain-fixture.db'
        db = sqlite3.connect(db_path)
        db.executescript('PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE message_table(message_id INTEGER PRIMARY KEY,server_id INTEGER,sequence INTEGER,sender_id INTEGER,conversation_id TEXT,content_type INTEGER,send_time INTEGER,flag INTEGER,content BLOB);')
        insert(1, 'group-fixture', '群内不带提及的历史消息')
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        insert(2, 'private-fixture', '私聊消息')
        insert(3, 'group-fixture', '自己发出的消息', flag=2)
        insert(4, 'group-fixture', '图片元数据', typ=29)
        publish(db_path, target)
        presentation_fixture.write(root, target, {'group-fixture':'项目协作群', 'private-fixture':'小虾'})
        save_keys()
        config(False, target)
        start()
        time.sleep(1.2)
        check('disabled extension does not open local host or create Rooms', process.poll() is None and not (home / 'state/wecom-local').exists() and not (home / 'rooms').exists())
        stop()
        config()
        legacy_cursor(home,target,account)
        broken_context = room_dir('group-fixture') / 'context/messages.log'
        broken_context.mkdir(parents=True)
        start()
        wait(lambda: (home / 'state/wecom-local/host.lock').exists(), 'local reader starts')
        time.sleep(1)
        check('Room failure withholds acknowledgement and cursor', cursor().get('position') == '0' and not messages('group-fixture'))
        stop(crash=True)
        broken_context.rmdir()
        start()
        wait(lambda: cursor().get('position') == '4', 'recovery completes initial import')
        check('reader resumes after Room storage repair', len(events('group-fixture')) == 3 and len(messages('group-fixture')) == 3)
        check('WAL-only rows reach separate Room with exact 64-bit IDs', len(messages('private-fixture')) == 1 and messages('private-fixture')[0]['from'] == '9007199254740997' and messages('private-fixture')[0]['server_id'] == '9007199254740999')
        check('protobuf text and raw body are preserved', messages('group-fixture')[0]['text']['content'] == '群内不带提及的历史消息' and bool(messages('group-fixture')[0]['raw_content']))
        check('self and media metadata survive Room storage', messages('group-fixture')[1].get('self') and messages('group-fixture')[2]['msgtype'] == 'image' and messages('group-fixture')[2]['media_status'] == 'metadata_only')
        before = cursor()
        legacy = room_dir('group-fixture') / 'messages.jsonl'
        legacy.write_text(json.dumps({'event': {'type': 'org.aicat.message.received.v1', 'data': messages('group-fixture')[0]}}) + '\n')
        insert(5, 'group-fixture', '时间更早但本地 ID 更新的消息')
        publish(db_path, target)
        wait(lambda: cursor().get('position') == '5', 'incremental message')
        check('incremental cursor uses local ID instead of message timestamp', len(messages('group-fixture')) == 4)
        check('successful append removes the old duplicate journal and preserves message history', not legacy.exists() and messages('group-fixture')[0]['local_id'] == '1')
        stop()
        before_replay = len(messages('group-fixture'))
        cursor_file = next((home / 'state/wecom-local').glob('*/cursor-*.json'))
        reset = json.loads(cursor_file.read_text())
        reset.update(position='0', anchor='')
        cursor_file.write_text(json.dumps(reset))
        start()
        wait(lambda: cursor().get('position') == '5', 'replayed acknowledgements')
        check('replayed delivery is acknowledged without duplicating recent Room messages', len(messages('group-fixture')) == before_replay and not list(home.glob('rooms/*/messages.jsonl')))
        stop()
        start()
        time.sleep(2)
        check('restart resumes cursor without replaying history', cursor().get('position') == '5' and len(events('group-fixture')) == before_replay)
        insert(6, 'private-fixture', '轮换密钥后继续读取')
        publish(db_path, target)
        stop()
        save_keys(base64.b64encode(bytes.fromhex('ff' * 16)).decode())
        start()
        time.sleep(2)
        check('invalid key does not advance cursor', cursor().get('position') == '5')
        stop()
        save_keys()
        start()
        wait(lambda: cursor().get('position') == '6', 'key recovery')
        check('restoring supplied key resumes without dropping messages', len(messages('private-fixture')) == 2)
        insert(7, 'private-fixture', 'WAL 校验恢复')
        publish(db_path, target)
        wal_file = target / 'message.db-wal'
        valid_wal = wal_file.read_bytes()
        wal_file.write_bytes(b'BAD!' + valid_wal[4:])
        time.sleep(2)
        check('invalid WAL header does not advance cursor', cursor().get('position') == '6')
        wal_file.write_bytes(valid_wal + b'torn-tail')
        wait(lambda: cursor().get('position') == '7', 'WAL recovery')
        check('valid committed WAL prefix survives torn tail', len(messages('private-fixture')) == 3)
        stop()
        save_keys('not-base64')
        insert(8, 'private-fixture', '修复配置密钥后续读')
        publish(db_path, target)
        start()
        time.sleep(2)
        check('malformed Base64 key does not advance cursor', cursor().get('position') == '7')
        stop()
        save_keys()
        start()
        wait(lambda: cursor().get('position') == '8', 'Base64 configuration recovery')
        db.execute('UPDATE message_table SET content=? WHERE message_id=8', (proto('数据库被替换'),))
        db.commit()
        insert(9, 'private-fixture', '不得在身份变化后继续')
        publish(db_path, target)
        time.sleep(2)
        check('changed cursor anchor rejects replacement database', cursor().get('position') == '8' and len(messages('private-fixture')) == 4)
        db.execute('DELETE FROM message_table WHERE message_id>2')
        db.commit()
        publish(db_path, target)
        time.sleep(2)
        check('local ID rollback rejects reset database without advancing cursor', cursor().get('position') == '8')
        check('BOT installation, credentials, sends and Agent tasks remain untouched', not (home / 'extensions/wecom').exists() and not (home / 'credentials/wecom.json').exists() and not list((home / 'rooms').glob('*/tasks/*')) and not (home / 'messages/receipts').exists())
        check('Base64 input stays in private credential storage and out of YAML, logs and Room messages', (key_file.stat().st_mode & 0o777) == 0o600 and all(BASE64_KEY not in p.read_text() for p in [home/'aicat.yaml', *root.glob('serve-*.log'), *home.glob('rooms/*/context/messages.log')]))
        check('plaintext database stays outside app Home and Room logs are private', not list(home.rglob('*.db')) and all((p.stat().st_mode & 0o777) == 0o600 for p in home.glob('rooms/*/context/messages.log')))
        stop()
        report['fixtureMessages'] = db.execute('SELECT COUNT(*) FROM message_table').fetchone()[0]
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
