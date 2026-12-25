import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Plus, SquarePen, Settings, Layers, CalendarClock, Blocks, ChartColumn, MessageSquare, Folder, PanelLeft, MoreHorizontal, Palette } from 'lucide-react';
import { useApp } from '../../store/app';
import { useSessions } from '../../store/sessions';
import { pendingBlocks } from '../../../../shared/transcript';
import { PROJECTS_PREVIEW } from '../../../../shared/types';
import type { ProjectRecord, SessionRecord } from '../../../../shared/types';
import { Caret, Popover, MenuItem, MenuSep, useContextMenu, useDialog, cn, relTime } from '../../common/ui';
import { t } from '../../i18n';
import { CreateProjectDialog } from '../../common/CreateProjectDialog';
import { macTitleBar } from '../../common/desktop';

/** 侧栏布局持久化（项目展开集合 + 两个分组开合），刷新后保持不变 */
const LAYOUT_KEY = 'sema.webui.sidebar';
function loadLayout(): { expanded: Record<string, boolean>; projectsOpen: boolean; sessionsOpen: boolean } {
  try {
    const v = JSON.parse(localStorage.getItem(LAYOUT_KEY) || '{}');
    return { expanded: v.expanded || {}, projectsOpen: v.projectsOpen !== false, sessionsOpen: v.sessionsOpen !== false };
  } catch { return { expanded: {}, projectsOpen: true, sessionsOpen: true }; }
}

/** 项目行的拖动排序状态与回调（由侧栏统一管理，仅项目支持拖动） */
interface ProjectDnd {
  /** 有项目正在被拖动 */
  active: boolean;
  /** 本项目正在被拖动 */
  dragging: boolean;
  /** 插入指示线：画在本节点上沿 / 下沿 */
  mark: 'before' | 'after' | null;
  onStart(): void;
  onEnd(): void;
  /** 拖到本节点上：before = 指针在项目行上半部 */
  onOver(before: boolean): void;
}

export function Sidebar({ width }: { width: number }) {
  const registry = useApp(s => s.registry);
  const toast = useApp(s => s.toast);
  const view = useApp(s => s.view);
  const setView = useApp(s => s.setView);
  const setSidebarCollapsed = useApp(s => s.setSidebarCollapsed);
  const [expanded, setExpanded] = useState<Record<string, boolean>>(() => loadLayout().expanded);
  const [projectsOpen, setProjectsOpen] = useState(() => loadLayout().projectsOpen);
  const [sessionsOpen, setSessionsOpen] = useState(() => loadLayout().sessionsOpen);
  useEffect(() => {
    localStorage.setItem(LAYOUT_KEY, JSON.stringify({ expanded, projectsOpen, sessionsOpen }));
  }, [expanded, projectsOpen, sessionsOpen]);

  // 项目顺序即注册表里的数组顺序（服务端维护：新项目插最前，拖动调整），不随活跃时间变化
  const projects = registry.projects;
  const standalone = useMemo(() => registry.sessions.filter(s => !s.projectId).sort((a, b) => b.lastActiveAt - a.lastActiveAt), [registry.sessions]);
  const byProject = useMemo(() => {
    const m: Record<string, SessionRecord[]> = {};
    for (const s of registry.sessions) if (s.projectId) (m[s.projectId] ||= []).push(s);
    for (const k of Object.keys(m)) m[k].sort((a, b) => b.lastActiveAt - a.lastActiveAt);
    return m;
  }, [registry.sessions]);

  // 新会话只切到草稿页，首次发送时才创建记录（避免堆积空会话）
  const newSession = (projectId?: string) => {
    if (projectId) setExpanded(e => ({ ...e, [projectId]: true }));
    setView({ type: 'draft', projectId });
  };

  // 新建项目弹窗（名称 + 可选源文件夹，覆盖原「新建 / 导入」两个入口）
  const [creating, setCreating] = useState(false);
  // 「更多」弹出菜单锚点（收纳定时任务 / 使用情况 / 设计资源）：悬浮即展开，点击也可展开
  const [moreAnchor, setMoreAnchor] = useState<DOMRect | null>(null);
  const moreBtnRef = useRef<HTMLButtonElement>(null);
  const moreTimer = useRef<ReturnType<typeof setTimeout>>();
  const cancelMoreTimer = () => clearTimeout(moreTimer.current);
  // 悬浮有 80ms 延迟，避免鼠标划过就弹出
  const openMore = () => {
    cancelMoreTimer();
    moreTimer.current = setTimeout(() => {
      const r = moreBtnRef.current?.getBoundingClientRect();
      if (r) setMoreAnchor(r);
    }, 80);
  };
  // 关闭有 150ms 延迟，让鼠标能跨过按钮与面板之间的间隙移入面板
  const closeMore = () => {
    cancelMoreTimer();
    moreTimer.current = setTimeout(() => setMoreAnchor(null), 150);
  };
  useEffect(() => cancelMoreTimer, []);

  const activeId = view.type === 'chat' ? view.sessionId : undefined;

  // 项目默认只显示前 N 个，点「展开显示」看全部；当前会话 / 草稿所在项目不在前 N 个时自动展开（与项目内会话的规则一致）
  const [showAllProjectsManual, setShowAllProjects] = useState(false);
  // 项目分组收起后重置，再展开时回到只显示前 N 个
  useEffect(() => { if (!projectsOpen) setShowAllProjects(false); }, [projectsOpen]);
  const activeProjectId = view.type === 'chat' ? registry.sessions.find(s => s.id === view.sessionId)?.projectId
    : view.type === 'draft' ? view.projectId : undefined;
  const showAllProjects = showAllProjectsManual || projects.findIndex(p => p.id === activeProjectId) >= PROJECTS_PREVIEW;
  const shownProjects = showAllProjects ? projects : projects.slice(0, PROJECTS_PREVIEW);

  // 拖动调整项目顺序（仅项目，会话不参与）：dropIdx 是可见列表里的插入位置（0..shownProjects.length）；
  // 可见列表是完整列表的前缀，下标可直接用于完整列表
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropIdx, setDropIdx] = useState<number | null>(null);
  const endDrag = () => { setDragId(null); setDropIdx(null); };
  const dragFrom = dragId ? projects.findIndex(p => p.id === dragId) : -1;
  // 落点紧挨原位置（上沿 / 下沿）等于没动：不画指示线，松手也不提交
  const markIdx = dragFrom >= 0 && dropIdx !== null && dropIdx !== dragFrom && dropIdx !== dragFrom + 1 ? dropIdx : null;
  const dropProject = () => {
    const id = dragId, to = markIdx;
    endDrag();
    if (!id || to === null) return;
    const ids = projects.map(p => p.id);
    ids.splice(dragFrom, 1);
    ids.splice(to > dragFrom ? to - 1 : to, 0, id);
    useApp.getState().reorderProjects(ids).catch(e => toast(e.message, 'error'));
  };
  // 整个侧栏都是落点（松手处不是落点时浏览器不派发 drop）：指针冲出项目列表上 / 下沿时落点钉在首 / 尾；
  // 移出侧栏则撤掉指示线，那里松手不生效
  const listRef = useRef<HTMLDivElement>(null);
  const onAsideDragOver = (e: React.DragEvent) => {
    if (!dragId) return;
    e.preventDefault();
    const r = listRef.current?.getBoundingClientRect();
    if (!r) return;
    if (e.clientY < r.top) setDropIdx(0);
    else if (e.clientY > r.bottom) setDropIdx(shownProjects.length);
  };
  const onAsideDragLeave = (e: React.DragEvent) => {
    if (!dragId) return;
    const r = e.currentTarget.getBoundingClientRect();
    if (e.clientX <= r.left || e.clientX >= r.right || e.clientY <= r.top || e.clientY >= r.bottom) setDropIdx(null);
  };

  return (
    <aside style={{ width }} className="shrink-0 h-full flex flex-col border-r border-border bg-panel"
      onDragOver={onAsideDragOver} onDragLeave={onAsideDragLeave}
      onDrop={e => { if (!dragId) return; e.preventDefault(); dropProject(); }}>
      {/* Design 模式会话图标的七彩渐变描边（跨 svg 引用，仅需定义一次） */}
      <svg width="0" height="0" style={{ position: 'absolute' }} aria-hidden="true">
        <defs>
          <linearGradient id="design-session-gradient" x1="0" y1="0" x2="1" y2="1">
            <stop offset="0%" stopColor="#ff5c5c" />
            <stop offset="25%" stopColor="#ffb648" />
            <stop offset="50%" stopColor="#5cd68c" />
            <stop offset="75%" stopColor="#4ea1ff" />
            <stop offset="100%" stopColor="#9575ff" />
          </linearGradient>
        </defs>
      </svg>
      <div className="p-2 pb-0.5 flex flex-col gap-0.5">
        {/* macOS 桌面版：顶部单独一行充当标题栏，红绿灯在左、收起按钮紧随其后，整行可拖动窗口；标题落到下一行。全屏时红绿灯隐藏，按钮贴到左边 */}
        {macTitleBar && (
          <div className="app-drag flex items-center h-11 -mx-2 -mt-2 pl-[76px] [html.mac-fullscreen_&]:pl-2">
            <button onClick={() => setSidebarCollapsed(true)} className="app-no-drag p-1 rounded text-muted hover:text-fg hover:bg-black/[0.05]" title={t('app.hideSidebar')}><PanelLeft size={15} /></button>
          </div>
        )}
        <div className="flex items-center justify-between px-2 h-8 mb-1.5">
          <span className="text-base font-semibold tracking-wide">{t('app.name')}</span>
          {!macTitleBar && <button onClick={() => setSidebarCollapsed(true)} className="p-1 rounded text-muted hover:text-fg hover:bg-black/[0.05]" title={t('app.hideSidebar')}><PanelLeft size={15} /></button>}
        </div>
        <NavItem icon={<SquarePen size={15} />} label={t('sidebar.newSession')} active={view.type === 'draft' && !view.projectId} onClick={() => newSession()} />
      </div>

      <div className="flex-1 min-h-0 overflow-y-auto px-2 pb-3">
        {/* 非固定入口：模型管理 / 系统配置及后续新增入口，随列表一起滚动 */}
        <NavItem icon={<Layers size={15} />} label={t('sidebar.models')} active={view.type === 'models'} onClick={() => setView({ type: 'models' })} />
        <NavItem icon={<Settings size={15} />} label={t('sidebar.system')} active={view.type === 'system'} onClick={() => setView({ type: 'system' })} />
        <NavItem icon={<Blocks size={15} />} label={t('sidebar.eco')} active={view.type === 'eco'} onClick={() => setView({ type: 'eco' })} />
        <button
          ref={moreBtnRef}
          onMouseEnter={openMore}
          onMouseLeave={closeMore}
          onClick={e => { cancelMoreTimer(); setMoreAnchor(e.currentTarget.getBoundingClientRect()); }}
          className={cn('flex items-center gap-2 h-8 px-2 rounded-md text-sm w-full text-left text-fg/90 hover:bg-black/[0.05]',
            (moreAnchor || view.type === 'schedule' || view.type === 'design' || view.type === 'usage') && 'bg-black/[0.05]')}
        >
          <MoreHorizontal size={15} /><span>{t('sidebar.more')}</span>
        </button>
        <Popover anchor={moreAnchor} anchorRef={moreBtnRef} side="right"
          onClose={() => { cancelMoreTimer(); setMoreAnchor(null); }}
          onMouseEnter={cancelMoreTimer} onMouseLeave={closeMore}>
          <MenuItem onClick={() => { setMoreAnchor(null); setView({ type: 'schedule' }); }}>
            <span className="inline-flex items-center gap-2"><CalendarClock size={14} className="text-muted" />{t('sidebar.schedule')}</span>
          </MenuItem>
          <MenuItem onClick={() => { setMoreAnchor(null); setView({ type: 'design' }); }}>
            <span className="inline-flex items-center gap-2"><Palette size={14} className="text-muted" />{t('sidebar.design')}</span>
          </MenuItem>
          <MenuItem onClick={() => { setMoreAnchor(null); setView({ type: 'usage' }); }}>
            <span className="inline-flex items-center gap-2"><ChartColumn size={14} className="text-muted" />{t('sidebar.usage')}</span>
          </MenuItem>
        </Popover>

        {/* 项目 */}
        <SectionHeader label={t('sidebar.projects')} className="mt-2" open={projectsOpen} onToggle={() => setProjectsOpen(v => !v)} action={
          <button onClick={() => setCreating(true)} className="p-1 rounded text-muted hover:text-fg hover:bg-black/[0.05]" title={t('sidebar.newProject')}><Plus size={14} /></button>
        } />
        <CreateProjectDialog open={creating} onClose={() => setCreating(false)} onCreated={p => { setProjectsOpen(true); setExpanded(e => ({ ...e, [p.id]: true })); }} />
        {projectsOpen && projects.length === 0 && <div className="px-2 py-1 text-xs text-muted">{t('sidebar.noProjects')}</div>}
        <div ref={listRef}>
          {projectsOpen && shownProjects.map((p, i) => (
            <ProjectNode key={p.id} project={p} sessions={byProject[p.id] || []} expanded={!!expanded[p.id]}
              onToggle={() => setExpanded(e => ({ ...e, [p.id]: !e[p.id] }))} activeId={activeId} onNewSession={() => newSession(p.id)}
              dnd={{
                active: !!dragId, dragging: dragId === p.id,
                mark: markIdx === i ? 'before' : markIdx === i + 1 && i === shownProjects.length - 1 ? 'after' : null,
                onStart: () => setDragId(p.id), onEnd: endDrag,
                onOver: before => setDropIdx(before ? i : i + 1),
              }} />
          ))}
        </div>
        {projectsOpen && projects.length > PROJECTS_PREVIEW && !showAllProjects && (
          <button onClick={() => setShowAllProjects(true)} className="h-7 px-2 text-xs text-dim hover:text-fg text-left w-full">{t('sidebar.showAll')}</button>
        )}

        {/* 独立会话 */}
        <SectionHeader label={t('sidebar.sessions')} className="mt-4" open={sessionsOpen} onToggle={() => setSessionsOpen(v => !v)} action={
          <button onClick={() => newSession()} className="p-1 rounded text-muted hover:text-fg hover:bg-black/[0.05]" title={t('sidebar.newSession')}><SquarePen size={14} /></button>
        } />
        {sessionsOpen && standalone.length === 0 && <div className="px-2 py-1 text-xs text-muted">{t('sidebar.noSessions')}</div>}
        {sessionsOpen && standalone.map(s => (
          <SessionItem key={s.id} session={s} active={s.id === activeId}
            onArchived={p => { setProjectsOpen(true); setExpanded(e => ({ ...e, [p.id]: true })); }} />
        ))}
      </div>
    </aside>
  );
}

function NavItem({ icon, label, onClick, active }: { icon: React.ReactNode; label: string; onClick: () => void; active?: boolean }) {
  return (
    <button onClick={onClick} className={cn('flex items-center gap-2 h-8 px-2 rounded-md text-sm w-full text-left hover:bg-black/[0.05]', active ? 'bg-black/[0.06] text-fg' : 'text-fg/90')}>
      {icon}<span>{label}</span>
    </button>
  );
}

/** 分组标题：标题 + 折叠箭头（悬浮显示，折叠时常显）；右侧操作（如新建）悬浮显示 */
function SectionHeader({ label, action, className, open = true, onToggle }: { label: string; action?: React.ReactNode; className?: string; open?: boolean; onToggle?: () => void }) {
  return (
    <div className={cn('group flex items-center h-7 px-2 text-sm text-dim select-none', className)}>
      <button onClick={onToggle} className="inline-flex items-center gap-1">
        <span>{label}</span>
        <Caret open={open} className={cn(open && 'opacity-0 group-hover:opacity-100')} />
      </button>
      <span className="flex-1" />
      <span className="inline-flex items-center gap-0.5 opacity-0 group-hover:opacity-100">{action}</span>
    </div>
  );
}

/** 项目节点默认展示的会话数 */
const PROJECT_SESSIONS_PREVIEW = 5;

/** 确认框里的勾选项：移除项目的「连带删除文件夹」（仅 WebUI 受管目录显示）、删除独立会话的「不再提醒」 */
function CheckOption({ label, onChange }: { label: string; onChange: (v: boolean) => void }) {
  const [checked, setChecked] = useState(false);
  return (
    <label className="inline-flex items-center gap-2 text-sm cursor-pointer select-none">
      <input type="checkbox" checked={checked} onChange={e => { setChecked(e.target.checked); onChange(e.target.checked); }} />
      {label}
    </label>
  );
}

/** 删除独立会话时勾过「不再提醒」：只记在内存里不落盘，本次运行内不再弹确认框，下次启动（或刷新页面）恢复提醒 */
let skipDeleteSessionConfirm = false;

function ProjectNode({ project, sessions, expanded, onToggle, activeId, onNewSession, dnd }: {
  project: ProjectRecord; sessions: SessionRecord[]; expanded: boolean; onToggle: () => void; activeId?: string; onNewSession: () => void; dnd: ProjectDnd;
}) {
  const headRef = useRef<HTMLDivElement>(null);
  const menu = useContextMenu();
  const dialog = useDialog();
  const toast = useApp(s => s.toast);
  const app = useApp.getState;
  // 默认只显示前 N 个会话，点「展开显示」看全部；当前会话不在前 N 个时自动展开
  const [showAllManual, setShowAll] = useState(false);
  // 项目收起后重置，再展开时回到只显示前 N 个
  useEffect(() => { if (!expanded) setShowAll(false); }, [expanded]);
  const showAll = showAllManual || sessions.findIndex(s => s.id === activeId) >= PROJECT_SESSIONS_PREVIEW;
  const rename = async () => {
    const name = await dialog.prompt({ title: t('menu.rename'), defaultValue: project.name });
    if (name && name !== project.name) app().renameProject(project.id, name).catch(e => toast(e.message, 'error'));
  };
  const remove = async () => {
    const del = { current: false };
    const ok = await dialog.confirm({
      title: t('menu.remove'), danger: true, okText: t('menu.remove'),
      message: t(project.managedWorkingDir ? 'dialog.confirmRemoveProjectManaged' : 'dialog.confirmRemoveProject', { name: project.name }),
      extra: project.managedWorkingDir ? <CheckOption label={t('dialog.removeProjectDeleteFiles')} onChange={v => { del.current = v; }} /> : undefined,
    });
    if (ok) app().removeProject(project.id, del.current).catch(e => toast(e.message, 'error'));
  };
  return (
    // 整个节点（含展开的会话列表）都参与定位：指针在项目行上半部插到本项目之前，其余位置插到之后；松手由侧栏统一处理
    <div className="relative"
      onDragOver={e => {
        if (!dnd.active) return;
        e.preventDefault();
        const r = headRef.current?.getBoundingClientRect();
        if (r) dnd.onOver(e.clientY < r.top + r.height / 2);
      }}>
      {dnd.mark && <div className={cn('absolute left-1 right-1 h-0.5 rounded bg-accent pointer-events-none z-10', dnd.mark === 'before' ? '-top-px' : '-bottom-px')} />}
      {/* 只有项目行可拖（会话行不带 draggable） */}
      <div ref={headRef} draggable onDragStart={e => { e.dataTransfer.effectAllowed = 'move'; dnd.onStart(); }} onDragEnd={dnd.onEnd}
        onContextMenu={menu.open} onClick={onToggle}
        className={cn('group flex items-center gap-1.5 h-7 px-2 rounded-md text-sm cursor-pointer select-none', dnd.dragging && 'opacity-40',
          !expanded && sessions.some(s => s.id === activeId) ? 'bg-black/[0.07]' : 'hover:bg-black/[0.05]')} title={project.workingDir}>
        <Folder size={14} className="text-muted shrink-0" />
        <span className="truncate flex-1">{project.name}</span>
        <button onClick={e => { e.stopPropagation(); onNewSession(); }} className="opacity-0 group-hover:opacity-100 p-0.5 rounded text-muted hover:text-fg" title={t('menu.newSessionHere')}><SquarePen size={13} /></button>
        <button onClick={e => { e.stopPropagation(); menu.open(e); }} className="opacity-0 group-hover:opacity-100 p-0.5 rounded text-muted hover:text-fg"><MoreHorizontal size={13} /></button>
      </div>
      {expanded && (
        <div className="ml-4 pl-1">
          {sessions.length === 0 && <div className="px-2 py-1 text-xs text-muted">{t('sidebar.projectSessionsEmpty')}</div>}
          {(showAll ? sessions : sessions.slice(0, PROJECT_SESSIONS_PREVIEW)).map(s => <SessionItem key={s.id} session={s} active={s.id === activeId} />)}
          {sessions.length > PROJECT_SESSIONS_PREVIEW && !showAll && (
            <button onClick={() => setShowAll(true)} className="h-7 px-2 text-xs text-dim hover:text-fg text-left w-full">{t('sidebar.showAll')}</button>
          )}
        </div>
      )}
      <Popover anchor={menu.pos} onClose={menu.close}>
        <MenuItem onClick={() => { menu.close(); onNewSession(); }}>{t('menu.newSessionHere')}</MenuItem>
        <MenuItem onClick={() => { menu.close(); rename(); }}>{t('menu.rename')}</MenuItem>
        <MenuItem onClick={() => { menu.close(); app().revealProject(project.id).catch(e => toast(e.message, 'error')); }}>{t('menu.reveal')}</MenuItem>
        <MenuSep />
        <MenuItem danger onClick={() => { menu.close(); remove(); }}>{t('menu.remove')}</MenuItem>
      </Popover>
    </div>
  );
}

/** 悬浮多久后弹出会话详情面板 */
const HOVER_CARD_DELAY = 450;

/** onArchived：独立会话归档为项目成功后回调（侧栏据此展开新项目节点）；项目内会话不传 */
function SessionItem({ session, active, onArchived }: { session: SessionRecord; active: boolean; onArchived?: (p: ProjectRecord) => void }) {
  const setView = useApp(s => s.setView);
  const snap = useSessions(s => s.snapshots[session.id]);
  const status = useApp(s => s.status[session.id]);
  const live = useApp(s => !!s.liveSessions[session.id]);
  const project = useApp(s => session.projectId ? s.registry.projects.find(p => p.id === session.projectId) : undefined);
  const menu = useContextMenu();
  const dialog = useDialog();
  const toast = useApp(s => s.toast);
  const app = useApp.getState;

  // 悬浮：标题溢出时由右向左滑动显示全文；延时弹出详情面板（完整标题 / 时间 / 所在项目）
  const rowRef = useRef<HTMLDivElement>(null);
  const titleRef = useRef<HTMLSpanElement>(null);
  const [shift, setShift] = useState(0);
  const [card, setCard] = useState<DOMRect | null>(null);
  const timer = useRef<number>();
  const onEnter = () => {
    const el = titleRef.current;
    const overflow = el ? Math.max(0, el.scrollWidth - el.clientWidth) : 0;
    setShift(overflow);
    // 标题未溢出（不跑马灯）时不弹详情面板
    if (!overflow) return;
    timer.current = window.setTimeout(() => { if (rowRef.current) setCard(rowRef.current.getBoundingClientRect()); }, HOVER_CARD_DELAY);
  };
  const onLeave = () => { setShift(0); setCard(null); window.clearTimeout(timer.current); };
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const state = snap?.state ?? status?.state;
  const pending = snap ? pendingBlocks(snap).length : (status?.pending ?? 0);
  const doneUnread = useApp(s => !!s.doneUnread[session.id]);

  const rename = async () => {
    const title = await dialog.prompt({ title: t('menu.rename'), defaultValue: session.title });
    if (title !== null && title !== session.title) app().renameSession(session.id, title).catch(e => toast(e.message, 'error'));
  };
  // 归档为项目：目录原地沿用，会话（及同目录的分支会话）挂到新项目下，不再受独立会话退场影响
  const toProject = async () => {
    const name = (await dialog.prompt({ title: t('menu.toProject'), placeholder: t('dialog.projectName'), defaultValue: session.title || t('chat.untitled') }))?.trim();
    if (!name) return;
    app().sessionToProject(session.id, name).then(p => onArchived?.(p)).catch(e => toast(e.message, 'error'));
  };
  const remove = async () => {
    // 项目内会话只删对话记录，入口又在右键菜单里，不再二次确认；独立会话会连工作目录一起删，保留确认（可勾「不再提醒」，本次运行内跳过）
    if (!session.projectId && !skipDeleteSessionConfirm) {
      const skip = { current: false };
      const ok = await dialog.confirm({
        title: t('menu.delete'), danger: true, okText: t('menu.delete'),
        message: `${t('dialog.confirmDeleteSession', { name: session.title || t('chat.untitled') })}\n${t('dialog.deleteStandaloneHint')}`,
        extra: <CheckOption label={t('dialog.dontAskAgain')} onChange={v => { skip.current = v; }} />,
      });
      if (!ok) return;
      // 点了取消不算数，确认删除时才记下
      if (skip.current) skipDeleteSessionConfirm = true;
    }
    app().deleteSession(session.id).catch(e => toast(e.message, 'error'));
  };

  return (
    <>
      <div ref={rowRef} onClick={() => setView({ type: 'chat', sessionId: session.id })} onContextMenu={menu.open}
        onMouseEnter={onEnter} onMouseLeave={onLeave}
        className={cn('group flex items-center gap-1.5 h-7 px-1.5 rounded-md text-sm cursor-pointer select-none', active ? 'bg-black/[0.07]' : 'hover:bg-black/[0.05]')}>
        <MessageSquare size={13} className={cn('shrink-0', session.agentMode !== 'Design' && 'text-muted', !live && 'opacity-30')}
          color={session.agentMode === 'Design' ? 'url(#design-session-gradient)' : undefined} />
        <span className="flex-1 min-w-0 overflow-hidden">
          <span ref={titleRef} className={cn('block whitespace-nowrap', shift ? 'w-max' : 'truncate')}
            style={{ transform: `translateX(-${shift}px)`, transition: shift ? `transform ${Math.max(0.6, shift / 40)}s linear 0.3s` : 'none' }}>
            {session.title || t('chat.untitled')}
          </span>
        </span>
        {pending > 0 ? <span className="h-2 w-2 rounded-full bg-dot-pending shrink-0" title={t('sidebar.statusPending')} />
          : state === 'processing' ? <span className="h-2 w-2 rounded-full bg-dot-processing pulse shrink-0" title={t('sidebar.statusProcessing')} />
            : doneUnread ? <span className="h-2 w-2 rounded-full bg-dot-done shrink-0" title={t('sidebar.statusDone')} /> : null}
        <span className="text-[10px] text-muted shrink-0 group-hover:hidden">{relTime(session.lastActiveAt)}</span>
        <button onClick={e => { e.stopPropagation(); menu.open(e); }} className="hidden group-hover:block p-0.5 rounded text-muted hover:text-fg"><MoreHorizontal size={13} /></button>
      </div>
      <Popover anchor={menu.pos} onClose={menu.close}>
        <MenuItem onClick={() => { menu.close(); rename(); }}>{t('menu.rename')}</MenuItem>
        <MenuItem onClick={() => { menu.close(); app().revealSession(session.id).catch(e => toast(e.message, 'error')); }}>{t('menu.reveal')}</MenuItem>
        {!session.projectId && <MenuItem onClick={() => { menu.close(); toProject(); }}>{t('menu.toProject')}</MenuItem>}
        <MenuSep />
        <MenuItem danger onClick={() => { menu.close(); remove(); }}>{t('menu.delete')}</MenuItem>
      </Popover>
      {card && !menu.pos && createPortal(
        <div style={{ position: 'fixed', left: card.right + 8, top: card.top - 8, zIndex: 1200, width: 260 }}
          className="pointer-events-none bg-white border border-border rounded-lg shadow-xl px-3 py-2 text-sm">
          <div className="break-words whitespace-pre-wrap leading-snug">{session.title || t('chat.untitled')}</div>
          {project && (
            <div className="flex items-center gap-1.5 mt-2 text-xs text-dim" title={project.workingDir}>
              <Folder size={12} className="shrink-0" /><span className="truncate">{project.name}</span>
            </div>
          )}
          <div className="mt-1 text-[10px] text-dim">{relTime(session.lastActiveAt)}</div>
        </div>,
        document.body,
      )}
    </>
  );
}
