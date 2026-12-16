# Changelog

## 0.3.0-alpha.2

- Fixed Windows startup failures and a race when importing pages concurrently.
- Restored CPU fallback and isolated the Linux engine from AppImage launcher paths.
- Mapped DeepSeek catalog labels to the model IDs accepted by the chat API.
- Redacted sensitive information in diagnostics, saved job failures and benchmark logs.
- Added cross-platform workspace tests, engine lifecycle checks and clean-machine
  startup checks for the MSI, DMG and AppImage.
- Added checksums and split large Linux downloads into ordered parts.

This preview is unsigned. Back up existing projects before upgrading.
