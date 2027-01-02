import {Dropdown, SearchInput} from '../../shared/ui/ui-controls';
import { UiText as LocalizedUiText, useDriveLocale } from '../../shared/i18n/drive-language';
import { LoadingImage } from '../../shared/ui/loading-image';
import keywordWelcome from '../../../app/keyword-welcome.webp';
import { Check, Search, X } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { api } from '../../shared/api/drive-api';
import { keywordKey } from '../workspace/catalog-fields';
import { ContentSkeleton } from '../../shared/ui/content-skeleton';
import { WorkspaceHero } from '../workspace/workspace-hero';
import { KeywordRelations } from './keyword-relations';

type KeywordCount = {key: string; label: string; count: number};

export function KeywordExplorer({teamScope,folderId, folderName, scope, onScopeChange, revision, selected, paired, onSelect, onPair}: {
  teamScope?: {selected:string; roots:{id:string;name:string}[]; onChange:(id:string)=>void};
  folderId?: string;
  folderName: string;
  scope: 'folder' | 'space';
  onScopeChange: (scope: 'folder' | 'space') => void;
  revision: number;
  selected: string;
  paired: string;
  onPair: (label: string) => void;
  onSelect: (keyword: string) => void;
}) {
  const {label,language} = useDriveLocale();
  const requestKey = (folderId ?? '')+':'+revision;
  const [result,setResult] = useState<{key: string; items: KeywordCount[]; error?: string}>();
  const [query,setQuery] = useState('');
  const field = useRef<HTMLInputElement>(null);
  const [showAll,setShowAll] = useState(false);
  useEffect(()=>{
    const request = new AbortController();
    const params = new URLSearchParams({topics:'1',...(folderId ? {folderId} : {})});
    void api('keywords?'+params,{signal:request.signal}).then((items: KeywordCount[])=>{
      if (!request.signal.aborted) setResult({key:requestKey,items});
    }).catch((error: Error)=>{
      if (!request.signal.aborted) setResult({key:requestKey,items:[],error:error.message});
    });
    return ()=>request.abort();
  },[folderId,requestKey]);

  const current = result?.key===requestKey ? result : undefined;
  const items = current?.items ?? [];
  const term = keywordKey(query);
  const matches = term ? items.filter(item=>item.key.includes(term)) : items;
  const suggestions = showAll || term ? matches : matches.slice(0,6);
  const max = items[0]?.count ?? 1;
  const format = new Intl.NumberFormat(language);
  const apply = (value: string) => {
    onSelect(value);
    setQuery('');
  };

  return <section className="keyword-explorer" data-search-style="knowledge" aria-labelledby="keyword-explorer-title">
    <WorkspaceHero scene="keywordArchive" className="keyword-intro">{null}</WorkspaceHero>
    <div className="keyword-discovery">
      <div className="evidence-welcome keyword-welcome">
        <LoadingImage className="search-character" src={keywordWelcome.src} width={keywordWelcome.width} height={keywordWelcome.height} alt=""/>
        <h1 id="keyword-explorer-title">{label('키워드 검색','Keyword search')}</h1>
      </div>
      <form className="keyword-controls" aria-label={label('키워드로 문서 찾기','Find documents by keyword')}
        onSubmit={event=>{
          event.preventDefault();
          if (term) apply(matches.find(item=>item.key===term)?.label ?? query.trim());
        }}>
        <div className="keyword-field">
          <label htmlFor="keyword-topic-query">{label('키워드','Keyword')}</label>
          <div className="keyword-input-group">
            <div className="keyword-input icon-search-field"><Search size={17} aria-hidden="true" />
              <SearchInput ref={field} id="keyword-topic-query" maxLength={48}
                placeholder={label('키워드 입력','Enter a keyword')}
                value={query} onChange={event=>setQuery(event.currentTarget.value)} />
            </div>
            <button type="submit" className="primary" disabled={!term}>{label('검색','Search')}</button>
          </div>
        </div>
        {teamScope ? <label className="keyword-scope">
          <span><LocalizedUiText id="ui.search-scope-2"/></span>
          <Dropdown className="form-select" value={teamScope.selected} onChange={event=>{teamScope.onChange(event.target.value);setShowAll(false);}}>
            <option value=""><LocalizedUiText id="ui.all-drives-in-the-current-team"/></option>
            {teamScope.roots.map(root=><option key={root.id} value={root.id}>{root.name}</option>)}
          </Dropdown>
        </label> : <label className="keyword-scope">
          <span>{label('검색 범위','Search scope')}</span>
          <Dropdown className="form-select" value={scope} onChange={event=>{
            onScopeChange(event.currentTarget.value==='space' ? 'space' : 'folder');
            setShowAll(false);
          }}>
            <option value="folder">{label('현재 폴더와 하위 폴더','This folder and subfolders')}</option>
            <option value="space">{label('팀 전체','Entire workspace')}</option>
          </Dropdown>
          {scope==='folder' && <small title={folderName}>{folderName}</small>}
        </label>}
      </form>
      <div className="keyword-suggestions">
        <header>
          <h2>{term ? label('일치하는 키워드','Matching keywords') : label('추천 키워드','Suggested keywords')}</h2>
          {Boolean(suggestions.length) && <span>{label('숫자는 관련 파일 수','Numbers show matching files')}</span>}
        </header>
        {!current ? <ContentSkeleton layout="keywords" label={label('키워드를 불러오는 중…','Loading keywords…')} />
          : current.error ? <p role="alert">{current.error}</p>
          : !items.length ? <p className="keyword-hint">{label('이 범위에 표시할 키워드가 없습니다.','No keywords are available in this scope.')}</p>
          : !matches.length ? <p className="keyword-hint">{label('추천에 없는 키워드도 검색 버튼으로 찾을 수 있습니다.',
            'Select Search to look for a keyword outside the suggestions.')}</p>
          : <ul className="keyword-cloud" aria-label={label('파일 수 기준 키워드','Keywords by file count')}>
            {suggestions.map(item=>{
              const weight = max===1 ? 0 : Math.round(3*(item.count-1)/(max-1));
              const active = selected===item.key;
              return <li key={item.key}><button type="button" className="keyword-chip"
                data-weight={weight} aria-pressed={active} onClick={()=>apply(active ? '' : item.label)}>
                <Check className="keyword-check" size={14} aria-hidden="true" />
                <span>{item.label}</span>
                <small aria-label={language==='ko' ? `파일 ${item.count}개` : `${item.count} files`}>{format.format(item.count)}</small>
              </button></li>;
            })}
          </ul>}
        <div className="keyword-suggestion-actions">
          {!term && items.length>6 && <button type="button" className="keyword-more" aria-expanded={showAll}
            onClick={()=>setShowAll(value=>!value)}>
            {showAll ? label('간단히 보기','Show fewer') : label(`추천 ${items.length}개 보기`,`Show all ${items.length} suggestions`)}
          </button>}
          {selected && <button type="button" className="keyword-clear" onClick={()=>apply('')}>
            <X size={15} aria-hidden="true" />{label('키워드 선택 해제','Clear selected keyword')}
          </button>}
        </div>
      </div>
      <KeywordRelations folderId={folderId} revision={revision} selected={selected} paired={paired}
        onPair={onPair} onTopic={value=>{apply(value);field.current?.focus({preventScroll:true});}}/>
    </div>
  </section>;
}
