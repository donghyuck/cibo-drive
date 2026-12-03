import { createContext, useContext, useEffect, useState } from 'react';

export type DriveLanguage = 'ko' | 'en';
const storageKey = 'cibo-language';

export function useDriveLanguage() {
  const [language, setLanguage] = useState<DriveLanguage>('ko');
  useEffect(() => {
    const readLanguage = () => {
      try { setLanguage(localStorage.getItem(storageKey) === 'en' ? 'en' : 'ko'); }
      catch {}
    };
    readLanguage();
    const sync = (event: StorageEvent) => {
      if (event.key === storageKey || event.key === null) readLanguage();
    };
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);
  useEffect(() => { document.documentElement.lang = language; }, [language]);

  return {
    language,
    label: (korean: string, english: string) => language === 'ko' ? korean : english,
    changeLanguage(next: DriveLanguage) {
      setLanguage(next);
      try { localStorage.setItem(storageKey, next); } catch {}
    },
  };
}

export const DriveLocale = createContext<ReturnType<typeof useDriveLanguage>>({
  language: 'ko',
  label: korean => korean,
  changeLanguage() {},
});
export const useDriveLocale = () => useContext(DriveLocale);

export function LanguageSettings() {
  const {language, label, changeLanguage} = useDriveLocale();
  return <section className="admin language-settings">
    <h2>{label('언어','Language')}</h2>
    <label>
      <span>{label('표시 언어','Display language')}</span>
      <select className="form-select" value={language}
        onChange={event=>changeLanguage(event.currentTarget.value === 'en' ? 'en' : 'ko')}>
        <option value="ko" lang="ko">한국어</option>
        <option value="en" lang="en">English</option>
      </select>
    </label>
    <p>{label(
      '지식 검색 번역은 이 언어를 사용합니다. 브라우저가 기기 내 번역을 지원해야 합니다.',
      'Knowledge Search uses this language for translations when your browser supports on-device translation.',
    )}</p>
  </section>;
}
