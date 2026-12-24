import { useEffect, useRef } from 'react';
import { wsClient } from '../../api/ws';
import { SERVER_EVENTS } from '../../../../shared/protocol';

/** 波纹柱的水平步长与尺寸（CSS px） */
const BAR_STEP = 4;
const BAR_WIDTH = 1.5;
const BAR_MIN_HEIGHT = 1.5;
const BAR_MAX_HEIGHT = 20;
/** 每根柱子代表的时间片（毫秒），决定整排波纹的恒定左移速度（BAR_STEP / STEP_MS = 40 px/s） */
const STEP_MS = 100;
/** 短暂 IPC 抖动内延续衰减后的音量，避免说话时波形出现断层 */
const SAMPLE_HOLD_MS = 180;
/** 单帧最大步进时长，防止切后台回来一次性堆积过多柱子 */
const MAX_FRAME_DT_MS = 200;

interface LevelBucket {
  peak: number;
  count: number;
  lastValue: number;
  lastAt: number;
}

/** 追加一根两端圆角的柱子路径（由调用方统一 fill） */
function addRoundedBar(ctx: CanvasRenderingContext2D, x: number, y: number, barHeight: number): void {
  const r = Math.min(BAR_WIDTH / 2, barHeight / 2);
  const right = x + BAR_WIDTH;
  const bottom = y + barHeight;
  ctx.moveTo(x + r, y);
  ctx.lineTo(right - r, y);
  ctx.quadraticCurveTo(right, y, right, y + r);
  ctx.lineTo(right, bottom - r);
  ctx.quadraticCurveTo(right, bottom, right - r, bottom);
  ctx.lineTo(x + r, bottom);
  ctx.quadraticCurveTo(x, bottom, x, bottom - r);
  ctx.lineTo(x, y + r);
  ctx.quadraticCurveTo(x, y, x + r, y);
  ctx.closePath();
}

/**
 * 语音输入中的声波：按固定时间片在最右侧生成一根高度锁定的细条，
 * 整排细条以恒定速度做连续亚像素向左平移，静音时退化为圆点队列。
 */
export function VoiceWaveform({ scopeKey, runId }: { scopeKey: string; runId: string | null }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const bucketRef = useRef<LevelBucket>({
    peak: 0,
    count: 0,
    lastValue: 0,
    lastAt: 0,
  });

  useEffect(() => {
    const off = wsClient.onFrame((frame) => {
      if ('sessionId' in frame && frame.sessionId) return;
      if (frame.event !== SERVER_EVENTS.voiceLevel) return;
      const d = frame.data as { scopeKey?: string; runId?: string; value?: number } | undefined;
      if (!d || typeof d.value !== 'number') return;
      if (d.scopeKey && d.scopeKey !== scopeKey) return;
      if (runId && d.runId && d.runId !== runId) return;
      const value = Math.max(0, Math.min(1, d.value));
      const bucket = bucketRef.current;
      if (value > bucket.peak) bucket.peak = value;
      bucket.count += 1;
      bucket.lastValue = value;
      bucket.lastAt = performance.now();
    });
    return () => { off(); };
  }, [scopeKey, runId]);

  useEffect(() => {
    const canvas = canvasRef.current;
    const ctx = canvas?.getContext('2d');
    if (!canvas || !ctx) return;

    let width = 0;
    let height = 0;
    let fillColor = getComputedStyle(canvas).color;

    /** 已定格的柱子高度列表（0~1），末尾为最新柱子（位于最右侧） */
    const bars: number[] = [];
    let offsetPx = 0;
    let envelope = 0;
    let lastFrameTime = 0;

    const maxVisibleBars = () => Math.ceil(width / BAR_STEP) + 3;

    const ensureBarsFilled = () => {
      if (width <= 0) return;
      const needed = maxVisibleBars();
      while (bars.length < needed) {
        bars.unshift(0);
      }
    };

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      width = rect.width;
      height = rect.height;
      const dpr = window.devicePixelRatio || 1;
      canvas.width = Math.max(1, Math.round(width * dpr));
      canvas.height = Math.max(1, Math.round(height * dpr));
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      fillColor = getComputedStyle(canvas).color;
      ensureBarsFilled();
    };
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);

    /** 消费当前时间片内累计的音量样本，生成一根高度固定的新柱子 */
    const pushNextBar = (now: number) => {
      const bucket = bucketRef.current;
      let raw = 0;
      if (bucket.count > 0) {
        raw = bucket.peak;
        bucket.peak = 0;
        bucket.count = 0;
      } else if (bucket.lastAt > 0 && now - bucket.lastAt < SAMPLE_HOLD_MS) {
        raw = bucket.lastValue * 0.7;
      }

      // 过滤极微弱杂音，并对有效人声做增益抬升，拉大静音圆点与发声波峰的长度对比
      const shaped = raw < 0.04 ? 0 : Math.min(1, Math.pow(raw, 0.8) * 1.35);
      // 极快起音保证峰值不被吞掉，适度回落保持收尾自然
      const alpha = shaped > envelope ? 0.9 : 0.45;
      envelope += (shaped - envelope) * alpha;
      if (envelope < 0.02) envelope = 0;

      bars.push(envelope);
      const limit = maxVisibleBars() + 4;
      if (bars.length > limit) {
        bars.splice(0, bars.length - limit);
      }
    };

    const pxPerMs = BAR_STEP / STEP_MS;
    let raf = 0;
    const draw = (now: number) => {
      raf = requestAnimationFrame(draw);
      if (width < BAR_WIDTH || height <= 0) return;

      if (lastFrameTime === 0) {
        lastFrameTime = now;
      }
      const dt = Math.min(Math.max(0, now - lastFrameTime), MAX_FRAME_DT_MS);
      lastFrameTime = now;

      offsetPx += dt * pxPerMs;
      while (offsetPx >= BAR_STEP) {
        offsetPx -= BAR_STEP;
        pushNextBar(now);
      }

      const midY = height / 2;
      ctx.clearRect(0, 0, width, height);
      ctx.fillStyle = fillColor;
      ctx.beginPath();

      // 最新柱子从画布右边缘 (x = width - offsetPx) 连续向左滑入，整排柱子严格等距整体平移
      for (let i = bars.length - 1, idxFromRight = 0; i >= 0; i--, idxFromRight++) {
        const x = width - offsetPx - idxFromRight * BAR_STEP;
        if (x + BAR_WIDTH < 0) break;
        if (x > width) continue;
        const level = bars[i];
        const barHeight = BAR_MIN_HEIGHT + level * (BAR_MAX_HEIGHT - BAR_MIN_HEIGHT);
        addRoundedBar(ctx, x, midY - barHeight / 2, barHeight);
      }

      ctx.fill();
    };
    raf = requestAnimationFrame(draw);
    return () => {
      cancelAnimationFrame(raf);
      observer.disconnect();
    };
  }, []);

  return (
    <div className="flex-1 min-w-0 h-6 flex items-center text-muted/80" aria-hidden="true">
      <canvas ref={canvasRef} className="w-full h-full block" />
    </div>
  );
}
