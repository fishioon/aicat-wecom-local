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

import presentation_fixture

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
    room = 'S:' + account + '_9007199254740997'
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
    fixture.write_config(home, port, target, account=account)
    fixture.write_credentials(home)
    presentation_fixture.write(root, target, {room:'测试联系人'}, colleague_remarks={9007199254740997:'ai.测试联系人'}, employees=(9007199254740997,))

    def insert(number, room, text, kind=2):
        db.execute('INSERT INTO message_table VALUES (?,?,?,?,?,?,?,?,?)', (number, number, number, 123, room, kind, 1, 0, fixture.proto(text)))
        db.commit()

    def position():
        return json.loads(cursor_file.read_text())['position'] if cursor_file.exists() else None

    def messages():
        return [json.loads(line) for file in home.glob('rooms/*/context/messages.log') for line in file.read_text().splitlines()]

    def reader_statuses():
        return [event['phase'] for event in fixture.runtime_events(root / f'serve-{run}.log', 'message channel status')
                if event.get('channel') == 'wecom-local']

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
        insert(1, room, '历史消息不导入')
        insert(2, '', '无会话的历史记录', 675)
        db.execute('PRAGMA wal_checkpoint(TRUNCATE)')
        fixture.publish(db_path, target)
        start()
        wait(lambda: position() == '2')
        time.sleep(1.2)
        assert messages() == []
        report['checks'].append('First open saves latest cursor and anchor; historical messages and conversationless type 675 records do not enter Rooms or block polling')
        idle_statuses = reader_statuses()
        assert idle_statuses[-1] == 'connected'
        time.sleep(2.2)
        assert reader_statuses() == idle_statuses
        report['checks'].append('Idle polls do not repeat the connected status')

        source = 'aicat-channel://wecom-local/' + identity
        room_id = hashlib.sha256(('wecom-local\0' + source + '\0' + room).encode()).hexdigest()
        blocked_log = home / 'rooms' / room_id / 'context/messages.log'
        blocked_log.mkdir(parents=True)
        insert(3, room, '运行中的新消息')
        fixture.publish(db_path, target)
        wait(lambda: len(fixture.runtime_events(root / f'serve-{run}.log', 'room publish failed')) >= 2)
        assert reader_statuses()[len(idle_statuses):] == ['error']
        assert position() == '2'
        blocked_log.rmdir()
        wait(lambda: position() == '3')
        wait(lambda: reader_statuses()[-1] == 'connected')
        assert reader_statuses()[len(idle_statuses):] == ['error', 'connected']
        report['checks'].append('Repeated Room write failures report once and report recovery after delivery succeeds')
        assert len(messages()) == 1 and messages()[0]['text']['content'] == '运行中的新消息'
        report['checks'].append('Real encrypted WAL new message reaches Room and advances cursor after persistence')
        stop()
        insert(4, room, '停用期间的新消息')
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
