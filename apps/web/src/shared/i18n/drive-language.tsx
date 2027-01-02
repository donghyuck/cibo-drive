'use client';
import {Dropdown} from '../ui/ui-controls';
import { createContext, useContext, useEffect, useState, type ReactNode } from 'react';
import {packageVersion} from '../../../app/chatgpt-plugin.json';
import ko from '../../../app/locales/ko.json';
import en from '../../../app/locales/en.json';

export type DriveLanguage = 'ko' | 'en';
type LanguagePreference = DriveLanguage | 'auto';
type MessageKey = keyof typeof ko;
const storageKey = 'cibo-language';
const messages = {ko,en};
const messageKeys = new Map(Object.entries(ko).map(([key,value])=>[value,key as MessageKey]));
export function translateUiText(text:string,language:DriveLanguage) {const key=messageKeys.get(text);return key?messages[language][key]:text;}
function detectLanguage(): DriveLanguage {
  for (const locale of navigator.languages?.length ? navigator.languages : [navigator.language]) {
    const code = locale.split('-')[0].toLowerCase();
    if (code === 'ko' || code === 'en') return code;
  }
  return 'en';
}
function readPreference(): LanguagePreference {
  try { const saved=localStorage.getItem(storageKey); if(saved==='ko'||saved==='en')return saved; } catch {}
  return 'auto';
}
export function useDriveLanguage() {
  const [language, setLanguage] = useState<DriveLanguage>('en');
  const [preference,setPreference] = useState<LanguagePreference>('auto');
  useEffect(() => {
    const sync = () => {const value=readPreference();setPreference(value);setLanguage(value==='auto'?detectLanguage():value);};
    const storageSync = (event:StorageEvent)=>{if(event.key===storageKey||event.key===null)sync();};
    sync();window.addEventListener('storage',storageSync);window.addEventListener('languagechange',sync);
    return ()=>{window.removeEventListener('storage',storageSync);window.removeEventListener('languagechange',sync);};
  }, []);
  useEffect(() => { document.documentElement.lang = language; }, [language]);
  return {
    language,preference,
    label: (korean: string, english: string) => language === 'ko' ? korean : english,
    t: (key:MessageKey,...values:unknown[]) => messages[language][key].replace(/\{(\d+)\}/g,(match,index)=>values[Number(index)]===undefined?match:String(values[Number(index)])),
    text: (value:string) => translateUiText(value,language),
    changeLanguage(next: LanguagePreference) {
      setPreference(next);setLanguage(next==='auto'?detectLanguage():next);
      try { if(next==='auto')localStorage.removeItem(storageKey);else localStorage.setItem(storageKey,next); } catch {}
    },
  };
}
export const DriveLocale=createContext<ReturnType<typeof useDriveLanguage>>({language:'en',preference:'auto',label:(_,english)=>english,t:key=>en[key],text:value=>translateUiText(value,'en'),changeLanguage:()=>{}});
export const useDriveLocale=()=>useContext(DriveLocale);
export function LanguageProvider({children}:{children:ReactNode}) {const locale=useDriveLanguage();return <DriveLocale.Provider value={locale}>{children}</DriveLocale.Provider>;}
export function LanguageSelector({compact=false}:{compact?:boolean}) {
  const {preference,t,changeLanguage}=useDriveLocale();
  return <Dropdown className={'language-selector'+(compact?' compact-language':'')} value={preference} aria-label={t('language.select')} title={t('language.select')} onChange={event=>changeLanguage(event.currentTarget.value as LanguagePreference)}>
    <option value="auto">{t('language.autoShort')}</option><option value="en" lang="en">{compact?'EN':'English'}</option><option value="ko" lang="ko">{compact?'KO':'한국어'}</option>
  </Dropdown>;
}
export function LanguageSettings() {
  const {preference,t,changeLanguage}=useDriveLocale();
  return <section className="admin language-settings"><h2>{t('language.settings')}</h2>
    <label className="language-setting-row"><span><strong>{t('language.app')}</strong><small>{t('language.help')}</small></span><Dropdown className="form-select" aria-label={t('language.select')} value={preference} onChange={event=>changeLanguage(event.currentTarget.value as LanguagePreference)}><option value="auto">{t('language.auto')}</option><option value="en" lang="en">English</option><option value="ko" lang="ko">한국어</option></Dropdown></label>

  </section>;
}
export function UiText({id,englishLeadingSpace=false}:{id:MessageKey;englishLeadingSpace?:boolean}) {const {t,language}=useDriveLocale();return <>{englishLeadingSpace&&language==='en'?' ':null}{t(id).replace('{pluginVersion}', packageVersion)}</>;}

export function UiMessage({text}:{text:string|undefined|null}) {const {text:localize}=useDriveLocale();return <>{text==null?null:localize(text)}</>;}
