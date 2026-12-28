---
name: finish-a-screen
description: Finish a UI screen before calling it done. Covers its loading, empty, error, offline and overflow states, one highlighted action, readable glass and contrast, keyboard and touch. Use when an interface only handles the happy path, or to check a screen state by state.
---

# Finish a screen

The normal case is one of five screens. Build or check all five, in the real app, in light and dark.

| State | What it must do |
|---|---|
| Loading | Show nothing for the first half second, then say so. Keep the old content on screen while new content loads. |
| Empty | Say which kind it is: nothing yet (offer the first action), nothing found (offer to clear the search), or all done (just say it). |
| Error | Say what failed in plain words, what is safe, and offer the way on. Never lose typed words. Offline is not an error: say it is offline. |
| Overflowing | Long names, missing values, none, one and a thousand. Test at 320 px and with text at 200%. |
| Normal | Then the design. |

## Then

1. **One highlighted action.** One filled button per screen, for what most people came to do. Everything else is quieter.
2. **One memorable thing.** Spend the character there. Use the shared, standard components everywhere else.
3. **Labels say the result.** "Save copy", not "OK". The same act has the same word on every screen.
4. **Glass only on bars and controls, never under paragraphs.** Text on it needs 4.5:1 against the worst thing that can scroll behind; control edges 3:1. Follow `prefers-reduced-transparency`, and add a switch in the app, because Safari does not support that query.
5. **Undo beats "Are you sure?"** Ask first only when it cannot be undone.
6. **Move only `transform` and `opacity`,** under about 300 ms, and honour `prefers-reduced-motion`.
7. **Hidden states.** List what can be true at once (saving and offline, open and deleted elsewhere). If two flags can contradict each other, make them one value.

## Check, do not assume

- Walk it with the keyboard only: order, a visible focus, Escape closes, focus returns to what opened it.
- Run an accessibility checker (axe) on each state, not only the normal one.
- Touch targets are at least 44 px, or 24 px with space around.
- Look at a picture of every state. A state nobody has seen is not done.
- If the same mistake comes back, write a lint rule or a test for it instead of a reminder.

Report which states you saw, and name the ones you did not.
