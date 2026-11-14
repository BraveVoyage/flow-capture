// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import { PacketMetadata, WebSocketFrame } from '../../main/types/proxy'
import { i18n } from '../i18n'
import { PacketDetail } from './packet-detail'

function packet(overrides: Partial<PacketMetadata> = {}): PacketMetadata {
  return {
    id: 'binary',
    timestamp: 1000,
    method: 'POST',
    url: 'https://example.com/upload',
    statusCode: 200,
    requestHeaders: { 'content-type': 'application/octet-stream' },
    responseHeaders: { 'content-type': 'application/octet-stream' },
    requestBodySize: 2048,
    responseBodySize: 4096,
    requestBodyEncoding: 'binary',
    responseBodyEncoding: 'binary',
    duration: 20,
    ...overrides
  }
}

function frame(overrides: Partial<WebSocketFrame> = {}): WebSocketFrame {
  return {
    id: 'frame-1',
    timestamp: 1000,
    opcode: 'text',
    isFromClient: true,
    payload: '{"hello":"world"}',
    payloadSize: 17,
    isFinal: true,
    ...overrides
  }
}

function findTab(detail: PacketDetail, label: string): HTMLButtonElement {
  const button = Array.from(
    detail.getElement().querySelectorAll<HTMLButtonElement>('[role="tab"]')
  ).find((candidate) => candidate.textContent === label)
  expect(button).toBeDefined()
  return button!
}

function clickTab(detail: PacketDetail, label: string): void {
  findTab(detail, label).click()
}

describe('PacketDetail', () => {
  beforeEach(async () => {
    document.body.replaceChildren()
    await i18n.loadLocale('en')
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => 'blob:media-preview')
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn()
    })
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockResolvedValue(undefined) }
    })
    window.api = {
      bodyProcessor: {
        process: vi.fn().mockResolvedValue({
          success: true,
          data: { matched: false, applied: false, revision: 0 }
        })
      },
      proxy: {
        getPacketBody: vi.fn().mockResolvedValue({
          success: true,
          data: {
            requestBodyEncoding: 'binary',
            responseBodyEncoding: 'binary'
          }
        }),
        getWsFrames: vi.fn().mockResolvedValue({ success: true, data: [] }),
        onWsFrame: vi.fn(() => vi.fn()),
        onWsClose: vi.fn(() => vi.fn())
      }
    } as never
  })

  it('shows explicit size-aware placeholders for omitted binary bodies', async () => {
    const detail = new PacketDetail()
    detail.setPacket(packet())
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Payload')
    await vi.waitFor(() => {
      expect(detail.getElement().textContent).toContain(
        'Binary body is not retained for display (2.0 kB).'
      )
    })

    clickTab(detail, 'Preview')
    expect(detail.getElement().textContent).toContain(
      'Binary body is not retained for display (4.0 kB).'
    )

    clickTab(detail, 'Response')
    expect(detail.getElement().querySelector('.empty-body')?.textContent).toBe(
      'Binary body is not retained for display (4.0 kB).'
    )

    detail.destroy()
  })

  it('renders a complete image response and toggles its sizing mode', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: { responseBody: 'iVBORw==', responseBodyEncoding: 'base64' }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        method: 'GET',
        url: 'https://example.com/image.png',
        responseHeaders: { 'content-type': 'application/octet-stream' },
        responseBodySize: 4,
        responseBodyEncoding: 'base64'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Preview')
    await vi.waitFor(() => expect(detail.getElement().querySelector('img')).not.toBeNull())

    const image = detail.getElement().querySelector<HTMLImageElement>('.media-preview-image')!
    const toggle = detail.getElement().querySelector<HTMLButtonElement>('.media-size-toggle')!
    expect(image.src).toBe('blob:media-preview')
    expect(image.alt).toBe('Captured image response preview')
    expect(URL.createObjectURL).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'image/png', size: 4 })
    )

    Object.defineProperties(image, { naturalWidth: { value: 320 }, naturalHeight: { value: 180 } })
    image.dispatchEvent(new Event('load'))
    expect(detail.getElement().querySelector('.media-preview-meta')?.textContent).toContain(
      '320 × 180'
    )

    toggle.click()
    expect(toggle.getAttribute('aria-pressed')).toBe('true')
    expect(toggle.textContent).toBe('Fit to panel')
    expect(image.classList.contains('media-preview-image--natural')).toBe(true)

    detail.destroy()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:media-preview')
  })

  it.each([
    ['audio', 'audio/mpeg', 'https://example.com/track.mp3'],
    ['video', 'video/mp4', 'https://example.com/clip.mp4']
  ] as const)(
    'renders complete %s responses with native controls',
    async (tag, contentType, url) => {
      vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
        success: true,
        data: { responseBody: 'AAEC', responseBodyEncoding: 'base64' }
      })
      const detail = new PacketDetail()
      detail.setPacket(
        packet({
          method: 'GET',
          url,
          responseHeaders: { 'content-type': contentType },
          responseBodySize: 3,
          responseBodyEncoding: 'base64'
        })
      )
      document.body.appendChild(detail.getElement())

      clickTab(detail, 'Preview')
      await vi.waitFor(() => expect(detail.getElement().querySelector(tag)).not.toBeNull())

      const element = detail.getElement().querySelector<HTMLMediaElement>(tag)!
      expect(element.controls).toBe(true)
      expect(element.autoplay).toBe(false)
      expect(element.preload).toBe('metadata')
      expect(element.src).toBe('blob:media-preview')
      expect(element.getAttribute('aria-label')).toBe(`Captured ${tag} response preview`)

      detail.destroy()
    }
  )

  it.each([
    ['audio', 'audio/x-wav', 'https://example.com/voice.wav', 'bytes 0-2/5'],
    ['video', 'video/mp4', 'https://example.com/clip.mp4', 'bytes 2-4/5']
  ] as const)(
    'previews a complete %s reconstructed from range responses',
    async (tag, contentType, url, contentRange) => {
      vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
        success: true,
        data: {
          responseBody: 'AAEC',
          responseBodyEncoding: 'base64',
          mediaPreview: {
            status: 'complete',
            body: 'AAECAwQ=',
            totalSize: 5,
            capturedSize: 5,
            segmentCount: 4
          }
        }
      })
      const detail = new PacketDetail()
      detail.setPacket(
        packet({
          method: 'GET',
          url,
          statusCode: 206,
          responseHeaders: {
            'content-type': contentType,
            'content-range': contentRange
          },
          responseBodySize: 3,
          responseBodyEncoding: 'base64'
        })
      )
      document.body.appendChild(detail.getElement())

      clickTab(detail, 'Preview')
      await vi.waitFor(() => expect(detail.getElement().querySelector(tag)).not.toBeNull())

      const element = detail.getElement().querySelector<HTMLMediaElement>(tag)!
      expect(element.src).toBe('blob:media-preview')
      expect(detail.getElement().querySelector('.media-preview-meta')?.textContent).toContain(
        'Reconstructed from 4 range responses'
      )
      expect(URL.createObjectURL).toHaveBeenCalledWith(
        expect.objectContaining({ type: contentType, size: 5 })
      )

      Object.defineProperty(element, 'duration', { configurable: true, value: 12 })
      element.dispatchEvent(new Event('loadedmetadata'))
      expect(detail.getElement().querySelector('.media-preview-meta')?.textContent).toContain(
        'Reconstructed from 4 range responses'
      )

      detail.destroy()
    }
  )

  it('previews a cached 304 media response from reconstructed sibling ranges', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: {
        responseBodyEncoding: 'base64',
        mediaPreview: {
          status: 'complete',
          body: 'AAECAwQ=',
          totalSize: 5,
          capturedSize: 5,
          segmentCount: 3
        }
      }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        method: 'GET',
        url: 'https://example.com/voice.wav',
        statusCode: 304,
        responseHeaders: {
          'content-type': 'audio/x-wav',
          etag: '"same-entity"'
        },
        responseBodySize: 0,
        responseBodyEncoding: 'base64'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Preview')
    await vi.waitFor(() => expect(detail.getElement().querySelector('audio')).not.toBeNull())

    expect(detail.getElement().textContent).toContain('Reconstructed from 3 range responses')
    expect(URL.createObjectURL).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'audio/x-wav', size: 5 })
    )

    detail.destroy()
  })

  it('does not expose an incomplete set of media ranges as a playable file', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: {
        responseBody: 'AAEC',
        responseBodyEncoding: 'base64',
        mediaPreview: {
          status: 'incomplete',
          totalSize: 100,
          capturedSize: 47,
          segmentCount: 3
        }
      }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        method: 'GET',
        url: 'https://example.com/voice.wav',
        statusCode: 206,
        responseHeaders: {
          'content-type': 'audio/x-wav',
          'content-range': 'bytes 0-46/100'
        },
        responseBodySize: 47,
        responseBodyEncoding: 'base64'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Preview')
    await vi.waitFor(() => {
      expect(detail.getElement().textContent).toContain(
        'Captured media ranges are incomplete (47 B of 100 B across 3 responses).'
      )
    })
    expect(detail.getElement().querySelector('audio')).toBeNull()
    expect(URL.createObjectURL).not.toHaveBeenCalled()

    detail.destroy()
  })

  it('refreshes an incomplete media reconstruction when another range arrives', async () => {
    vi.mocked(window.api.proxy.getPacketBody)
      .mockResolvedValueOnce({
        success: true,
        data: {
          responseBody: 'AAEC',
          responseBodyEncoding: 'base64',
          mediaPreview: {
            status: 'incomplete',
            totalSize: 5,
            capturedSize: 3,
            segmentCount: 1
          }
        }
      })
      .mockResolvedValueOnce({
        success: true,
        data: {
          responseBody: 'AAEC',
          responseBodyEncoding: 'base64',
          mediaPreview: {
            status: 'complete',
            body: 'AAECAwQ=',
            totalSize: 5,
            capturedSize: 5,
            segmentCount: 2
          }
        }
      })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        method: 'GET',
        url: 'https://example.com/voice.wav',
        statusCode: 206,
        responseHeaders: {
          'content-type': 'audio/x-wav',
          'content-range': 'bytes 0-2/5'
        },
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Preview')
    await vi.waitFor(() => {
      expect(detail.getElement().textContent).toContain('Captured media ranges are incomplete')
    })

    detail.handlePacketsAdded([
      packet({
        id: 'next-range',
        method: 'GET',
        url: 'https://example.com/voice.wav'
      })
    ])

    await vi.waitFor(() => expect(detail.getElement().querySelector('audio')).not.toBeNull())
    expect(window.api.proxy.getPacketBody).toHaveBeenCalledTimes(2)
    expect(detail.getElement().textContent).toContain('Reconstructed from 2 range responses')

    detail.destroy()
  })

  it('restarts an in-flight media reconstruction when another range arrives', async () => {
    let resolveFirst!: (value: Awaited<ReturnType<typeof window.api.proxy.getPacketBody>>) => void
    const firstRequest = new Promise<Awaited<ReturnType<typeof window.api.proxy.getPacketBody>>>(
      (resolve) => {
        resolveFirst = resolve
      }
    )
    vi.mocked(window.api.proxy.getPacketBody)
      .mockReturnValueOnce(firstRequest)
      .mockResolvedValueOnce({
        success: true,
        data: {
          responseBody: 'AAEC',
          responseBodyEncoding: 'base64',
          mediaPreview: {
            status: 'complete',
            body: 'AAECAwQ=',
            totalSize: 5,
            capturedSize: 5,
            segmentCount: 2
          }
        }
      })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        method: 'GET',
        url: 'https://example.com/voice.wav',
        statusCode: 206,
        responseHeaders: {
          'content-type': 'audio/x-wav',
          'content-range': 'bytes 0-2/5'
        },
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Preview')
    await vi.waitFor(() => expect(window.api.proxy.getPacketBody).toHaveBeenCalledTimes(1))

    detail.handlePacketsAdded([
      packet({
        id: 'next-range',
        method: 'GET',
        url: 'https://example.com/voice.wav'
      })
    ])

    await vi.waitFor(() => expect(window.api.proxy.getPacketBody).toHaveBeenCalledTimes(2))
    resolveFirst({
      success: true,
      data: {
        responseBody: 'AAEC',
        responseBodyEncoding: 'base64',
        mediaPreview: {
          status: 'incomplete',
          totalSize: 5,
          capturedSize: 3,
          segmentCount: 1
        }
      }
    })

    await vi.waitFor(() => expect(detail.getElement().querySelector('audio')).not.toBeNull())
    expect(detail.getElement().textContent).toContain('Reconstructed from 2 range responses')

    detail.destroy()
  })

  it('does not attempt to reconstruct a media entity above the preview limit', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: {
        responseBody: 'AAEC',
        responseBodyEncoding: 'base64',
        mediaPreview: {
          status: 'too-large',
          totalSize: 6 * 1024 * 1024,
          capturedSize: 0,
          segmentCount: 0
        }
      }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        method: 'GET',
        url: 'https://example.com/clip.mp4',
        statusCode: 206,
        responseHeaders: {
          'content-type': 'video/mp4',
          'content-range': `bytes 0-2/${6 * 1024 * 1024}`
        },
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Preview')
    await vi.waitFor(() => {
      expect(detail.getElement().textContent).toContain(
        'The complete media exceeds the current inline preview limit and large-media streaming is disabled (6.0 MB).'
      )
    })
    expect(detail.getElement().querySelector('video')).toBeNull()
    expect(URL.createObjectURL).not.toHaveBeenCalled()

    detail.destroy()
  })

  it('shows a decode error when reconstructed media cannot be decoded', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: {
        responseBody: 'AAEC',
        responseBodyEncoding: 'base64',
        mediaPreview: {
          status: 'complete',
          body: 'AAECAwQ=',
          totalSize: 5,
          capturedSize: 5,
          segmentCount: 2
        }
      }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        method: 'GET',
        url: 'https://example.com/clip.mp4',
        statusCode: 206,
        responseHeaders: {
          'content-type': 'video/mp4',
          'content-range': 'bytes 2-4/5'
        },
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Preview')
    await vi.waitFor(() => expect(detail.getElement().querySelector('video')).not.toBeNull())
    detail.getElement().querySelector('video')!.dispatchEvent(new Event('error'))

    expect(detail.getElement().querySelector('video')).toBeNull()
    expect(detail.getElement().textContent).toContain('Unable to decode this media (video/mp4).')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:media-preview')

    detail.destroy()
  })

  it('shows a dedicated placeholder for a truncated media body', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: {
        responseBody: 'AAEC',
        responseBodyEncoding: 'base64',
        responseBodyTruncated: true
      }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        method: 'GET',
        url: 'https://example.com/clip.mp4',
        responseHeaders: { 'content-type': 'video/mp4' },
        responseBodySize: 6 * 1024 * 1024,
        responseBodyEncoding: 'base64',
        responseBodyTruncated: true
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Preview')
    await vi.waitFor(() => {
      expect(detail.getElement().textContent).toContain(
        'Media body exceeds the current inline preview limit and was truncated'
      )
    })
    expect(URL.createObjectURL).not.toHaveBeenCalled()

    detail.destroy()
  })

  it('replaces a failed media element with an inert decode error', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: { responseBody: 'AAEC', responseBodyEncoding: 'base64' }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        method: 'GET',
        url: 'https://example.com/clip.mp4',
        responseHeaders: { 'content-type': 'video/mp4' },
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Preview')
    await vi.waitFor(() => expect(detail.getElement().querySelector('video')).not.toBeNull())
    detail.getElement().querySelector('video')!.dispatchEvent(new Event('error'))

    expect(detail.getElement().querySelector('video')).toBeNull()
    expect(detail.getElement().textContent).toContain('Unable to decode this media (video/mp4).')
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:media-preview')

    detail.destroy()
  })

  it('does not let a stale media error revoke the next packet preview URL', async () => {
    vi.mocked(URL.createObjectURL)
      .mockReturnValueOnce('blob:first-preview')
      .mockReturnValueOnce('blob:second-preview')
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: { responseBody: 'AAEC', responseBodyEncoding: 'base64' }
    })

    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        id: 'first-media',
        method: 'GET',
        url: 'https://example.com/first.png',
        responseHeaders: { 'content-type': 'image/png' },
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      })
    )
    document.body.appendChild(detail.getElement())
    clickTab(detail, 'Preview')
    await vi.waitFor(() => expect(detail.getElement().querySelector('img')).not.toBeNull())
    const staleImage = detail.getElement().querySelector('img')!

    detail.setPacket(
      packet({
        id: 'second-media',
        method: 'GET',
        url: 'https://example.com/second.mp4',
        responseHeaders: { 'content-type': 'video/mp4' },
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      })
    )
    clickTab(detail, 'Preview')
    await vi.waitFor(() => expect(detail.getElement().querySelector('video')).not.toBeNull())
    expect(detail.getElement().querySelector<HTMLVideoElement>('video')?.src).toBe(
      'blob:second-preview'
    )

    vi.mocked(URL.revokeObjectURL).mockClear()
    staleImage.dispatchEvent(new Event('error'))
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:first-preview')
    expect(URL.revokeObjectURL).not.toHaveBeenCalledWith('blob:second-preview')

    detail.destroy()
  })

  it('keeps base64 media out of the raw Response text view', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: { responseBody: 'AAEC', responseBodyEncoding: 'base64' }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        method: 'GET',
        url: 'https://example.com/track.mp3',
        responseHeaders: { 'content-type': 'audio/mpeg' },
        responseBodySize: 3,
        responseBodyEncoding: 'base64'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Response')
    await vi.waitFor(() => {
      expect(detail.getElement().textContent).toContain('Binary media is available in Preview')
    })
    expect(detail.getElement().textContent).not.toContain('AAEC')

    detail.destroy()
  })

  it('shows transformed text by default and toggles or copies the current view', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: { requestBody: 'raw body', requestBodyEncoding: 'utf8' }
    })
    vi.mocked(window.api.bodyProcessor.process).mockResolvedValue({
      success: true,
      data: { matched: true, applied: true, body: 'transformed body', revision: 2 }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        requestHeaders: { 'content-type': 'text/plain' },
        requestBodyEncoding: 'utf8'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Payload')
    await vi.waitFor(() => {
      expect(detail.getElement().querySelector('pre')?.textContent).toBe('transformed body')
    })

    const toggle = detail.getElement().querySelector<HTMLButtonElement>('.body-transform-toggle')!
    expect(toggle.textContent).toBe('Show raw')
    expect(toggle.getAttribute('aria-pressed')).toBe('true')

    detail.getElement().querySelector<HTMLButtonElement>('.copy-btn')!.click()
    expect(navigator.clipboard.writeText).toHaveBeenCalledWith('transformed body')

    toggle.click()
    expect(detail.getElement().querySelector('pre')?.textContent).toBe('raw body')
    expect(toggle.textContent).toBe('Show transformed')
    detail.getElement().querySelector<HTMLButtonElement>('.copy-btn')!.click()
    expect(navigator.clipboard.writeText).toHaveBeenLastCalledWith('raw body')

    detail.destroy()
  })

  it('falls back to raw text and reports processor failures', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: { responseBody: 'raw response', responseBodyEncoding: 'utf8' }
    })
    vi.mocked(window.api.bodyProcessor.process).mockResolvedValue({
      success: false,
      error: 'processor exploded',
      code: 'BODY_PROCESSOR_EXECUTION_FAILED'
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        responseHeaders: { 'content-type': 'text/plain' },
        responseBodyEncoding: 'utf8'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Response')
    await vi.waitFor(() => {
      expect(detail.getElement().querySelector('.body-transform-state')?.textContent).toBe(
        'Processor failed; showing raw body.'
      )
    })
    expect(detail.getElement().querySelector('pre')?.textContent).toBe('raw response')
    expect(detail.getElement().querySelector('.body-transform-state')?.getAttribute('title')).toBe(
      'processor exploded'
    )
    expect(detail.getElement().querySelector('.body-transform-toggle')).toBeNull()

    detail.destroy()
  })

  it('does not show a transform toggle when the processor returns undefined', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: { requestBody: 'unchanged', requestBodyEncoding: 'utf8' }
    })
    const detail = new PacketDetail()
    detail.setPacket(packet({ requestBodyEncoding: 'utf8' }))
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Payload')
    await vi.waitFor(() => {
      expect(window.api.bodyProcessor.process).toHaveBeenCalledOnce()
      expect(detail.getElement().querySelector('.body-transform-state')).toBeNull()
    })
    expect(detail.getElement().querySelector('pre')?.textContent).toBe('unchanged')
    expect(detail.getElement().querySelector('.body-transform-toggle')).toBeNull()

    detail.destroy()
  })

  it('re-runs processing for the active body after settings are saved', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: { requestBody: 'raw body', requestBodyEncoding: 'utf8' }
    })
    const detail = new PacketDetail()
    detail.setPacket(packet({ requestBodyEncoding: 'utf8' }))
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Payload')
    await vi.waitFor(() => expect(window.api.bodyProcessor.process).toHaveBeenCalledTimes(1))

    detail.refreshBodyProcessing()
    await vi.waitFor(() => expect(window.api.bodyProcessor.process).toHaveBeenCalledTimes(2))

    detail.destroy()
  })

  it('toggles all JSON Preview nodes with a single accessible button', async () => {
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: {
        responseBody: JSON.stringify({ parent: { nested: { child: 1 } }, sibling: [1, 2] }),
        responseBodyEncoding: 'utf8'
      }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        responseHeaders: { 'content-type': 'application/json' },
        responseBodyEncoding: 'utf8'
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Preview')
    await vi.waitFor(() => {
      expect(detail.getElement().querySelector('.json-tree-toggle-all')).not.toBeNull()
    })

    const toggleAll = detail.getElement().querySelector<HTMLButtonElement>('.json-tree-toggle-all')!
    const tree = detail.getElement().querySelector<HTMLElement>('.json-tree')!
    expect(toggleAll.classList.contains('code-action-btn')).toBe(true)
    expect(toggleAll.querySelector('.json-tree-toggle-all-icon')).not.toBeNull()
    expect(toggleAll.querySelector('.json-tree-toggle-all-tooltip')?.textContent).toBe('Expand all')
    expect(toggleAll.getAttribute('aria-label')).toBe('Expand all')
    expect(toggleAll.dataset.action).toBe('expand')

    toggleAll.click()

    expect(
      Array.from(tree.querySelectorAll<HTMLElement>('.json-row-expandable')).every(
        (row) => row.getAttribute('aria-expanded') === 'true'
      )
    ).toBe(true)
    expect(toggleAll.getAttribute('aria-label')).toBe('Collapse all')
    expect(toggleAll.dataset.action).toBe('collapse')

    const nestedRow = Array.from(
      tree.querySelectorAll<HTMLButtonElement>('.json-row-expandable')
    ).find((row) => row.textContent?.includes('nested'))!
    nestedRow.click()
    await Promise.resolve()
    expect(toggleAll.getAttribute('aria-label')).toBe('Expand all')
    expect(toggleAll.dataset.action).toBe('expand')

    toggleAll.click()
    expect(toggleAll.getAttribute('aria-label')).toBe('Collapse all')
    toggleAll.click()

    expect(
      Array.from(tree.querySelectorAll<HTMLElement>('.json-row-expandable')).every(
        (row) => row.getAttribute('aria-expanded') === 'false'
      )
    ).toBe(true)
    expect(toggleAll.getAttribute('aria-label')).toBe('Expand all')
    expect(toggleAll.dataset.action).toBe('expand')

    detail.destroy()
  })

  it('implements roving keyboard navigation for tabs', async () => {
    const detail = new PacketDetail()
    detail.setPacket(packet())
    document.body.appendChild(detail.getElement())

    const headers = findTab(detail, 'Headers')
    headers.focus()
    headers.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    await Promise.resolve()

    const payload = findTab(detail, 'Payload')
    expect(payload.getAttribute('aria-selected')).toBe('true')
    expect(payload.tabIndex).toBe(0)
    expect(document.activeElement).toBe(payload)
    expect(
      detail.getElement().querySelector('[role="tabpanel"]')?.getAttribute('aria-labelledby')
    ).toBe(payload.id)

    payload.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    await Promise.resolve()
    expect(findTab(detail, 'Timing').getAttribute('aria-selected')).toBe('true')

    findTab(detail, 'Timing').dispatchEvent(
      new KeyboardEvent('keydown', { key: 'Home', bubbles: true })
    )
    await Promise.resolve()
    expect(findTab(detail, 'Headers').getAttribute('aria-selected')).toBe('true')

    detail.destroy()
  })

  it('emits the compact-layout close action from the back button', () => {
    const detail = new PacketDetail()
    const onClose = vi.fn()
    detail.onClose(onClose)
    detail.setPacket(packet())
    document.body.appendChild(detail.getElement())

    detail.getElement().querySelector<HTMLButtonElement>('.detail-back-btn')!.click()

    expect(onClose).toHaveBeenCalledTimes(1)
    detail.destroy()
  })

  it('renders a labelled close button that closes the request detail', () => {
    const detail = new PacketDetail()
    const onClose = vi.fn()
    detail.onClose(onClose)
    detail.setPacket(packet())
    document.body.appendChild(detail.getElement())

    const closeButton = detail.getElement().querySelector<HTMLButtonElement>('.detail-close-btn')!
    expect(closeButton.getAttribute('aria-label')).toBe('Close request details')
    closeButton.click()

    expect(onClose).toHaveBeenCalledTimes(1)
    detail.destroy()
  })

  it('renders long request URLs in the wrapping detail URL slot', () => {
    const url =
      'http://badge-test-api-gateway.quplusplus.net/api/user/userToyDevice/queryList?deviceId=very-long-device-identifier-without-natural-breaks'
    const detail = new PacketDetail()
    detail.setPacket(packet({ url, duration: 113 }))
    document.body.appendChild(detail.getElement())

    const header = detail.getElement().querySelector<HTMLElement>('.detail-header')!
    const leading = header.querySelector<HTMLElement>('.detail-leading')!
    const urlElement = header.querySelector<HTMLElement>('.detail-url')!
    const meta = header.querySelector<HTMLElement>('.detail-meta')!
    const generalUrl = detail
      .getElement()
      .querySelector<HTMLElement>('.general-table .header-value')!
    expect(urlElement.textContent).toBe(url)
    expect(generalUrl.textContent).toBe(url)
    expect(urlElement.title).toBe(url)
    expect(urlElement.classList.contains('url-text')).toBe(true)
    expect(header.children[0]).toBe(leading)
    expect(header.children[1]).toBe(urlElement)
    expect(header.children[2]).toBe(meta)
    expect(leading.querySelector<HTMLElement>('.method-badge')?.textContent).toBe('POST')
    expect(meta.querySelector<HTMLElement>('.detail-status')?.textContent).toBe('200')
    expect(meta.querySelector<HTMLElement>('.detail-duration')?.textContent).toBe('113ms')
    expect(meta.children[0]).toBe(meta.querySelector('.detail-status'))
    expect(meta.children[1]).toBe(meta.querySelector('.detail-duration'))
    expect(meta.children[2]).toBe(meta.querySelector('.detail-close-btn'))
  })

  it('renders proportional phase segments in the Timing tab', () => {
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        timing: { dnsMs: 10, connectMs: 20, tlsMs: 30, ttfbMs: 40, downloadMs: 100 }
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Timing')

    const stack = detail.getElement().querySelector<HTMLElement>('.timing-stack')!
    const segments = Array.from(stack.querySelectorAll<HTMLElement>('.timing-seg'))
    expect(segments).toHaveLength(5)
    expect(segments.map((segment) => segment.style.getPropertyValue('--timing-width'))).toEqual([
      '5%',
      '10%',
      '15%',
      '20%',
      '50%'
    ])

    detail.destroy()
  })

  it('renders a stable Timing layout for live and closed WebSocket requests', () => {
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        id: 'ws-timing',
        protocolType: 'websocket',
        url: 'wss://example.com/socket',
        duration: 0,
        wsLive: true
      })
    )
    document.body.appendChild(detail.getElement())

    clickTab(detail, 'Timing')

    const timingView = detail.getElement().querySelector<HTMLElement>('.timing-view')!
    const values = Array.from(timingView.querySelectorAll<HTMLElement>('.header-value'))
    expect(values[1]?.textContent).toBe('● Live')
    expect(timingView.querySelector('.timing-bar-wrap')).toBeNull()
    expect(timingView.querySelector('.empty-body')?.textContent).toBe(
      'Timing will be available after the WebSocket connection closes.'
    )

    const closeHandler = vi.mocked(window.api.proxy.onWsClose).mock.calls[0]![0]
    closeHandler({ packetId: 'ws-timing', duration: 123.45, closeCode: 1000 })

    const closedTimingView = detail.getElement().querySelector<HTMLElement>('.timing-view')!
    const closedValues = Array.from(closedTimingView.querySelectorAll<HTMLElement>('.header-value'))
    expect(closedValues[1]?.textContent).toBe('123.45 ms')
    expect(closedTimingView.querySelector('.timing-bar-label')?.textContent).toBe('123 ms')
    expect(closedTimingView.querySelector('.empty-body')?.textContent).toBe(
      "Per-phase timing (DNS / Connect / TLS / TTFB / Download) isn't captured yet — only total duration is shown."
    )

    detail.destroy()
  })

  it('keeps captured URL, headers, and highlighted response content inert', async () => {
    const malicious = '<img src=x onerror=alert(1)><script>alert(1)</script>'
    vi.mocked(window.api.proxy.getPacketBody).mockResolvedValue({
      success: true,
      data: { responseBody: malicious, responseBodyEncoding: 'utf8' }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        url: `https://example.com/${malicious}`,
        requestHeaders: { 'x-captured': malicious },
        responseHeaders: { 'content-type': 'application/xml' },
        responseBodyEncoding: 'utf8'
      })
    )
    document.body.appendChild(detail.getElement())

    expect(detail.getElement().querySelector('img')).toBeNull()
    expect(detail.getElement().querySelector('script')).toBeNull()
    expect(detail.getElement().textContent).toContain(malicious)

    clickTab(detail, 'Response')
    await vi.waitFor(() => {
      expect(detail.getElement().querySelector('code')?.textContent).toContain(malicious)
    })
    expect(detail.getElement().querySelector('img')).toBeNull()
    expect(detail.getElement().querySelector('script')).toBeNull()

    detail.destroy()
  })

  it('exposes websocket frames as expandable buttons', async () => {
    vi.mocked(window.api.proxy.getWsFrames).mockResolvedValue({
      success: true,
      data: [frame()]
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        id: 'ws-1',
        protocolType: 'websocket',
        url: 'wss://example.com/socket',
        wsLive: true
      })
    )
    document.body.appendChild(detail.getElement())
    clickTab(detail, 'Messages')

    await vi.waitFor(() => {
      expect(detail.getElement().querySelector('.ws-frame-summary')).not.toBeNull()
    })
    const content = detail.getElement().querySelector<HTMLElement>('.detail-content--ws')!
    const framesContainer = content.querySelector<HTMLElement>(':scope > .ws-frames-container')!
    expect(framesContainer.firstElementChild?.classList.contains('ws-toolbar')).toBe(true)
    expect(framesContainer.lastElementChild?.classList.contains('ws-frames')).toBe(true)

    const summary = detail.getElement().querySelector<HTMLButtonElement>('.ws-frame-summary')!
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    summary.click()
    expect(summary.getAttribute('aria-expanded')).toBe('true')
    const bodyId = summary.getAttribute('aria-controls')!
    const body = detail.getElement().querySelector<HTMLElement>(`#${bodyId}`)!
    expect(body.hidden).toBe(false)

    const jsonToolbar = body.querySelector<HTMLElement>('.json-preview-toolbar')!
    const toggleAll = jsonToolbar.querySelector<HTMLButtonElement>('.json-tree-toggle-all')!
    expect(toggleAll.getAttribute('aria-label')).toBe('Collapse all')
    expect(jsonToolbar.querySelector('.ws-copy-btn')).not.toBeNull()

    toggleAll.click()
    expect(toggleAll.getAttribute('aria-label')).toBe('Expand all')
    expect(
      Array.from(body.querySelectorAll<HTMLElement>('.json-row-expandable')).every(
        (row) => row.getAttribute('aria-expanded') === 'false'
      )
    ).toBe(true)

    summary.click()
    expect(summary.getAttribute('aria-expanded')).toBe('false')
    expect(detail.getElement().querySelector<HTMLElement>(`#${bodyId}`)?.hidden).toBe(true)

    detail.destroy()
  })

  it('processes WebSocket text frames lazily and toggles raw/transformed payloads', async () => {
    vi.mocked(window.api.proxy.getWsFrames).mockResolvedValue({
      success: true,
      data: [frame({ id: 'sent-text', payload: '{"raw":true}', payloadSize: 12 })]
    })
    vi.mocked(window.api.bodyProcessor.process).mockResolvedValue({
      success: true,
      data: {
        matched: true,
        applied: true,
        body: '{"decoded":true}',
        ruleId: 'socket-rule',
        ruleName: 'Socket',
        revision: 4
      }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({
        id: 'ws-text',
        protocolType: 'websocket',
        url: 'wss://example.com/socket',
        method: 'GET',
        statusCode: 101,
        requestHeaders: { upgrade: 'websocket' },
        responseHeaders: { upgrade: 'websocket' }
      })
    )
    document.body.appendChild(detail.getElement())
    clickTab(detail, 'Messages')
    await vi.waitFor(() =>
      expect(detail.getElement().querySelector('.ws-frame-summary')).not.toBeNull()
    )
    expect(window.api.bodyProcessor.process).not.toHaveBeenCalled()

    detail.getElement().querySelector<HTMLButtonElement>('.ws-frame-summary')!.click()
    await vi.waitFor(() => {
      expect(detail.getElement().querySelector('.ws-frame-body')?.textContent).toContain('decoded')
    })
    expect(window.api.bodyProcessor.process).toHaveBeenCalledWith({
      transport: 'websocket',
      direction: 'sent',
      body: '{"raw":true}',
      bodyEncoding: 'utf8',
      url: 'wss://example.com/socket',
      method: 'GET',
      status: 101,
      requestHeaders: { upgrade: 'websocket' },
      responseHeaders: { upgrade: 'websocket' },
      websocket: {
        opcode: 'text',
        isFinal: true,
        payloadSize: 12,
        payloadTruncated: false
      }
    })

    const toggle = detail.getElement().querySelector<HTMLButtonElement>('.body-transform-toggle')!
    expect(toggle.textContent).toBe('Show raw')
    toggle.click()
    expect(detail.getElement().querySelector('.ws-frame-body')?.textContent).toContain('raw')
    expect(toggle.textContent).toBe('Show transformed')

    detail.destroy()
  })

  it('passes binary WebSocket frames as base64 received payloads', async () => {
    vi.mocked(window.api.proxy.getWsFrames).mockResolvedValue({
      success: true,
      data: [
        frame({
          id: 'received-binary',
          opcode: 'binary',
          isFromClient: false,
          payload: 'aGVsbG8=',
          payloadSize: 5,
          payloadTruncated: true
        })
      ]
    })
    vi.mocked(window.api.bodyProcessor.process).mockResolvedValue({
      success: true,
      data: { matched: true, applied: true, body: 'hello', revision: 1 }
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({ id: 'ws-binary', protocolType: 'websocket', url: 'wss://example.com/socket' })
    )
    document.body.appendChild(detail.getElement())
    clickTab(detail, 'Messages')
    await vi.waitFor(() =>
      expect(detail.getElement().querySelector('.ws-frame-summary')).not.toBeNull()
    )
    detail.getElement().querySelector<HTMLButtonElement>('.ws-frame-summary')!.click()

    await vi.waitFor(() =>
      expect(detail.getElement().querySelector('.ws-frame-text')?.textContent).toBe('hello')
    )
    expect(window.api.bodyProcessor.process).toHaveBeenCalledWith(
      expect.objectContaining({
        transport: 'websocket',
        direction: 'received',
        body: 'aGVsbG8=',
        bodyEncoding: 'base64',
        websocket: {
          opcode: 'binary',
          isFinal: true,
          payloadSize: 5,
          payloadTruncated: true
        }
      })
    )

    detail.destroy()
  })

  it('does not process WebSocket control frames and retries expanded frames after settings change', async () => {
    vi.mocked(window.api.proxy.getWsFrames).mockResolvedValue({
      success: true,
      data: [
        frame({ id: 'ping', opcode: 'ping', payload: 'cGluZw==', payloadSize: 4 }),
        frame({ id: 'text', payload: 'raw', payloadSize: 3 })
      ]
    })
    const detail = new PacketDetail()
    detail.setPacket(
      packet({ id: 'ws-refresh', protocolType: 'websocket', url: 'wss://example.com/socket' })
    )
    document.body.appendChild(detail.getElement())
    clickTab(detail, 'Messages')
    await vi.waitFor(() =>
      expect(detail.getElement().querySelectorAll('.ws-frame-summary')).toHaveLength(2)
    )

    const summaries = detail.getElement().querySelectorAll<HTMLButtonElement>('.ws-frame-summary')
    summaries[0].click()
    expect(window.api.bodyProcessor.process).not.toHaveBeenCalled()
    summaries[1].click()
    await vi.waitFor(() => expect(window.api.bodyProcessor.process).toHaveBeenCalledTimes(1))

    detail.refreshBodyProcessing()
    await vi.waitFor(() => expect(window.api.bodyProcessor.process).toHaveBeenCalledTimes(2))

    detail.destroy()
  })
})
