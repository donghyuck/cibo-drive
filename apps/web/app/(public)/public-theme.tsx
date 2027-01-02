'use client';

import { useLayoutEffect, useRef, type ReactNode } from 'react';
import { usePathname } from 'next/navigation';
import { DriveTheme,useDriveAppearance } from '../../src/shared/theme/drive-theme';
export function PublicTheme({children}: {children:ReactNode}) {
  const path = usePathname();
  const theme=useDriveAppearance();
  const root = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const shell = root.current;
    const rail = shell?.querySelector<HTMLElement>('.archive-rail');
    if (!shell || !rail) return;
    const measure = () => shell.style.setProperty('--rail-height', rail.offsetHeight + 'px');
    const onScroll = () => shell.toggleAttribute('data-scrolled', window.scrollY > 8);
    const observer = new ResizeObserver(measure);
    measure();
    onScroll();
    observer.observe(rail);
    window.addEventListener('scroll', onScroll, { passive: true });
    return () => {
      observer.disconnect();
      window.removeEventListener('scroll', onScroll);
    };
  }, []);
  useLayoutEffect(() => {
    const shell = root.current;
    const nav = shell?.querySelector<HTMLElement>('.manual-layout>nav,.policy-contents');
    if (!shell || !nav) return;
    const links = Array.from(nav.querySelectorAll<HTMLAnchorElement>('a[href^="#"]'));
    const sections = [...new Set(links.map(link => document.getElementById(link.hash.slice(1))))];
    let frame = 0;
    let previous: HTMLElement | undefined;
    const update = () => {
      frame = 0;
      const limit = (shell.querySelector('header')?.offsetHeight ?? 0) + 48;
      let active = sections[0];
      for (const section of sections) {
        if (section && section.getBoundingClientRect().top <= limit) active = section;
      }
      if (window.scrollY + innerHeight >= document.documentElement.scrollHeight - 2) active = sections[sections.length - 1];
      const matches = links.filter(link => link.hash.slice(1) === active?.id);
      const next = matches.find(link => link.offsetWidth > 0 && link.matches('div>a:not(:first-child)')) ?? (matches[0]?.parentElement?.matches('div') ? matches[0].parentElement.querySelector<HTMLAnchorElement>('a:first-child') : undefined) ?? matches[0];
      if (previous === next) return;
      previous?.removeAttribute('aria-current');
      previous = next;
      if (!next) return;
      next.setAttribute('aria-current','location');
      const item = next.getBoundingClientRect(), box = nav.getBoundingClientRect();
      if (item.bottom > box.bottom) nav.scrollTop += item.bottom - box.bottom;
      if (item.top < box.top) nav.scrollTop += item.top - box.top;
    };
    const schedule = () => { if (!frame) frame = requestAnimationFrame(update); };
    const observer = new ResizeObserver(schedule);
    observer.observe(shell);
    window.addEventListener('scroll',schedule,{passive:true});
    update();
    return () => {
      cancelAnimationFrame(frame);
      observer.disconnect();
      window.removeEventListener('scroll',schedule);
    };
  }, [path]);
  return <DriveTheme.Provider value={theme}><div ref={root} className="public-site shell design-preview-shell" data-appearance={theme.appearance} style={theme.style}>{children}</div></DriveTheme.Provider>;
}
