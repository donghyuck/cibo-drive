import { createContext, useContext } from 'react';
import { Moon, Sun } from 'lucide-react';

export type Appearance = 'night' | 'day';
export const DriveTheme = createContext<{
  appearance: Appearance;
  toggle: () => void;
  choose: (appearance: Appearance) => void;
}>({
  appearance: 'night',
  toggle: () => {},
  choose: () => {},
});
export function ThemeSwitch() {
  const { appearance, toggle } = useContext(DriveTheme);
  const next = appearance === 'night' ? '주간 테마' : '야간 테마';
  return (
    <button
      className="theme-switch"
      aria-label={next + '로 전환'}
      title={next + '로 전환'}
      onClick={toggle}
    >
      {appearance === 'night' ? <Sun size={18} /> : <Moon size={18} />}
      <span>{next}</span>
    </button>
  );
}
