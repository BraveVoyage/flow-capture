import {
  CaptureHealth,
  PacketBatchEvent,
  PacketBodies,
  PacketFilter,
  PacketMetadata,
  PacketSnapshot,
  ProxyStatus,
  ApiResponse,
  LogSettings,
  LogStorageStatus,
  MediaPreviewSettings,
  WebSocketFrame
} from '../main/types/proxy'
import { CertInstallResult } from '../main/proxy/cert-installer'
import { AppMenuCommand } from '../main/types/app-menu'
import {
  BodyProcessorConfig,
  BodyProcessorContext,
  BodyProcessorResult,
  BodyProcessorTestInput
} from '../main/types/body-processor'
import type { McpStatus, McpTransport } from '../main/types/mcp'

interface ProxyAPI {
  start(port: number): Promise<ApiResponse<null>>
  stop(): Promise<ApiResponse<null>>
  getStatus(): Promise<ApiResponse<ProxyStatus>>
  getPackets(filter?: PacketFilter): Promise<ApiResponse<PacketSnapshot>>
  getPacketBody(id: string): Promise<ApiResponse<PacketBodies>>
  getWsFrames(id: string): Promise<ApiResponse<WebSocketFrame[]>>
  clear(): Promise<ApiResponse<{ generation: number }>>
  getCertPath(): Promise<ApiResponse<string | null>>
  prepareCert(): Promise<ApiResponse<string>>
  installCert(): Promise<ApiResponse<CertInstallResult>>
  revealCert(): Promise<ApiResponse<null>>
  setLocalHttpsIntercept(enabled: boolean): Promise<ApiResponse<null>>
  setLanHttpsIntercept(enabled: boolean): Promise<ApiResponse<null>>
  setLocalCapture(enabled: boolean): Promise<ApiResponse<null>>
  setLanAccess(enabled: boolean): Promise<ApiResponse<null>>
  getLanIp(): Promise<ApiResponse<string | null>>
  sendRequest(command: string): Promise<ApiResponse<PacketMetadata>>
  onPacket(callback: (event: PacketBatchEvent) => void): () => void
  onWsFrame(callback: (data: { packetId: string; frame: WebSocketFrame }) => void): () => void
  onWsClose(
    callback: (data: {
      packetId: string
      duration: number
      closeCode?: number
      closeReason?: string
    }) => void
  ): () => void
  onCaptureHealth(callback: (health: CaptureHealth) => void): () => void
  onStatusChange(callback: (status: ProxyStatus) => void): () => void
}

interface MediaPreviewAPI {
  getSettings(): Promise<ApiResponse<MediaPreviewSettings>>
  setMemoryLimit(valueMiB: 5 | 10 | 20 | 50): Promise<ApiResponse<MediaPreviewSettings>>
  setStreamLarge(enabled: boolean): Promise<ApiResponse<MediaPreviewSettings>>
}

interface BodyProcessorAPI {
  getConfig(): Promise<ApiResponse<BodyProcessorConfig>>
  saveConfig(
    config: Omit<BodyProcessorConfig, 'revision'>
  ): Promise<ApiResponse<BodyProcessorConfig>>
  process(context: BodyProcessorContext): Promise<ApiResponse<BodyProcessorResult>>
  test(input: BodyProcessorTestInput): Promise<ApiResponse<BodyProcessorResult>>
}

interface LogsAPI {
  getDir(): Promise<ApiResponse<string>>
  reveal(): Promise<ApiResponse<null>>
  getSettings(): Promise<ApiResponse<LogSettings>>
  getStorageStatus(): Promise<ApiResponse<LogStorageStatus>>
  setPersist(enabled: boolean): Promise<ApiResponse<null>>
  setRetention(days: number): Promise<ApiResponse<null>>
  setMediaBodies(enabled: boolean): Promise<ApiResponse<null>>
  setMaxDiskUsage(valueMiB: number): Promise<ApiResponse<LogStorageStatus>>
}

interface McpAPI {
  getStatus(): Promise<ApiResponse<McpStatus>>
  setEnabled(enabled: boolean): Promise<ApiResponse<McpStatus>>
  setPort(port: number): Promise<ApiResponse<McpStatus>>
  getConnectionConfig(transport: McpTransport): Promise<ApiResponse<string>>
  rotateToken(): Promise<ApiResponse<null>>
  testConnection(): Promise<ApiResponse<{ toolCount: number }>>
}

interface AppMenuAPI {
  onCommand(callback: (command: AppMenuCommand) => void): () => void
}

declare global {
  interface Window {
    api: {
      proxy: ProxyAPI
      mediaPreview: MediaPreviewAPI
      bodyProcessor: BodyProcessorAPI
      logs: LogsAPI
      mcp: McpAPI
      appMenu: AppMenuAPI
    }
  }
}
