/**
 * Boring Mode shows the plain shadcn colors. It is off by default: <html> starts with data-boring="off" (app/layout.tsx).
 * Colors: app/styles/boring.css (on) and app/styles/colorful.css (off).
 */
const STORAGE_KEY = 'boring-mode';

/** Runs before the first paint (app/layout.tsx), so a saved "on" never flashes the wrong colors. */
export const BORING_MODE_SCRIPT = `try{if(localStorage.getItem('${STORAGE_KEY}')==='on')document.documentElement.dataset.boring='on'}catch{}`;

export function isBoring() {
  return document.documentElement.dataset.boring !== 'off';
}

export function setBoring(on: boolean) {
  const value = on ? 'on' : 'off';
  document.documentElement.dataset.boring = value;
  try {
    localStorage.setItem(STORAGE_KEY, value);
  } catch {
    // storage is blocked: the choice lasts until the page is reloaded
  }
}
