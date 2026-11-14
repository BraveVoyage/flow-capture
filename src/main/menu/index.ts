import { app, Menu, type BaseWindow, type MenuItemConstructorOptions } from 'electron'
import { is } from '@electron-toolkit/utils'
import type { AppMenuCommand } from '../types/app-menu'

export type AppMenuCommandHandler = (command: AppMenuCommand, browserWindow?: BaseWindow) => void
export type ShowAboutHandler = (browserWindow?: BaseWindow) => void

interface BuildAppMenuOptions {
  isMac?: boolean
  isDev?: boolean
  appName?: string
}

function commandItem(
  label: string,
  command: AppMenuCommand,
  onCommand: AppMenuCommandHandler,
  options: Pick<MenuItemConstructorOptions, 'accelerator'> = {}
): MenuItemConstructorOptions {
  return {
    label,
    ...options,
    click: (_menuItem, browserWindow) => onCommand(command, browserWindow)
  }
}

/** Build Flow Capture's platform-native, business-oriented application menu. */
export function buildAppMenu(
  onCommand: AppMenuCommandHandler,
  onShowAbout: ShowAboutHandler,
  options: BuildAppMenuOptions = {}
): Menu {
  const isMac = options.isMac ?? process.platform === 'darwin'
  const isDev = options.isDev ?? is.dev
  const appName = options.appName ?? app.name

  const settingsItem = commandItem('Settings…', 'open-settings', onCommand, {
    accelerator: 'CommandOrControl+,'
  })
  const openCapturesItem = commandItem('Open Captures Folder', 'open-captures-folder', onCommand)
  const aboutItem: MenuItemConstructorOptions = {
    label: `About ${appName}`,
    click: (_menuItem, browserWindow) => onShowAbout(browserWindow)
  }

  const appMenu: MenuItemConstructorOptions = {
    label: appName,
    submenu: [
      aboutItem,
      { type: 'separator' },
      settingsItem,
      { type: 'separator' },
      { role: 'services' },
      { type: 'separator' },
      { role: 'hide' },
      { role: 'hideOthers' },
      { role: 'unhide' },
      { type: 'separator' },
      { role: 'quit' }
    ]
  }

  const fileMenu: MenuItemConstructorOptions = {
    label: 'File',
    submenu: isMac
      ? [openCapturesItem]
      : [
          openCapturesItem,
          { type: 'separator' },
          settingsItem,
          { type: 'separator' },
          { role: 'quit', label: 'Exit' }
        ]
  }

  const editMenu: MenuItemConstructorOptions = {
    label: 'Edit',
    submenu: [
      { role: 'undo' },
      { role: 'redo' },
      { type: 'separator' },
      { role: 'cut' },
      { role: 'copy' },
      { role: 'paste' },
      { role: 'selectAll' }
    ]
  }

  const captureMenu: MenuItemConstructorOptions = {
    label: 'Capture',
    submenu: [
      commandItem('Start / Stop Capture', 'toggle-capture', onCommand, {
        accelerator: 'CommandOrControl+E'
      }),
      { type: 'separator' },
      commandItem('Clear All Requests', 'clear-requests', onCommand, {
        accelerator: 'CommandOrControl+K'
      }),
      { type: 'separator' },
      commandItem('Certificate Setup…', 'open-certificate', onCommand)
    ]
  }

  const developerItems: MenuItemConstructorOptions[] = isDev
    ? [
        { role: 'reload' },
        { role: 'forceReload' },
        { role: 'toggleDevTools' },
        { type: 'separator' }
      ]
    : []

  const viewMenu: MenuItemConstructorOptions = {
    label: 'View',
    submenu: [
      commandItem('Focus URL Filter', 'focus-url-filter', onCommand, {
        accelerator: 'CommandOrControl+F'
      }),
      commandItem('Reset Filters', 'reset-filters', onCommand),
      { type: 'separator' },
      ...developerItems,
      { role: 'resetZoom' },
      { role: 'zoomIn' },
      { role: 'zoomOut' },
      { type: 'separator' },
      { role: 'togglefullscreen' }
    ]
  }

  const template: MenuItemConstructorOptions[] = [
    ...(isMac ? [appMenu] : []),
    fileMenu,
    editMenu,
    captureMenu,
    viewMenu,
    { role: 'windowMenu' },
    ...(isMac
      ? []
      : [
          {
            label: 'Help',
            submenu: [aboutItem]
          } satisfies MenuItemConstructorOptions
        ])
  ]

  return Menu.buildFromTemplate(template)
}
