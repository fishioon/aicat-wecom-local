import base64
import hashlib
import json
import time


def verify(card, insert, wait, completed, agent_message, check, wire, number, native_text, mcp, home, port, room_id, root, voice_envelope):
    def entry(kind, field, payload):
        return wire(1, number(2, 1700000000) + number(5, kind) + wire(field, payload))

    def record(*items):
        return b''.join(items) + wire(2, b'Forwarded history')

    urls = ['https://mp.weixin.qq.com/s?fixture=' + str(i) for i in range(56)]
    links = [entry(13, 105, wire(1, url.encode()) + wire(3, ('Article ' + str(i)).encode())) for i, url in enumerate(urls)]
    payload = record(*links)
    sent = insert(payload, typ=4)
    wait(lambda: completed(sent), 'forwarded links reach the Agent')
    incoming = agent_message(sent)
    check('all 56 forwarded article URLs reach the Agent in order without covers',
          incoming['msgtype'] == 'chatrecord' and
          [json.loads(item['content'])['link_url'] for item in incoming['chatrecord']['item']] == urls)

    def fetch(media_id):
        result = mcp(home, port, 'messages_get_media', {'room_id': room_id, 'media_id': media_id})
        assert result['status'] == 'available', result
        return (home / 'rooms' / room_id / result['path']).read_bytes()

    check('forwarded messages use archive fields without a second parsing protocol',
          'original' not in incoming and 'parsing' not in incoming and
          all(set(item) == {'type', 'msgtime', 'content'} for item in incoming['chatrecord']['item']))

    unknown = entry(9999, 199, b'opaque\x00\xff')
    partial = card('partial-record', record(links[0], unknown, links[1]), typ=4)
    items = partial['chatrecord']['item']
    check('unknown nested entries keep their position and exact payload',
          len(items) == 3 and items[1]['type'] == 'ChatRecordUnknown' and
          base64.b64decode(json.loads(items[1]['content'])['raw_content']) == b'opaque\x00\xff')
    unknown_top = card('unknown-top', b'opaque\x00\xff', typ=9999)
    check('unknown top-level messages preserve exact bytes instead of an empty body',
          unknown_top['msgtype'] == 'unknown' and
          base64.b64decode(unknown_top['info']['raw_content']) == b'opaque\x00\xff')

    png = base64.b64decode('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aP2sAAAAASUVORK5CYII=')
    md5 = hashlib.md5(png).hexdigest()
    image = entry(14, 103, number(4, len(png)) + wire(10, md5.encode()))
    image_cache = root / 'image-cache' / time.strftime('%Y-%m') / (md5 + '_HD') / 'forwarded.png'
    image_cache.parent.mkdir(parents=True, exist_ok=True)
    image_cache.write_bytes(png)
    inner = record(image, links[0], unknown)
    nested = card('nested-record', record(entry(4, 107, inner)), typ=4)
    nested_items = json.loads(nested['chatrecord']['item'][0]['content'])['item']
    media_id = json.loads(nested_items[0]['content'])['media_id']
    check('nested forwarded image can be fetched through the normal Room media API', fetch(media_id) == png)
    mixed = card('mixed-record', entry(4, 107, inner) + entry(2, 101, native_text('after')), typ=673)
    check('rich mixed containers share nested parsing and retain unknown entries',
          len(mixed['mixed']['item']) == 2 and
          json.loads(mixed['mixed']['item'][0]['content'])['item'][2]['type'] == 'ChatRecordUnknown')

    file_bytes = b'forwarded file\n'
    file_hash = hashlib.md5(file_bytes).hexdigest()
    file_cache = root / 'Files' / time.strftime('%Y-%m') / file_hash / 'sample.txt'
    file_cache.parent.mkdir(parents=True, exist_ok=True)
    file_cache.write_bytes(file_bytes)
    file_payload = wire(2, b'sample.txt') + number(4, len(file_bytes)) + wire(10, file_hash.encode())
    file_record = card('forwarded-file', record(entry(15, 104, file_payload)), typ=4)
    check('forwarded file uses the same decoder and media retrieval as a direct file',
          fetch(json.loads(file_record['chatrecord']['item'][0]['content'])['media_id']) == file_bytes)

    voice_bytes = b'#!AMR\nfixture-voice'
    voice_hash = hashlib.md5(voice_bytes).hexdigest()
    voice_cache = root / 'Voices' / time.strftime('%Y-%m') / voice_hash / 'voice.dat'
    voice_cache.parent.mkdir(parents=True, exist_ok=True)
    voice_cache.write_bytes(voice_bytes)
    voice_record = card('forwarded-voice', record(entry(16, 106, wire(1, voice_envelope(5, voice_hash).encode()))), typ=4)
    check('forwarded voice retrieves the verified Voices cache format',
          fetch(json.loads(voice_record['chatrecord']['item'][0]['content'])['media_id']) == voice_bytes)

    large_payload = record(image, *[entry(2, 101, native_text('x' * 12000)) for _ in range(20)])
    large = card('large-record', large_payload, typ=4)
    check('large messages retain their complete archive body',
          'original' not in large and 'parsing' not in large and
          len(large['chatrecord']['item']) == 21 and
          all(json.loads(item['content'])['content'] == 'x' * 12000 for item in large['chatrecord']['item'][1:]))
    check('media inside a large forwarded record uses the same media API',
          fetch(json.loads(large['chatrecord']['item'][0]['content'])['media_id']) == png)
    card('after-large-message', native_text('still receiving'), typ=2)

    no_cover = card('no-cover', wire(1, b'https://example.org/page') + wire(3, b'Title'))
    no_author = card('no-author', wire(1, b'https://channels.weixin.qq.com/finder-preview/pages/feed?eid=export/fixture'))
    check('optional cover, description and author never erase a known URL',
          no_cover['link']['link_url'] == 'https://example.org/page' and
          no_author['link']['link_url'].startswith('https://channels.weixin.qq.com/'))
    notice = card('drive-notice', wire(4, '某人上传了文件'.encode()) + wire(5, b'report.pdf') + wire(6, b'1 MB'), typ=565)
    check('verified drive notification fields remain readable', notice['info']['filename'] == 'report.pdf')
