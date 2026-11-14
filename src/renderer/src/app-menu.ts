import type { AppMenuCommand } from '../../main/types/app-menu'

export interface AppMenuActions {
  toggleCapture(): void
  clearRequests(): void
  openCertificate(): void
  openSettings(): void
  openCapturesFolder(): void
  focusUrlFilter(): void
  resetFilters(): void
}

/** Map a trusted native-menu command onto the renderer's existing UI actions. */
export function handleAppMenuCommand(command: AppMenuCommand, actions: AppMenuActions): void {
  switch (command) {
    case 'toggle-capture':
      actions.toggleCapture()
      break
    case 'clear-requests':
      actions.clearRequests()
      break
    case 'open-certificate':
      actions.openCertificate()
      break
    case 'open-settings':
      actions.openSettings()
      break
    case 'open-captures-folder':
      actions.openCapturesFolder()
      break
    case 'focus-url-filter':
      actions.focusUrlFilter()
      break
    case 'reset-filters':
      actions.resetFilters()
      break
  }
}
