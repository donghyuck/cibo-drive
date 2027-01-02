import assert from 'node:assert/strict';
import { test } from 'node:test';
import { renderToStaticMarkup } from 'react-dom/server';
import { OAuthConsent } from '../src/features/workspace/oauth-consent';
import { DriveLocale, useDriveLocale } from '../src/shared/i18n/drive-language';
import ko from '../src/shared/i18n/locales/ko.json';
import en from '../src/shared/i18n/locales/en.json';

function Preview({language, scope, team}: {language:'ko'|'en';scope:string;team?:string}) {
  const defaults=useDriveLocale();
  return <DriveLocale.Provider value={{
    ...defaults, language,
    label:(k,e)=>language==='ko'?k:e,
    t:key=>(language==='ko'?ko:en)[key],
  }}>
    <OAuthConsent request={{client_id:'cibo-chatgpt',scope,redirect_uri:'https://chatgpt.com/connector_platform_oauth_redirect'}}
      active viewer busy={false} email="fixture@example.invalid" team={team} error="" decide={()=>assert.fail('unexpected consent')}/>
  </DriveLocale.Provider>;
}

for(const language of ['ko','en'] as const){
  const render=(scope:string,team?:string)=>renderToStaticMarkup(<Preview {...{language,scope,team}}/>);
  test(language+' personal storage consent identifies both destinations and limits before approval',()=>{
    const html=render('documents:read storage:read storage:write');
    const label=html.match(/<label\b[^>]*>(?:(?!<\/label>)[\s\S])*?value="storage:write"[^>]*>/)?.[0];
    assert.ok(label);
    for(const term of ['Google Drive','MYBOX','TXT','8 MiB',language==='ko'?'덮어쓰지':'never overwritten'])
      assert.ok(label.includes(term),term);
    assert.match(label,/<input[^>]* disabled=""/);
    assert.doesNotMatch(html,/ checked=""/);
    assert.doesNotMatch(html,/value="(?:mail|repository):/);
  });
  test(language+' default and read-only consent do not offer storage writes',()=>{
    assert.doesNotMatch(render('documents:read'),/<input/);
    const read=render('documents:read storage:read');
    assert.match(read,/value="storage:read"/);
    assert.doesNotMatch(read,/storage:write| checked=""/);
    const team=render('documents:read storage:read storage:write','Example team');
    assert.match(team,/MYBOX/);
    assert.doesNotMatch(team,/8 MiB/);
  });
}
