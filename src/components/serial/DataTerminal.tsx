import { useState, useRef, useEffect, useLayoutEffect, useCallback, useMemo } from "react";
import { Send, Trash2, Columns2, Rows2, FileUp, X, Download, Square, Clock, FileDiff, Search, ChevronUp, ChevronDown } from "lucide-react";
import { useVirtualizer, defaultRangeExtractor, type Range as VirtualRange } from "@tanstack/react-virtual";
import { useTranslation } from "react-i18next";
import { listen } from "@tauri-apps/api/event";
import { useTerminalStore, setAutoSaveNotifier } from "@/stores/terminalStore";
import { useSerialStore } from "@/stores/serialStore";
import { useSettingsStore } from "@/stores/settingsStore";
import { useCommandHistoryStore } from "@/stores/commandHistoryStore";
import { useSerialCommands } from "@/hooks/useSerialCommands";
import { useNotify } from "@/hooks/useNotify";
import { useShortcutAction } from "@/hooks/useShortcuts";
import { useAtAutocomplete } from "@/hooks/useAtAutocomplete";
import { cn } from "@/lib/utils";
import { formatMessagesToText, generateLogFilename, saveLogToPath, getDefaultLogsDir } from "@/lib/logExport";
import { formatAllMessages, buildSelectionCopyText, type CopyFormatOptions } from "@/lib/terminalCopy";
import { TerminalContextMenu, type TerminalMenuItem } from "./TerminalContextMenu";
import { AtAutocompletePanel } from "./AtAutocompletePanel";
import { SaveCommandDialog } from "./SaveCommandDialog";
import { DiffDialog } from "./DiffDialog";
import { useCommandLibrary } from "@/stores/commandLibraryStore";
import { HighlightedText } from "./HighlightedText";
import { useHighlightStore } from "@/stores/highlightStore";
import type { TerminalMessage, PortLabel, FileSendProgressPayload } from "@/types/serial";
import type { HighlightRule } from "@/types/terminal";

type DisplayFormat = "text" | "hex";
type LineFeed = "none" | "lf" | "cr" | "crlf";
type TerminalMode = "merged" | "split"; // 合并显示 / 左右分栏
type SendTarget = "P1" | "P2" | "ALL"; // 发送目标

const LINE_FEED_MAP: Record<LineFeed, string> = {
  none: "",
  lf: "\n",
  cr: "\r",
  crlf: "\r\n",
};

// localStorage 键
const STORAGE_KEY_DUAL_TERMINAL = "serial_dual_terminal_enabled";
const STORAGE_KEY_MODE = "serial_terminal_mode";
const STORAGE_KEY_TARGET = "serial_terminal_target";

function getStoredDualTerminal(): boolean {
  const stored = localStorage.getItem(STORAGE_KEY_DUAL_TERMINAL);
  return stored === "true"; // 默认 false（单终端）
}

function getStoredMode(): TerminalMode {
  return (localStorage.getItem(STORAGE_KEY_MODE) as TerminalMode) || "merged";
}

function getStoredTarget(): SendTarget {
  const stored = localStorage.getItem(STORAGE_KEY_TARGET) as SendTarget;
  // 如果有存储值直接返回（用户上次选择）
  if (stored) return stored;

  // 无存储值时智能选择：优先 P1，P1 未连接则 P2
  const { connectionStatus } = useSerialStore.getState();
  if (connectionStatus.p1_connected) return "P1";
  if (connectionStatus.p2_connected) return "P2";
  return "P1"; // 都未连接时默认 P1
}

function formatTimestamp(ts: number): string {
  const d = new Date(ts);
  const h = String(d.getHours()).padStart(2, "0");
  const m = String(d.getMinutes()).padStart(2, "0");
  const s = String(d.getSeconds()).padStart(2, "0");
  const ms = String(d.getMilliseconds()).padStart(3, "0");
  return `${h}:${m}:${s}.${ms}`;
}

function toHex(data: Uint8Array): string {
  return Array.from(data)
    .map((b) => b.toString(16).padStart(2, "0").toUpperCase())
    .join(" ");
}

/**
 * 智能文本渲染：混合显示可打印和不可打印字符
 * - 可打印 ASCII (32-126): 直接显示
 * - 换行符 (0x0A, 0x0D): 保留
 * - 其他不可打印字符: 显示为 \xHH 格式
 * - UTF-8 多字节序列: 尝试解码，失败则逐字节显示
 */
function renderTextSmart(data: Uint8Array): string {
  const result: string[] = [];
  let i = 0;

  while (i < data.length) {
    const byte = data[i];

    // 换行符：保留
    if (byte === 0x0A || byte === 0x0D) {
      result.push(String.fromCharCode(byte));
      i++;
      continue;
    }

    // 可打印 ASCII (32-126，包括空格)
    if (byte >= 32 && byte <= 126) {
      result.push(String.fromCharCode(byte));
      i++;
      continue;
    }

    // UTF-8 多字节序列检测
    let utf8Length = 0;
    if ((byte & 0xE0) === 0xC0) utf8Length = 2;       // 110xxxxx
    else if ((byte & 0xF0) === 0xE0) utf8Length = 3;  // 1110xxxx
    else if ((byte & 0xF8) === 0xF0) utf8Length = 4;  // 11110xxx

    // 尝试解码 UTF-8 多字节字符
    if (utf8Length > 0 && i + utf8Length <= data.length) {
      try {
        const utf8Bytes = data.slice(i, i + utf8Length);
        const decoded = new TextDecoder('utf-8', { fatal: true }).decode(utf8Bytes);
        // 验证解码成功且不是控制字符
        if (decoded.length > 0 && decoded.charCodeAt(0) >= 32) {
          result.push(decoded);
          i += utf8Length;
          continue;
        }
      } catch {
        // UTF-8 解码失败，按单字节处理
      }
    }

    // 不可打印字符：显示为 \xHH
    result.push(`\\x${byte.toString(16).padStart(2, '0').toUpperCase()}`);
    i++;
  }

  return result.join('');
}

function renderContent(msg: TerminalMessage, format: DisplayFormat): string {
  if (format === "hex") {
    return toHex(msg.data);
  }
  // text 模式：优先用后端解码的文本，失败则用智能混合显示
  return msg.text ?? renderTextSmart(msg.data);
}

/** 找到节点所属的虚拟行容器（带 data-index），且必须位于 root 内 */
function findRowElement(node: Node, root: HTMLElement): HTMLElement | null {
  const el = node.nodeType === Node.ELEMENT_NODE ? (node as Element) : node.parentElement;
  const row = el?.closest<HTMLElement>("[data-index]") ?? null;
  return row && root.contains(row) ? row : null;
}

/** 端口标签颜色：P1 蓝色，P2 绿色 */
function portLabelClass(port: PortLabel): string {
  return port === "P1" ? "text-blue-500" : "text-emerald-500";
}

/** 格式化字节数为可读文本
 * 格式：25.7 MB (26,958,848 B)
 */
function formatBytes(n: number): string {
  if (n === 0) return '0 B';

  // 小于 1KB，只显示字节数
  if (n < 1024) return `${n} B`;

  const k = 1024;
  const sizes = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(n) / Math.log(k));
  const value = (n / Math.pow(k, i)).toFixed(1);

  // 格式化字节数为带千分位的字符串
  const formattedBytes = n.toLocaleString('en-US');

  return `${value} ${sizes[i]} (${formattedBytes} B)`;
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** 搜索命中高亮：将 content 中匹配 query 的片段包裹为 <mark>，大小写不敏感 */
function renderSearchHighlight(content: string, query: string, baseClass: string) {
  if (!query) return <span className={baseClass}>{content}</span>;
  const lower = content.toLowerCase();
  const q = query.toLowerCase();
  const parts: React.ReactNode[] = [];
  let i = 0;
  let k = 0;
  while (i < content.length) {
    const idx = lower.indexOf(q, i);
    if (idx === -1) { parts.push(content.slice(i)); break; }
    if (idx > i) parts.push(content.slice(i, idx));
    parts.push(
      <mark key={k++} className="bg-yellow-400/70 text-black rounded-sm">{content.slice(idx, idx + query.length)}</mark>
    );
    i = idx + query.length;
  }
  return <span className={baseClass}>{parts}</span>;
}

/** 单条消息渲染 */
function MessageRow({
  msg,
  format,
  showPort,
  highlightRules,
  showTimestamp,
  searchQuery = "",
  isActiveMatch = false,
}: {
  msg: TerminalMessage;
  format: DisplayFormat;
  showPort: boolean;
  highlightRules: HighlightRule[];
  showTimestamp: boolean;
  searchQuery?: string;
  isActiveMatch?: boolean;
}) {
  const contentClass = msg.type === "TX" ? "terminal-sent" : "terminal-text";
  const content = renderContent(msg, format);
  // 时间戳颜色跟随消息类型
  const timestampClass = msg.type === "TX" ? "terminal-sent" : msg.type === "SYS" ? "text-warning" : "terminal-text";

  return (
    <div className={isActiveMatch ? "whitespace-pre-wrap break-all bg-primary/15 rounded-sm" : "whitespace-pre-wrap break-all"}>
      {showTimestamp && (
        <>
          <span className={timestampClass}>[{formatTimestamp(msg.timestamp)}]</span>{" "}
        </>
      )}
      {showPort && msg.port_label && (
        <>
          <span className={portLabelClass(msg.port_label)}>[{msg.port_label}]</span>{" "}
        </>
      )}
      {showTimestamp && (
        <>
          <span
            className={
              msg.type === "TX"
                ? "terminal-sent"
                : msg.type === "SYS"
                ? "text-warning"
                : "terminal-text"
            }
          >
            [{msg.type}]
          </span>{" "}
        </>
      )}
      {searchQuery ? (
        renderSearchHighlight(content, searchQuery, contentClass)
      ) : highlightRules.length > 0 ? (
        <HighlightedText text={content} rules={highlightRules} className={contentClass} />
      ) : (
        <span className={contentClass}>{content}</span>
      )}
    </div>
  );
}

/**
 * 虚拟滚动终端视图（合并/分栏各端口复用）
 *
 * 用 @tanstack/react-virtual 动态测量每行高度，只渲染可视区域附近的行。
 * 支持数万条消息不卡顿，满足 24 小时挂测场景。
 * autoScroll 开启时，新消息到达自动滚动到底部。
 */
function VirtualTerminalView({
  messages,
  format,
  showPort,
  autoScroll,
  style,
  onContextMenu,
  showTimestamp,
  searchQuery = "",
  activeMatchId,
  scrollToken,
}: {
  messages: TerminalMessage[];
  format: DisplayFormat;
  showPort: boolean;
  autoScroll: boolean;
  style?: React.CSSProperties;
  /** copyText：右键时已计算好的完整复制文本（无选区时为 null） */
  onContextMenu?: (e: React.MouseEvent, copyText: string | null) => void;
  showTimestamp: boolean;
  searchQuery?: string;
  activeMatchId?: string;
  scrollToken?: number;
}) {
  const parentRef = useRef<HTMLDivElement>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [isTestEnv, setIsTestEnv] = useState(false);
  const highlightRules = useHighlightStore((s) => s.rules);

  // 检测测试环境：容器高度为 0 时回退到完整渲染
  useEffect(() => {
    if (parentRef.current) {
      const height = parentRef.current.getBoundingClientRect().height;
      setIsTestEnv(height === 0);
    }
  }, []);

  // ---- 复制相关状态（用 ref 保持回调稳定，避免每条新消息都重建回调） ----
  const messagesRef = useRef(messages);
  messagesRef.current = messages;
  const copyOpts: CopyFormatOptions = {
    showTimestamp,
    showPort,
    renderContent: (m) => renderContent(m, format),
    formatTimestamp,
  };
  const copyOptsRef = useRef(copyOpts);
  copyOptsRef.current = copyOpts;
  /** Ctrl+A 全选状态：复制时直接输出全部消息 */
  const allSelectedRef = useRef(false);
  /** 拖选起点行：始终保持渲染，防止滚出可视区后被卸载导致选区断开 */
  const anchorIndexRef = useRef<number | null>(null);

  const rangeExtractor = useCallback((range: VirtualRange) => {
    const base = defaultRangeExtractor(range);
    const anchor = anchorIndexRef.current;
    if (anchor === null || anchor >= range.count || base.includes(anchor)) return base;
    return [...base, anchor].sort((a, b) => a - b);
  }, []);

  const virtualizer = useVirtualizer({
    count: messages.length,
    getScrollElement: () => parentRef.current,
    estimateSize: () => 20, // 行高估算值，实际高度由 measureElement 动态测量
    overscan: 20, // 预渲染可视区外的行数，减少快速滚动时的空白
    getItemKey: (index) => messages[index].id,
    rangeExtractor,
  });

  // 搜索：滚动到当前命中行（scrollToken 变化触发，避免重复滚动）
  useEffect(() => {
    if (!activeMatchId) return;
    const idx = messages.findIndex((m) => m.id === activeMatchId);
    if (idx < 0) return;
    if (isTestEnv) {
      // 测试环境无虚拟滚动，跳过
      return;
    }
    virtualizer.scrollToIndex(idx, { align: "center" });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [scrollToken, activeMatchId]);

  // 最后一条消息的字节数：RX 融合模式下增量追加会让最后一条 data 变长而条数不变，
  // 单靠 messages.length 无法触发自动滚动。以此作为额外依赖，覆盖"边收边长"场景。
  const lastMsgBytes = messages.length > 0 ? messages[messages.length - 1].data.length : 0;

  // 自动滚动到底部：消息新增或最后一条内容增长，且开启自动滚动时触发
  useEffect(() => {
    if (isTestEnv) {
      // 测试环境用传统方式滚动
      if (autoScroll && scrollRef.current) {
        scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
      }
    } else {
      // 生产环境用虚拟滚动
      if (autoScroll && messages.length > 0) {
        virtualizer.scrollToIndex(messages.length - 1, { align: "start" });
      }
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [messages.length, lastMsgBytes, autoScroll, isTestEnv]);

  const items = virtualizer.getVirtualItems();

  // Ctrl/Cmd+A：将全选范围限制在当前终端输出区，避免选中整个页面
  const handleSelectAll = useCallback((e: React.KeyboardEvent<HTMLDivElement>) => {
    if ((e.ctrlKey || e.metaKey) && (e.key === "a" || e.key === "A")) {
      e.preventDefault();
      e.stopPropagation(); // 阻止事件冒泡到 window，避免触发全局快捷键
      const el = parentRef.current;
      const selection = window.getSelection();
      if (!el || !selection) return;
      const range = document.createRange();
      range.selectNodeContents(el);
      selection.removeAllRanges();
      selection.addRange(range);
      // DOM 里只有可视区附近的行，标记全选状态，复制时从 messages 生成全部文本
      allSelectedRef.current = true;
      anchorIndexRef.current = null;
    }
  }, []);

  // 选区被清除或移出终端区时，退出全选状态
  useEffect(() => {
    const onSelectionChange = () => {
      if (!allSelectedRef.current) return;
      const el = parentRef.current;
      const sel = window.getSelection();
      if (!el || !sel || sel.isCollapsed || !sel.anchorNode || !el.contains(sel.anchorNode)) {
        allSelectedRef.current = false;
      }
    };
    document.addEventListener("selectionchange", onSelectionChange);
    return () => document.removeEventListener("selectionchange", onSelectionChange);
  }, []);

  // 左键按下：退出全选，记录拖选起点行（右键不影响已有选区）
  const handleMouseDown = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    allSelectedRef.current = false;
    const el = parentRef.current;
    const row = el ? findRowElement(e.target as Node, el) : null;
    anchorIndexRef.current = row ? Number(row.dataset.index) : null;
  }, []);

  /**
   * 计算要复制的完整文本；返回 null 表示交给浏览器默认复制（单行内选区 / 测试环境等）。
   * 首尾行取 DOM 中实际选中的部分，中间行从 messages 生成，不受虚拟滚动影响。
   */
  const getCopyText = useCallback((): string | null => {
    const el = parentRef.current;
    const msgs = messagesRef.current;
    const opts = copyOptsRef.current;
    if (!el || msgs.length === 0) return null;
    if (allSelectedRef.current) return formatAllMessages(msgs, opts);

    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    const startRow = findRowElement(range.startContainer, el);
    const endRow = findRowElement(range.endContainer, el);
    if (!startRow || !endRow) return null;

    const startIndex = Number(startRow.dataset.index);
    const endIndex = Number(endRow.dataset.index);
    if (!Number.isFinite(startIndex) || !Number.isFinite(endIndex) || startIndex === endIndex) return null;

    const head = document.createRange();
    head.setStart(range.startContainer, range.startOffset);
    head.setEnd(startRow, startRow.childNodes.length);
    const tail = document.createRange();
    tail.setStart(endRow, 0);
    tail.setEnd(range.endContainer, range.endOffset);

    return buildSelectionCopyText(
      msgs,
      { startIndex, endIndex, startText: head.toString(), endText: tail.toString() },
      opts,
    );
  }, []);

  // Ctrl+C / 系统复制：用完整文本覆盖浏览器默认结果
  const handleCopy = useCallback((e: React.ClipboardEvent<HTMLDivElement>) => {
    const text = getCopyText();
    if (text === null) return;
    e.preventDefault();
    e.clipboardData.setData("text/plain", text);
  }, [getCopyText]);

  // 右键：先计算完整复制文本交给上层菜单（菜单打开后选区可能变化，且 DOM 文本不完整）
  const handleContextMenu = useCallback((e: React.MouseEvent<HTMLDivElement>) => {
    if (!onContextMenu) return;
    let text = getCopyText();
    if (text === null) {
      // 单行内选区 / 测试环境：DOM 选区本身就是完整的
      const el = parentRef.current;
      const sel = window.getSelection();
      const str = sel?.toString() ?? "";
      if (el && sel && str && sel.anchorNode && el.contains(sel.anchorNode)) text = str;
    }
    onContextMenu(e, text);
  }, [onContextMenu, getCopyText]);

  return (
    <div
      ref={parentRef}
      tabIndex={0}
      className="flex-1 min-h-0 overflow-y-auto custom-scrollbar terminal-output py-3 font-mono text-xs outline-none"
      style={style}
      onContextMenu={handleContextMenu}
      onKeyDown={handleSelectAll}
      onMouseDown={handleMouseDown}
      onCopy={handleCopy}
    >
      {messages.length === 0 ? (
        <div className="text-muted-foreground/50 text-center mt-8">—</div>
      ) : isTestEnv ? (
        // 测试环境：完整渲染所有消息
        <div ref={scrollRef} className="px-3">
          {messages.map((msg) => (
            <MessageRow key={msg.id} msg={msg} format={format} showPort={showPort} highlightRules={highlightRules} showTimestamp={showTimestamp} searchQuery={searchQuery} isActiveMatch={!!searchQuery && msg.id === activeMatchId} />
          ))}
        </div>
      ) : (
        // 生产环境：虚拟滚动
        <div style={{ height: virtualizer.getTotalSize(), position: "relative", width: "100%" }}>
          {items.map((virtualItem) => (
            <div
              key={virtualItem.key}
              data-index={virtualItem.index}
              ref={virtualizer.measureElement}
              style={{
                position: "absolute",
                top: 0,
                left: 0,
                width: "100%",
                transform: `translateY(${virtualItem.start}px)`,
              }}
              className="px-3"
            >
              <MessageRow msg={messages[virtualItem.index]} format={format} showPort={showPort} highlightRules={highlightRules} showTimestamp={showTimestamp} searchQuery={searchQuery} isActiveMatch={!!searchQuery && messages[virtualItem.index].id === activeMatchId} />
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

const DataTerminal = () => {
  const { t } = useTranslation();
  const { messages, clearMessages, addMessage } = useTerminalStore();
  const { connectionStatus } = useSerialStore();
  const { terminalFontSize, terminalLineHeight, terminalMaxBytes, enterToSend } = useSettingsStore();
  const showTimestamp = useSettingsStore((s) => s.showTimestamp);
  const setShowTimestamp = useSettingsStore((s) => s.setShowTimestamp);
  const setMaxBytes = useTerminalStore((s) => s.setMaxBytes);
  const { writeSerialData, saveAttachment, deleteAttachment, sendAttachment, cancelFileSend } = useSerialCommands();
  const { success, error: notifyError } = useNotify();

  // 同步日志上限设置到 terminalStore（实时生效）
  useEffect(() => {
    setMaxBytes(terminalMaxBytes);
  }, [terminalMaxBytes, setMaxBytes]);

  // 注册日志自动保存通知回调（超限自动保存并清空时提示用户）
  useEffect(() => {
    setAutoSaveNotifier((result) => {
      if (result.success) {
        success(t("terminal.autoSaveSuccess"), { toast: true, log: true });
      } else {
        notifyError(t("terminal.autoSaveFailed"), { toast: true, log: true });
      }
    });
    return () => setAutoSaveNotifier(null);
  }, [success, notifyError, t]);

  // 终端显示样式（字号 + 行高），应用到所有消息区
  const terminalStyle = useMemo(
    () => ({ fontSize: `${terminalFontSize}px`, lineHeight: terminalLineHeight }),
    [terminalFontSize, terminalLineHeight]
  );

  const [format, setFormat] = useState<DisplayFormat>("text");
  const [lineFeed, setLineFeed] = useState<LineFeed>("crlf");
  const [input, setInput] = useState("");
  const [hexMode, setHexMode] = useState(false); // 十六进制输入模式

  // 终端搜索（Ctrl+F 仅作用于终端显示区，搜索终端内容）
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState("");
  const [matchPos, setMatchPos] = useState(0); // 当前命中序号（0 起）
  const [scrollToken, setScrollToken] = useState(0); // 触发滚动到命中
  const searchInputRef = useRef<HTMLInputElement>(null);

  // 历史命令记录：手动发送后记录，输入框内 ↑/↓ 调取
  const commandHistory = useCommandHistoryStore((s) => s.history);
  const pushCommandHistory = useCommandHistoryStore((s) => s.push);
  // 导航索引：-1 表示未在浏览历史（停留在用户当前草稿）；0 起为历史第 N 条
  const historyIndexRef = useRef(-1);
  // 进入历史浏览前暂存的用户草稿，退回底部时恢复
  const historyDraftRef = useRef("");

  // 历史命令列表面板（Ctrl+↑ 触发）
  const [historyListOpen, setHistoryListOpen] = useState(false);
  const [historyFilter, setHistoryFilter] = useState("");
  const [historyListIndex, setHistoryListIndex] = useState(0);
  const historySearchRef = useRef<HTMLInputElement>(null);
  const historyItemRefs = useRef<(HTMLButtonElement | null)[]>([]);

  // 过滤后的历史列表
  const filteredHistory = useMemo(() => {
    const q = historyFilter.trim().toLowerCase();
    if (!q) return commandHistory;
    return commandHistory.filter(cmd => cmd.toLowerCase().includes(q));
  }, [commandHistory, historyFilter]);

  // 选中一条历史命令：写入输入框并关闭面板
  const selectHistoryItem = useCallback((cmd: string) => {
    setInput(cmd);
    historyIndexRef.current = -1;
    setHistoryListOpen(false);
    setHistoryFilter("");
    setHistoryListIndex(0);
    requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.setSelectionRange(cmd.length, cmd.length);
    });
  }, []);

  // 历史列表打开时自动聚焦搜索框
  useEffect(() => {
    if (historyListOpen) {
      requestAnimationFrame(() => historySearchRef.current?.focus());
    }
  }, [historyListOpen]);

  // 选中项变化时自动滚动到可见区域
  useEffect(() => {
    if (historyListOpen && historyListIndex >= 0) {
      historyItemRefs.current[historyListIndex]?.scrollIntoView({ block: "nearest" });
    }
  }, [historyListOpen, historyListIndex]);

  // 文本转十六进制
  const textToHex = useCallback((text: string): string => {
    if (!text) return '';
    const bytes = new TextEncoder().encode(text);
    return Array.from(bytes)
      .map(b => b.toString(16).toUpperCase().padStart(2, '0'))
      .join(' ');
  }, []);

  // 十六进制转文本
  const hexToText = useCallback((hex: string): string => {
    if (!hex) return '';
    const hexStr = hex.replace(/\s+/g, '');
    // 如果不是有效的十六进制，返回原样
    if (!/^[0-9A-Fa-f]*$/.test(hexStr)) return hex;
    if (hexStr.length % 2 !== 0) return hex;

    const bytes: number[] = [];
    for (let i = 0; i < hexStr.length; i += 2) {
      bytes.push(parseInt(hexStr.substr(i, 2), 16));
    }
    try {
      return new TextDecoder('utf-8', { fatal: false }).decode(new Uint8Array(bytes));
    } catch {
      return hex;
    }
  }, []);

  // 切换到文本模式
  const switchToTextMode = useCallback(() => {
    if (!hexMode) return;
    setInput(prev => hexToText(prev));
    setHexMode(false);
  }, [hexMode, hexToText]);

  // 切换到十六进制模式
  const switchToHexMode = useCallback(() => {
    if (hexMode) return;
    setInput(prev => textToHex(prev));
    setHexMode(true);
  }, [hexMode, textToHex]);
  const [autoScroll, setAutoScroll] = useState(true);
  const [errorMsg, setErrorMsg] = useState("");
  const [dualTerminalEnabled, setDualTerminalEnabled] = useState<boolean>(getStoredDualTerminal);
  const [terminalMode, setTerminalMode] = useState<TerminalMode>(getStoredMode);
  const [sendTarget, setSendTarget] = useState<SendTarget>(getStoredTarget);

  // 文件发送相关
  // 待发文件：拖入即上传到磁盘缓存，只留引用（id/name/size），不再常驻内存字节
  const [pendingFile, setPendingFile] = useState<{ name: string; size: number; id: string } | null>(null);
  const [isDragging, setIsDragging] = useState(false);
  const [isSending, setIsSending] = useState(false);
  // 文件发送进度详情：字节量 + 速率 + 剩余时间（由 file_send_progress 事件驱动）
  const [sendStat, setSendStat] = useState<{
    sent: number;
    total: number;
    bps: number;      // 瞬时字节/秒
    etaSec: number;   // 剩余秒数
  } | null>(null);
  // 发送目标端口（用于取消命令）
  const sendTargetRef = useRef<PortLabel | null>(null);

  // 自动循环发送
  const [autoSend, setAutoSend] = useState(false);
  const [autoSendInterval, setAutoSendInterval] = useState(1000); // ms, 范围 10-60000
  const autoSendActiveRef = useRef(false); // 串行循环运行标志

  // 右键菜单
  const [contextMenu, setContextMenu] = useState<{ x: number; y: number; target: 'output' | 'input'; portLabel?: PortLabel; copyText?: string | null } | null>(null);

  const isConnected = connectionStatus.p1_connected || connectionStatus.p2_connected;

  // 端口标识显示策略：双终端模式 + 合并显示 + 双串口连接时显示
  const showPortLabel = dualTerminalEnabled && terminalMode === "merged" && connectionStatus.p1_connected && connectionStatus.p2_connected;

  // 对比按钮显示策略：双串口连接时显示（不限制终端模式）
  const showDiffButton = connectionStatus.p1_connected && connectionStatus.p2_connected;

  // P1/P2 数据对比弹窗
  const [diffDialogOpen, setDiffDialogOpen] = useState(false);

  // 记录双终端是否由用户手动控制过（用于避免自动激活覆盖用户选择）
  const userControlledDualTerminal = useRef(false);

  // 双串口连接时自动激活双终端（仅在用户未手动控制过时）
  useEffect(() => {
    if (connectionStatus.p1_connected && connectionStatus.p2_connected && !dualTerminalEnabled && !userControlledDualTerminal.current) {
      setDualTerminalEnabled(true);
    }
  }, [connectionStatus.p1_connected, connectionStatus.p2_connected, dualTerminalEnabled]);

  // 当任一端口断开时，重置用户手动控制标志，使下次连接两个串口时能自动激活双终端
  useEffect(() => {
    if (!connectionStatus.p1_connected || !connectionStatus.p2_connected) {
      userControlledDualTerminal.current = false;
    }
  }, [connectionStatus.p1_connected, connectionStatus.p2_connected]);

  // 智能切换发送目标：任一端口断开时，自动切到仍连接的端口
  useEffect(() => {
    // P2 断开且当前目标是 P2 或 ALL → 切到 P1
    if (!connectionStatus.p2_connected && (sendTarget === "P2" || sendTarget === "ALL")) {
      setSendTarget("P1");
    }
    // P1 断开且当前目标是 P1 或 ALL，同时 P2 已连接 → 切到 P2
    if (!connectionStatus.p1_connected && (sendTarget === "P1" || sendTarget === "ALL") && connectionStatus.p2_connected) {
      setSendTarget("P2");
    }
  }, [connectionStatus.p1_connected, connectionStatus.p2_connected, sendTarget]);

  // 保存双终端开关、终端模式和发送目标到 localStorage
  useEffect(() => {
    localStorage.setItem(STORAGE_KEY_DUAL_TERMINAL, String(dualTerminalEnabled));
  }, [dualTerminalEnabled]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY_MODE, terminalMode);
  }, [terminalMode]);

  useEffect(() => {
    localStorage.setItem(STORAGE_KEY_TARGET, sendTarget);
  }, [sendTarget]);

  // 自动滚动逻辑已下沉到 VirtualTerminalView 内部（各视图独立处理）

  // 分栏模式：按端口过滤消息
  const p1Messages = useMemo(() => messages.filter((m) => m.port_label === "P1"), [messages]);
  const p2Messages = useMemo(() => messages.filter((m) => m.port_label === "P2"), [messages]);

  // 搜索命中：匹配 query 的消息 id 列表（大小写不敏感，按显示内容匹配）
  const matchIds = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    if (!q) return [] as string[];
    return messages
      .filter((m) => renderContent(m, format).toLowerCase().includes(q))
      .map((m) => m.id);
  }, [messages, searchQuery, format]);

  // 命中数量变化时，把当前序号夹在有效范围内
  useEffect(() => {
    if (matchIds.length === 0) { setMatchPos(0); return; }
    setMatchPos((prev) => (prev >= matchIds.length ? 0 : prev));
  }, [matchIds.length]);

  const activeMatchId = matchIds.length > 0 ? matchIds[Math.min(matchPos, matchIds.length - 1)] : undefined;

  const gotoMatch = useCallback((delta: number) => {
    setMatchPos((prev) => {
      if (matchIds.length === 0) return 0;
      return (prev + delta + matchIds.length) % matchIds.length;
    });
    setScrollToken((t) => t + 1);
  }, [matchIds.length]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    setSearchQuery("");
    setMatchPos(0);
  }, []);

  // Ctrl/Cmd+F：仅在主界面拦截浏览器查找，改为终端内搜索
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && (e.key === "f" || e.key === "F")) {
        e.preventDefault();
        setSearchOpen(true);
        requestAnimationFrame(() => searchInputRef.current?.focus());
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  // 根据 sendTarget 和连接状态计算实际发送端口
  const resolveTargets = useCallback((): PortLabel[] => {
    const targets: PortLabel[] = [];
    if (sendTarget === "ALL") {
      if (connectionStatus.p1_connected) targets.push("P1");
      if (connectionStatus.p2_connected) targets.push("P2");
    } else if (sendTarget === "P1" && connectionStatus.p1_connected) {
      targets.push("P1");
    } else if (sendTarget === "P2" && connectionStatus.p2_connected) {
      targets.push("P2");
    }
    return targets;
  }, [sendTarget, connectionStatus]);

  // 导出日志
  // - 每次都弹出对话框选择保存位置
  // - 首次：默认路径为工具启动目录下的 logs/
  // - 后续：默认路径为上次选择的目录
  // - 单终端模式 / 单串口：导出全部消息到一个文件
  // - 双终端模式（P1+P2 都连接）：P1、P2 各导出一个文件到同一目录
  const handleExport = useCallback(async () => {
    if (messages.length === 0) return;

    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const { lastExportDir, setLastExportDir } = useSettingsStore.getState();

      // 确定默认目录：上次选择的目录 或 data/logs
      let defaultDir: string;
      if (lastExportDir) {
        defaultDir = lastExportDir;
      } else {
        defaultDir = await getDefaultLogsDir();
      }

      // 生成默认文件名（双终端模式也不带 P1 后缀）
      const defaultFilename = generateLogFilename(undefined);

      // 弹出保存对话框
      const selectedPath = await save({
        defaultPath: `${defaultDir}/${defaultFilename}`,
        filters: [{
          name: 'Text',
          extensions: ['txt', 'log']
        }]
      });

      if (!selectedPath) return; // 用户取消

      // 提取目录和用户选择的文件名
      const pathObj = selectedPath.replace(/\\/g, '/');
      const exportDir = pathObj.substring(0, pathObj.lastIndexOf('/'));
      const selectedFilename = pathObj.substring(pathObj.lastIndexOf('/') + 1);
      setLastExportDir(exportDir);

      // 执行导出
      // 判断是否为左右分栏模式 + 真的有双串口数据（P1 和 P2 都有消息）
      const p1Messages = messages.filter((m) => m.port_label === "P1");
      const p2Messages = messages.filter((m) => m.port_label === "P2");
      const hasDualPortData = p1Messages.length > 0 && p2Messages.length > 0;

      if (dualTerminalEnabled && terminalMode === "split" && hasDualPortData) {
        // 左右分栏模式 + 双串口都有数据：分别导出 P1 和 P2 到同一目录
        // 用户输入的文件名自动加 -P1 和 -P2 后缀
        let count = 0;
        let lastPath = "";

        // 提取文件名和扩展名
        const dotIndex = selectedFilename.lastIndexOf('.');
        const baseName = dotIndex > 0 ? selectedFilename.substring(0, dotIndex) : selectedFilename;
        const extension = dotIndex > 0 ? selectedFilename.substring(dotIndex) : '';

        // P1 在文件名后加 -P1
        const p1Filename = baseName + '-P1' + extension;
        lastPath = await saveLogToPath(exportDir, p1Filename, formatMessagesToText(p1Messages, false));
        count++;

        // P2 在文件名后加 -P2
        const p2Filename = baseName + '-P2' + extension;
        lastPath = await saveLogToPath(exportDir, p2Filename, formatMessagesToText(p2Messages, false));
        count++;

        success(t("terminal.exportSuccess", { count }), { toast: true, log: true });
        if (lastPath) success(lastPath, { toast: false, log: true });
      } else {
        // 其他模式（不显示P2栏 / 合并显示）：使用用户选择的文件名导出全部
        const path = await saveLogToPath(exportDir, selectedFilename, formatMessagesToText(messages, showPortLabel));
        success(t("terminal.exportSuccess", { count: 1 }), { toast: true, log: true });
        success(path, { toast: false, log: true });
      }
    } catch (e) {
      notifyError(`${t("terminal.exportFailed")}: ${String(e)}`, { toast: true, log: true });
    }
  }, [messages, dualTerminalEnabled, terminalMode, showPortLabel, success, notifyError, t]);

  // 导出单个端口的日志（用于分栏模式右键菜单）
  // 仅导出指定端口的消息到一个文件，文件名带端口后缀
  const handleExportSingle = useCallback(async (portLabel: PortLabel) => {
    const portMessages = messages.filter((m) => m.port_label === portLabel);
    if (portMessages.length === 0) return;

    try {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const { lastExportDir, setLastExportDir } = useSettingsStore.getState();

      // 确定默认目录：上次选择的目录 或 data/logs
      let defaultDir: string;
      if (lastExportDir) {
        defaultDir = lastExportDir;
      } else {
        defaultDir = await getDefaultLogsDir();
      }

      // 生成默认文件名（带端口后缀）
      const defaultFilename = generateLogFilename(portLabel);

      // 弹出保存对话框
      const selectedPath = await save({
        defaultPath: `${defaultDir}/${defaultFilename}`,
        filters: [{
          name: 'Text',
          extensions: ['txt', 'log']
        }]
      });

      if (!selectedPath) return; // 用户取消

      // 提取目录和用户选择的文件名
      const pathObj = selectedPath.replace(/\\/g, '/');
      const exportDir = pathObj.substring(0, pathObj.lastIndexOf('/'));
      const selectedFilename = pathObj.substring(pathObj.lastIndexOf('/') + 1);
      setLastExportDir(exportDir);

      // 导出指定端口的消息（不带端口标签，因为文件名已区分）
      const path = await saveLogToPath(exportDir, selectedFilename, formatMessagesToText(portMessages, false));
      success(t("terminal.exportSuccess", { count: 1 }), { toast: true, log: true });
      success(path, { toast: false, log: true });
    } catch (e) {
      notifyError(`${t("terminal.exportFailed")}: ${String(e)}`, { toast: true, log: true });
    }
  }, [messages, success, notifyError, t]);

  // 右键菜单处理（portLabel 标识右键来自哪个终端栏，用于分栏模式单端口导出）
  const handleOutputContextMenu = useCallback((e: React.MouseEvent, portLabel?: PortLabel, copyText?: string | null) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, target: 'output', portLabel, copyText: copyText ?? null });
  }, []);

  const handleInputContextMenu = useCallback((e: React.MouseEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setContextMenu({ x: e.clientX, y: e.clientY, target: 'input' });
  }, []);

  const getContextMenuItems = useCallback((): TerminalMenuItem[] => {
    if (!contextMenu) return [];

    if (contextMenu.target === 'output') {
      // 输出区域菜单
      const copyText = contextMenu.copyText ?? "";
      const hasSelection = copyText.length > 0;
      // 分栏模式下，右键来自某个端口栏，导出该端口的日志；否则导出全部
      const isDualPort = !!contextMenu.portLabel;
      const exportMessages = isDualPort ? messages.filter((m) => m.port_label === contextMenu.portLabel) : messages;
      return [
        {
          label: t("terminal.menuCopy"),
          disabled: !hasSelection,
          onClick: async () => {
            const text = copyText;
            if (text) {
              try {
                await navigator.clipboard.writeText(text);
                success(t("terminal.copied"), { toast: false, log: false });
              } catch (err) {
                notifyError(t("terminal.copyFailed"), { toast: true, log: false });
              }
            }
          },
        },
        {
          label: t("terminal.menuExportLog"),
          disabled: exportMessages.length === 0,
          onClick: () => {
            if (isDualPort && contextMenu.portLabel) {
              void handleExportSingle(contextMenu.portLabel);
            } else {
              void handleExport();
            }
          },
        },
        {
          label: t("terminal.menuClear"),
          disabled: messages.length === 0,
          onClick: clearMessages,
        },
      ];
    } else {
      // 输入框菜单
      const hasSelection = inputRef.current && inputRef.current.selectionStart !== inputRef.current.selectionEnd;
      return [
        {
          label: t("terminal.menuCut"),
          disabled: !hasSelection,
          onClick: async () => {
            if (!inputRef.current) return;
            const { selectionStart, selectionEnd } = inputRef.current;
            if (selectionStart === null || selectionEnd === null) return;
            const selected = input.substring(selectionStart, selectionEnd);
            try {
              await navigator.clipboard.writeText(selected);
              setInput(input.substring(0, selectionStart) + input.substring(selectionEnd));
              success(t("terminal.cut"), { toast: false, log: false });
            } catch (err) {
              notifyError(t("terminal.cutFailed"), { toast: true, log: false });
            }
          },
        },
        {
          label: t("terminal.menuCopy"),
          disabled: !hasSelection,
          onClick: async () => {
            if (!inputRef.current) return;
            const { selectionStart, selectionEnd } = inputRef.current;
            if (selectionStart === null || selectionEnd === null) return;
            const selected = input.substring(selectionStart, selectionEnd);
            try {
              await navigator.clipboard.writeText(selected);
              success(t("terminal.copied"), { toast: false, log: false });
            } catch (err) {
              notifyError(t("terminal.copyFailed"), { toast: true, log: false });
            }
          },
        },
        {
          label: t("terminal.menuPaste"),
          onClick: async () => {
            try {
              const text = await navigator.clipboard.readText();
              if (!inputRef.current) return;
              const { selectionStart, selectionEnd } = inputRef.current;
              if (selectionStart === null || selectionEnd === null) {
                setInput(input + text);
              } else {
                setInput(input.substring(0, selectionStart) + text + input.substring(selectionEnd));
              }
            } catch (err) {
              notifyError(t("terminal.pasteFailed"), { toast: true, log: false });
            }
          },
        },
        {
          label: t("terminal.menuSelectAll"),
          onClick: () => {
            inputRef.current?.select();
          },
        },
      ];
    }
  }, [contextMenu, messages, input, handleExport, handleExportSingle, clearMessages, success, notifyError]);

  const handleSend = useCallback(async (opts?: { record?: boolean }) => {
    if (!input) {
      setErrorMsg(t("terminal.emptyInput"));
      return;
    }
    if (!isConnected) {
      setErrorMsg(t("terminal.notConnected"));
      return;
    }
    setErrorMsg("");

    // 构造发送数据：根据模式转换
    let bytes: Uint8Array;
    let displayText: string | undefined; // 文本模式的显示文本；hex 模式为 undefined（渲染时按显示格式解码）

    if (hexMode) {
      // 十六进制模式：解析十六进制字符串
      const hexStr = input.replace(/\s+/g, ''); // 移除空格
      if (!/^[0-9A-Fa-f]*$/.test(hexStr)) {
        setErrorMsg(t("terminal.invalidHex"));
        return;
      }
      if (hexStr.length % 2 !== 0) {
        setErrorMsg(t("terminal.hexLengthOdd"));
        return;
      }

      const byteArray: number[] = [];
      for (let i = 0; i < hexStr.length; i += 2) {
        byteArray.push(parseInt(hexStr.substr(i, 2), 16));
      }
      bytes = new Uint8Array(byteArray);
      displayText = undefined; // 让 renderContent 按终端显示格式自动渲染（文本/hex）
    } else {
      // 文本模式：文本 + 换行符
      const payload = input + LINE_FEED_MAP[lineFeed];
      bytes = new TextEncoder().encode(payload);
      displayText = payload;
    }

    // 确定发送目标
    const targets = resolveTargets();
    if (targets.length === 0) {
      setErrorMsg(t("terminal.targetNotConnected"));
      return;
    }

    // 1. 立即显示 TX（乐观渲染）
    const txTimestamp = Date.now();
    for (const target of targets) {
      const txMsg: TerminalMessage = {
        id: `${txTimestamp}-${Math.random().toString(36).substr(2, 9)}`,
        type: 'TX',
        port_label: target,
        data: bytes,
        timestamp: txTimestamp,
        text: displayText, // hex 模式为 undefined，renderContent 按显示格式自动解码
      };
      addMessage(txMsg);
    }

    // 2. 后台发送（不阻塞界面）
    try {
      for (const target of targets) {
        await writeSerialData(target, bytes);
        // 成功：无需任何操作（TX 已显示）
      }
      // 发送成功后保留输入内容（不清空），用户可直接覆盖或修改
      // 手动发送时记录历史（自动循环不记录，避免刷屏）；退出历史浏览态
      if (opts?.record) {
        pushCommandHistory(input);
        historyIndexRef.current = -1;
      }
    } catch (e) {
      const err = e as { message?: string };
      // 失败：TX 保持显示（符合常见软件行为），仅设置错误提示
      setErrorMsg(err.message ?? String(e));
    }
  }, [input, isConnected, lineFeed, hexMode, resolveTargets, writeSerialData, addMessage, pushCommandHistory, t]);

  // 切换显示格式
  const handleToggleFormat = useCallback(() => {
    setFormat((prev) => (prev === "text" ? "hex" : "text"));
  }, []);

  // 手动发送：记录历史（区别于自动循环发送）
  const handleManualSend = useCallback(() => handleSend({ record: true }), [handleSend]);

  // 快捷键订阅
  useShortcutAction("send", handleManualSend);
  useShortcutAction("clearLog", clearMessages);
  useShortcutAction("toggleFormat", handleToggleFormat);

  // handleSend 的最新引用，供定时器读取（避免 input 变化重启定时器）
  const handleSendRef = useRef(handleSend);
  handleSendRef.current = handleSend;

  // 自动发送：串行循环——发完上一条才等间隔再发下一条（不重叠、无排队）。
  // input 变化不重启循环，下次迭代通过 ref 读到最新内容，实现"边改边发"。
  useEffect(() => {
    if (!(autoSend && isConnected && !pendingFile)) {
      autoSendActiveRef.current = false;
      return;
    }

    autoSendActiveRef.current = true;
    let stopped = false;

    const loop = async () => {
      while (autoSendActiveRef.current && !stopped) {
        await handleSendRef.current(); // 等真正发完
        if (!autoSendActiveRef.current || stopped) break;
        await sleep(autoSendInterval); // 规定等待
      }
    };
    void loop();

    // 清理：开关关闭、间隔变化、断开连接或卸载时终止循环
    return () => {
      stopped = true;
      autoSendActiveRef.current = false;
    };
  }, [autoSend, isConnected, pendingFile, autoSendInterval]);

  // 串口断开时自动中止文件发送（通知后端停止发送线程）
  useEffect(() => {
    const unlisten = listen<{ port_label: string }>("serial_error", () => {
      if (isSending && sendTargetRef.current) {
        void cancelFileSend(sendTargetRef.current);
      }
    });
    return () => {
      void unlisten.then((fn) => fn());
    };
  }, [isSending, cancelFileSend]);

  // AT 命令自动完成
  const autocomplete = useAtAutocomplete(input);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const [saveDialogCommand, setSaveDialogCommand] = useState<string | null>(null);
  const refreshCommandLib = useCommandLibrary((s) => s.refresh);

  // 输入框自适应高度：默认单行，随内容增长，超过上限出现滚动条
  const INPUT_MAX_HEIGHT = 140; // 约 6 行，超过则内部滚动
  const autoGrowInput = useCallback(() => {
    const el = inputRef.current;
    if (!el) return;

    // 空输入时强制恢复单行高度，避免 scrollHeight 误判
    if (!el.value.trim()) {
      el.style.height = "36px"; // 对应 min-h-[36px]
      el.style.overflowY = "hidden";
      return;
    }

    // 先归零再按 scrollHeight 计算，避免累积增长；scrollHeight 含内边距
    el.style.height = "auto";
    const next = Math.min(el.scrollHeight, INPUT_MAX_HEIGHT);
    el.style.height = `${next}px`;
    el.style.overflowY = el.scrollHeight > INPUT_MAX_HEIGHT ? "auto" : "hidden";
  }, []);

  // input 内容变化时重算高度（含清空后恢复单行）
  useLayoutEffect(() => {
    autoGrowInput();
  }, [input, autoGrowInput]);

  // 应用选中的候选模板到输入框；含占位符则选中第一个便于覆盖输入
  const applyCandidate = useCallback((index?: number) => {
    const selected = index != null ? autocomplete.candidates[index] : autocomplete.getSelected();
    if (selected) {
      setInput(selected.s);
      autocomplete.dismiss();
      const el = inputRef.current;
      el?.focus();
      const ph = selected.s.indexOf("<");
      const phEnd = ph !== -1 ? selected.s.indexOf(">", ph + 1) : -1;
      if (el && ph !== -1 && phEnd !== -1) {
        requestAnimationFrame(() => el.setSelectionRange(ph, phEnd + 1));
      }
    }
  }, [autocomplete]);

  // Tab 补全：公共前缀 + 歧义暂停 + 占位符高亮
  const handleTabComplete = useCallback(() => {
    const result = autocomplete.getTabCompletion();
    if (!result || result.ambiguous) return;
    setInput(result.text);
    const el = inputRef.current;
    el?.focus();
    if (el && result.highlight) {
      const { start, end } = result.highlight;
      requestAnimationFrame(() => el.setSelectionRange(start, end));
    }
  }, [autocomplete]);

  // 高亮态按 Tab 跳到下一个占位符
  const jumpNextPlaceholder = useCallback((): boolean => {
    const el = inputRef.current;
    if (!el) return false;
    const from = el.selectionEnd ?? 0;
    const next = input.indexOf("<", from);
    if (next === -1) return false;
    const nextEnd = input.indexOf(">", next + 1);
    if (nextEnd === -1) return false;
    el.setSelectionRange(next, nextEnd + 1);
    return true;
  }, [input]);

  // 输入框键盘处理：候选面板打开时拦截导航键
  const handleInputKeyDown = useCallback(
    (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
      // Ctrl+↑：打开历史命令列表面板
      if (e.key === "ArrowUp" && e.ctrlKey && !e.shiftKey && !e.altKey) {
        e.preventDefault();
        if (commandHistory.length > 0) {
          setHistoryListOpen(true);
          setHistoryFilter("");
          setHistoryListIndex(0);
        }
        return;
      }

      // Tab：优先在占位符间跳转（选中态），否则补全
      if (e.key === "Tab" && !e.shiftKey) {
        const el = inputRef.current;
        const hasSelection = el && el.selectionStart !== el.selectionEnd;
        if (hasSelection && jumpNextPlaceholder()) {
          e.preventDefault();
          return;
        }
        if (autocomplete.isOpen) {
          e.preventDefault();
          handleTabComplete();
          return;
        }
      }

      if (autocomplete.isOpen) {
        switch (e.key) {
          case "ArrowDown":
            e.preventDefault();
            autocomplete.moveDown();
            return;
          case "ArrowUp":
            e.preventDefault();
            autocomplete.moveUp();
            return;
          case "Escape":
            e.preventDefault();
            autocomplete.dismiss();
            return;
          case "Enter":
            // 面板打开时：仅当用户已主动按 ↑/↓ 选中某条候选，Enter 才补全；
            // 未选中（默认态）则照常发送输入原文，不被补全劫持。
            // 例：库里有 AT+CGMR，输入 AT+CGM 回车应发 AT+CGM 而非补全成 AT+CGMR。
            if (autocomplete.selectedIndex >= 0) {
              e.preventDefault();
              applyCandidate();
              return;
            }
            break;
          default:
            break;
        }
      }
      // 历史命令导航（候选面板未打开时）：
      // ↑ 仅当光标在第一行时调上一条，↓ 仅当光标在最后一行时调下一条，
      // 否则放行默认光标移动，不破坏多行编辑。
      if ((e.key === "ArrowUp" || e.key === "ArrowDown") && !e.shiftKey && !e.ctrlKey && !e.altKey) {
        const el = inputRef.current;
        if (el && commandHistory.length > 0) {
          const caretStart = el.selectionStart ?? 0;
          const caretEnd = el.selectionEnd ?? 0;
          const onFirstLine = !input.slice(0, caretStart).includes("\n");
          const onLastLine = !input.slice(caretEnd).includes("\n");

          if (e.key === "ArrowUp" && onFirstLine) {
            const idx = historyIndexRef.current;
            const nextIdx = idx + 1;
            if (nextIdx < commandHistory.length) {
              if (idx === -1) historyDraftRef.current = input; // 首次进入，暂存草稿
              historyIndexRef.current = nextIdx;
              const cmd = commandHistory[nextIdx];
              setInput(cmd);
              autocomplete.dismiss(cmd); // 关闭补全框；传入目标值避免下一帧又弹出
              requestAnimationFrame(() => el.setSelectionRange(cmd.length, cmd.length));
            }
            e.preventDefault();
            return;
          }

          if (e.key === "ArrowDown" && onLastLine) {
            const idx = historyIndexRef.current;
            if (idx > 0) {
              const nextIdx = idx - 1;
              historyIndexRef.current = nextIdx;
              const cmd = commandHistory[nextIdx];
              setInput(cmd);
              autocomplete.dismiss(cmd); // 关闭补全框；传入目标值避免下一帧又弹出
              requestAnimationFrame(() => el.setSelectionRange(cmd.length, cmd.length));
              e.preventDefault();
              return;
            }
            if (idx === 0) {
              // 退回底部：恢复用户草稿
              historyIndexRef.current = -1;
              const draft = historyDraftRef.current;
              setInput(draft);
              autocomplete.dismiss(draft); // 关闭补全框；传入目标值避免下一帧又弹出
              requestAnimationFrame(() => el.setSelectionRange(draft.length, draft.length));
              e.preventDefault();
              return;
            }
            // idx === -1：未在浏览历史，放行默认行为
          }
        }
      }

      // Ctrl+S 保存当前命令到命令库
      if (e.key.toLowerCase() === "s" && e.ctrlKey) {
        e.preventDefault();
        const cmd = input.trim();
        if (cmd) {
          setSaveDialogCommand(cmd);
        }
        return;
      }

      // 回车发送：受设置开关控制
      // 启用时：Enter 发送，Shift+Enter 或 Ctrl+Enter 换行
      // 关闭时：Enter 换行，仅能点发送按钮
      if (e.key === "Enter" && !e.shiftKey && !e.ctrlKey && enterToSend && !pendingFile) {
        e.preventDefault();
        void handleManualSend();
      }
    },
    [autocomplete, applyCandidate, handleTabComplete, jumpNextPlaceholder, pendingFile, handleManualSend, enterToSend, input, commandHistory, historyListOpen, selectHistoryItem]
  );

  // 发送文件：下沉后端流式发送，前端只订阅进度事件刷新单行进度条。
  // 终端仅留开始/结束两条 SYS，不再逐片刷屏。多端口时依次发送。
  const handleSendFile = useCallback(async () => {
    if (!pendingFile) return;
    if (!isConnected) {
      setErrorMsg(t("terminal.notConnected"));
      return;
    }
    setErrorMsg("");

    const targets = resolveTargets();
    if (targets.length === 0) {
      setErrorMsg(t("terminal.targetNotConnected"));
      return;
    }

    const { name, size, id } = pendingFile;
    const totalBytes = size;

    setIsSending(true);
    setSendStat({ sent: 0, total: totalBytes, bps: 0, etaSec: 0 });

    let anyCancelled = false;
    try {
      for (const target of targets) {
        sendTargetRef.current = target;

        // 开始 TX 消息
        addMessage({
          id: `file-start-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
          type: "TX",
          port_label: target,
          data: new Uint8Array(),
          timestamp: Date.now(),
          text: t("terminal.fileSendStart", { name, size: formatBytes(totalBytes) }),
        });

        // 订阅该端口进度事件，直到 done/cancelled
        const startTs = performance.now();
        let lastSent = 0;
        let lastTs = startTs;
        const finished = await new Promise<{ cancelled: boolean; sent: number }>((resolve) => {
          let unlistenFn: (() => void) | null = null;
          void listen<FileSendProgressPayload>("file_send_progress", (evt) => {
            const p = evt.payload;
            if (p.port_label !== target) return;

            const now = performance.now();
            const dt = (now - lastTs) / 1000;
            const dBytes = p.sent_bytes - lastSent;
            const bps = dt > 0 ? dBytes / dt : 0;
            const remain = Math.max(0, p.total_bytes - p.sent_bytes);
            const etaSec = bps > 0 ? remain / bps : 0;
            lastSent = p.sent_bytes;
            lastTs = now;

            setSendStat({ sent: p.sent_bytes, total: p.total_bytes, bps, etaSec });

            if (p.done || p.cancelled) {
              if (unlistenFn) unlistenFn();
              resolve({ cancelled: p.cancelled, sent: p.sent_bytes });
            }
          }).then((fn) => { unlistenFn = fn; });

          // 触发后端从缓存文件流式读盘发送
          void sendAttachment(target, id).catch((e) => {
            const err = e as { message?: string };
            setErrorMsg(err.message ?? String(e));
            if (unlistenFn) unlistenFn();
            resolve({ cancelled: true, sent: lastSent });
          });
        });

        // 结束 TX 消息
        const elapsedSec = (performance.now() - startTs) / 1000;
        if (finished.cancelled) {
          anyCancelled = true;
          addMessage({
            id: `file-cancel-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
            type: "TX",
            port_label: target,
            data: new Uint8Array(),
            timestamp: Date.now(),
            text: t("terminal.fileSendCancelled", {
              name,
              sent: formatBytes(finished.sent),
              total: formatBytes(totalBytes)
            }),
          });
          break; // 取消后不再发往其他端口
        } else {
          const avgBps = elapsedSec > 0 ? totalBytes / elapsedSec : 0;
          addMessage({
            id: `file-summary-${Date.now()}-${Math.random().toString(36).substr(2, 9)}`,
            type: "TX",
            port_label: target,
            data: new Uint8Array(),
            timestamp: Date.now(),
            text: t("terminal.fileSentV2", {
              name,
              sent: formatBytes(finished.sent),
              total: formatBytes(totalBytes),
              elapsed: elapsedSec.toFixed(1),
              rate: formatBytes(avgBps),
            }),
          });
        }
      }

      // 完整发完才清空待发文件并删除缓存副本；取消后保留供重发
      if (!anyCancelled) {
        setPendingFile(null);
        void deleteAttachment(id);
      }
    } catch (e) {
      const err = e as { message?: string };
      setErrorMsg(err.message ?? String(e));
    } finally {
      setIsSending(false);
      setSendStat(null);
      sendTargetRef.current = null;
    }
  }, [
    pendingFile,
    isConnected,
    resolveTargets,
    sendAttachment,
    deleteAttachment,
    addMessage,
    t,
  ]);

  // 拖拽处理
  const handleDragOver = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      setIsDragging(false);

      const files = Array.from(e.dataTransfer.files);
      if (files.length === 0) return;

      const file = files[0]; // 只取第一个文件
      try {
        const arrayBuffer = await file.arrayBuffer();
        const bytes = new Uint8Array(arrayBuffer);
        // 上传到磁盘缓存,只保留引用(终端附件临时,发完/取消/移除即删)
        const ref = await saveAttachment(bytes, file.name);
        setPendingFile({ name: ref.name, size: ref.size, id: ref.id });
        setErrorMsg("");
      } catch (err) {
        const error = err as { message?: string };
        setErrorMsg(t("terminal.fileReadError", { error: error.message ?? String(err) }));
      }
    },
    [saveAttachment, t]
  );

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* 工具栏 */}
      <div className="flex items-center gap-2 px-4 py-2 border-b border-border/50 flex-wrap">
        {/* 格式切换 */}
        <div className="flex items-center rounded-md border border-border overflow-hidden">
          <button
            type="button"
            className={`px-2.5 py-1 text-xs ${format === "text" ? "bg-primary text-primary-foreground" : "hover:bg-secondary"}`}
            onClick={() => setFormat("text")}
          >
            {t("terminal.formatText")}
          </button>
          <button
            type="button"
            className={`px-2.5 py-1 text-xs ${format === "hex" ? "bg-primary text-primary-foreground" : "hover:bg-secondary"}`}
            onClick={() => setFormat("hex")}
          >
            {t("terminal.formatHex")}
          </button>
        </div>

        {/* 模式切换（仅双终端开启时显示） */}
        {dualTerminalEnabled && (
          <div className="flex items-center rounded-md border border-border overflow-hidden">
            <button
              type="button"
              className={`px-2.5 py-1 text-xs inline-flex items-center gap-1 ${terminalMode === "merged" ? "bg-primary text-primary-foreground" : "hover:bg-secondary"}`}
              onClick={() => setTerminalMode("merged")}
              title={t("terminal.modeMerged")}
            >
              <Rows2 className="w-3 h-3" />
              {t("terminal.modeMerged")}
            </button>
            <button
              type="button"
              className={`px-2.5 py-1 text-xs inline-flex items-center gap-1 ${terminalMode === "split" ? "bg-primary text-primary-foreground" : "hover:bg-secondary"}`}
              onClick={() => setTerminalMode("split")}
              title={t("terminal.modeSplit")}
            >
              <Columns2 className="w-3 h-3" />
              {t("terminal.modeSplit")}
            </button>
          </div>
        )}

        <label className="flex items-center gap-1.5 text-xs text-muted-foreground cursor-pointer">
          <input
            type="checkbox"
            checked={autoScroll}
            onChange={(e) => setAutoScroll(e.target.checked)}
            className="accent-primary"
          />
          {t("terminal.autoScroll")}
        </label>

        <div className="flex-1" />

        <button
          type="button"
          className={`h-7 w-7 inline-flex items-center justify-center rounded-md hover:text-primary transition-colors ${
            showTimestamp ? "text-primary" : ""
          }`}
          onClick={() => setShowTimestamp(!showTimestamp)}
          title={t("terminal.toggleTimestamp")}
        >
          <Clock className="w-3.5 h-3.5" />
        </button>
        <button
          type="button"
          className={`h-7 w-7 inline-flex items-center justify-center rounded-md hover:text-primary transition-colors ${
            dualTerminalEnabled ? "text-primary" : ""
          }`}
          onClick={() => {
            userControlledDualTerminal.current = true; // 标记用户手动控制
            setDualTerminalEnabled(!dualTerminalEnabled);
          }}
          title={t("terminal.toggleDualTerminal")}
        >
          <Columns2 className="w-3.5 h-3.5" />
        </button>

        <button
          type="button"
          className="h-7 w-7 inline-flex items-center justify-center rounded-md hover:text-primary disabled:opacity-50 transition-colors"
          onClick={handleExport}
          disabled={messages.length === 0}
          title={t("terminal.exportLog")}
        >
          <Download className="w-3.5 h-3.5" />
        </button>
        {showDiffButton && (
          <button
            type="button"
            className="h-7 w-7 inline-flex items-center justify-center rounded-md hover:text-primary disabled:opacity-50 transition-colors"
            onClick={() => setDiffDialogOpen(true)}
            disabled={p1Messages.length === 0 && p2Messages.length === 0}
            title={t("terminal.compareDiff")}
          >
            <FileDiff className="w-3.5 h-3.5" />
          </button>
        )}
        <button
          type="button"
          className="h-7 w-7 inline-flex items-center justify-center rounded-md hover:text-primary transition-colors"
          onClick={clearMessages}
          title={t("terminal.clear")}
        >
          <Trash2 className="w-3.5 h-3.5" />
        </button>
      </div>

      {/* 终端搜索栏（Ctrl+F 唤起，仅搜索终端内容） */}
      {searchOpen && (
        <div className="flex items-center gap-2 px-4 py-1.5 border-b border-border/50 bg-muted/30">
          <Search className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
          <input
            ref={searchInputRef}
            type="text"
            value={searchQuery}
            onChange={(e) => { setSearchQuery(e.target.value); setMatchPos(0); setScrollToken((t) => t + 1); }}
            onKeyDown={(e) => {
              if (e.key === "Enter") { e.preventDefault(); gotoMatch(e.shiftKey ? -1 : 1); }
              else if (e.key === "Escape") { e.preventDefault(); closeSearch(); }
            }}
            placeholder={t("terminal.searchPlaceholder")}
            className="flex-1 h-7 px-2 text-xs bg-background border border-border rounded-md outline-none focus:border-primary"
          />
          <span className="text-xs text-muted-foreground tabular-nums shrink-0 min-w-[3.5rem] text-center">
            {searchQuery ? `${matchIds.length ? matchPos + 1 : 0}/${matchIds.length}` : "0/0"}
          </span>
          <button type="button" className="h-6 w-6 inline-flex items-center justify-center rounded hover:bg-secondary disabled:opacity-40" onClick={() => gotoMatch(-1)} disabled={matchIds.length === 0} title={t("terminal.searchPrev")}>
            <ChevronUp className="w-3.5 h-3.5" />
          </button>
          <button type="button" className="h-6 w-6 inline-flex items-center justify-center rounded hover:bg-secondary disabled:opacity-40" onClick={() => gotoMatch(1)} disabled={matchIds.length === 0} title={t("terminal.searchNext")}>
            <ChevronDown className="w-3.5 h-3.5" />
          </button>
          <button type="button" className="h-6 w-6 inline-flex items-center justify-center rounded hover:bg-secondary" onClick={closeSearch} title={t("terminal.searchClose")}>
            <X className="w-3.5 h-3.5" />
          </button>
        </div>
      )}

      {/* 消息显示区（虚拟滚动，支持大数据量） */}
      {!dualTerminalEnabled ? (
        // 模式 1：不显示 P2 栏 → 只显示 P1 消息
        <VirtualTerminalView
          messages={p1Messages}
          format={format}
          showPort={false}
          autoScroll={autoScroll}
          style={terminalStyle}
          onContextMenu={(e, copy) => handleOutputContextMenu(e, undefined, copy)}
          showTimestamp={showTimestamp}
          searchQuery={searchOpen ? searchQuery : ""}
          activeMatchId={activeMatchId}
          scrollToken={scrollToken}
        />
      ) : terminalMode === "merged" ? (
        // 模式 2：双终端 + 合并显示 → 所有消息按时间排列，带端口标签
        <VirtualTerminalView
          messages={messages}
          format={format}
          showPort={showPortLabel}
          autoScroll={autoScroll}
          style={terminalStyle}
          onContextMenu={(e, copy) => handleOutputContextMenu(e, undefined, copy)}
          showTimestamp={showTimestamp}
          searchQuery={searchOpen ? searchQuery : ""}
          activeMatchId={activeMatchId}
          scrollToken={scrollToken}
        />
      ) : (
        // 模式 3：双终端 + 左右分栏 → P1 左、P2 右，独立滚动
        <div className="flex-1 min-h-0 flex">
          <div className="flex-1 flex flex-col min-w-0 border-r border-border/50">
            <div className="px-3 py-1 text-xs font-medium border-b border-border/30 bg-muted/20">
              <span className={portLabelClass("P1")}>P1</span>
            </div>
            <VirtualTerminalView
              messages={p1Messages}
              format={format}
              showPort={false}
              autoScroll={autoScroll}
              style={terminalStyle}
              onContextMenu={(e, copy) => handleOutputContextMenu(e, "P1", copy)}
              showTimestamp={showTimestamp}
              searchQuery={searchOpen ? searchQuery : ""}
              activeMatchId={activeMatchId}
              scrollToken={scrollToken}
            />
          </div>
          <div className="flex-1 flex flex-col min-w-0">
            <div className="px-3 py-1 text-xs font-medium border-b border-border/30 bg-muted/20">
              <span className={portLabelClass("P2")}>P2</span>
            </div>
            <VirtualTerminalView
              messages={p2Messages}
              format={format}
              showPort={false}
              autoScroll={autoScroll}
              style={terminalStyle}
              onContextMenu={(e, copy) => handleOutputContextMenu(e, "P2", copy)}
              showTimestamp={showTimestamp}
              searchQuery={searchOpen ? searchQuery : ""}
              activeMatchId={activeMatchId}
              scrollToken={scrollToken}
            />
          </div>
        </div>
      )}

      {/* 发送区 */}
      <div
        className={`border-t border-border/50 p-3 flex flex-col gap-2 relative ${
          isDragging ? "bg-primary/10 border-primary" : ""
        }`}
        onDragOver={handleDragOver}
        onDragLeave={handleDragLeave}
        onDrop={handleDrop}
      >
        {isDragging && (
          <div className="absolute inset-0 z-10 flex items-center justify-center bg-primary/5 border-2 border-dashed border-primary rounded-md pointer-events-none">
            <div className="flex flex-col items-center gap-2">
              <FileUp className="w-8 h-8 text-primary" />
              <span className="text-sm text-primary font-medium">{t("terminal.dropFile")}</span>
            </div>
          </div>
        )}

        <div className="flex items-center gap-2">
          {/* 文本 / 十六进制 模式切换 */}
          <div className="flex items-center rounded-md border border-border overflow-hidden">
            <button
              type="button"
              className={`px-2.5 py-1 text-xs ${!hexMode ? "bg-primary text-primary-foreground" : "hover:bg-secondary"}`}
              onClick={switchToTextMode}
            >
              {t("terminal.modeText")}
            </button>
            <button
              type="button"
              className={`px-2.5 py-1 text-xs ${hexMode ? "bg-primary text-primary-foreground" : "hover:bg-secondary"}`}
              onClick={switchToHexMode}
            >
              {t("terminal.modeHex")}
            </button>
          </div>

          <label className="text-xs text-muted-foreground">{t("terminal.lineFeed")}</label>
          <select
            className="h-7 px-1.5 text-xs rounded-md border border-input bg-background disabled:opacity-50"
            value={lineFeed}
            onChange={(e) => setLineFeed(e.target.value as LineFeed)}
            disabled={hexMode}
            title={hexMode ? t("terminal.lineFeedHexDisabled") : undefined}
          >
            <option value="none">{t("terminal.lfNone")}</option>
            <option value="lf">{t("terminal.lfLF")}</option>
            <option value="cr">{t("terminal.lfCR")}</option>
            <option value="crlf">{t("terminal.lfCRLF")}</option>
          </select>

          {/* 自动发送开关和间隔 */}
          <label className="flex items-center gap-1.5 text-xs text-muted-foreground ml-2 cursor-pointer">
            <input
              type="checkbox"
              className="w-3.5 h-3.5 rounded border-input"
              checked={autoSend}
              onChange={(e) => setAutoSend(e.target.checked)}
              disabled={!isConnected || !!pendingFile}
            />
            {t("terminal.autoSend")}
          </label>
          <input
            type="text"
            inputMode="numeric"
            className="w-20 h-7 px-1.5 text-xs rounded-md border border-input bg-background disabled:opacity-50"
            value={autoSendInterval}
            onChange={(e) => {
              // 只做数字校验（仅保留纯数字输入），不做范围限制
              const raw = e.target.value;
              if (raw === "") {
                setAutoSendInterval(0);
                return;
              }
              if (/^\d+$/.test(raw)) {
                setAutoSendInterval(parseInt(raw, 10));
              }
            }}
            disabled={!isConnected || autoSend || !!pendingFile}
            placeholder="ms"
          />
          <span className="text-xs text-muted-foreground">ms</span>

          {/* 发送目标选择器（仅 P2 连接时显示） */}
          {connectionStatus.p2_connected && (
            <>
              <label className="text-xs text-muted-foreground ml-2">{t("terminal.sendTarget")}</label>
              <div className="flex items-center rounded-md border border-border overflow-hidden">
                {(["P1", "P2", "ALL"] as SendTarget[]).map((tgt) => (
                  <button
                    key={tgt}
                    type="button"
                    className={`px-2.5 py-1 text-xs ${sendTarget === tgt ? "bg-primary text-primary-foreground" : "hover:bg-secondary"}`}
                    onClick={() => setSendTarget(tgt)}
                  >
                    {tgt}
                  </button>
                ))}
              </div>
            </>
          )}
        </div>

        {/* 文件芯片（待发送文件）+ 单行进度条 */}
        {pendingFile && (
          <div className="flex items-center gap-2 px-2 py-1.5 bg-secondary/50 rounded-md border border-border">
            <FileUp className="w-4 h-4 text-muted-foreground shrink-0" />
            <span className="text-xs truncate max-w-[140px]" title={pendingFile.name}>{pendingFile.name}</span>
            <span className="text-xs text-muted-foreground shrink-0">{formatBytes(pendingFile.size)}</span>

            {isSending && sendStat ? (
              <>
                {/* 进度条 */}
                <div className="flex-1 h-1.5 min-w-[80px] rounded-full bg-border overflow-hidden">
                  <div
                    className="h-full bg-primary transition-all duration-100"
                    style={{ width: `${sendStat.total > 0 ? Math.floor((sendStat.sent / sendStat.total) * 100) : 0}%` }}
                  />
                </div>
                <span className="text-xs text-primary shrink-0 tabular-nums">
                  {sendStat.total > 0 ? Math.floor((sendStat.sent / sendStat.total) * 100) : 0}%
                </span>
                <span className="text-xs text-muted-foreground shrink-0 tabular-nums">
                  {formatBytes(sendStat.sent)} / {formatBytes(sendStat.total)}
                </span>
                <span className="text-xs text-muted-foreground shrink-0 tabular-nums">
                  {formatBytes(sendStat.bps)}/s
                </span>
                <span className="text-xs text-muted-foreground shrink-0 tabular-nums">
                  {t("terminal.fileEta", { sec: Math.ceil(sendStat.etaSec) })}
                </span>
              </>
            ) : (
              <button
                type="button"
                className="h-5 w-5 inline-flex items-center justify-center rounded hover:bg-destructive/20 ml-auto shrink-0"
                onClick={() => {
                  void deleteAttachment(pendingFile.id);
                  setPendingFile(null);
                }}
              >
                <X className="w-3 h-3" />
              </button>
            )}
          </div>
        )}

        <div className="flex items-start gap-2 relative">
          <div className="flex-1 relative">
            {/* 灰显「剩余期望」覆盖层：输入部分透明占位，剩余部分灰色斜体 */}
            {!hexMode && !pendingFile && autocomplete.ghostHint && (
              <div
                aria-hidden
                className="absolute inset-0 px-2 py-1.5 pb-6 text-sm leading-5 whitespace-pre-wrap break-words overflow-hidden pointer-events-none font-mono border border-transparent"
              >
                <span className="invisible">{input}</span>
                <span className="text-muted-foreground/60">{autocomplete.ghostHint}</span>
              </div>
            )}
            <textarea
              ref={inputRef}
              rows={1}
              className="relative w-full min-h-[36px] px-2 py-1.5 pb-6 text-sm leading-5 font-mono rounded-md border border-input bg-transparent focus:outline-none focus:ring-2 focus:ring-primary disabled:opacity-50 resize-y"
              placeholder={
                pendingFile
                  ? t("terminal.filePending")
                  : enterToSend
                  ? t("terminal.placeholderEnterToSend")
                  : hexMode
                  ? t("terminal.placeholderHex")
                  : t("terminal.placeholder")
              }
              value={input}
              onChange={(e) => {
                // 用户手动改动输入即退出历史浏览态
                historyIndexRef.current = -1;
                setInput(e.target.value);
              }}
              onKeyDown={handleInputKeyDown}
              onBlur={() => autocomplete.dismiss()}
              onContextMenu={handleInputContextMenu}
              disabled={!!pendingFile || isSending}
            />

            {/* 字符/字节数指示器 */}
            <div className="absolute bottom-1 right-2 text-xs text-muted-foreground tabular-nums pointer-events-none">
              {hexMode
                ? `${Math.floor(input.replace(/\s+/g, '').length / 2)} ${t("terminal.bytes")}`
                : `${input.length} ${t("terminal.chars")}`
              }
            </div>
          </div>

          {/* AT 命令候选面板 */}
          <AtAutocompletePanel
            visible={autocomplete.isOpen}
            candidates={autocomplete.candidates}
            selectedIndex={autocomplete.selectedIndex}
            onSelect={applyCandidate}
          />

          {/* 历史命令列表面板（Ctrl+↑ 触发） */}
          {historyListOpen && (
            <div className="absolute bottom-full mb-1 left-0 w-full bg-popover border border-border rounded-md shadow-lg overflow-hidden z-50">
              {/* 搜索框 */}
              <div className="flex items-center gap-2 px-3 py-2 border-b border-border/50 bg-secondary/20">
                <Search className="w-3.5 h-3.5 text-muted-foreground shrink-0" />
                <input
                  ref={historySearchRef}
                  type="text"
                  value={historyFilter}
                  onChange={e => {
                    setHistoryFilter(e.target.value);
                    setHistoryListIndex(0);
                  }}
                  className="flex-1 bg-transparent outline-none text-sm placeholder:text-muted-foreground/60"
                  placeholder={t("terminal.historySearchPlaceholder")}
                  onKeyDown={e => {
                    e.stopPropagation();
                    if (e.key === "Escape") {
                      e.preventDefault();
                      setHistoryListOpen(false);
                      setHistoryFilter("");
                      requestAnimationFrame(() => inputRef.current?.focus());
                    } else if (e.key === "ArrowUp") {
                      e.preventDefault();
                      setHistoryListIndex(prev => Math.max(0, prev - 1));
                    } else if (e.key === "ArrowDown") {
                      e.preventDefault();
                      setHistoryListIndex(prev => Math.min(filteredHistory.length - 1, prev + 1));
                    } else if (e.key === "Enter") {
                      e.preventDefault();
                      const cmd = filteredHistory[historyListIndex];
                      if (cmd !== undefined) selectHistoryItem(cmd);
                    }
                  }}
                />
                <span className="text-xs text-muted-foreground shrink-0">
                  {filteredHistory.length}
                </span>
              </div>
              {/* 历史列表 */}
              <div className="max-h-48 overflow-y-auto custom-scrollbar">
                {filteredHistory.length === 0 ? (
                  <div className="px-3 py-4 text-center text-sm text-muted-foreground">
                    {t("terminal.historyEmpty")}
                  </div>
                ) : filteredHistory.map((cmd, idx) => (
                  <button
                    key={idx}
                    ref={el => { historyItemRefs.current[idx] = el; }}
                    type="button"
                    className={`w-full text-left px-3 py-2 text-sm font-mono border-b border-border/50 last:border-b-0 transition-colors truncate ${
                      idx === historyListIndex ? "bg-primary/10 text-primary font-medium" : "hover:bg-secondary/60"
                    }`}
                    onMouseDown={e => e.preventDefault()}
                    onClick={() => selectHistoryItem(cmd)}
                    onMouseEnter={() => setHistoryListIndex(idx)}
                  >
                    {cmd}
                  </button>
                ))}
              </div>
              {/* 底部提示 */}
              <div className="px-3 py-1.5 bg-secondary/30 text-xs text-muted-foreground border-t border-border flex gap-4">
                <span>↑↓ {t("terminal.historyNavHint")}</span>
                <span>Enter {t("terminal.historySelectHint")}</span>
                <span>Esc {t("terminal.historyCloseHint")}</span>
              </div>
            </div>
          )}

          <button
            type="button"
            className={cn(
              "h-9 px-4 inline-flex items-center gap-2 text-sm font-medium rounded-md disabled:opacity-50 mt-0.5",
              isSending ? "bg-destructive hover:bg-destructive/90 text-destructive-foreground" : "btn-connect"
            )}
            onClick={() => {
              if (isSending) {
                if (sendTargetRef.current) void cancelFileSend(sendTargetRef.current);
              } else {
                void (pendingFile ? handleSendFile() : handleManualSend());
              }
            }}
            disabled={!isConnected || (!isSending && !input && !pendingFile)}
          >
            {isSending ? (
              <>
                <Square className="w-4 h-4" />
                {t("terminal.cancel")}
              </>
            ) : (
              <>
                <Send className="w-4 h-4" />
                {pendingFile ? t("terminal.sendFile") : t("terminal.send")}
              </>
            )}
          </button>
        </div>
        {errorMsg && <p className="text-xs text-destructive">{errorMsg}</p>}
      </div>

      {/* 终端右键菜单 */}
      {contextMenu && (
        <TerminalContextMenu
          x={contextMenu.x}
          y={contextMenu.y}
          items={getContextMenuItems()}
          onClose={() => setContextMenu(null)}
        />
      )}

      {/* 保存命令对话框 */}
      {saveDialogCommand && (
        <SaveCommandDialog
          command={saveDialogCommand}
          onClose={() => setSaveDialogCommand(null)}
          onSaved={() => {
            void refreshCommandLib();
          }}
        />
      )}

      {/* P1/P2 数据对比弹窗 */}
      <DiffDialog
        open={diffDialogOpen}
        onOpenChange={setDiffDialogOpen}
        p1Messages={p1Messages}
        p2Messages={p2Messages}
      />
    </div>
  );
};

export default DataTerminal;
