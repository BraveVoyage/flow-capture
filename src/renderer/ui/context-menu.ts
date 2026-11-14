export type ContextMenuItem =
  | {
      label: string
      action: (returnFocus: HTMLElement | null) => void | Promise<void>
    }
  | { type: 'separator' }

export interface ContextMenuHandle {
  element: HTMLElement
  close: (restoreFocus?: boolean) => void
}

interface ContextMenuOptions {
  x: number
  y: number
  items: ContextMenuItem[]
  ariaLabel: string
  returnFocus?: HTMLElement | null
  anchor?: HTMLElement | null
  onClose?: () => void
}

let activeMenu: ContextMenuHandle | null = null

/** Open the renderer's accessible context menu and close any existing instance. */
export function openContextMenu(options: ContextMenuOptions): ContextMenuHandle {
  activeMenu?.close()

  const returnFocus =
    options.returnFocus === undefined
      ? document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null
      : options.returnFocus
  const menu = document.createElement('div')
  menu.className = 'context-menu'
  menu.setAttribute('role', 'menu')
  menu.setAttribute('aria-label', options.ariaLabel)

  for (const item of options.items) {
    if ('type' in item) {
      const separator = document.createElement('div')
      separator.className = 'context-menu-separator'
      separator.setAttribute('role', 'separator')
      menu.appendChild(separator)
      continue
    }

    const menuItem = document.createElement('button')
    menuItem.type = 'button'
    menuItem.className = 'context-menu-item'
    menuItem.setAttribute('role', 'menuitem')
    menuItem.tabIndex = -1
    menuItem.textContent = item.label
    menuItem.addEventListener('click', () => {
      const result = item.action(returnFocus)
      handle.close(true)
      void result
    })
    menu.appendChild(menuItem)
  }

  const handleDocumentInteraction = (event: Event): void => {
    if (!menu.contains(event.target as Node)) handle.close()
  }
  const handleViewportChange = (): void => handle.close()
  const handleKeydown = (event: KeyboardEvent): void => {
    const menuItems = Array.from(menu.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'))
    const current = menuItems.indexOf(document.activeElement as HTMLButtonElement)
    let next = current

    if (event.key === 'ArrowDown') next = (current + 1) % menuItems.length
    else if (event.key === 'ArrowUp') next = (current - 1 + menuItems.length) % menuItems.length
    else if (event.key === 'Home') next = 0
    else if (event.key === 'End') next = menuItems.length - 1
    else if (event.key === 'Escape') {
      event.preventDefault()
      event.stopPropagation()
      handle.close(true)
      return
    } else if (event.key === 'Tab') {
      handle.close()
      return
    } else return

    event.preventDefault()
    menuItems[next]?.focus()
  }

  let closed = false
  const handle: ContextMenuHandle = {
    element: menu,
    close: (restoreFocus = false): void => {
      if (closed) return
      closed = true
      document.removeEventListener('pointerdown', handleDocumentInteraction, true)
      document.removeEventListener('click', handleDocumentInteraction, true)
      document.removeEventListener('contextmenu', handleDocumentInteraction, true)
      window.removeEventListener('resize', handleViewportChange)
      window.removeEventListener('scroll', handleViewportChange, true)
      menu.remove()
      if (activeMenu === handle) activeMenu = null
      options.onClose?.()
      if (restoreFocus && returnFocus?.isConnected) returnFocus.focus()
    }
  }

  menu.addEventListener('keydown', handleKeydown)
  document.body.appendChild(menu)
  activeMenu = handle

  let x = options.x
  let y = options.y
  if (x === 0 && y === 0 && options.anchor) {
    const anchorRect = options.anchor.getBoundingClientRect()
    x = anchorRect.left + 16
    y = anchorRect.bottom
  }
  menu.style.setProperty('--menu-x', `${Math.max(10, x)}px`)
  menu.style.setProperty('--menu-y', `${Math.max(10, y)}px`)

  const rect = menu.getBoundingClientRect()
  if (rect.right > window.innerWidth) {
    menu.style.setProperty('--menu-x', `${Math.max(10, window.innerWidth - rect.width - 10)}px`)
  }
  if (rect.bottom > window.innerHeight) {
    menu.style.setProperty('--menu-y', `${Math.max(10, window.innerHeight - rect.height - 10)}px`)
  }

  document.addEventListener('pointerdown', handleDocumentInteraction, true)
  document.addEventListener('click', handleDocumentInteraction, true)
  document.addEventListener('contextmenu', handleDocumentInteraction, true)
  window.addEventListener('resize', handleViewportChange)
  window.addEventListener('scroll', handleViewportChange, true)
  menu.querySelector<HTMLButtonElement>('[role="menuitem"]')?.focus()

  return handle
}
