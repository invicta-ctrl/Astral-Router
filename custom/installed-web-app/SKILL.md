---
name: installed-web-app
description: Harden a PWA for real life. Covers service worker releases, IndexedDB data that is damaged or from another version, sync queues on a weak signal, storage eviction, and iPhone Safari quirks such as safe areas, dvh and input zoom. Use when building, reviewing or debugging a PWA or its offline behaviour.
---

# Installed web app

Most PWA faults show up after launch: an update, a weak signal, or saved data an old version wrote. Test those before polishing.

## Saved data

1. Give saved data a version. Upgrade it in steps, each with a test on data from the old version.
2. If it cannot be read, **copy it aside before writing anything**, say so, and let the person save that copy as a file. Do not silently start empty.
3. Data from a newer version is left alone.
4. A save is one transaction. Check in it that another tab has not saved first.
5. Call `navigator.storage.persist()`, show when the last backup was made, and offer one before a reset.
6. A failed or full database keeps the app usable and says that changes are not being saved.

## Updates

1. Open from the cache at once. Check for a new version in the background.
2. Never swap code under someone who is typing. Say "A new version is ready" and switch on their tap.
3. Keep old code files until every open tab has moved on, or a lazy screen fails to load. Test with a tab left open across a release.
4. Never cache a sign-in page, a redirect or an error as the app.

## Weak or no signal

- Write on the device first, then send from a queue. Each change has its own id, so sending twice does no harm.
- Give every request a time limit. `navigator.onLine` being true does not mean that the server can be reached.
- Decide what happens when two devices change the same thing, and keep the losing change somewhere.

## iPhone

| Problem | Do |
|---|---|
| Screen too tall under the bars | `svh` or `dvh`, never `100vh`; `width: 100%`, never `100vw` |
| Notch and home bar | `viewport-fit=cover` and `env(safe-area-inset-*)` |
| Page zooms when a field is tapped | Font size of inputs at least 16 px |
| Keyboard does not open | Focus the field inside the tap itself, not after a wait |
| Dates break | Parse ISO dates (`2026-03-11`) only |
| App was closed in the background | Save drafts as they are typed; never trust a timer to keep running |
| Recording or sound differs | Ask what `MediaRecorder` supports; Safari records mp4 |

## Before you say it works

Test: offline from a cold start, a release while a tab is open, a damaged row in the database, storage full, two tabs, and 10,000 records. An emulator does not prove an iPhone: if no real one was used, say so.
