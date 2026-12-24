/**
 * macOS 内置语音输入（本机 Speech 框架）：
 * 经 LaunchServices（open -n）以独立 App 拉起已签名公证的 VoiceHelper.app，
 * 使其拥有独立的 TCC 权限主体，再通过本地 Unix Socket 以 NDJSON 双向通信。
 */
import crypto from 'crypto';
import fs from 'fs';
import net from 'net';
import os from 'os';
import path from 'path';
import readline from 'readline';
import { spawn } from 'child_process';
import { WEBUI_HOME } from '../semaRoot';
import { SERVER_EVENTS } from '../../../shared/protocol';
import type { Subscriber } from '../sessions';

/** 宿主侧语音输入事件 */
export type VoiceHostEvent =
  | { type: 'state'; runId?: string; state: 'preparing' | 'listening' | 'idle' }
  | { type: 'partial'; runId?: string; text: string }
  | { type: 'level'; runId?: string; value: number }
  | { type: 'final'; runId?: string; text: string }
  | { type: 'error'; runId?: string; code: string; message: string };

type SessionPhase = 'preparing' | 'connecting' | 'listening' | 'stopping' | 'closed';

interface ActiveSession {
  runId?: string;
  phase: SessionPhase;
  server?: net.Server;
  socketPath?: string;
  socket?: net.Socket;
  rl?: readline.Interface;
  pid?: number;
  killTimer?: NodeJS.Timeout;
  connectTimer?: NodeJS.Timeout;
  errorEmitted: boolean;
  done: boolean;
}

const STABLE_APP_NAME = 'SemaCodeVoiceHelper.app';
/** Unix Domain Socket sun_path 在 macOS 上限为 104 字节，留足余量 */
const MAX_UNIX_SOCKET_PATH = 96;
/** VoiceHelper.app 的 LSMinimumSystemVersion / minos 均为 macOS 12.0，对应 Darwin 21 */
const MIN_DARWIN_MAJOR = 21;

/** 重点词提示列表：传递给 macOS Speech 的 contextualStrings，修改后无需重编 Swift */
export const VOICE_CONTEXTUAL_TERMS: readonly string[] = [
  // AI / Sema 核心词
  'Sema',
  'SemaWork',
  'Sema Code',
  'MCP',
  'Agent',
  'Skill',
  'Hook',
  'Subagent',
  'Plan',
  'Prompt',
  'Token',
  'Context',
  'Rule',
  'Memory',
  // Git / 协作高频词
  'Git',
  'Commit',
  'Branch',
  'Merge',
  'Rebase',
  'Diff',
  'GitHub',
  // 编码 / 排障高频词
  'Bug',
  'Debug',
  'Mock',
  'demo',
  'Build',
  'Compile',
  // 技术栈 / 组件
  'WebUI',
  'Terminal',
  'JSON',
  'Markdown',
  'README',
  'TypeScript',
  'Docker',
];

function resolveBundledApp(): string | null {
  const candidates = [
    path.join(__dirname, 'resources', 'macos-voice-helper', 'VoiceHelper.app'),
    path.join(__dirname, '..', '..', 'resources', 'macos-voice-helper', 'VoiceHelper.app'),
  ];
  for (const app of candidates) {
    if (fs.existsSync(path.join(app, 'Contents', 'MacOS', 'VoiceHelper'))) return app;
  }
  return null;
}

export class MacVoiceInput {
  private active: ActiveSession | null = null;
  private preparedAppPath: string | null = null;

  constructor(
    private readonly storageDir: string,
    private readonly emit: (event: VoiceHostEvent) => void,
  ) {}

  public isSupported(): boolean {
    return process.platform === 'darwin'
      && parseDarwinMajor() >= MIN_DARWIN_MAJOR
      && resolveBundledApp() !== null;
  }

  public async start(runId?: string): Promise<void> {
    if (!this.isSupported()) {
      this.emit({ type: 'error', runId, code: 'unsupported', message: 'Voice input is only supported on local macOS 12+ desktop' });
      return;
    }
    if (this.active) {
      this.terminateSession(this.active);
      this.active = null;
    }
    const session: ActiveSession = {
      runId,
      phase: 'preparing',
      errorEmitted: false,
      done: false,
    };
    this.active = session;
    this.emit({ type: 'state', runId: session.runId, state: 'preparing' });

    let appPath: string;
    try {
      appPath = this.prepareApp();
    } catch (error) {
      if (this.active === session) {
        this.emitError(session, 'helper_prepare_failed', error instanceof Error ? error.message : String(error));
        this.finishSession(session);
      }
      return;
    }

    const socketPath = buildSocketPath();
    const server = net.createServer((socket) => this.handleConnection(session, socket));
    try {
      await listenServer(server, socketPath);
    } catch (error) {
      try { server.close(); } catch { /* ignore */ }
      try { fs.rmSync(socketPath, { force: true }); } catch { /* ignore */ }
      if (this.active === session) {
        this.emitError(session, 'helper_prepare_failed', error instanceof Error ? error.message : String(error));
        this.finishSession(session);
      }
      return;
    }
    session.server = server;
    session.socketPath = socketPath;
    if (this.active !== session) {
      this.cleanupSession(session);
      return;
    }
    if (session.phase === 'stopping') {
      this.finishSession(session);
      return;
    }
    session.phase = 'connecting';

    session.connectTimer = setTimeout(() => {
      if (this.active !== session || session.socket) return;
      this.emitError(session, 'helper_failed', 'VoiceHelper did not start');
      this.finishSession(session);
    }, 10000);

    try {
      const args = ['-n', appPath, '--args', '--socket', socketPath];
      if (VOICE_CONTEXTUAL_TERMS.length > 0) {
        args.push('--hints', JSON.stringify(VOICE_CONTEXTUAL_TERMS));
      }
      const launcher = spawn('/usr/bin/open', args, { stdio: 'ignore' });
      launcher.on('error', (error) => {
        if (this.active !== session) return;
        this.emitError(session, 'helper_failed', error.message);
        this.finishSession(session);
      });
      launcher.on('exit', (code) => {
        if (code && code !== 0 && this.active === session && !session.socket) {
          this.emitError(session, 'helper_failed', `open exited with code ${code}`);
          this.finishSession(session);
        }
      });
    } catch (error) {
      this.emitError(session, 'helper_failed', error instanceof Error ? error.message : String(error));
      this.finishSession(session);
    }
  }

  public stop(runId?: string): void {
    const session = this.active;
    if (!session || session.phase === 'closed') return;
    if (runId && session.runId && session.runId !== runId) return;
    session.phase = 'stopping';
    if (!session.socket) {
      if (!session.server) {
        this.finishSession(session);
        return;
      }
      this.armForceStopTimer(session, 2000);
      return;
    }
    this.sendStop(session);
  }

  public cancel(runId?: string): void {
    const session = this.active;
    if (!session || session.phase === 'closed') return;
    if (runId && session.runId && session.runId !== runId) return;
    const socket = session.socket;
    if (socket && !socket.destroyed && socket.writable) {
      try { socket.write('cancel\n'); } catch { /* ignore */ }
    }
    this.active = null;
    this.terminateSession(session);
    this.emit({ type: 'state', runId: session.runId, state: 'idle' });
  }

  public dispose(): void {
    const session = this.active;
    this.active = null;
    if (session) this.terminateSession(session);
  }

  private handleConnection(session: ActiveSession, socket: net.Socket): void {
    if (this.active !== session || session.socket) {
      socket.destroy();
      return;
    }
    session.socket = socket;
    if (session.connectTimer) {
      clearTimeout(session.connectTimer);
      session.connectTimer = undefined;
    }
    const rl = readline.createInterface({ input: socket });
    session.rl = rl;
    const onError = (error: Error) => {
      if (this.active !== session) return;
      if (session.phase !== 'stopping') {
        this.emitError(session, 'helper_failed', error.message);
      }
      this.finishSession(session);
    };
    rl.on('error', onError);
    rl.on('line', (line) => {
      if (this.active !== session) return;
      let msg: any;
      try {
        msg = JSON.parse(line);
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object') return;
      switch (msg.type) {
        case 'pid':
          if (typeof msg.pid === 'number' && Number.isFinite(msg.pid)) session.pid = msg.pid;
          break;
        case 'status':
          if (msg.stage === 'permissions' && session.phase !== 'stopping') {
            this.emit({ type: 'state', runId: session.runId, state: 'preparing' });
          }
          break;
        case 'listening':
          if (session.phase === 'stopping') {
            this.sendStop(session);
          } else {
            session.phase = 'listening';
            this.emit({ type: 'state', runId: session.runId, state: 'listening' });
          }
          break;
        case 'partial':
          if (typeof msg.text === 'string') this.emit({ type: 'partial', runId: session.runId, text: msg.text });
          break;
        case 'level':
          if (typeof msg.value === 'number' && Number.isFinite(msg.value)) {
            this.emit({ type: 'level', runId: session.runId, value: Math.max(0, Math.min(1, msg.value)) });
          }
          break;
        case 'final':
          if (typeof msg.text === 'string') this.emit({ type: 'final', runId: session.runId, text: msg.text });
          break;
        case 'error':
          this.emitError(session, String(msg.code || 'failed'), String(msg.message || ''));
          break;
        case 'done':
          session.done = true;
          break;
      }
    });
    const onGone = () => {
      if (this.active !== session) return;
      if (!session.done && !session.errorEmitted && session.phase !== 'stopping') {
        this.emitError(session, 'helper_failed', 'VoiceHelper exited unexpectedly');
      }
      this.finishSession(session);
    };
    socket.on('close', onGone);
    socket.on('error', onError);
    if (session.phase === 'stopping') this.sendStop(session);
  }

  private sendStop(session: ActiveSession): void {
    const socket = session.socket;
    if (socket && !socket.destroyed && socket.writable) {
      try { socket.write('stop\n'); } catch { /* ignore */ }
    }
    this.armForceStopTimer(session, 3000);
  }

  private armForceStopTimer(session: ActiveSession, delayMs: number): void {
    if (session.killTimer) return;
    session.killTimer = setTimeout(() => {
      if (this.active !== session) return;
      this.killHelperProcess(session, 'SIGKILL');
      this.finishSession(session);
    }, delayMs);
  }

  private killHelperProcess(session: ActiveSession, signal: NodeJS.Signals): void {
    if (!session.pid) return;
    try { process.kill(session.pid, signal); } catch { /* ignore */ }
  }

  private terminateSession(session: ActiveSession): void {
    session.phase = 'closed';
    this.killHelperProcess(session, 'SIGTERM');
    this.cleanupSession(session);
  }

  private cleanupSession(session: ActiveSession): void {
    session.phase = 'closed';
    if (session.killTimer) {
      clearTimeout(session.killTimer);
      session.killTimer = undefined;
    }
    if (session.connectTimer) {
      clearTimeout(session.connectTimer);
      session.connectTimer = undefined;
    }
    if (session.rl) {
      session.rl.removeAllListeners();
      try { session.rl.close(); } catch { /* ignore */ }
      session.rl = undefined;
    }
    if (session.socket) {
      session.socket.removeAllListeners();
      try { session.socket.destroy(); } catch { /* ignore */ }
      session.socket = undefined;
    }
    if (session.server) {
      try { session.server.close(); } catch { /* ignore */ }
      session.server = undefined;
    }
    if (session.socketPath) {
      try { fs.rmSync(session.socketPath, { force: true }); } catch { /* ignore */ }
      session.socketPath = undefined;
    }
  }

  private finishSession(session: ActiveSession): void {
    if (this.active !== session) return;
    this.active = null;
    this.cleanupSession(session);
    this.emit({ type: 'state', runId: session.runId, state: 'idle' });
  }

  private emitError(session: ActiveSession, code: string, message: string): void {
    session.errorEmitted = true;
    this.emit({ type: 'error', runId: session.runId, code, message });
  }

  private prepareApp(): string {
    if (this.preparedAppPath && fs.existsSync(path.join(this.preparedAppPath, 'Contents', 'MacOS', 'VoiceHelper'))) {
      return this.preparedAppPath;
    }
    const bundledApp = resolveBundledApp();
    if (!bundledApp) {
      throw new Error('VoiceHelper.app is missing from resources');
    }
    const bundledBin = path.join(bundledApp, 'Contents', 'MacOS', 'VoiceHelper');
    const bundledPlist = path.join(bundledApp, 'Contents', 'Info.plist');

    // 复制到 ~/.sema/webui/voice-helper 固定路径：升级路径变化后，若二进制未变可复用既有 TCC 授权；
    // 版本标记放在父目录，不向 .app 内部写入任何文件以保持签名完整
    const targetDir = path.join(this.storageDir, 'voice-helper');
    const targetApp = path.join(targetDir, STABLE_APP_NAME);
    const targetBin = path.join(targetApp, 'Contents', 'MacOS', 'VoiceHelper');
    const marker = path.join(targetDir, 'version.txt');

    const hash = fingerprint([bundledBin, bundledPlist]);
    if (!fs.existsSync(targetBin) || safeRead(marker) !== hash) {
      fs.mkdirSync(targetDir, { recursive: true });
      fs.rmSync(targetApp, { recursive: true, force: true });
      fs.cpSync(bundledApp, targetApp, { recursive: true });
      fs.chmodSync(targetBin, 0o755);
      fs.writeFileSync(marker, hash);
    }
    this.preparedAppPath = targetApp;
    return targetApp;
  }
}

/**
 * 服务端语音会话控制器（进程级单例）：
 * 维护当前活跃的 WS 订阅者 + scopeKey（sessionId 或草稿键）+ runId，
 * 仅向发起方推送事件；新听写抢占旧听写、WS 断连自动收尾。
 */
export class MacVoiceController {
  private readonly voice: MacVoiceInput;
  private owner: { sub: Subscriber; scopeKey: string; runId: string } | null = null;

  constructor(storageDir: string = WEBUI_HOME) {
    this.voice = new MacVoiceInput(storageDir, (event) => this.forward(event));
  }

  public isSupported(): boolean {
    return this.voice.isSupported();
  }

  public start(sub: Subscriber, scopeKey: string, runId?: string): boolean {
    const rid = runId || crypto.randomUUID();
    if (!this.voice.isSupported()) {
      sub.send({ event: SERVER_EVENTS.voiceState, data: { scopeKey, runId: rid, state: 'idle' } });
      return false;
    }
    // 抢占旧会话：先通知旧发起方复位 UI，再启动新会话
    const prev = this.owner;
    if (prev && (prev.sub !== sub || prev.scopeKey !== scopeKey || prev.runId !== rid)) {
      prev.sub.send({ event: SERVER_EVENTS.voiceState, data: { scopeKey: prev.scopeKey, runId: prev.runId, state: 'idle' } });
    }
    this.owner = { sub, scopeKey, runId: rid };
    void this.voice.start(rid);
    return true;
  }

  public stop(sub: Subscriber, scopeKey?: string, runId?: string): boolean {
    const cur = this.owner;
    if (!cur || cur.sub !== sub) return false;
    if (runId && cur.runId !== runId) return false;
    if (scopeKey && cur.scopeKey !== scopeKey) return false;
    this.voice.stop(runId ?? cur.runId);
    return true;
  }

  public cancel(sub: Subscriber, scopeKey?: string, runId?: string): boolean {
    const cur = this.owner;
    if (!cur || cur.sub !== sub) return false;
    if (runId && cur.runId !== runId) return false;
    if (scopeKey && cur.scopeKey !== scopeKey) return false;
    this.voice.cancel(runId ?? cur.runId);
    return true;
  }

  public onSubscriberClose(sub: Subscriber): void {
    if (this.owner?.sub === sub) {
      this.owner = null;
      this.voice.dispose();
    }
  }

  public dispose(): void {
    this.owner = null;
    this.voice.dispose();
  }

  private forward(event: VoiceHostEvent): void {
    const cur = this.owner;
    if (!cur) return;
    const runId = event.runId ?? cur.runId;
    if (runId !== cur.runId) return;
    const scopeKey = cur.scopeKey;
    switch (event.type) {
      case 'state':
        cur.sub.send({ event: SERVER_EVENTS.voiceState, data: { scopeKey, runId, state: event.state } });
        if (event.state === 'idle' && this.owner?.runId === runId) {
          this.owner = null;
        }
        break;
      case 'partial':
        cur.sub.send({ event: SERVER_EVENTS.voicePartial, data: { scopeKey, runId, text: event.text } });
        break;
      case 'level':
        cur.sub.send({ event: SERVER_EVENTS.voiceLevel, data: { scopeKey, runId, value: event.value } });
        break;
      case 'final':
        cur.sub.send({ event: SERVER_EVENTS.voiceFinal, data: { scopeKey, runId, text: event.text } });
        break;
      case 'error':
        cur.sub.send({ event: SERVER_EVENTS.voiceError, data: { scopeKey, runId, code: event.code, message: event.message } });
        break;
    }
  }
}

function parseDarwinMajor(release: string = os.release()): number {
  const first = release.split('.')[0];
  if (!first || !/^\d+$/.test(first)) return 0;
  return Number(first);
}

function buildSocketPath(): string {
  const fileName = `sema-v-${process.pid}-${Date.now().toString(36)}-${crypto.randomBytes(3).toString('hex')}.sock`;
  const userTmp = path.join(os.tmpdir(), fileName);
  return Buffer.byteLength(userTmp) <= MAX_UNIX_SOCKET_PATH ? userTmp : `/tmp/${fileName}`;
}

function listenServer(server: net.Server, socketPath: string): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const onError = (error: Error) => {
      server.removeListener('listening', onListening);
      reject(error);
    };
    const onListening = () => {
      server.removeListener('error', onError);
      resolve();
    };
    server.once('error', onError);
    server.once('listening', onListening);
    server.listen(socketPath);
  });
}

function safeRead(filePath: string): string {
  try {
    return fs.readFileSync(filePath, 'utf8');
  } catch {
    return '';
  }
}

function fingerprint(files: string[]): string {
  const hash = crypto.createHash('sha1');
  for (const file of files) {
    hash.update(path.basename(file));
    try {
      hash.update(fs.readFileSync(file));
    } catch { /* ignore */ }
  }
  return hash.digest('hex').slice(0, 16);
}
