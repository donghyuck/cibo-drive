'use client';

import { usePathname } from 'next/navigation';

const pages = [
  ['/about', '서비스 소개'],
  ['/terms', '서비스 이용약관'],
  ['/privacy', '개인정보 처리방침'],
] as const;

export function PublicNavigation() {
  const current = usePathname();
  return <nav className="archive-navigation" aria-label="서비스 안내">
    {pages.map(([href, label]) => <a key={href} href={href}
      aria-current={href === current ? 'page' : undefined}>{label}</a>)}
  </nav>;
}
