/**
 * Light, Dark, or whatever the operating system says.
 *
 * The choice is stored in this profile and applied to `<html data-theme>` so
 * the token sheet — not a stylesheet rewrite — is what changes. `system` keeps
 * following the OS after the window is open, because the tokens themselves
 * answer `prefers-color-scheme`; there is nothing to re-render here.
 */

const KEY = 'dooext.theme';
export const THEMES = ['light', 'system', 'dark'];

export function currentTheme() {
  try {
    const stored = window.localStorage.getItem(KEY);
    return THEMES.includes(stored) ? stored : 'system';
  } catch {
    return 'system';
  }
}

function paintSwitch(theme) {
  document.querySelectorAll('[data-theme-set]').forEach((button) => {
    const active = button.dataset.themeSet === theme;
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
}

export function applyTheme(theme) {
  const value = THEMES.includes(theme) ? theme : 'system';
  document.documentElement.dataset.theme = value;
  try {
    window.localStorage.setItem(KEY, value);
  } catch {
    // A locked-down profile still gets the theme for this run.
  }
  paintSwitch(value);
  return value;
}

/** Called before the first paint, and again when the switch is pressed. */
export function initTheme() {
  const theme = applyTheme(currentTheme());
  document.querySelectorAll('[data-theme-set]').forEach((button) => {
    button.addEventListener('click', () => applyTheme(button.dataset.themeSet));
  });
  return theme;
}
