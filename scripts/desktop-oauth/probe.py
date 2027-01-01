import os
import subprocess,json,pathlib,signal
p=subprocess.Popen([os.environ.get('CIBO_TEST_CLI','/Applications/ChatGPT.app/Contents/Resources/codex-cli/bin/codex'),'app-server'],stdin=-1,stdout=-1,stderr=open('probe.log','w'),text=True)
def call(i,m,a):
 p.stdin.write(json.dumps(dict(id=i,method=m,params=a))+'\n');p.stdin.flush()
 for line in p.stdout:
  r=json.loads(line)
  if r.get('id')==i:
   if "error" in r: print("rpc failed",m,r["error"]["code"])
   return r.get('result',{})
try:
 signal.alarm(115)
 call(1,'initialize',dict(clientInfo=dict(name='diagnostic',version='1'),capabilities=dict(experimentalApi=True)))
 x=call(2,'plugin/read',dict(marketplacePath=str(pathlib.Path('market/.agents/plugins/marketplace.json').resolve()),pluginName='cibo-drive'))
 y=x.get('plugin',x);print(y.keys(),y.get('mcpServers'),len(y.get('skills',[])),flush=True)
 assert y.get('mcpServers')==['cibo-drive'] and len(y['skills'])==11
 before=call(3,'mcpServerStatus/list',{}).get('data',[])
 print('Before login',[(s['name'],s['authStatus'],len(s['tools'])) for s in before],flush=True)
 assert any(s['name']=='cibo-drive' and s['authStatus']=='notLoggedIn' and not s['tools'] for s in before)
 print('Explicit OAuth RPC test only. No GUI assertion.',flush=True)
 a=call(4,'mcpServer/oauth/login',dict(name='cibo-drive'))
 assert 'authorizationUrl' in a
 print('DCR passed',flush=True)
 subprocess.run(['node','consent.mjs'],input=a['authorizationUrl'],text=True,check=True)
 for line in p.stdout:
  n=json.loads(line)
  if n.get('method')=='mcpServer/oauthLogin/completed':
   print('oauth',n['params']['success'],n['params'].get('error'),flush=True)
   assert n['params']['success']
   break
 call(5,'config/mcpServer/reload',{})
 for s in call(6,'mcpServerStatus/list',{}).get('data',[]):print(s.get('name'),s.get('authStatus'),len(s.get('tools',{})))
 t=call(7,'thread/start',dict(ephemeral=True,sandbox='read-only'))['thread']['id']
 for i,(tool,args) in enumerate([('connection_status',{}),('search_passages',{'question':'Atlas'})],8):
  reply=call(i,'mcpServer/tool/call',dict(threadId=t,server='cibo-drive',tool=tool,arguments=args))
  print('MCP',tool,reply.get('isError'),bool(reply.get('content')),'Atlas' in str(reply),flush=True)
  assert reply.get('content') and not reply.get('isError') and 'Atlas' in str(reply)
finally:p.terminate()
