// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { confirmDialog, createDialogShell, promptDialog } from './dialog'

async function flushFocus(): Promise<void> {
  await Promise.resolve()
}

describe('dialog primitives', () => {
  beforeEach(() => {
    document.body.replaceChildren()
  })

  it('closes on cancel and backdrop, restores focus, and invokes onClose once', async () => {
    const trigger = document.createElement('button')
    document.body.appendChild(trigger)
    trigger.focus()
    const onClose = vi.fn()
    const shell = createDialogShell({ title: 'Settings', onClose })

    shell.show()
    await flushFocus()
    expect(shell.dialog.open).toBe(true)
    expect(document.activeElement).toBe(shell.dialog.querySelector('button'))

    shell.dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    expect(shell.dialog.isConnected).toBe(false)
    expect(document.activeElement).toBe(trigger)
    expect(onClose).toHaveBeenCalledTimes(1)

    const backdropShell = createDialogShell({ title: 'Backdrop', onClose })
    backdropShell.show(trigger)
    backdropShell.dialog.dispatchEvent(new MouseEvent('click', { bubbles: true }))
    backdropShell.close()
    expect(backdropShell.dialog.isConnected).toBe(false)
    expect(onClose).toHaveBeenCalledTimes(2)
  })

  it('contains Escape keydown events inside the active dialog', () => {
    const onDocumentKeydown = vi.fn()
    document.addEventListener('keydown', onDocumentKeydown)
    const shell = createDialogShell({ title: 'Settings', onClose: vi.fn() })
    shell.show()

    shell.dialog
      .querySelector<HTMLButtonElement>('.ui-dialog__close')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))

    expect(onDocumentKeydown).not.toHaveBeenCalled()
    document.removeEventListener('keydown', onDocumentKeydown)
    shell.close()
  })

  it('resolves confirm actions and cancellation', async () => {
    const confirmed = confirmDialog('Delete capture?')
    document.querySelector<HTMLButtonElement>('.ui-button--danger')!.click()
    await expect(confirmed).resolves.toBe(true)

    const cancelled = confirmDialog('Delete capture?')
    const dialog = document.querySelector<HTMLDialogElement>('.ui-dialog')!
    dialog.dispatchEvent(new Event('cancel', { cancelable: true }))
    await expect(cancelled).resolves.toBe(false)
  })

  it('restores an explicitly supplied prompt focus target', async () => {
    const row = document.createElement('div')
    row.tabIndex = 0
    const detachedMenuItem = document.createElement('button')
    document.body.append(row, detachedMenuItem)
    detachedMenuItem.focus()

    const cancelled = promptDialog('Device name', 'Phone', row)
    await flushFocus()
    detachedMenuItem.remove()
    document.querySelector<HTMLButtonElement>('.ui-dialog__footer .ui-button')!.click()

    await expect(cancelled).resolves.toBeNull()
    expect(document.activeElement).toBe(row)
  })

  it('resolves prompt save, Enter, and cancellation', async () => {
    const saved = promptDialog('Device name', 'Phone')
    const input = document.querySelector<HTMLInputElement>('.ui-input')!
    input.value = 'Tablet'
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    await expect(saved).resolves.toBe('Tablet')

    const cancelled = promptDialog('Device name', 'Phone')
    document.querySelector<HTMLButtonElement>('.ui-dialog__footer .ui-button')!.click()
    await expect(cancelled).resolves.toBeNull()
  })
})
