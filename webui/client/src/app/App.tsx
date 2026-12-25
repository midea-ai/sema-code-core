import { useEffect } from 'react';
import { initToken } from '../api/http';
import { wsClient } from '../api/ws';
import { useApp } from '../store/app';
import { Sidebar } from '../features/sidebar/Sidebar';
import { ChatView } from '../features/chat/ChatView';
import { RightPanel } from '../features/panel/RightPanel';
import { ModelsPage, SystemSettingsPage } from '../features/settings/SettingsPage';
import { SchedulePage } from '../features/schedule/SchedulePage';
import { EcoPage } from '../features/eco/EcoPage';
import { UsagePage } from '../features/usage/UsagePage';
import { DesignPage } from '../features/design/DesignPage';
import { DraftView } from '../features/chat/DraftView';
import { DialogProvider, cn, Spinner } from '../common/ui';
import { macTitleBar } from '../common/desktop';
import { t, useLang } from '../i18n';
import { PanelLeft, SquarePen } from 'lucide-react';
import { ResizeHandle, usePanelWidth } from '../common/Resizer';
import { useStatusFavicon } from '../common/favicon';
import { useActivateJump, useDockBadge, useVisibilityRead } from '../common/unread';

const SIDEBAR_MIN = 180, PANEL_MIN = 320;

export function App() {
  // 订阅界面语言：切换时整棵树重渲染（memo 组件内各自 useLang）
  useLang();
  const ready = useApp(s => s.ready);
  const view = useApp(s => s.view);
  const chatKeep = useApp(s => s.chatKeep);
  const bootstrap = useApp(s => s.bootstrap);
  const wsStatus = useApp(s => s.wsStatus);
  const sidebarCollapsed = useApp(s => s.sidebarCollapsed);
  const setSidebarCollapsed = useApp(s => s.setSidebarCollapsed);
  const setView = useApp(s => s.setView);
  const [sidebarW, setSidebarW] = usePanelWidth('sidebar', 256, SIDEBAR_MIN, 480);
  useStatusFavicon();
  useVisibilityRead();
  useDockBadge();
  useActivateJump();
  const [panelW, setPanelW] = usePanelWidth('panel', 520, PANEL_MIN, 1200);
  // 右面板作用域：聊天页 = 会话 id；项目草稿页 = 项目 id（首次发送创建会话时面板随之迁移）
  const panelScopeId = view.type === 'chat' ? view.sessionId : view.type === 'draft' ? view.projectId : undefined;
  const panelCollapsed = useApp(s => panelScopeId ? (s.panels[panelScopeId]?.collapsed ?? true) : true);
  const updatePanel = useApp(s => s.updatePanel);
  // 左右栏的拖拽手柄在收起态也保持渲染（见 ResizeHandle）：拖过最小宽度收起后，不松手还能拖回来
  const panelHandle = (
    <ResizeHandle side="right" width={panelW} onResize={setPanelW} min={PANEL_MIN} collapsed={panelCollapsed}
      onCollapse={v => { if (panelScopeId) updatePanel(panelScopeId, p => ({ ...p, collapsed: v })); }} />
  );

  useEffect(() => {
    initToken();
    bootstrap().catch(e => {
      useApp.getState().toast(`${t('common.error')}: ${e.message}`, 'error');
      if (e.status === 401) document.body.innerHTML = `<div style="padding:40px;font-family:sans-serif;color:#ccc">${t('app.unauthorized')}</div>`;
    });
  }, [bootstrap]);

  if (!ready) {
    return <div className="h-full flex items-center justify-center text-muted gap-2"><Spinner /> {t('common.loading')}</div>;
  }

  return (
    <DialogProvider>
      <div className="h-full flex overflow-hidden">
        {!sidebarCollapsed && <Sidebar width={sidebarW} />}
        <ResizeHandle side="left" width={sidebarW} onResize={setSidebarW} min={SIDEBAR_MIN} collapsed={sidebarCollapsed} onCollapse={setSidebarCollapsed} />
        <div className="flex-1 min-w-0 flex flex-col relative">
          {wsStatus !== 'open' && (
            <div className="absolute top-0 inset-x-0 z-20 text-center text-xs py-1 bg-warn/20 text-warn">
              {wsStatus === 'connecting' ? t('common.connecting')
                : wsStatus === 'unauthorized' ? t('common.unauthorized')
                : wsStatus === 'failed' ? t('common.connectFailed')
                : t('common.disconnected')}
              {(wsStatus === 'failed' || wsStatus === 'unauthorized') && (
                <button onClick={() => wsClient.retryNow()} className="ml-2 underline hover:opacity-80">{t('common.retry')}</button>
              )}
            </div>
          )}
          {view.type === 'models' && <ModelsPage addModel={view.addModel} />}
          {view.type === 'system' && <SystemSettingsPage />}
          {view.type === 'schedule' && <SchedulePage />}
          {view.type === 'eco' && <EcoPage />}
          {view.type === 'usage' && <UsagePage />}
          {view.type === 'design' && <DesignPage />}
          {/* 会话页常驻：最近 chatKeep 个会话的 ChatView 保持挂载（含不在会话页时），切回时滚动位置与折叠状态原样保留。
              非当前的用 visibility 隐藏而不用 display:none（Chrome 对 display:none 的滚动容器会把 scrollTop 归零）；
              不在会话页时整块绝对定位叠在当前页面之下并隐藏，不占布局。右侧面板只跟当前会话，不常驻 */}
          {chatKeep.length > 0 && (
            <div className={cn('flex-1 min-h-0 flex', view.type !== 'chat' && 'absolute inset-0 invisible pointer-events-none')} aria-hidden={view.type !== 'chat'}>
              <div className="flex-1 min-w-0 relative">
                {chatKeep.map(id => {
                  const isActive = view.type === 'chat' && view.sessionId === id;
                  return (
                    <div key={id} className={cn('absolute inset-0 flex flex-col', !isActive && 'invisible pointer-events-none')} aria-hidden={!isActive}>
                      <ChatView sessionId={id} active={isActive} />
                    </div>
                  );
                })}
              </div>
              {view.type === 'chat' && panelHandle}
              {view.type === 'chat' && <RightPanel sessionId={view.sessionId} width={panelW} />}
            </div>
          )}
          {view.type === 'draft' && (view.projectId ? (
            <div className="flex-1 min-h-0 flex">
              <div className="flex-1 min-w-0 flex flex-col"><DraftView key={view.projectId} projectId={view.projectId} /></div>
              {panelHandle}
              <RightPanel sessionId={view.projectId} width={panelW} />
            </div>
          ) : <DraftView key="" />)}
          {view.type === 'empty' && <DraftView />}
          {/* 侧栏收起后展开按钮盖在各页面头部行（h-11）左侧，页面头部用 collapsedHeaderPad 让位；
              macOS 桌面版红绿灯也落在这一行，按钮挪到红绿灯右侧，并给红绿灯周围一块窗口拖动区。
              必须排在页面视图之后：窗口拖动区按 DOM 顺序叠加，no-drag 排在页面头部的 app-drag 之前会被盖掉，点击被拖动吞掉 */}
          {sidebarCollapsed && (
            <>
              {macTitleBar && <div className="absolute left-0 top-0 w-[72px] h-11 z-10 app-drag [html.mac-fullscreen_&]:hidden" />}
              {/* 展开按钮与侧栏里的收起按钮同尺寸同位置：同样在 h-11 行内垂直居中，写死 top 会差半像素，收起展开时按钮会跳一下；
                  后面跟一个新会话按钮，行为与侧栏「新会话」一致（切到草稿页）；macOS 全屏时红绿灯隐藏，按钮贴回左边 */}
              <div className={cn('absolute top-0 h-11 z-10 flex items-center gap-1', macTitleBar ? 'left-[76px] [html.mac-fullscreen_&]:left-2' : 'left-2')}>
                <button onClick={() => setSidebarCollapsed(false)} className="app-no-drag p-1 rounded text-muted hover:text-fg hover:bg-black/[0.05]" title={t('app.showSidebar')}><PanelLeft size={15} /></button>
                <button onClick={() => setView({ type: 'draft' })} className="app-no-drag p-1 rounded text-muted hover:text-fg hover:bg-black/[0.05]" title={t('sidebar.newSession')}><SquarePen size={15} /></button>
              </div>
            </>
          )}
        </div>
        <Toasts />
      </div>
    </DialogProvider>
  );
}

function Toasts() {
  const toasts = useApp(s => s.toasts);
  const dismiss = useApp(s => s.dismissToast);
  return (
    <div className="fixed bottom-4 right-4 z-[1200] flex flex-col gap-2 max-w-sm">
      {toasts.map(tt => (
        <div key={tt.id} onClick={() => dismiss(tt.id)}
          className={cn('px-3 py-2 rounded-lg shadow-lg text-sm border cursor-pointer flex items-center gap-2.5',
            tt.level === 'error' ? 'bg-danger/15 border-danger/40 text-fg' : tt.level === 'warn' ? 'bg-warn/15 border-warn/40 bg-white text-fg' : 'bg-white border-border')}>
          <span className="flex-1 min-w-0">{tt.text}</span>
          {tt.action && (
            <button
              type="button"
              onClick={e => { e.stopPropagation(); tt.action!.onClick(); dismiss(tt.id); }}
              className="shrink-0 px-2 py-0.5 rounded bg-black/[0.07] hover:bg-black/[0.12] text-xs font-medium text-fg"
            >
              {tt.action.label}
            </button>
          )}
        </div>
      ))}
    </div>
  );
}
