/**
 * Shared preview helpers for the media/image preview dialogs and the packet
 * detail preview tab. These were previously duplicated (verbatim) across
 * image-preview-dialog.ts, media-preview-dialog.ts and packet-detail.ts.
 */

import type { PacketMetadata } from '../../main/types/proxy'
import { i18n } from '../i18n'
import { formatBytes, getHeader } from '../src/http-utils'
import type { MediaPreviewFailure } from './media-preview'

/** Display name for a packet: last non-empty URL path segment, else the host. */
export function packetName(packet: PacketMetadata): string {
  try {
    const url = new URL(packet.url)
    return url.pathname.split('/').filter(Boolean).pop() || url.hostname
  } catch {
    const path = packet.url.split(/[?#]/, 1)[0]
    return path.split('/').filter(Boolean).pop() || packet.url
  }
}

/** Host (incl. port) for a packet; falls back to the raw URL when unparseable. */
export function packetHost(packet: PacketMetadata): string {
  try {
    return new URL(packet.url).host
  } catch {
    return packet.url
  }
}

/**
 * Identity of a packet's previewable payload. Used to detect when a listed
 * packet's response changed underneath an open preview dialog.
 */
export function packetFingerprint(packet: PacketMetadata): string {
  return [
    packet.url,
    packet.statusCode ?? '',
    packet.responseBodySize ?? '',
    packet.responseBodyEncoding ?? '',
    packet.responseBodyTruncated ? '1' : '0',
    getHeader(packet.responseHeaders, 'content-type') ?? '',
    getHeader(packet.responseHeaders, 'content-range') ?? ''
  ].join('\u0000')
}

/** Localized, human-readable explanation for a failed media preview. */
export function previewFailureMessage(
  reason: MediaPreviewFailure,
  details: { mime: string; size: number; capturedSize?: number; segmentCount?: number }
): string {
  const size = formatBytes(details.size)
  if (reason === 'ranges-too-large') {
    return i18n.t('packet.detail.mediaRangesTooLarge', { size })
  }
  if (reason === 'ranges-incomplete') {
    return i18n.t('packet.detail.mediaRangesIncomplete', {
      captured: formatBytes(details.capturedSize ?? 0),
      total: size,
      count: String(details.segmentCount ?? 0)
    })
  }
  if (reason === 'truncated') {
    return i18n.t('packet.detail.mediaTruncatedUnsupported', { size })
  }
  if (reason === 'body-unavailable') {
    return i18n.t('packet.detail.mediaBodyUnavailable', { size })
  }
  if (reason === 'decode-failed') {
    return i18n.t('packet.detail.mediaDecodeFailed', { type: details.mime })
  }
  if (reason === 'file-too-large') return i18n.t('packet.detail.mediaFileTooLarge', { size })
  if (reason === 'cache-full') return i18n.t('packet.detail.mediaCacheFull', { size })
  if (reason === 'cache-unavailable') return i18n.t('packet.detail.mediaCacheUnavailable')
  if (reason === 'cache-evicted') return i18n.t('packet.detail.mediaCacheEvicted')
  return i18n.t('packet.detail.mediaRangesUnavailable')
}

/** `m:ss` media duration, or `h:mm:ss` at an hour and beyond. */
export function formatMediaDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return ''
  const rounded = Math.round(seconds)
  const hours = Math.floor(rounded / 3600)
  const minutes = Math.floor((rounded % 3600) / 60)
  const remaining = rounded % 60
  if (hours > 0) {
    return `${hours}:${String(minutes).padStart(2, '0')}:${String(remaining).padStart(2, '0')}`
  }
  return `${minutes}:${String(remaining).padStart(2, '0')}`
}
