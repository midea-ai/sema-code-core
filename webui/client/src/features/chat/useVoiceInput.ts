import { useEffect, useRef, useState } from 'react';
import { wsClient } from '../../api/ws';
import { SERVER_EVENTS } from '../../../../shared/protocol';
import { t } from '../../i18n';
import type { RefEditorHandle } from './RefEditor';

export type VoiceStatus = 'idle' | 'preparing' | 'listening' | 'stopping';

interface VoiceSession {
  /** 语音文本替换起点（原选区 start） */
  start: number;
  prefix: string;
  suffix: string;
  /** 开始听写前的原始快照，供「取消听写」与紧随其后的 Cmd+Z 一次撤回使用 */
  initialText: string;
  initialCaret: number;
  inserted: string;
  lastText: string;
  lastCaret: number;
}

interface VoiceUndoSnapshot {
  textAfter: string;
  initialText: string;
  initialCaret: number;
}

interface UseVoiceInputOptions {
  /** 归属标识（sessionId 或 DRAFT_KEY），隔离多会话/草稿事件 */
  scopeKey: string;
  enabled: boolean;
  disabled: boolean;
  active: boolean;
  editorRef: React.RefObject<RefEditorHandle | null>;
  getCurrentText: () => string;
  onApplyText: (text: string, caret: number, scrollToBottom: boolean) => void;
  onErrorToast: (message: string, settingsUrl: string | null) => void;
}

function voiceSettingsUrl(code: string): string | null {
  switch (code) {
    case 'dictation_disabled':
    case 'on_device_unavailable':
      return 'x-apple.systempreferences:com.apple.Keyboard-Settings.extension';
    case 'mic_denied':
      return 'x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone';
    case 'speech_denied':
      return 'x-apple.systempreferences:com.apple.preference.security?Privacy_SpeechRecognition';
    default:
      return null;
  }
}

function voiceErrorMessage(code: string, detail: string): string {
  switch (code) {
    case 'unsupported':
      return t('chat.voiceUnsupported');
    case 'mic_denied':
      return t('chat.voiceMicDenied');
    case 'speech_denied':
      return t('chat.voiceSpeechDenied');
    case 'on_device_unavailable':
      return t('chat.voiceOnDeviceUnavailable');
    case 'locale_unavailable':
      return t('chat.voiceLocaleUnavailable');
    case 'dictation_disabled':
      return t('chat.voiceDictationDisabled');
    case 'helper_prepare_failed':
      return t('chat.voicePrepareFailed', { error: detail || t('common.error') });
    default:
      return t('chat.voiceFailed', { error: detail || code });
  }
}

/**
 * macOS 内置语音输入（本机 Speech 框架，经服务端拉起 VoiceHelper.app 流式转写）。
 * 按 scopeKey 与 runId 隔离多会话/连续录音事件，并在切会话、切后台、禁用、卸载或手动编辑时自动收尾。
 */
export function useVoiceInput({
  scopeKey,
  enabled,
  disabled,
  active,
  editorRef,
  getCurrentText,
  onApplyText,
  onErrorToast,
}: UseVoiceInputOptions) {
  const [status, setStatus] = useState<VoiceStatus>('idle');
  const [activeRunId, setActiveRunId] = useState<string | null>(null);
  const statusRef = useRef<VoiceStatus>('idle');
  const sessionRef = useRef<VoiceSession | null>(null);
  const activeRunIdRef = useRef<string | null>(null);
  const runSeqRef = useRef<number>(0);
  const activeRef = useRef<boolean>(active);
  activeRef.current = active;
  /** 最近一次听写提交的撤销快照：用户紧接着按 Cmd+Z 可一次撤回整段语音 */
  const lastUndoRef = useRef<VoiceUndoSnapshot | null>(null);

  const latestRef = useRef({ scopeKey, getCurrentText, onApplyText, onErrorToast });
  latestRef.current = { scopeKey, getCurrentText, onApplyText, onErrorToast };

  const updateStatus = (next: VoiceStatus) => {
    statusRef.current = next;
    setStatus(next);
  };

  const setRunId = (next: string | null) => {
    activeRunIdRef.current = next;
    setActiveRunId(next);
  };

  const applyVoiceText = (text: string) => {
    const session = sessionRef.current;
    // 空文本一律不写回：避免识别中间态/异常 final 发出空串时清掉输入框已有内容
    if (!session || !text) return;
    // 外部修改了草稿（如 FileTab 插入引用、撤回消息回填）时停止听写，避免覆盖外部改动
    if (latestRef.current.getCurrentText() !== session.lastText) {
      stopOnManualEdit();
      return;
    }
    const newText = session.prefix + text + session.suffix;
    const caret = session.start + text.length;
    // final 与最后一次 partial 文本相同时跳过写入，避免留下未消费的 pendingCaret
    if (newText !== session.lastText) {
      latestRef.current.onApplyText(newText, caret, session.suffix === '');
    }
    session.inserted = text;
    session.lastText = newText;
    session.lastCaret = caret;
  };

  const commitVoiceSession = (focusEditor = true) => {
    const session = sessionRef.current;
    if (!session) return;
    sessionRef.current = null;
    if (session.inserted) {
      lastUndoRef.current = {
        textAfter: session.lastText,
        initialText: session.initialText,
        initialCaret: session.initialCaret,
      };
    }
    if (focusEditor && activeRef.current) {
      editorRef.current?.focus();
    }
  };

  /** 结束语音输入并保留已识别内容（用于发送、禁用、切会话、切后台、宿主结束/报错） */
  const stopAndCommit = (notifyHost: boolean) => {
    const runId = activeRunIdRef.current;
    if (notifyHost && statusRef.current !== 'idle') {
      wsClient.request('voice.stop', undefined, { scopeKey: latestRef.current.scopeKey, runId }).catch(() => undefined);
    }
    setRunId(null);
    if (sessionRef.current) {
      if (sessionRef.current.inserted) commitVoiceSession(true);
      else sessionRef.current = null;
    }
    updateStatus('idle');
  };

  /** 用户在录音途中手动编辑/粘贴/翻历史/清空时立刻终止当前语音段 */
  const stopOnManualEdit = () => {
    lastUndoRef.current = null;
    if (statusRef.current === 'idle' && !sessionRef.current) return;
    const runId = activeRunIdRef.current;
    if (statusRef.current !== 'idle') {
      wsClient.request('voice.stop', undefined, { scopeKey: latestRef.current.scopeKey, runId }).catch(() => undefined);
    }
    setRunId(null);
    commitVoiceSession(false);
    updateStatus('idle');
  };

  /** 若当前文本仍是刚结束的语音输入结果，Cmd+Z 一次撤回整段听写 */
  const undoLastVoice = (currentText: string): boolean => {
    const snap = lastUndoRef.current;
    if (!snap || currentText !== snap.textAfter) return false;
    lastUndoRef.current = null;
    latestRef.current.onApplyText(snap.initialText, snap.initialCaret, false);
    return true;
  };

  const beginSession = () => {
    const editor = editorRef.current;
    if (!editor) return;
    const text = editor.getText();
    const sel = editor.getSelection();
    const start = Math.max(0, Math.min(sel.start, text.length));
    const end = Math.max(start, Math.min(sel.end, text.length));
    sessionRef.current = {
      start,
      prefix: text.slice(0, start),
      suffix: text.slice(end),
      initialText: text,
      initialCaret: start,
      inserted: '',
      lastText: text,
      lastCaret: start,
    };
    editor.focus();
  };

  const start = () => {
    if (!enabled || disabled || statusRef.current !== 'idle') return;
    lastUndoRef.current = null;
    const runId = `${latestRef.current.scopeKey}-${Date.now()}-${++runSeqRef.current}`;
    setRunId(runId);
    beginSession();
    updateStatus('preparing');
    wsClient.request('voice.start', undefined, { scopeKey: latestRef.current.scopeKey, runId }).catch((err) => {
      if (activeRunIdRef.current !== runId) return;
      latestRef.current.onErrorToast(voiceErrorMessage('helper_failed', err?.message || ''), null);
      stopAndCommit(false);
    });
  };

  const stop = () => {
    const cur = statusRef.current;
    if (cur === 'preparing' || cur === 'listening') {
      updateStatus('stopping');
      wsClient.request('voice.stop', undefined, {
        scopeKey: latestRef.current.scopeKey,
        runId: activeRunIdRef.current,
      }).catch(() => undefined);
    }
  };

  /** 取消本次听写：立即停止采集，并还原听写前输入框内容与光标 */
  const cancel = () => {
    if (statusRef.current === 'idle' && !sessionRef.current) return;
    const runId = activeRunIdRef.current;
    if (statusRef.current !== 'idle') {
      wsClient.request('voice.cancel', undefined, { scopeKey: latestRef.current.scopeKey, runId }).catch(() => undefined);
    }
    setRunId(null);
    const session = sessionRef.current;
    sessionRef.current = null;
    lastUndoRef.current = null;
    if (session && session.inserted && latestRef.current.getCurrentText() === session.lastText) {
      latestRef.current.onApplyText(session.initialText, session.initialCaret, false);
    }
    updateStatus('idle');
    if (activeRef.current) {
      editorRef.current?.focus();
    }
  };

  useEffect(() => {
    if (!enabled) return;
    const off = wsClient.onFrame((frame) => {
      if ('sessionId' in frame && frame.sessionId) return;
      if (
        frame.event !== SERVER_EVENTS.voiceState &&
        frame.event !== SERVER_EVENTS.voicePartial &&
        frame.event !== SERVER_EVENTS.voiceFinal &&
        frame.event !== SERVER_EVENTS.voiceError
      ) {
        return;
      }
      const d = frame.data as { scopeKey?: string; runId?: string; state?: string; text?: string; code?: string; message?: string } | undefined;
      if (!d) return;
      if (d.scopeKey && d.scopeKey !== latestRef.current.scopeKey) return;
      const currentRunId = activeRunIdRef.current;
      if (!currentRunId || d.runId !== currentRunId) return;

      if (frame.event === SERVER_EVENTS.voiceState) {
        if (d.state === 'idle') {
          stopAndCommit(false);
        } else if (d.state === 'preparing' || d.state === 'listening') {
          if (statusRef.current !== 'stopping' && sessionRef.current) {
            updateStatus(d.state);
          }
        }
      } else if (frame.event === SERVER_EVENTS.voicePartial) {
        if (sessionRef.current && typeof d.text === 'string') {
          applyVoiceText(d.text);
          if (statusRef.current !== 'stopping') updateStatus('listening');
        }
      } else if (frame.event === SERVER_EVENTS.voiceFinal) {
        if (sessionRef.current) {
          const finalText = typeof d.text === 'string' ? d.text : '';
          if (finalText) {
            applyVoiceText(finalText);
          }
          commitVoiceSession(true);
        }
        // 不在此处清空 runId：VoiceHelper.finish(withError:) 会先发 final 再发 error，
        // 保留 runId 直到收到随后的 voiceError 或最终 voiceState: idle 再结束本次任务。
      } else if (frame.event === SERVER_EVENTS.voiceError) {
        const code = String(d.code || 'failed');
        const msg = voiceErrorMessage(code, String(d.message || ''));
        latestRef.current.onErrorToast(msg, voiceSettingsUrl(code));
        stopAndCommit(false);
      }
    });
    return () => { off(); };
  }, [enabled]);

  // 禁用或切走当前会话/页面时停止录音，避免后台静默收音
  useEffect(() => {
    if (!enabled) return;
    if ((disabled || !active) && statusRef.current !== 'idle') {
      stopAndCommit(true);
    }
  }, [enabled, disabled, active]);

  // 浏览器标签页切到后台时停止录音
  useEffect(() => {
    if (!enabled) return;
    const onVisibility = () => {
      if (document.hidden && statusRef.current !== 'idle') {
        stopAndCommit(true);
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    return () => document.removeEventListener('visibilitychange', onVisibility);
  }, [enabled]);

  // WebSocket 断开时复位本地听写状态（服务端已自动停麦）
  useEffect(() => {
    if (!enabled) return;
    const off = wsClient.onStatus((s) => {
      if (s !== 'open' && statusRef.current !== 'idle') {
        stopAndCommit(false);
      }
    });
    return () => { off(); };
  }, [enabled]);

  // 组件卸载时通知服务端释放麦克风
  useEffect(() => () => {
    if (!enabled) return;
    if (statusRef.current !== 'idle') {
      wsClient.request('voice.stop', undefined, {
        scopeKey: latestRef.current.scopeKey,
        runId: activeRunIdRef.current,
      }).catch(() => undefined);
    }
  }, [enabled]);

  return {
    status,
    isActive: status !== 'idle',
    activeRunId,
    start,
    stop,
    cancel,
    stopAndCommit,
    stopOnManualEdit,
    undoLastVoice,
  };
}
