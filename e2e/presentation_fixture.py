import importlib.util
import sqlite3
from pathlib import Path

spec = importlib.util.spec_from_file_location('encrypted_fixture', Path(__file__).with_name('wecom-local.py'))
fixture = importlib.util.module_from_spec(spec)
spec.loader.exec_module(fixture)


ACCOUNT = 9007199254740995
CORP = 9007199254740999


def write(directory, target, room_names, peer_name='小虾', *, colleague_remarks=None, external_remarks=None, extra_names=None, employees=(), foreign_employees=(), self_name='自己', self_avatar='https://avatars.fixture.test/self.png', self_description=None, self_description_field=53, conflicting_description=None):
    def varint(value):
        out = bytearray()
        while value >= 128:
            out.append((value & 127) | 128)
            value >>= 7
        return bytes(out + bytes([value]))
    def field(number, value):
        return varint(number * 8 + 2) + varint(len(value)) + value
    def biography(number, value):
        attribute = field(1, '个人简介'.encode()) + field(2, value.encode()) + field(3, b'fixture-personal-biography') + b'\x20\x00'
        return field(number, field(1, attribute))
    schemas = {
        'user.db': '''CREATE TABLE user_table(id INTEGER PRIMARY KEY,name TEXT,english_name TEXT,avator_url TEXT,corp_id INTEGER,pb_content BLOB);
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
            db.executemany('INSERT INTO user_table(id,name,english_name,avator_url) VALUES (?,?,?,?)', [(9007199254740995,self_name,'',self_avatar),(9007199254740997,peer_name,'','https://avatars.fixture.test/peer.png')])
            db.executemany('INSERT INTO user_table(id,name,english_name,avator_url) VALUES (?,?,?,?)', [(user_id, name, '', '') for user_id, name in (extra_names or {}).items()])
            for corporation, ids in ((CORP, (ACCOUNT, *employees)), (CORP + 1, foreign_employees)):
                for user_id in ids:
                    native = f"employee-{user_id}".encode()
                    profile = b"\x82\x02" + bytes([len(native)]) + native
                    if user_id == ACCOUNT and self_description is not None:
                        profile += biography(self_description_field, self_description)
                    if user_id == ACCOUNT and conflicting_description is not None:
                        profile += biography(90 if self_description_field == 53 else 53, conflicting_description)
                    db.execute('UPDATE user_table SET corp_id=?,pb_content=? WHERE id=?', (corporation, profile, user_id))
            db.executemany('INSERT INTO external_user_relation_v3 VALUES (?,?,?)', [(user_id, *remarks) for user_id, remarks in (external_remarks or {}).items()])
        if name == 'session.db':
            db.executemany('INSERT INTO conversation_table VALUES (?,?,?)', [(room, display, 'https://avatars.fixture.test/peer.png') for room, display in room_names.items()])
        if name == 'user_extend.db':
            db.executemany('INSERT INTO colleague_remark_table VALUES (?,?)', (colleague_remarks or {}).items())
        db.commit()
        db.close()
        data = plain.read_bytes()
        size = int.from_bytes(data[16:18], 'big')
        encrypted = b''.join(fixture.encrypt_page(data[i:i+size], i//size+1) for i in range(0,len(data),size))
        temporary = target / (name + '.next')
        temporary.write_bytes(encrypted)
        temporary.replace(target / name)
