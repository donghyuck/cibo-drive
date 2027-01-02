'use client';
import { useLayoutEffect, useRef } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { LanguageSelector, useDriveLocale } from '../../src/shared/i18n/drive-language';
import { ThemeSwitch } from '../../src/shared/theme/drive-theme';

export function PublicNavigation() {
  const path = usePathname().replace(/\.html$/, '');
  const { t } = useDriveLocale();
  const menu = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const nav = menu.current;
    const active = nav?.querySelector<HTMLElement>('[aria-current="page"]');
    if (!nav || !active) return;
    const edges = () => {
      nav.toggleAttribute('data-left', nav.scrollLeft > 1);
      nav.toggleAttribute('data-right', nav.scrollLeft + nav.clientWidth < nav.scrollWidth - 1);
    };
    const reveal = () => {
      const item = active.getBoundingClientRect();
      const frame = nav.getBoundingClientRect();
      // Keep an already visible link under the pointer, including after font loading.
      if (item.left < frame.left - 1) nav.scrollLeft += item.left - frame.left;
      else if (item.right > frame.right + 1) nav.scrollLeft += item.right - frame.right;
      edges();
    };
    const observer = new ResizeObserver(reveal);
    observer.observe(nav);
    observer.observe(active);
    reveal();
    nav.addEventListener('scroll', edges, {passive:true});
    return () => { observer.disconnect(); nav.removeEventListener('scroll', edges); };
  }, [path, t]);
  const pages = [
    ['/about', t('public.about')],
    ['/guide', t('public.guide')],
    ['/support', t('public.support')],
    ['/terms', t('public.terms')],
    ['/privacy', t('public.privacy')],
  ];
  return <>
    <nav ref={menu} className="archive-navigation" aria-label={t('public.navigation')}>
      {pages.map(([href, name]) =>
        <Link key={href} href={href} aria-current={href === path ? 'page' : undefined}>{name}</Link>
      )}
    </nav>
    <div className="public-header-actions"><LanguageSelector/><ThemeSwitch/></div>
  </>;
}
