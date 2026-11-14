import type { BodyEncoding, PacketBodies, PacketMetadata } from '../../main/types/proxy'
import { getHeader } from '../src/http-utils'
import { mimeOf } from '../src/resource-type'

export type PreviewMediaKind = 'image' | 'audio' | 'video'

export interface PreviewMedia {
  kind: PreviewMediaKind
  mime: string
}

export type MediaPreviewFailure =
  | 'ranges-unavailable'
  | 'ranges-too-large'
  | 'ranges-incomplete'
  | 'truncated'
  | 'body-unavailable'
  | 'decode-failed'
  | 'file-too-large'
  | 'cache-full'
  | 'cache-unavailable'
  | 'cache-evicted'

export type MediaPreviewPayload =
  | {
      ok: true
      source: 'inline'
      mime: string
      content: BlobPart
      size: number
      reconstructedSegments?: number
    }
  | {
      ok: true
      source: 'stream'
      mime: string
      url: string
      size: number
      reconstructedSegments?: number
    }
  | {
      ok: false
      reason: MediaPreviewFailure
      mime: string
      size: number
      capturedSize?: number
      segmentCount?: number
    }

const MEDIA_BY_EXTENSION: Record<string, PreviewMedia> = {
  png: { kind: 'image', mime: 'image/png' },
  jpg: { kind: 'image', mime: 'image/jpeg' },
  jpeg: { kind: 'image', mime: 'image/jpeg' },
  gif: { kind: 'image', mime: 'image/gif' },
  webp: { kind: 'image', mime: 'image/webp' },
  svg: { kind: 'image', mime: 'image/svg+xml' },
  ico: { kind: 'image', mime: 'image/x-icon' },
  bmp: { kind: 'image', mime: 'image/bmp' },
  avif: { kind: 'image', mime: 'image/avif' },
  mp4: { kind: 'video', mime: 'video/mp4' },
  webm: { kind: 'video', mime: 'video/webm' },
  mov: { kind: 'video', mime: 'video/quicktime' },
  m4v: { kind: 'video', mime: 'video/x-m4v' },
  ogv: { kind: 'video', mime: 'video/ogg' },
  mp3: { kind: 'audio', mime: 'audio/mpeg' },
  wav: { kind: 'audio', mime: 'audio/wav' },
  ogg: { kind: 'audio', mime: 'audio/ogg' },
  m4a: { kind: 'audio', mime: 'audio/mp4' },
  aac: { kind: 'audio', mime: 'audio/aac' },
  flac: { kind: 'audio', mime: 'audio/flac' },
  opus: { kind: 'audio', mime: 'audio/opus' }
}

export function mediaFromPacket(packet: PacketMetadata): PreviewMedia | null {
  const mime = mimeOf(getHeader(packet.responseHeaders, 'content-type'))
  if (mime.startsWith('image/')) return { kind: 'image', mime }
  if (mime.startsWith('audio/')) return { kind: 'audio', mime }
  if (mime.startsWith('video/')) return { kind: 'video', mime }

  let pathname = packet.url
  try {
    pathname = new URL(packet.url).pathname
  } catch {
    pathname = packet.url.split(/[?#]/, 1)[0]
  }
  const extension = pathname.slice(pathname.lastIndexOf('.') + 1).toLowerCase()
  return MEDIA_BY_EXTENSION[extension] ?? null
}

function decodeBase64(value: string): ArrayBuffer {
  const binary = atob(value)
  const bytes = new Uint8Array(binary.length)
  for (let index = 0; index < binary.length; index++) bytes[index] = binary.charCodeAt(index)
  return bytes.buffer as ArrayBuffer
}

export function resolveMediaPreviewPayload(
  packet: PacketMetadata,
  bodies: PacketBodies,
  media: PreviewMedia
): MediaPreviewPayload {
  const contentRange = getHeader(packet.responseHeaders, 'content-range')
  const requiresReconstruction =
    packet.statusCode === 206 || packet.statusCode === 304 || Boolean(contentRange)
  const mediaPreview = bodies.mediaPreview
  const size = mediaPreview?.totalSize ?? packet.responseBodySize ?? 0

  if (requiresReconstruction && !mediaPreview) {
    return { ok: false, reason: 'ranges-unavailable', mime: media.mime, size }
  }
  if (mediaPreview?.status === 'too-large') {
    return { ok: false, reason: 'ranges-too-large', mime: media.mime, size }
  }
  if (
    mediaPreview?.status === 'file-too-large' ||
    mediaPreview?.status === 'cache-full' ||
    mediaPreview?.status === 'cache-unavailable' ||
    mediaPreview?.status === 'cache-evicted'
  ) {
    return { ok: false, reason: mediaPreview.status, mime: media.mime, size }
  }
  if (mediaPreview?.status === 'invalid') {
    return { ok: false, reason: 'ranges-unavailable', mime: media.mime, size }
  }
  if (mediaPreview?.status === 'incomplete') {
    return {
      ok: false,
      reason: 'ranges-incomplete',
      mime: media.mime,
      size,
      capturedSize: mediaPreview.capturedSize,
      segmentCount: mediaPreview.segmentCount
    }
  }
  if (mediaPreview?.status === 'complete' && mediaPreview.streamUrl) {
    return {
      ok: true,
      source: 'stream',
      mime: media.mime,
      url: mediaPreview.streamUrl,
      size,
      reconstructedSegments: mediaPreview.segmentCount
    }
  }
  if (!requiresReconstruction && (bodies.responseBodyTruncated ?? packet.responseBodyTruncated)) {
    return { ok: false, reason: 'truncated', mime: media.mime, size }
  }

  const body = mediaPreview?.body ?? bodies.responseBody
  const encoding: BodyEncoding | undefined = mediaPreview
    ? 'base64'
    : (bodies.responseBodyEncoding ?? packet.responseBodyEncoding)
  if (!body || (encoding !== 'base64' && encoding !== 'utf8')) {
    return { ok: false, reason: 'body-unavailable', mime: media.mime, size }
  }
  if (encoding === 'utf8' && media.mime !== 'image/svg+xml') {
    return { ok: false, reason: 'decode-failed', mime: media.mime, size }
  }

  try {
    return {
      ok: true,
      source: 'inline',
      mime: media.mime,
      content: encoding === 'base64' ? decodeBase64(body) : body,
      size,
      reconstructedSegments: mediaPreview?.segmentCount
    }
  } catch {
    return { ok: false, reason: 'decode-failed', mime: media.mime, size }
  }
}
