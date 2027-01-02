'use client';

import { useDriveLocale } from '../i18n/drive-language';
import { createContext, useContext, useEffect, useState, type CSSProperties } from 'react';
import { Moon, Sun } from 'lucide-react';

type ColorMode = 'night' | 'day';
export type Appearance = ColorMode | 'system';
type Color = 'accent' | 'background' | 'text';
type Colors = Record<Color, string>;
type Overrides = Partial<Record<ColorMode, Partial<Colors>>>;
const tokens = {accent:'--accent',background:'--canvas',text:'--ink'} as const;
const defaults = {
  night:{accent:'#2997ff',background:'#000000',text:'#f5f5f7'},
  day:{accent:'#0071e3',background:'#f5f5f7',text:'#1d1d1f'},
};
const isHex = (value: unknown): value is string => typeof value === 'string' && /^#[0-9a-f]{6}$/i.test(value);

function luminance(hex: string) {
  const components = [1,3,5].map(offset => {
    const v = Number.parseInt(hex.slice(offset,offset+2),16)/255;
    return v <= 0.04045 ? v/12.92 : ((v+0.055)/1.055)**2.4;
  });
  return 0.2126*components[0] + 0.7152*components[1] + 0.0722*components[2];
}
function contrast(a: string,b: string) {
  const [first,second] = [luminance(a),luminance(b)];
  return (Math.max(first,second)+0.05)/(Math.min(first,second)+0.05);
}

export function useDriveAppearance() {
  const [mode,setMode] = useState<Appearance>('night');
  const [system,setSystem] = useState<ColorMode>('night');
  const [all,setAll] = useState<Overrides>({});
  useEffect(() => {
    const media = matchMedia('(prefers-color-scheme: dark)');
    const sync = () => setSystem(media.matches?'night':'day');
    sync();
    try {
      const value = localStorage.getItem('cibo.appearance');
      if (value === 'day' || value === 'night' || value === 'system') setMode(value);
      const colors = JSON.parse(localStorage.getItem('cibo.appearance.colors') ?? '{}');
      setAll(Object.fromEntries((['day','night'] as const).map(key => [
        key,Object.fromEntries(Object.keys(tokens).flatMap(token =>
          isHex(colors?.[key]?.[token]) ? [[token,colors[key][token]]] : [])),
      ])));
    } catch {}
    media.addEventListener('change',sync);
    return () => media.removeEventListener('change',sync);
  }, []);
  const appearance = mode === 'system' ? system : mode;
  const custom = all[appearance] ?? {};
  const colors = {...defaults[appearance],...custom};
  function choose(value: Appearance) {
    setMode(value);
    try { localStorage.setItem('cibo.appearance',value); } catch {}
  }
  function save(next: Overrides) {
    setAll(next);
    try { localStorage.setItem('cibo.appearance.colors',JSON.stringify(next)); } catch {}
  }
  const darkLabel = luminance(colors.accent) > 0.179;
  const accentMix = darkLabel ? 'white' : 'black';
  const style = {
    ...Object.fromEntries(Object.entries(custom).map(([key,value]) => [tokens[key as Color],value])),
    ...(custom.accent && {
      '--button-fill':'var(--accent)',
      '--button-ink':'var(--on-accent)',
      '--link-color':'var(--accent)',
      '--on-accent':darkLabel?'#000':'#fff',
      '--accent-hover': `color-mix(in srgb,var(--accent),${accentMix} 10%)`,
      '--accent-pressed': `color-mix(in srgb,var(--accent),${accentMix} 18%)`,
      '--active':'color-mix(in srgb,var(--accent) 18%,var(--surface))'}),
    ...(custom.background && {
      '--surface':'color-mix(in srgb,var(--canvas) 94%,var(--ink))',
      '--rail':'color-mix(in srgb,var(--canvas) 96%,var(--ink))',
      '--raised':'var(--surface)','--toolbar':'var(--surface)','--bar':'var(--rail)','--field':'var(--surface)',
      '--line':'color-mix(in srgb,var(--canvas) 78%,var(--ink))',
      '--hover':'color-mix(in srgb,var(--canvas) 89%,var(--ink))',
    }),
    ...((custom.background || custom.text) && {
      '--muted':'color-mix(in srgb,var(--ink) 77%,var(--canvas))',
      '--placeholder':'var(--muted)',
      '--control-line':'color-mix(in srgb,var(--ink) 64%,var(--canvas))',
    }),
  } as CSSProperties;
  return {appearance,mode,choose,colors,style,
    toggle:() => choose(appearance==='night'?'day':'night'),
    setColor:(key:Color,value:string) => { if (isHex(value)) save({...all,[appearance]:{...custom,[key]:value}}); },
    reset:() => save({...all,[appearance]:{}}),
  };
}

export const DriveTheme = createContext<ReturnType<typeof useDriveAppearance> | null>(null);
export function ThemeSwitch() {
  const {label} = useDriveLocale();
  const theme = useContext(DriveTheme);
  if (!theme) return null;
  const {appearance,toggle} = theme;
  const next = appearance === 'night' ? label('주간 테마','Light theme') : label('야간 테마','Dark theme');
  const action = appearance === 'night'
    ? label('주간 테마로 전환','Switch to light theme') : label('야간 테마로 전환','Switch to dark theme');
  return <button className="theme-switch" aria-label={action} title={action} onClick={toggle}>
    {appearance === 'night' ? <Sun size={18} /> : <Moon size={18} />}<span>{next}</span>
  </button>;
}

export function ThemeSettings() {
  const {label} = useDriveLocale();
  const theme = useContext(DriveTheme)!;
  const labels = {system:label('시스템','System'),day:label('주간','Light'),night:label('야간','Dark')};
  const fields = [['accent',label('액센트','Accent')],['background',label('배경색','Background')],['text',label('글자색','Text color')]] as const;
  const warning = contrast(theme.colors.text,theme.colors.background)<4.5
    ? label('글자색과 배경색의 대비가 낮습니다.','Text and background colors have low contrast.')
    : contrast(theme.colors.accent,theme.colors.background)<4.5 ? label('링크에 쓰이는 액센트와 배경색의 대비가 낮습니다.','Link and background colors have low contrast.') : '';
  return <section className="theme-settings">
    <h2>{label('테마 설정','Appearance')}</h2>
    <fieldset className="theme-modes">
      <legend>{label('색상 모드','Color mode')}</legend>
      <div className="appearance-options">
        {Object.entries(labels).map(([value,label]) => <label key={value} data-scheme={value}>
          <input type="radio" name="appearance" checked={theme.mode===value} onChange={() => theme.choose(value as Appearance)} />
          <span className="appearance-sample" aria-hidden="true" />
          <span className="appearance-caption">{label}</span>
        </label>)}
      </div>
    </fieldset>
    <p className="settings-note">{label('편집 중인 모드 · ','Editing · ')}{labels[theme.appearance]}</p>
    {fields.map(([key,label]) => <div className="theme-color-row" key={key}>
      <label htmlFor={'theme-'+key}>{label}</label>
      <div><input type="color" id={'theme-'+key} value={theme.colors[key]}
        onChange={event=>theme.setColor(key,event.currentTarget.value)} /><output htmlFor={'theme-'+key}>{theme.colors[key].toUpperCase()}</output></div>
    </div>)}
    {warning && <p role="status">{warning}</p>}
    <button type="button" onClick={theme.reset}>{label('이 모드의 기본 색으로 복원','Reset this color mode')}</button>
  </section>;
}
