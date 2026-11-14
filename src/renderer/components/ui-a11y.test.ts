// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PacketMetadata } from '../../main/types/proxy'
import { i18n } from '../i18n'
import { confirmDialog } from '../ui/dialog'
import { formatA11yViolations, runA11y } from '../test/a11y'
import { renderJsonTree } from './json-tree'
import { PacketDetail } from './packet-detail'
import { ImagePreviewDialog } from './image-preview-dialog'
import { MediaPreviewDialog } from './media-preview-dialog'
import { PacketList } from './packet-list'

function packet(overrides: Partial<PacketMetadata> = {}): PacketMetadata {
  return {
    id: 'a11y-packet',
    timestamp: 1000,
    method: 'GET',
    url: 'https://example.com/api?query=value',
    statusCode: 200,
    requestHeaders: { accept: 'application/json' },
    responseHeaders: { 'content-type': 'application/json' },
    responseBodySize: 2,
    duration: 20,
    ...overrides
  }
}

async function expectAccessible(root: Element | Document): Promise<void> {
  const results = await runA11y(root)
  expect(results.violations, formatA11yViolations(results)).toEqual([])
}

describe('Renderer component accessibility', () => {
  beforeEach(async () => {
    document.body.replaceChildren()
    localStorage.clear()
    await i18n.loadLocale('en')
    vi.stubGlobal(
      'ResizeObserver',
      class ResizeObserver {
        observe(): void {
          return undefined
        }
        disconnect(): void {
          return undefined
        }
      }
    )
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      callback(0)
      return 1
    })
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:a11y-media')
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn()
    })
    window.api = {
      bodyProcessor: {
        process: vi.fn().mockResolvedValue({
          success: true,
          data: { applied: false, revision: 0 }
        })
      },
      proxy: {
        getPacketBody: vi.fn().mockResolvedValue({
          success: true,
          data: { responseBody: '{}', responseBodyEncoding: 'utf8' }
        }),
        getWsFrames: vi.fn().mockResolvedValue({ success: true, data: [] }),
        onWsFrame: vi.fn(() => vi.fn()),
        onWsClose: vi.fn(() => vi.fn())
      }
    } as never
  })

  it('passes axe for the JSON tree', async () => {
    const tree = renderJsonTree({ nested: { enabled: true }, items: [1, 2] })
    document.body.appendChild(tree)

    await expectAccessible(tree)
  })

  it('passes axe for the request grid', async () => {
    const list = new PacketList()
    document.body.appendChild(list.getElement())
    list.setPackets([packet()])

    await expectAccessible(list.getElement())
    list.destroy()
  })

  it('passes axe for an image response preview', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: { responseBody: 'iVBORw==', responseBodyEncoding: 'base64' }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        url: 'https://example.com/image.png',
        responseHeaders: { 'content-type': 'image/png' },
        responseBodySize: 4,
        responseBodyEncoding: 'base64'
      })
    )
    document.body.appendChild(detail.getElement())
    Array.from(detail.getElement().querySelectorAll<HTMLButtonElement>('[role="tab"]'))
      .find((tab) => tab.textContent === 'Preview')!
      .click()
    await vi.waitFor(() => expect(detail.getElement().querySelector('img')).not.toBeNull())

    await expectAccessible(detail.getElement())
    detail.destroy()
  })

  it('passes axe for the image overview dialog', async () => {
    const preview = new ImagePreviewDialog({
      packets: [
        packet({
          id: 'preview-image',
          url: 'https://example.com/image.png',
          responseHeaders: { 'content-type': 'image/png' },
          responseBodySize: 4,
          responseBodyEncoding: 'base64'
        })
      ],
      loadBodies: vi.fn().mockResolvedValue({
        responseBody: 'iVBORw==',
        responseBodyEncoding: 'base64'
      }),
      onLocate: vi.fn(),
      onClose: vi.fn()
    })
    preview.show()
    await vi.waitFor(() =>
      expect(document.querySelector('.image-preview-card__image')).not.toBeNull()
    )

    await expectAccessible(document.querySelector<HTMLDialogElement>('.image-preview-dialog')!)
    preview.close()
  })

  it('passes axe for the media overview and single-player dialog', async () => {
    const preview = new MediaPreviewDialog({
      packets: [
        packet({
          id: 'preview-media',
          url: 'https://example.com/audio.mp3',
          responseHeaders: { 'content-type': 'audio/mpeg' },
          responseBodySize: 4,
          responseBodyEncoding: 'base64'
        })
      ],
      loadBodies: vi.fn().mockResolvedValue({
        responseBody: 'AQID',
        responseBodyEncoding: 'base64'
      }),
      onLocate: vi.fn(),
      onClose: vi.fn()
    })
    preview.show()

    const dialog = document.querySelector<HTMLDialogElement>('.media-preview-dialog')!
    await expectAccessible(dialog)
    dialog.querySelector<HTMLButtonElement>('.media-gallery-card')!.click()
    await vi.waitFor(() => expect(dialog.querySelector('audio')).not.toBeNull())
    await expectAccessible(dialog)
    preview.close()
  })

  it('passes axe for request details and shared dialogs', async () => {
    const detail = new PacketDetail()
    detail.setPacket(packet())
    document.body.appendChild(detail.getElement())
    await expectAccessible(detail.getElement())

    const pending = confirmDialog('Delete all captured requests?')
    const dialog = document.querySelector<HTMLDialogElement>('.ui-dialog')!
    await expectAccessible(dialog)
    dialog.querySelector<HTMLButtonElement>('.ui-button--danger')!.click()
    await pending
    detail.destroy()
  })
})
