import { app, shell, BrowserWindow, Menu, nativeImage, protocol, type BaseWindow } from 'electron'
import { join } from 'path'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import { proxyManager } from './proxy/proxy-manager'
import { logManager } from './logs/log-manager'
import { authorizeIpcSender, registerProxyHandlers, revokeIpcSender } from './ipc/handlers'
import { disableSystemProxySync, recoverSystemProxy } from './proxy/system-proxy'
import { buildAppMenu } from './menu'
import { APP_MENU_EVENTS } from './ipc/channels'
import type { AppMenuCommand } from './types/app-menu'
import { showAboutDialog } from './about-dialog'
import { mediaPreviewCache, registerMediaPreviewScheme } from './media/media-preview-cache'
import { mcpManager } from './mcp/server'

// In development the app name defaults to the Electron binary ("Electron"),
// which leaks into the macOS app menu (About/Hide/Quit) and notifications.
// Packaged builds get the name from CFBundleName, but dev needs this explicitly.
// Must run before app is ready so the default menu is built with the right name.
registerMediaPreviewScheme()
app.setName('Flow Capture')

// Hardware acceleration is ON by default for smooth scrolling of large packet
// lists. It can be fully disabled (e.g. on GPUs that crash the renderer) by
// setting FLOW_CAPTURE_DISABLE_GPU=1 — kept as an opt-in escape hatch rather
// than a global penalty for every user.
if (process.env.FLOW_CAPTURE_DISABLE_GPU === '1') {
  app.disableHardwareAcceleration()
  app.commandLine.appendSwitch('disable-gpu-compositing')
  app.commandLine.appendSwitch('in-process-gpu')
  app.commandLine.appendSwitch('disable-software-rasterizer')
}

function createWindow(): BrowserWindow {
  console.log('Creating main window...')
  // Create the browser window.
  const mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 640,
    show: false,
    autoHideMenuBar: true,
    // Window/taskbar icon: only Linux and Windows need it set explicitly here —
    // they take it from the running executable otherwise (the default Electron
    // icon in dev). macOS uses the bundle icns / app.dock.setIcon below.
    ...(process.platform === 'linux' || process.platform === 'win32' ? { icon } : {}),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true
    }
  })

  console.log('Main window created')

  mainWindow.on('ready-to-show', () => {
    console.log('Window ready to show')
    mainWindow.maximize()
    mainWindow.show()
    // Open DevTools only in development
    if (is.dev) {
      mainWindow.webContents.openDevTools()
    }
  })

  // Capture the sender id up front: in the `closed` handler the WebContents is
  // already destroyed, so reading `mainWindow.webContents` would throw.
  const senderId = mainWindow.webContents.id

  mainWindow.on('closed', () => {
    revokeIpcSender(senderId)
    proxyManager.setWebContents(null)
    console.log('Window closed')
  })

  mainWindow.webContents.setWindowOpenHandler((details) => {
    // Captured HTTP/HTTPS traffic (URLs, headers, bodies) is rendered in the UI
    // and is fully attacker-controlled. shell.openExternal hands a URL to the OS
    // handler for its scheme, so an unrestricted call is a sandbox-escape path: a
    // crafted `file://`, `smb://`, `ms-msdt://`, … link could be launched outside
    // the renderer. Only forward genuine web links.
    try {
      const { protocol } = new URL(details.url)
      if (protocol === 'http:' || protocol === 'https:') {
        shell.openExternal(details.url)
      } else {
        console.warn('Blocked openExternal for non-web scheme:', protocol)
      }
    } catch {
      // Unparseable URL — never forward it.
    }
    return { action: 'deny' }
  })

  // HMR for renderer base on electron-vite cli.
  // Load the remote URL for development or the local html file for production.
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    console.log('Loading dev URL:', process.env['ELECTRON_RENDERER_URL'])
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    console.log('Loading production file')
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }

  // Authorize only this top-level renderer for privileged IPC, and attach it
  // to the live event stream.
  authorizeIpcSender(mainWindow.webContents)
  proxyManager.setWebContents(mainWindow.webContents)
  console.log('Window setup complete')
  return mainWindow
}

function dispatchAppMenuCommand(command: AppMenuCommand, requestedWindow?: BaseWindow): void {
  const target =
    requestedWindow instanceof BrowserWindow && !requestedWindow.isDestroyed()
      ? requestedWindow
      : (BrowserWindow.getFocusedWindow() ?? BrowserWindow.getAllWindows()[0])

  const send = (window: BrowserWindow): void => {
    if (window.isDestroyed() || window.webContents.isDestroyed()) return
    window.webContents.send(APP_MENU_EVENTS.COMMAND, command)
    if (!window.isVisible()) window.show()
    window.focus()
  }

  if (target) {
    if (target.webContents.isLoadingMainFrame()) {
      target.webContents.once('did-finish-load', () => send(target))
    } else {
      send(target)
    }
    return
  }

  const window = createWindow()
  window.webContents.once('did-finish-load', () => send(window))
}

// This method will be called when Electron has finished
// initialization and is ready to create browser windows.
// Some APIs can only be used after this event occurs.
app.whenReady().then(async () => {
  mediaPreviewCache.registerProtocol(protocol)
  // Set app user model id for windows
  electronApp.setAppUserModelId('com.flowcapture.app')

  // In development the Dock / Cmd-Tab icon is taken from the Electron host
  // bundle (the default atom icon), and macOS caches it by bundle path — so
  // swapping the bundle's electron.icns does not reliably update it. Setting it
  // at runtime overrides the running process's Dock icon directly, no cache
  // involved. Packaged builds already ship build/icon.icns, so this is dev-only.
  if (is.dev && process.platform === 'darwin') {
    app.dock?.setIcon(nativeImage.createFromPath(icon))
  }

  // Default open or close DevTools by F12 in development
  // and ignore CommandOrControl + R in production.
  // see https://github.com/alex8088/electron-toolkit/tree/master/packages/utils
  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  // Recover a system-proxy snapshot left by a prior crash before accepting new work.
  await recoverSystemProxy(app.getPath('userData'))

  // Register proxy IPC handlers
  registerProxyHandlers()
  await mcpManager.initialize()

  // Replace Electron's generic defaults with the native, capture-oriented menu.
  // Menu actions are dispatched to the renderer so they reuse the same validation,
  // confirmation dialogs, notices and current port value as the visible controls.
  Menu.setApplicationMenu(
    buildAppMenu(dispatchAppMenuCommand, (window) => showAboutDialog(icon, window))
  )

  // Sweep expired capture logs now and schedule a daily sweep (userData is
  // available now that the app is ready).
  logManager.initCleanup()

  // HTTPS interception state is owned by ProxyManager (persisted across runs)
  // and applied to the native layer on each proxy start — no need to force a
  // value here, which would otherwise clobber the user's saved preference.

  createWindow()

  app.on('activate', function () {
    // On macOS it's common to re-create a window in the app when the
    // dock icon is clicked and there are no other windows open.
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Handle uncaught exceptions. The async cleanup path cannot be relied on here
// (the process may die before the event loop drains), so synchronously restore
// the system proxy first — otherwise the OS is left routing all traffic through
// a dead 127.0.0.1:<port>.
process.on('uncaughtException', (error) => {
  console.error('Uncaught Exception:', error)
  disableSystemProxySync()
})

// A stray rejected promise must NOT touch the system proxy: the app (and the
// native proxy) is still running, so silently restoring the OS proxy here would
// kill local capture with no UI indication. Just log it.
process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled Rejection at:', promise, 'reason:', reason)
})

// Quit when all windows are closed, except on macOS. There, it's common
// for applications and their menu bar to stay active until the user quits
// explicitly with Cmd + Q.
app.on('window-all-closed', () => {
  console.log('All windows closed')
  if (process.platform !== 'darwin') {
    console.log('Quitting application (non-macOS)')
    app.quit()
  } else {
    console.log('Keeping app alive on macOS (use Cmd+Q to quit)')
  }
})

// Ensure the proxy is stopped and the system proxy is restored BEFORE the
// process exits. `dispose()` is async (it shells out to networksetup/reg/
// gsettings), so we must preventDefault, await it, then exit explicitly —
// otherwise Electron tears the process down before the restore commands run and
// the OS is left pointing at a dead local proxy. On macOS this is the normal
// quit path (window-all-closed keeps the app alive; Cmd+Q lands here).
let isQuitting = false
// Set once cleanup has finished and we have issued the real exit; only then do we
// let Electron tear the process down.
let exited = false
const exitOnce = (): void => {
  if (exited) return
  exited = true
  app.exit(0)
}
// Hard upper bound on async cleanup. networksetup/reg/gsettings normally return
// in well under a second, but a hung command must never trap the process with
// the OS still pointing at the dead local proxy. If dispose() overruns, fall
// back to the synchronous restore (used by crash handlers) and exit anyway.
const SHUTDOWN_TIMEOUT_MS = 3000
app.on('before-quit', (event) => {
  // Cleanup finished and exit(0) was issued — let the real teardown proceed.
  if (exited) return
  // Block the default teardown on EVERY quit attempt until cleanup completes.
  // An impatient second Cmd+Q (or an OS shutdown signal) while the async
  // system-proxy restore is in flight must NOT be allowed to kill the process
  // mid-restore — that would strand the OS behind the dead 127.0.0.1:<port>
  // proxy, the exact failure this handler exists to prevent.
  event.preventDefault()
  if (isQuitting) return
  isQuitting = true
  console.log('Application quitting: restoring system proxy...')

  const watchdog = setTimeout(() => {
    console.error(`Shutdown cleanup exceeded ${SHUTDOWN_TIMEOUT_MS}ms; forcing exit`)
    // Async restore is wedged — make a best-effort synchronous attempt so the
    // system proxy is still cleared before we bail.
    try {
      disableSystemProxySync()
    } catch {
      // Best-effort only.
    }
    exitOnce()
  }, SHUTDOWN_TIMEOUT_MS)
  watchdog.unref()

  void Promise.all([proxyManager.dispose(), mcpManager.dispose()])
    .catch((error) => console.error('Error during shutdown cleanup:', error))
    .finally(() => {
      clearTimeout(watchdog)
      exitOnce()
    })
})

// In this file you can include the rest of your app's specific main process
// code. You can also put them in separate files and require them here.
