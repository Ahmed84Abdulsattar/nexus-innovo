export type Theme = 'light' | 'dark';
const KEY = 'nexus.theme';

/**
 * Dark is the product's theme (direction B, Ahmed 31 December 2026). There is no light theme for people yet, so
 * nothing in the UI offers a switch (`THEME_SWITCH_AVAILABLE`), and the OS preference is not followed. index.html
 * already says `data-theme="dark"`, so the first paint is dark with no flash.
 *
 * The light tokens are parked in tokens.css for later. A stored `nexus.theme` of `light` still applies them: the
 * light end-to-end checks and the components page screenshots set it, and so will the light theme when it comes.
 */
export const DEFAULT_THEME: Theme = 'dark';

/** The theme switch on the dev components page. Off until a light theme is designed (docs/11 "Theme"). */
export const THEME_SWITCH_AVAILABLE = false;

/** A stored choice (tests, a future switch), else dark. */
export function initialTheme(): Theme {
  const stored = localStorage.getItem(KEY);
  if (stored === 'light' || stored === 'dark') return stored;
  return DEFAULT_THEME;
}

export function applyTheme(theme: Theme, persist = true) {
  document.documentElement.dataset.theme = theme;
  if (persist) localStorage.setItem(KEY, theme);
}
