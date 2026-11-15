import argparse
import datetime
import hashlib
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
    parser.add_argument('--search-name',required=True)
    parser.add_argument('--room-key')
    parser.add_argument('--output',required=True)
    args=parser.parse_args()
    os.umask(0o077)
    home,root=Path(args.home).resolve(),Path(args.output).resolve()
    root.mkdir(parents=True,exist_ok=False)
    identities=[json.loads(p.read_text()) for p in (home/'rooms').glob('*/room.json') if json.loads(p.read_text())['channel']=='wecom-local' and json.loads(p.read_text())['conversation']==args.room]
    if args.room_key:identities=[r for r in identities if r['id']==args.room_key]
    assert len(identities)==1,'select exactly one bound Room with --room-key'
    credential=identities[0]
    source=credential['source']
    token=(home/'mcp-token').read_text().strip()

    room=home/'rooms'/hashlib.sha256(('wecom-local\0'+source+'\0'+args.room).encode()).hexdigest()
    assert (room/'context/messages.log').is_file(),'the target must already exist in the client Room store'
    marker='aicat MCP 客户端回复验证 '+datetime.datetime.now().strftime('%Y%m%d-%H%M%S')
    event={'specversion':'1.0','id':'live-reply-'+uuid.uuid4().hex,'source':'aicat-agent://mcp','type':'org.aicat.message.send.requested.v1','datacontenttype':'application/json','data':{'action':'send','roomid':args.room,'search_name':args.search_name,'msgtype':'text','text':{'content':marker}}}
    (root/'request.json').write_text(json.dumps({'channel':'wecom-local','event':event},ensure_ascii=False,indent=2)+'\n')
    report={'passed':False,'coverage':'Production installed app, authenticated HTTP MCP and bundled AppleScript completion; later DB/WAL echo independently observed in Room. Script success does not establish recipient delivery or read status.','requestId':event['id'],'checks':[]}
    def check(name,condition):
        assert condition,name
        report['checks'].append(name)
    def call():
        raw=json.dumps({'jsonrpc':'2.0','id':uuid.uuid4().hex,'method':'tools/call','params':{'name':'messages_send','arguments':{'channel':'wecom-local','event':event}}}).encode()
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
        report['receiptStatus']=receipt['status']
        check('real MCP returns sent at client script completion without a database message ID',receipt['status']=='sent' and receipt.get('result',{}).get('confirmation')=='client_script' and not receipt['result'].get('messageId'))
        echo_started=time.monotonic()
        deadline=echo_started+120
        while time.monotonic()<deadline:
            context=room/'context/messages.log'
            messages=[json.loads(line) for line in context.read_text().splitlines()] if context.exists() else []
            found=[m for m in messages if m.get('outgoing') and m.get('local_id') and m.get('text',{}).get('content')==marker]
            if found:break
            time.sleep(.25)
        matches=[m for m in messages if m.get('text',{}).get('content')==marker]
        intents=[m for m in matches if m.get('msgid')==event['id'] and m.get('outgoing') and not m.get('local_id')]
        check('one durable send intent and one actual database echo preserve the exact text and source identity',len(found)==1 and len(intents)==1 and len(matches)==2 and found[0]['text']['content']==marker and found[0].get('outgoing') is True)
        report['echoWaitAfterReceiptMs']=round((time.monotonic()-echo_started)*1000,2)
        local_id=found[0]['local_id']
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
