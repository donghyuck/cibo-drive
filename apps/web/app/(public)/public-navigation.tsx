'use client';
import { usePathname } from 'next/navigation';
import { LanguageSelector, useDriveLocale } from '../drive-language';
const pages = [['/about','public.about'],['/terms','public.terms'],['/privacy','public.privacy']] as const;
export function PublicNavigation() {
  const current=usePathname();const {t}=useDriveLocale();
  return <><nav className="archive-navigation" aria-label={t('public.navigation')}>{pages.map(([href,key])=><a key={href} href={href} aria-current={href===current?'page':undefined}>{t(key)}</a>)}</nav><LanguageSelector/></>;
}
