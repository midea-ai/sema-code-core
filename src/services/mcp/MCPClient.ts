/**
 * MCP 客户端 - 负责与单个 MCP Server 的通信
 */

import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js'
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js'
import {
  MCPServerConfig,
  MCPServerCapabilities,
  MCPToolResult,
  MCPServerStatus,
  MCPToolDefinition
} from '../../types/mcp'
import { logDebug, logError } from '../../util/log'
import { t } from '../../util/i18n'
import { readInitialCwd } from '../../util/cwd'

type McpTransport = StdioClientTransport | SSEClientTransport | StreamableHTTPClientTransport

/** server 进度通知（notifications/progress 的 params，去掉 progressToken） */
export interface MCPProgress {
  progress: number
  total?: number
  message?: string
}

export class MCPClient {
  private client: Client
  private transport: McpTransport | null = null
  private _status: MCPServerStatus = 'disconnected'
  private _capabilities: MCPServerCapabilities | null = null

  constructor(private config: MCPServerConfig) {
    this.client = new Client(
      {
        name: 'sema-core',
        version: '1.0.0'
      },
      {
        capabilities: {}
      }
    )
  }

  get status(): MCPServerStatus {
    return this._status
  }

  get capabilities(): MCPServerCapabilities | null {
    return this._capabilities
  }

  /** 连接超时时间 (ms) */
  private static readonly CONNECT_TIMEOUT = 30000

  /**
   * 连接到 MCP Server
   */
  async connect(): Promise<void> {
    try {
      this._status = 'connecting'

      // 根据传输类型创建 transport
      this.transport = this.createTransport()

      // 带超时的连接
      await this.withTimeout(
        this.client.connect(this.transport),
        MCPClient.CONNECT_TIMEOUT,
        t('mcp.connectTimeout', { seconds: MCPClient.CONNECT_TIMEOUT / 1000 })
      )

      // 获取能力（也需要超时保护）
      await this.withTimeout(
        this.fetchCapabilities(),
        MCPClient.CONNECT_TIMEOUT,
        t('mcp.capabilitiesTimeout', { seconds: MCPClient.CONNECT_TIMEOUT / 1000 })
      )

      this._status = 'connected'
      logDebug(`MCP Server [${this.config.name}] 连接成功`)
    } catch (error) {
      this._status = 'error'
      const errorMsg = error instanceof Error ? error.message : String(error)
      logError(`MCP Server [${this.config.name}] 连接失败: ${errorMsg}`)
      // 超时或失败时关掉 transport：stdio 方式已 spawn 的子进程否则会一直活着
      try {
        await this.transport?.close()
      } catch {
        // 忽略清理错误
      }
      this.transport = null
      throw error
    }
  }

  /**
   * 带超时的 Promise 包装
   */
  private async withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    let timeoutId: NodeJS.Timeout
    const timeoutPromise = new Promise<never>((_, reject) => {
      timeoutId = setTimeout(() => reject(new Error(message)), ms)
    })
    try {
      return await Promise.race([promise, timeoutPromise])
    } finally {
      clearTimeout(timeoutId!)
    }
  }

  /**
   * 断开连接
   */
  async disconnect(): Promise<void> {
    if (this._status === 'disconnected') {
      return
    }

    this._status = 'disconnected'
    this._capabilities = null

    try {
      // 先尝试优雅关闭客户端
      if (this.client) {
        await this.withTimeout(
          this.client.close(),
          5000, // 5秒超时
          t('mcp.closeTimeout')
        )
      }
      logDebug(`MCP Server [${this.config.name}] 已断开`)
    } catch (error) {
      // 记录错误但不抛出，确保清理流程继续
      logError(`MCP Server [${this.config.name}] 断开失败: ${error}`)
    } finally {
      // 确保 transport 被清理
      try {
        if (this.transport) {
          // 对于 stdio transport，强制关闭可能仍在运行的子进程
          if (this.config.transport === 'stdio' && 'close' in this.transport) {
            ;(this.transport as any).close?.()
          }
          this.transport = null
        }
      } catch (transportError) {
        // 忽略 transport 清理错误
        logDebug(`Transport 清理错误 [${this.config.name}]: ${transportError}`)
      }
    }
  }

  /** 单次工具调用的空闲超时 (ms)：不可转后台场景（子代理 / disableBackgroundTasks）下的空闲超时；收到进度重新计时 */
  static readonly CALL_IDLE_TIMEOUT = 120000
  /** 允许转后台场景下的 SDK 层兜底超时 (ms)：前台由适配器按 1 分钟总耗时转后台，SDK 侧按空闲超时（有进度重置）做防僵尸连接的宽松兜底 */
  static readonly BG_CALL_IDLE_TIMEOUT = 30 * 60 * 1000

  /**
   * 调用 MCP 工具
   * signal：中断信号。SDK 收到后本地立即以 abort 拒绝本次调用，并向 server 发 notifications/cancelled；
   * server 是否真的停止取决于其实现，不停的话迟到的结果会被 SDK 丢弃
   * onprogress：server 发来的 notifications/progress。传了回调 SDK 才会在请求里带 progressToken，server 才会发
   * timeout：SDK 单次调用空闲超时（ms），默认 CALL_IDLE_TIMEOUT，收到进度重新计时
   */
  async callTool(
    toolName: string,
    args: Record<string, unknown>,
    opts?: { signal?: AbortSignal; onprogress?: (progress: MCPProgress) => void; timeout?: number },
  ): Promise<MCPToolResult> {
    if (this._status !== 'connected') {
      throw new Error(t('mcp.notConnected', { name: this.config.name }))
    }

    const result = await this.client.callTool(
      { name: toolName, arguments: args },
      undefined,
      {
        signal: opts?.signal,
        onprogress: opts?.onprogress,
        timeout: opts?.timeout ?? MCPClient.CALL_IDLE_TIMEOUT,
        resetTimeoutOnProgress: true,
      },
    )

    return {
      content: result.content as MCPToolResult['content'],
      isError: result.isError as boolean | undefined
    }
  }

  private createTransport(): McpTransport {
    switch (this.config.transport) {
      case 'stdio': {
        if (!this.config.command) {
          throw new Error(t('mcp.stdioNeedsCommand'))
        }
        const transport = new StdioClientTransport({
          command: this.config.command,
          args: this.config.args,
          env: this.config.env as Record<string, string> | undefined,
          // 显式传项目目录：宿主以线程跑 core 时进程 cwd 是宿主进程的目录，不能靠继承
          cwd: readInitialCwd(),
          // 必须 pipe 而不是 SDK 默认的 inherit：worker_threads 与宿主共享 OS 级 fd 2，
          // inherit 会把 MCP server 的 stderr 直接打印到 WebUI / CLI 等宿主终端
          stderr: 'pipe',
        })
        // 立刻消费 stderr 流（防止 64KB 管道缓冲区写满阻塞子进程），并转入 core debug 日志便于排障
        const stderrStream = transport.stderr
        if (stderrStream) {
          let buf = ''
          const MAX_BUF = 16 * 1024
          stderrStream.on('data', (chunk: Buffer | string) => {
            buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8')
            if (buf.length > MAX_BUF) buf = buf.slice(-MAX_BUF)
            const lines = buf.split(/\r?\n/)
            buf = lines.pop() ?? ''
            for (const line of lines) {
              if (line) logDebug(`[MCP:${this.config.name}] ${line}`)
            }
          })
          stderrStream.on('end', () => {
            if (buf) {
              logDebug(`[MCP:${this.config.name}] ${buf}`)
              buf = ''
            }
          })
          stderrStream.on('error', () => { /* 忽略关闭阶段的流错误 */ })
        }
        return transport
      }

      case 'sse':
        if (!this.config.url) {
          throw new Error(t('mcp.sseNeedsUrl'))
        }
        return new SSEClientTransport(new URL(this.config.url))

      case 'http':
        if (!this.config.url) {
          throw new Error(t('mcp.httpNeedsUrl'))
        }
        return new StreamableHTTPClientTransport(new URL(this.config.url), {
          requestInit: this.config.headers ? { headers: this.config.headers } : undefined
        })

      default:
        throw new Error(t('mcp.unsupportedTransport', { transport: String(this.config.transport) }))
    }
  }

  private async fetchCapabilities(): Promise<void> {
    try {
      const toolsResult = await this.client.listTools()
      this._capabilities = {
        tools: toolsResult.tools.map(tool => ({
          name: tool.name,
          description: tool.description,
          toolParams: {
            type: 'object' as const,
            properties: tool.inputSchema.properties as Record<string, any> | undefined,
            required: tool.inputSchema.required,
          },
          annotations: tool.annotations,
        }))
      }
    } catch {
      this._capabilities = { tools: [] }
    }
  }
}
