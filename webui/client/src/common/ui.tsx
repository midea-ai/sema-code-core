/** 轻量 UI 原语：按钮 / 弹层 / 右键菜单 / 下拉 / 开关 / 对话框（无第三方组件库） */
import React, { useEffect, useRef, useState, createContext, useContext, useCallback } from 'react';
import { createPortal } from 'react-dom';
import { ChevronRight } from 'lucide-react';
import { t } from '../i18n';

export function cn(...xs: Array<string | false | null | undefined>) { return xs.filter(Boolean).join(' '); }

// ---------- Button ----------
type BtnProps = React.ButtonHTMLAttributes<HTMLButtonElement> & { variant?: 'primary' | 'ghost' | 'danger' | 'outline'; size?: 'sm' | 'md' | 'icon' };
export function Button({ variant = 'outline', size = 'md', className, ...rest }: BtnProps) {
  const base = 'inline-flex items-center justify-center gap-1.5 rounded-md font-medium transition-colors select-none whitespace-nowrap';
  const sizes = { sm: 'h-7 px-2.5 text-xs', md: 'h-8 px-3 text-sm', icon: 'h-7 w-7 text-sm' }[size];
  const variants = {
    primary: 'bg-primary text-white hover:bg-black',
    ghost: 'text-muted hover:text-fg hover:bg-black/[0.05]',
    danger: 'bg-danger/90 text-white hover:bg-danger',
    outline: 'border border-border text-fg hover:bg-black/[0.05]',
  }[variant];
  return <button className={cn(base, sizes, variants, className)} {...rest} />;
}

// ---------- Portal Popover ----------
export function Popover({ anchor, onClose, children, align = 'left', side = 'bottom', className, anchorRef, onMouseEnter, onMouseLeave }: {
  anchor: DOMRect | { x: number; y: number } | null; onClose: () => void; children: React.ReactNode; align?: 'left' | 'right'; side?: 'bottom' | 'right'; className?: string;
  /** 锚点元素：点击它不触发外部关闭（同一按钮切换/重复点击时面板不闪烁） */
  anchorRef?: React.RefObject<HTMLElement | null>;
  onMouseEnter?: () => void; onMouseLeave?: () => void;
}) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!anchor) return;
    const onDown = (e: MouseEvent) => {
      const tgt = e.target as Node;
      if (ref.current?.contains(tgt) || anchorRef?.current?.contains(tgt)) return;
      onClose();
    };
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    // 捕获阶段：避免被 Modal 等容器上的 onMouseDown={stopPropagation} 截断，导致嵌套在弹窗里的面板点外部不关闭
    document.addEventListener('mousedown', onDown, true);
    document.addEventListener('keydown', onKey);
    return () => { document.removeEventListener('mousedown', onDown, true); document.removeEventListener('keydown', onKey); };
  }, [anchor, onClose]);
  if (!anchor) return null;
  const isRect = 'width' in anchor;
  const vh = window.innerHeight;
  // 锚点在视口下半部分时向上弹出，避免面板超出屏幕（输入框上的模式/档位/模型菜单）
  const anchorTop = isRect ? anchor.top : anchor.y;
  const anchorBottom = isRect ? anchor.bottom : anchor.y;
  const openUp = anchorTop > vh / 2;
  const style: React.CSSProperties = { position: 'fixed', zIndex: 1300 };
  if (side === 'right' && isRect) {
    // 贴锚点右侧弹出（侧栏「更多」菜单）
    style.left = anchor.right + 6;
    style.top = anchorTop;
    style.maxHeight = vh - anchorTop - 8;
    style.maxWidth = window.innerWidth - anchor.right - 14;
  } else {
    if (openUp) { style.bottom = vh - anchorTop + 4; style.maxHeight = anchorTop - 12; }
    else { style.top = anchorBottom + 4; style.maxHeight = vh - anchorBottom - 12; }
    // 水平方向同样不许超出视口：左对齐限右边界，右对齐限左边界
    if (isRect && align === 'right') { style.right = window.innerWidth - anchor.right; style.maxWidth = anchor.right - 8; }
    else { style.left = isRect ? anchor.left : anchor.x; style.maxWidth = window.innerWidth - (style.left as number) - 8; }
  }
  return createPortal(
    <div ref={ref} style={style} onMouseEnter={onMouseEnter} onMouseLeave={onMouseLeave}
      className={cn('bg-white border border-border rounded-lg shadow-xl p-1 min-w-40 overflow-auto', className)}>
      {children}
    </div>,
    document.body,
  );
}

// ---------- Tip ----------
/** 悬浮提示：原生 title 延迟长（约 1s）且不可调，展示信息的提示用它；不套额外 DOM，事件合并到唯一子元素上 */
export function Tip({ content, align = 'left', children }: { content: React.ReactNode; align?: 'left' | 'right'; children: React.ReactElement<any> }) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout>>();
  const cancel = () => { clearTimeout(timer.current); setRect(null); };
  useEffect(() => () => clearTimeout(timer.current), []);
  useEffect(() => {
    if (!rect) return;
    // 点击/滚动后锚点可能移走或卸载，mouseleave 不一定触发，主动收起
    const hide = () => setRect(null);
    document.addEventListener('mousedown', hide, true);
    window.addEventListener('scroll', hide, true);
    return () => { document.removeEventListener('mousedown', hide, true); window.removeEventListener('scroll', hide, true); };
  }, [rect]);
  useEffect(() => { if (!content) cancel(); }, [content]);
  if (!content) return <>{children}</>;
  const p = children.props;
  const child = React.cloneElement(children, {
    // 延迟 300ms 显示（与插件 Tooltip 一致），快速划过不闪；到点再量位置，锚点 hover 后可能变宽
    onMouseEnter: (e: React.MouseEvent<HTMLElement>) => {
      p.onMouseEnter?.(e);
      const el = e.currentTarget;
      clearTimeout(timer.current);
      timer.current = setTimeout(() => el.isConnected && setRect(el.getBoundingClientRect()), 300);
    },
    onMouseLeave: (e: React.MouseEvent<HTMLElement>) => { p.onMouseLeave?.(e); cancel(); },
    onMouseDown: (e: React.MouseEvent<HTMLElement>) => { p.onMouseDown?.(e); cancel(); },
  });
  let portal: React.ReactNode = null;
  if (rect) {
    const vw = window.innerWidth, vh = window.innerHeight;
    // 默认在锚点上方，上方空间不足时放下方；水平按 align 贴边并限制在视口内
    const style: React.CSSProperties = { position: 'fixed', zIndex: 1400 };
    if (rect.top > 80) style.bottom = vh - rect.top + 6; else style.top = rect.bottom + 6;
    if (align === 'right') { style.right = Math.max(8, vw - rect.right); style.maxWidth = Math.min(480, vw - (style.right as number) - 8); }
    else { style.left = Math.max(8, Math.min(rect.left, vw - 208)); style.maxWidth = Math.min(480, vw - (style.left as number) - 8); }
    portal = createPortal(
      <div style={style} className="pointer-events-none w-max bg-white border border-border rounded-lg shadow-xl px-3 py-2 text-xs leading-5 text-fg whitespace-pre-wrap [overflow-wrap:anywhere]">{content}</div>,
      document.body,
    );
  }
  return <>{child}{portal}</>;
}

export function MenuItem({ children, onClick, danger, disabled, hint }: { children: React.ReactNode; onClick?: () => void; danger?: boolean; disabled?: boolean; hint?: string }) {
  return (
    <button disabled={disabled} onClick={onClick}
      className={cn('w-full flex items-center justify-between gap-3 text-left px-2.5 py-1.5 rounded text-sm hover:bg-black/[0.06]', danger ? 'text-danger' : 'text-fg')}>
      <span className="truncate">{children}</span>
      {hint && <span className="text-xs text-muted">{hint}</span>}
    </button>
  );
}
export function MenuSep() { return <div className="my-1 border-t border-border" />; }

// ---------- Context menu hook ----------
export function useContextMenu() {
  const [pos, setPos] = useState<{ x: number; y: number } | null>(null);
  const open = useCallback((e: React.MouseEvent) => { e.preventDefault(); e.stopPropagation(); setPos({ x: e.clientX, y: e.clientY }); }, []);
  const close = useCallback(() => setPos(null), []);
  return { pos, open, close };
}

// ---------- Dropdown (select-like) ----------
export interface DropdownOption<T extends string> { value: T; label: React.ReactNode; desc?: React.ReactNode; icon?: React.ReactNode; /** 选项悬浮提示 */ tip?: React.ReactNode; /** 该项上方画分组分割线 */ sepAbove?: boolean }
export function Dropdown<T extends string>({ value, options, onChange, renderValue, className, tone, compact, title, tip, footer, minWidth = 200, fitWidth }: {
  value: T; options: Array<DropdownOption<T>>; onChange: (v: T) => void; renderValue?: (v: T) => React.ReactNode; className?: string; title?: string;
  /** 触发按钮悬浮提示（面板收起时生效） */
  tip?: React.ReactNode;
  /** 触发按钮的配色类（替换默认的 muted/hover 灰底），用于模式/档位等带状态色的按钮 */
  tone?: string;
  /** 紧凑尺寸（22px 高、小圆角），用于带底色的状态按钮，避免色块过大 */
  compact?: boolean;
  /** 菜单底部附加项（如「模型管理」入口） */
  footer?: (close: () => void) => React.ReactNode; minWidth?: number;
  /** 菜单宽度撑满按钮到视口右缘（如审阅面板的轮次菜单：随右侧栏宽度伸缩，长标题单行省略） */
  fitWidth?: boolean;
}) {
  const [rect, setRect] = useState<DOMRect | null>(null);
  const btn = useRef<HTMLButtonElement>(null);
  const selectedRef = useRef<HTMLButtonElement>(null);
  const cur = options.find(o => o.value === value);
  const close = () => setRect(null);
  // 面板打开时把当前选中项滚到列表中间，长列表（如任务配置的模型列表）不用手动找
  useEffect(() => { if (rect) selectedRef.current?.scrollIntoView({ block: 'center' }); }, [!!rect]);
  // 菜单打开期间实时跟踪按钮位置（拖侧栏分隔条 / 窗口缩放时布局会动），锚点变了就重算位置与宽度
  useEffect(() => {
    if (!rect) return;
    let raf = 0;
    const tick = () => {
      const r = btn.current?.getBoundingClientRect();
      if (r && (r.left !== rect.left || r.top !== rect.top || r.width !== rect.width || r.bottom !== rect.bottom)) setRect(r);
      else raf = requestAnimationFrame(tick);
    };
    raf = requestAnimationFrame(tick);
    return () => cancelAnimationFrame(raf);
  }, [rect]);
  const trigger = (
    <button ref={btn} title={title} onClick={() => setRect(btn.current!.getBoundingClientRect())}
      className={cn('inline-flex items-center gap-1', compact ? 'h-[22px] px-1.5 rounded text-[11px]' : 'h-7 px-2 rounded-md text-xs', tone || 'text-muted hover:text-fg hover:bg-black/[0.05]', className)}>
      {renderValue ? renderValue(value) : <>{cur?.icon}{cur?.label ?? value}</>}
      <svg width="10" height="10" viewBox="0 0 10 10"><path d="M2 3.5l3 3 3-3" stroke="currentColor" fill="none" strokeWidth="1.5" /></svg>
    </button>
  );
  return (
    <>
      {tip ? <Tip content={rect ? undefined : tip}>{trigger}</Tip> : trigger}
      <Popover anchor={rect} onClose={close} className="py-1.5" >
        {/* minWidth 不超过锚点右侧的可用宽度，配合 Popover 的 maxWidth 让长标题单行省略而不是撑出视口；
            fitWidth 时直接占满按钮到视口右缘（随所在面板宽度伸缩） */}
        <div style={fitWidth && rect
          ? { width: window.innerWidth - rect.left - 20 }
          : { minWidth: rect ? Math.min(minWidth, window.innerWidth - rect.left - 24) : minWidth }}>
          {options.map(o => {
            const item = (
              <button onClick={() => { onChange(o.value); close(); }} ref={o.value === value ? selectedRef : undefined}
                className={cn('w-full flex items-center gap-2.5 text-left px-3 py-1.5 rounded hover:bg-black/[0.05] text-sm', o.value === value && 'bg-accent/10')}>
                {o.icon && <span className="shrink-0 w-4 h-4 flex items-center justify-center">{o.icon}</span>}
                <span className="flex-1 min-w-0">
                  <span className="block truncate">{o.label}</span>
                  {o.desc && <span className="block truncate text-xs text-muted">{o.desc}</span>}
                </span>
                {o.value === value && <svg width="14" height="14" viewBox="0 0 24 24" className="text-ok shrink-0"><path d="M5 12l5 5L20 7" stroke="currentColor" fill="none" strokeWidth="2.5" strokeLinecap="round" strokeLinejoin="round" /></svg>}
              </button>
            );
            return (
              <React.Fragment key={o.value}>
                {o.sepAbove && <MenuSep />}
                {o.tip ? <Tip content={o.tip}>{item}</Tip> : item}
              </React.Fragment>
            );
          })}
          {footer && <div className="mt-1 pt-1 border-t border-border">{footer(close)}</div>}
        </div>
      </Popover>
    </>
  );
}

// ---------- Toggle ----------
export function Toggle({ checked, onChange, disabled, small }: { checked: boolean; onChange: (v: boolean) => void; disabled?: boolean; small?: boolean }) {
  return (
    <button type="button" disabled={disabled} onClick={() => onChange(!checked)} aria-checked={checked} role="switch"
      className={cn('relative inline-block shrink-0 rounded-full transition-colors disabled:opacity-50', small ? 'w-7 h-4' : 'w-9 h-5', checked ? 'bg-accent' : 'bg-[#d4d4d4]')}>
      <span className={cn('absolute top-0.5 left-0.5 rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,0.25)] transition-transform', small ? 'h-3 w-3' : 'h-4 w-4')}
        style={{ transform: checked ? `translateX(${small ? 12 : 16}px)` : 'translateX(0)' }} />
    </button>
  );
}

// ---------- Modal / dialogs ----------
export function Modal({ open, onClose, title, children, width = 440 }: { open: boolean; onClose: () => void; title?: React.ReactNode; children: React.ReactNode; width?: number }) {
  useEffect(() => {
    if (!open) return;
    const onKey = (e: KeyboardEvent) => { if (e.key === 'Escape') onClose(); };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);
  if (!open) return null;
  return createPortal(
    <div className="fixed inset-0 z-[1100] bg-black/30 flex items-center justify-center p-4" onMouseDown={onClose}>
      <div className="bg-white border border-border rounded-xl shadow-2xl max-h-[85vh] flex flex-col" style={{ width }} onMouseDown={e => e.stopPropagation()}>
        {title && <div className="px-4 py-3 border-b border-border font-medium">{title}</div>}
        <div className="p-4 overflow-auto">{children}</div>
      </div>
    </div>,
    document.body,
  );
}

interface DialogReq {
  kind: 'prompt' | 'confirm';
  title: string; message?: string; defaultValue?: string; placeholder?: string; danger?: boolean; okText?: string;
  extra?: React.ReactNode;
  resolve: (v: string | boolean | null) => void;
}
const DialogCtx = createContext<{ prompt: (o: Omit<DialogReq, 'kind' | 'resolve'>) => Promise<string | null>; confirm: (o: Omit<DialogReq, 'kind' | 'resolve'>) => Promise<boolean> } | null>(null);

export function DialogProvider({ children }: { children: React.ReactNode }) {
  const [req, setReq] = useState<DialogReq | null>(null);
  const [value, setValue] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const prompt = useCallback((o: Omit<DialogReq, 'kind' | 'resolve'>) => new Promise<string | null>(resolve => { setValue(o.defaultValue || ''); setReq({ ...o, kind: 'prompt', resolve: v => resolve(v as string | null) }); }), []);
  const confirm = useCallback((o: Omit<DialogReq, 'kind' | 'resolve'>) => new Promise<boolean>(resolve => { setReq({ ...o, kind: 'confirm', resolve: v => resolve(!!v) }); }), []);
  useEffect(() => { if (req?.kind === 'prompt') setTimeout(() => inputRef.current?.select(), 0); }, [req]);
  const done = (v: string | boolean | null) => { req?.resolve(v); setReq(null); };
  return (
    <DialogCtx.Provider value={{ prompt, confirm }}>
      {children}
      <Modal open={!!req} onClose={() => done(req?.kind === 'prompt' ? null : false)} title={req?.title}>
        {req?.message && <p className="text-sm text-muted mb-3 whitespace-pre-wrap">{req.message}</p>}
        {req?.kind === 'prompt' && (
          <input ref={inputRef} value={value} onChange={e => setValue(e.target.value)} placeholder={req.placeholder}
            onKeyDown={e => { if (e.key === 'Enter') done(value.trim()); }}
            className="w-full h-9 px-3 rounded-md bg-bg border border-border text-sm focus:border-accent" />
        )}
        {req?.extra}
        <div className="flex justify-end gap-2 mt-4">
          <Button variant="ghost" onClick={() => done(req?.kind === 'prompt' ? null : false)}>{t('dialog.cancel')}</Button>
          <Button variant={req?.danger ? 'danger' : 'primary'} onClick={() => done(req?.kind === 'prompt' ? value.trim() : true)}>{req?.okText || t('dialog.ok')}</Button>
        </div>
      </Modal>
    </DialogCtx.Provider>
  );
}
export function useDialog() { return useContext(DialogCtx)!; }

// ---------- misc ----------
/** 增删行数「+a -r」（全站统一）：为 0 的一项不显示，两项都为 0 则什么都不渲染 */
export function DiffNums({ additions, removals, className }: { additions: number; removals: number; className?: string }) {
  if (!additions && !removals) return null;
  return (
    <span className={cn('text-xs tabular-nums shrink-0', className)}>
      {additions > 0 && <span className="text-ok">+{additions}</span>}
      {additions > 0 && removals > 0 && ' '}
      {removals > 0 && <span className="text-danger">-{removals}</span>}
    </span>
  );
}

export function Spinner({ className }: { className?: string }) {
  return <span className={cn('inline-block h-3.5 w-3.5 rounded-full border-2 border-muted/40 border-t-accent animate-spin', className)} />;
}

/** 折叠箭头（全站统一）：收起指右、展开指下，同一图标旋转过渡；颜色跟随父级，需要时用 className 指定 */
export function Caret({ open, size = 12, className }: { open: boolean; size?: number; className?: string }) {
  return <ChevronRight size={size} className={cn('shrink-0 transition-transform', open && 'rotate-90', className)} />;
}

export function useCopy() {
  const [copied, setCopied] = useState(false);
  /** html 可选：连同富文本一起写入（粘到 Excel / 文档里保留格式）；环境不支持富文本写入时退回只写纯文本 */
  const copy = useCallback(async (text: string, html?: string) => {
    try {
      if (html) await navigator.clipboard.write([new ClipboardItem({ 'text/html': new Blob([html], { type: 'text/html' }), 'text/plain': new Blob([text], { type: 'text/plain' }) })]);
      else await navigator.clipboard.writeText(text);
    } catch {
      const ta = document.createElement('textarea'); ta.value = text; document.body.appendChild(ta); ta.select(); document.execCommand('copy'); ta.remove();
    }
    setCopied(true); setTimeout(() => setCopied(false), 1200);
  }, []);
  return { copied, copy };
}

export function relTime(ts: number): string {
  const d = Date.now() - ts;
  if (d < 60_000) return t('time.justNow');
  if (d < 3600_000) return t('time.minutesAgo', { n: Math.floor(d / 60_000) });
  if (d < 86400_000) return t('time.hoursAgo', { n: Math.floor(d / 3600_000) });
  if (d < 30 * 86400_000) return t('time.daysAgo', { n: Math.floor(d / 86400_000) });
  if (d < 365 * 86400_000) return t('time.monthsAgo', { n: Math.floor(d / (30 * 86400_000)) });
  return t('time.yearsAgo', { n: Math.floor(d / (365 * 86400_000)) });
}
