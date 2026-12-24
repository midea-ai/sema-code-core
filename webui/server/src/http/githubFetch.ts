/**
 * GitHub 仓库远程目录拉取公共模块：供生态市场、设计市场复用。
 *   - 统一来源解析（repo / ref / path 校验与 URL 构造）
 *   - 支持两种拉取策略：
 *       tarball    -> 直接走 codeload tar.gz（无 API 限流，按 repo@ref 并发去重），用 tar 只解压目标子路径
 *       tree-first -> 优先 GitHub Git Trees API 筛选 + raw 并发精准下载，遇 403/429 限流或 tree 截断时自动回退 tarball
 *   - 仅负责把目标文件安全落盘到调用方指定的临时 staging 目录，不介入上层的安装状态、冲突与落盘策略。
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import https from 'https';
import http from 'http';
import zlib from 'zlib';
import { execFile } from 'child_process';
import { promisify } from 'util';

const execFileP = promisify(execFile);

/** GitHub 仓库远程目录来源 */
export interface GitHubSource {
  repo: string;
  ref: string;
  path: string;
}

export type GitHubFetchStrategy = 'tarball' | 'tree-first';

export interface FetchGitHubDirOptions {
  /** 拉取策略：tarball 直走压缩包；tree-first 优先 Trees API + raw，限流/截断回退压缩包 */
  strategy: GitHubFetchStrategy;
  /**
   * 文件筛选/校验回调：接收相对于 source.path 的文件路径列表（POSIX 分隔符），返回需要落盘的子集。
   * 省略时拉取 source.path 下全部文件；若校验不通过可直接抛错。
   */
  selectFiles?: (relFiles: string[]) => string[];
  /** tarball 大小上限（默认 150MB） */
  maxTarballBytes?: number;
  /** 单文件/Tree API 响应大小上限（默认 10MB） */
  maxFileBytes?: number;
  /** raw 并发下载数（默认 24） */
  concurrency?: number;
  /** git sparse-checkout 过滤规则（相对于仓库根）；省略时拉取 /<source.path>/ */
  sparsePatterns?: string[];
  /** tree-first 模式下本机有 git 时是否优先走 git sparse-checkout（默认 true） */
  preferGit?: boolean;
}

const DEFAULT_FILE_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_TARBALL_MAX_BYTES = 150 * 1024 * 1024;
const REQUEST_TIMEOUT_MS = 30_000;
const TARBALL_TIMEOUT_MS = 60_000;
const TARBALL_MAX_TOTAL_MS = 300_000;
const GIT_FETCH_TIMEOUT_MS = 45_000;
const GIT_CHECKOUT_TIMEOUT_MS = 60_000;
const DEFAULT_CONCURRENCY = 24;
const MAX_REDIRECTS = 5;
const RAW_FILE_RETRIES = 3;
const TREE_API_RETRIES = 2;
const TARBALL_RETRIES = 1;
const TREE_CACHE_TTL_MS = 5 * 60 * 1000;
const TREE_CACHE_MAX_ENTRIES = 20;
const RETRYABLE_NET_CODES = new Set([
  'ECONNRESET',
  'ETIMEDOUT',
  'EPIPE',
  'EAI_AGAIN',
  'ENOTFOUND',
  'ECONNREFUSED',
  'ERR_SOCKET_CLOSED',
  'UND_ERR_CONNECT_TIMEOUT',
]);

const keepAliveAgent = new https.Agent({ keepAlive: true, maxSockets: DEFAULT_CONCURRENCY });

/** 进行中的 tarball 下载：同仓库同 ref 的并行安装共享一次下载 */
const inflightTarballs = new Map<string, Promise<Buffer>>();
/** 进行中与短时缓存的 Trees API 响应：同仓库同 ref（如主包 + 依赖包）避免重复拉取 */
const inflightTrees = new Map<string, Promise<any | null>>();
const treeCache = new Map<string, { data: any; expiresAt: number }>();

let gitAvailablePromise: Promise<boolean> | null = null;

/** 检测本机是否安装支持 --filter=blob:none 的 git（>= 2.22） */
function hasGit(): Promise<boolean> {
  if (!gitAvailablePromise) {
    gitAvailablePromise = execFileP('git', ['--version'], { timeout: 3000 })
      .then(({ stdout }) => {
        const m = stdout.match(/(\d+)\.(\d+)/);
        if (!m) return false;
        const major = Number(m[1]), minor = Number(m[2]);
        return major > 2 || (major === 2 && minor >= 22);
      })
      .catch(() => false);
  }
  return gitAvailablePromise;
}

export class HttpStatusError extends Error {
  constructor(public readonly statusCode: number, url: string) {
    super(`HTTP ${statusCode} (${url})`);
  }
}

export function encodePathSegments(relPath: string): string {
  return relPath.split('/').map(encodeURIComponent).join('/');
}

/** 校验并规范化 GitHub 远程来源（杜绝路径穿越）；ref 缺省时使用 defaultRef */
export function parseGitHubSource(v: any, defaultRef = 'HEAD'): GitHubSource | null {
  if (!/^[\w.-]+\/[\w.-]+$/.test(v?.repo || '')) return null;
  const ref = v?.ref == null || v.ref === '' ? defaultRef : v.ref;
  if (typeof ref !== 'string' || !/^[\w./-]+$/.test(ref)) return null;
  if (typeof v?.path !== 'string' || !v.path || v.path.includes('..')) return null;
  const normalized = v.path.replace(/^\/+|\/+$/g, '');
  if (!normalized) return null;
  return { repo: v.repo, ref, path: normalized };
}

/** 构造 GitHub 仓库子目录浏览链接 */
export function githubTreeUrl(source: GitHubSource): string {
  return `https://github.com/${source.repo}/tree/${encodePathSegments(source.ref)}/${encodePathSegments(source.path)}`;
}

function isRetryableError(err: any): boolean {
  if (!err) return false;
  if (err instanceof HttpStatusError) {
    return err.statusCode === 429 || err.statusCode >= 500;
  }
  if (err?.message === '下载超时，请检查网络后重试') return true;
  if (typeof err?.code === 'string' && RETRYABLE_NET_CODES.has(err.code)) return true;
  if (typeof err?.message === 'string' && /socket hang up|ECONNRESET|ETIMEDOUT|EAI_AGAIN/i.test(err.message)) return true;
  return false;
}

async function withRetry<T>(fn: () => Promise<T>, retries: number, baseDelayMs: number): Promise<T> {
  let lastErr: any;
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      return await fn();
    } catch (err) {
      lastErr = err;
      if (attempt >= retries || !isRetryableError(err)) throw err;
      const delay = baseDelayMs * (1 << attempt) + Math.floor(Math.random() * 250);
      await new Promise(resolve => setTimeout(resolve, delay));
    }
  }
  throw lastErr;
}

function decodeBody(buf: Buffer, contentEncoding: string | string[] | undefined, maxBytes: number): Buffer {
  const enc = (Array.isArray(contentEncoding) ? contentEncoding[0] : contentEncoding || '').toLowerCase().trim();
  let out = buf;
  if (enc === 'gzip' || enc === 'x-gzip') out = zlib.gunzipSync(buf);
  else if (enc === 'deflate') out = zlib.inflateSync(buf);
  if (out.length > maxBytes) throw new Error('资源包过大');
  return out;
}

function httpGetBuffer(url: string, opts: { maxBytes: number; timeoutMs: number; maxTotalMs?: number; redirects?: number; acceptGzip?: boolean }): Promise<Buffer> {
  const redirects = opts.redirects ?? 0;
  return new Promise<Buffer>((resolve, reject) => {
    let settled = false;
    let req: http.ClientRequest | null = null;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    let totalTimer: ReturnType<typeof setTimeout> | null = null;
    const clearTimers = () => {
      if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
      if (totalTimer) { clearTimeout(totalTimer); totalTimer = null; }
    };
    const done = (err?: Error, buf?: Buffer) => {
      if (settled) return;
      settled = true;
      clearTimers();
      if (err) reject(err); else resolve(buf!);
    };
    const onTimeout = () => {
      req?.destroy();
      done(new Error('下载超时，请检查网络后重试'));
    };
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(onTimeout, opts.timeoutMs);
    };
    resetIdleTimer();
    if (opts.maxTotalMs && opts.maxTotalMs > opts.timeoutMs) {
      totalTimer = setTimeout(onTimeout, opts.maxTotalMs);
    }

    const isHttps = url.startsWith('https');
    const mod = isHttps ? https : http;
    const headers: Record<string, string> = { 'User-Agent': 'sema-webui' };
    if (opts.acceptGzip !== false) headers['Accept-Encoding'] = 'gzip';
    req = (mod as typeof https).get(
      url,
      { headers, agent: isHttps ? keepAliveAgent : undefined },
      (res) => {
        if (res.statusCode && res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          if (redirects >= MAX_REDIRECTS) { done(new Error('重定向次数过多')); return; }
          const nextUrl = new URL(res.headers.location, url).toString();
          clearTimers();
          settled = true;
          httpGetBuffer(nextUrl, { ...opts, redirects: redirects + 1 }).then(resolve, reject);
          return;
        }
        if (res.statusCode !== 200) {
          res.resume();
          done(new HttpStatusError(res.statusCode || 0, url));
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        res.on('data', (c: Buffer) => {
          resetIdleTimer();
          size += c.length;
          if (size > opts.maxBytes) { res.destroy(new Error('资源包过大')); return; }
          chunks.push(c);
        });
        res.on('end', () => {
          try {
            done(undefined, decodeBody(Buffer.concat(chunks), res.headers['content-encoding'], opts.maxBytes));
          } catch (e: any) {
            done(e);
          }
        });
        res.on('error', (e) => done(e));
      },
    );
    req.on('error', (e) => done(e));
  });
}

async function runPool<T>(items: T[], limit: number, worker: (item: T) => Promise<void>): Promise<void> {
  let idx = 0;
  let failed = false;
  let firstError: unknown;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (!failed && idx < items.length) {
      const current = items[idx++];
      try {
        await worker(current);
      } catch (err) {
        if (!failed) {
          failed = true;
          firstError = err;
        }
        return;
      }
    }
  });
  await Promise.allSettled(workers);
  if (failed) throw firstError;
}

function isSafeRelFile(relFile: string): boolean {
  return !!relFile && !relFile.startsWith('/') && !relFile.includes('..') && !relFile.includes('\\');
}

/** 下载 GitHub 仓库 tarball（codeload 无 API 限流），按 repo@ref 去重进行中的请求 */
function downloadTarball(source: GitHubSource, maxBytes: number): Promise<Buffer> {
  const key = `${source.repo}@${source.ref}`;
  const inflight = inflightTarballs.get(key);
  if (inflight) return inflight;

  const url = `https://codeload.github.com/${source.repo}/tar.gz/${encodePathSegments(source.ref)}`;
  const task = withRetry(
    () => httpGetBuffer(url, { maxBytes, timeoutMs: TARBALL_TIMEOUT_MS, maxTotalMs: TARBALL_MAX_TOTAL_MS, acceptGzip: false }),
    TARBALL_RETRIES,
    1000,
  ).catch((e: any) => {
    if (e?.message === '下载超时，请检查网络后重试' || e?.message === '资源包过大') throw e;
    throw new Error(`下载失败（${source.repo}）: ${e?.message || e}`);
  });
  inflightTarballs.set(key, task);
  // 完成即移除（成功失败都清，失败后重试会重新下载）；两参 then 避免派生未处理的 rejection
  const clean = () => { inflightTarballs.delete(key); };
  task.then(clean, clean);
  return task;
}

/** 从 tar -tzf 清单中定位包含目标路径的顶层目录（跳过 pax_global_header 等非目录头） */
function resolveTarballTop(lines: string[], targetPath: string): string | null {
  const marker = `/${targetPath}/`;
  for (const line of lines) {
    const idx = line.indexOf(marker);
    if (idx <= 0) continue;
    const top = line.slice(0, idx);
    if (!top.includes('/') && top !== '.' && top !== '..') return top;
  }
  return null;
}

async function fetchViaTarball(source: GitHubSource, destDir: string, opts: FetchGitHubDirOptions): Promise<string[]> {
  const maxTarballBytes = opts.maxTarballBytes ?? DEFAULT_TARBALL_MAX_BYTES;
  const tarball = await downloadTarball(source, maxTarballBytes);

  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sema-gh-tar-'));
  try {
    const tarFile = path.join(workDir, 'src.tar.gz');
    const extractDir = path.join(workDir, 'out');
    fs.writeFileSync(tarFile, tarball);
    fs.mkdirSync(extractDir);

    const { stdout: listing } = await execFileP('tar', ['-tzf', tarFile], { maxBuffer: 64 * 1024 * 1024 });
    const lines = listing.split(/\r?\n/).filter(Boolean);
    const top = resolveTarballTop(lines, source.path);
    if (!top) {
      if (opts.selectFiles) opts.selectFiles([]);
      throw new Error(`资源包中未找到目录 ${source.path}（${source.repo}）`);
    }

    const dirPrefix = `${top}/${source.path}/`;
    const allRelFiles: string[] = [];
    for (const line of lines) {
      if (line.endsWith('/') || !line.startsWith(dirPrefix)) continue;
      const relFile = line.slice(dirPrefix.length);
      if (isSafeRelFile(relFile)) allRelFiles.push(relFile);
    }

    const picked = (opts.selectFiles ? opts.selectFiles(allRelFiles) : allRelFiles).filter(isSafeRelFile);
    if (picked.length === 0) return [];

    // 只解压目标子路径，避免整包解压在 Windows 上碰到仓库其他位置的符号链接导致失败
    await execFileP('tar', ['-xzf', tarFile, '-C', extractDir, `${top}/${source.path}`]);
    const extractedRoot = path.join(extractDir, top, ...source.path.split('/'));

    fs.mkdirSync(destDir, { recursive: true });
    if (!opts.selectFiles || picked.length === allRelFiles.length) {
      fs.cpSync(extractedRoot, destDir, { recursive: true });
    } else {
      for (const relFile of picked) {
        const src = path.join(extractedRoot, ...relFile.split('/'));
        if (!fs.existsSync(src)) continue;
        const dst = path.join(destDir, ...relFile.split('/'));
        fs.mkdirSync(path.dirname(dst), { recursive: true });
        fs.copyFileSync(src, dst);
      }
    }
    return picked;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/** 递归收集目录下所有文件的相对路径（POSIX 分隔符） */
function walkRelFiles(rootDir: string, prefix = ''): string[] {
  if (!fs.existsSync(rootDir)) return [];
  const out: string[] = [];
  for (const e of fs.readdirSync(rootDir, { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${e.name}` : e.name;
    const full = path.join(rootDir, e.name);
    if (e.isDirectory()) out.push(...walkRelFiles(full, rel));
    else if (e.isFile() && isSafeRelFile(rel)) out.push(rel);
  }
  return out;
}

/**
 * 本机有 git (>= 2.22) 时走浅克隆 + blobless sparse-checkout：
 * GitHub 服务端仅将匹配 sparsePatterns 的文件打成一个压缩 packfile 流传回，大幅减少小文件 RTT。
 */
async function fetchViaGitSparse(source: GitHubSource, destDir: string, opts: FetchGitHubDirOptions): Promise<string[]> {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sema-gh-git-'));
  try {
    const git = (args: string[], timeout: number) =>
      execFileP('git', args, { cwd: workDir, timeout, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } });

    await git(['init', '-q'], 10_000);
    await git(['remote', 'add', 'origin', `https://github.com/${source.repo}.git`], 10_000);
    await git(['config', 'core.sparseCheckout', 'true'], 10_000);

    const patterns = opts.sparsePatterns && opts.sparsePatterns.length > 0
      ? opts.sparsePatterns
      : [`/${source.path}/`];
    fs.mkdirSync(path.join(workDir, '.git', 'info'), { recursive: true });
    fs.writeFileSync(path.join(workDir, '.git', 'info', 'sparse-checkout'), `${patterns.join('\n')}\n`, 'utf8');

    await git(['fetch', '-q', '--depth=1', '--filter=blob:none', 'origin', source.ref], GIT_FETCH_TIMEOUT_MS);
    await git(['checkout', '-q', 'FETCH_HEAD'], GIT_CHECKOUT_TIMEOUT_MS);

    const srcRoot = path.join(workDir, ...source.path.split('/'));
    const allRelFiles = walkRelFiles(srcRoot);
    const picked = (opts.selectFiles ? opts.selectFiles(allRelFiles) : allRelFiles).filter(isSafeRelFile);
    if (picked.length === 0) return [];

    fs.mkdirSync(destDir, { recursive: true });
    for (const relFile of picked) {
      const src = path.join(srcRoot, ...relFile.split('/'));
      if (!fs.existsSync(src)) continue;
      const dst = path.join(destDir, ...relFile.split('/'));
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(src, dst);
    }
    return picked;
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

/** 按 repo@ref 去重并短时缓存 Trees API 响应，同仓库多包（如主包 + 依赖包）避免重复拉取 */
async function fetchRepoTree(source: GitHubSource, maxFileBytes: number): Promise<any | null> {
  const key = `${source.repo}@${source.ref}`;
  const cached = treeCache.get(key);
  if (cached && cached.expiresAt > Date.now()) return cached.data;

  const inflight = inflightTrees.get(key);
  if (inflight) return inflight;

  const treeUrl = `https://api.github.com/repos/${source.repo}/git/trees/${encodePathSegments(source.ref)}?recursive=1`;
  const task = (async () => {
    try {
      const buf = await withRetry(
        () => httpGetBuffer(treeUrl, { maxBytes: maxFileBytes, timeoutMs: REQUEST_TIMEOUT_MS }),
        TREE_API_RETRIES,
        600,
      );
      const data = JSON.parse(buf.toString('utf8'));
      if (data && Array.isArray(data.tree) && !data.truncated) {
        if (treeCache.size >= TREE_CACHE_MAX_ENTRIES) {
          const oldest = treeCache.keys().next().value;
          if (oldest) treeCache.delete(oldest);
        }
        treeCache.set(key, { data, expiresAt: Date.now() + TREE_CACHE_TTL_MS });
      }
      return data;
    } catch (err) {
      if (err instanceof HttpStatusError && (err.statusCode === 403 || err.statusCode === 429)) {
        return null;
      }
      throw err;
    }
  })();

  inflightTrees.set(key, task);
  const clean = () => { inflightTrees.delete(key); };
  task.then(clean, clean);
  return task;
}

async function downloadRawFiles(
  source: GitHubSource,
  picked: string[],
  destDir: string,
  maxFileBytes: number,
  concurrency: number,
): Promise<void> {
  const rawBase = `https://raw.githubusercontent.com/${source.repo}/${encodePathSegments(source.ref)}/${encodePathSegments(source.path)}`;
  fs.mkdirSync(destDir, { recursive: true });
  await runPool(picked, concurrency, async (relFile) => {
    const url = `${rawBase}/${encodePathSegments(relFile)}`;
    const content = await withRetry(
      () => httpGetBuffer(url, { maxBytes: maxFileBytes, timeoutMs: REQUEST_TIMEOUT_MS }),
      RAW_FILE_RETRIES,
      500,
    );
    const outFile = path.join(destDir, ...relFile.split('/'));
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, content);
  });
}

async function fetchViaTreeFirst(source: GitHubSource, destDir: string, opts: FetchGitHubDirOptions): Promise<string[]> {
  // 本机有 git 时优先走 blobless sparse-checkout（一次 packfile 压缩流，无 API 限流、无数百次 HTTP RTT）
  if (opts.preferGit !== false && await hasGit()) {
    try {
      return await fetchViaGitSparse(source, destDir, opts);
    } catch {
      // git 拉取失败（版本/代理/网络等）无缝回退 Trees API + HTTP/2(gzip)
    }
  }

  const maxFileBytes = opts.maxFileBytes ?? DEFAULT_FILE_MAX_BYTES;
  const concurrency = opts.concurrency ?? DEFAULT_CONCURRENCY;
  const treeData = await fetchRepoTree(source, maxFileBytes);

  // 403/429 限流或大仓库 tree 截断时自动回退 codeload tarball
  if (!treeData || !Array.isArray(treeData.tree) || treeData.truncated) {
    return fetchViaTarball(source, destDir, opts);
  }

  const dirPrefix = `${source.path}/`;
  const allRelFiles: string[] = [];
  for (const node of treeData.tree) {
    if (node?.type !== 'blob' || typeof node.path !== 'string' || !node.path.startsWith(dirPrefix)) continue;
    const relFile = node.path.slice(dirPrefix.length);
    if (isSafeRelFile(relFile)) allRelFiles.push(relFile);
  }

  const picked = (opts.selectFiles ? opts.selectFiles(allRelFiles) : allRelFiles).filter(isSafeRelFile);
  if (picked.length === 0) return [];

  await downloadRawFiles(source, picked, destDir, maxFileBytes, concurrency);
  return picked;
}

/** 将 GitHub 仓库中 source.path 下的目标文件拉取到 destDir，返回已落盘的相对文件路径列表 */
export function fetchGitHubDir(source: GitHubSource, destDir: string, opts: FetchGitHubDirOptions): Promise<string[]> {
  return opts.strategy === 'tree-first'
    ? fetchViaTreeFirst(source, destDir, opts)
    : fetchViaTarball(source, destDir, opts);
}
