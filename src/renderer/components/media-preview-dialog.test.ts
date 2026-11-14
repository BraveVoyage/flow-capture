// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PacketBodies, PacketMetadata } from '../../main/types/proxy'
import { i18n } from '../i18n'
import { MediaPreviewDialog } from './media-preview-dialog'

function mediaPacket(
  id: string,
  url: string,
  mime: string,
  overrides: Partial<PacketMetadata> = {}
): PacketMetadata {
  return {
    id,
    timestamp: 1000,
    method: 'GET',
    url,
    statusCode: 200,
    requestHeaders: {},
    responseHeaders: { 'content-type': mime },
    responseBodySize: 3,
    responseBodyEncoding: 'base64',
    duration: 10,
    ...overrides
  }
}

const body: PacketBodies = {
  responseBody: 'AQID',
  responseBodyEncoding: 'base64'
}

describe('MediaPreviewDialog', () => {
  beforeEach(async () => {
    document.body.replaceChildren()
    await i18n.loadLocale('en')
    let objectUrl = 0
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => `blob:media-${++objectUrl}`)
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn()
    })
  })

  it('keeps the overview metadata-only and lazily opens audio and video players', async () => {
    const loadBodies = vi.fn().mockResolvedValue(body)
    const onLocate = vi.fn()
    const onClose = vi.fn()
    const dialog = new MediaPreviewDialog({
      packets: [
        mediaPacket('audio', 'https://example.com/audio/track.mp3', 'audio/mpeg'),
        mediaPacket('video', 'https://cdn.example.com/video/clip.mp4', 'video/mp4')
      ],
      loadBodies,
      onLocate,
      onClose
    })

    dialog.show()
    expect(document.querySelectorAll('.media-gallery-card')).toHaveLength(2)
    expect(document.querySelector('.media-gallery-overview__hint')?.textContent).toContain(
      'only when opened'
    )
    expect(loadBodies).not.toHaveBeenCalled()
    expect(URL.createObjectURL).not.toHaveBeenCalled()

    document
      .querySelector<HTMLButtonElement>('.media-gallery-card[data-packet-id="audio"]')!
      .click()
    expect(document.querySelector('.media-gallery-status--loading')).not.toBeNull()
    await vi.waitFor(() => expect(document.querySelector('audio')).not.toBeNull())

    const audio = document.querySelector<HTMLAudioElement>('audio')!
    expect(audio.src).toBe('blob:media-1')
    expect(audio.controls).toBe(true)
    expect(audio.preload).toBe('metadata')
    expect(audio.autoplay).toBe(false)
    Object.defineProperty(audio, 'duration', { configurable: true, value: 65 })
    audio.dispatchEvent(new Event('loadedmetadata'))
    expect(document.querySelector('.media-gallery-single__facts')?.textContent).toContain('1:05')

    document.querySelector<HTMLButtonElement>('.media-gallery-single__nav--next')!.click()
    await vi.waitFor(() => expect(document.querySelector('video')).not.toBeNull())
    const video = document.querySelector<HTMLVideoElement>('video')!
    expect(video.src).toBe('blob:media-2')
    expect(video.controls).toBe(true)
    expect(video.getAttribute('controlslist')).toBeNull()
    expect(video.playsInline).toBe(true)
    Object.defineProperties(video, {
      duration: { configurable: true, value: 3661 },
      videoWidth: { configurable: true, value: 1920 },
      videoHeight: { configurable: true, value: 1080 }
    })
    video.dispatchEvent(new Event('loadedmetadata'))
    expect(document.querySelector('.media-gallery-single__facts')?.textContent).toContain(
      '1920 × 1080'
    )
    expect(document.querySelector('.media-gallery-single__facts')?.textContent).toContain('1:01:01')

    document.querySelector<HTMLButtonElement>('.media-gallery-single__nav--previous')!.click()
    expect(document.querySelector('audio')?.src).toBe('blob:media-1')
    expect(loadBodies).toHaveBeenCalledTimes(2)

    document.querySelector<HTMLButtonElement>('.media-gallery-single__locate')!.click()
    expect(onLocate).toHaveBeenCalledWith('audio')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.media-preview-dialog')).toBeNull()
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2)
  })

  it('keeps selection across live reordering and releases removed or changed cached media', async () => {
    const loadBodies = vi.fn().mockResolvedValue(body)
    const first = mediaPacket('first', 'https://example.com/first.mp3', 'audio/mpeg')
    const second = mediaPacket('second', 'https://example.com/second.mp4', 'video/mp4')
    const dialog = new MediaPreviewDialog({
      packets: [first, second],
      loadBodies,
      onLocate: vi.fn(),
      onClose: vi.fn()
    })

    dialog.show()
    document
      .querySelector<HTMLButtonElement>('.media-gallery-card[data-packet-id="second"]')!
      .click()
    await vi.waitFor(() => expect(document.querySelector('video')).not.toBeNull())
    const originalVideo = document.querySelector<HTMLVideoElement>('video')!

    dialog.updatePackets([second, first])
    expect(document.querySelector('video')).toBe(originalVideo)
    expect(document.querySelector('.media-gallery-single__counter')?.textContent).toBe('1 / 2')
    expect(loadBodies).toHaveBeenCalledTimes(1)

    dialog.updatePackets([
      { ...second, responseBodySize: 4 },
      mediaPacket('third', 'https://example.com/third.mp3', 'audio/mpeg')
    ])
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:media-1')
    await vi.waitFor(() => expect(loadBodies).toHaveBeenCalledTimes(2))
    await vi.waitFor(() => expect(document.querySelector('video')).not.toBe(originalVideo))

    dialog.updatePackets([mediaPacket('third', 'https://example.com/third.mp3', 'audio/mpeg')])
    expect(document.querySelector('.media-gallery-grid')).not.toBeNull()
    expect(document.querySelectorAll('.media-gallery-card')).toHaveLength(1)
    dialog.close()
  })

  it('preserves active playback while unrelated live packets update the dialog', async () => {
    const loadBodies = vi.fn().mockResolvedValue(body)
    const first = mediaPacket('first', 'https://example.com/first.mp3', 'audio/mpeg')
    const second = mediaPacket('second', 'https://example.com/second.mp3', 'audio/mpeg')
    const dialog = new MediaPreviewDialog({
      packets: [first, second],
      loadBodies,
      onLocate: vi.fn(),
      onClose: vi.fn()
    })

    dialog.show()
    document
      .querySelector<HTMLButtonElement>('.media-gallery-card[data-packet-id="second"]')!
      .click()
    await vi.waitFor(() => expect(document.querySelector('audio')).not.toBeNull())

    const audio = document.querySelector<HTMLAudioElement>('audio')!
    const pause = vi.fn()
    Object.defineProperties(audio, {
      currentTime: { configurable: true, writable: true, value: 37 },
      paused: { configurable: true, value: false },
      pause: { configurable: true, value: pause }
    })

    dialog.updatePackets([
      mediaPacket('third', 'https://example.com/third.mp3', 'audio/mpeg'),
      second,
      first
    ])

    expect(document.querySelector('audio')).toBe(audio)
    expect(audio.currentTime).toBe(37)
    expect(pause).not.toHaveBeenCalled()
    expect(document.querySelector('.media-gallery-single__counter')?.textContent).toBe('2 / 3')
    expect(
      document.querySelector<HTMLButtonElement>('.media-gallery-single__nav--previous')?.disabled
    ).toBe(false)
    expect(
      document.querySelector<HTMLButtonElement>('.media-gallery-single__nav--next')?.disabled
    ).toBe(false)
    expect(loadBodies).toHaveBeenCalledTimes(1)
    expect(URL.createObjectURL).toHaveBeenCalledTimes(1)
    expect(URL.revokeObjectURL).not.toHaveBeenCalled()
    dialog.close()
  })

  it('isolates load and decode failures and filters non-playable packets', async () => {
    const loadBodies = vi
      .fn<(packetId: string) => Promise<PacketBodies>>()
      .mockImplementation(async (packetId) => {
        if (packetId === 'failed') throw new Error('missing')
        return body
      })
    const dialog = new MediaPreviewDialog({
      packets: [
        mediaPacket('failed', 'https://example.com/failed.mp3', 'audio/mpeg'),
        mediaPacket('ready', 'https://example.com/ready.mp4', 'video/mp4'),
        mediaPacket('image', 'https://example.com/image.png', 'image/png')
      ],
      loadBodies,
      onLocate: vi.fn(),
      onClose: vi.fn()
    })

    dialog.show()
    expect(document.querySelectorAll('.media-gallery-card')).toHaveLength(2)
    document
      .querySelector<HTMLButtonElement>('.media-gallery-card[data-packet-id="failed"]')!
      .click()
    await vi.waitFor(() => {
      expect(document.querySelector('.media-gallery-status--error')?.textContent).toContain(
        'Failed to load'
      )
    })

    document.querySelector<HTMLButtonElement>('.media-gallery-single__nav--next')!.click()
    await vi.waitFor(() => expect(document.querySelector('video')).not.toBeNull())
    document.querySelector('video')!.dispatchEvent(new Event('error'))
    expect(document.querySelector('.media-gallery-status--error')?.textContent).toContain(
      'Unable to decode'
    )
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:media-1')
    dialog.close()

    const empty = new MediaPreviewDialog({
      packets: [],
      loadBodies: vi.fn(),
      onLocate: vi.fn(),
      onClose: vi.fn()
    })
    empty.show()
    expect(document.querySelector('.media-gallery-empty')?.textContent).toContain(
      'No audio or video'
    )
    empty.close()
  })

  it.each([
    {
      name: 'unavailable ranges',
      packet: { statusCode: 206, responseHeaders: { 'content-type': 'audio/mpeg' } },
      bodies: body,
      message: 'cannot be reconstructed safely'
    },
    {
      name: 'incomplete ranges',
      packet: { statusCode: 206, responseHeaders: { 'content-type': 'audio/mpeg' } },
      bodies: {
        mediaPreview: {
          status: 'incomplete' as const,
          totalSize: 10,
          capturedSize: 3,
          segmentCount: 2
        }
      },
      message: 'ranges are incomplete'
    },
    {
      name: 'truncated media',
      packet: { responseBodyTruncated: true },
      bodies: { ...body, responseBodyTruncated: true },
      message: 'was truncated'
    },
    {
      name: 'missing retained body',
      packet: {},
      bodies: {},
      message: "isn't available"
    }
  ])('reports $name without creating a player', async ({ packet, bodies, message }) => {
    const dialog = new MediaPreviewDialog({
      packets: [mediaPacket('media', 'https://example.com/media.mp3', 'audio/mpeg', packet)],
      loadBodies: vi.fn().mockResolvedValue(bodies),
      onLocate: vi.fn(),
      onClose: vi.fn()
    })
    dialog.show()
    document.querySelector<HTMLButtonElement>('.media-gallery-card')!.click()

    await vi.waitFor(() => {
      expect(document.querySelector('.media-gallery-status--error')?.textContent).toContain(message)
    })
    expect(document.querySelector('audio, video')).toBeNull()
    expect(URL.createObjectURL).not.toHaveBeenCalled()
    dialog.close()
  })

  it('navigates by keyboard without stealing media-control key events', async () => {
    const dialog = new MediaPreviewDialog({
      packets: [
        mediaPacket('first', 'https://example.com/first.mp3', 'audio/mpeg'),
        mediaPacket('second', 'https://example.com/second.mp3', 'audio/mpeg')
      ],
      loadBodies: vi.fn().mockResolvedValue(body),
      onLocate: vi.fn(),
      onClose: vi.fn()
    })
    dialog.show()
    document.querySelector<HTMLButtonElement>('.media-gallery-card')!.click()
    await vi.waitFor(() => expect(document.querySelector('audio')).not.toBeNull())

    document
      .querySelector('audio')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(document.querySelector('.media-gallery-single__counter')?.textContent).toBe('1 / 2')

    document
      .querySelector('.media-gallery-single__stage')!
      .dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(document.querySelector('.media-gallery-single__counter')?.textContent).toBe('2 / 2')
    dialog.close()
  })
})
