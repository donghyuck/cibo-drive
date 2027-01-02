"""Exercise the independent worker and secondary bucket in an isolated schema."""
import io
import json
import os
import re
import subprocess
import time
import zipfile
from pathlib import Path

def setup(ctx,action,*extra):
    return subprocess.check_output(['node','--env-file=.env','scripts/load/standalone.mjs',ctx['schema'],ctx['actor']['id'],action,*extra],text=True)

def personal(seed,service):
    ctx=seed()
    ctx.update(json.loads(setup(ctx,'personal')))
    with service('node',ctx) as (node,_,_),service('rust',ctx) as (rust,_,_):
        for name in ['connection_status','list_available_services','list_connections','list_personal_app_files']:
            def invoke(c):
                return c.rpc('tools/call',dict(name=name,arguments={}))['structuredContent']
            left,right=invoke(node),invoke(rust)
            assert left==right,(name,sorted(k for k in left.keys()|right.keys() if left.get(k)!=right.get(k)))
        names={t['name'] for t in rust.rpc('tools/list',{})['tools']}
        assert 'list_personal_app_files' in names and not names.intersection({'search_files','create_personal_app_file','list_mail_accounts'})
        for name in ('search_files','create_personal_app_file','list_mail_accounts'):
            rust.rpc('tools/call',dict(name=name,arguments={}),True)
        link=rust.rpc('tools/call',dict(name='manage_connection',arguments={'provider':'google'}))['structuredContent']
        assert link['completed'] is False and link['url'].startswith('http://127.0.0.1:3000/#connect=')
    print('PERSONAL MATCH status, grants, isolation and one-time management handoff',flush=True)

def archive(entries):
    data=io.BytesIO()
    with zipfile.ZipFile(data,'w') as z:
        for name,body in entries.items():
            z.writestr(name,body)
    return data.getvalue()

def test(seed,service,candidate,settings,db,docker,image):
    assert os.environ['GITHUB_ACTIONS']=='true'
    subprocess.run(['docker','run','--rm','--network','none','--memory','256m','--memory-swap','256m',
        '--entrypoint','/opt/codec/bin/python','-v',str(Path('apps/api/extraction/test_extract.py').resolve())+':/opt/codec/test_extract.py:ro',
        '-w','/opt/codec',image,'-B','-m','unittest','test_extract'],check=True)
    ctx=seed()
    assert re.fullmatch(r'bench_[0-9a-f]{32}',ctx['schema'])
    secondary=json.loads(setup(ctx,'create'))
    ctx.update(root=secondary['root'],secondary=secondary['bucket'])
    values=[('note.hwpx',archive({'Contents/section0.xml':'<section><p><run><t>제안 일정</t></run></p></section>'}),'제안 일정'),
        ('note.docx',archive({'word/document.xml':'<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body><w:p><w:r><w:t>Guide</w:t></w:r></w:p></w:body></w:document>'}),'Guide'),
        ('plan.xlsx',archive({'xl/workbook.xml':'<workbook xmlns:r="rel"><sheets><sheet name="WBS" r:id="one"/></sheets></workbook>','xl/_rels/workbook.xml.rels':'<Relationships><Relationship Id="one" Target="worksheets/sheet1.xml"/></Relationships>','xl/worksheets/sheet1.xml':'<worksheet><sheetData><row r="3"><c r="A3"><v>42</v></c></row></sheetData></worksheet>'}),'A3=42'),
        ('guide.pdf',subprocess.check_output(['docker','run','--rm','--network','none','--entrypoint','/opt/codec/bin/python','-v',str(Path('apps/api/extraction/test_extract.py').resolve())+':/opt/codec/test_extract.py:ro','-w','/opt/codec',image,'-B','-c',"import sys,test_extract;sys.stdout.buffer.write(test_extract.pdf([b'BT /F1 12 Tf 10 20 Td (Cibo) Tj ET']))"]),'Cibo')]
    items=[]
    with candidate(ctx,settings) as rust:
        for name,data,expected in values:
            item=json.loads(rust.upload(name,data))
            rust.verify(item,data)
            items.append((item,expected))
        setup(ctx,'verify',items[0][0]['id'])
        rust.upload('paused.txt',b'must not write',409)
    with candidate(ctx,settings,worker=True) as worker:
        for _ in range(70):
            raw=db('psql','-U','cibo','-d','cibo','-At','-c',f"SELECT jsonb_object_agg(artcl_idntfr, jsonb_build_array(prcs_stts_cd,srch_sctn_list,thmb_prcs_yn)) FROM {ctx['schema']}.doc_artcl_txt")
            rows=json.loads(raw)
            if all(rows[i['id']][2] for i,_ in items):break
            time.sleep(.5)
        for item,expected in items:
            status,passages,thumb=rows[item['id']]
            assert status=='ready' and thumb and expected in passages[0]['text'],(expected,status,thumb)
    # Exercise a legacy record, a still-referenced key and a disposable queue
    # entry in the secondary bucket. No production schema is reachable here.
    setup(ctx,'maintenance',items[0][0]['id'])
    with candidate(ctx,settings,worker=True):
        schema=ctx['schema']
        for _ in range(70):
            outcome=db('psql','-U','cibo','-d','cibo','-At','-v','ON_ERROR_STOP=1','-c',f"""SELECT
                (SELECT count(*) FROM {schema}.doc_artcl_txt t JOIN {schema}.doc_artcl f USING(artcl_idntfr)
                 WHERE storage_id=91 AND catalog_rev_no=cn_ver_no AND catalog_json->>'coverage'='sampled'
                       AND jsonb_array_length(srch_sctn_list)>0),
                (SELECT count(*) FROM {schema}.objt_del_wait WHERE storage_id=91),
                (SELECT count(*) FROM {schema}.objt_del_wait q JOIN {schema}.doc_artcl a
                 ON a.s3_objt_key::text=q.s3_objt_key AND a.storage_id=q.storage_id
                 WHERE q.storage_id=91 AND del_after_dt>now())""").strip()
            if outcome==b'4|1|1':break
            time.sleep(.5)
        assert outcome==b'4|1|1',outcome
    print('STANDALONE MATCH classification, passage rebuild, cleanup and reference protection',flush=True)
    with candidate(ctx,settings) as rust:
        for (item,_),(_,data,_) in zip(items,values):rust.verify(item,data)
    print('STANDALONE MATCH secondary bucket, write hold, Rust worker, DOCX, HWPX, XLSX, PDF, restart',flush=True)
    setup(ctx,'chapter',items[0][0]['id'])
    with candidate(ctx,settings,worker=True):
        for _ in range(70):
            data=db('psql','-U','cibo','-d','cibo','-At','-v','ON_ERROR_STOP=1','-c',f"""SELECT catalog_json
                FROM {schema}.doc_artcl_txt t JOIN {schema}.doc_artcl a USING(artcl_idntfr)
                WHERE storage_id=91 AND manual_doc_type='book' AND catalog_rev_no=cn_ver_no""").strip()
            if data:break
            time.sleep(.5)
        assert data,'missing automatic chapter catalog'
        result=json.loads(data)
        chapter,=result['chapterConcepts']
        assert chapter['label']=='암흑 물질' and chapter['evidence'][0]['segment']==1
        assert 'dark matter' in result['keywordAliases'] and '빅뱅' not in result['topics']
    print('STANDALONE MATCH automatic chapter evidence, aliases and heading-only exclusion',flush=True)
    setup(ctx,'isbn',items[3][0]['id'])
    with candidate(ctx,settings,worker=True):
        for _ in range(70):
            data=db('psql','-U','cibo','-d','cibo','-At','-v','ON_ERROR_STOP=1','-c',f"""SELECT catalog_json->'bibliography'
                FROM {schema}.doc_artcl_txt t JOIN {schema}.doc_artcl a USING(artcl_idntfr)
                WHERE storage_id=91 AND artcl_nm='guide.pdf' AND catalog_rev_no=cn_ver_no""").strip()
            if data:break
            time.sleep(.5)
        assert data,'missing cached ISBN result'
        info=json.loads(data)
        assert info['isbnSource']=='imprint' and info['evidence']['segment']==0
        assert info['external']['provider']=='Open Library' and info['isbn']=='9780306406157'
    print('STANDALONE MATCH ISBN imprint, verified edition and cached provider record',flush=True)
    personal(seed,service)
