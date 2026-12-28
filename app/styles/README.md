# Boring Mode

- **On:** the plain shadcn greys. `boring.css` also turns the homepage and the "page not found" screen grey.
- **Off (default):** the colorful design in `colorful.css`. The homepage has its own green and gold, which the "page not found" screen (`app/not-found.tsx`) also uses. Pages the design does not cover yet stay grey.

The setting is `data-boring` on `<html>`, which starts as `"off"`. It is saved in the browser under `boring-mode`.

## Rules that keep it removable

- All colorful styles go in `colorful.css`. Every selector starts with `html[data-boring='off']`.
- Images used only by the colorful design go in `public/colorful/`.
- Pages and components never check whether Boring Mode is on. If the design needs different markup, keep both versions in the page:
  - Every class added for this starts with `colorful-`, so a search finds it.
  - The colorful version is hidden by default: `<div className="colorful-hero hidden">`. `colorful.css` shows it.
  - The normal version gets a class such as `colorful-hide`. `colorful.css` hides it.
- `globals.css` keeps the shadcn colors. Do not put colorful values there.
- Every change to the design updates the list below in the same change.

If one of these rules is broken, the steps below will miss something.

## What the colorful design has added so far

**Theme button and its menu (every page)**

- Class: `colorful-icon`
  - `components/theme/ThemeToggle.tsx`: on `<Sun>` and `<Moon>`
  - `components/theme/boring-mode-item.tsx`: on `<Palette>`
- Styles: the `.colorful-icon` rule in `colorful.css`, with its comment

**Toasts, the small pop-up messages (every page)**

- Class: none. The styles use the toast library's own `data-sonner-toast` attribute.
- Styles: every rule in `colorful.css` that contains `[data-sonner-toast]`, with its comment

**`/workspaces` and the inside of a workspace (demo)**

- Class: `colorful-workspaces`
  - `app/(protected)/workspaces/page.tsx`: on `<SidebarProvider>`
  - `app/(protected)/workspaces/[id]/page.tsx`: on `<SidebarProvider>`
- Class: `colorful-chat`
  - `app/(protected)/workspaces/components/chat/workspace-chat.tsx`: on the outermost `<div>`
- Styles: every rule in `colorful.css` that contains `.colorful-workspaces` or `.colorful-chat`, with its comment
- Also remove the "Demo" paragraph at the top of `colorful.css`

**The sign-in and account pages**

- Class: `colorful-auth`, on the outermost `<div>` of:
  - `app/auth/login/page.tsx`
  - `app/auth/sign-up/page.tsx`
  - `app/auth/sign-up-success/page.tsx`
  - `app/auth/forgot-password/page.tsx`
  - `app/auth/update-password/page.tsx`
  - `app/auth/error/page.tsx`
- Styles: every rule in `colorful.css` that contains `.colorful-auth`, with its comment

Three rules (the colors, the dark colors and the button hover) serve both the workspace and the sign-in pages: their selector has `:is(.colorful-workspaces, .colorful-auth)`. When undoing only one of the two, keep these rules and take just its class out of the selector.

To undo one of these and keep Boring Mode, remove its class and styles, then its entry here.

The design also uses the homepage's `--book-*` colors and `/textures/reviewr-library.svg`. They belong to the homepage and the "page not found" screen: never delete them when removing the design.

## A. Remove the non-boring mode

The app stays grey for everyone, homepage and "page not found" screen included.

1. Remove the classes in the list above, then search the pages and components for `colorful-` in case one is missing from it. Delete the elements that are only for the colorful design, and remove the `colorful-` classes from the rest.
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

The homepage and the "page not found" screen go back to green and gold. The theme menu (light, system, dark) keeps working.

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
