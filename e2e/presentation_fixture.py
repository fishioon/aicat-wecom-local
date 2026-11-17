import importlib.util
import sqlite3
from pathlib import Path

spec = importlib.util.spec_from_file_location('encrypted_fixture', Path(__file__).with_name('wecom-local.py'))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


def write(directory, target, room_names, peer_name='小虾'):
    schemas = {
        'user.db': '''CREATE TABLE user_table(id INTEGER PRIMARY KEY,name TEXT,english_name TEXT,avator_url TEXT);
CREATE TABLE external_user_relation_v3(user_id INTEGER,remarks TEXT,real_remarks TEXT);
CREATE TABLE room_robot(robotid INTEGER,name TEXT,head_url TEXT);''',
        'session.db': '''CREATE TABLE conversation_table(id TEXT PRIMARY KEY,name TEXT,personal_room_avatar_url TEXT);
CREATE TABLE conversation_user_table(conversation_id TEXT,user_id INTEGER,nick_name TEXT);
CREATE TABLE conversation_member_nickname_table(room_id TEXT,userid INTEGER,nickname TEXT);''',
        'user_extend.db': 'CREATE TABLE colleague_remark_table(user_id INTEGER,remark_name TEXT);',
    }
    for name, schema in schemas.items():
        plain = directory / ('presentation-' + name)
        plain.unlink(missing_ok=True)
        db = sqlite3.connect(plain)
        db.executescript('PRAGMA page_size=4096;' + schema)
        if name == 'user.db':
            db.executemany('INSERT INTO user_table VALUES (?,?,?,?)', [(9007199254740995,'自己','','https://avatars.fixture.test/self.png'),(9007199254740997,peer_name,'','https://avatars.fixture.test/peer.png')])
        if name == 'session.db':
            db.executemany('INSERT INTO conversation_table VALUES (?,?,?)', [(room, display, 'https://avatars.fixture.test/peer.png') for room, display in room_names.items()])
        db.commit()
        db.close()
        data = plain.read_bytes()
        size = int.from_bytes(data[16:18], 'big')
        encrypted = b''.join(fixture.encrypt_page(data[i:i+size], i//size+1) for i in range(0,len(data),size))
        temporary = target / (name + '.next')
        temporary.write_bytes(encrypted)
        temporary.replace(target / name)
