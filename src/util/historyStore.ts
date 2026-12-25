import * as fs from 'fs';
import * as path from 'path';
import { randomUUID } from 'crypto';
import type { Message } from '../types/message';
import type { HistoryData } from './history';
import { openLine, sealLine, secureName, resolveSecurePath, stripEnc, isEncName } from './cipher';
import { SemaError } from './errors';

export interface HistoryMeta extends Omit<HistoryData, 'messages' | 'goal'> {
  version: 2;
  sessionId: string;
  revision: number;
  historyEpoch: number;
  committedBytes: number;
  messageCount: number;
  lastMessageUuid: string | null;
  updatedAt: number;
  goal: HistoryData['goal'] | null;
}

interface InstallFile { source: string; target: string }
interface Rewrite { version: 1; sessionId: string; files: InstallFile[]; cleanup: string[] }

/** Fault injection at persistence boundaries; unused in production. */
export const __historyTestHooks: { afterStep?: (step: string) => void } = {};
const step = (name: string) => __historyTestHooks.afterStep?.(name);
const corrupt = (message: string): never => { throw new SemaError('HISTORY_CORRUPT', message); };

export function syncDirectory(dir: string): void {
  let fd: number | undefined;
  try {
    fd = fs.openSync(dir, 'r');
    fs.fsyncSync(fd);
  } catch (error) {
    // Windows does not expose directory fsync through Node's filesystem API.
    if (process.platform !== 'win32' || !['EPERM', 'EISDIR', 'EINVAL', 'EBADF'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
  } finally { if (fd !== undefined) fs.closeSync(fd); }
}

function writeSynced(file: string, data: Buffer | string): void {
  const fd = fs.openSync(file, 'w', 0o600);
  try { fs.writeFileSync(fd, data); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
}

const RENAME_RETRY_DELAYS = [20, 50, 100, 200, 400];
const WAIT_ARRAY = new Int32Array(new SharedArrayBuffer(4));

/**
 * Windows 上覆盖已存在文件的 rename 会因安全软件扫描、网盘同步等短暂占用而 EPERM/EACCES/EBUSY，
 * 退避重试后仍失败则原样抛出；其他平台与其他错误直接抛出。
 */
function renameSync(from: string, to: string): void {
  if (process.platform !== 'win32') { fs.renameSync(from, to); return; }
  for (let attempt = 0; ; attempt++) {
    try { step('rename'); fs.renameSync(from, to); return; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if ((code !== 'EPERM' && code !== 'EACCES' && code !== 'EBUSY') || attempt >= RENAME_RETRY_DELAYS.length) throw error;
      Atomics.wait(WAIT_ARRAY, 0, 0, RENAME_RETRY_DELAYS[attempt]);
    }
  }
}

function encodeJson(value: unknown): Buffer {
  return Buffer.from(sealLine(JSON.stringify(value)) + '\n');
}

function decodeJson(file: string): any {
  const raw = fs.readFileSync(file, 'utf8');
  try { return JSON.parse(isEncName(file) ? openLine(raw).toString('utf8') : raw); }
  catch (error) {
    if (error instanceof SemaError) throw error;
    return corrupt(`Invalid history JSON: ${file}`);
  }
}

function encodeMessage(message: Message): Buffer {
  return Buffer.from(sealLine(JSON.stringify(message)) + '\n');
}

/**
 * 逐条写入，返回写入字节数。
 * 不先把历史拼成整份字符串：峰值内存只到单条消息，代价是多几次系统调用。
 */
function writeMessages(fd: number, messages: Message[], position: number): number {
  let offset = position;
  for (const message of messages) {
    const line = encodeMessage(message);
    let written = 0;
    while (written < line.length) {
      const n = fs.writeSync(fd, line, written, line.length - written, offset + written);
      if (!n) throw new Error('History write made no progress');
      written += n;
    }
    offset += line.length;
  }
  return offset - position;
}

function validateMessage(value: any): asserts value is Message {
  if (!value || !['user', 'assistant'].includes(value.type) || typeof value.uuid !== 'string' || !value.message) corrupt('Invalid history message');
}

function validateMeta(meta: any, sessionId: string): asserts meta is HistoryMeta {
  if (meta?.version !== 2) corrupt('Unsupported history format version');
  if (meta.sessionId !== sessionId || !Array.isArray(meta.todos)) corrupt('Invalid history metadata');
  for (const key of ['revision', 'historyEpoch', 'committedBytes', 'messageCount']) {
    if (!Number.isSafeInteger(meta[key]) || meta[key] < (key === 'revision' || key === 'historyEpoch' ? 1 : 0)) corrupt(`Invalid history ${key}`);
  }
  if (meta.messageCount === 0 ? meta.lastMessageUuid !== null : typeof meta.lastMessageUuid !== 'string') corrupt('Invalid last message UUID');
}

function parseMessageLine(line: Buffer, encrypted: boolean): Message {
  try {
    const value = JSON.parse(encrypted ? openLine(line.toString('utf8')).toString('utf8') : line.toString('utf8'));
    validateMessage(value);
    return value;
  } catch (error) {
    if (error instanceof SemaError) throw error;
    return corrupt('Invalid committed history line');
  }
}

const READ_CHUNK_BYTES = 1 << 20;

/**
 * 按行流式读取已提交区间：峰值内存只到单行加一个读块，
 * 不把整份历史先读成字符串再 split（那会同时留下 buffer、整串和行数组）。
 * 跨块的行只在遇到换行时拼一次，不每块都把整条未完成的行重拼一遍——
 * 否则一条几 MB 的消息（例如带多张 base64 图片）会让读取开销随消息大小平方增长。
 */
function readMessages(file: string, bytes: number, encrypted: boolean): Message[] {
  const fd = fs.openSync(file, 'r');
  try {
    if (fs.fstatSync(fd).size < bytes) corrupt('History is shorter than its committed boundary');
    const messages: Message[] = [];
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let fragments: Buffer[] = [];
    let consumed = 0;
    while (consumed < bytes) {
      const n = fs.readSync(fd, chunk, 0, Math.min(READ_CHUNK_BYTES, bytes - consumed), consumed);
      if (!n) corrupt('History ended before its committed boundary');
      consumed += n;
      const view = chunk.subarray(0, n);
      let start = 0;
      for (let end = view.indexOf(10, start); end !== -1; end = view.indexOf(10, start)) {
        const tail = view.subarray(start, end);
        messages.push(parseMessageLine(fragments.length === 0 ? tail : Buffer.concat([...fragments, tail]), encrypted));
        fragments = [];
        start = end + 1;
      }
      if (start < n) fragments.push(Buffer.from(view.subarray(start)));
    }
    if (fragments.length > 0) corrupt('History boundary is not a complete line');
    return messages;
  } finally { fs.closeSync(fd); }
}

function atomicJson(plain: string, data: unknown): void {
  const target = secureName(plain);
  const temp = secureName(`${plain.slice(0, -'.meta.json'.length)}.txn-${randomUUID()}.tmp`);
  try {
    writeSynced(temp, encodeJson(data));
    renameSync(temp, target);
    syncDirectory(path.dirname(target));
  } finally { try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {} }
}

/**
 * Single logical history store backed by meta + append-only JSONL; committed messages are immutable.
 * Append checks disk meta revision/epoch before truncating so external rewrites fall back to atomic rewrite.
 */
export class HistoryStore {
  private meta: HistoryMeta | null = null;
  private committed: Message[] = [];
  private metadataJson = '';
  private initialized = false;
  private hasPersisted = false;
  private encrypted = false;
  private needsReload = false;
  private pendingMessages?: Message[];
  private agents = new Map<string, { messages: Message[]; bytes: number }>();
  private retiredAgents = new Set<string>();
  private closed = false;

  constructor(readonly stem: string, readonly sessionId: string) {}

  private ensureOpen(): void {
    if (this.closed) throw new SemaError('HISTORY_BUSY', 'History writer has been closed');
  }

  close(): void {
    this.closed = true;
  }

  get messagePath(): string { return secureName(this.stem + '.jsonl'); }

  private local(name: string): string {
    if (path.basename(name) !== name || !name.startsWith(path.basename(this.stem) + '.')) corrupt('Invalid rewrite path');
    return path.join(path.dirname(this.stem), name);
  }

  private recover(): void {
    const resolved = resolveSecurePath(this.stem + '.rewrite.json');
    if (!resolved.exists) return;
    const txn = decodeJson(resolved.path) as Rewrite;
    if (txn.version !== 1 || txn.sessionId !== this.sessionId || !Array.isArray(txn.files) || txn.files.length !== 2 || !Array.isArray(txn.cleanup)) corrupt('Invalid rewrite transaction');
    const expected = [this.stem + '.jsonl', this.stem + '.meta.json'];
    txn.files.forEach((file, index) => {
      const source = this.local(file.source), target = this.local(file.target);
      if (stripEnc(target) !== expected[index] || !stripEnc(source).endsWith('.tmp')) corrupt('Unexpected rewrite target');
      // 事务标记出现在临时文件写完之后，所以"临时文件还在"就等价于"这一步没安装"，
      // 按存在性直接改名即可：不再把整份历史读回来做内容校验
      if (fs.existsSync(source)) {
        renameSync(source, target);
        syncDirectory(path.dirname(this.stem));
      } else if (!fs.existsSync(target)) corrupt('Missing rewrite material');
      step(index === 0 ? 'rewrite:messages' : 'rewrite:meta');
    });
    const allowedCleanup = [this.stem + '.json', this.stem + '.json.enc', this.stem + '.jsonl', this.stem + '.meta.json'];
    for (const name of txn.cleanup) {
      const file = this.local(name);
      if (!allowedCleanup.includes(file) || txn.files.some(f => this.local(f.target) === file)) corrupt('Invalid rewrite cleanup');
      if (fs.existsSync(file)) fs.unlinkSync(file);
    }
    for (const file of txn.files) {
      const source = this.local(file.source);
      if (fs.existsSync(source)) fs.unlinkSync(source);
    }
    fs.unlinkSync(resolved.path);
    syncDirectory(path.dirname(this.stem));
  }

  private readDiskMeta(): { revision: number; historyEpoch: number; committedBytes: number; encrypted: boolean } | null {
    const resolved = resolveSecurePath(this.stem + '.meta.json');
    if (!resolved.exists) return null;
    try {
      const disk = decodeJson(resolved.path);
      if (disk?.version !== 2 || disk.sessionId !== this.sessionId) return null;
      return {
        revision: disk.revision,
        historyEpoch: disk.historyEpoch,
        committedBytes: disk.committedBytes,
        encrypted: resolved.encrypted,
      };
    } catch {
      return null;
    }
  }

  load(): HistoryData {
    this.ensureOpen();
    this.recover();
    // A crash while staging a rewrite leaves only disposable temp files.
    const dir = path.dirname(this.stem);
    if (fs.existsSync(dir)) {
      const prefix = path.basename(this.stem) + '.';
      for (const file of fs.readdirSync(dir)) {
        const plain = stripEnc(file);
        if (plain.startsWith(prefix) && plain.endsWith('.tmp')) fs.unlinkSync(path.join(dir, file));
      }
    }
    const resolved = resolveSecurePath(this.stem + '.meta.json');
    let data: HistoryData;
    if (resolved.exists) {
      const meta = decodeJson(resolved.path);
      validateMeta(meta, this.sessionId);
      const file = this.stem + '.jsonl' + (resolved.encrypted ? '.enc' : '');
      if (!fs.existsSync(file)) corrupt('Missing committed messages file');
      const messages = readMessages(file, meta.committedBytes, resolved.encrypted);
      if (messages.length !== meta.messageCount || (messages[messages.length - 1]?.uuid ?? null) !== meta.lastMessageUuid) corrupt('History metadata does not match messages');
      this.meta = meta;
      this.hasPersisted = true;
      this.encrypted = resolved.encrypted;
      data = { messages, todos: meta.todos, todoTasks: meta.todoTasks, readFileTimestamps: meta.readFileTimestamps, ...(meta.goal && { goal: meta.goal }) };
    } else {
      const legacy = resolveSecurePath(this.stem + '.json');
      this.meta = null;
      if (legacy.exists) {
        data = decodeJson(legacy.path);
        if (!Array.isArray(data.messages)) corrupt('Invalid legacy history');
        data.messages.forEach(validateMessage);
        data.todos ??= [];
        this.hasPersisted = true;
        this.encrypted = legacy.encrypted;
      } else {
        if (resolveSecurePath(this.stem + '.jsonl').exists) corrupt('Orphan JSONL without metadata or legacy history');
        this.hasPersisted = false;
        data = { messages: [], todos: [] };
      }
    }
    this.committed = data.messages.slice();
    this.metadataJson = JSON.stringify(this.state(data));
    this.initialized = true;
    this.needsReload = false;
    return data;
  }

  private state(data: HistoryData) {
    return { todos: data.todos ?? [], todoTasks: data.todoTasks ?? [], readFileTimestamps: data.readFileTimestamps ?? {}, goal: data.goal ?? null };
  }

  save(data: HistoryData, replace = false): void {
    this.ensureOpen();
    if (this.needsReload && resolveSecurePath(this.stem + '.rewrite.json').exists && this.pendingMessages !== data.messages) {
      throw new SemaError('HISTORY_BUSY', 'Reload history before changing a pending rewrite');
    }
    if (!this.initialized || this.needsReload) this.load();
    // Reference comparison catches same-length/same-UUID microcompact without
    // serializing old bodies. Persisted messages are immutable by contract.
    const prefixMatches = this.committed.length <= data.messages.length
      && this.committed.every((message, i) => message === data.messages[i]);
    const state = this.state(data);
    const stateJson = JSON.stringify(state);
    // 本地快照无任何改动且加密状态未变：直接返回（涵盖未落盘空会话、v2 以及只读打开后关闭的旧版 .json 会话）
    const unchanged = !replace && prefixMatches && this.committed.length === data.messages.length && stateJson === this.metadataJson;
    if (unchanged && (!this.hasPersisted || this.encrypted === isEncName(this.messagePath))) return;
    // 修改前若磁盘有未完成的重写事务，先恢复再核对 meta，避免按旧边界截断已替换的 JSONL
    if (resolveSecurePath(this.stem + '.rewrite.json').exists) this.recover();
    // 核对磁盘 meta：追加时不一致则退回原子 rewrite 避免破坏 JSONL；显式重写也据此分配单调递增的 revision/epoch
    const diskMeta = this.readDiskMeta();
    const diskMatches = !!diskMeta && !!this.meta
      && diskMeta.encrypted === this.encrypted
      && diskMeta.revision === this.meta.revision
      && diskMeta.historyEpoch === this.meta.historyEpoch
      && diskMeta.committedBytes === this.meta.committedBytes;
    // 本地无改动、仅因加密开关变化准备迁移时：若磁盘已被其他实例更新/迁移则跳过，避免用旧快照覆盖新历史
    if (unchanged && (this.meta ? !diskMatches : !!diskMeta)) return;
    const append = !replace && this.encrypted === isEncName(this.messagePath) && prefixMatches && diskMatches;
    const pending = append ? data.messages.slice(this.committed.length) : data.messages;
    fs.mkdirSync(path.dirname(this.stem), { recursive: true });
    const base = append ? this.meta!.committedBytes : 0;
    const baseRevision = Math.max(this.meta?.revision ?? 0, diskMeta?.revision ?? 0);
    const baseEpoch = Math.max(this.meta?.historyEpoch ?? 0, diskMeta?.historyEpoch ?? 0);
    const meta: HistoryMeta = {
      ...state, version: 2, sessionId: this.sessionId,
      revision: baseRevision + 1,
      historyEpoch: baseEpoch + (append ? 0 : 1),
      committedBytes: base,
      messageCount: data.messages.length,
      lastMessageUuid: data.messages[data.messages.length - 1]?.uuid ?? null,
      updatedAt: Date.now(),
    };
    this.pendingMessages = data.messages;
    try {
      if (append) {
        if (pending.length > 0) {
          const fd = fs.openSync(this.messagePath, 'r+');
          try {
            if (fs.fstatSync(fd).size < base) corrupt('History is shorter than its committed boundary');
            fs.ftruncateSync(fd, base);
            meta.committedBytes = base + writeMessages(fd, pending, base);
            fs.fsyncSync(fd);
          } finally { fs.closeSync(fd); }
        }
        step('append:messages');
        atomicJson(this.stem + '.meta.json', meta);
        step('append:meta');
      } else {
        this.rewrite(pending, meta);
      }
      this.meta = meta;
      this.hasPersisted = true;
      this.encrypted = isEncName(this.messagePath);
      this.committed = data.messages.slice();
      this.metadataJson = stateJson;
      this.pendingMessages = undefined;
    } catch (error) {
      this.needsReload = true;
      throw error;
    }
  }

  private rewrite(messages: Message[], meta: HistoryMeta): void {
    const prefix = `${this.stem}.txn-${randomUUID()}`;
    const messageTemp = secureName(prefix + '.messages.tmp');
    const metaTemp = secureName(prefix + '.meta.tmp');
    const fd = fs.openSync(messageTemp, 'w', 0o600);
    try {
      meta.committedBytes = writeMessages(fd, messages, 0);
      fs.fsyncSync(fd);
    } finally { fs.closeSync(fd); }
    const metaBytes = encodeJson(meta);
    writeSynced(metaTemp, metaBytes);
    const files = [[messageTemp, this.messagePath], [metaTemp, secureName(this.stem + '.meta.json')]] as const;
    const txn: Rewrite = {
      version: 1, sessionId: this.sessionId,
      files: files.map(([source, target]) => ({ source: path.basename(source), target: path.basename(target) })),
      cleanup: [this.stem + '.json', this.stem + '.json.enc', ...(isEncName(this.messagePath) ? [this.stem + '.jsonl', this.stem + '.meta.json'] : [])].map(f => path.basename(f)),
    };
    const marker = secureName(this.stem + '.rewrite.json');
    const markerTemp = secureName(prefix + '.intent.tmp');
    writeSynced(markerTemp, encodeJson(txn));
    renameSync(markerTemp, marker);
    syncDirectory(path.dirname(this.stem));
    step('rewrite:intent');
    this.recover();
  }

  agentPath(agentId: string): string {
    if (!agentId || path.basename(agentId) !== agentId || agentId === '.' || agentId === '..' || /[\\/]/.test(agentId)) throw new Error('Invalid agent ID');
    return secureName(path.join(this.stem, agentId + '.jsonl'));
  }

  saveAgent(agentId: string, messages: Message[]): void {
    if (!messages.length || this.retiredAgents.has(agentId) || this.closed) return;
    this.ensureOpen();
    const file = this.agentPath(agentId);
    fs.mkdirSync(this.stem, { recursive: true });
    const previous = this.agents.get(agentId);
    const append = previous && previous.messages.length <= messages.length && previous.messages.every((m, i) => m === messages[i]);
    if (append && previous.messages.length === messages.length) return;
    let written = 0;
    if (append) {
      const fd = fs.openSync(file, 'r+');
      try {
        fs.ftruncateSync(fd, previous.bytes);
        written = writeMessages(fd, messages.slice(previous.messages.length), previous.bytes);
        fs.fsyncSync(fd);
      } finally { fs.closeSync(fd); }
    } else {
      const temp = file + '.' + randomUUID() + '.tmp';
      try {
        const fd = fs.openSync(temp, 'w', 0o600);
        try { written = writeMessages(fd, messages, 0); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
        renameSync(temp, file);
        syncDirectory(this.stem);
      } finally { try { if (fs.existsSync(temp)) fs.unlinkSync(temp); } catch {} }
    }
    if (this.meta && !this.needsReload) {
      const diskMeta = this.readDiskMeta();
      if (diskMeta && diskMeta.encrypted === this.encrypted && diskMeta.revision === this.meta.revision && diskMeta.historyEpoch === this.meta.historyEpoch) {
        const touched = { ...this.meta, revision: this.meta.revision + 1, updatedAt: Date.now() };
        try { atomicJson(this.stem + '.meta.json', touched); }
        catch (error) { this.needsReload = true; throw error; }
        this.meta = touched;
      }
    }
    this.agents.set(agentId, { messages: messages.slice(), bytes: (append ? previous.bytes : 0) + written });
  }

  retireAgent(agentId: string): void { this.agents.delete(agentId); this.retiredAgents.add(agentId); }

  clearAgents(defer: (remove: () => void) => void = remove => remove()): void {
    for (const id of this.agents.keys()) this.retiredAgents.add(id);
    this.agents.clear();
    const files = fs.existsSync(this.stem) ? fs.readdirSync(this.stem) : [];
    defer(() => {
      for (const file of files) fs.rmSync(path.join(this.stem, file), { force: true });
      if (fs.existsSync(this.stem) && fs.readdirSync(this.stem).length === 0) fs.rmdirSync(this.stem);
    });
  }
}
