'use client';
import { usePathname } from 'next/navigation';
import { LanguageSelector, useDriveLocale } from '../drive-language';
import { ThemeSwitch } from '../drive-theme';
const pages = [['/about','public.about'],['/guide','public.guide'],['/support','public.support'],['/terms','public.terms'],['/privacy','public.privacy']] as const;
export function PublicNavigation() {
  const path=usePathname().replace(/\.html$/,'');const {t}=useDriveLocale();
  return <><nav className="archive-navigation" aria-label={t('public.navigation')}>{pages.map(([href,key])=><a key={href} href={href} aria-current={href===path?'page':undefined}>{t(key)}</a>)}</nav><div className="public-header-actions"><LanguageSelector/><ThemeSwitch/></div></>;
}
