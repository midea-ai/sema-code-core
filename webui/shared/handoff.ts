/**
 * 会话交接（/handoff）纯逻辑：阈值判定、命令解析、提示词构建、结果提取。
 * 服务端与前端共用，与 VS Code 插件保持一致。
 */

/** 内置斜杠命令名（不含 /） */
export const HANDOFF_COMMAND = 'handoff';
/** 工作区内交接文档存放目录（相对工作区根） */
export const HANDOFF_DIR = '.sema/handoffs';
/** 触发主动建议条的上下文占用阈值（百分比） */
export const HANDOFF_USAGE_PERCENT_THRESHOLD = 50;

export interface HandoffRequest {
  /** 用户在 /handoff 后补充的聚焦说明（可为空串） */
  focus: string;
}

export interface HandoffResult {
  /** 自动填入新会话并发送的首条用户输入（已包含 @.sema/handoffs/... 引用） */
  prompt: string;
  /** 交接文档相对路径（如 .sema/handoffs/20261217-174005-xxx.md） */
  docPath?: string;
}

/** 是否达到“上下文占用 >= 50%”的主动提示条件 */
export function shouldSuggestHandoff(tokenInfo?: { useTokens: number; maxTokens: number } | null): boolean {
  if (!tokenInfo || tokenInfo.maxTokens <= 0) return false;
  const percentage = (tokenInfo.useTokens / tokenInfo.maxTokens) * 100;
  return percentage >= HANDOFF_USAGE_PERCENT_THRESHOLD;
}

/** 解析输入是否为 /handoff 命令；不是则返回 null */
export function parseHandoffCommand(text: string): HandoffRequest | null {
  const m = text.trim().match(/^\/handoff(?:\s+([\s\S]*))?$/);
  if (!m) return null;
  return { focus: (m[1] ?? '').trim() };
}

/** 格式化交接文档时间前缀：YYYYMMDD-HHmmss（精确到秒，避免同一分钟内重名） */
export function formatHandoffTimestamp(d: Date = new Date()): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  return (
    `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-` +
    `${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`
  );
}

/** 交接提示词语言：中文界面用 zh，其余界面语言一律 en */
export type HandoffPromptLang = 'zh' | 'en';

export function handoffFallbackPrompt(lang: HandoffPromptLang = 'zh'): string {
  return lang === 'zh'
    ? '请阅读上述交接文档，基于当前进展继续完成其中的下一步行动计划。'
    : 'Please read the handoff document above and continue with the next action items based on current progress.';
}

/**
 * 构建发给模型的 /handoff 执行指令。
 * 刻意保持简短：只约束程序依赖的两点（文档路径、```handoff 提取标记），文档内容如何组织交给模型自行判断。
 * 仅时间戳与 focus 为动态内容；按界面语言提供中 / 英两版，文档本身跟随对话语言。
 */
export function buildHandoffInstruction(
  focus: string,
  lang: HandoffPromptLang = 'zh',
  now: Date = new Date(),
): string {
  const docPath = `${HANDOFF_DIR}/${formatHandoffTimestamp(now)}-<slug>.md`;

  if (lang === 'zh') {
    const focusLine = focus ? `这次交接重点关注：${focus}\n` : '';
    return `当前会话上下文太长了，我要开启新会话继续。请把后续工作需要的关键信息整理成交接文档，写入 \`${docPath}\`（slug 用简短的小写英文 kebab-case），文档使用当前对话的语言。
${focusLine}只写交接文档，不要改动其他代码。
最后用如下格式给我一段可以直接发到新会话的开场提示词：
\`\`\`handoff
@${docPath} <开场提示词>
\`\`\``;
  }

  const focusLine = focus ? `Focus for this handoff: ${focus}\n` : '';
  return `This session's context is getting long, so I'm starting a new one. Please capture the key information needed to continue the work into a handoff document at \`${docPath}\` (slug: short lowercase English kebab-case), written in the language of this conversation.
${focusLine}Only write the handoff document; don't modify other code.
Finally, give me an opening prompt for the new session in this format:
\`\`\`handoff
@${docPath} <opening prompt>
\`\`\``;
}

const HANDOFF_DOC_PATH_RE = /\.sema\/handoffs\/[^\s"'`<>()[\]]+?\.md/g;

/** 规范化交接文档路径为相对路径 .sema/handoffs/xxx.md */
export function normalizeHandoffDocPath(rawPath: string): string | undefined {
  const normalized = rawPath.replace(/\\/g, '/');
  const m = normalized.match(/\.sema\/handoffs\/[^\s"'`<>()[\]]+?\.md/);
  return m ? m[0] : undefined;
}

/**
 * 从 /handoff 轮的回复文本（及本轮写入的交接文档路径兜底）提取新会话首条输入。
 */
export function extractHandoffResult(
  assistantText: string,
  fallbackInstruction: string,
  writtenDocPath?: string,
): HandoffResult | null {
  const text = assistantText || '';

  // 1. 优先匹配最后一个 handoff 代码块（兼容 ````handoff / ~~~handoff 等更长或波浪线围栏）
  const handoffBlocks = [...text.matchAll(/(`{3,}|~{3,})handoff[^\n`]*\r?\n([\s\S]*?)\1/gi)];
  for (let i = handoffBlocks.length - 1; i >= 0; i--) {
    const raw = handoffBlocks[i][2].trim();
    if (raw) {
      const inlinePath = normalizeHandoffDocPath(raw);
      // 模型漏写文档引用但本轮确实写了交接文档时，补上 @路径，保证新会话能读到文档
      const prompt = !inlinePath && writtenDocPath ? `@${writtenDocPath} ${raw}` : raw;
      return { prompt, docPath: inlinePath ?? writtenDocPath };
    }
  }

  // 2. 次选：匹配包含 @.sema/handoffs/...md 的任意代码块
  const anyBlocks = [...text.matchAll(/```[^\n`]*\r?\n([\s\S]*?)```/g)];
  for (let i = anyBlocks.length - 1; i >= 0; i--) {
    const prompt = anyBlocks[i][1].trim();
    if (prompt && /@"?\.sema\/handoffs\/[^\s"'`<>()[\]]+?\.md"?/.test(prompt)) {
      const docPath = normalizeHandoffDocPath(prompt) ?? writtenDocPath;
      return { prompt, docPath };
    }
  }

  // 3. 兜底：若已找到交接文档路径（来自本轮 WriteFile 或回复文本），拼装默认续做指令
  const textMatches = text.match(HANDOFF_DOC_PATH_RE);
  const docPath = writtenDocPath ?? (textMatches ? textMatches[textMatches.length - 1] : undefined);
  if (docPath) {
    return {
      prompt: `@${docPath} ${fallbackInstruction}`,
      docPath,
    };
  }

  return null;
}
