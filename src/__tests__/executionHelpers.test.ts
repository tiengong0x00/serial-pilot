import { describe, it, expect } from 'vitest';
import { textToBytes, appendLineEnding } from '@/lib/testCaseUtils';

describe('串口数据处理辅助函数', () => {
  describe('textToBytes', () => {
    it('应将 UTF-8 文本转换为字节数组', () => {
      const result = textToBytes('AT', 'utf8');
      expect(result).toBeInstanceOf(Uint8Array);
      expect(Array.from(result)).toEqual([65, 84]); // 'A' = 0x41, 'T' = 0x54
    });

    it('应处理中文 UTF-8 编码', () => {
      const result = textToBytes('测试', 'utf8');
      expect(result).toBeInstanceOf(Uint8Array);
      expect(result.length).toBeGreaterThan(2); // 中文字符多字节
    });

    it('应将 HEX 字符串转换为字节数组', () => {
      const result = textToBytes('414243', 'hex');
      expect(Array.from(result)).toEqual([0x41, 0x42, 0x43]); // ABC
    });

    it('HEX 转换应忽略空格', () => {
      const result = textToBytes('41 42 43', 'hex');
      expect(Array.from(result)).toEqual([0x41, 0x42, 0x43]);
    });

    it('HEX 转换应处理小写', () => {
      const result = textToBytes('ff00aa', 'hex');
      expect(Array.from(result)).toEqual([0xff, 0x00, 0xaa]);
    });

    it('HEX 转换应处理混合大小写', () => {
      const result = textToBytes('aAbBcC', 'hex');
      expect(Array.from(result)).toEqual([0xaa, 0xbb, 0xcc]);
    });
  });

  describe('appendLineEnding', () => {
    it('none 应不添加行结束符', () => {
      expect(appendLineEnding('AT', 'none')).toBe('AT');
    });

    it('lf 应添加 LF (\\n)', () => {
      expect(appendLineEnding('AT', 'lf')).toBe('AT\n');
    });

    it('cr 应添加 CR (\\r)', () => {
      expect(appendLineEnding('AT', 'cr')).toBe('AT\r');
    });

    it('crlf 应添加 CRLF (\\r\\n)', () => {
      expect(appendLineEnding('AT', 'crlf')).toBe('AT\r\n');
    });

    it('应处理空字符串', () => {
      expect(appendLineEnding('', 'crlf')).toBe('\r\n');
      expect(appendLineEnding('', 'none')).toBe('');
    });

    it('应处理已包含换行符的文本', () => {
      expect(appendLineEnding('AT\n', 'lf')).toBe('AT\n\n');
    });

    it('多行正文：中间的换行也应替换成所选结束符（而不仅是末尾追加）', () => {
      expect(appendLineEnding('AT1\nAT2\nAT3', 'crlf')).toBe('AT1\r\nAT2\r\nAT3\r\n');
      expect(appendLineEnding('AT1\nAT2', 'cr')).toBe('AT1\rAT2\r');
    });

    it('多行正文中已有 \\r\\n 或 \\r，也应统一归一化为所选结束符', () => {
      expect(appendLineEnding('AT1\r\nAT2\rAT3', 'lf')).toBe('AT1\nAT2\nAT3\n');
    });

    it('none 时多行正文原样保留，不做任何替换', () => {
      expect(appendLineEnding('AT1\nAT2\r\nAT3', 'none')).toBe('AT1\nAT2\r\nAT3');
    });
  });
});
