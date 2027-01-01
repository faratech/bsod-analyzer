import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, ReactNode } from 'react';

type Theme = 'light' | 'dark';

interface ThemeContextType {
  theme: Theme;
  toggleTheme: () => void;
  resetToSystemPreference: () => void;
}

const ThemeContext = createContext<ThemeContextType | undefined>(undefined);

function applyThemeToDom(nextTheme: Theme): void {
  const root = document.documentElement;
  root.classList.remove('light', 'dark');
  root.classList.add(nextTheme);

  const metaThemeColor = document.querySelector('meta[name="theme-color"]');
  if (metaThemeColor) {
    metaThemeColor.setAttribute('content', nextTheme === 'dark' ? '#0a0a0a' : '#ffffff');
  }
}

export const ThemeProvider = ({ children }: { children: ReactNode }) => {
  // Deterministic initial value so the server-prerendered markup and the first
  // client render match (no hydration mismatch) and so this works during SSG
  // where localStorage/window do not exist. The real preference is resolved in
  // an effect below; an inline <head> script in index.html sets the <html>
  // class pre-paint to avoid a flash for light-mode users.
  const [theme, setTheme] = useState<Theme>('dark');
  const themeRef = useRef<Theme>('dark');
  // Prevents Effect 2 from overwriting the pre-paint .light class with the
  // initial 'dark' default on the mount commit before Effect 1's resolved theme
  // commits.
  const skipFirstSyncRef = useRef(true);

  // Resolve the persisted/system preference after mount (client only) and apply
  // it to the DOM immediately so the pre-paint class is never clobbered.
  useEffect(() => {
    let resolved: Theme = 'dark';
    try {
      // Embed widgets (?theme=light|dark, e.g. /stats/embed) take priority and
      // are deliberately NOT persisted: the iframe shares this origin's
      // localStorage with the visitor's normal site preference.
      const urlTheme = new URLSearchParams(window.location.search).get('theme');
      if (urlTheme === 'light' || urlTheme === 'dark') {
        resolved = urlTheme;
      } else {
        const stored = localStorage.getItem('theme');
        const hasUserPreference = localStorage.getItem('theme-manually-set') === 'true';
        if (hasUserPreference && (stored === 'light' || stored === 'dark')) {
          resolved = stored;
        } else if (window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches) {
          resolved = 'light';
        }
      }
    } catch {
      /* localStorage unavailable (private mode / SSR) — keep default */
    }
    themeRef.current = resolved;
    applyThemeToDom(resolved);
    setTheme(resolved);
    return () => {
      skipFirstSyncRef.current = true;
    };
  }, []);

  useEffect(() => {
    if (skipFirstSyncRef.current) {
      skipFirstSyncRef.current = false;
      return;
    }
    themeRef.current = theme;
    // Persistence happens only in toggleTheme (an explicit choice). This
    // effect also runs for the ?theme= embed override and the system
    // preference, neither of which may overwrite the stored theme.
    applyThemeToDom(theme);
  }, [theme]);

  // Listen for system theme changes
  useEffect(() => {
    const mediaQuery = window.matchMedia('(prefers-color-scheme: light)');

    const handleChange = (e: MediaQueryListEvent) => {
      try {
        // Never override an explicit ?theme= embed override.
        const urlTheme = new URLSearchParams(window.location.search).get('theme');
        if (urlTheme === 'light' || urlTheme === 'dark') return;
        // Only auto-switch if user hasn't manually set a preference
        const hasUserPreference = localStorage.getItem('theme-manually-set') === 'true';
        if (!hasUserPreference) {
          const next: Theme = e.matches ? 'light' : 'dark';
          themeRef.current = next;
          setTheme(next);
        }
      } catch {
        /* localStorage unavailable (storage blocked) — nothing to persist */
      }
    };

    // Modern browsers
    if (mediaQuery.addEventListener) {
      mediaQuery.addEventListener('change', handleChange);
      return () => mediaQuery.removeEventListener('change', handleChange);
    }
    // Legacy browsers
    else if (mediaQuery.addListener) {
      mediaQuery.addListener(handleChange);
      return () => mediaQuery.removeListener(handleChange);
    }
  }, []);

  const toggleTheme = useCallback(() => {
    const next: Theme = themeRef.current === 'dark' ? 'light' : 'dark';
    themeRef.current = next;
    setTheme(next);
    // Mark that user has manually set a preference
    try {
      localStorage.setItem('theme-manually-set', 'true');
      localStorage.setItem('theme', next);
    } catch {
      /* localStorage unavailable (storage blocked) — apply without persisting */
    }
  }, []);

  const resetToSystemPreference = useCallback(() => {
    // Clear manual preference
    try {
      localStorage.removeItem('theme');
      localStorage.removeItem('theme-manually-set');
    } catch {
      /* localStorage unavailable (storage blocked) — still reset the theme */
    }

    // Set theme based on system preference
    const next: Theme =
      window.matchMedia && window.matchMedia('(prefers-color-scheme: light)').matches
        ? 'light'
        : 'dark';
    themeRef.current = next;
    setTheme(next);
  }, []);

  const contextValue = useMemo(
    () => ({ theme, toggleTheme, resetToSystemPreference }),
    [theme, toggleTheme, resetToSystemPreference]
  );

  return (
    <ThemeContext.Provider value={contextValue}>
      {children}
    </ThemeContext.Provider>
  );
};

export const useTheme = () => {
  const context = useContext(ThemeContext);
  if (!context) {
    throw new Error('useTheme must be used within a ThemeProvider');
  }
  return context;
};