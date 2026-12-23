# Changelog

## Unreleased

- Added a translation queue: volumes of any work are translated one after
  another. Open it from the task bar to reorder, remove or pause them. It is
  kept when the app closes and goes on when you say so.
- Other volumes can be opened and proofread while one is being translated.
- Fixed translation slowing down with every volume until the app was restarted.

## 0.3.0-alpha.3

- Added an Antigravity CLI translator, with per-provider model lists.
- Added run history with token usage and quota tracking, plus live progress and
  elapsed time for active runs.
- Added a Chinese/English interface with a language switcher.
- Whole-project exports keep volumes apart: one table-of-contents entry per
  volume in EPUB, one folder per volume in CBZ/ZIP, and per-volume bookmarks in
  ComicInfo.xml. EPUB pages are now well-formed XHTML.
- Translated text is always erased from the original bubble.
- The engine starts faster and shuts down cleanly again.
- Released engine resources on failure; kept lab previews, per-page dictionaries
  and progress tiles in sync.

This preview is unsigned. Back up existing projects before upgrading.

## 0.3.0-alpha.2

- Fixed Windows startup failures and a race when importing pages concurrently.
- Restored CPU fallback and isolated the Linux engine from AppImage launcher paths.
- Mapped DeepSeek catalog labels to the model IDs accepted by the chat API.
- Redacted sensitive information in diagnostics, saved job failures and benchmark logs.
- Added cross-platform workspace tests, engine lifecycle checks and clean-machine
  startup checks for the MSI, DMG and AppImage.
- Added checksums and split large Linux downloads into ordered parts.

This preview is unsigned. Back up existing projects before upgrading.
