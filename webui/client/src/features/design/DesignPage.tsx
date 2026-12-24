/**
 * Design 配置页（对齐 VSCode DesignConfig.tsx）：
 *   - 设计技能（Design Skills）：~/.sema/designs/skills/，支持搜索、折叠、快捷入口生成 Demo、右侧面板打开 SKILL.md
 *   - 设计系统（Design Systems）：~/.sema/designs/design-systems/，支持搜索、折叠、4 色缩略格、展开色板、右侧面板打开 DESIGN.md
 *   - DesignHub：按设计系统 / 设计技能分组展示 GitHub 仓库包卡片，支持依赖联动安装、覆盖确认，已安装态「⋯」菜单卸载
 */
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { create } from 'zustand';
import { RefreshCw, Search, X, MoreHorizontal, Sparkles, Palette, Package } from 'lucide-react';
import { api } from '../../api/http';
import { useApp, PanelTab } from '../../store/app';
import { useSessions } from '../../store/sessions';
import { Button, Caret, Popover, MenuItem, Spinner, cn, useDialog } from '../../common/ui';
import { FileIcon } from '../../common/fileicon/FileIcon';
import { usePanelWidth, ResizeHandle } from '../../common/Resizer';
import { FileTab } from '../panel/FileTab';
import { collapsedHeaderPad } from '../../common/desktop';
import { t } from '../../i18n';
import type {
  DesignSkillInfo,
  DesignSystemInfo,
  DesignSystemColor,
  CatalogDesignItem,
  DesignResourceKind,
} from '../../../../shared/types';

type DesignTabType = 'skills' | 'systems' | 'hub';

/** 设计页文件窗口的面板作用域：server 端把该 id 解析到用户级设计目录 ~/.sema/designs */
const DESIGN_SCOPE = '~designs';

const SKILLS_SECTION_KEY = 'user-skills';
const SYSTEMS_SECTION_KEY = 'user-systems';
const SKILLS_SECTION_PATH = '~/.sema/designs/skills/';
const SYSTEMS_SECTION_PATH = '~/.sema/designs/design-systems/';

const SWATCH_PRIORITY = ['accent', 'primary', 'brand', 'foreground', 'background', 'muted', 'surface'];

function sortSwatches(arr: DesignSystemColor[]): DesignSystemColor[] {
  const score = (key: string) => {
    const i = SWATCH_PRIORITY.indexOf((key || '').toLowerCase());
    return i === -1 ? 999 : i;
  };
  return [...arr].sort((a, b) => score(a.key) - score(b.key));
}

// 首字母背景色板（与 EcoPage / VSCode 插件一致）
const NAME_BG_COLORS = [
  'hsl(239 40% 47%)',
  'hsl(262 40% 49%)',
  'hsl(292 40% 47%)',
  'hsl(330 42% 47%)',
  'hsl(350 45% 47%)',
  'hsl(4 45% 47%)',
  'hsl(24 48% 42%)',
  'hsl(40 50% 36%)',
  'hsl(152 40% 38%)',
  'hsl(175 42% 36%)',
  'hsl(190 45% 38%)',
  'hsl(217 45% 48%)',
];

function NameIcon({ name }: { name: string }) {
  const color = useMemo(() => {
    let h = 0;
    for (const c of name) h = ((h << 5) - h + c.charCodeAt(0)) | 0;
    return NAME_BG_COLORS[Math.abs(h) % NAME_BG_COLORS.length];
  }, [name]);
  return (
    <div
      className="w-8 h-8 rounded-lg shrink-0 flex items-center justify-center text-white text-sm font-semibold"
      style={{ backgroundColor: color }}
    >
      {(name[0] || '?').toUpperCase()}
    </div>
  );
}

/** GitHub 官方 mark（octicon mark-github，16 viewBox） */
function GithubIcon({ size = 12, className }: { size?: number; className?: string }) {
  return (
    <svg width={size} height={size} viewBox="0 0 16 16" fill="currentColor" aria-hidden="true" className={className}>
      <path d="M8 0c4.42 0 8 3.58 8 8a8.013 8.013 0 0 1-5.45 7.59c-.4.08-.55-.17-.55-.38 0-.27.01-1.13.01-2.2 0-.75-.25-1.23-.54-1.48 1.78-.2 3.65-.88 3.65-3.95 0-.88-.31-1.59-.82-2.15.08-.2.36-1.02-.08-2.12 0 0-.67-.22-2.2.82-.64-.18-1.32-.27-2-.27-.68 0-1.36.09-2 .27-1.53-1.03-2.2-.82-2.2-.82-.44 1.1-.16 1.92-.08 2.12-.51.56-.82 1.28-.82 2.15 0 3.06 1.86 3.75 3.64 3.95-.23.2-.44.55-.51 1.07-.46.21-1.61.55-2.33-.66-.15-.24-.6-.83-1.23-.82-.67.01-.27.38.01.53.34.19.73.9.82 1.13.16.45.68 1.31 2.69.94 0 .67.01 1.3.01 1.49 0 .21-.15.45-.55.38A7.995 7.995 0 0 1 0 8c0-4.42 3.58-8 8-8Z" />
    </svg>
  );
}

function PlayIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <circle cx="12" cy="12" r="10" />
      <polygon points="10 8 16 12 10 16 10 8" />
    </svg>
  );
}

function OpenIcon({ size = 14 }: { size?: number }) {
  return (
    <svg width={size} height={size} viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round">
      <path d="M15 3h6v6" />
      <path d="M10 14L21 3" />
      <path d="M21 14v5a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5" />
    </svg>
  );
}

/** 2 行截断描述：仅当内容实际溢出时显示「更多 / 收起」 */
function ClampDescription({ text, expanded, onToggle, className }: {
  text: string;
  expanded: boolean;
  onToggle: () => void;
  className?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [overflowed, setOverflowed] = useState(false);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el || expanded) return;
    setOverflowed(el.scrollHeight > el.clientHeight + 1);
  }, [text, expanded]);

  return (
    <div className={cn('text-xs text-muted leading-relaxed', className)}>
      <div
        ref={ref}
        style={expanded ? undefined : { display: '-webkit-box', WebkitLineClamp: 2, WebkitBoxOrient: 'vertical', overflow: 'hidden' }}
      >
        {text}
      </div>
      {(overflowed || expanded) && (
        <button
          type="button"
          onClick={(e) => { e.stopPropagation(); onToggle(); }}
          className="mt-1 text-[11px] text-fg/70 hover:text-fg hover:underline"
        >
          {expanded ? t('design.collapse') : t('design.more')}
        </button>
      )}
    </div>
  );
}

function TabBtn({ active, count, onClick, children }: {
  active: boolean;
  count?: number;
  onClick: () => void;
  children: React.ReactNode;
}) {
  return (
    <button
      onClick={onClick}
      className={cn(
        'app-no-drag h-7 px-2.5 rounded-md text-sm inline-flex items-center gap-1.5',
        active ? 'bg-black/[0.07] text-fg' : 'text-muted hover:text-fg hover:bg-black/[0.05]',
      )}
    >
      <span>{children}</span>
      {count !== undefined && count > 0 && (
        <span className={cn('text-[11px] px-1.5 rounded', active ? 'bg-black/[0.08]' : 'bg-black/[0.05]')}>{count}</span>
      )}
    </button>
  );
}

function SearchBox({ value, onChange, placeholder }: {
  value: string;
  onChange: (v: string) => void;
  placeholder: string;
}) {
  return (
    <div className="flex items-center gap-1.5 h-8 px-2.5 rounded-lg border border-border bg-white w-64">
      <Search size={13} className="text-muted shrink-0" />
      <input
        value={value}
        onChange={e => onChange(e.target.value)}
        placeholder={placeholder}
        className="flex-1 min-w-0 bg-transparent outline-none text-sm"
      />
      {value && <button onClick={() => onChange('')} className="text-muted hover:text-fg"><X size={13} /></button>}
    </div>
  );
}

function EmptyState({ icon, title, hint, actionLabel, onAction }: {
  icon: React.ReactNode;
  title: string;
  hint?: React.ReactNode;
  actionLabel?: string;
  onAction?: () => void;
}) {
  return (
    <div className="flex flex-col items-center justify-center text-center gap-3 py-16">
      <div className="w-12 h-12 rounded-xl bg-black/[0.04] flex items-center justify-center text-muted">{icon}</div>
      <div className="text-sm font-medium text-fg/90">{title}</div>
      {hint && <div className="text-xs text-muted leading-relaxed max-w-sm">{hint}</div>}
      {actionLabel && onAction && (
        <Button variant="primary" size="sm" className="mt-1" onClick={onAction}>{actionLabel}</Button>
      )}
    </div>
  );
}

interface CatalogOpResponse {
  needConfirm?: boolean;
  catalog?: CatalogDesignItem[];
  skills?: DesignSkillInfo[];
  systems?: DesignSystemInfo[];
}

/**
 * 跨页面切走保活的 Design 状态：
 *   DesignPage 切到别的会话时会卸载，但进行中的安装/卸载请求仍在后台跑；
 *   把列表与 busyKeys 留在模块级 store，切走再切回仍保持转圈态，安装完成也会立即反映到新挂载的页面。
 */
interface DesignStoreState {
  activeTab: DesignTabType;
  skills: DesignSkillInfo[];
  skillsLoaded: boolean;
  systems: DesignSystemInfo[];
  systemsLoaded: boolean;
  catalog: CatalogDesignItem[] | null;
  busyKeys: Set<string>;
  setActiveTab: (tab: DesignTabType) => void;
  setSkills: (skills: DesignSkillInfo[]) => void;
  setSystems: (systems: DesignSystemInfo[]) => void;
  setCatalog: (catalog: CatalogDesignItem[]) => void;
  addBusy: (keys: string[]) => void;
  removeBusy: (keys: string[]) => void;
  applyCatalogUpdate: (res: CatalogOpResponse) => void;
}

const useDesignStore = create<DesignStoreState>((set) => ({
  activeTab: 'skills',
  skills: [],
  skillsLoaded: false,
  systems: [],
  systemsLoaded: false,
  catalog: null,
  busyKeys: new Set<string>(),
  setActiveTab: (activeTab) => set({ activeTab }),
  setSkills: (skills) => set({ skills, skillsLoaded: true }),
  setSystems: (systems) => set({ systems, systemsLoaded: true }),
  setCatalog: (catalog) => set({ catalog }),
  addBusy: (keys) => set(s => {
    const next = new Set(s.busyKeys);
    for (const k of keys) next.add(k);
    return { busyKeys: next };
  }),
  removeBusy: (keys) => set(s => {
    const next = new Set(s.busyKeys);
    for (const k of keys) next.delete(k);
    return { busyKeys: next };
  }),
  applyCatalogUpdate: (res) => set(s => ({
    catalog: Array.isArray(res.catalog) ? res.catalog : s.catalog,
    skills: Array.isArray(res.skills) ? res.skills : s.skills,
    skillsLoaded: Array.isArray(res.skills) ? true : s.skillsLoaded,
    systems: Array.isArray(res.systems) ? res.systems : s.systems,
    systemsLoaded: Array.isArray(res.systems) ? true : s.systemsLoaded,
  })),
}));

export function DesignPage() {
  const sidebarCollapsed = useApp(s => s.sidebarCollapsed);
  const toast = useApp(s => s.toast);
  const setView = useApp(s => s.setView);
  const dialog = useDialog();

  const activeTab = useDesignStore(s => s.activeTab);
  const setActiveTab = useDesignStore(s => s.setActiveTab);

  const skills = useDesignStore(s => s.skills);
  const skillsLoaded = useDesignStore(s => s.skillsLoaded);
  const setSkills = useDesignStore(s => s.setSkills);
  const [skillsLoading, setSkillsLoading] = useState(!skillsLoaded);
  const [skillsRefreshing, setSkillsRefreshing] = useState(false);

  const systems = useDesignStore(s => s.systems);
  const systemsLoaded = useDesignStore(s => s.systemsLoaded);
  const setSystems = useDesignStore(s => s.setSystems);
  const [systemsLoading, setSystemsLoading] = useState(!systemsLoaded);
  const [systemsRefreshing, setSystemsRefreshing] = useState(false);

  const catalog = useDesignStore(s => s.catalog);
  const setCatalog = useDesignStore(s => s.setCatalog);
  const [catalogError, setCatalogError] = useState<string | null>(null);
  const [catalogLoading, setCatalogLoading] = useState(false);

  const [expandedSkillDesc, setExpandedSkillDesc] = useState<Set<string>>(new Set());
  const [expandedSystemDesc, setExpandedSystemDesc] = useState<Set<string>>(new Set());
  const [expandedMarketDesc, setExpandedMarketDesc] = useState<Set<string>>(new Set());
  const [expandedSystem, setExpandedSystem] = useState<Set<string>>(new Set());
  const [collapsedSections, setCollapsedSections] = useState<Set<string>>(new Set());
  const [selectedSkill, setSelectedSkill] = useState<string | null>(null);
  const [selectedSystem, setSelectedSystem] = useState<string | null>(null);

  const [skillsQuery, setSkillsQuery] = useState('');
  const [systemsQuery, setSystemsQuery] = useState('');
  const [hubQuery, setHubQuery] = useState('');

  const busyKeys = useDesignStore(s => s.busyKeys);
  const [demoBusyKeys, setDemoBusyKeys] = useState<Set<string>>(new Set());
  // 已安装资源卡片的「⋯」菜单（删除）
  const [cardMenu, setCardMenu] = useState<{ item: CatalogDesignItem; anchor: DOMRect } | null>(null);

  // 右侧文件预览/编辑窗口（复用 EcoPage 的 FileTab，作用域 ~designs）
  const panel = useApp(s => s.panels[DESIGN_SCOPE]) || { tabs: [], collapsed: false };
  const updatePanel = useApp(s => s.updatePanel);
  const [panelW, setPanelW] = usePanelWidth('designPanel', 520, 320, 1200);
  const activeFileTab = activeTab !== 'hub' ? (panel.tabs.find(tb => tb.id === panel.activeId) || panel.tabs[0]) : undefined;

  const loadSkills = (refresh = false) => {
    if (refresh) setSkillsRefreshing(true); else if (!useDesignStore.getState().skillsLoaded) setSkillsLoading(true);
    api<DesignSkillInfo[]>('GET', `/api/design/skills${refresh ? '?refresh=1' : ''}`)
      .then(data => setSkills(data || []))
      .catch(e => toast(e.message, 'error'))
      .finally(() => { setSkillsLoading(false); setSkillsRefreshing(false); });
  };

  const loadSystems = (refresh = false) => {
    if (refresh) setSystemsRefreshing(true); else if (!useDesignStore.getState().systemsLoaded) setSystemsLoading(true);
    api<DesignSystemInfo[]>('GET', `/api/design/systems${refresh ? '?refresh=1' : ''}`)
      .then(data => setSystems(data || []))
      .catch(e => toast(e.message, 'error'))
      .finally(() => { setSystemsLoading(false); setSystemsRefreshing(false); });
  };

  const loadCatalog = () => {
    setCatalogLoading(true);
    api<CatalogDesignItem[]>('GET', '/api/design/catalog')
      .then(data => { setCatalog(data || []); setCatalogError(null); })
      .catch(e => setCatalogError(e.message || ''))
      .finally(() => setCatalogLoading(false));
  };

  useEffect(() => {
    loadSkills(false);
    loadSystems(false);
    loadCatalog();
  }, []);

  const handleRefresh = () => {
    if (activeTab === 'hub') loadCatalog();
    else if (activeTab === 'skills') loadSkills(true);
    else loadSystems(true);
  };

  const toggleSet = (setter: React.Dispatch<React.SetStateAction<Set<string>>>, key: string) => {
    setter(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key); else next.add(key);
      return next;
    });
  };

  const openDesignFile = (relPath: string, title: string) => {
    updatePanel(DESIGN_SCOPE, s => {
      const exist = s.tabs.find(tb => tb.type === 'files' && tb.path === relPath);
      if (exist) return { ...s, collapsed: false, activeId: exist.id };
      const tab: PanelTab = { id: `df${Date.now()}`, type: 'files', path: relPath, title, history: [], index: -1 };
      return { ...s, collapsed: false, tabs: [...s.tabs, tab], activeId: tab.id };
    });
  };

  const closeFileTab = (id: string) => updatePanel(DESIGN_SCOPE, s => {
    const tabs = s.tabs.filter(tb => tb.id !== id);
    return { ...s, tabs, activeId: s.activeId === id ? tabs[tabs.length - 1]?.id : s.activeId };
  });

  /** 快捷入口生成 Demo：新建独立 Design 会话并自动发送指令（不污染用户项目目录） */
  const handleDemo = async (skillName: string) => {
    if (!skillName || demoBusyKeys.has(skillName)) return;
    const modelData = useApp.getState().modelData;
    if (!modelData?.modelList?.length) {
      toast(t('chat.noModel'), 'warn');
      setView({ type: 'settings', tab: 'models' });
      return;
    }
    setDemoBusyKeys(prev => new Set(prev).add(skillName));
    try {
      const latestMain = modelData.taskConfig?.main || undefined;
      const rec = await useApp.getState().createSession(undefined, latestMain);
      const sessions = useSessions.getState();
      await sessions.setAgentMode(rec.id, 'Design');
      await sessions.send(rec.id, t('design.demoPrompt', { name: skillName }));
      setView({ type: 'chat', sessionId: rec.id });
    } catch (e: any) {
      toast(e.message, 'error');
    } finally {
      setDemoBusyKeys(prev => {
        const next = new Set(prev);
        next.delete(skillName);
        return next;
      });
    }
  };

  const handleInstallCatalog = async (item: CatalogDesignItem) => {
    const store = useDesignStore.getState();
    const depIds = (item.requiresIds || []).filter(depId => {
      const dep = (store.catalog || []).find(x => x.id === depId);
      return dep && !dep.installed;
    });
    const keys = [`${item.id}:install`, ...depIds.map(d => `${d}:install`)];
    store.addBusy(keys);
    try {
      let res = await api<CatalogOpResponse>('POST', '/api/design/install', { id: item.id });
      if (res?.needConfirm) {
        const ok = await dialog.confirm({
          title: t('design.install'),
          okText: t('design.overwrite'),
          message: t('design.confirmOverwrite', { name: item.name }),
        });
        if (!ok) return;
        res = await api<CatalogOpResponse>('POST', '/api/design/install', { id: item.id, overwrite: true });
      }
      useDesignStore.getState().applyCatalogUpdate(res);
      useApp.getState().toast(t('design.installedToast', { name: item.name }));
    } catch (e: any) {
      useApp.getState().toast(e.message, 'error');
    } finally {
      useDesignStore.getState().removeBusy(keys);
    }
  };

  const handleUninstallCatalog = async (item: CatalogDesignItem) => {
    const ok = await dialog.confirm({
      title: t('design.uninstall'),
      danger: true,
      okText: t('design.uninstall'),
      message: t('design.confirmUninstall', { name: item.name }),
    });
    if (!ok) return;
    const key = `${item.id}:uninstall`;
    useDesignStore.getState().addBusy([key]);
    try {
      const res = await api<CatalogOpResponse>('POST', '/api/design/uninstall', { id: item.id });
      useDesignStore.getState().applyCatalogUpdate(res);
      useApp.getState().toast(t('design.uninstalledToast', { name: item.name }));
    } catch (e: any) {
      useApp.getState().toast(e.message, 'error');
    } finally {
      useDesignStore.getState().removeBusy([key]);
    }
  };

  const marketGroups = useMemo(() => {
    const q = hubQuery.trim().toLowerCase();
    const list = (catalog || []).filter(i => !q
      || [i.name, i.subtitle, i.description, i.repo, i.subPath].some(x => (x || '').toLowerCase().includes(q)));
    const kinds: DesignResourceKind[] = ['system', 'skill'];
    return kinds
      .map(kind => ({ kind, items: list.filter(i => i.kind === kind) }))
      .filter(g => g.items.length > 0);
  }, [catalog, hubQuery]);

  const filteredSkills = useMemo(() => {
    const q = skillsQuery.trim().toLowerCase();
    if (!q) return skills;
    return skills.filter(s =>
      s.folderName.toLowerCase().includes(q)
      || (s.name || '').toLowerCase().includes(q)
      || (s.description || '').toLowerCase().includes(q),
    );
  }, [skills, skillsQuery]);

  const filteredSystems = useMemo(() => {
    const q = systemsQuery.trim().toLowerCase();
    if (!q) return systems;
    return systems.filter(s =>
      s.folderName.toLowerCase().includes(q)
      || (s.name || '').toLowerCase().includes(q)
      || (s.description || '').toLowerCase().includes(q),
    );
  }, [systems, systemsQuery]);

  const isRefreshing = activeTab === 'hub' ? catalogLoading : activeTab === 'skills' ? skillsRefreshing : systemsRefreshing;

  const renderSectionHeader = (title: string, dirPath: string, sectionKey: string) => {
    const isCollapsed = collapsedSections.has(sectionKey);
    return (
      <button
        type="button"
        onClick={() => toggleSet(setCollapsedSections, sectionKey)}
        className="flex items-center gap-1.5 text-sm font-semibold text-fg/90 hover:text-fg select-none mb-3"
      >
        <Caret open={!isCollapsed} size={13} className="text-muted" />
        <span>{title}</span>
        <span className="text-xs font-normal text-muted">({dirPath})</span>
      </button>
    );
  };

  const renderSystemIcon = (swatches: DesignSystemColor[]) => {
    const cells = Array.from({ length: 4 }, (_, i) => swatches[i] || { key: '', value: 'rgba(0,0,0,0.06)' });
    return (
      <div className="w-8 h-8 rounded-lg shrink-0 overflow-hidden grid grid-cols-2 grid-rows-2 border border-border">
        {cells.map((c, i) => (
          <div key={`${c.key}-${i}`} title={c.key ? `${c.key}: ${c.value}` : undefined} style={{ background: c.value }} />
        ))}
      </div>
    );
  };

  const renderColorPalette = (colors: DesignSystemColor[]) => {
    if (!colors || colors.length === 0) return null;
    return (
      <div
        className="grid gap-2 pt-2"
        style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(56px, 1fr))' }}
      >
        {colors.map((c, i) => (
          <div
            key={`${c.key}-${i}`}
            title={`${c.key}: ${c.value}`}
            className="flex flex-col items-center gap-1 min-w-0"
          >
            <div
              className="w-full aspect-square rounded-md border border-border"
              style={{ background: c.value }}
            />
            <span className="text-[11px] text-muted w-full text-center truncate">{c.key}</span>
          </div>
        ))}
      </div>
    );
  };

  const renderSkillsList = () => {
    if (skillsLoading) return <div className="text-muted text-sm flex items-center gap-2"><Spinner />{t('common.loading')}</div>;
    const isCollapsed = collapsedSections.has(SKILLS_SECTION_KEY);
    const hasQuery = !!skillsQuery.trim();
    return (
      <div className="flex flex-col gap-3">
        {skills.length > 0 && (
          <div className="flex items-center">
            <SearchBox value={skillsQuery} onChange={setSkillsQuery} placeholder={t('design.searchSkills')} />
          </div>
        )}
        {filteredSkills.length === 0 ? (
          hasQuery ? (
            <div className="text-muted text-sm py-4">{t('design.noMatchSkills')}</div>
          ) : (
            <EmptyState
              icon={<Sparkles size={22} />}
              title={t('design.emptySkillsTitle')}
              hint={<>
                {t('design.emptySkillsHint')}
                <div className="mt-1 font-mono text-[11px]">{SKILLS_SECTION_PATH}</div>
              </>}
              actionLabel={t('design.goHub')}
              onAction={() => setActiveTab('hub')}
            />
          )
        ) : (
          <div>
            {renderSectionHeader(t('design.userLevel'), SKILLS_SECTION_PATH, SKILLS_SECTION_KEY)}
            {!isCollapsed && (
              <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))' }}>
                {filteredSkills.map((skill, idx) => {
                  const itemKey = skill.folderName || String(idx);
                  const demoBusy = demoBusyKeys.has(skill.folderName);
                  return (
                    <div
                      key={itemKey}
                      onClick={() => setSelectedSkill(prev => (prev === itemKey ? null : itemKey))}
                      className={cn(
                        'rounded-xl border bg-white p-4 flex flex-col gap-2.5 hover:shadow-sm transition-shadow cursor-pointer',
                        selectedSkill === itemKey ? 'border-accent ring-1 ring-accent/25' : 'border-border hover:border-accent',
                      )}
                    >
                      <div className="flex items-center gap-2.5 min-w-0">
                        <NameIcon name={skill.folderName} />
                        <div className="flex-1 min-w-0">
                          <div className="font-medium text-sm truncate" title={skill.folderName}>{skill.folderName}</div>
                          {skill.name && skill.name !== skill.folderName && (
                            <div className="text-[11px] text-muted truncate" title={skill.name}>{skill.name}</div>
                          )}
                        </div>
                        <div className="flex items-center gap-0.5 shrink-0">
                          <button
                            type="button"
                            disabled={demoBusy}
                            title={t('design.demo')}
                            onClick={() => void handleDemo(skill.folderName)}
                            className="p-1.5 rounded-md text-muted hover:text-fg hover:bg-black/[0.06] disabled:opacity-50"
                          >
                            {demoBusy ? <Spinner /> : <PlayIcon />}
                          </button>
                          <button
                            type="button"
                            title={t('design.openSkillMd')}
                            onClick={() => openDesignFile(`skills/${skill.folderName}/SKILL.md`, skill.folderName)}
                            className="p-1.5 rounded-md text-muted hover:text-fg hover:bg-black/[0.06]"
                          >
                            <OpenIcon />
                          </button>
                        </div>
                      </div>
                      <ClampDescription
                        text={skill.description || t('design.noDescription')}
                        expanded={expandedSkillDesc.has(itemKey)}
                        onToggle={() => toggleSet(setExpandedSkillDesc, itemKey)}
                      />
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderSystemsList = () => {
    if (systemsLoading) return <div className="text-muted text-sm flex items-center gap-2"><Spinner />{t('common.loading')}</div>;
    const isCollapsed = collapsedSections.has(SYSTEMS_SECTION_KEY);
    const hasQuery = !!systemsQuery.trim();
    return (
      <div className="flex flex-col gap-3">
        {systems.length > 0 && (
          <div className="flex items-center">
            <SearchBox value={systemsQuery} onChange={setSystemsQuery} placeholder={t('design.searchSystems')} />
          </div>
        )}
        {filteredSystems.length === 0 ? (
          hasQuery ? (
            <div className="text-muted text-sm py-4">{t('design.noMatchSystems')}</div>
          ) : (
            <EmptyState
              icon={<Palette size={22} />}
              title={t('design.emptySystemsTitle')}
              hint={<>
                {t('design.emptySystemsHint')}
                <div className="mt-1 font-mono text-[11px]">{SYSTEMS_SECTION_PATH}</div>
              </>}
              actionLabel={t('design.goHub')}
              onAction={() => setActiveTab('hub')}
            />
          )
        ) : (
          <div>
            {renderSectionHeader(t('design.userLevel'), SYSTEMS_SECTION_PATH, SYSTEMS_SECTION_KEY)}
            {!isCollapsed && (
              <div className="flex flex-col gap-2.5">
                {filteredSystems.map((system, idx) => {
                  const itemKey = system.folderName || String(idx);
                  const isExpanded = expandedSystem.has(itemKey);
                  const rawSwatches = system.swatches && system.swatches.length > 0 ? system.swatches : system.colors;
                  const swatchSource = sortSwatches(rawSwatches || []);
                  return (
                    <div
                      key={itemKey}
                      className={cn(
                        'rounded-xl border bg-white hover:shadow-sm transition-shadow',
                        selectedSystem === itemKey ? 'border-accent ring-1 ring-accent/25' : 'border-border hover:border-accent',
                      )}
                    >
                      <div
                        className="flex items-center gap-2.5 px-3.5 py-3 cursor-pointer select-none"
                        onClick={() => {
                          const willExpand = !isExpanded;
                          toggleSet(setExpandedSystem, itemKey);
                          setSelectedSystem(willExpand ? itemKey : null);
                        }}
                      >
                        <Caret open={isExpanded} size={13} className="text-muted shrink-0" />
                        {renderSystemIcon(swatchSource)}
                        <div className="flex-1 min-w-0">
                          <div className="font-medium text-sm truncate" title={system.folderName}>{system.folderName}</div>
                          {system.name && system.name !== system.folderName && (
                            <div className="text-[11px] text-muted truncate" title={system.name}>{system.name}</div>
                          )}
                        </div>
                        <div className="flex items-center shrink-0" onClick={e => e.stopPropagation()}>
                          <button
                            type="button"
                            title={t('design.openDesignMd')}
                            onClick={() => openDesignFile(`design-systems/${system.folderName}/DESIGN.md`, system.folderName)}
                            className="p-1.5 rounded-md text-muted hover:text-fg hover:bg-black/[0.06]"
                          >
                            <OpenIcon />
                          </button>
                        </div>
                      </div>
                      {isExpanded && (
                        <div className="px-4 pb-4 pt-0 flex flex-col gap-2 border-t border-border/60">
                          <ClampDescription
                            className="pt-2.5"
                            text={system.description || t('design.noDescription')}
                            expanded={expandedSystemDesc.has(itemKey)}
                            onToggle={() => toggleSet(setExpandedSystemDesc, itemKey)}
                          />
                          {renderColorPalette(system.colors)}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        )}
      </div>
    );
  };

  const renderMarket = () => {
    if (!catalog && catalogLoading) {
      return <div className="text-muted text-sm flex items-center gap-2"><Spinner />{t('common.loading')}</div>;
    }
    if (!catalog && catalogError !== null) {
      return (
        <div className="text-sm text-danger flex items-center gap-3">
          <span>{t('design.loadFailed', { error: catalogError })}</span>
          <Button size="sm" onClick={loadCatalog}>{t('common.retry')}</Button>
        </div>
      );
    }
    if (!catalog || catalog.length === 0) {
      return <EmptyState icon={<Package size={22} />} title={t('design.marketEmpty')} />;
    }
    return (
      <div className="flex flex-col gap-6">
        <div className="flex items-center">
          <SearchBox value={hubQuery} onChange={setHubQuery} placeholder={t('design.searchHub')} />
        </div>
        {marketGroups.length === 0 && (
          <div className="text-muted text-sm py-4">{t('design.noMatchHub')}</div>
        )}
        {marketGroups.map(g => (
          <section key={g.kind}>
            <div className="flex items-baseline gap-2 mb-3">
              <h2 className="text-sm font-semibold">
                {t(g.kind === 'system' ? 'design.tab.systems' : 'design.tab.skills')}
              </h2>
              <span className="text-xs text-muted">{g.items.length}</span>
            </div>
            <div className="grid gap-3" style={{ gridTemplateColumns: 'repeat(auto-fill, minmax(270px, 1fr))' }}>
              {g.items.map(item => {
                const installing = busyKeys.has(`${item.id}:install`);
                const uninstalling = busyKeys.has(`${item.id}:uninstall`);
                return (
                  <div key={item.id} className="rounded-xl border border-border bg-white p-4 flex flex-col gap-2.5 hover:shadow-sm transition-shadow">
                    <div className="flex items-center gap-2.5">
                      <NameIcon name={item.name} />
                      <div className="flex-1 min-w-0">
                        <div className="font-medium text-sm truncate" title={item.name}>{item.name}</div>
                        {(item.subtitle || item.subPath) && (
                          <div className="text-[11px] text-muted truncate" title={`${item.repo}/${item.subPath}`}>
                            {item.subtitle || item.subPath}
                          </div>
                        )}
                      </div>
                    </div>
                    <ClampDescription
                      className="flex-1"
                      text={item.description || t('design.noDescription')}
                      expanded={expandedMarketDesc.has(item.id)}
                      onToggle={() => toggleSet(setExpandedMarketDesc, item.id)}
                    />
                    {item.requires && item.requires.length > 0 && (
                      <div className="text-[11px] text-muted bg-black/[0.03] px-2 py-1 rounded-md">
                        {t('design.installWith', { names: item.requires.join(', ') })}
                      </div>
                    )}
                    <div className="flex items-center gap-2 pt-0.5">
                      {item.repoUrl && (
                        <a
                          href={item.repoUrl}
                          target="_blank"
                          rel="noopener noreferrer"
                          title={item.repoUrl}
                          className="inline-flex items-center gap-1 min-w-0 text-[11px] text-muted hover:text-fg hover:underline"
                        >
                          <GithubIcon size={12} className="shrink-0" />
                          <span className="truncate">{item.repo}</span>
                        </a>
                      )}
                      <span className="flex-1" />
                      {item.installed ? (
                        <div className="flex items-center shrink-0">
                          {uninstalling ? (
                            <span className="p-1.5 text-muted"><Spinner /></span>
                          ) : (
                            <button
                              type="button"
                              title={t('design.uninstall')}
                              onClick={e => setCardMenu({ item, anchor: e.currentTarget.getBoundingClientRect() })}
                              className="p-1.5 rounded-md text-muted hover:text-fg hover:bg-black/[0.06]"
                            >
                              <MoreHorizontal size={14} />
                            </button>
                          )}
                        </div>
                      ) : (
                        <Button
                          variant="primary"
                          size="sm"
                          className="min-w-16"
                          disabled={installing}
                          onClick={() => void handleInstallCatalog(item)}
                        >
                          {installing ? <Spinner /> : t('design.install')}
                        </Button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        ))}
        <Popover anchor={cardMenu?.anchor ?? null} onClose={() => setCardMenu(null)} align="right">
          <MenuItem
            danger
            onClick={() => {
              const item = cardMenu?.item;
              setCardMenu(null);
              if (item) void handleUninstallCatalog(item);
            }}
          >
            {t('design.uninstall')}
          </MenuItem>
        </Popover>
      </div>
    );
  };

  return (
    <div className="flex-1 min-h-0 flex flex-col">
      <div className={cn('app-drag h-11 shrink-0 flex items-center gap-2 px-4 pt-px border-b border-border', sidebarCollapsed && collapsedHeaderPad)}>
        <TabBtn active={activeTab === 'skills'} count={skills.length} onClick={() => setActiveTab('skills')}>
          {t('design.tab.skills')}
        </TabBtn>
        <TabBtn active={activeTab === 'systems'} count={systems.length} onClick={() => setActiveTab('systems')}>
          {t('design.tab.systems')}
        </TabBtn>
        <TabBtn active={activeTab === 'hub'} count={catalog?.length} onClick={() => setActiveTab('hub')}>
          {t('design.tab.hub')}
        </TabBtn>
        <span className="flex-1" />
        <button
          type="button"
          onClick={handleRefresh}
          disabled={isRefreshing}
          title={t('design.refresh')}
          className="app-no-drag p-1.5 rounded-md text-muted hover:text-fg hover:bg-black/[0.05] disabled:opacity-50"
        >
          {isRefreshing ? <Spinner /> : <RefreshCw size={14} />}
        </button>
      </div>

      <div className="flex-1 min-h-0 flex">
        <div className="flex-1 min-w-0 overflow-y-auto">
          <div className="max-w-4xl mx-auto p-6">
            {activeTab === 'hub' ? renderMarket() : (
              <>
                <div style={{ display: activeTab === 'skills' ? 'block' : 'none' }}>
                  {renderSkillsList()}
                </div>
                <div style={{ display: activeTab === 'systems' ? 'block' : 'none' }}>
                  {renderSystemsList()}
                </div>
              </>
            )}
          </div>
        </div>

        {/* 页内右侧：文件预览/编辑窗口（复用会话面板 FileTab，作用域 ~designs） */}
        {activeFileTab && (
          <>
            <ResizeHandle side="right" width={panelW} onResize={setPanelW} />
            <div style={{ width: panelW, maxWidth: '70%' }} className="shrink-0 border-l border-border flex flex-col bg-white">
              <div className="h-11 shrink-0 flex items-center gap-0.5 px-1.5 overflow-x-auto scrollbar-none">
                {panel.tabs.map(tab => (
                  <div
                    key={tab.id}
                    onClick={() => updatePanel(DESIGN_SCOPE, s => ({ ...s, activeId: tab.id }))}
                    className={cn(
                      'group flex items-center gap-1.5 h-7 pl-2 pr-1 rounded-md text-xs cursor-pointer max-w-44 shrink-0 select-none',
                      tab.id === activeFileTab.id ? 'bg-black/[0.07] text-fg' : 'text-muted hover:text-fg hover:bg-black/[0.05]',
                    )}
                  >
                    <FileIcon fileName={tab.path || ''} size={12} />
                    <span className="truncate">{tab.title || tab.path}</span>
                    <button
                      type="button"
                      onClick={e => { e.stopPropagation(); closeFileTab(tab.id); }}
                      className="p-0.5 rounded text-muted hover:text-fg"
                    >
                      <X size={11} />
                    </button>
                  </div>
                ))}
              </div>
              <div className="flex-1 min-h-0 flex flex-col border-t border-border">
                <FileTab key={activeFileTab.id} sessionId={DESIGN_SCOPE} tab={activeFileTab} />
              </div>
            </div>
          </>
        )}
      </div>
    </div>
  );
}
