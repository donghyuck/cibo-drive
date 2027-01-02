import { UiMessage, UiText as LocalizedUiText, useDriveLocale as useUiLocale, useDriveLocale } from '../../shared/i18n/drive-language';
import { DriveFolderIcon } from './drive-folder-icon';
import { useEffect, useState } from 'react';
import { GitBranch } from 'lucide-react';
import { api, post } from '../../shared/api/drive-api';
import { SettingSwitch } from '../../shared/ui/setting-switch';
import { PluginConnectDialog } from './plugin-directory';

type Binding = {
  id: string;
  root: string;
  rootName: string;
  folderName: string | null;
  directory: string;
  address: string;
  reviewEnabled: boolean;
  historyEnabled: boolean;
  wbsFile: string|null;
};

export function GoogleReviewSwitch({
  path,
  root,
  id,
  name,
  enabled,
  changed,
  inherited = false,
  detail,
}: {
  path: string;
  root: string;
  id: string;
  name: string;
  enabled: boolean;
  changed: (enabled: boolean) => void;
  inherited?: boolean;
  detail?: string;
}) {
  const { label } = useDriveLocale();
  const [confirm, setConfirm] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const title = label('에이전트 검토', 'Agent review');
  async function save(next: boolean) {
    if (inherited || saving) return;
    setSaving(true);
    setError('');
    try {
      const result = await post(
        path + '/svn/' + id + '/review-access?' + new URLSearchParams({ root }),
        { enabled: next },
      );
      changed(result.enabled);
      setConfirm(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }
  function close() {
    if (!saving) {
      setConfirm(false);
      setError('');
    }
  }
  return (
    <>
      <SettingSwitch
        className={'svn-review-switch' + (detail ? '' : ' compact-review')}
        label={
          detail ? (
            <span className="review-folder-name">
              <DriveFolderIcon size={19} />
              {name}
            </span>
          ) : (
            title
          )
        }
        description={
          detail ??
          (inherited
            ? label('상위 폴더에서 관리', 'Managed by parent folder')
            : name)
        }
        aria-label={detail ? name + ' · ' + title : title}
        aria-busy={saving}
        checked={enabled}
        disabled={inherited || saving}
        onChange={(event) => {
          if (event.target.checked) {
            setError('');
            setConfirm(true);
          } else void save(false);
        }}
      />
      {!confirm && error && <small role="alert"><UiMessage text={error}/></small>}
      {confirm && (
        <PluginConnectDialog
          title={label('에이전트 검토 허용', 'Allow agent review')}
          icon={<GitBranch size={18} />}
          busy={saving}
          onClose={close}
        >
          <div className="folder-link-current review-access-copy">
            <strong>{name}</strong>
            {detail && <small>{detail}</small>}
            <p>
              {label(
                '내 계정의 모든 Cibo Drive MCP 연결에서 이 폴더와 하위 항목의 경로, 변경 상태와 사유를 조회할 수 있습니다. 파일 본문을 읽으려면 별도로 WBS 엑셀을 지정해야 합니다. 커밋이 허용된 연결에서는 에이전트가 승인 링크를 만들 수 있으며, 본인이 웹에서 승인해야 SVN으로 전송됩니다.',
                'All Cibo Drive MCP connections on your account can review paths, changes and reasons in this folder and its subfolders. Reading WBS data requires separate workbook access. For enabled repositories, an agent can request a commit. Only your approval on this site starts submission.',
              )}
            </p>
          </div>
          {error && <p role="alert"><UiMessage text={error}/></p>}
          <footer className="folder-link-buttons">
            <button type="button" disabled={saving} onClick={close}>
              {label('취소', 'Cancel')}
            </button>
            <button
              type="button"
              disabled={saving}
              className="primary"
              onClick={() => void save(true)}
            >
              {label('검토 허용', 'Allow review')}
            </button>
          </footer>
        </PluginConnectDialog>
      )}
    </>
  );
}

export function GoogleReviewSettings({ path }: { path: string }) {
  const { label } = useDriveLocale();
  const [workbook,setWorkbook]=useState<Binding>();
  const [access,setAccess]=useState<Binding>();
  const [bindings, setBindings] = useState<Binding[]>();
  const [retry, setRetry] = useState(0);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    setError('');
    api(path + '/svn', { signal: controller.signal })
      .then((result) => {
        if (!controller.signal.aborted) setBindings(result.bindings);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setError(e.message);
      });
    return () => controller.abort();
  }, [path, retry]);
  if (bindings?.length === 0) return null;
  return (
    <section className="plugin-settings-section svn-review-settings">
      {workbook&&<WorkbookAccess path={path} binding={workbook} close={()=>setWorkbook(undefined)} changed={()=>setRetry(n=>n+1)}/>}
      {access&&<GoogleCommitAccess path={path} root={access.root} id={access.id}
        name={access.folderName??access.rootName} close={()=>setAccess(undefined)} changed={()=>setRetry(n=>n+1)}/>}
      <header>
        <h3>{label('SVN 연결 폴더', 'SVN folders')}</h3>
        <span>{label('에이전트 검토', 'Agent review')}</span>
      </header>
      {error ? (
        <p role="alert">
          {error}{' '}
          <button type="button" onClick={() => setRetry((n) => n + 1)}>
            {label('다시 시도', 'Retry')}
          </button>
        </p>
      ) : !bindings ? (
        <small>{label('연결 폴더 확인 중…', 'Checking linked folders…')}</small>
      ) : (
        <ul>
          {bindings.map((b) => (
            <li key={b.id}>
              <GoogleReviewSwitch
                path={path}
                root={b.root}
                id={b.id}
                enabled={b.reviewEnabled}
                name={
                  b.folderName ??
                  label('폴더 이름 확인 불가', 'Folder name unavailable')
                }
                detail={
                  (b.rootName === b.folderName ? '' : b.rootName + ' · ') +
                  [b.address.replace(/\/$/, ''), b.directory]
                    .filter(Boolean)
                    .join('/')
                }
                changed={(value) =>
                  setBindings((old) =>
                    old?.map((item) =>
                      item.id === b.id
                        ? { ...item, reviewEnabled: value, historyEnabled:value&&item.historyEnabled, wbsFile:value?item.wbsFile:null }
                        : item,
                    ),
                  )
                }
              />
              {b.reviewEnabled&&<HistoryAccess binding={b} path={path} changed={enabled=>
                setBindings(old=>old?.map(item=>item.id===b.id?{...item,historyEnabled:enabled}:item))}/>}
              {b.reviewEnabled&&<button className="commit-access-link" type="button" onClick={()=>setWorkbook(b)}>
                {b.wbsFile?label('WBS 읽기 관리','Manage WBS access'):label('WBS 엑셀 연결','Link a WBS workbook')}
              </button>}
              <button className="commit-access-link" type="button" onClick={()=>setAccess(b)}><LocalizedUiText id="ui.svn-commit-permission"/></button>
            </li>
          ))}
        </ul>
      )}
      <small>
        {label(
          '허용한 폴더와 하위 항목의 변경 사항만 검토합니다. 해제해도 SVN 연결은 유지됩니다.',
          'Review changes in allowed folders and their subfolders only. Turning off review keeps the SVN connection.',
        )}
      </small>
    </section>
  );
}

type CommitAccess = {
  enabled: boolean;
  version: string;
  author: string;
  address: string;
  directory: string;
};

export function GoogleCommitAccess({path,root,id,name,close,changed}:{
  path:string;root:string;id:string;name:string;close:()=>void;changed:()=>void;
}) {
  const {t:localizedUi}=useUiLocale();

  const url=path+'/svn/'+id+'/commit-access?'+new URLSearchParams({root});
  const [data,setData]=useState<CommitAccess>();
  const [enabled,toggle]=useState(false);
  const [saving,setSaving]=useState(false);
  const [error,fail]=useState('');
  const [attempt,retry]=useState(0);
  useEffect(()=>{
    const controller=new AbortController();
    fail('');
    setData(undefined);
    api(url,{signal:controller.signal}).then((value:CommitAccess)=>{
      if(!controller.signal.aborted){setData(value);toggle(value.enabled)}
    }).catch(e=>{if(!controller.signal.aborted)fail(e.message)});
    return ()=>controller.abort();
  },[url,attempt]);
  async function save(){
    if(!data || saving || data.enabled===enabled)return;
    setSaving(true);
    try{
      await post(url,{enabled,version:data.version});
      close();
      changed();
    }catch(e){fail((e as Error).message);setSaving(false)}
  }
  return <PluginConnectDialog title={localizedUi("ui.svn-commit-permission")} icon={<GitBranch size={24}/>} busy={saving} onClose={close}>
    <div className="google-commit-access">
      <strong>{name}</strong>
      {data && <>
        <small>{[data.address.replace(/\/$/,''),data.directory].filter(Boolean).join('/')}</small>
        <small><LocalizedUiText id="ui.svn-account"/> {data.author}</small>
        <SettingSwitch label={localizedUi("ui.allow-svn-commits-for-this-project")} checked={enabled}
          description={localizedUi("ui.applies-to-linked-folders-and-all")}
          disabled={saving||!!error} onChange={e=>toggle(e.target.checked)}/>
        <p><LocalizedUiText id="ui.only-changes-you-approve-are-sent"/></p>
      </>}
      {!data&&!error&&<p role="status"><LocalizedUiText id="ui.checking-svn-repository"/></p>}
      {error&&<p role="alert"><UiMessage text={error}/></p>}
      <footer className="folder-link-buttons">
        <button type="button" disabled={saving} onClick={close}><LocalizedUiText id="ui.cancel"/></button>
        {error?<button type="button" onClick={()=>retry(n=>n+1)}><LocalizedUiText id="ui.check-again"/></button>:
        <button type="button" className="primary" disabled={!data||enabled===data.enabled||saving}
          onClick={()=>void save()}>{saving?localizedUi("ui.saving"):localizedUi("ui.save-permissions")}</button>}
      </footer>
    </div>
  </PluginConnectDialog>
}

function WorkbookAccess({path,binding,close,changed}:{path:string;binding:Binding;close:()=>void;changed:()=>void}){
  const {label}=useDriveLocale();
  const [url,setUrl]=useState('');
  const [error,setError]=useState('');
  const [saving,setSaving]=useState(false);
  async function save(remove:boolean){
    setError('');
    setSaving(true);
    try {
      let fileId:string|null=null;
      if(!remove){
        const link=new URL(url.trim());
        if(link.protocol==='https:'&&['docs.google.com','drive.google.com'].includes(link.hostname))
          fileId=link.pathname.match(/^\/(?:spreadsheets|file)\/d\/([\w-]+)(?:\/|$)/)?.[1]??link.searchParams.get('id');
        if(!fileId)throw Error(label('Google Drive의 엑셀 링크를 확인하세요.','Check the Google Drive workbook link.'));
      }
      await post(path+'/svn/'+binding.id+'/wbs-access?'+new URLSearchParams({root:binding.root}),{fileId});
      close();changed();
    }catch(e){setError(e instanceof TypeError?label('올바른 링크를 붙여 넣으세요.','Paste a valid link.'):(e as Error).message);setSaving(false)}
  }
  return <PluginConnectDialog title={label('WBS 엑셀 읽기','Read a WBS workbook')} icon={<DriveFolderIcon size={24}/>} busy={saving} onClose={close}>
    <div className="google-commit-access">
      <strong>{binding.folderName??binding.rootName}</strong>
      {binding.wbsFile&&<a target="_blank" rel="noreferrer" href={'https://drive.google.com/open?id='+binding.wbsFile}>{label('현재 연결된 엑셀 열기','Open linked workbook')}</a>}
      <p>{label('이 폴더에 있는 .xlsx 파일을 Google Drive에서 선택하고 링크 복사를 누르세요. 내 계정의 모든 Cibo Drive 에이전트 연결에서 이 파일의 작업명, 일정, 진척률, 담당자를 읽을 수 있습니다. 파일은 수정하지 않습니다.','In Google Drive, copy the link to an .xlsx file in this folder. All Cibo Drive agent connections on your account can read its tasks, dates, progress and owners. The workbook stays read-only.')}</p>
      <label>{label('엑셀 파일 링크','Workbook link')}<input type="url" value={url} onChange={e=>setUrl(e.target.value)} placeholder="https://docs.google.com/…"/></label>
      {error&&<p role="alert"><UiMessage text={error}/></p>}
      <footer className="folder-link-buttons">
        {binding.wbsFile&&<button type="button" disabled={saving} onClick={()=>void save(true)}>{label('읽기 해제','Revoke access')}</button>}
        <button type="button" disabled={saving} onClick={close}>{label('취소','Cancel')}</button>
        <button type="button" className="primary" disabled={saving||!url.trim()} onClick={()=>void save(false)}>{label('읽기 허용','Allow reading')}</button>
      </footer>
    </div>
  </PluginConnectDialog>
}

function HistoryAccess({binding,path,changed}:{binding:Binding;path:string;changed:(value:boolean)=>void}){
  const {label}=useDriveLocale();
  const [busy,setBusy]=useState(false);
  const [error,setError]=useState('');
  async function save(enabled:boolean){
    setBusy(true);setError('');
    try{
      const result=await post(path+'/svn/'+binding.id+'/history-access?'+new URLSearchParams({root:binding.root}),{enabled});
      changed(result.enabled);
    }catch(e){setError((e as Error).message)}
    finally{setBusy(false)}
  }
  return <div>
    <SettingSwitch label={label('에이전트의 SVN 이력 읽기','Agent access to SVN history')}
      description={label('이 경로의 최근 커밋 메시지와 작성자, 날짜를 주간 보고에 사용합니다. 여러 폴더에 걸친 메시지도 포함될 수 있습니다.',
        'Weekly reports can read recent commit messages, authors and dates for this path. Messages may cover multiple folders.')}
      checked={binding.historyEnabled} disabled={busy} onChange={e=>void save(e.target.checked)}/>
    {error&&<small role="alert"><UiMessage text={error}/></small>}
  </div>;
}
