import { app, BrowserWindow, nativeImage, type BaseWindow } from 'electron'

const ABOUT_WIDTH = 300
const ABOUT_HEIGHT = 260

function escapeHtml(value: string): string {
  const replacements: Record<string, string> = {
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;'
  }
  return value.replace(/[&<>"']/g, (character) => replacements[character])
}

function buildAboutPage(iconDataUrl: string, version: string): string {
  return `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <meta
      http-equiv="Content-Security-Policy"
      content="default-src 'none'; img-src data:; style-src 'unsafe-inline'; script-src 'nonce-flow-capture-about'"
    />
    <meta name="color-scheme" content="light dark" />
    <title>About Flow Capture</title>
    <style>
      :root { font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color-scheme: light dark; }
      * { box-sizing: border-box; }
      html, body { width: 100%; height: 100%; margin: 0; }
      body { display: flex; align-items: center; justify-content: center; background: Canvas; color: CanvasText; }
      main { width: 100%; padding: 8px 12px; display: flex; flex-direction: column; align-items: center; text-align: center; }
      img { width: 64px; height: 64px; margin-bottom: 8px; object-fit: contain; }
      h1 { margin: 0; font-size: 22px; line-height: 1.25; font-weight: 650; }
      p { margin: 4px 0 0; color: color-mix(in srgb, CanvasText 68%, transparent); font-size: 13px; line-height: 1.4; }
      .copyright { margin-top: 6px; }
      button { min-width: 80px; margin-top: 12px; padding: 5px 16px; border: 0; border-radius: 7px; outline: none; background: ButtonFace; color: ButtonText; font: inherit; cursor: pointer; }
      button:focus-visible { outline: 2px solid Highlight; outline-offset: 2px; }
    </style>
  </head>
  <body>
    <main aria-labelledby="app-name">
      <img src="${iconDataUrl}" alt="" />
      <h1 id="app-name">Flow Capture</h1>
      <p>Version ${escapeHtml(version)}</p>
      <p class="copyright">© Flow Capture Team</p>
      <button type="button" autofocus>OK</button>
    </main>
    <script nonce="flow-capture-about">
      document.querySelector('button').addEventListener('click', () => window.close())
      document.addEventListener('keydown', (event) => {
        if (event.key === 'Escape' || event.key === 'Enter') window.close()
      })
    </script>
  </body>
</html>`
}

export function showAboutDialog(iconPath: string, requestedWindow?: BaseWindow): void {
  const parent =
    requestedWindow && !requestedWindow.isDestroyed()
      ? requestedWindow
      : BrowserWindow.getFocusedWindow()
  const projectIcon = nativeImage.createFromPath(iconPath)
  const aboutWindow = new BrowserWindow({
    title: 'About Flow Capture',
    width: ABOUT_WIDTH,
    height: ABOUT_HEIGHT,
    show: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    fullscreenable: false,
    ...(parent ? { parent, modal: true } : {}),
    ...(process.platform === 'linux' || process.platform === 'win32' ? { icon: projectIcon } : {}),
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    }
  })

  aboutWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }))
  aboutWindow.once('ready-to-show', () => {
    if (aboutWindow.isDestroyed()) return
    aboutWindow.show()
    aboutWindow.focus()
  })

  const page = buildAboutPage(projectIcon.toDataURL(), app.getVersion())
  void aboutWindow
    .loadURL(`data:text/html;charset=UTF-8,${encodeURIComponent(page)}`)
    .catch((error) => {
      console.error('Failed to load About dialog:', error)
      if (!aboutWindow.isDestroyed()) aboutWindow.destroy()
    })
}
