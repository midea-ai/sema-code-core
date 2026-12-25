import { Info, X } from 'lucide-react';
import type { Usage } from '../../../../shared/types';
import { t } from '../../i18n';

interface ContextHandoffBannerProps {
  usage: Usage;
  onHandoff: () => void;
  onNewSession: () => void;
  onCompact: () => void;
  onDismiss: () => void;
}

function formatCompactTokens(tokens: number): string {
  if (tokens >= 1_000_000) {
    return `${(tokens / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (tokens >= 1_000) {
    return `${Math.round(tokens / 1_000)}K`;
  }
  return String(tokens);
}

/**
 * 项目会话上下文首次达到 50% 且本轮正常产出结论后，紧贴输入框上方展示的一次性建议条。
 * 提供「新建会话」「压缩会话」「交接会话」「关闭」操作，不遮挡对话正文。
 */
export function ContextHandoffBanner({
  usage,
  onHandoff,
  onNewSession,
  onCompact,
  onDismiss,
}: ContextHandoffBannerProps) {
  const percentage = usage.maxTokens > 0
    ? Math.min(Math.round((usage.useTokens / usage.maxTokens) * 100), 100)
    : 0;

  return (
    <div className="px-3 py-2 flex flex-col gap-2 text-xs" role="status">
      <div className="flex items-start gap-2">
        <Info size={14} className="shrink-0 mt-0.5 text-warn" aria-hidden="true" />
        <span className="flex-1 min-w-0 leading-relaxed text-fg">
          {t('chat.handoff.bannerText', {
            percent: `${percentage}%`,
            used: formatCompactTokens(usage.useTokens),
            max: formatCompactTokens(usage.maxTokens),
          })}
        </span>
        <button
          type="button"
          className="h-5 w-5 shrink-0 inline-flex items-center justify-center rounded text-muted hover:text-fg hover:bg-black/[0.06] transition-colors"
          title={t('common.close')}
          aria-label={t('common.close')}
          onClick={onDismiss}
        >
          <X size={13} />
        </button>
      </div>
      <div className="flex items-center justify-end gap-1.5">
        <button
          type="button"
          className="h-6 px-2.5 rounded-md text-xs border border-border bg-white text-fg hover:bg-black/[0.04] transition-colors"
          onClick={onNewSession}
        >
          {t('chat.handoff.actionNewSession')}
        </button>
        <button
          type="button"
          className="h-6 px-2.5 rounded-md text-xs border border-border bg-white text-fg hover:bg-black/[0.04] transition-colors"
          onClick={onCompact}
        >
          {t('chat.handoff.actionCompact')}
        </button>
        <button
          type="button"
          className="h-6 px-2.5 rounded-md text-xs bg-primary text-white hover:bg-black transition-colors"
          onClick={onHandoff}
        >
          {t('chat.handoff.actionHandoff')}
        </button>
      </div>
    </div>
  );
}
