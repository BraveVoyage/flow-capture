// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest'
import type { PacketBodies, PacketMetadata } from '../../main/types/proxy'
import { i18n } from '../i18n'
import { ImagePreviewDialog } from './image-preview-dialog'

function imagePacket(id: string, url: string): PacketMetadata {
  return {
    id,
    timestamp: 1000,
    method: 'GET',
    url,
    statusCode: 200,
    requestHeaders: {},
    responseHeaders: { 'content-type': 'image/png' },
    responseBodySize: 3,
    responseBodyEncoding: 'base64',
    duration: 10
  }
}

const body: PacketBodies = {
  responseBody: 'AQID',
  responseBodyEncoding: 'base64'
}

describe('ImagePreviewDialog', () => {
  beforeEach(async () => {
    document.body.replaceChildren()
    await i18n.loadLocale('en')
    let objectUrl = 0
    Object.defineProperty(URL, 'createObjectURL', {
      configurable: true,
      value: vi.fn(() => `blob:image-${++objectUrl}`)
    })
    Object.defineProperty(URL, 'revokeObjectURL', {
      configurable: true,
      value: vi.fn()
    })
  })

  it('loads an overview, opens single-image mode, navigates, and locates the request', async () => {
    const onLocate = vi.fn()
    const onClose = vi.fn()
    const dialog = new ImagePreviewDialog({
      packets: [
        imagePacket('first', 'https://example.com/assets/first.png'),
        imagePacket('second', 'https://example.com/assets/second.png')
      ],
      loadBodies: vi.fn().mockResolvedValue(body),
      onLocate,
      onClose
    })

    dialog.show()
    await vi.waitFor(() => {
      expect(document.querySelectorAll('.image-preview-card__image')).toHaveLength(2)
    })

    document
      .querySelector<HTMLButtonElement>('.image-preview-card[data-packet-id="first"]')!
      .click()
    expect(document.querySelector('.image-preview-single__counter')?.textContent).toBe('1 / 2')
    expect(document.querySelector('.image-preview-single__image')).not.toBeNull()
    expect(
      document.querySelector<HTMLElement>('.image-preview-single__viewer')?.dataset.fitMode
    ).toBe('contain')
    expect(document.querySelectorAll('.image-preview-single__fit-button')).toHaveLength(5)
    expect(document.querySelectorAll('.image-preview-single__scrollbar')).toHaveLength(0)

    const stage = document.querySelector<HTMLElement>('.image-preview-single__stage')!
    Object.defineProperties(stage, {
      clientWidth: { configurable: true, value: 400 },
      scrollWidth: { configurable: true, value: 800 },
      clientHeight: { configurable: true, value: 300 },
      scrollHeight: { configurable: true, value: 900 }
    })

    const singleImage = document.querySelector<HTMLImageElement>('.image-preview-single__image')!
    Object.defineProperties(singleImage, {
      naturalWidth: { configurable: true, value: 1200 },
      naturalHeight: { configurable: true, value: 800 }
    })
    singleImage.dispatchEvent(new Event('load'))
    expect(stage.dataset.pannable).toBe('true')
    expect(stage.title).toBe('Drag or scroll to pan the image')

    stage.scrollLeft = 200
    stage.scrollTop = 300
    stage.dispatchEvent(
      new MouseEvent('pointerdown', {
        bubbles: true,
        button: 0,
        clientX: 100,
        clientY: 100
      })
    )
    expect(stage.classList.contains('is-panning')).toBe(true)
    stage.dispatchEvent(
      new MouseEvent('pointermove', {
        bubbles: true,
        clientX: 80,
        clientY: 70
      })
    )
    expect(stage.scrollLeft).toBe(220)
    expect(stage.scrollTop).toBe(330)
    stage.dispatchEvent(new MouseEvent('pointerup', { bubbles: true }))
    expect(stage.classList.contains('is-panning')).toBe(false)

    Object.defineProperty(stage, 'scrollHeight', { configurable: true, value: 300 })
    stage.scrollLeft = 100
    stage.dispatchEvent(new WheelEvent('wheel', { cancelable: true, deltaY: 40 }))
    expect(stage.scrollLeft).toBe(140)

    document
      .querySelector<HTMLButtonElement>(
        '.image-preview-single__fit-button[data-fit-mode="contain"]'
      )!
      .click()
    expect(
      document.querySelector<HTMLElement>('.image-preview-single__viewer')?.dataset.fitMode
    ).toBe('contain')
    expect(singleImage.dataset.coverOverflowAxis).toBeUndefined()
    expect(singleImage.style.getPropertyValue('--image-preview-scaled-width')).toBe('400px')
    expect(singleImage.style.getPropertyValue('--image-preview-scaled-height')).toBe('266.67px')
    expect(stage.scrollLeft).toBe(0)
    expect(stage.scrollTop).toBe(0)

    document
      .querySelector<HTMLButtonElement>('.image-preview-single__fit-button[data-fit-mode="cover"]')!
      .click()
    expect(
      document.querySelector<HTMLElement>('.image-preview-single__viewer')?.dataset.fitMode
    ).toBe('cover')
    expect(singleImage.dataset.coverOverflowAxis).toBe('horizontal')
    expect(singleImage.style.getPropertyValue('--image-preview-scaled-width')).toBe('450px')
    expect(singleImage.style.getPropertyValue('--image-preview-scaled-height')).toBe('300px')
    expect(stage.scrollLeft).toBe(200)
    expect(
      document
        .querySelector<HTMLButtonElement>(
          '.image-preview-single__fit-button[data-fit-mode="cover"]'
        )
        ?.getAttribute('aria-pressed')
    ).toBe('true')

    document
      .querySelector<HTMLButtonElement>(
        '.image-preview-single__fit-button[data-fit-mode="contain"]'
      )!
      .click()
    expect(singleImage.style.getPropertyValue('--image-preview-scaled-width')).toBe('400px')
    expect(singleImage.style.getPropertyValue('--image-preview-scaled-height')).toBe('266.67px')
    document
      .querySelector<HTMLButtonElement>('.image-preview-single__fit-button[data-fit-mode="cover"]')!
      .click()
    expect(stage.scrollLeft).toBe(200)

    Object.defineProperty(stage, 'scrollHeight', { configurable: true, value: 900 })
    document
      .querySelector<HTMLButtonElement>(
        '.image-preview-single__fit-button[data-fit-mode="fitHeight"]'
      )!
      .click()
    expect(singleImage.dataset.coverOverflowAxis).toBeUndefined()
    expect(singleImage.style.getPropertyValue('--image-preview-scaled-width')).toBe('450px')
    expect(singleImage.style.getPropertyValue('--image-preview-scaled-height')).toBe('300px')
    expect(stage.scrollLeft).toBe(200)
    expect(stage.scrollTop).toBe(0)
    stage.scrollLeft = 100
    stage.dispatchEvent(new WheelEvent('wheel', { cancelable: true, deltaY: 40 }))
    expect(stage.scrollLeft).toBe(140)
    expect(stage.scrollTop).toBe(0)

    document
      .querySelector<HTMLButtonElement>('.image-preview-single__fit-button[data-fit-mode="cover"]')!
      .click()

    const dialogElement = document.querySelector<HTMLDialogElement>('.image-preview-dialog')!
    dialogElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }))
    expect(document.querySelector('.image-preview-single__counter')?.textContent).toBe('2 / 2')
    expect(
      document.querySelector<HTMLElement>('.image-preview-single__viewer')?.dataset.fitMode
    ).toBe('cover')

    for (const [shortcut, mode] of [
      ['4', 'fitWidth'],
      ['5', 'fitHeight']
    ] as const) {
      dialogElement.dispatchEvent(new KeyboardEvent('keydown', { key: shortcut, bubbles: true }))
      expect(
        document.querySelector<HTMLElement>('.image-preview-single__viewer')?.dataset.fitMode
      ).toBe(mode)
    }
    dialogElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'f', bubbles: true }))
    expect(
      document.querySelector<HTMLElement>('.image-preview-single__viewer')?.dataset.fitMode
    ).toBe('contain')
    expect(
      document
        .querySelector<HTMLButtonElement>(
          '.image-preview-single__fit-button[data-fit-mode="contain"]'
        )
        ?.getAttribute('aria-pressed')
    ).toBe('true')

    dialogElement.dispatchEvent(new KeyboardEvent('keydown', { key: '3', bubbles: true }))
    expect(
      document.querySelector<HTMLElement>('.image-preview-single__viewer')?.dataset.fitMode
    ).toBe('actual')
    document
      .querySelector<HTMLElement>('.image-preview-single__stage')!
      .dispatchEvent(new MouseEvent('dblclick', { bubbles: true }))
    expect(
      document.querySelector<HTMLElement>('.image-preview-single__viewer')?.dataset.fitMode
    ).toBe('actual')
    expect(document.querySelector<HTMLElement>('.image-preview-single__viewer')?.title).toBe('')

    dialogElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Home', bubbles: true }))
    expect(document.querySelector('.image-preview-single__counter')?.textContent).toBe('1 / 2')
    dialogElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }))
    expect(document.querySelector('.image-preview-single__counter')?.textContent).toBe('2 / 2')

    document.querySelector<HTMLButtonElement>('.ui-button--primary')!.click()
    expect(onLocate).toHaveBeenCalledWith('second')
    expect(onClose).toHaveBeenCalledTimes(1)
    expect(document.querySelector('.image-preview-dialog')).toBeNull()
    expect(URL.revokeObjectURL).toHaveBeenCalledTimes(2)
  })

  it('adds and removes images while open without reloading retained previews', async () => {
    const loadBodies = vi.fn().mockResolvedValue(body)
    const first = imagePacket('first', 'https://example.com/assets/first.png')
    const second = imagePacket('second', 'https://cdn.example.com/assets/second.png')
    const dialog = new ImagePreviewDialog({
      packets: [first],
      loadBodies,
      onLocate: vi.fn(),
      onClose: vi.fn()
    })

    dialog.show()
    await vi.waitFor(() => {
      expect(document.querySelectorAll('.image-preview-card__image')).toHaveLength(1)
    })

    dialog.updatePackets([second, first])
    await vi.waitFor(() => {
      expect(document.querySelectorAll('.image-preview-card__image')).toHaveLength(2)
      expect(document.querySelector('.image-preview-overview__status')?.textContent).toBe(
        '2 of 2 loaded'
      )
    })
    expect(loadBodies).toHaveBeenCalledTimes(2)
    expect(loadBodies).toHaveBeenNthCalledWith(1, 'first')
    expect(loadBodies).toHaveBeenNthCalledWith(2, 'second')
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2)

    dialog.updatePackets([second])
    expect(document.querySelectorAll('.image-preview-card')).toHaveLength(1)
    expect(document.querySelector<HTMLElement>('.image-preview-card')?.dataset.packetId).toBe(
      'second'
    )
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:image-1')
    dialog.close()
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:image-2')
  })

  it('keeps the selected image when the live list is reordered and returns to overview if removed', async () => {
    const first = imagePacket('first', 'https://example.com/first.png')
    const second = imagePacket('second', 'https://example.com/second.png')
    const newest = imagePacket('newest', 'https://example.com/newest.png')
    const dialog = new ImagePreviewDialog({
      packets: [first, second],
      loadBodies: vi.fn().mockResolvedValue(body),
      onLocate: vi.fn(),
      onClose: vi.fn()
    })

    dialog.show()
    await vi.waitFor(() => {
      expect(document.querySelectorAll('.image-preview-card__image')).toHaveLength(2)
    })
    document
      .querySelector<HTMLButtonElement>('.image-preview-card[data-packet-id="second"]')!
      .click()

    dialog.updatePackets([newest, first, second])
    expect(document.querySelector('.image-preview-single__counter')?.textContent).toBe('3 / 3')
    expect(document.querySelector('.image-preview-single__identity strong')?.textContent).toBe(
      'second.png'
    )

    dialog.updatePackets([newest, first])
    expect(document.querySelector('.image-preview-grid')).not.toBeNull()
    expect(document.querySelectorAll('.image-preview-card')).toHaveLength(2)
    dialog.close()
  })

  it('skips re-rendering entirely when a live batch carries no changes', async () => {
    const loadBodies = vi.fn().mockResolvedValue(body)
    const dialog = new ImagePreviewDialog({
      packets: [
        imagePacket('first', 'https://example.com/assets/first.png'),
        imagePacket('second', 'https://example.com/assets/second.png')
      ],
      loadBodies,
      onLocate: vi.fn(),
      onClose: vi.fn()
    })

    dialog.show()
    await vi.waitFor(() => {
      expect(document.querySelectorAll('.image-preview-card__image')).toHaveLength(2)
    })
    const imagesBefore = Array.from(
      document.querySelectorAll<HTMLImageElement>('.image-preview-card__image')
    )

    // Repeated identical snapshots (fresh objects, as live batches deliver).
    dialog.updatePackets([
      imagePacket('first', 'https://example.com/assets/first.png'),
      imagePacket('second', 'https://example.com/assets/second.png')
    ])
    dialog.updatePackets([
      imagePacket('first', 'https://example.com/assets/first.png'),
      imagePacket('second', 'https://example.com/assets/second.png')
    ])

    const imagesAfter = Array.from(
      document.querySelectorAll<HTMLImageElement>('.image-preview-card__image')
    )
    expect(imagesAfter).toEqual(imagesBefore)
    expect(loadBodies).toHaveBeenCalledTimes(2)
    expect(URL.createObjectURL).toHaveBeenCalledTimes(2)
    dialog.close()
  })

  it('keeps the single-image stage and scroll position when unrelated packets arrive', async () => {
    const dialog = new ImagePreviewDialog({
      packets: [
        imagePacket('first', 'https://example.com/first.png'),
        imagePacket('second', 'https://example.com/second.png')
      ],
      loadBodies: vi.fn().mockResolvedValue(body),
      onLocate: vi.fn(),
      onClose: vi.fn()
    })

    dialog.show()
    await vi.waitFor(() => {
      expect(document.querySelectorAll('.image-preview-card__image')).toHaveLength(2)
    })
    document
      .querySelector<HTMLButtonElement>('.image-preview-card[data-packet-id="second"]')!
      .click()
    const imageBefore = document.querySelector<HTMLImageElement>('.image-preview-single__image')
    const stageBefore = document.querySelector<HTMLElement>('.image-preview-single__stage')
    expect(imageBefore).not.toBeNull()
    stageBefore!.scrollLeft = 120

    dialog.updatePackets([
      imagePacket('newest', 'https://example.com/newest.png'),
      imagePacket('first', 'https://example.com/first.png'),
      imagePacket('second', 'https://example.com/second.png')
    ])

    expect(document.querySelector('.image-preview-single__counter')?.textContent).toBe('3 / 3')
    expect(document.querySelector('.image-preview-single__image')).toBe(imageBefore)
    expect(document.querySelector('.image-preview-single__stage')).toBe(stageBefore)
    expect(stageBefore!.scrollLeft).toBe(120)
    dialog.close()
  })

  it('keeps per-image failures isolated and supports the empty state', async () => {
    const loadBodies = vi
      .fn<(packetId: string) => Promise<PacketBodies>>()
      .mockImplementation(async (packetId) => {
        if (packetId === 'failed') throw new Error('missing')
        return body
      })
    const dialog = new ImagePreviewDialog({
      packets: [
        imagePacket('ready', 'https://example.com/ready.png'),
        imagePacket('failed', 'https://example.com/failed.png')
      ],
      loadBodies,
      onLocate: vi.fn(),
      onClose: vi.fn()
    })
    dialog.show()

    await vi.waitFor(() => {
      expect(document.querySelectorAll('.image-preview-card__image')).toHaveLength(1)
      expect(document.querySelector('.image-preview-status--error')?.textContent).toContain(
        'Failed to load'
      )
    })
    dialog.close()

    const empty = new ImagePreviewDialog({
      packets: [],
      loadBodies: vi.fn(),
      onLocate: vi.fn(),
      onClose: vi.fn()
    })
    empty.show()
    expect(document.querySelector('.image-preview-empty')?.textContent).toContain(
      'No images in the current request list'
    )
    empty.close()
  })
})
