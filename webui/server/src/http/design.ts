/**
 * Design 市场（仓库包维度）：扫描 webui/resources/designs/*.json，每个 JSON 对应一个 GitHub 仓库资源集合卡片。
 *   - 统一数据驱动：支持任意 GitHub 仓库（open-design、awesome-design-md 等），不做仓库特判。
 *   - 精准拉取：优先通过 GitHub Git Trees API 筛选目标子目录，再并发走 raw.githubusercontent.com 仅下载所需文件：
 *       system -> 仅拉 <path>/<subId>/DESIGN.md
 *       skill  -> 拉取含 SKILL.md 的 <path>/<subId>/** 整个技能目录
 *     若 Trees API 触发 403/429 限流，自动回退 codeload tar.gz 并用系统 tar 只解压目标文件。
 *   - 防冲突与可干净卸载：
 *       安装记录落 ~/.sema/designs/.hub-installed.json（与 VSCode 插件共用同一状态文件，互通）；
 *       若目标 <subId> 已被其他仓库或用户自建占用，默认跳过不覆盖；卸载时仅删除本包拥有的目录。
 */
import fs from 'fs';
import os from 'os';
import path from 'path';
import { getSemaRootDir } from '../semaRoot';
import { fetchGitHubDir, githubTreeUrl, parseGitHubSource, type GitHubFetchStrategy, type GitHubSource } from './githubFetch';
import type { CatalogDesignItem, DesignResourceKind } from '../../../shared/types';

// dist 产物为 webui/server/dist/index.js（cjs 单文件），__dirname 即 dist 目录，资源在 webui/resources；
// 桌面版 / CLI 打包时把 webui/resources 拷到 dist/resources，优先取 __dirname 同级
const RESOURCES_DIR = [path.join(__dirname, 'resources'), path.join(__dirname, '..', '..', 'resources')]
  .find(d => fs.existsSync(path.join(d, 'designs')) || fs.existsSync(path.join(d, 'skills')))
  || path.join(__dirname, '..', '..', 'resources');

interface PackCard {
  name?: string;
  subtitle?: string;
  description?: string;
  order?: number;
}

interface DesignPack {
  id: string;
  kind: DesignResourceKind;
  card: PackCard;
  requires: string[];
  strategy: GitHubFetchStrategy;
  source: GitHubSource;
}

interface InstalledPackRecord {
  kind: DesignResourceKind;
  repo: string;
  ref: string;
  items: string[];
  installedAt: number;
}

type InstalledStateMap = Record<string, InstalledPackRecord>;

function readJson(file: string): any {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

function isValidSubId(id: string): boolean {
  return /^[a-zA-Z0-9._-]+$/.test(id) && id !== '.' && id !== '..' && !id.startsWith('_');
}

function entryFileOf(kind: DesignResourceKind): string {
  return kind === 'system' ? 'DESIGN.md' : 'SKILL.md';
}

/** 从 source.path 下的相对路径集合中筛选目标子项：{ subId -> 相对路径列表 } */
function selectSubItems(relFiles: string[], kind: DesignResourceKind): Map<string, string[]> {
  const bySub = new Map<string, string[]>();
  const hasEntry = new Set<string>();
  const entryFile = entryFileOf(kind);

  for (const fullRel of relFiles) {
    const slash = fullRel.indexOf('/');
    if (slash === -1) continue;
    const subId = fullRel.slice(0, slash);
    const relFile = fullRel.slice(slash + 1);
    if (!isValidSubId(subId) || !relFile || relFile.includes('..') || relFile.includes('\\')) continue;

    if (kind === 'system') {
      if (relFile === entryFile) {
        bySub.set(subId, [relFile]);
        hasEntry.add(subId);
      }
    } else {
      const list = bySub.get(subId) || [];
      list.push(relFile);
      bySub.set(subId, list);
      if (relFile === entryFile) hasEntry.add(subId);
    }
  }

  for (const subId of [...bySub.keys()]) {
    if (!hasEntry.has(subId)) bySub.delete(subId);
  }
  return bySub;
}

/** 用户级设计资源根目录：设计页文件窗口（伪作用域 ~designs）的根 */
export function userDesignsRoot(): string {
  return path.join(getSemaRootDir(), 'designs');
}

function kindRootDir(kind: DesignResourceKind): string {
  return path.join(userDesignsRoot(), kind === 'system' ? 'design-systems' : 'skills');
}

function stateFilePath(): string {
  return path.join(userDesignsRoot(), '.hub-installed.json');
}

function readState(): InstalledStateMap {
  const raw = readJson(stateFilePath());
  return raw && typeof raw === 'object' ? raw : {};
}

function writeState(state: InstalledStateMap): void {
  const file = stateFilePath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(state, null, 2), 'utf8');
}

function existingItemsOf(pack: DesignPack, state: InstalledStateMap): string[] {
  const rec = state[pack.id];
  if (!rec || !Array.isArray(rec.items)) return [];
  const base = kindRootDir(pack.kind);
  const entryFile = entryFileOf(pack.kind);
  return rec.items.filter(subId => isValidSubId(subId) && fs.existsSync(path.join(base, subId, entryFile)));
}

/** 扫描 resources/designs/*.json，每个文件对应一张市场卡片 */
function scanPacks(): DesignPack[] {
  const out: DesignPack[] = [];
  const designsDir = path.join(RESOURCES_DIR, 'designs');
  if (!fs.existsSync(designsDir)) return out;

  for (const e of fs.readdirSync(designsDir, { withFileTypes: true })) {
    if (!e.isFile() || !e.name.endsWith('.json')) continue;
    const conf = readJson(path.join(designsDir, e.name));
    const kind: DesignResourceKind | null = conf?.kind === 'system' || conf?.kind === 'skill' ? conf.kind : null;
    const source = parseGitHubSource(conf?.source, 'main');
    if (!kind || !source) continue;
    const requires = Array.isArray(conf?.requires) ? conf.requires.filter((x: any) => typeof x === 'string') : [];
    const strategy: GitHubFetchStrategy = conf?.strategy === 'tarball' ? 'tarball' : 'tree-first';
    out.push({
      id: e.name.replace(/\.json$/, ''),
      kind,
      card: conf.card || {},
      requires,
      strategy,
      source,
    });
  }
  // requires 仅保留指向已声明资源包且非自身的 id
  const ids = new Set(out.map(p => p.id));
  for (const p of out) p.requires = p.requires.filter(id => id !== p.id && ids.has(id));
  return out.sort((a, b) => ((a.card.order ?? Infinity) - (b.card.order ?? Infinity)) || a.id.localeCompare(b.id));
}

function resolveRequires(pack: DesignPack, packs: DesignPack[]): string[] {
  const byId = new Map(packs.map(p => [p.id, p]));
  const seen = new Set<string>();
  const queue = [...pack.requires];
  while (queue.length > 0) {
    const id = queue.shift()!;
    if (id === pack.id || seen.has(id)) continue;
    const dep = byId.get(id);
    if (!dep) continue;
    seen.add(id);
    queue.push(...dep.requires);
  }
  return [...seen];
}

export function listDesignCatalog(): CatalogDesignItem[] {
  const state = readState();
  const packs = scanPacks();
  const nameOf = new Map(packs.map(p => [p.id, p.card.name || p.id]));
  return packs.map(pack => {
    const existing = existingItemsOf(pack, state);
    return {
      id: pack.id,
      kind: pack.kind,
      name: pack.card.name || pack.id,
      subtitle: pack.card.subtitle,
      description: pack.card.description || '',
      repo: pack.source.repo,
      subPath: pack.source.path,
      repoUrl: githubTreeUrl(pack.source),
      installed: existing.length > 0,
      installedCount: existing.length,
      requires: pack.requires.map(id => nameOf.get(id) || id),
      requiresIds: pack.requires,
    };
  });
}

/** 按包策略拉取（默认 tree-first，小仓库可在 JSON 中声明 strategy: "tarball" 一次下完） */
async function stagePackToTemp(pack: DesignPack, tmpDir: string): Promise<string[]> {
  let subIds: string[] = [];
  const sparsePatterns = pack.kind === 'system'
    ? [`/${pack.source.path}/*/DESIGN.md`]
    : [`/${pack.source.path}/`];
  await fetchGitHubDir(pack.source, tmpDir, {
    strategy: pack.strategy,
    sparsePatterns,
    selectFiles: (relFiles) => {
      const selected = selectSubItems(relFiles, pack.kind);
      if (selected.size === 0) {
        throw new Error(`未在 ${pack.source.repo}/${pack.source.path} 下找到有效的 ${entryFileOf(pack.kind)}`);
      }
      subIds = [...selected.keys()].sort((a, b) => a.localeCompare(b));
      const picked: string[] = [];
      for (const [subId, files] of selected) {
        for (const f of files) picked.push(`${subId}/${f}`);
      }
      return picked;
    },
  });
  return subIds;
}

/** 同一个包并发安装去重，避免重复点击或依赖联动同时写入同一目录与 .hub-installed.json */
const inflightPacks = new Map<string, Promise<{ installedCount: number } | { needConfirm: true }>>();

async function installPack(pack: DesignPack, overwrite: boolean): Promise<{ installedCount: number } | { needConfirm: true }> {
  const existing = inflightPacks.get(pack.id);
  if (existing) return existing;
  const task = installPackImpl(pack, overwrite);
  inflightPacks.set(pack.id, task);
  const clean = () => { inflightPacks.delete(pack.id); };
  task.then(clean, clean);
  return task;
}

async function installPackImpl(pack: DesignPack, overwrite: boolean): Promise<{ installedCount: number } | { needConfirm: true }> {
  const initialState = readState();
  if (existingItemsOf(pack, initialState).length > 0 && !overwrite) return { needConfirm: true };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sema-design-pack-'));
  try {
    const stagedSubIds = await stagePackToTemp(pack, tmpDir);

    const latestState = readState();
    const prevOwned = new Set(existingItemsOf(pack, latestState));
    const otherOwned = new Set<string>();
    for (const [otherId, rec] of Object.entries(latestState)) {
      if (otherId === pack.id || rec?.kind !== pack.kind || !Array.isArray(rec.items)) continue;
      for (const item of rec.items) otherOwned.add(item);
    }

    const destRoot = kindRootDir(pack.kind);
    fs.mkdirSync(destRoot, { recursive: true });

    if (!overwrite && prevOwned.size === 0) {
      const eligible = stagedSubIds.filter(subId => !otherOwned.has(subId));
      const hasFresh = eligible.some(subId => !fs.existsSync(path.join(destRoot, subId)));
      if (eligible.length > 0 && !hasFresh) return { needConfirm: true };
    }

    const nextOwned: string[] = [];
    for (const subId of stagedSubIds) {
      if (otherOwned.has(subId)) continue;
      const dest = path.join(destRoot, subId);
      if (fs.existsSync(dest) && !prevOwned.has(subId) && !overwrite) continue;
      fs.rmSync(dest, { recursive: true, force: true });
      fs.cpSync(path.join(tmpDir, subId), dest, { recursive: true });
      nextOwned.push(subId);
    }

    if (nextOwned.length === 0) {
      throw new Error(`${pack.source.repo}/${pack.source.path} 中的 ${stagedSubIds.length} 个资源均已存在于其他已安装包中`);
    }

    for (const oldId of prevOwned) {
      if (!nextOwned.includes(oldId)) {
        fs.rmSync(path.join(destRoot, oldId), { recursive: true, force: true });
      }
    }

    latestState[pack.id] = {
      kind: pack.kind,
      repo: pack.source.repo,
      ref: pack.source.ref,
      items: nextOwned,
      installedAt: Date.now(),
    };
    writeState(latestState);
    return { installedCount: nextOwned.length };
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

export async function installDesignCatalogItem(id: string, overwrite: boolean): Promise<{ kind: DesignResourceKind; installedCount: number; installedKinds: DesignResourceKind[] } | { needConfirm: true }> {
  const packs = scanPacks();
  const pack = packs.find(x => x.id === id);
  if (!pack) throw new Error(`设计资源包不存在: ${id}`);

  const initialState = readState();
  if (existingItemsOf(pack, initialState).length > 0 && !overwrite) return { needConfirm: true };

  // 主包与未安装的依赖包并行拉取（同仓共享 Trees API 缓存，且大幅缩短联动安装总耗时）
  const deps = resolveRequires(pack, packs)
    .map(depId => packs.find(x => x.id === depId))
    .filter((dep): dep is DesignPack => !!dep && existingItemsOf(dep, initialState).length === 0);

  const [main, ...depResults] = await Promise.all([
    installPack(pack, overwrite),
    ...deps.map(dep => installPack(dep, false)),
  ]);
  if ('needConfirm' in main) return main;

  const installedKinds: DesignResourceKind[] = [pack.kind];
  depResults.forEach((r, i) => {
    if (!('needConfirm' in r) && !installedKinds.includes(deps[i].kind)) {
      installedKinds.push(deps[i].kind);
    }
  });
  return { kind: pack.kind, installedCount: main.installedCount, installedKinds };
}

export function uninstallDesignCatalogItem(id: string): DesignResourceKind {
  const pack = scanPacks().find(x => x.id === id);
  if (!pack) throw new Error(`设计资源包不存在: ${id}`);
  const state = readState();
  const owned = existingItemsOf(pack, state);
  const destRoot = kindRootDir(pack.kind);
  for (const subId of owned) {
    fs.rmSync(path.join(destRoot, subId), { recursive: true, force: true });
  }
  delete state[pack.id];
  writeState(state);
  return pack.kind;
}
