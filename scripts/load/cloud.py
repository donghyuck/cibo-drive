"""Real HTTP protocol with loopback-only test providers and no account credentials."""
import base64
import hashlib
import http.client
import http.server
import json
import os
import subprocess
import threading
import time
import uuid
import urllib.parse as u
from compare import seed, service, ORIGIN

BINARY = b"fixture\x00\xff" * 6000
FOLDER = "application/vnd.google-apps.folder"


class Provider(http.server.BaseHTTPRequestHandler):
    def log_message(self,*args):
        pass

    def reply(self,data,code=200):
        raw = data if isinstance(data,bytes) else json.dumps(data).encode()
        self.send_response(code)
        self.send_header("Content-Type","image/png" if isinstance(data,bytes) else "application/json")
        self.send_header("Content-Length",str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def xml(self,code,body):
        assert self.headers["Authorization"]=="Basic "+base64.b64encode(b"reader:fixture").decode()
        self.rfile.read(int(self.headers["Content-Length"]))
        self.send_response(code)
        self.send_header("Content-Length",str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_OPTIONS(self):
        assert self.headers.get("Authorization","").startswith("Basic ")
        self.send_response(200)
        self.send_header("SVN-Youngest-Rev","9")
        self.send_header("SVN-Repository-UUID","769b977a-cb80-4c61-81b3-bbc6fa78769d")
        self.end_headers()

    def do_REPORT(self):
        self.xml(200,b'<S:log-report xmlns:S="svn:" xmlns:D="DAV:"><S:log-item><D:version-name>9</D:version-name><D:creator-displayname>reader</D:creator-displayname><S:date>today</S:date><D:comment>a &amp; b</D:comment></S:log-item></S:log-report>')

    def do_PROPFIND(self):
        rows="".join(f"<D:response><D:href>{s}</D:href><D:propstat><D:prop><D:resourcetype><D:collection/></D:resourcetype></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>" for s in ["/repo/","/repo/docs/","/other/","/repo/docs/child/"])
        rows+='<D:response><D:href>/repo/from-svn.txt</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>"v3"</D:getetag><D:getcontentlength>3</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'
        if self.path=="/repo/docs/":
            rows=rows[rows.index("<D:response><D:href>/repo/docs/"):rows.index("<D:response><D:href>/other/")]
            if getattr(self.server,"revision",0):
                rows+=f'<D:response><D:href>/repo/docs/readme.txt</D:href><D:propstat><D:prop><D:resourcetype/><D:getetag>"v{self.server.revision}"</D:getetag><D:getcontentlength>3</D:getcontentlength></D:prop><D:status>HTTP/1.1 200 OK</D:status></D:propstat></D:response>'
        self.xml(207,('<D:multistatus xmlns:D="DAV:">'+rows+'</D:multistatus>').encode())

    def do_GET(self):
        url=u.urlsplit(self.path)
        path=url.path
        body=self.rfile.read(int(self.headers.get("Content-Length","0")))
        if path=="/repo/docs/readme.txt":
            self.send_response(200)
            self.send_header("ETag",f'"v{self.server.revision}"')
            self.send_header("Content-Length","3")
            self.end_headers()
            self.wfile.write(b"one" if self.server.revision==1 else b"two")
            return
        if path=="/repo/from-svn.txt":
            assert self.headers.get("Authorization","").startswith("Basic ")
            self.send_response(200)
            self.send_header("ETag",'W/"v3"')
            self.send_header("Content-Length","3")
            self.end_headers()
            self.wfile.write(b"svn")
            return
        if path.startswith("/open-api.mybox.naver.com/v1/"):
            assert self.headers["Authorization"]=="Bearer test-token-only"
            def item(key):
                return dict(resourceId=key,name=key if key!="child" else "fixture.txt",type="folder" if key=="root" else "file",
                            parentId={"root":"0","child":"root","outside":"0"}[key],size=len(BINARY))
            if path.endswith("/drive/storage"):
                return self.reply(dict(quotaBytes=1024))
            if path.endswith("/drive/resources"):
                return self.reply(dict(resources=[item("root")]))
            if path.endswith("/folders/root/resources"):
                return self.reply(dict(resources=[item("child")]))
            if path.endswith("/search/resources/files"):
                return self.reply(dict(resources=[item("child"),item("outside")]))
            if path.endswith("/files/child/download"):
                return self.reply(dict(downloadUrl="https://files.naver.com/download"))
            if path.endswith("/drive/files"):
                assert json.loads(body)["fileSize"]==len(BINARY)
                return self.reply(dict(uploadUrl="https://files.naver.com/upload"))
            if path.endswith("/drive/folders") or path.endswith("/rename") or self.command=="DELETE":
                return self.reply({})
            key=path.split("/")[-1]
            return self.reply(item(key)) if key in ("root","child","outside") else self.reply({},404)
        if path.startswith("/files.naver.com/"):
            assert not self.headers.get("Authorization")
            if self.command=="POST":
                assert BINARY in body and b"Filedata" in body
                return self.reply({})
            return self.reply(BINARY)
        is_google=path.startswith(("/oauth2.googleapis.com/","/www.googleapis.com/"))
        assert is_google or path.startswith(("/login.microsoftonline.com/","/graph.microsoft.com/"))
        p="google" if is_google else "onedrive"
        if path=="/www.googleapis.com/oauth2/v3/certs":
            return self.reply(dict(keys=[self.server.key]))
        if path.endswith("/token"):
            f=u.parse_qs(body.decode())
            assert f["client_id"]==["fixture"] and f["client_secret"]==["fixture-secret"]
            if "code" in f:
                assert f["code"]==[p]
                digest=hashlib.sha256(f["code_verifier"][0].encode()).digest()
                assert base64.urlsafe_b64encode(digest).decode().rstrip("=")==self.server.challenge
                assert f['redirect_uri']==[self.server.callback]
                expiry=5
            else:
                assert f["refresh_token"]==[p+"-refresh"]
                self.server.refresh+=1
                expiry=3600
            return self.reply(dict(access_token=p+"-token",refresh_token=p+"-refresh",expires_in=expiry,scope=self.server.scope))
        assert self.headers["Authorization"]=="Bearer "+p+"-token"
        if path.endswith("/about"):
            return self.reply({"user":{"permissionId":"google-id"}})
        if path.endswith("/me/drive"):
            return self.reply(dict(id="drive",driveType="personal"))

        def item(i):
            isfile=i in ("file","outside")
            v=dict(id=i,name="copied.txt" if i=="file" and not is_google else i, size=0 if not isfile else len(BINARY))
            parent={"file":"selected","newdir":"selected","outside":"elsewhere","selected":"top","elsewhere":"top"}.get(i)
            if is_google:
                v.update(trashed=False,mimeType="image/png" if isfile else FOLDER,
                    capabilities=dict(canListChildren=True,canAddChildren=True,canRename=True,canTrash=True),
                    parents=[parent] if parent else [],version="2")
            else:
                if i=="newdir":v["cTag"]='"folder-version"'
                v["file" if isfile else "folder"]=dict(mimeType="image/png") if isfile else {}
                v.update(parentReference=dict(id=parent,driveId="drive"),eTag='"2"',webUrl="https://onedrive.live.com/example")
            return v

        if self.command in ("PUT","POST"):
            assert BINARY in body if self.command=="PUT" or "/upload/" in path else True
            if is_google:
                if "/upload/" in path:
                    assert b'"parents":["selected"]' in body
                    return self.reply(dict(id="new",name="test.bin"))
                assert json.loads(body)["parents"]==["selected"]
            elif self.command=="PUT":
                assert body==BINARY and "conflictBehavior=fail" in url.query
                return self.reply(dict(id="new",name="test.bin",file={}))
            else:
                assert json.loads(body)["@microsoft.graph.conflictBehavior"]=="fail"
            return self.reply(dict(id="newdir",name="folder",folder={}))
        if not is_google and "includeDeletedItems=true" in url.query:
            if path.endswith("/newdir") and self.command=="DELETE":
                assert self.headers["If-Match"]=='"folder-version"'
                self.send_response(204)
                self.end_headers()
                return
            assert path.endswith("/file")
            return self.reply(dict(id="file",deleted={}))
        if self.command in ("PATCH","DELETE"):
            if path.endswith("/newdir") and self.command=="DELETE":
                assert self.headers["If-Match"]=='"folder-version"'
                self.send_response(204)
                self.end_headers()
                return
            assert path.endswith("/file")
            if not is_google:
                assert self.headers["If-Match"]=='"2"'
                if self.command=="DELETE":
                    self.send_response(204)
                    self.end_headers()
                    return
            return self.reply({"id":"file"})
        if "/search(q=" in path:
            return self.reply(dict(value=[item("file"),item("outside")]))
        if path.endswith("/content"):
            return self.reply(BINARY)
        if path.endswith(("/files","/children")):
            if is_google and "sha256Checksum" in u.parse_qs(url.query).get("fields",[""])[0]:
                f=item("file")
                f["capabilities"]["canDownload"]=True
                f["sha256Checksum"]=hashlib.sha256(BINARY).hexdigest()
                return self.reply(dict(files=[f]))
            if "name =" in u.parse_qs(url.query).get("q",[""])[0]:
                return self.reply(dict(files=[]))
            entries=[item("file"),item("outside"),item("selected")]
            return self.reply(dict(files=entries,value=entries))
        i=path.split("/")[-1]
        self.reply(item("top" if i=="root" else i))

    do_POST=do_PUT=do_PATCH=do_DELETE=do_GET


def test(server):
    ctx=dict(seed(),cloud=server.server_port)
    with service("rust",ctx) as (client,_,_),service("node",ctx) as (node,_,_):
        def raw(path,body,cookie):
            url=u.urlsplit(client.base)
            c=http.client.HTTPConnection(url.hostname,url.port,timeout=15)
            c.request("POST" if body else "GET",url.path+path,json.dumps(body) if body else None,
                      {"Origin":ORIGIN,"Cookie":cookie,"Content-Type":"application/json"})
            r=c.getresponse()
            data=r.read()
            c.close()
            return r.status,r.headers,data

        fixture=json.loads(subprocess.check_output(["node","scripts/load/identity.mjs"]))
        server.key=fixture["key"]
        for credential in fixture["invalid"]:
            assert raw("login",dict(credential=credential),"")[0]==401
        status,h,_=raw("login",dict(credential=fixture["good"]),"")
        assert status==204,status
        session=h["Set-Cookie"].split(";")[0]
        assert json.loads(node.call("me",Cookie=session))["id"]==ctx["actor"]["id"]
        node.call("logout",{},204,Cookie=session)
        client.call("me",Cookie=session,status=401)
        print("OIDC PASS signed login, issuer, audience, validity, email, fixture user, signature and logout",flush=True)

        login=dict(address="https://svn.example.invalid/repo",username="reader",password="fixture")
        client.call("personal-svn/test",dict(login,address="https://other.invalid/repo"),403)
        client.call("personal-svn/test",login,204)
        saved=json.loads(client.call("personal-svn",login,201))
        assert saved in json.loads(node.call("personal-svn"))["connections"]
        for provider in ["google","onedrive"]:
            google=provider=="google"
            status,h,data=raw("personal-drives/start",dict(provider=provider,write=True),ctx["member"])
            assert status==200,status
            auth=u.urlsplit(json.loads(data)["url"])
            assert auth.hostname==("accounts.google.com" if google else "login.microsoftonline.com")
            params=u.parse_qs(auth.query)
            server.challenge=params["code_challenge"][0]
            server.callback=params["redirect_uri"][0]
            server.scope=params["scope"][0]
            cookie=h["Set-Cookie"].split(";")[0]
            cb=server.callback.split("/api/")[1]+"?code="+provider+"&state="+params["state"][0]
            status,h,_=raw(cb,None,"")
            assert status==303 and h["Location"].startswith(ORIGIN+"/?personalDrive=failed")
            status,h,_=raw(cb,None,cookie)
            assert status==303 and "personalDrive=connected" in h["Location"],h["Location"]
            assert "personalDrive=failed" in raw(cb,None,cookie)[1]["Location"]
            def connections(c):
                return json.loads(c.call("personal-drives"))["connections"]
            row=next(x for x in connections(client) if x["provider"]==provider)
            path="personal-drives/"+("google/" if google else "")+row["id"]+"/"
            def get(op):
                return json.loads(client.call(path+op))
            picker=get("picker" if google else "folder?select=1")
            assert [x["id"] for x in picker["entries"]]==["selected"]
            linked=json.loads(client.call(path+"root",dict(folder="selected")))
            expected=linked if google else dict(linked,writeAccess=True)
            assert expected in connections(node) and linked["rootName"]=="selected"
            assert connections(node)==connections(client)
            assert [x["id"] for x in get("folder")["entries"]]==["file"]
            client.call(path+"open?item=outside",status=404)
            client.call(path+"folder?root=elsewhere",status=404)
            point=dict(provider=provider,drive=row["id"],root="selected")
            grant="personal-drives/copy-access"
            assert not json.loads(client.call(grant,point))["active"]
            assert json.loads(client.call(grant,dict(point,enable=True)))["until"]>0
            assert json.loads(client.call(grant,point))["active"]
            assert json.loads(client.call(grant,dict(point,enable=False)))["until"]==0
            if google:
                body=dict(connectionId=saved["id"],path="")
                addr=path+"svn?root=selected&folder=selected"
                client.call(path+"svn?root=selected&folder=outside",body,404)
                link=json.loads(client.call(addr,body,201))
                client.call(addr,body,409)
                base=path+"svn/"+link["id"]
                assert json.loads(client.call(base+"/commit"))==json.loads(node.call(base+"/commit"))=={"history":[]}
                assert json.loads(client.call("svn-commit/"+ctx["root"]))==json.loads(node.call("svn-commit/"+ctx["root"]))
                def binding():
                    result=get("svn")
                    assert result==json.loads(node.call(path+"svn"))
                    return result["bindings"][0]
                assert not binding()["reviewEnabled"]
                client.call(base+"/history-access",dict(enabled=True),404)
                client.call(base+"/review-access",dict(enabled=True))
                client.call(base+"/history-access",dict(enabled=True))
                assert binding()["historyEnabled"]
                client.call(base+"/wbs-access",dict(fileId="file"),403)
                client.call(base+"/wbs-access",dict(fileId=None))
                opts=dict(rules=["*.tmp","*.tmp"],generation=link["generation"])
                client.call(base+"/ignore",dict(opts,rules=["../bad"]),400)
                assert json.loads(client.call(base+"/ignore",opts))==dict(rules=["*.tmp"])
                client.call(base+"/ignore",opts,409)
                policy=base+"/commit-access"
                current=json.loads(client.call(policy))
                assert not current["enabled"]
                change=dict(enabled=True,version=current["version"])
                changed=json.loads(client.call(policy,change))
                assert changed["enabled"]
                client.call(policy,change,409)
                client.call(policy,dict(enabled=False,version=changed["version"]))
                client.call(base+"/review-access",dict(enabled=False))
                assert not binding()["historyEnabled"]
                client.call(base,method="DELETE",status=204)
                assert get("svn")==dict(bindings=[])
                link=json.loads(client.call(addr,dict(body,path="docs"),201))
                base=path+"svn/"+link["id"]
                status=base+"/task"
                assert json.loads(client.call(status))==dict(task=None)
                policy=base+"/commit-access"
                current=json.loads(client.call(policy))
                client.call(policy,dict(enabled=True,version=current["version"]))
                plan=json.loads(client.call(base+"/compare",{}))
                assert plan["rows"][0]["actions"]==["stage"] and not plan["staged"]
                stage=dict(snapshot=plan["snapshot"],choices=[dict(action="stage",path="file")])
                client.call(base+"/apply",dict(stage,snapshot="0"*64),409)
                ticket={"X-Cibo-Sync-Task":str(uuid.uuid4())}
                task=json.loads(client.call(base+"/apply",stage,202,**ticket))["task"]
                for _ in range(100):
                    report=json.loads(client.call(status))["task"]
                    if report["status"]!="running":
                        break
                    time.sleep(.05)
                assert report["id"]==task["id"] and report["status"]=="done",report
                assert json.loads(client.call(base+"/apply",stage,202,**ticket))["task"]==report
                assert not json.loads(client.call(base+"/compare",{}))["staged"][0]["stale"]
                review=json.loads(client.call(base+"/commit/preview",{}))
                assert review["entries"][0]["action"]=="add"
                approval=dict(review=review["review"],groups=[review["entries"][0]["group"]],message="fixture only",confirmDelete=False)
                client.call(base+"/commit/approve",dict(approval,groups=[]),409)
                client.call(base+"/commit/approve",dict(approval,groups=approval["groups"]*2),409)
                client.call(base+"/commit/approve",approval,403)
                client.call(base+"/commit/verify",{},409)
                assert json.loads(client.call(base+"/commit"))=={"history":[]}
                unstage=dict(stage,choices=[dict(action="unstage",path="file")])
                assert json.loads(client.call(base+"/apply",unstage))["results"][0]["ok"]
                assert not json.loads(client.call(base+"/compare",{}))["staged"]
                client.call(base+"/commit/approve",approval,409)
                client.call(base,method="DELETE",status=204)
                print("GOOGLE SYNC MATCH scoped inventory, stage, status, preview, replay and unstage",flush=True)
                print("GOOGLE SVN MATCH ownership, ancestry, overlap, grants, ignore version and revoke",flush=True)
            assert raw(path+"open?item=file",None,ctx["member"])[0]==303
            if not google:
                assert get("permissions")["canCreateFiles"]
                query="personal-drives/search?q=file&root=selected&connection="+row["id"]
                hits=json.loads(client.call(query))
                assert not hits["failures"] and [x["id"] for x in hits["results"]]==["file"],hits
                events=[json.loads(x[6:]) for x in client.call(query+"&stream=1").decode().splitlines() if x]
                assert events[-1]==dict(hits,done=True)
                client.call(query.replace("selected","outside"),status=404)
                client.call("copy-group",dict(point,team=ctx["root"],direction="to_team",personal="selected",items=["outside"]),409)
                client.call("copy-file",dict(point,team=ctx["root"],direction="to_team",personal="outside"),404)
                grouped=json.loads(client.call("copy-group",dict(point,team=ctx["root"],direction="to_team",personal="selected",items=["file"])))
                assert grouped==dict(copied=True,completed=["copied.txt"]),grouped
                copied=next(f for f in json.loads(node.call("folder"))["entries"] if f["name"]=="copied.txt")
                assert node.call("files/"+copied["id"])==BINARY
                print("PERSONAL SEARCH MATCH scoped, stale, outside, SSE and copy grants",flush=True)
                for op in ["download","thumbnail","preview"]:
                    assert client.call(path+op+"?item=file")==BINARY
            assert json.loads(client.call(path+"folders",dict(parent="selected",name="folder"),201))["id"]=="newdir"
            assert json.loads(client.call(path+"upload?folder=selected&name=test.bin",BINARY,201))["id"]=="new"
            client.call(path+"file-change?item=file",dict(name="renamed"),409)
            client.call(path+"file-change?item=file",dict(name="renamed"),200 if google else 204,**{"If-Match":'"2"'})
            client.call(path+"file?item=file",status=200 if google else 204,method="DELETE",**{"If-Match":'"2"'})
            if not google:
                trash_url="personal-drives/trash"
                trash=json.loads(client.call(trash_url))
                assert not trash["partial"] and len(trash["items"])==1
                assert trash["items"][0]["id"]==row["id"]+":file" and trash["items"][0]["rootName"]=="selected"
                assert json.loads(client.call(trash_url+"?offset=1"))["items"]==[]
                client.call(trash_url+"?offset=100001",status=400)
                client.call(path+"folder?item=selected",status=409,method="DELETE",**{"If-Match":'"2"'})
                client.call(path+"folder?item=newdir",status=409,method="DELETE",**{"If-Match":'"2"'})
                client.call(path+"folder?item=newdir",status=204,method="DELETE",**{"If-Match":'"folder-version"'})
            assert not json.loads(client.call(path+"root?root=selected",method="DELETE"))["roots"]
            if not google:
                assert json.loads(client.call(trash_url))["items"]==[]
            print("CLOUD PASS",provider,"PKCE, replay, refresh, folder scope, bytes and version checks",flush=True)
        assert server.refresh==2
        path="personal-svn/"+saved["id"]
        assert json.loads(client.call(path+"/history",{}))["revisions"]==[dict(revision="9",author="reader",date="today",message="a & b")]
        assert json.loads(client.call(path+"/directories"))["directories"]==["docs"]
        client.call(path+"/directories?path=..",status=400)
        repo=dict(provider="svn",id=saved["id"])
        items=json.loads(client.call("repository-import/list",dict(repo,page=1,directory="")))["items"]
        assert len(items)==2,items
        selection=dict(repo,path="from-svn.txt",parent=ctx["root"],version='"v3"',size=3)
        for extra,status in [(dict(path="../file.txt"),400),(dict(size=2),409),(dict(version='"v2"'),409)]:
            client.call("repository-import/file",dict(selection,**extra),status)
        imported=json.loads(client.call("repository-import/file",selection,201))
        node.verify(imported,b"svn")
        policy={"connectionId":saved["id"],"path":"","create":True,"update":False,"delete":False,
                "push":{"create":False,"update":False,"delete":False}}
        folders="personal-svn/folders/"
        dest=folders+ctx["root"]+"/import"
        client.call(dest,dict(policy,path=".."),400)
        bound=json.loads(client.call(dest,policy,201))
        client.call(dest,policy,409)
        setting=folders+bound["folderId"]+"/settings"
        assert json.loads(node.call(setting))["settings"]==bound["settings"]
        client.call(setting,dict(policy,path="docs"),409,method="PUT")
        updated=json.loads(client.call(setting,dict(policy,update=True),method="PUT"))
        assert json.loads(node.call(setting))==json.loads(client.call(setting))==dict(settings=updated["settings"])
        preview="svn-folder-sync/"+bound["folderId"]+"/preview"
        client.call(preview,dict(includeHidden="yes"),400)
        # The root response contains out-of-scope entries. Never infer removals.
        client.call(preview,{},502)
        docs=json.loads(client.call(dest,dict(policy,path="docs"),201))
        check="svn-folder-sync/"+docs["folderId"]+"/preview"
        empty=json.loads(client.call(check,{}))
        assert empty["changes"]==empty["batch"]==empty["items"]==[]
        key=[docs["folderId"],False,True,saved["id"],"docs",True,False,False,[],[],[]]
        assert empty["token"]==hashlib.sha256(json.dumps(key,separators=(",",":")).encode()).hexdigest()
        apply="svn-folder-sync/"+docs["folderId"]+"/apply"
        client.call(apply,dict(token="0"*64),409)
        client.call(folders+docs["folderId"]+"/settings",dict(policy,path="docs",update=True,delete=True),method="PUT")
        for rev,action,data in [(1,"create",b"one"),(2,"update",b"two"),(0,"delete",None)]:
            server.revision=rev
            pending=json.loads(client.call(check,{}))
            assert pending["batch"]==["readme.txt"] and pending["changes"][0]["action"]==action
            request=dict(token=pending["token"],selection=[pending["changes"][0]["choice"]])
            if not rev:
                client.call(apply,request,400)
                request["deleteConfirmed"]=True
            assert json.loads(client.call(apply,request))==dict(applied=1,next=None)
            client.call(apply,request,409)
            assert not json.loads(client.call(check,{}))["changes"]
            entries=json.loads(node.call("folder?id="+docs["folderId"]))["entries"]
            if rev:
                assert node.call("files/"+entries[0]["id"])==data
            else:
                assert not entries
        commit="svn-commit/"+docs["folderId"]+"/"
        query=commit+"status?connectionId="+saved["id"]
        status=json.loads(client.call(query))
        assert status["canPull"] and not status["canPush"] and not status["send"]
        request=dict(connectionId=saved["id"],message="isolated review only")
        client.call(commit+"preview",request,403)
        access=dict(policy,path="docs",push={"create":True,"update":False,"delete":False})
        client.call(folders+docs["folderId"]+"/settings",access,method="PUT")
        new=json.loads(client.call("files?parent="+docs["folderId"]+"&name=local.txt",b"local change",201))
        status=json.loads(client.call(query))
        assert status["canPush"] and status["revision"]==9 and status["send"][0]["action"]=="add"
        review=json.loads(client.call(commit+"preview",dict(request,itemIds=[new["id"]])))
        assert review["changes"][0]["id"]==new["id"]
        client.call(commit+review["id"]+"/reject",{},204)
        client.call(commit+review["id"]+"/reject",{},409)
        assert json.loads(node.call(commit[:-1]))["history"][0]["status"]=="rejected"
        trial=json.loads(client.call(commit+"preview",dict(request,itemIds=[new["id"]])))
        approve=commit+trial["id"]+"/approve"
        verify=commit+trial["id"]+"/verify"
        selected=dict(groups=[new["id"]],confirmed=True)
        client.call(verify,{},409)
        client.call(approve,dict(selected,confirmed=False),409)
        client.call(approve,dict(selected,groups=[]),400)
        client.call(approve,dict(selected,groups=[saved["id"]]),409)
        assert json.loads(client.call(approve,selected,202))["status"]=="uncertain"
        client.call(approve,selected,409)
        assert json.loads(client.call(verify,{},202))["status"]=="uncertain"
        print("SVN NO SUBMIT MATCH confirmation, scope, uncertain receipt, verify without retry",flush=True)
        print("SVN REVIEW MATCH read-only status, scoped preview and rejection",flush=True)
        print("SVN PULL MATCH bytes, revision, explicit trash, stale token and replay",flush=True)
        print("SVN FOLDER MATCH create, conflict, path lock, update and Node read",flush=True)
        print("SVN IMPORT MATCH paths, ETag, size and content",flush=True)
        box="personal-drives/mybox"
        row=json.loads(client.call(box,dict(token="test-token-only"),201))
        base=box+"/"+row["id"]+"/"
        listing=json.loads(client.call(base+"folder?select=1"))
        assert listing["entries"][0]["id"]=="root"
        selected=json.loads(client.call(base+"root",dict(folder="root")))
        permit=dict(root="root",read=True,readOriginal=True,create=True,revision=selected["revision"])
        grant=json.loads(client.call(base+"access",permit))
        client.call(base+"access",permit,409)
        assert grant in json.loads(node.call("personal-drives"))["connections"]
        def ticket(name,args,key="transferToken"):
            r=client.rpc("tools/call",dict(name=name,arguments=args))
            token=r["_meta"][key]
            assert token not in json.dumps([r["content"],r["structuredContent"]])
            return dict(Cookie="",Authorization="Bearer "+token)
        target=dict(drive=row["id"],root="root")
        get=ticket("prepare_mybox_download",dict(target,item="child"))
        assert client.call("mybox-transfer",**get)==BINARY
        client.call("mybox-transfer",status=403,**get)
        payload=dict(target,parent="root",name="ticket.txt",size=len(BINARY),sha256=hashlib.sha256(BINARY).hexdigest())
        client.rpc("tools/call",dict(name="prepare_mybox_upload",arguments=payload),True)
        subprocess.run(['node','--env-file=.env','scripts/load/records.mjs',ctx['schema'],ctx['root'],ctx['actor']['id'],'enable-write'],check=True)
        transfers={"prepare_file_upload","prepare_mybox_download","prepare_mybox_upload"}
        hints=("readOnlyHint","destructiveHint","openWorldHint","idempotentHint")
        def transfer_hints(server):
            return {tool["name"]:{key:tool["annotations"][key] for key in hints}
                    for tool in server.rpc("tools/list",{})["tools"] if tool["name"] in transfers}
        actual=transfer_hints(client)
        assert set(actual)==transfers and actual==transfer_hints(node)
        assert all(value is False for flags in actual.values() for value in flags.values())
        put=ticket("prepare_mybox_upload",payload)
        client.call("mybox-transfer",BINARY,201,method="PUT",**put)
        client.call("mybox-transfer",BINARY,403,method="PUT",**put)
        data=b"fixture MCP ticket upload"
        team=ticket("prepare_file_upload",dict(name="ticket.txt",parentId=ctx["root"],size=len(data),sha256=hashlib.sha256(data).hexdigest()),"uploadToken")
        client.call("mcp-uploads",bytes(len(data)),400,method="PUT",**team)
        result=json.loads(client.call("mcp-uploads",data,method="PUT",**team))
        node.verify(result,data)
        assert json.loads(client.call("mcp-uploads",data,method="PUT",**team))==result
        print("MCP TRANSFERS MATCH private metadata, scope, exact bytes, replay and retry",flush=True)
        f=json.loads(client.call(base+"folder?root=root"))["entries"][0]
        assert [f]==json.loads(client.call(base+"search?root=root&q=test"))["results"]
        for op in ("open","download","preview"):
            client.call(base+op+"?root=root&item=outside",status=404)
            assert client.call(base+op+"?root=root&item=child")==BINARY
        client.call(base+"upload?root=root&folder=root&name=test.txt",BINARY,201)
        client.call(base+"folders?root=root",dict(parent="root",name="new"),201)
        args="?root=root&item=child"
        client.call(base+"file-change"+args,dict(name="changed.txt"),409)
        match={"If-Match":f["trashVersion"]}
        client.call(base+"file-change"+args,dict(name="changed.txt"),**match)
        client.call(base+"replace"+args+"&name=fixture.txt",BINARY,**match)
        client.call(base+"file"+args,method="DELETE",**match)
        client.call(base+"folder?root=root&item=root",status=400,method="DELETE",**match)
        client.call(base+"expiry",dict(revision=grant["revision"],expiresAt="2090-01-01T00:00:00Z"))
        client.call(base+"root?root=root",method="DELETE")
        client.call(base+"folder?root=root",status=404)
        print("MYBOX PASS scoped grants, search, transfer, revisions, unlink",flush=True)
        print("DAV PASS connection, authentication, history, scoped directories",flush=True)


if __name__=="__main__":
    assert os.environ.get("GITHUB_ACTIONS")=="true"
    with http.server.ThreadingHTTPServer(("127.0.0.1",0),Provider) as server:
        server.refresh=0
        threading.Thread(target=server.serve_forever,daemon=True).start()
        try:
            test(server)
        finally:
            server.shutdown()
