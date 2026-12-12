# Spec: responsive-ui

> The UI must stay usable at every size: phones, tablets, laptops,
> ultrawide. Chat is the primary surface everywhere; the board must
> never crush it.

## Layout bands

| Band | Width | Board |
|---|---|---|
| wide | ≥ 1600px | permanent sidebar, wider (≤400px), shell uses the space (max 1760px) |
| desktop | 901–1599px | permanent sidebar, fluid `clamp(280px, 24vw, 360px)` (decision of 2026-12-11 kept) |
| drawer | ≤ 900px | board/sessions/bots become a right-hand drawer (`min(360px, 92vw)`); chat takes the full viewport; header gains a `board` toggle with a badge of active cards |
| phone | ≤ 640px | header wraps (stats to its own row), composer controls stack full-width, bot tabs scroll horizontally, dialogs near-fullscreen |
| tiny | ≤ 420px | tighter header buttons/title |

Height rules: the shell is `100dvh` (mobile browser chrome must not
clip the composer); short landscape screens (≤560px tall) compact the
header/composer padding; `env(safe-area-inset-bottom)` pads the
composer, bot form and drawer on notched phones; form fields are
≥16px on ≤900px so iOS does not zoom on focus; coarse pointers get
≥40px touch targets (`pointer: coarse`); drawer animation respects
`prefers-reduced-motion`.

## Drawer behavior

- Toggle button (mobile only), close button inside the drawer, scrim
  click and Escape all close it; opening focuses the close button,
  closing via button/Escape returns focus to the toggle.
- Opening a bot or switching a session from the drawer closes it so
  the chat is immediately visible.
- Resizing above 900px with the drawer open removes the open state
  (desktop CSS shows the permanent sidebar regardless).
- The badge counts active cards (queued/running/review) and turns
  red when any failed/blocked card sits in history — the mobile
  equivalent of "the board is always visible".

## Acceptance checks

- [ ] No horizontal overflow at 320/360/390/768/834/1024/1280/1440/1920px widths.
- [ ] ≤900px: chat/composer fill the viewport height; board hidden until toggled; drawer opens/closes (toggle, close, scrim, Escape) and locks body scroll while open.
- [ ] ≥901px: sidebar permanent, no toggle button, no scrim.
- [ ] Composer visible above the mobile browser chrome (dvh) and clear of the home indicator (safe-area).
- [ ] `npm test` green, including the responsive contract test.
