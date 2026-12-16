import { describe, it, expect } from 'vitest';
import type { TerminalMessage } from '@/types/serial';
import {
  formatMessageLine,
  formatMessageRange,
  formatAllMessages,
  buildSelectionCopyText,
  type CopyFormatOptions,
} from '@/lib/terminalCopy';

function makeMsg(i: number, overrides: Partial<TerminalMessage> = {}): TerminalMessage {
  return {
    id: `m${i}`,
    type: 'RX',
    port_label: 'P1',
    timestamp: i,
    data: [],
    text: `line-${i}`,
    ...overrides,
  } as unknown as TerminalMessage;
}

function makeMessages(n: number): TerminalMessage[] {
  return Array.from({ length: n }, (_, i) => makeMsg(i));
}

const baseOpts: CopyFormatOptions = {
  showTimestamp: false,
  showPort: false,
  renderContent: (m) => (m as unknown as { text: string }).text,
  formatTimestamp: (ts) => `T${ts}`,
};

describe('formatMessageLine', () => {
  it('不显示时间戳和端口时只输出正文', () => {
    expect(formatMessageLine(makeMsg(1), baseOpts)).toBe('line-1');
  });

  it('显示时间戳时带 [时间] 和 [类型]，顺序与屏幕一致', () => {
    const opts = { ...baseOpts, showTimestamp: true, showPort: true };
    expect(formatMessageLine(makeMsg(3, { type: 'TX' } as Partial<TerminalMessage>), opts)).toBe(
      '[T3] [P1] [TX] line-3',
    );
  });

  it('只显示端口时不带类型标记', () => {
    const opts = { ...baseOpts, showPort: true };
    expect(formatMessageLine(makeMsg(2), opts)).toBe('[P1] line-2');
  });
});

describe('formatMessageRange / formatAllMessages', () => {
  it('空数组返回空字符串', () => {
    expect(formatAllMessages([], baseOpts)).toBe('');
  });

  it('闭区间且越界自动裁剪', () => {
    const msgs = makeMessages(5);
    expect(formatMessageRange(msgs, 3, 100, baseOpts)).toBe('line-3\nline-4');
    expect(formatMessageRange(msgs, -5, 1, baseOpts)).toBe('line-0\nline-1');
  });

  it('起止颠倒时自动归一化', () => {
    const msgs = makeMessages(5);
    expect(formatMessageRange(msgs, 2, 0, baseOpts)).toBe('line-0\nline-1\nline-2');
  });

  it('几万行全选复制不丢行（虚拟滚动截断的回归用例）', () => {
    const msgs = makeMessages(50000);
    const text = formatAllMessages(msgs, baseOpts);
    const lines = text.split('\n');
    expect(lines).toHaveLength(50000);
    expect(lines[0]).toBe('line-0');
    expect(lines[49999]).toBe('line-49999');
  });
});

describe('buildSelectionCopyText', () => {
  const msgs = makeMessages(1000);

  it('同一行选区返回 null，交给浏览器默认复制', () => {
    expect(
      buildSelectionCopyText(msgs, { startIndex: 5, endIndex: 5, startText: 'a', endText: 'a' }, baseOpts),
    ).toBeNull();
  });

  it('相邻两行只拼接首尾部分', () => {
    expect(
      buildSelectionCopyText(msgs, { startIndex: 5, endIndex: 6, startText: 'ne-5', endText: 'li' }, baseOpts),
    ).toBe('ne-5\nli');
  });

  it('跨屏拖选：首尾取部分，中间行从数据生成', () => {
    const text = buildSelectionCopyText(
      msgs,
      { startIndex: 10, endIndex: 900, startText: '-10', endText: 'line-9' },
      baseOpts,
    )!;
    const lines = text.split('\n');
    expect(lines).toHaveLength(891);
    expect(lines[0]).toBe('-10');
    expect(lines[1]).toBe('line-11');
    expect(lines[889]).toBe('line-899');
    expect(lines[890]).toBe('line-9');
  });

  it('起止颠倒时交换首尾文本', () => {
    expect(
      buildSelectionCopyText(msgs, { startIndex: 7, endIndex: 5, startText: 'END', endText: 'START' }, baseOpts),
    ).toBe('START\nline-6\nEND');
  });
});
