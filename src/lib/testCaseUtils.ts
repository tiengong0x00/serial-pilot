/**
 * 测试用例工具函数 (v1 模型)
 * - ID 生成
 * - 类型守卫（区分命令三类型 / 命令 vs 用例）
 * - 树遍历与查找（基于 children 统一子项列表）
 * - 默认对象工厂
 * - 序列化与旧格式迁移
 * - 串口数据处理、变量提取/替换、校验匹配
 */

import type {
  TestCase,
  RootTestCase,
  TestCommand,
  StandardCommand,
  UrcGuardCommand,
  ScriptCommand,
  CaseChild,
  CommandType,
  TestCaseFile,
  ExtractConfig,
  MatchMode,
  ValidationType,
  DataFormat,
} from '@/types/testCase';

// ============ ID 生成 ============
let idCounter = 0;

/** 生成唯一 ID（时间戳 + 自增计数，避免同毫秒冲突） */
export function genId(prefix: 'case' | 'cmd'): string {
  idCounter += 1;
  return `${prefix}_${Date.now().toString(36)}_${idCounter.toString(36)}`;
}

// ============ 类型守卫 ============
/** 是否为用例（否则为命令） */
export function isCase(child: CaseChild): child is TestCase {
  return 'children' in child;
}

/** 是否为命令 */
export function isCommand(child: CaseChild): child is TestCommand {
  return !isCase(child);
}

export function isStandardCommand(cmd: TestCommand): cmd is StandardCommand {
  return cmd.type === 'command';
}

export function isUrcGuard(cmd: TestCommand): cmd is UrcGuardCommand {
  return cmd.type === 'urc-guard';
}

export function isScriptCommand(cmd: TestCommand): cmd is ScriptCommand {
  return cmd.type === 'script';
}

// ============ 默认对象工厂 ============
export function createCommand(type: CommandType = 'command'): TestCommand {
  const base = {
    id: genId('cmd'),
    name: '',
    description: '',
    content: '',
    dataFormat: 'utf8' as const,
    lineEnding: 'crlf' as const,
    delay: 0,
    selected: true,               // v1: 默认勾选执行
    status: 'pending' as const,
  };

  if (type === 'urc-guard') {
    return {
      ...base,
      type: 'urc-guard',
      pattern: '',
      matchMode: 'contains',
      scope: 'case',
      action: 'fail-current',
      rearm: 'continuous',
    };
  }

  if (type === 'script') {
    return {
      ...base,
      type: 'script',
      scriptPath: '',
      command: '',
      timeout: 30000,
      onFailure: 'abort',
    };
  }

  // 普通命令
  return {
    ...base,
    type: 'command',
    repeatCount: 1,
    successThreshold: 1,
    stopWhenReached: true,
    timeout: 2000,
    validation: true,
    validationPattern: 'OK',
    validationMode: 'contains',
    onFailure: 'abort',
  };
}

/**
 * 命令类型转换：保留通用字段（id/name/description/content/dataFormat等），
 * 用目标类型默认值填充专属字段，尽量复用可共享字段（如 pattern/matchMode/timeout/extractConfig）。
 */
export function convertCommandType(source: TestCommand, targetType: CommandType): TestCommand {
  // 创建目标类型的默认命令
  const target = createCommand(targetType);

  // 保留通用字段（BaseCommand）
  target.id = source.id;
  target.name = source.name || '';
  target.description = source.description || '';
  target.content = source.content || '';
  target.dataFormat = source.dataFormat;
  target.lineEnding = source.lineEnding;
  target.delay = source.delay;
  target.selected = source.selected;
  target.status = source.status;

  // 尝试保留跨类型可共享的字段
  // pattern/matchMode（command ↔ urc-guard 互转时保留）
  if ('pattern' in source && 'pattern' in target) {
    target.pattern = source.pattern;
  }
  if ('matchMode' in source && 'matchMode' in target) {
    target.matchMode = source.matchMode;
  }

  // timeout（command 独有，仅在转为 command 时保留源的 timeout）
  if ('timeout' in source && 'timeout' in target) {
    target.timeout = source.timeout;
  }

  // extractConfig（两种类型都支持，优先保留）
  if ('extractConfig' in source && source.extractConfig) {
    (target as any).extractConfig = source.extractConfig;
  }

  // onFailure（仅 command 支持）
  if ('onFailure' in source && 'onFailure' in target) {
    target.onFailure = source.onFailure;
  }

  return target;
}

export function createCase(name = 'New Case'): TestCase {
  return {
    id: genId('case'),
    name,
    description: '',
    children: [],
    runCount: 1,
    onFailure: 'abort',
    maxSelfRetries: 1,
    selected: true,               // v1: 默认勾选执行
    isExpanded: true,
    status: 'pending',
  };
}

export function createRootCase(name = 'New Test'): RootTestCase {
  return {
    ...createCase(name),
    targetPort: undefined, // 自动模式（新建根用例默认AUTO）
  };
}

// ============ 树遍历 ============
/** 深度优先遍历所有用例（含子用例），回调返回 false 可提前终止 */
export function walkCases(
  cases: TestCase[],
  fn: (c: TestCase, parent: TestCase | null) => void | boolean,
  parent: TestCase | null = null,
): boolean {
  for (const c of cases) {
    if (fn(c, parent) === false) return false;
    // 递归遍历子用例（从 children 中筛选）
    const subCases = c.children.filter(isCase);
    if (!walkCases(subCases, fn, c)) return false;
  }
  return true;
}

/** 按 ID 查找用例（在整个树中） */
export function findCase(cases: TestCase[], id: string): TestCase | null {
  let found: TestCase | null = null;
  walkCases(cases, (c) => {
    if (c.id === id) {
      found = c;
      return false;
    }
  });
  return found;
}

/** 查找用例的父用例（返回 null 表示该用例是顶层用例） */
export function findParentCase(cases: TestCase[], childId: string): TestCase | null {
  let parent: TestCase | null = null;
  walkCases(cases, (c) => {
    // 检查 children 中是否有该 ID 的子用例
    const hasChild = c.children.some((child) => !('type' in child) && child.id === childId);
    if (hasChild) {
      parent = c;
      return false; // 找到，停止遍历
    }
  });
  return parent;
}

/** 按 ID 查找命令及其所属用例（递归搜索 children） */
export function findCommand(
  cases: TestCase[],
  cmdId: string,
): { command: TestCommand; owner: TestCase } | null {
  let result: { command: TestCommand; owner: TestCase } | null = null;
  walkCases(cases, (c) => {
    const cmd = c.children.find((child) => isCommand(child) && child.id === cmdId);
    if (cmd && isCommand(cmd)) {
      result = { command: cmd, owner: c };
      return false;
    }
  });
  return result;
}

// ============ 遗留 urc-wait 归一化 ============
/**
 * 将遗留的 urc-wait 命令归一化为 command。
 * urc-wait 已废弃：异步命令用长超时的普通命令 + 自定义校验等待响应。
 * 字段映射：
 * - onTimeout='fail'     → validation=true（等不到即失败）
 * - onTimeout='continue' → validation=false（响应可有可无，总是成功）
 */
function normalizeLegacyUrcWait(cmd: any): any {
  if (!cmd || cmd.type !== 'urc-wait') return cmd;

  const shouldValidate = cmd.onTimeout === 'fail';
  const {
    pattern,
    matchMode,
    onTimeout: _onTimeout,
    ...base
  } = cmd;

  return {
    ...base,
    type: 'command',
    repeatCount: 1,
    successThreshold: 1,
    stopWhenReached: true,
    timeout: cmd.timeout ?? 10000,
    validation: shouldValidate ? true : false,
    validationPattern: shouldValidate ? pattern ?? '' : '',
    validationMode: shouldValidate ? matchMode ?? 'contains' : 'contains',
    onFailure: shouldValidate ? cmd.onFailure ?? 'continue' : 'continue',
  };
}

// ============ 导入时补齐默认值 ============
/**
 * 为导入的命令补齐缺失字段（手写 / AI 生成的 JSON 常只填关键项）。
 * 用 `?? 默认` 保留已有值（含 false / 0 等合法值），仅填补 undefined / null。
 * 默认值与 createCommand 保持一致，确保执行引擎读到的字段始终有效。
 */
export function withCommandDefaults(cmd: any): TestCommand {
  const base = {
    id: cmd.id || genId('cmd'),
    name: cmd.name ?? '',
    description: cmd.description ?? '',
    content: cmd.content ?? '',
    dataFormat: cmd.dataFormat ?? 'utf8',
    lineEnding: cmd.lineEnding ?? 'crlf',
    // 兼容旧字段：优先 delay，回退旧 postDelay / attemptInterval
    delay: cmd.delay ?? cmd.postDelay ?? cmd.attemptInterval ?? 0,
    selected: cmd.selected ?? true,
    status: 'pending' as const,
  };

  if (cmd.type === 'urc-guard') {
    return {
      ...cmd,
      ...base,
      type: 'urc-guard',
      pattern: cmd.pattern ?? '',
      matchMode: cmd.matchMode ?? 'contains',
      scope: cmd.scope ?? 'case',
      action: cmd.action ?? 'fail-current',
      rearm: cmd.rearm ?? 'continuous',
      jumpTargetId: cmd.jumpTargetId ?? undefined,
      jumpMode: cmd.jumpMode ?? 'goto',
    };
  }

  if (cmd.type === 'script') {
    return {
      ...cmd,
      ...base,
      type: 'script',
      scriptPath: cmd.scriptPath ?? '',
      command: cmd.command ?? '',
      timeout: cmd.timeout ?? 30000,
      onFailure: cmd.onFailure ?? 'abort',
    };
  }

  // 标准命令（默认）
  // 兼容 v0.4.x: validation 从 'standard'|'custom'|'none' 迁移到 boolean
  let validation = cmd.validation ?? true;
  let validationPattern = cmd.validationPattern ?? '';

  if (typeof cmd.validation === 'string') {
    // 旧版本: 'none' -> false, 'standard'|'custom' -> true
    validation = cmd.validation !== 'none';
    // 'standard' 默认匹配 OK
    if (cmd.validation === 'standard' && !cmd.validationPattern) {
      validationPattern = 'OK';
    }
  }

  return {
    ...cmd,
    ...base,
    type: 'command',
    repeatCount: cmd.repeatCount ?? 1,
    successThreshold: cmd.successThreshold ?? 1,
    stopWhenReached: cmd.stopWhenReached ?? true,
    timeout: cmd.timeout ?? 2000,
    validation,
    validationPattern,
    validationMode: cmd.validationMode ?? 'contains',
    onFailure: cmd.onFailure ?? 'abort',
    gotoTargetId: cmd.gotoTargetId ?? undefined,
  };
}

/** 为导入的用例补齐缺失字段（不含 children，由 reassignIds 递归处理） */
function withCaseDefaults(c: any): TestCase {
  return {
    ...c,
    name: c.name ?? 'Unnamed Case',
    description: c.description ?? '',
    runCount: c.runCount ?? 1,
    onFailure: c.onFailure ?? 'abort',
    maxSelfRetries: c.maxSelfRetries ?? 1,
    isExpanded: c.isExpanded ?? true,
  };
}

// ============ ID 重分配（导入时避免冲突） ============
/**
 * 递归为用例及其子项分配全新 ID，归一化遗留命令类型，并补齐缺失默认值。
 * @param isRoot 是否为根用例（根用例需保证 targetPort 存在）
 */
export function reassignIds(c: TestCase, isRoot = true): TestCase {
  const newCaseId = genId('case');
  const newChildren = c.children.map((child) => {
    if (isCase(child)) {
      return reassignIds(child, false); // 递归处理子用例
    } else {
      // 归一化遗留 urc-wait，补齐默认值，再重新分配 ID
      return { ...withCommandDefaults(normalizeLegacyUrcWait(child)), id: genId('cmd') };
    }
  });

  const withDefaults = withCaseDefaults(c);

  return {
    ...withDefaults,
    // 根用例保证 targetPort 存在（执行引擎依赖它做端口校验）
    ...(isRoot ? { targetPort: (c as any).targetPort ?? 'P1' } : {}),
    id: newCaseId,
    children: newChildren,
    status: 'pending',
    selected: isRoot ? true : (c.selected ?? false), // 根用例强制启用，子用例保留导入值
  };
}

// ============ 序列化 ============
export function exportToFile(rootCase: RootTestCase): TestCaseFile {
  return {
    version: '2.0',
    createdAt: new Date().toISOString(),
    rootCase,
  };
}

/** 解析并校验导入的 JSON，重分配 ID，迁移旧格式 */
export function parseImportFile(json: string): TestCase[] {
  const data = JSON.parse(json) as unknown;
  if (typeof data !== 'object' || data === null) {
    throw new Error('Invalid JSON format');
  }

  const file = data as Partial<TestCaseFile>;

  // v2 格式（单根）
  if (file.version === '2.0' && file.rootCase) {
    return [reassignIds(file.rootCase)];
  }

  // v1 格式（旧多根）迁移
  if (Array.isArray((file as any).testCases)) {
    const legacyCases = (file as any).testCases as any[];
    return legacyCases.map((c) => reassignIds(migrateLegacyCase(c)));
  }

  throw new Error('Unrecognized file format');
}

// ============ 旧格式迁移（v1 -> v2） ============
/** 将旧命令迁移为新命令（丢弃 jumpConfig，映射字段） */
function migrateLegacyCommand(old: any): TestCommand {
  const base = {
    id: old.id || genId('cmd'),
    name: old.name || '',
    description: old.description || '',
    content: old.command ?? old.content ?? '',
    dataFormat: (old.dataFormat === 'hex' ? 'hex' : 'utf8') as 'utf8' | 'hex',
    lineEnding: old.lineEnding || 'crlf',
    // 旧格式的重发间隔/后置延时映射到统一的命令延时
    delay: old.retryDelay ?? old.postDelay ?? 0,
    selected: old.selected ?? true,
    status: 'pending' as const,
  };

  // 旧 urc 类型 -> urc-guard
  if (old.type === 'urc') {
    return {
      ...base,
      type: 'urc-guard',
      pattern: old.urcPattern || '',
      matchMode: old.urcMatchMode || 'contains',
      scope: 'case',
      action: 'fail-current',
      rearm: old.urcListenMode === 'once' ? 'once' : 'continuous',
    };
  }

  // 旧 execution 类型 -> command
  // 校验方法映射：contains/equals/regex -> 启用, none -> 不启用
  let validation: ValidationType = true;
  let validationMode: MatchMode = 'contains';
  if (old.validationMethod === 'none') {
    validation = false;
  } else if (old.validationMethod) {
    validation = true;
    validationMode = old.validationMethod === 'equals' ? 'exact' : old.validationMethod;
  }

  return {
    ...base,
    type: 'command',
    repeatCount: 1,
    successThreshold: 1,
    stopWhenReached: true,
    timeout: old.waitTime ?? 2000,
    validation,
    validationPattern: old.validationPattern || old.expectedResponse || '',
    validationMode,
    onFailure: old.stopOnFailure === false ? 'continue' : 'abort',
    extractConfig: old.dataParseConfig?.enabled
      ? {
          enabled: true,
          parseType: old.dataParseConfig.parseType,
          parsePattern: old.dataParseConfig.parsePattern,
          parameterMap: old.dataParseConfig.parameterMap || {},
        }
      : undefined,
  };
}

/** 将旧用例迁移为新用例（commands + subCases 合并为 children） */
function migrateLegacyCase(old: any): TestCase {
  const commands: CaseChild[] = (old.commands || []).map(migrateLegacyCommand);
  const subCases: CaseChild[] = (old.subCases || []).map(migrateLegacyCase);

  return {
    id: old.id || genId('case'),
    name: old.name || 'Unnamed Case',
    description: old.description || '',
    children: [...commands, ...subCases],
    runCount: old.runCount ?? 1,
    onFailure: old.failureStrategy === 'continue' ? 'continue' : 'abort',
    maxSelfRetries: 1,
    selected: old.selected ?? true,
    isExpanded: old.isExpanded ?? true,
    status: 'pending',
  };
}

// ============ 串口数据处理 ============
/** 文本转 Uint8Array（UTF-8 或 HEX） */
export function textToBytes(text: string, format: 'utf8' | 'hex'): Uint8Array {
  if (format === 'hex') {
    const hex = text.replace(/\s/g, '');
    const bytes = new Uint8Array(Math.floor(hex.length / 2));
    for (let i = 0; i < hex.length; i += 2) {
      bytes[i / 2] = parseInt(hex.substring(i, i + 2), 16);
    }
    return bytes;
  }
  const encoder = new TextEncoder();
  return encoder.encode(text);
}

/**
 * 添加行结束符：末尾追加所选结束符，并把正文中已有的换行（\n、\r\n、\r）
 * 统一替换成同一种结束符，保证多行命令每一行都用用户选择的结束符发送。
 * lineEnding 为 'none' 时不做任何改动，原样发送（含中间的 \n）。
 */
export function appendLineEnding(text: string, lineEnding: 'none' | 'lf' | 'cr' | 'crlf'): string {
  if (lineEnding === 'none') return text;
  const sep = lineEnding === 'lf' ? '\n' : lineEnding === 'cr' ? '\r' : '\r\n';
  const normalized = text.replace(/\r\n|\r|\n/g, '\n');
  return normalized.split('\n').join(sep) + sep;
}

// ============ 变量提取与替换 ============

/** 可见 ASCII 字符集（用于 str 模式） */
const STR_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';

/** 随机整数 [0, max) */
function randInt(max: number): number {
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    return crypto.getRandomValues(new Uint32Array(1))[0] % max;
  }
  return Math.floor(Math.random() * max);
}

/** 生成 N 个随机可见字符 */
function genRandStr(n: number): string {
  let out = '';
  for (let i = 0; i < n; i++) {
    out += STR_CHARS[randInt(STR_CHARS.length)];
  }
  return out;
}

/** 生成 N 字节随机数据，输出为 2N 个大写 HEX 字符 */
function genRandHex(nBytes: number): string {
  const bytes = new Uint8Array(nBytes);
  if (typeof crypto !== 'undefined' && crypto.getRandomValues) {
    crypto.getRandomValues(bytes);
  } else {
    for (let i = 0; i < nBytes; i++) {
      bytes[i] = Math.floor(Math.random() * 256);
    }
  }
  return Array.from(bytes, (b) => b.toString(16).toUpperCase().padStart(2, '0')).join('');
}

/**
 * 变量替换：
 * 1) ${varName}          —— 提取型变量，从字典查表替换
 * 2) ${rand:str:N}       —— 生成 N 个随机可见字符
 * 3) ${rand:hex:N}       —— 生成 N 字节随机数据，输出 2N 个大写 HEX 字符
 * 4) ${seq:start:step}   —— 序列生成器，每次调用自增（start 起始值，step 步长）
 * 5) ${seq:start:step:max} —— 带上限的序列生成器（达到 max 后保持）
 *
 * 生成型函数变量每次调用都重新生成（压测重复发送时每次不同）。
 * 先做字典替换再做函数展开：这样长度参数也可用提取变量，
 * 例如 ${rand:hex:${len}} 会先把 ${len} 替换成数字再生成对应长度随机数据。
 *
 * 序列计数器每轮用例重置（用例 runCount 的每一轮都从初始值开始）。
 */
/**
 * 替换变量结果
 */
export interface ReplaceResult {
  text: string;
  counterUpdates: Array<{ key: string; value: number }>;
}

/**
 * 变量替换
 * @param returnUpdates 如果为 true，不直接修改 sequenceCounters，而是返回更新信息（用于 Zustand + Immer）
 */
export function replaceVariables(
  text: string,
  variables: Record<string, string>,
  sequenceCounters?: Map<string, number>,
): string;
export function replaceVariables(
  text: string,
  variables: Record<string, string>,
  sequenceCounters: Map<string, number> | undefined,
  returnUpdates: true,
): ReplaceResult;
export function replaceVariables(
  text: string,
  variables: Record<string, string>,
  sequenceCounters?: Map<string, number>,
  returnUpdates?: boolean,
): string | ReplaceResult {
  const counterUpdates: Array<{ key: string; value: number }> = [];

  // 1) 提取型变量字典替换
  let result = text;
  for (const [key, value] of Object.entries(variables)) {
    result = result.replace(new RegExp(`\\$\\{${key}\\}`, 'g'), value);
  }

  // 2) 序列生成器 ${seq:start:step} 或 ${seq:start:step:max}
  if (sequenceCounters) {
    result = result.replace(
      /\$\{seq:(-?\d+):(-?\d+)(?::(-?\d+))?\}/g,
      (_match, startStr, stepStr, maxStr) => {
        const start = parseInt(startStr, 10);
        const step = parseInt(stepStr, 10);
        const max = maxStr ? parseInt(maxStr, 10) : undefined;

        // 计数器 key：包含完整参数以区分不同序列
        const key = `seq:${start}:${step}${max !== undefined ? ':' + max : ''}`;

        // 获取当前值（首次使用则为起始值）
        const current = sequenceCounters.has(key) ? sequenceCounters.get(key)! : start;

        // 检查上限
        let returnValue: string;
        if (max !== undefined && current > max) {
          returnValue = String(max);  // 达到上限，返回最大值
        } else {
          returnValue = String(current);
        }

        // 计算下次值
        const nextValue = current + step;

        if (returnUpdates) {
          // 新模式：不直接修改 Map，返回更新信息（用于 Zustand + Immer）
          counterUpdates.push({ key, value: nextValue });
        } else {
          // 旧模式：直接修改 Map（用于测试和非 Zustand 场景）
          sequenceCounters.set(key, nextValue);
        }

        return returnValue;
      }
    );
  }

  // 3) 生成型函数变量 ${rand:str:N} / ${rand:hex:N}
  result = result.replace(/\$\{rand:(str|hex):(\d+)\}/g, (_match, kind: string, lenStr: string) => {
    const n = parseInt(lenStr, 10);
    if (n <= 0) return '';
    return kind === 'hex' ? genRandHex(n) : genRandStr(n);
  });

  if (returnUpdates) {
    return { text: result, counterUpdates };
  }
  return result;
}

/** 数据提取到变量（regex 或 split） */
export function extractVariables(
  text: string,
  config: ExtractConfig,
): Record<string, string> {
  const extracted: Record<string, string> = {};
  if (!config.enabled) return extracted;

  try {
    if (config.parseType === 'regex') {
      const regex = new RegExp(config.parsePattern);
      const match = regex.exec(text);
      if (match) {
        for (const [paramName, groupIndex] of Object.entries(config.parameterMap)) {
          const index = parseInt(groupIndex, 10);
          if (match[index] !== undefined) {
            extracted[paramName] = match[index];
          }
        }
      }
    } else {
      const parts = text.split(config.parsePattern);
      for (const [paramName, indexStr] of Object.entries(config.parameterMap)) {
        const index = parseInt(indexStr, 10);
        if (parts[index] !== undefined) {
          extracted[paramName] = parts[index].trim();
        }
      }
    }
  } catch {
    // 提取失败返回空对象
  }

  return extracted;
}

// ============ 校验与匹配 ============
/** 校验响应（validation=true启用校验, false不校验） */
export function validateResponse(
  response: string,
  validation: ValidationType,
  pattern?: string,
  mode: MatchMode = 'contains',
  format: DataFormat = 'utf8',
): { valid: boolean; error?: string } {
  if (!validation) return { valid: true };

  // 启用校验
  if (!pattern) return { valid: false, error: 'Missing validation pattern' };
  return { valid: matchPattern(response, pattern, mode, format) };
}

/** 通用模式匹配（用于自定义校验和 URC 匹配） */
export function matchPattern(
  data: string,
  pattern: string,
  mode: MatchMode,
  format: DataFormat = 'utf8',
): boolean {
  // 如果 pattern 是 hex 格式，先转换为 UTF-8 字符串
  let actualPattern = pattern;
  if (format === 'hex') {
    try {
      const cleaned = pattern.replace(/\s/g, '');
      // 检查是否为有效的 hex（偶数长度，只含 0-9A-Fa-f）
      if (cleaned.length % 2 !== 0 || !/^[0-9A-Fa-f]*$/.test(cleaned)) {
        return false;
      }
      const bytes = textToBytes(pattern, 'hex');
      const decoder = new TextDecoder('utf-8', { fatal: false });
      actualPattern = decoder.decode(bytes);
    } catch {
      // hex 解码失败，直接返回 false
      return false;
    }
  }

  switch (mode) {
    case 'contains':
      return data.includes(actualPattern);
    case 'exact':
      return data.trim() === actualPattern.trim();
    case 'startsWith':
      return data.trimStart().startsWith(actualPattern);
    case 'endsWith':
      return data.trimEnd().endsWith(actualPattern);
    case 'regex':
      try {
        return new RegExp(actualPattern).test(data);
      } catch {
        return false;
      }
    default:
      return false;
  }
}

// ============ 拖拽投影计算（支持 X+Y 双维度层级检测） ============

/** 扁平化节点（用于拖拽位置计算） */
export interface FlatNode {
  id: string;
  type: 'case' | 'command';
  depth: number;              // 层级深度（0 = 根层级的直接子项）
  parentId: string | null;    // 父节点 ID（根层级子项的 parentId 是 root.id）
  index: number;              // 在父节点 children 中的索引
  canHaveChildren: boolean;   // 是否可作为容器（命令不可以）
  isExpanded: boolean;        // 是否展开（影响可见性）
}

/** 投影位置（拖拽时计算的精确目标位置） */
export interface ProjectedPosition {
  parentId: string;           // 目标父节点 ID
  index: number;              // 在父节点 children 中的插入索引
  depth: number;              // 目标深度（用于显示插入线缩进）
  overId: string;             // 锚点节点 ID（用于显示插入线位置）
  offsetY: number;            // 插入线相对于锚点的 Y 偏移（像素）
}

/**
 * 将树扁平化为线性列表（仅包含可见节点）
 * @param children 根用例的 children（或任意用例的 children）
 * @param depth 起始深度（根层级的直接子项 = 0）
 * @param parentId 父节点 ID
 */
export function flattenTree(
  children: CaseChild[],
  depth = 0,
  parentId: string | null = null,
): FlatNode[] {
  const result: FlatNode[] = [];
  children.forEach((child, index) => {
    if (isCase(child)) {
      result.push({
        id: child.id,
        type: 'case',
        depth,
        parentId,
        index,
        canHaveChildren: true,
        isExpanded: child.isExpanded,
      });
      // 只有展开的用例才扁平化其子项
      if (child.isExpanded && child.children.length > 0) {
        result.push(...flattenTree(child.children, depth + 1, child.id));
      }
    } else {
      result.push({
        id: child.id,
        type: 'command',
        depth,
        parentId,
        index,
        canHaveChildren: false,
        isExpanded: false,
      });
    }
  });
  return result;
}

/**
 * 计算拖拽投影位置（基于 X+Y 坐标）
 * @param flatNodes 扁平化的可见节点列表
 * @param activeId 被拖动的节点 ID
 * @param overId 鼠标悬停的节点 ID
 * @param pointerX 鼠标 X 坐标（相对于视口）
 * @param pointerY 鼠标 Y 坐标（相对于视口）
 * @param overRect over 节点的 DOMRect
 * @param indentWidth 每层缩进宽度（像素，默认 24）
 */
export function getProjectedPosition(
  flatNodes: FlatNode[],
  activeId: string,
  overId: string,
  pointerX: number,
  pointerY: number,
  overRect: DOMRect,
  indentWidth = 24,
): ProjectedPosition | null {
  const activeNode = flatNodes.find((n) => n.id === activeId);
  const overNode = flatNodes.find((n) => n.id === overId);
  if (!activeNode || !overNode) return null;

  // 计算鼠标相对于 over 节点的位置
  const relativeY = pointerY - overRect.top;
  const relativeX = pointerX - overRect.left;
  const percent = relativeY / overRect.height;

  // 根据水平偏移计算目标深度
  const projectedDepth = Math.floor(relativeX / indentWidth);

  // 深度限制：
  // - 最小 = 0（根层级）
  // - 最大 = overNode.depth + 1（嵌套到 over 内部，仅当 over 可以有子项时）
  const maxDepth = overNode.canHaveChildren ? overNode.depth + 1 : overNode.depth;
  const targetDepth = Math.max(0, Math.min(projectedDepth, maxDepth));

  // 根据 Y 坐标百分比判断相对位置
  // over 节点的上半部分 = before，下半部分 = after
  // 如果 targetDepth 比 overNode.depth 深 1 层，强制为 inside（嵌套到 over 内部）
  const isBefore = percent < 0.5;

  if (targetDepth === overNode.depth + 1 && overNode.canHaveChildren) {
    // 嵌套到 over 节点内部（成为第一个子项）
    return {
      parentId: overId,
      index: 0,
      depth: targetDepth,
      overId,
      offsetY: isBefore ? 0 : overRect.height,
    };
  } else if (targetDepth === overNode.depth) {
    // 与 over 同层级，插入为兄弟
    return {
      parentId: overNode.parentId!,
      index: isBefore ? overNode.index : overNode.index + 1,
      depth: targetDepth,
      overId,
      offsetY: isBefore ? 0 : overRect.height,
    };
  } else {
    // 提升到更浅的层级
    // 需要向上查找目标深度的祖先节点
    const overIndex = flatNodes.findIndex((n) => n.id === overId);
    if (overIndex === -1) return null;

    // 向上查找第一个深度 <= targetDepth 的节点
    for (let i = overIndex; i >= 0; i--) {
      const node = flatNodes[i];
      if (node.depth === targetDepth) {
        // 找到同深度的节点，插入到它后面
        return {
          parentId: node.parentId!,
          index: node.index + 1,
          depth: targetDepth,
          overId: node.id,
          offsetY: overRect.height, // 插入线在找到的节点下方
        };
      } else if (node.depth < targetDepth) {
        // 深度已经小于目标，说明目标深度在 over 之上
        // 插入到这个更浅节点的后面
        return {
          parentId: node.parentId!,
          index: node.index + 1,
          depth: node.depth,
          overId: node.id,
          offsetY: overRect.height,
        };
      }
    }

    // 兜底：插入到根层级末尾（根层级子项的 parentId 即根用例 ID）
    const rootParentId = flatNodes[0]?.parentId;
    if (!rootParentId) return null;
    return {
      parentId: rootParentId,
      index: flatNodes.filter((n) => n.depth === 0).length,
      depth: 0,
      overId,
      offsetY: overRect.height,
    };
  }
}

/**
 * 获取深度约束（用于限制拖拽深度范围）
 * @param flatNodes 扁平化节点列表
 * @param overId 悬停节点 ID
 * @returns { min: 最小深度, max: 最大深度 }
 */
export function getDepthConstraints(
  flatNodes: FlatNode[],
  overId: string,
): { min: number; max: number } {
  const overNode = flatNodes.find((n) => n.id === overId);
  if (!overNode) return { min: 0, max: 0 };

  const maxDepth = overNode.canHaveChildren ? overNode.depth + 1 : overNode.depth;
  return { min: 0, max: maxDepth };
}

