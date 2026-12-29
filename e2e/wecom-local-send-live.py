import argparse
import datetime
import json
import os
from pathlib import Path
import time
import urllib.request
import uuid


def main():
    parser=argparse.ArgumentParser()
    parser.add_argument('--home',required=True)
    parser.add_argument('--room',required=True)
    parser.add_argument('--room-key')
    parser.add_argument('--output',required=True)
    args=parser.parse_args()
    os.umask(0o077)
    home,root=Path(args.home).resolve(),Path(args.output).resolve()
    root.mkdir(parents=True,exist_ok=False)
    import sqlite3
    with sqlite3.connect(home/'state/rooms.db') as _conn:
        _conn.row_factory=sqlite3.Row
        identities=[dict(r) for r in _conn.execute("SELECT id,channel,source,conversation FROM rooms WHERE registered=1 AND channel='wecom-local' AND conversation=?",(args.room,))]
    if args.room_key:identities=[r for r in identities if r['id']==args.room_key]
    assert len(identities)==1,'select exactly one bound Room with --room-key'
    room_id=identities[0]['id']
    token=(home/'credentials/mcp-token').read_text().strip()

    room=home/'rooms'/room_id
    assert (room/'context/messages.log').is_file(),'the target must already exist in the client Room store'
    marker='aicat MCP 客户端回复验证 '+datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    arguments={'target_room_id':room_id,'text':marker}
    (root/'request.json').write_text(json.dumps(arguments,ensure_ascii=False,indent=2)+'\n')
    report={'passed':False,'coverage':'Production installed app, authenticated HTTP MCP, plugin-side conversation name resolution and bundled AppleScript with conversation title check; later DB/WAL echo independently observed in Room. Script success does not establish recipient delivery or read status.','roomId':room_id,'checks':[]}
    def check(name,condition):
        assert condition,name
        report['checks'].append(name)
    def call():
        raw=json.dumps({'jsonrpc':'2.0','id':uuid.uuid4().hex,'method':'tools/call','params':{'name':'messages_send','arguments':arguments}}).encode()
        request=urllib.request.Request('http://127.0.0.1:9981/mcp',raw,{'Content-Type':'application/json','Accept':'application/json, text/event-stream','MCP-Protocol-Version':'2025-06-18','Authorization':'Bearer '+token})
        with urllib.request.urlopen(request,timeout=125) as response:result=json.load(response)
        if 'error' in result:raise AssertionError('MCP protocol error')
        result=result['result']
        if result.get('isError'):raise AssertionError('MCP send was rejected')
        return result.get('structuredContent') or json.loads(result['content'][0]['text'])
    try:
        started=time.monotonic()
        receipt=call()
        report['mcpDurationMs']=round((time.monotonic()-started)*1000,2)
        (root/'receipt.json').write_text(json.dumps(receipt,ensure_ascii=False,indent=2)+'\n')
        report['receiptStatus']=receipt['status'];report['requestId']=receipt.get('id')
        check('real MCP returns sent at client script completion without a database message ID',receipt['status']=='sent' and receipt.get('result',{}).get('confirmation')=='client_script' and not receipt['result'].get('messageId'))
        echo_started=time.monotonic()
        deadline=echo_started+120
        while time.monotonic()<deadline:
            context=room/'context/messages.log'
            messages=[json.loads(line) for line in context.read_text().splitlines()] if context.exists() else []
            found=[m for m in messages if m.get('self') and m.get('msgid') and m.get('text',{}).get('content')==marker]
            if found:break
            time.sleep(.25)
        matches=[m for m in messages if m.get('text',{}).get('content')==marker]
        check('the send is not written to the Room log; exactly one self database echo preserves the exact text',len(found)==1 and len(matches)==1 and found[0]['text']['content']==marker and found[0].get('self') is True)
        report['echoWaitAfterReceiptMs']=round((time.monotonic()-echo_started)*1000,2)
        local_id=found[0]['msgid']
        check('no duplicate Room journal is created',not (room/'messages.jsonl').exists())
        report['localMessageId']=local_id
        report['passed']=True
    except Exception as error:
        report['error']=str(error)
        raise
    finally:
        (root/'report.json').write_text(json.dumps(report,ensure_ascii=False,indent=2)+'\n')
        print(json.dumps(report,ensure_ascii=False))

if __name__=='__main__':main()
