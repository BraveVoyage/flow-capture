import { describe, expect, it, vi } from 'vitest'
import type { AppMenuCommand } from '../../main/types/app-menu'
import { handleAppMenuCommand, type AppMenuActions } from './app-menu'

describe('handleAppMenuCommand', () => {
  it.each<[AppMenuCommand, keyof AppMenuActions]>([
    ['toggle-capture', 'toggleCapture'],
    ['clear-requests', 'clearRequests'],
    ['open-certificate', 'openCertificate'],
    ['open-settings', 'openSettings'],
    ['open-captures-folder', 'openCapturesFolder'],
    ['focus-url-filter', 'focusUrlFilter'],
    ['reset-filters', 'resetFilters']
  ])('maps %s to %s', (command, expectedAction) => {
    const actions: AppMenuActions = {
      toggleCapture: vi.fn(),
      clearRequests: vi.fn(),
      openCertificate: vi.fn(),
      openSettings: vi.fn(),
      openCapturesFolder: vi.fn(),
      focusUrlFilter: vi.fn(),
      resetFilters: vi.fn()
    }

    handleAppMenuCommand(command, actions)

    expect(actions[expectedAction]).toHaveBeenCalledTimes(1)
    expect(
      Object.entries(actions)
        .filter(([name]) => name !== expectedAction)
        .every(([, action]) => !vi.mocked(action).mock.calls.length)
    ).toBe(true)
  })
})
