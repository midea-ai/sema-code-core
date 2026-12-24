/**
 * WebSocket：请求/应答 + 事件推送。一个连接可订阅多个会话。
 */
import { WebSocketServer, WebSocket } from 'ws';
import type { IncomingMessage } from 'http';
import { SessionManager, Subscriber } from '../sessions';
import { MacVoiceController } from '../voice/macosVoiceInput';
import { perfBytes } from '../perf';
import { CORE_ACTIONS, PROJECT_ACTIONS, SESSION_ACTIONS, VOICE_ACTIONS } from '../../../shared/protocol';
import type { ReqFrame } from '../../../shared/types';

const ALLOWED = new Set<string>([...CORE_ACTIONS, ...PROJECT_ACTIONS, ...SESSION_ACTIONS, ...VOICE_ACTIONS]);

export function attachWs(wss: WebSocketServer, sm: SessionManager, voice?: MacVoiceController) {
  wss.on('connection', (ws: WebSocket, _req: IncomingMessage) => {
    const sub: Subscriber = {
      send: (frame) => {
        if (ws.readyState !== WebSocket.OPEN) return;
        // 事件帧在 SessionManager 里已序列化（补发缓冲复用同一份文本），这里只序列化其余广播对象
        const data = typeof frame === 'string' ? frame : JSON.stringify(frame);
        perfBytes(data.length);
        ws.send(data);
      },
    };
    sm.globalSubscribers.add(sub);

    ws.on('message', async (raw) => {
      let frame: ReqFrame;
      try { frame = JSON.parse(String(raw)); } catch { return; }
      if (!frame || typeof frame.id !== 'string' || typeof frame.action !== 'string') return;
      const reply = (ok: boolean, data?: any, error?: string) => sub.send({ id: frame.id, ok, data, error });
      try {
        if (!ALLOWED.has(frame.action)) throw new Error(`action 不允许: ${frame.action}`);
        if (frame.action === 'session.subscribe') {
          if (!frame.sessionId) throw new Error('缺少 sessionId');
          reply(true, sm.subscribe(sub, frame.sessionId, frame.payload?.afterSeq));
          return;
        }
        if (frame.action === 'session.unsubscribe') {
          sm.unsubscribe(sub, frame.sessionId);
          reply(true, true);
          return;
        }
        if (frame.action === 'voice.start') {
          const scopeKey = String(frame.payload?.scopeKey || frame.sessionId || '');
          const runId = typeof frame.payload?.runId === 'string' ? frame.payload.runId : undefined;
          reply(true, voice ? voice.start(sub, scopeKey, runId) : false);
          return;
        }
        if (frame.action === 'voice.stop') {
          const scopeKey = typeof frame.payload?.scopeKey === 'string' ? frame.payload.scopeKey : frame.sessionId;
          const runId = typeof frame.payload?.runId === 'string' ? frame.payload.runId : undefined;
          reply(true, voice ? voice.stop(sub, scopeKey, runId) : false);
          return;
        }
        if (frame.action === 'voice.cancel') {
          const scopeKey = typeof frame.payload?.scopeKey === 'string' ? frame.payload.scopeKey : frame.sessionId;
          const runId = typeof frame.payload?.runId === 'string' ? frame.payload.runId : undefined;
          reply(true, voice ? voice.cancel(sub, scopeKey, runId) : false);
          return;
        }
        const data = await sm.dispatch(frame.action, frame.sessionId, frame.payload);
        reply(true, data);
      } catch (e: any) {
        reply(false, undefined, e?.message || String(e));
      }
    });

    ws.on('close', () => {
      voice?.onSubscriberClose(sub);
      sm.globalSubscribers.delete(sub);
      sm.unsubscribe(sub);
    });
    ws.on('error', () => { /* close 会跟着触发 */ });
  });
}
