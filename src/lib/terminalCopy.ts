import type { TerminalMessage } from "@/types/serial";

/**
 * 终端数据区复制：直接从 messages 数组生成文本，不依赖 DOM。
 *
 * 背景：终端使用虚拟滚动，DOM 中只存在可视区 + overscan 的行，
 * window.getSelection().toString() 只能拿到已渲染的行，长选区会被截断。
 * 这里按行序号从内存数据重建文本，格式与 MessageRow 的屏幕显示保持一致。
 */

export interface CopyFormatOptions {
  /** 是否显示时间戳（同时控制 [TX]/[RX]/[SYS] 标记，与 MessageRow 一致） */
  showTimestamp: boolean;
  /** 是否显示端口标签 [P1]/[P2] */
  showPort: boolean;
  /** 渲染消息正文（HEX / 文本），与屏幕显示使用同一函数 */
  renderContent: (msg: TerminalMessage) => string;
  /** 时间戳格式化，与屏幕显示使用同一函数 */
  formatTimestamp: (ts: number) => string;
}

/** 单条消息 → 一行文本（与 MessageRow 渲染出的可见文本逐字一致） */
export function formatMessageLine(msg: TerminalMessage, opts: CopyFormatOptions): string {
  let prefix = "";
  if (opts.showTimestamp) prefix += `[${opts.formatTimestamp(msg.timestamp)}] `;
  if (opts.showPort && msg.port_label) prefix += `[${msg.port_label}] `;
  if (opts.showTimestamp) prefix += `[${msg.type}] `;
  return prefix + opts.renderContent(msg);
}

/** 生成 [start, end]（闭区间）内所有消息的文本，越界自动裁剪 */
export function formatMessageRange(
  messages: TerminalMessage[],
  start: number,
  end: number,
  opts: CopyFormatOptions,
): string {
  if (messages.length === 0) return "";
  const s = Math.max(0, Math.min(start, end));
  const e = Math.min(messages.length - 1, Math.max(start, end));
  const lines: string[] = [];
  for (let i = s; i <= e; i++) lines.push(formatMessageLine(messages[i], opts));
  return lines.join("\n");
}

/** 全选复制：全部消息 */
export function formatAllMessages(messages: TerminalMessage[], opts: CopyFormatOptions): string {
  return formatMessageRange(messages, 0, messages.length - 1, opts);
}

export interface RowSelection {
  /** 选区起点所在行（按文档顺序靠前的一端） */
  startIndex: number;
  /** 选区终点所在行 */
  endIndex: number;
  /** 起点行中被选中的部分（从选区起点到该行末尾），取自 DOM */
  startText: string;
  /** 终点行中被选中的部分（从该行开头到选区终点），取自 DOM */
  endText: string;
}

/**
 * 跨行选区复制：首尾两行取 DOM 中实际选中的部分，中间行从 messages 生成。
 * 起止为同一行时返回 null，由调用方走浏览器默认复制。
 */
export function buildSelectionCopyText(
  messages: TerminalMessage[],
  sel: RowSelection,
  opts: CopyFormatOptions,
): string | null {
  let { startIndex, endIndex, startText, endText } = sel;
  if (startIndex === endIndex) return null;
  if (startIndex > endIndex) {
    // 防御：调用方未按文档顺序归一化时交换
    [startIndex, endIndex] = [endIndex, startIndex];
    [startText, endText] = [endText, startText];
  }
  const parts: string[] = [startText];
  if (endIndex - startIndex > 1) {
    parts.push(formatMessageRange(messages, startIndex + 1, endIndex - 1, opts));
  }
  parts.push(endText);
  return parts.join("\n");
}

/** 超过该大小的复制给出提示（建议改用导出日志），避免粘贴到编辑器时卡顿 */
export const COPY_WARN_CHARS = 10 * 1024 * 1024;
