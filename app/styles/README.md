# Boring Mode

- **On:** the plain shadcn greys. `boring.css` also turns the homepage grey.
- **Off (default):** the colorful design in `colorful.css`. Until it has styles, the homepage keeps its green and gold and the rest of the app stays grey.

The setting is `data-boring` on `<html>`, which starts as `"off"`. It is saved in the browser under `boring-mode`.

## Rules that keep it removable

- All colorful styles go in `colorful.css`. Every selector starts with `html[data-boring='off']`.
- Images used only by the colorful design go in `public/colorful/`.
- Pages and components never check whether Boring Mode is on. If the design needs different markup, keep both versions in the page:
  - Every class added for this starts with `colorful-`, so a search finds it.
  - The colorful version is hidden by default: `<div className="colorful-hero hidden">`. `colorful.css` shows it.
  - The normal version gets a class such as `colorful-hide`. `colorful.css` hides it.
- `globals.css` keeps the shadcn colors. Do not put colorful values there.

If one of these rules is broken, the steps below will miss something.

## A. Remove the non-boring mode

The app stays grey for everyone, homepage included.

1. Search the pages and components for `colorful-`. Delete the elements that are only for the colorful design, and remove the `colorful-` classes from the rest.
2. Delete:
   - `app/styles/colorful.css`
   - `public/colorful/` (if it exists)
   - `components/theme/boring-mode.ts`
   - `components/theme/boring-mode-item.tsx`
3. `app/globals.css`: remove `@import './styles/colorful.css';`
4. `app/layout.tsx`: remove `data-boring="off"` from `<html>`, the `BORING_MODE_SCRIPT` import and the `<script>` line that uses it.
5. `components/theme/ThemeToggle.tsx`: remove `<BoringModeItem />`, the `<DropdownMenuSeparator />` above it, and both imports.
6. Keep `boring.css`. Without `data-boring="off"` it always applies. Delete this README or shorten it.

## B. Undo everything

The homepage goes back to green and gold. The theme menu (light, system, dark) keeps working.

1. Do steps 1 to 5 of A.
2. Delete the `app/styles/` folder.
3. `app/globals.css`: remove `@import './styles/boring.css';`

## Check

```
git grep --untracked -nE "boring-mode|BoringMode|BORING_MODE|data-boring|dataset\.boring|colorful"
npx tsc --noEmit
npm run build
```

After A, the search may only find `boring.css` (and this README, if kept). After B, it should find nothing.

A leftover `boring-mode` entry in a visitor's browser is harmless: nothing reads it anymore.
