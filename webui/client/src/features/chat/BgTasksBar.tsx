import { useCallback, useEffect, useState } from 'react';
import { Terminal, Bot, Plug, Square, RefreshCw, Copy, Check } from 'lucide-react';
import type { BgTaskItem, BgTaskType } from '../../../../shared/types';
import { useApp } from '../../store/app';
import { useSessions } from '../../store/sessions';
import { Button, Caret, Modal, Spinner, cn, useCopy } from '../../common/ui';
import { t, useLang } from '../../i18n';

function formatElapsed(startTime: number, now: number): string {
  const sec = Math.max(0, Math.floor((now - startTime) / 1000));
  if (sec < 60) return `${sec}s`;
  const m = Math.floor(sec / 60);
  const s = sec % 60;
  if (m < 60) return s > 0 ? `${m}m ${s}s` : `${m}m`;
  const h = Math.floor(m / 60);
  return `${h}h ${m % 60}m`;
}

function taskTitle(task: BgTaskItem): string {
  const oneLine = (task.command || task.taskId).replace(/\s+/g, ' ').trim();
  if (task.type === 'SubAgent' && task.agentType) return `${task.agentType} · ${oneLine}`;
  return oneLine;
}

function TaskTypeIcon({ type, size = 12 }: { type: BgTaskType; size?: number }) {
  if (type === 'SubAgent') return <Bot size={size} className="shrink-0 text-accent" />;
  if (type === 'MCPTool') return <Plug size={size} className="shrink-0 text-accent" />;
  return <Terminal size={size} className="shrink-0 text-accent" />;
}

function summaryBreakdown(tasks: BgTaskItem[]): string {
  let shell = 0, agent = 0, mcp = 0;
  for (const item of tasks) {
    if (item.type === 'SubAgent') agent++;
    else if (item.type === 'MCPTool') mcp++;
    else shell++;
  }
  const parts: string[] = [];
  if (shell) parts.push(`${shell} Shell`);
  if (agent) parts.push(`${agent} Agent`);
  if (mcp) parts.push(`${mcp} MCP`);
  return parts.join(' · ');
}

/**
 * 后台任务轻量状态条：挂在输入框正上方（与 GoalBar 共用圆角托槽），只在存在运行中后台任务时显示。
 * - 单任务：单行直显「后台任务 + 类型图标 + 标题/进度/耗时」，点击整行直接查看输出或打开子代理，右侧提供停止按钮
 * - 多任务：汇总数量与分类，点击就地展开列表（点击单条直接查看输出或打开子代理），支持单停与全部停止
 */
export function BgTasksBar({ sessionId, tasks }: { sessionId: string; tasks: BgTaskItem[] }) {
  useLang();
  const stopTask = useSessions(s => s.stopTask);
  const stopAllTasks = useSessions(s => s.stopAllTasks);
  const getTaskOutput = useSessions(s => s.getTaskOutput);
  const openAgentTab = useApp(s => s.openAgentTab);
  const toast = useApp(s => s.toast);

  const [expanded, setExpanded] = useState(false);
  const [stoppingIds, setStoppingIds] = useState<Set<string>>(() => new Set());
  const [stoppingAll, setStoppingAll] = useState(false);
  const [previewTask, setPreviewTask] = useState<BgTaskItem | null>(null);
  const [previewOutput, setPreviewOutput] = useState('');
  const [previewLoading, setPreviewLoading] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const { copied, copy } = useCopy();

  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);

  // 任务减至单条时收起列表，避免后续再变多条时自动展开
  useEffect(() => {
    if (tasks.length <= 1) setExpanded(false);
  }, [tasks.length]);

  // 任务减少到 1 个且当前已展开时可保留，若全部结束会由父组件卸载
  const activePreview = previewTask ? tasks.find(x => x.taskId === previewTask.taskId) ?? previewTask : null;
  const previewRunning = previewTask ? tasks.some(x => x.taskId === previewTask.taskId) : false;

  const loadOutput = useCallback(async (task: BgTaskItem) => {
    setPreviewLoading(true);
    try {
      const out = await getTaskOutput(sessionId, task.taskId);
      setPreviewOutput(out);
    } catch (e: any) {
      toast(e?.message || t('bgTasks.loadOutputFailed'), 'error');
    } finally {
      setPreviewLoading(false);
    }
  }, [getTaskOutput, sessionId, toast]);

  const openTask = (task: BgTaskItem) => {
    if (task.type === 'SubAgent') {
      openAgentTab(sessionId, task.taskId, task.command);
      return;
    }
    setPreviewTask(task);
    setPreviewOutput('');
    void loadOutput(task);
  };

  const handleStopOne = async (taskId: string) => {
    if (stoppingIds.has(taskId)) return;
    setStoppingIds(prev => new Set(prev).add(taskId));
    try {
      await stopTask(sessionId, taskId);
    } catch (e: any) {
      toast(e?.message || t('bgTasks.stopFailed'), 'error');
    } finally {
      setStoppingIds(prev => {
        const next = new Set(prev);
        next.delete(taskId);
        return next;
      });
    }
  };

  const handleStopAll = async () => {
    if (stoppingAll) return;
    setStoppingAll(true);
    try {
      await stopAllTasks(sessionId);
    } catch (e: any) {
      toast(e?.message || t('bgTasks.stopFailed'), 'error');
    } finally {
      setStoppingAll(false);
    }
  };

  const single = tasks.length === 1 ? tasks[0] : null;
  const previewContent = activePreview
    ? (activePreview.type === 'MCPTool' && previewRunning && !previewOutput
      ? (activePreview.progress || t('bgTasks.waitingOutput'))
      : previewOutput)
    : '';

  return (
    <div className="px-3 py-0.5 text-xs">
      {/* 顶行：单任务点击直接查看输出/子代理，多任务点击展开/收起列表 */}
      <div className="flex items-center gap-1">
        <button type="button"
          title={single ? (single.type === 'SubAgent' ? t('bgTasks.openAgent') : t('bgTasks.viewOutput')) : undefined}
          onClick={() => single ? openTask(single) : setExpanded(v => !v)}
          className="group flex-1 min-w-0 h-6 flex items-center gap-1.5 text-left px-1 -ml-1 rounded hover:bg-black/[0.04]">
          <Spinner className="h-3 w-3 shrink-0" />
          {single ? (
            <>
              <span className="shrink-0 font-medium text-fg">{t('bgTasks.singleLabel')}</span>
              <TaskTypeIcon type={single.type} size={12} />
              <span className="truncate text-muted">{taskTitle(single)}</span>
              {single.type === 'MCPTool' && single.progress && (
                <span className="truncate text-[11px] text-accent/90 max-w-44">· {single.progress}</span>
              )}
              <span className="shrink-0 tabular-nums text-[11px] text-muted/80">{formatElapsed(single.startTime, now)}</span>
            </>
          ) : (
            <>
              <span className="shrink-0 font-medium text-fg">{t('bgTasks.runningCount', { n: tasks.length })}</span>
              <span className="truncate text-muted">{summaryBreakdown(tasks)}</span>
              <Caret open={expanded} size={11} className="text-muted opacity-0 group-hover:opacity-100 transition-opacity" />
            </>
          )}
        </button>

        {single ? (
          <IconBtn title={t('bgTasks.stop')} danger disabled={stoppingIds.has(single.taskId)}
            onClick={() => void handleStopOne(single.taskId)}>
            <Square size={10} fill="currentColor" />
          </IconBtn>
        ) : (
          <button type="button" disabled={stoppingAll} onClick={() => void handleStopAll()}
            className="h-6 px-1.5 shrink-0 rounded text-[11px] text-muted hover:text-danger hover:bg-danger/10 disabled:opacity-40 transition-colors">
            {t('bgTasks.stopAll')}
          </button>
        )}
      </div>

      {/* 展开列表（仅多任务）：点击单条直接查看输出/子代理，右侧提供单停 */}
      {expanded && !single && (
        <div className="mt-1 pt-1 pb-0.5 border-t border-black/[0.06] space-y-0.5 max-h-44 overflow-auto">
          {tasks.map(task => {
            const stopping = stoppingIds.has(task.taskId);
            return (
              <div key={task.taskId} className="flex items-center gap-1 h-6 px-1 rounded hover:bg-black/[0.04]">
                <button type="button"
                  title={task.type === 'SubAgent' ? t('bgTasks.openAgent') : t('bgTasks.viewOutput')}
                  onClick={() => openTask(task)}
                  className="flex-1 min-w-0 h-full flex items-center gap-1.5 text-left">
                  <TaskTypeIcon type={task.type} size={12} />
                  <span className="truncate text-fg">{taskTitle(task)}</span>
                  {task.type === 'MCPTool' && task.progress && (
                    <span className="truncate text-[11px] text-accent/90 max-w-44">· {task.progress}</span>
                  )}
                  <span className="shrink-0 tabular-nums text-[11px] text-muted/80 ml-auto pr-1">{formatElapsed(task.startTime, now)}</span>
                </button>
                <IconBtn title={t('bgTasks.stop')} danger disabled={stopping}
                  onClick={() => void handleStopOne(task.taskId)}>
                  <Square size={9} fill="currentColor" />
                </IconBtn>
              </div>
            );
          })}
        </div>
      )}

      {/* Shell / MCP 输出快照预览弹窗 */}
      <Modal open={!!activePreview} onClose={() => setPreviewTask(null)} width={640}
        title={activePreview && (
          <div className="flex items-center gap-2 min-w-0">
            <TaskTypeIcon type={activePreview.type} size={14} />
            <span className="truncate text-sm">{taskTitle(activePreview)}</span>
            <span className={cn('shrink-0 text-[11px] font-normal px-1.5 py-0.5 rounded',
              previewRunning ? 'bg-accent/10 text-accent' : 'bg-black/[0.06] text-muted')}>
              {previewRunning ? t('card.running') : t('bgTasks.ended')}
            </span>
          </div>
        )}>
        {activePreview && (
          <div className="space-y-3">
            <div className="flex items-center gap-2 text-xs text-muted">
              <span className="font-mono">#{activePreview.taskId.slice(0, 8)}</span>
              {previewRunning && <span className="tabular-nums">· {formatElapsed(activePreview.startTime, now)}</span>}
              <span className="flex-1" />
              <IconBtn title={t('bgTasks.refresh')} disabled={previewLoading} onClick={() => void loadOutput(activePreview)}>
                <RefreshCw size={13} className={cn(previewLoading && 'animate-spin')} />
              </IconBtn>
              {previewContent && (
                <IconBtn title={copied ? t('common.copied') : t('common.copy')} onClick={() => void copy(previewContent)}>
                  {copied ? <Check size={13} className="text-ok" /> : <Copy size={13} />}
                </IconBtn>
              )}
              {previewRunning && (
                <Button size="sm" variant="danger" disabled={stoppingIds.has(activePreview.taskId)}
                  onClick={() => void handleStopOne(activePreview.taskId)}>
                  <Square size={10} fill="currentColor" />
                  {t('bgTasks.stop')}
                </Button>
              )}
            </div>
            {activePreview.type === 'MCPTool' && previewRunning && activePreview.progress && (
              <div className="text-xs text-accent bg-accent/5 border border-accent/15 rounded-md px-2.5 py-1.5">
                {activePreview.progress}
              </div>
            )}
            <pre className="text-xs font-mono leading-5 whitespace-pre-wrap break-words bg-black/[0.03] border border-border rounded-lg p-3 max-h-[55vh] overflow-auto text-fg">
              {previewLoading && !previewContent
                ? t('common.loading')
                : (previewContent || (previewRunning ? t('bgTasks.waitingOutput') : t('bgTasks.noOutput')))}
            </pre>
          </div>
        )}
      </Modal>
    </div>
  );
}

function IconBtn({ title, onClick, danger, disabled, children }: {
  title: string; onClick: () => void; danger?: boolean; disabled?: boolean; children: React.ReactNode;
}) {
  return (
    <button type="button" title={title} disabled={disabled} onClick={onClick}
      className={cn(
        'h-6 w-6 shrink-0 flex items-center justify-center rounded text-muted disabled:opacity-40 transition-colors',
        danger ? 'hover:text-danger hover:bg-danger/10' : 'hover:text-fg hover:bg-black/[0.06]',
      )}>
      {children}
    </button>
  );
}
