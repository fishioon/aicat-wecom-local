import argparse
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

spec = importlib.util.spec_from_file_location('wecom_fixture', Path(__file__).with_name('wecom-local.py'))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--binary', default='bin/aicat-cli')
    parser.add_argument('--output', required=True)
    args = parser.parse_args()
    os.umask(0o077)
    root = Path(args.output).resolve()
    root.mkdir(parents=True, exist_ok=False)
    home, target = root / 'home', root / 'database'
    home.mkdir()
    target.mkdir()
    binary = Path(args.binary).resolve()
    account = '9007199254740995'
    identity = hashlib.sha256((account + '\0' + str(target)).encode()).hexdigest()
    cursor_file = home / 'state/wecom-local' / hashlib.sha256(b'wecom-local').hexdigest() / ('cursor-' + identity + '.json')
    report = {'passed': False, 'checks': [], 'binarySHA256': hashlib.sha256(binary.read_bytes()).hexdigest(), 'command': ['python3', __file__, '--binary', str(binary), '--output', str(root)]}
    process, run = None, 0
    db_path = root / 'plain.db'
    db = sqlite3.connect(db_path)
    db.executescript('PRAGMA page_size=4096; PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0; CREATE TABLE message_table(message_id INTEGER PRIMARY KEY,server_id INTEGER,sequence INTEGER,sender_id INTEGER,conversation_id TEXT,content_type INTEGER,send_time INTEGER,flag INTEGER,content BLOB);')
    with socket.socket() as listener:
        listener.bind(('127.0.0.1', 0))
        port = listener.getsockname()[1]
    (home / 'aicat.yaml').write_text('gateway:\n  addr: 127.0.0.1:' + str(port) + '\nsystemProxy:\n  enabled: false\nextensions:\n  traffic:\n    enabled: false\n  wecom-local:\n    enabled: true\n    local:\n      accountId: ' + account + '\n      dataDir: ' + json.dumps(str(target)) + '\n')
    (home / 'credentials').mkdir()
    (home / 'credentials/wecom-local.json').write_text(json.dumps({'accountId': account, 'dataDir': str(target), 'key': fixture.BASE64_KEY}))

    def insert(number, room, text, kind=2):
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (number, number, number, 123, room, kind, 1, 0, fixture.proto(text)))
        db.commit()

    def position():
        return json.loads(cursor_file.read_text())['position'] if cursor_file.exists() else None

    def messages():
        return [json.loads(line) for file in home.glob('rooms/*/context/messages.log') for line in file.read_text().splitlines()]

    def wait(check):
        end = time.monotonic() + 25
        while time.monotonic() < end:
            if process.poll() is not None:
                raise AssertionError('CLI exited')
            if check():
                return
            time.sleep(.1)
        raise AssertionError('Timed out')

    def start():
        nonlocal process, run
        run += 1
        with (root / ('serve-' + str(run) + '.log')).open('w') as log:
            process = subprocess.Popen([str(binary), 'serve', '--home', str(home)], stdout=log, stderr=log, start_new_session=True, env={**os.environ, **fixture.fixture_env(root,target)})

    def stop(crash=False):
        nonlocal process
        os.killpg(process.pid, signal.SIGKILL if crash else signal.SIGTERM)
        process.wait(timeout=15)
        process = None

    try:
        insert(1, 'old-room', '历史消息不导入')
        insert(2, '', '无会话的历史记录', 675)
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        fixture.publish(db_path, target)
        start()
        wait(lambda: position() == '2')
        time.sleep(1.2)
        assert messages() == []
        report['checks'].append('First open saves latest cursor and anchor; historical messages and conversationless type 675 records do not enter Rooms or block polling')
        insert(3, 'new-room', '运行中的新消息')
        fixture.publish(db_path, target)
        wait(lambda: position() == '3')
        assert len(messages()) == 1 and messages()[0]['text']['content'] == '运行中的新消息'
        report['checks'].append('Real encrypted WAL new message reaches Room and advances cursor after persistence')
        stop()
        insert(4, 'new-room', '停用期间的新消息')
        fixture.publish(db_path, target)
        start()
        wait(lambda: position() == '4')
        assert len(messages()) == 2 and messages()[1]['text']['content'] == '停用期间的新消息'
        report['checks'].append('Restart retains existing cursor and imports offline messages rather than resetting baseline')
        stop(crash=True)
        start()
        wait(lambda: position() == '4')
        time.sleep(1.5)
        assert len(messages()) == 2
        report['checks'].append('Crash restart preserves acknowledged cursor without replaying historical or completed records')
        stop()
        report['passed'] = True
    finally:
        if process:
            stop(crash=True)
        db.close()
        (root / 'report.json').write_text(json.dumps(report, ensure_ascii=False, indent=2) + '\n')
        print(root)


if __name__ == '__main__':
    main()
