// Dev-only: rename the Electron host bundle so the macOS app menu (the bold
// leftmost title) shows "Flow Capture" instead of "Electron" during `npm run dev`.
//
// Why this is needed: in development the running process is hosted by
// node_modules/electron/dist/Electron.app, and macOS reads the bold app-menu
// title from that bundle's Info.plist (CFBundleName / CFBundleDisplayName), NOT
// from app.setName(). Packaged builds use Flow Capture.app and are unaffected.
//
// The dev Dock / Cmd-Tab icon is handled separately at runtime via
// app.dock.setIcon() in src/main/index.ts — patching the bundle's icns here is
// unreliable because macOS caches the icon by bundle path.
//
// `npm install` resets node_modules, so this runs as a `predev` hook each time.
// Non-macOS platforms (CI/Linux/Windows) are a no-op.
import { execFileSync } from 'node:child_process'
import { existsSync } from 'node:fs'

const APP_NAME = 'Flow Capture'
const PLIST = 'node_modules/electron/dist/Electron.app/Contents/Info.plist'

if (process.platform !== 'darwin' || !existsSync(PLIST)) {
  process.exit(0)
}

for (const key of ['CFBundleName', 'CFBundleDisplayName']) {
  try {
    execFileSync('/usr/libexec/PlistBuddy', ['-c', `Set :${key} ${APP_NAME}`, PLIST])
  } catch {
    // Key may not exist; add it instead.
    try {
      execFileSync('/usr/libexec/PlistBuddy', ['-c', `Add :${key} string ${APP_NAME}`, PLIST])
    } catch {
      // Best-effort: never block dev startup over a cosmetic dev-only label.
    }
  }
}
