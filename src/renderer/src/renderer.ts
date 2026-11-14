/**
 * Flow Capture Renderer Entry Point
 * Initializes the application UI and connects to main process via IPC
 */

import '../styles/index.css'
import { AppHeader } from '../components/app-header'
import { PacketList, type PacketStats } from '../components/packet-list'
import { PacketDetail } from '../components/packet-detail'
import { FilterBar } from '../components/filter-bar'
import { ImagePreviewDialog } from '../components/image-preview-dialog'
import { MediaPreviewDialog } from '../components/media-preview-dialog'
import { SettingsPanel } from '../components/settings-panel'
import { CertWizard } from '../components/cert-wizard'
import { SendRequestDialog } from '../components/send-request-dialog'
import { NoticeCenter } from '../ui/notice-center'
import { confirmDialog } from '../ui/dialog'
import { i18n } from '../i18n'
import { formatBytes, formatDuration } from './http-utils'
import { DetailFocusManager } from './detail-focus'
import { handleAppMenuCommand } from './app-menu'
import { getCaptureRoutingNotice } from './capture-routing-notice'
import { createCoalescedTask } from './coalesced-task'
import { PacketBatchEvent, PacketFilter, PacketMetadata, ProxyStatus } from '../../main/types/proxy'

async function init(): Promise<void> {
  // Load English translations only
  await i18n.loadLocale('en')

  const app = document.getElementById('app')!
  app.replaceChildren()
  const notices = new NoticeCenter()

  // Create header
  const header = new AppHeader()
  // Language selector and theme toggle removed - English and light theme only
  app.appendChild(header.getElement())

  // Load and display LAN IP address
  void header.loadLanIp()

  // Create filter bar. URL/method/status filtering is performed in the main
  // process; view mode, grouping and type filtering are applied client-side by
  // the packet list.
  let currentFilter: PacketFilter = {}
  let openImagePreview = (): void => {}
  let openMediaPreview = (): void => {}
  const filterBar = new FilterBar(
    (filter: PacketFilter) => {
      currentFilter = filter
      void applyFilter(filter)
    },
    {
      onGroupByChange: (mode) => packetList.setGroupBy(mode),
      onViewModeChange: (mode) => packetList.setViewMode(mode),
      onTypeChange: (type) => packetList.setTypeFilter(type),
      onPreviewImages: () => openImagePreview(),
      onPreviewMedia: () => openMediaPreview()
    }
  )
  app.appendChild(filterBar.getElement())

  // Create main content area (packet list + detail). Like Chrome's Network
  // panel, the detail pane is hidden until a request is selected; the list
  // takes the full width until then.
  const mainContent = document.createElement('main')
  mainContent.className = 'main-content'
  mainContent.dataset.detailView = 'closed'

  // Create packet list container
  const listContainer = document.createElement('div')
  listContainer.className = 'packet-list-container'

  const packetList = new PacketList()
  listContainer.appendChild(packetList.getElement())
  mainContent.appendChild(listContainer)

  // Create packet detail component
  const packetDetail = new PacketDetail()
  const detailContainer = document.createElement('div')
  detailContainer.className = 'packet-detail'
  detailContainer.appendChild(packetDetail.getElement())
  mainContent.appendChild(detailContainer)

  app.appendChild(mainContent)

  // Bottom summary bar (Chrome's "N requests · X transferred · Finish Y").
  const summaryBar = document.createElement('footer')
  summaryBar.className = 'summary-bar'
  summaryBar.setAttribute('aria-live', 'polite')
  app.appendChild(summaryBar)

  let imagePreviewDialog: ImagePreviewDialog | null = null
  let mediaPreviewDialog: MediaPreviewDialog | null = null
  const updateSummary = (stats: PacketStats): void => {
    summaryBar.textContent = i18n.t(
      stats.count === stats.totalCount ? 'summary.line' : 'summary.filteredLine',
      {
        count: String(stats.count),
        total: String(stats.totalCount),
        size: formatBytes(stats.totalBytes),
        time: formatDuration(stats.totalTime)
      }
    )
    const visiblePackets = packetList.getVisiblePackets()
    imagePreviewDialog?.updatePackets(visiblePackets)
    mediaPreviewDialog?.updatePackets(visiblePackets)
  }
  packetList.onStatsChange(updateSummary)
  updateSummary({ count: 0, totalCount: 0, totalBytes: 0, totalTime: 0 })

  // Global overlays are shared by toolbar controls and native menu commands.
  // Keep each modal single-instance so repeated shortcuts cannot stack dialogs.
  let latestProxyStatus: ProxyStatus | null = null
  const applyProxyStatus = (status: ProxyStatus): void => {
    latestProxyStatus = status
    header.setPort(status.port)
    header.setRunning(status.isRunning)
    header.setLocalHttpsIntercept(status.localHttpsIntercept)
    header.setLanHttpsIntercept(status.lanHttpsIntercept)
    header.setLocalCapture(status.captureLocalTraffic)
    header.setLanAccess(status.allowLanAccess)
  }

  const showCaptureRoutingNotice = (status: ProxyStatus): void => {
    const notice = getCaptureRoutingNotice(status)
    if (notice) notices.show(notice.message, notice.kind)
  }

  let certWizard: CertWizard | null = null
  const openCertificateSetup = (): void => {
    if (certWizard) return
    certWizard = new CertWizard(() => {
      certWizard = null
    }, latestProxyStatus ?? undefined)
  }

  let settingsPanel: SettingsPanel | null = null
  const openSettings = (): void => {
    if (settingsPanel) return
    settingsPanel = new SettingsPanel(
      () => {
        settingsPanel = null
      },
      () => packetDetail.refreshBodyProcessing(),
      (message, isError) => notices.show(message, isError ? 'error' : 'info')
    )
  }

  let sendRequestDialog: SendRequestDialog | null = null
  const openSendRequest = (): void => {
    if (sendRequestDialog) return
    sendRequestDialog = new SendRequestDialog({
      onClose: () => {
        sendRequestDialog = null
      },
      onSent: (message) => notices.show(message, 'info')
    })
    sendRequestDialog.show()
  }

  const openCapturesFolder = async (): Promise<void> => {
    try {
      const result = await window.api.logs.reveal()
      if (!result.success) notices.show(`Failed to open captures folder: ${result.error}`, 'error')
    } catch (error) {
      console.error('Failed to open captures folder:', error)
      notices.show('Failed to open captures folder', 'error')
    }
  }

  // Setup event handlers
  header.onStart(async () => {
    try {
      const port = header.getPort()
      const result = await window.api.proxy.start(port)
      if (result.success) {
        const status = await window.api.proxy.getStatus()
        if (status.success) {
          applyProxyStatus(status.data)
          showCaptureRoutingNotice(status.data)
        }
        if (import.meta.env.DEV) console.log(`Proxy started on port ${port}`)
      } else {
        notices.show(`Failed to start proxy: ${result.error}`, 'error')
      }
    } catch (error) {
      console.error('Error starting proxy:', error)
      notices.show('Failed to start proxy', 'error')
    }
  })

  header.onStop(async () => {
    try {
      const result = await window.api.proxy.stop()
      if (result.success) {
        const status = await window.api.proxy.getStatus()
        if (status.success) applyProxyStatus(status.data)
        if (import.meta.env.DEV) console.log('Proxy stopped')
      } else {
        notices.show(`Failed to stop proxy: ${result.error}`, 'error')
      }
    } catch (error) {
      console.error('Error stopping proxy:', error)
      notices.show('Failed to stop proxy', 'error')
    }
  })

  header.onLocalCaptureChange(async (enabled: boolean) => {
    try {
      const result = await window.api.proxy.setLocalCapture(enabled)
      if (!result.success) {
        notices.show(`Failed to update local capture: ${result.error}`, 'error')
        header.setLocalCapture(!enabled)
        return
      }
      const status = await window.api.proxy.getStatus()
      if (status.success) {
        applyProxyStatus(status.data)
        showCaptureRoutingNotice(status.data)
      }
    } catch (error) {
      console.error('Error updating local capture:', error)
      notices.show('Failed to update local capture', 'error')
      header.setLocalCapture(!enabled)
    }
  })

  header.onLocalHttpsInterceptChange(async (enabled: boolean) => {
    try {
      const result = await window.api.proxy.setLocalHttpsIntercept(enabled)
      if (!result.success) {
        notices.show(`Failed to set local HTTPS/WSS interception: ${result.error}`, 'error')
        header.setLocalHttpsIntercept(!enabled)
      }
    } catch (error) {
      console.error('Error setting local HTTPS/WSS interception:', error)
      notices.show('Failed to set local HTTPS/WSS interception', 'error')
      header.setLocalHttpsIntercept(!enabled)
    }
  })

  header.onLanHttpsInterceptChange(async (enabled: boolean) => {
    try {
      const result = await window.api.proxy.setLanHttpsIntercept(enabled)
      if (!result.success) {
        notices.show(`Failed to set LAN HTTPS/WSS interception: ${result.error}`, 'error')
        header.setLanHttpsIntercept(!enabled)
      }
    } catch (error) {
      console.error('Error setting LAN HTTPS/WSS interception:', error)
      notices.show('Failed to set LAN HTTPS/WSS interception', 'error')
      header.setLanHttpsIntercept(!enabled)
    }
  })

  // LAN access toggle handler. A running proxy is restarted in the main process
  // to apply the new bind address immediately, so re-sync the UI from the
  // authoritative status afterwards: a failed restart leaves the proxy stopped,
  // and the persisted toggle is the source of truth either way.
  header.onLanAccessChange(async (enabled: boolean) => {
    if (
      enabled &&
      !(await confirmDialog(
        'LAN Access exposes an unauthenticated proxy and HTTPS/WSS interception capability to devices that can reach this computer. Enable it only on a trusted network.',
        'Enable LAN Access?'
      ))
    ) {
      header.setLanAccess(false)
      return
    }
    try {
      const result = await window.api.proxy.setLanAccess(enabled)
      if (!result.success) {
        notices.show(`Failed to set LAN access: ${result.error}`, 'error')
      }
      const status = await window.api.proxy.getStatus()
      if (status.success && status.data) {
        applyProxyStatus(status.data)
        showCaptureRoutingNotice(status.data)
      } else if (!result.success) {
        header.setLanAccess(!enabled) // Status unavailable; revert optimistic toggle
      }
    } catch (error) {
      console.error('Error setting LAN access:', error)
      notices.show('Failed to set LAN access', 'error')
      header.setLanAccess(!enabled) // Revert UI state
    }
  })

  // Open/close the detail pane. On compact layouts the detail replaces the
  // request list, so move focus into the visible pane and restore it on close.
  const detailFocus = new DetailFocusManager(
    window.matchMedia('(max-width: 1099px)'),
    listContainer,
    packetDetail.getElement()
  )
  const openDetail = (packet: PacketMetadata): void => {
    const shouldMoveFocus = detailFocus.captureBeforeOpen()
    packetDetail.setPacket(packet)
    mainContent.dataset.detailView = 'open'
    if (shouldMoveFocus) detailFocus.focusDetail()
  }
  const closeDetail = (): void => {
    if (mainContent.dataset.detailView !== 'open') return
    mainContent.dataset.detailView = 'closed'
    packetDetail.setPacket(null)
    packetList.clearSelection()
    detailFocus.restoreAfterClose()
  }
  packetDetail.onClose(closeDetail)

  openImagePreview = (): void => {
    if (imagePreviewDialog) return
    imagePreviewDialog = new ImagePreviewDialog({
      packets: packetList.getVisiblePackets(),
      loadBodies: async (packetId) => {
        const result = await window.api.proxy.getPacketBody(packetId)
        if (!result.success) throw new Error(result.error)
        return result.data
      },
      onLocate: (packetId) => {
        packetList.revealPacketById(packetId)
      },
      onClose: () => {
        imagePreviewDialog = null
      }
    })
    imagePreviewDialog.show()
  }

  openMediaPreview = (): void => {
    if (mediaPreviewDialog) return
    mediaPreviewDialog = new MediaPreviewDialog({
      packets: packetList.getVisiblePackets(),
      loadBodies: async (packetId) => {
        const result = await window.api.proxy.getPacketBody(packetId)
        if (!result.success) throw new Error(result.error)
        return result.data
      },
      onLocate: (packetId) => {
        packetList.revealPacketById(packetId)
      },
      onClose: () => {
        mediaPreviewDialog = null
      }
    })
    mediaPreviewDialog.show()
  }

  let currentCaptureGeneration = 0
  let restoringPackets = true
  const pendingPacketEvents: PacketBatchEvent[] = []

  header.onOpenCertificateSetup(openCertificateSetup)
  header.onOpenSettings(openSettings)
  header.onSendRequest(openSendRequest)

  // Clear all requests through the authoritative main-process store first, then
  // update the renderer generation so delayed packet batches cannot repopulate it.
  header.onClearAll(async () => {
    try {
      const result = await window.api.proxy.clear()
      if (result.success) {
        currentCaptureGeneration = result.data.generation
        packetList.clear()
        closeDetail()
      } else {
        console.error('Failed to clear packets:', result.error)
      }
    } catch (error) {
      console.error(
        'Error clearing packets:',
        error instanceof Error ? error.message : String(error)
      )
    }
  })

  const unsubscribeAppMenu = window.api.appMenu.onCommand((command) => {
    handleAppMenuCommand(command, {
      toggleCapture: () => header.toggleCapture(),
      clearRequests: () => header.requestClearAll(),
      openCertificate: openCertificateSetup,
      openSettings,
      openCapturesFolder: () => void openCapturesFolder(),
      focusUrlFilter: () => filterBar.focusUrlFilter(),
      resetFilters: () => filterBar.resetFilters()
    })
  })

  const applyPacketEvent = async (event: PacketBatchEvent): Promise<void> => {
    if (event.generation < currentCaptureGeneration) return
    if (event.generation > currentCaptureGeneration) {
      currentCaptureGeneration = event.generation
      packetList.clear()
      closeDetail()
    }
    packetDetail.handlePacketsAdded(event.packets)
    if (hasServerFilter(currentFilter)) {
      await applyFilter(currentFilter)
    } else {
      packetList.addPackets(event.packets)
    }
  }

  // Monotonic generation for filter re-fetches, kept as a defensive guard
  // against stale responses being applied out of order. applyFilter itself is
  // serialized through a coalescing runner: while a getPackets request is in
  // flight, further calls (e.g. one per NEW_PACKET batch when a server-side
  // filter is active) only record the latest filter and trigger a single rerun
  // once the in-flight request settles, instead of paying a full snapshot IPC
  // plus list rebuild per batch.
  let filterGeneration = 0

  // Query the main process for a filtered packet set and replace the list.
  const applyFilter = createCoalescedTask(async (filter: PacketFilter): Promise<void> => {
    const generation = ++filterGeneration
    try {
      const result = await window.api.proxy.getPackets(hasServerFilter(filter) ? filter : undefined)
      // A newer applyFilter superseded this one while the IPC was in flight.
      if (generation !== filterGeneration) return
      if (result.success) {
        if (result.data.generation < currentCaptureGeneration) return
        currentCaptureGeneration = result.data.generation
        packetList.setPackets(result.data.packets)
      }
    } catch (error) {
      console.error('Error applying filter:', error)
    }
  })

  // Listen before loading the initial snapshot. Events received while the
  // snapshot is in flight are merged by id afterwards instead of being lost.
  const unsubscribePackets = window.api.proxy.onPacket((event) => {
    if (restoringPackets) {
      pendingPacketEvents.push(event)
      return
    }
    void applyPacketEvent(event)
  })

  // Reflect a WebSocket connection's final duration in the list when it closes;
  // until then its row shows a live marker rather than "0 ms".
  const unsubscribeWsClose = window.api.proxy.onWsClose((data) => {
    packetList.applyWsClose(data.packetId, data.duration, data.closeCode, data.closeReason)
  })

  // Keep the UI in sync when the proxy stops unexpectedly (e.g. native crash
  // or port conflict) so the header does not stay on "Running" indefinitely.
  const unsubscribeCaptureHealth = window.api.proxy.onCaptureHealth((health) => {
    header.setCaptureHealth(health)
  })

  const unsubscribeStatusChange = window.api.proxy.onStatusChange((status) => {
    applyProxyStatus(status)
  })

  // Restore state after a renderer reload (e.g. Vite HMR / full reload in dev):
  // the proxy lives in the main process and keeps running across reloads, so the
  // freshly-initialized UI must reflect the real status instead of its defaults.
  // Done after the onPacket listener is registered so packets arriving mid-restore
  // are not dropped.
  try {
    const status = await window.api.proxy.getStatus()
    if (status.success && status.data) {
      applyProxyStatus(status.data)
      showCaptureRoutingNotice(status.data)
      // Re-populate the list with packets captured before the reload.
      if (status.data.isRunning) {
        await applyFilter(currentFilter)
      }
    }
  } catch (error) {
    console.error('Failed to restore proxy status:', error)
  } finally {
    restoringPackets = false
    for (const event of pendingPacketEvents) await applyPacketEvent(event)
    pendingPacketEvents.length = 0
  }

  // Tear down listeners and DOM observers when the page is being unloaded, so a
  // reload does not leak the IPC listener or the PacketList's ResizeObserver.
  window.addEventListener('pagehide', () => {
    unsubscribePackets()
    unsubscribeWsClose()
    unsubscribeCaptureHealth()
    unsubscribeStatusChange()
    unsubscribeAppMenu()
    imagePreviewDialog?.close()
    mediaPreviewDialog?.close()
    packetList.destroy()
    packetDetail.destroy()
    notices.destroy()
  })

  // Handle packet selection
  packetList.onSelect((packet: PacketMetadata) => {
    openDetail(packet)
  })

  // Esc closes the detail pane (Chrome Network behaviour).
  document.addEventListener('keydown', (e: KeyboardEvent) => {
    if (e.key === 'Escape') closeDetail()
  })

  // Handle packet deletion - reset detail if deleted packet was selected
  packetList.onDelete((_deletedPacketId: string, wasSelected: boolean) => {
    if (wasSelected) {
      closeDetail()
    }
  })

  // "Focus on this domain" from the packet list: push the domain into the URL
  // filter (FilterBar applies it server-side via its public API).
  packetList.onFocusDomain((domain) => filterBar.setUrlFilter(domain))
}

// Initialize the app
init()

/** Whether a server-side (url/method/status) filter is in effect. */
function hasServerFilter(filter: PacketFilter): boolean {
  return Object.values(filter).some((v) => v !== undefined && v !== '')
}
