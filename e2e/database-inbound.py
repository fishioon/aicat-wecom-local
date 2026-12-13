"""Verify an incoming database message in AiCat and its persisted Room."""
import argparse
import json
import re
import time
import urllib.request
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--home', type=Path, required=True)
    parser.add_argument('--port', type=int, required=True)
    parser.add_argument('--room', required=True)
    parser.add_argument('--text', required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--timeout', type=float, default=45)
    args = parser.parse_args()
    if not args.text.strip():
        parser.error('provide the exact unique text from the sender')
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    report = {'passed': False, 'room': args.room, 'expectedText': args.text}
    deadline = time.monotonic() + args.timeout
    try:
        while True:
            with opener.open(f'http://127.0.0.1:{args.port}/api/rooms', timeout=5) as response:
                rooms = [r for r in json.load(response)
                         if r['channel'] == 'wecom-local' and r['displayName'] == args.room
                         and not r['conversation'].startswith('visible:')]
            if len(rooms) > 1:
                raise ValueError('The room name matches more than one WeCom Room')
            if rooms:
                room = rooms[0]
                if not re.fullmatch('[0-9a-f]{64}', room['id']):
                    raise ValueError('Unexpected Room ID')
                log = args.home / 'rooms' / room['id'] / 'context/messages.log'
                if log.is_file():
                    matches = []
                    with log.open(encoding='utf-8') as stream:
                        for line in stream:
                            if not line.endswith('\n'):
                                continue
                            item = json.loads(line)
                            if item.get('msgtype') == 'text' and item.get('text', {}).get('content') == args.text:
                                matches.append(item)
                    if matches:
                        if len(matches) != 1 or not re.fullmatch(r"wecom-local:[0-9]+", matches[0]["msgid"]) or matches[0].get('self', False) or matches[0]['roomid'] != room['conversation']:
                            raise ValueError('Expected one incoming message in the selected Room')
                        report.update(passed=True, roomID=room['id'], channel=room['channel'],
                                      messageID=matches[0]['msgid'], matchCount=1, incoming=True)
                        break
            if time.monotonic() >= deadline:
                raise TimeoutError('The Room does not contain the exact test message')
            time.sleep(0.5)
    except Exception as error:
        report['error'] = str(error)
        raise
    finally:
        args.output.parent.mkdir(parents=True, exist_ok=True)
        args.output.write_text(json.dumps(report, ensure_ascii=False, indent=2), encoding='utf-8')


if __name__ == '__main__':
    main()
