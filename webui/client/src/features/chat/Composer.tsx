import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ArrowUp, Loader2, Mic, Square, X } from 'lucide-react';
import { useApp } from '../../store/app';
import { useSessions, emptyDraft, type DraftPaste } from '../../store/sessions';
import { pendingBlocks } from '../../../../shared/transcript';
import { HANDOFF_COMMAND, parseHandoffCommand } from '../../../../shared/handoff';
import { buildPasteInput } from '../../../../shared/paste';
import { wsClient } from '../../api/ws';
import { api } from '../../api/http';
import { Dropdown, Tip, cn } from '../../common/ui';
import ProviderLogo, { parseProviderKey, stripProviderSuffix } from '../../common/ProviderLogo';
import { t } from '../../i18n';
import { PERMISSION_LEVELS, normalizeLevel } from '../../../../shared/types';
import type { AgentMode, PermissionLevel, FileSearchItem, SlashItem } from '../../../../shared/types';
import { CommandPanel, FilePicker, filterSlash, findAtTrigger, findSlashTrigger, formatFileRef, useCommands, useFileSearch, type PickerTrigger } from './InputPickers';
import { ImageThumb } from './ImagePreview';
import { SkillLabel, matchSkillPrefix } from './skillDisplay';
import { RefEditor, type EditorSegment, type RefEditorHandle } from './RefEditor';
import { FileRefChip, refPaths, refStatPath, splitFileRefs, type RefSegment } from './fileRefDisplay';
import { primeStat, usePathStats } from './fileRefs';
import { PasteChip, PASTE_CHIP_HEIGHT, PASTE_SAVE_FAILED, isLongPaste, makePastePreview } from './pasteAttachment';
import { GoalBar } from './GoalBar';
import { BgTasksBar } from './BgTasksBar';
import { ContextHandoffBanner } from './ContextHandoffBanner';
import { useVoiceInput } from './useVoiceInput';
import { VoiceWaveform } from './VoiceWaveform';

const MODES: AgentMode[] = ['Agent', 'Plan', 'Design'];
const LEVELS = PERMISSION_LEVELS;
const ACCEPT = ['image/png', 'image/jpeg', 'image/gif', 'image/webp'];
// 模式/档位按钮状态色（对齐插件：Agent/Ask 灰，Plan/AutoRun 黄，AutoEdit 绿，Bypass 红，Design 紫）
const NEUTRAL_TONE = 'bg-black/[0.04] text-muted hover:text-fg hover:bg-black/[0.07]';
const MODE_TONE: Partial<Record<AgentMode, string>> = {
  Agent: NEUTRAL_TONE,
  Plan: 'bg-warn/10 text-warn hover:bg-warn/15',
  Design: 'bg-design/10 text-design hover:bg-design/15',
};
const LEVEL_TONE: Record<PermissionLevel, string> = {
  AutoEdit: 'bg-ok/10 text-ok hover:bg-ok/15',
  AutoRun: 'bg-warn/10 text-warn hover:bg-warn/15',
  Bypass: 'bg-danger/8 text-danger hover:bg-danger/15',
};

export const DRAFT_KEY = '__draft__';

/** sessionId 为空 = 新会话草稿模式：首次发送时才创建会话并跳转 */
/** active：常驻会话视图是否为当前会话（隐藏时不抢焦点，切回时重新聚焦） */
export function Composer({ sessionId, projectId, active = true }: { sessionId?: string; projectId?: string; active?: boolean }) {
  const isDraft = !sessionId;
  const draftKey = sessionId || DRAFT_KEY;
  const snap = useSessions(s => sessionId ? s.snapshots[sessionId] : undefined);
  const draft = useSessions(s => s.drafts[draftKey]) || emptyDraft();
  const setDraft = useSessions(s => s.setDraft);
  const send = useSessions(s => s.send);
  const interrupt = useSessions(s => s.interrupt);
  const setAgentMode = useSessions(s => s.setAgentMode);
  const setPermissionLevel = useSessions(s => s.setPermissionLevel);
  const setModel = useSessions(s => s.setModel);
  const dismissHandoffBanner = useSessions(s => s.dismissHandoffBanner);
  const sessionRecord = useApp(s => sessionId ? s.registry.sessions.find(x => x.id === sessionId) : undefined);
  const isProjectSession = !isDraft && !!sessionRecord?.projectId;
  const modelData = useApp(s => s.modelData);
  const setView = useApp(s => s.setView);
  const toast = useApp(s => s.toast);
  const openExternal = useApp(s => s.openExternal);
  const voiceSupported = useApp(s => s.voiceSupported);
  const wsStatus = useApp(s => s.wsStatus);
  const openFileRef = useApp(s => s.openFileRef);
  const taRef = useRef<RefEditorHandle>(null);
  const scrollAfterVoice = useRef(false);
  const [sending, setSending] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  // 正在进行的模型切换请求：发送前先等待落地，避免在草稿页刚切完模型就发送时带着旧模型建会话
  const modelSwitchRef = useRef<Promise<boolean> | null>(null);
  const [pendingDraftModel, setPendingDraftModel] = useState<string | null>(null);
  // 草稿模式下模式/档位先记着，创建会话后再下发；模式提在 store 里，DraftView 据此切换 Design 版新会话样式
  const draftMode = useSessions(s => s.draftAgentMode);
  const setDraftMode = useSessions(s => s.setDraftAgentMode);
  const defaultLevel = normalizeLevel(useApp(s => s.settings?.defaultPermissionLevel));
  const [draftLevel, setDraftLevel] = useState<PermissionLevel>(defaultLevel);
  // @ 文件选择器 / 斜杠命令面板：由光标位置的文本判定是否打开；selIdx 为当前高亮项
  const [trigger, setTrigger] = useState<PickerTrigger | null>(null);
  const [selIdx, setSelIdx] = useState(0);
  const pendingCaret = useRef<number | null>(null);
  // ↑↓ 历史输入切换：histIdx 为当前所在的历史下标（null=未在翻历史），histSaved 保存进入翻页前未发送的草稿
  const histIdx = useRef<number | null>(null);
  const histSaved = useRef('');
  // 本次 ↑↓ 已被翻历史消费：keyup 跳过弹层重判，避免召回的 /命令 打开命令弹层抢走 ↑↓
  const histConsumed = useRef(false);
  // 草稿页还没有会话快照：从 server 拉项目目录的历史输入供 ↑↓ 翻页（无项目的草稿没有目录归属，不拉取）
  const [draftHistory, setDraftHistory] = useState<string[]>([]);
  useEffect(() => {
    setDraftHistory([]);
    histIdx.current = null;
    if (!isDraft || !projectId) return;
    let stale = false;
    api<string[]>('GET', `/api/projects/${projectId}/input-history`)
      .then(h => { if (!stale && Array.isArray(h)) setDraftHistory(h); })
      .catch(() => undefined);
    return () => { stale = true; };
  }, [isDraft, projectId]);
  // 草稿页即预热：选中项目则拉起该项目的 worker（core 初始化 + skills/commands 预载）；
  // 未选项目则让服务端预占独立会话目录并拉起备用 worker。首条消息免冷启动；失败静默
  useEffect(() => {
    if (!isDraft || wsStatus !== 'open') return;
    if (projectId) wsClient.request('project.warm', undefined, { projectId }).catch(() => undefined);
    else wsClient.request('draft.warm', undefined, {}).catch(() => undefined);
  }, [isDraft, projectId, wsStatus]);
  // 编辑器分段：开头的 `/<映射技能>` 显示为「图标 + 名字」标签，`@路径 ` 经服务端 stat 确认存在后显示为「文件图标 + 文件名」芯片，
  // 不存在的引用保持原文；draft.text 与发送内容始终是完整文本，所有光标/触发判定都按完整文本算，编辑器内部负责标签与全文坐标的换算。
  // 芯片点击在右栏打开文件；草稿页没有右栏，芯片只显示不响应
  // 正在输入的引用 = @ 选择器当前打开的那个（typingAt 为其 @ 的全文偏移），它保持明文以便继续编辑 query；
  // 其余存在的引用一律是芯片，删掉芯片后的空格也不会打回明文（配合 onChange 里"删除不新开弹层"）
  const scopeId = sessionId || projectId;
  const typingAt = trigger?.kind === 'file' ? trigger.start : null;
  // 斜杠标签同理：命令面板开着（正在敲命令名）时保持明文，其余时候开头的 `/<映射名>` 一律是标签，
  // 删掉名字后的空格也不打回明文，再按一次退格即可整块删除
  const typingCmd = trigger?.kind === 'cmd';
  const refKeys = useMemo(() => refPaths(draft.text, typingAt), [draft.text, typingAt]);
  const stat = usePathStats(scopeId, refKeys, true);
  const openRef = useCallback((seg: RefSegment) => { if (sessionId) openFileRef(sessionId, seg.path, seg.line, seg.endLine); }, [sessionId, openFileRef]);
  const parse = useCallback((text: string): EditorSegment[] => {
    const segs: EditorSegment[] = [];
    let body = text;
    const sk = typingCmd ? null : matchSkillPrefix(text);
    if (sk) { segs.push({ type: 'token', raw: `/${sk.name}`, node: <SkillLabel display={sk.display} /> }); body = text.slice(sk.name.length + 1); }
    for (const s of splitFileRefs(body, typingAt === null ? null : typingAt - (text.length - body.length))) {
      if (s.type === 'text') { segs.push(s); continue; }
      const st = stat(refStatPath(s.path));
      if (!st?.exists) { segs.push({ type: 'text', text: s.raw }); continue; }
      segs.push({ type: 'token', raw: s.raw, node: <FileRefChip seg={{ ...s, isDirectory: st.isDir }} onOpen={sessionId ? openRef : undefined} /> });
    }
    return segs;
  }, [sessionId, openRef, stat, typingAt, typingCmd]);
  const scope = { sessionId, projectId };
  const fileSearch = useFileSearch(scope, trigger?.kind === 'file' && (sessionId || projectId) ? trigger.query : null);
  const cmds = useCommands(scope, trigger?.kind === 'cmd', isProjectSession);
  const cmdItems = trigger?.kind === 'cmd' ? filterSlash(cmds.items, trigger.query) : [];

  const processing = snap?.state === 'processing';
  const pending = snap ? pendingBlocks(snap).length : 0;
  // 输入预测 ghost：仅空输入且会话空闲时展示，用户开始输入即自然消失（input:predict 事件写入快照）
  const ghost = (!processing && draft.text === '' && draft.images.length === 0 && draft.pastes.length === 0 && snap?.predictedInput) || undefined;
  const hasModel = !!modelData?.modelList?.length;
  // 草稿页读全局默认主模型（切换在途时优先显示刚选的模型）；已有会话优先读本次服务内存钉住的模型（未钉住或模型已被删时回退全局）
  const sessionModel = snap?.mainModel && (!modelData?.modelList?.length || modelData.modelList.includes(snap.mainModel))
    ? snap.mainModel
    : undefined;
  const currentModel = isDraft
    ? (pendingDraftModel ?? modelData?.taskConfig?.main ?? '')
    : (sessionModel || modelData?.taskConfig?.main || '');
  const disabled = (isDraft ? false : !snap || pending > 0) || wsStatus !== 'open';
  const voiceEnabled = voiceSupported;
  const voice = useVoiceInput({
    scopeKey: draftKey,
    enabled: voiceEnabled,
    disabled,
    active,
    editorRef: taRef,
    getCurrentText: () => useSessions.getState().drafts[draftKey]?.text ?? '',
    onApplyText: (text, caret, scrollToBottom) => {
      setTrigger(null);
      pendingCaret.current = caret;
      scrollAfterVoice.current = scrollToBottom;
      setDraft(draftKey, d => ({ ...d, text }));
    },
    onErrorToast: (message, settingsUrl) => {
      toast(
        message,
        'warn',
        settingsUrl ? { label: t('chat.voiceOpenSettings'), onClick: () => { void openExternal(settingsUrl); } } : undefined,
      );
    },
  });
  const agentMode = isDraft ? draftMode : (snap?.agentMode || 'Agent');
  const permissionLevel = isDraft ? draftLevel : normalizeLevel(snap?.permissionLevel || defaultLevel);
  // Design 模式与 Agent/Plan 不同：不能在已有会话里就地切入，选中后回到新会话草稿页并预选 Design，
  // 与默认新会话一致：首次发送时才真正创建会话；已有消息的 Design 会话不能切出（上下文已按 Design 铺开，切出无意义且切不回来），
  // 空会话仍可改回 Agent/Plan，与扩展端一致
  const lockedDesign = !isDraft && agentMode === 'Design' && (snap?.blocks.length ?? 0) > 0;
  const changeMode = (m: AgentMode) => {
    if (isDraft) { setDraftMode(m); return; }
    if (lockedDesign) return;
    if (m === 'Design' && agentMode !== 'Design') {
      const pid = useApp.getState().registry.sessions.find(s => s.id === sessionId)?.projectId;
      setDraftMode('Design');
      setView({ type: 'draft', projectId: pid });
      return;
    }
    setAgentMode(sessionId!, m).catch(e => toast(e.message, 'error'));
  };
  const changeLevel = (l: PermissionLevel) => { if (isDraft) setDraftLevel(l); else setPermissionLevel(sessionId!, l).catch(e => toast(e.message, 'error')); };
  // 任意位置切换模型都会同步更新全局默认模型；已有会话切模型走 session.switchModel（更新本会话 + 全局，不影响其他已有会话）
  const changeModel = (m: string) => {
    let p!: Promise<boolean>;
    p = (async () => {
      try {
        if (isDraft) {
          setPendingDraftModel(m);
          await wsClient.request('core.switchModel', undefined, { modelName: m });
          await useApp.getState().refreshModelData();
        } else {
          await setModel(sessionId!, m);
        }
        return true;
      } catch (e: any) {
        toast(e.message, 'error');
        return false;
      } finally {
        if (modelSwitchRef.current === p) {
          modelSwitchRef.current = null;
          if (isDraft) setPendingDraftModel(null);
        }
      }
    })();
    modelSwitchRef.current = p;
    return p;
  };

  useEffect(() => { if (!active) return; taRef.current?.focus(); histIdx.current = null; }, [draftKey, active]);

  // 补全后把光标放到指定位置（文本更新在下一次渲染才落到 DOM；编辑器的重建在 layout effect 里，先于这里执行）
  useEffect(() => {
    if (pendingCaret.current === null) return;
    const pos = Math.max(0, pendingCaret.current); pendingCaret.current = null;
    taRef.current?.setCaret(pos);
    if (scrollAfterVoice.current) {
      scrollAfterVoice.current = false;
      taRef.current?.scrollToBottom();
    }
  }, [draft.text]);

  // ⌥⇧Space 快捷键切换 macOS 语音输入（避免与其他桌面助手常用的 ⌥Space 冲突）
  const voiceRef = useRef(voice);
  voiceRef.current = voice;
  useEffect(() => {
    if (!voiceEnabled || !active) return;
    const onGlobalKeyDown = (e: KeyboardEvent) => {
      if (!e.altKey || !e.shiftKey || e.metaKey || e.ctrlKey || e.code !== 'Space') return;
      if (e.isComposing || e.repeat) return;
      const ae = document.activeElement;
      if (ae && (ae.tagName === 'INPUT' || ae.tagName === 'TEXTAREA')) return;
      if (ae instanceof HTMLElement && ae.isContentEditable && !ae.classList.contains('ref-editor')) return;
      e.preventDefault();
      if (voiceRef.current.isActive) voiceRef.current.stop();
      else if (!disabled) voiceRef.current.start();
    };
    window.addEventListener('keydown', onGlobalKeyDown);
    return () => window.removeEventListener('keydown', onGlobalKeyDown);
  }, [voiceEnabled, active, disabled]);

  /** 按当前文本与光标重新判定弹层（onChange / 光标移动 / 点击时调用） */
  const updateTrigger = useCallback((text: string, caret: number) => {
    setTrigger(findAtTrigger(text, caret) || findSlashTrigger(text, caret));
  }, []);
  // 触发内容变化（换了 query / 换了 @ 位置 / 切换面板）时高亮回到第一项
  const triggerKey = trigger ? `${trigger.kind}:${trigger.kind === 'file' ? trigger.start : ''}:${trigger.query}` : '';
  useEffect(() => { setSelIdx(0); }, [triggerKey]);
  const closePicker = () => setTrigger(null);
  const syncCaret = () => { const el = taRef.current; if (el) updateTrigger(draft.text, el.getCaret()); };
  /** 编辑器上报的就是完整文本与完整坐标。删除操作只更新已打开的弹层、不新开：
   * 删掉芯片后面的空格会让光标紧贴 `@path`，若此时打开 @ 选择器，该引用会被当成"正在输入"打回明文 */
  const onChange = (text: string, caret: number, deleting: boolean) => {
    voice.stopOnManualEdit();
    pendingCaret.current = null;
    histIdx.current = null;
    setDraft(draftKey, d => ({ ...d, text }));
    if (deleting && !trigger) return;
    updateTrigger(text, caret);
  };

  const replaceRange = (start: number, end: number, insert: string) => {
    voice.stopOnManualEdit();
    const text = draft.text.slice(0, start) + insert + draft.text.slice(end);
    pendingCaret.current = start + insert.length;
    setDraft(draftKey, d => ({ ...d, text }));
    setTrigger(null);
  };
  const pickFile = (f: FileSearchItem) => {
    if (trigger?.kind !== 'file') return;
    const after = draft.text.slice(trigger.end);
    const needSpace = !after || !/^[\s]/.test(after);
    // 选择器给出的路径必然存在：预写 stat 缓存，补全后立即显示为芯片
    if (scopeId) primeStat(scopeId, refStatPath(f.path), { exists: true, isDir: f.isDirectory, inside: true, image: false });
    replaceRange(trigger.start, trigger.end, formatFileRef(f.path) + (needSpace ? ' ' : ''));
  };
  const pickCommand = (c: SlashItem) => {
    if (c.send) { setTrigger(null); doSend(`/${c.name}`); return; }
    const first = draft.text.match(/^\/(\S*)/)![0];
    replaceRange(0, first.length, `/${c.name} `);
  };

  const addFiles = useCallback((files: FileList | File[]) => {
    for (const f of Array.from(files)) {
      if (!ACCEPT.includes(f.type)) continue;
      if (f.size > 8 * 1024 * 1024) { toast(t('chat.imageTooLarge'), 'warn'); continue; }
      const reader = new FileReader();
      reader.onload = () => {
        const dataUrl = String(reader.result);
        const data = dataUrl.split(',')[1] || '';
        setDraft(draftKey, d => ({ ...d, images: [...d.images, { dataUrl, media_type: f.type, data }] }));
      };
      reader.readAsDataURL(f);
    }
  }, [draftKey, setDraft, toast]);

  /** 在光标处插入文本（无光标信息时追加到末尾） */
  const insertAtCaret = (insert: string) => {
    const caret = taRef.current?.getCaret() ?? draft.text.length;
    replaceRange(caret, caret, insert);
  };

  const onPaste = (e: React.ClipboardEvent) => {
    voice.stopOnManualEdit();
    const files = Array.from(e.clipboardData.files || []);
    if (files.length) { e.preventDefault(); addFiles(files); return; }
    // 超长文本粘贴那一刻就落盘为附件文件（与会话无关，草稿页也可用），输入框显示为粘贴芯片；转存失败退回原样粘贴
    const text = e.clipboardData.getData('text/plain');
    if (!text || !isLongPaste(text)) return;
    e.preventDefault();
    api<{ path: string }>('POST', '/api/attachments/paste', { text })
      .then(r => setDraft(draftKey, d => ({ ...d, pastes: [...d.pastes, { path: r.path, preview: makePastePreview(text), text }] })))
      .catch(() => { toast(PASTE_SAVE_FAILED, 'warn'); insertAtCaret(text); });
  };
  /**
   * 删芯片：从草稿移除；没发送过的粘贴同时删掉服务端的 uuid 目录（删除失败不阻塞 UI）。
   * 回填的粘贴（sent）文件归会话所有，分支出去的会话还在引用，不删
   */
  const removePaste = (p: DraftPaste) => {
    setDraft(draftKey, d => ({ ...d, pastes: d.pastes.filter(x => x.path !== p.path) }));
    if (!p.sent) api('POST', '/api/attachments/remove', { path: p.path }).catch(() => undefined);
  };
  /** 「在文本框中显示」：把粘贴内容展开回光标处，再移除芯片（文件是否删除见 removePaste） */
  const showPasteInInput = (p: DraftPaste) => {
    insertAtCaret(p.text);
    removePaste(p);
  };

  const doSend = async (override?: string, keepDraft = false) => {
    const body = (override ?? draft.text).trim();
    const images = override ? [] : draft.images; // 面板直发的内置命令（/clear /compact）不带图片
    const pastes = override ? [] : draft.pastes;
    if ((!body && images.length === 0 && pastes.length === 0) || disabled || sending) return;
    // /handoff 仅项目会话可用：前端前置校验（空会话 / 忙碌 / 非项目会话），避免草稿页建空会话或闪现 pending 气泡
    if (parseHandoffCommand(body)) {
      if (isDraft || !isProjectSession) {
        toast(t('chat.handoff.projectOnly'), 'warn');
        return;
      }
      if (processing || pending > 0) {
        toast(t('chat.handoff.sessionBusy'), 'warn');
        return;
      }
      const hasContent = !!snap?.blocks.some(b => (b.kind === 'user' && !b.pending && !b.queued) || b.kind === 'assistant');
      if (!hasContent) {
        toast(t('chat.handoff.emptySession'), 'warn');
        return;
      }
    }
    // 发送时结束仍在进行的语音输入，避免后续识别结果写回已清空的输入框
    voice.stopAndCommit(true);
    // 有粘贴附件：模型收到的 input 按模板把粘贴文件以 @路径 引用；originalInput 传用户实际打的正文（没打字就是空串，不是不传）
    const text = pastes.length ? buildPasteInput(pastes, body) : body;
    const originalInput = pastes.length ? body : undefined;
    setTrigger(null);
    histIdx.current = null;
    if (!hasModel) { toast(t('chat.noModel'), 'warn'); setView({ type: 'settings', tab: 'models' }); return; }
    setSending(true);
    try {
      // 若模型切换仍在途，先等切换完成；切换失败则中止本次发送，避免错用旧模型
      if (modelSwitchRef.current && !(await modelSwitchRef.current)) return;
      if (isDraft) {
        // 首次发送才创建会话记录：读取最新全局主模型钉住本会话 → 下发非默认模式/档位 → 切到会话页 → 发送；失败保留草稿
        const latestMain = useApp.getState().modelData?.taskConfig?.main || undefined;
        const rec = await useApp.getState().createSession(projectId, latestMain);
        const sessions = useSessions.getState();
        if (draftMode !== 'Agent') await sessions.setAgentMode(rec.id, draftMode);
        if (draftLevel !== defaultLevel) await sessions.setPermissionLevel(rec.id, draftLevel);
        await sessions.send(rec.id, text, images, originalInput);
        sessions.setDraft(DRAFT_KEY, () => emptyDraft());
        sessions.setDraftAgentMode('Agent');
        setView({ type: 'chat', sessionId: rec.id });
      } else {
        await send(sessionId!, text, images, originalInput, keepDraft ? { keepDraft: true } : undefined);
      }
    } catch (e: any) { toast(e.message, 'error'); } finally { setSending(false); }
    taRef.current?.focus();
  };

  /** ↑↓ 切换项目历史输入：↑ 光标在首行时向更早翻，↓ 在末行时向更新翻，翻过最新一条恢复未发送草稿。
   * 返回 true 表示已消费按键；光标不在首/末行时不接管，保持正常的行内移动 */
  const historyNav = (key: string): boolean => {
    const list = snap ? snap.inputHistory : draftHistory;
    if (!list?.length) return false;
    const caret = taRef.current?.getCaret() ?? draft.text.length;
    // 历史里存的是 trim 过的文本：整条只有 `/<命令或技能名>` 时补一个尾随空格，光标落在空格后可直接接着敲参数
    const apply = (raw: string) => {
      voice.stopOnManualEdit();
      const sk = matchSkillPrefix(raw);
      const text = sk && raw.length === sk.prefixLen && !/\s$/.test(raw) ? raw + ' ' : raw;
      pendingCaret.current = text.length; setDraft(draftKey, d => ({ ...d, text }));
    };
    if (key === 'ArrowUp') {
      if (draft.text.slice(0, caret).includes('\n')) return false;
      const next = histIdx.current === null ? 0 : histIdx.current + 1;
      if (next >= list.length) return true; // 已是最早一条：吞掉按键，光标不跳
      if (histIdx.current === null) histSaved.current = draft.text;
      histIdx.current = next;
      apply(list[next]);
      return true;
    }
    if (histIdx.current === null || draft.text.slice(caret).includes('\n')) return false;
    const next = histIdx.current - 1;
    histIdx.current = next < 0 ? null : next;
    apply(next < 0 ? histSaved.current : list[next]);
    return true;
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing) return;
    // 听写中或刚结束听写按 Cmd/Ctrl+Z：一次撤回整段语音内容
    if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && (e.key === 'z' || e.key === 'Z')) {
      if (voice.isActive) voice.stopOnManualEdit();
      if (voice.undoLastVoice(draft.text)) {
        e.preventDefault();
        return;
      }
    }
    // ghost 可见时 Tab 采纳预测（空输入时 trigger 必为 null，与补全弹层不冲突）
    if (ghost && e.key === 'Tab') {
      e.preventDefault();
      pendingCaret.current = ghost.length;
      setDraft(draftKey, d => ({ ...d, text: ghost }));
      return;
    }
    // 弹层打开时接管 ↑↓ Tab Enter Esc
    if (trigger) {
      const count = trigger.kind === 'file' ? fileSearch.items.length : cmdItems.length;
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
        e.preventDefault();
        if (count > 0) setSelIdx(i => e.key === 'ArrowDown' ? (i + 1) % count : (i - 1 + count) % count);
        return;
      }
      if (e.key === 'Escape') { e.preventDefault(); closePicker(); return; }
      if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey)) {
        if (count > 0) {
          e.preventDefault();
          const idx = Math.min(selIdx, count - 1);
          if (trigger.kind === 'file') pickFile(fileSearch.items[idx]); else pickCommand(cmdItems[idx]);
          return;
        }
        if (e.key === 'Tab') { e.preventDefault(); return; }
        // 无候选：Enter 照常发送
      }
    }
    if ((e.key === 'ArrowUp' || e.key === 'ArrowDown') && historyNav(e.key)) { e.preventDefault(); histConsumed.current = true; return; }
    if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); doSend(); } // Shift+Enter 由编辑器插入换行
    if (e.key === 'Escape') {
      if (processing && sessionId) { interrupt(sessionId).catch(() => undefined); return; }
      if (voice.isActive) { e.preventDefault(); voice.stop(); }
    }
  };
  // 方向键/Home/End 等移动光标后重新判定（keydown 时光标还没动）
  const onKeyUp = (e: React.KeyboardEvent) => {
    if (e.key === 'ArrowUp' || e.key === 'ArrowDown') {
      if (histConsumed.current) { histConsumed.current = false; return; }
      if (!trigger) syncCaret();
      return;
    }
    if (['ArrowLeft', 'ArrowRight', 'Home', 'End', 'PageUp', 'PageDown'].includes(e.key)) syncCaret();
  };

  const usage = snap?.usage;
  const usagePct = usage && usage.maxTokens ? Math.min(100, (usage.useTokens / usage.maxTokens) * 100) : null;

  return (
    <div className="shrink-0 px-10 pb-3 pt-2">
      <div className="max-w-3xl mx-auto">
        {/* 未配置模型警告条只在已有会话里显示；草稿页由中间的引导卡片提示 */}
        {!hasModel && modelData && sessionId && (
          <div className="mb-2 text-xs rounded-md border border-warn/40 bg-warn/10 px-3 py-1.5 flex items-center gap-2">
            <span>{t('chat.noModel')}</span>
            <button className="underline" onClick={() => setView({ type: 'settings', tab: 'models', addModel: true })}>{t('chat.goConfigModel')}</button>
          </div>
        )}
        {pending > 0 && <div className="mb-1.5 text-xs text-warn px-1">{t('chat.waitingPermission')}</div>}
        {/* 输入框顶部状态托槽：上下文 >= 50% 交接建议条、长期目标与运行中后台任务共用，无内容时不渲染；并存时紧凑上下堆叠 */}
        {(() => {
          const showHandoff = !!(isProjectSession && snap?.handoffBanner === 'show' && usage);
          const showGoal = !!(sessionId && snap?.goal && snap.goal.status !== 'completed');
          const bgTasks = sessionId ? (snap?.bgTasks || []) : [];
          const showBg = bgTasks.length > 0;
          if (!showHandoff && !showGoal && !showBg) return null;
          return (
            <div className="mx-3 rounded-t-xl bg-black/[0.035] pt-1 pb-3.5 -mb-3 divide-y divide-black/[0.06]">
              {showHandoff && (
                <ContextHandoffBanner
                  usage={usage!}
                  onHandoff={() => {
                    void dismissHandoffBanner(sessionId!);
                    void doSend(`/${HANDOFF_COMMAND}`, true);
                  }}
                  onNewSession={() => {
                    void dismissHandoffBanner(sessionId!);
                    setDraftMode(agentMode);
                    setView({ type: 'draft', projectId: sessionRecord!.projectId });
                  }}
                  onCompact={() => {
                    void dismissHandoffBanner(sessionId!);
                    void doSend('/compact', true);
                  }}
                  onDismiss={() => { void dismissHandoffBanner(sessionId!); }}
                />
              )}
              {showGoal && <GoalBar sessionId={sessionId!} goal={snap!.goal!} />}
              {showBg && <BgTasksBar sessionId={sessionId!} tasks={bgTasks} />}
            </div>
          );
        })()}
        <div
          onDragOver={e => { e.preventDefault(); setDragOver(true); }} onDragLeave={() => setDragOver(false)}
          onDrop={e => { e.preventDefault(); setDragOver(false); addFiles(e.dataTransfer.files); }}
          className={cn('relative rounded-xl border bg-white transition-[border-color,box-shadow] focus-within:border-accent/60 focus-within:ring-1 focus-within:ring-accent/25', dragOver ? 'border-accent' : 'border-border')}>
          {(draft.images.length > 0 || draft.pastes.length > 0) && (
            <div className="flex gap-2 px-3.5 pt-3 flex-wrap items-start">
              {/* 只有图片时保持原大小；同排有粘贴芯片时缩到与芯片等高 */}
              {draft.images.map((img, i) => (
                <ImageThumb key={i} src={img.dataUrl} className={draft.pastes.length ? cn(PASTE_CHIP_HEIGHT, 'w-16') : 'h-20 w-20'}
                  onDelete={() => setDraft(draftKey, d => ({ ...d, images: d.images.filter((_, j) => j !== i) }))} />
              ))}
              {draft.pastes.map(p => (
                <PasteChip key={p.path} preview={p.preview} onDelete={() => removePaste(p)} onShowInInput={() => showPasteInInput(p)} />
              ))}
            </div>
          )}
          {trigger?.kind === 'file' && (
            <FilePicker items={fileSearch.items} loading={fileSearch.loading} selected={selIdx} noScope={!sessionId && !projectId} onSelect={pickFile} onHover={setSelIdx} />
          )}
          {trigger?.kind === 'cmd' && (
            <CommandPanel items={cmdItems} loading={cmds.loading} selected={selIdx} onSelect={pickCommand} onHover={setSelIdx} />
          )}
          {ghost && (
            // 与 textarea 同排版的灰色预测文字（ghost 仅在空输入时出现，此时 textarea 顶到容器顶部）
            <div className="pointer-events-none absolute inset-x-0 top-0 px-3.5 pt-3.5 text-sm leading-chat text-muted/50 truncate">
              {ghost}
              <span className="ml-2 text-[10px] leading-none px-1 py-0.5 rounded bg-black/[0.06] text-muted/70 align-middle whitespace-nowrap">{t('chat.predictAccept')}</span>
            </div>
          )}
          <RefEditor ref={taRef} value={draft.text} parse={parse} disabled={disabled}
            onChange={onChange}
            onKeyDown={onKeyDown} onKeyUp={onKeyUp} onClick={syncCaret} onBlur={closePicker} onPaste={onPaste} placeholder={ghost ? '' : t('chat.placeholder')}
            className="w-full px-3.5 pt-3.5 pb-1.5 text-sm leading-chat min-h-[52px] max-h-60 overflow-auto" />
          {/* 底栏：左侧裸按钮 28px 等高（听写期间切换为取消 + 实时声波），右侧用量 + 麦克风 + 32px 发送键，全部垂直居中 */}
          <div className="h-11 flex items-center gap-0.5 pl-2 pr-2">
            {voiceEnabled && voice.isActive ? (
              <div className="flex-1 min-w-0 flex items-center gap-2 pr-2">
                <Tip content={disabled ? '' : t('chat.voiceCancel')}>
                  <button
                    type="button"
                    onClick={voice.cancel}
                    onMouseDown={e => e.preventDefault()}
                    disabled={disabled}
                    aria-label={t('chat.voiceCancel')}
                    className="h-7 w-7 shrink-0 rounded-full flex items-center justify-center text-muted hover:text-fg hover:bg-black/[0.06] disabled:opacity-40 transition-colors"
                  >
                    <X size={14} />
                  </button>
                </Tip>
                {voice.status === 'preparing' ? (
                  <span className="text-xs text-muted select-none">{t('chat.voicePreparing')}</span>
                ) : (
                  <VoiceWaveform scopeKey={draftKey} runId={voice.activeRunId} />
                )}
              </div>
            ) : (
              <>
                <Dropdown value={agentMode} title={t('chat.mode')} options={(lockedDesign ? ['Design' as AgentMode] : MODES).map(m => ({
                  value: m,
                  label: m === 'Design'
                    ? <span className="inline-flex items-center gap-1.5">{t('mode.Design')}<span className="text-[9px] leading-none px-1 py-0.5 rounded bg-black/[0.06] text-muted font-medium">beta</span></span>
                    : t(`mode.${m}` as any),
                }))}
                  onChange={changeMode} compact tone={MODE_TONE[agentMode] || NEUTRAL_TONE}
                  renderValue={v => <span>{t(`mode.${v}` as any)}</span>} />
                <span className="mx-1 h-4 border-l border-border" />
                <Dropdown value={currentModel} title={currentModel ? undefined : t('chat.model')} tip={currentModel || undefined} minWidth={220}
                  options={(modelData?.modelList || []).map(m => ({ value: m, label: stripProviderSuffix(m), icon: <ProviderLogo provider={parseProviderKey(m)} />, tip: m }))}
                  onChange={changeModel}
                  renderValue={v => v
                    ? <><ProviderLogo provider={parseProviderKey(v)} /><span className="max-w-44 truncate">{stripProviderSuffix(v)}</span></>
                    : <span className="text-muted">{modelData ? t('chat.noModel') : t('common.loading')}</span>}
                  footer={close => (
                    <button onClick={() => { close(); setView({ type: 'settings', tab: 'models' }); }} className="w-full text-left px-3 py-1.5 rounded hover:bg-black/[0.05] text-sm">{t('settings.manageModels')}</button>
                  )} />
                <span className="mx-1 h-4 border-l border-border" />
                <Dropdown value={permissionLevel} title={t('chat.permission')}
                  options={LEVELS.map(l => ({ value: l, label: t(`level.${l}` as any), desc: t(`level.${l}.desc` as any) }))}
                  onChange={changeLevel} compact tone={LEVEL_TONE[permissionLevel]}
                  renderValue={v => <span>{t(`level.${v}` as any)}</span>} />
                <span className="flex-1" />
                {usagePct !== null && <TokenProgress useTokens={usage!.useTokens} maxTokens={usage!.maxTokens} />}
              </>
            )}
            {voiceEnabled && (voice.isActive ? (
              <Tip content={disabled ? '' : (voice.status === 'preparing' ? t('common.loading') : t('chat.voiceStop'))} align="right">
                <button
                  type="button"
                  onClick={voice.stop}
                  onMouseDown={e => e.preventDefault()}
                  disabled={disabled || voice.status === 'stopping'}
                  aria-label={t('chat.voiceStop')}
                  className="h-8 w-8 rounded-md flex items-center justify-center bg-black/[0.06] hover:bg-black/[0.1] text-fg disabled:opacity-40 transition-colors"
                >
                  <Square size={11} fill="currentColor" />
                </button>
              </Tip>
            ) : (
              <Tip content={disabled ? '' : t('chat.voiceStart')} align="right">
                <button
                  type="button"
                  onClick={voice.start}
                  onMouseDown={e => e.preventDefault()}
                  disabled={disabled}
                  aria-label={t('chat.voiceStart')}
                  className="h-8 w-8 rounded-md flex items-center justify-center text-muted hover:text-fg hover:bg-black/[0.06] disabled:opacity-40 transition-colors"
                >
                  <Mic size={16} />
                </button>
              </Tip>
            ))}
            {processing ? (
              <button onClick={() => interrupt(sessionId!).catch(e => toast(e.message, 'error'))} title={t('chat.stop')}
                className="h-8 w-8 rounded-full bg-primary hover:bg-black text-white flex items-center justify-center"><Square size={12} fill="currentColor" /></button>
            ) : (
              /* 草稿页首条消息要先建会话（含拉起 worker，冷启动可达数秒），期间按钮转圈给反馈 */
              <button onClick={() => doSend()} disabled={disabled || sending || (!draft.text.trim() && !draft.images.length && !draft.pastes.length)} title={t('chat.send')}
                className="h-8 w-8 rounded-full flex items-center justify-center transition-colors bg-primary hover:bg-black text-white disabled:bg-primary/35 disabled:text-white/90 disabled:cursor-default">
                {sending ? <Loader2 size={16} className="animate-spin" /> : <ArrowUp size={16} strokeWidth={2.25} />}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/** 上下文用量：圆环 + 百分比（对齐插件 TokenProgress）；低占用只显圆环，hover 才显示数字 */
function TokenProgress({ useTokens, maxTokens }: { useTokens: number; maxTokens: number }) {
  const pct = maxTokens > 0 ? Math.min((useTokens / maxTokens) * 100, 100) : 0;
  const fmt = (n: number) => n >= 1000 ? `${+(n / 1000).toFixed(1)}K` : String(n);
  const low = pct < 50;
  const ring = pct >= 70 ? 'stroke-danger' : pct >= 50 ? 'stroke-warn' : 'stroke-fg/70';
  const text = pct >= 70 ? 'text-danger' : 'text-muted';
  const tip = <>
    <div>{t('chat.usageTitle', { pct: pct.toFixed(1) })}</div>
    <div className="text-muted tabular-nums">{fmt(useTokens)} / {fmt(maxTokens)} tokens</div>
  </>;
  return (
    <Tip content={tip} align="right">
      <div className="group flex items-center gap-1 h-7 px-1.5 rounded-md select-none hover:bg-black/[0.04]">
        <span className={cn('text-[11px] tabular-nums tracking-wide', text, low && 'hidden group-hover:inline')}>{pct.toFixed(1)}%</span>
        <svg viewBox="0 0 36 36" className="w-3.5 h-3.5 -rotate-90 shrink-0">
          <circle cx="18" cy="18" r="15.5" fill="none" strokeWidth="3.5" className="stroke-black/10" />
          <circle cx="18" cy="18" r="15.5" fill="none" strokeWidth="3.5" strokeLinecap="round" className={cn('transition-[stroke-dasharray] duration-300', ring)} strokeDasharray={`${pct * 0.974}, 100`} />
        </svg>
      </div>
    </Tip>
  );
}
