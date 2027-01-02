"""Isolated Atlas demo. Deliberately never follow any redirect, including OAuth."""
import base64
import hashlib
import http.client
import json
import os
import re
import secrets
from urllib.parse import parse_qs, urlencode, urlsplit

from compare import ORIGIN, seed, service


def exercise(client, password):
    base = urlsplit(client.base)
    assert base.hostname == '127.0.0.1' and base.path == '/api/'
    session = ''
    home = 'oauth/reviewer'

    def request(path, body=None, status=200, origin=ORIGIN, **headers):
        h = {'Cookie': session, 'Origin': origin}
        if isinstance(body, dict):
            h['Content-Type'] = 'application/x-www-form-urlencoded'
            body = urlencode(body)
        h.update(headers)
        c = http.client.HTTPConnection(base.hostname, base.port, timeout=10)
        try:
            c.request('GET' if body is None else 'POST', base.path + path, body, h)
            res = c.getresponse()
            data = res.read().decode()
            assert res.status == status, (path.split('?')[0], res.status, status)
            return res.headers, data
        finally:
            c.close()

    assert 'Atlas' in request(home)[1]
    assert 'three weeks' in request('reviewer/atlas/1')[1]
    request('reviewer/atlas/4', status=404)
    request(home+'/verify', dict(code='12345678'), 403)
    request(home, dict(email='invalid@example.invalid'), 403)
    login = dict(username='atlas-review', password=password)
    request(home+'/sign-in', login, 403, origin='https://wrong.example.invalid')
    request(home+'/sign-in', dict(login, password='bad'), 403)
    headers, _ = request(home+'/sign-in', login)
    session = headers['Set-Cookie'].split(';')[0]
    assert session.startswith('__Host-cibo-review=demo_')
    assert all(x in headers['Set-Cookie'] for x in ['HttpOnly','Secure','SameSite=Lax'])
    assert 'Atlas team drive' in request(home)[1]
    sample = (b'--Demo\r\nContent-Disposition: form-data; name="file"; filename="Demo.txt"\r\n'
              b'Content-Type: text/plain\r\n\r\ncibo-demo-unit <sample>\r\n--Demo--\r\n')
    form = {'Content-Type':'multipart/form-data; boundary=Demo'}
    request(home+'/files', sample.replace(b'Demo.txt',b'bad.exe'), 400, **form)
    request(home+'/files', sample, 303, **form)
    request(home+'/files', sample, 409, **form)
    file = re.search(r'/api/(oauth/reviewer/files/[a-f0-9-]+)', request(home)[1])[1]
    assert '&lt;sample&gt;' in request(file)[1]
    request(file, status=404, Cookie='')
    request(home+'/shared/unknown', status=404)
    verifier = secrets.token_urlsafe(32)
    challenge = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).decode().rstrip('=')
    callback = 'https://chatgpt.com/connector_platform_oauth_redirect'
    scope = 'documents:read mail:read mail:draft'
    auth = dict(response_type='code',client_id='cibo-chatgpt',redirect_uri=callback,
                code_challenge=challenge,code_challenge_method='S256',state='atlas-only',scope=scope)
    path = 'oauth/authorize?'+urlencode(auth)
    request('oauth/authorize?'+urlencode(dict(auth,scope='documents:read documents:write')),status=403)
    assert 'name=resume' in request(path,Cookie='__Host-cibo-review=expired')[1]
    ticket = re.search(r'name=ticket value="([^"]+)"',request(path)[1])[1]
    request(home+'/consent',dict(ticket=ticket),403,Cookie='')
    location = request(home+'/consent',dict(ticket=ticket),303)[0]['Location']
    assert location.startswith(callback+'?')
    query = parse_qs(urlsplit(location).query)
    assert query['state']==['atlas-only'] and query['iss']==[ORIGIN]
    request(home+'/consent',dict(ticket=ticket),403)
    trade = dict(grant_type='authorization_code',code=query['code'][0],client_id='cibo-chatgpt',
                 redirect_uri=callback,code_verifier=verifier)
    request('oauth/token',dict(trade,code_verifier='a'*43),400)
    token = json.loads(request('oauth/token',trade)[1])
    request('oauth/token',trade,400)
    refresh = dict(grant_type='refresh_token',client_id=trade['client_id'],refresh_token=token['refresh_token'])
    request('oauth/token',dict(refresh,scope='documents:read mail:send'),400)
    token = json.loads(request('oauth/token',refresh)[1])
    request('oauth/token',refresh,400)
    assert token['scope']==scope and 0 < token['expires_in'] <= 1800
    client.ctx['token']=token['access_token']

    def call(name, **args):
        reply = client.rpc('tools/call',dict(name=name,arguments=args))
        result=json.loads(reply['content'][0]['text'])
        assert result['demo'] is True
        return result['result']

    labels, = [t for t in client.rpc('tools/list', {})['tools'] if t['name']=='list_labels']
    assert 'project labels' in labels['description'] and 'sources' in labels['description']
    assert labels['annotations']['readOnlyHint'] is True
    assert call('list_labels') == [{'name':'Atlas','sources':['Team plans','Sample mailbox','Atlas Demo']}]
    assert call('connection_status')['team']=='Atlas'
    assert 'cibo-demo-unit' in call('search_passages',question='cibo-demo-unit')[0]['text']
    mail = call('list_mail_accounts')['connections'][0]['id']
    draft = call('prepare_mail_draft',connectionId=mail,mode='new',to=['pilot@example.invalid'],
                 body='Please confirm the revised schedule.',subject='Atlas pilot',cc=[],bcc=[],fileIds=[])
    assert draft['state']=='pending' and draft['externalChanges'] is False
    link=home+'/approval/'+draft['id']
    request(link,status=404,Cookie='')
    assert 'Atlas pilot' in request(link)[1]
    request(link,dict(decision='yes'))
    request(link,dict(decision='yes'),409)
    assert call('get_mail_draft_status',id=draft['id'])['state']=='simulated'
    request(home+'/logout',{})
    request(file,status=404)
    request('oauth/token',dict(refresh,refresh_token=token['refresh_token']),400)
    request('mcp',b'{}',401,Authorization='Bearer '+token['access_token'],**{'Content-Type':'application/json'})


if __name__ == '__main__':
    assert os.getenv('GITHUB_ACTIONS') == 'true'
    password = secrets.token_urlsafe(32)
    ctx = dict(seed(), reviewer=hashlib.sha256(password.encode()).hexdigest())
    for mode in ['node','rust']:
        with service(mode,ctx.copy()) as (c,_,_):
            exercise(c,password)
            print('ATLAS MATCH',mode,'sign-in, consent, PKCE, refresh, files, simulated approval and revocation',flush=True)
