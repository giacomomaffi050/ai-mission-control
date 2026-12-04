import { useEffect, useState } from 'react';

export type ThemeChoice = 'auto' | 'light' | 'dark';
const KEY = 'ai_mission_control_theme_v1';
const system = matchMedia('(prefers-color-scheme: dark)');

function readChoice(): ThemeChoice {
  try {
    const v = localStorage.getItem(KEY);
    return v === 'light' || v === 'dark' ? v : 'auto';
  } catch {
    return 'auto';
  }
}

function apply(dark: boolean) {
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.querySelector('meta[name="theme-color"]')?.setAttribute('content', dark ? '#1d2550' : '#ffc933');
}

// Prima del primo disegno, per non far lampeggiare il tema sbagliato
apply(readChoice() === 'auto' ? system.matches : readChoice() === 'dark');

export function useTheme() {
  const [choice, setChoice] = useState<ThemeChoice>(readChoice);
  const [systemDark, setSystemDark] = useState(system.matches);
  const dark = choice === 'auto' ? systemDark : choice === 'dark';

  useEffect(() => {
    const listen = () => setSystemDark(system.matches);
    system.addEventListener('change', listen);
    return () => system.removeEventListener('change', listen);
  }, []);
  useEffect(() => apply(dark), [dark]);

  const choose = (next: ThemeChoice) => {
    setChoice(next);
    try {
      localStorage.setItem(KEY, next);
    } catch {
      // Navigazione privata: la scelta vale fino alla chiusura
    }
  };
  return { choice, choose };
}
