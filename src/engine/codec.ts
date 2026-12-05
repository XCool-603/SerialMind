import { applyOrder, bigEndianBytes, bitsOf, parseHex, readBigEndian, toHex, undoOrder, type ByteOrder } from "./bytes";
import { CHECKSUM_ALGORITHMS, computeChecksum, checksumSize as checksumSizeOf, type ChecksumAlgorithm } from "./crc";
import { evalExpr } from "./expr";
import { messageLength, type PdlField, type PdlMessage, type PdlProtocol } from "./pdl";

/** 表达式里的中文长度字段名换成 ASCII 标识符（表达式解析器只认 [A-Za-z_]） */
function normalizeExpr(expr: string | undefined): string | undefined {
  if (!expr) return expr;
  return expr.replace(/数据长度|帧长度|长度字段|报文长度|长度/g, "len");
}
export interface DecodedField {
  field: PdlField;
  raw: number[];
  value: number | string | boolean;
  display: string;
  ok: boolean;
  /** 帧头/固定值不匹配时的说明 */
  error?: string;
}

export interface ResolvedField {
  field: PdlField;
  offset: number;
  size: number;
}

/**
 * 按帧长解算字段布局（支持变长：sizeExpr / offsetExpr）
 * vars: len（整帧长度）+ 已解出的字段值
 */
export function resolveLayout(msg: PdlMessage, frameLen: number, vars: Record<string, number> = {}): ResolvedField[] {
  const out: ResolvedField[] = [];
  const env: Record<string, number> = { len: frameLen, ...vars };
  let cursor = 0;
  for (const f of msg.fields) {
    if (f.offset < 0) continue;

    let size = f.size;
    if (f.sizeExpr) {
      const v = evalExpr(normalizeExpr(f.sizeExpr) as string, env);
      size = v === null ? 0 : Math.max(0, Math.round(v));
    }

    let offset: number;
    if (f.offsetExpr) {
      const v = evalExpr(normalizeExpr(f.offsetExpr) as string, env);
      offset = v === null ? cursor : Math.max(0, Math.round(v));
    } else if (f.offset >= cursor) {
      offset = f.offset;
    } else {
      // 前一个字段变长，后续字段跟着顺延
      offset = cursor;
    }

    out.push({ field: f, offset, size });
    // 注意：不要用字段名覆盖内置变量 len —— 长度字段通常就叫 len
    if (f.name !== "len" && !(f.name in env)) env[f.name] = 0;
    cursor = Math.max(cursor, offset + size);
  }
  return out;
}

/** 找校验字段 */
export function findChecksum(msg: PdlMessage): PdlField | undefined {
  return msg.fields.find((f) => f.type === "crc");
}

/** 组包：字段值 → 线序字节（含校验自动计算；支持变长） */
export function encodeMessage(
  proto: PdlProtocol,
  msg: PdlMessage,
  values: Record<string, number | string | boolean> = {},
): number[] {
  // 有「自动整帧长度」字段时：帧长 = 各字段长度之和
  const isLenName = (nm: string) => /^(len|length|len_field|数据长度|长度|帧长度)$/i.test(nm.trim());
  const hasVarField = msg.fields.some((f) => f.sizeExpr);
  // 用户起的名字是「数据长度 / 长度」时，也按自动帧长处理，省得手改长度
  const autoField = msg.fields.find((f) => f.auto === "frameLength") ?? (!hasVarField ? msg.fields.find((f) => isLenName(f.name) && f.type !== "crc") : undefined);
  // 帧长：定长直接用；变长取 len 字段值
  let frameLen = messageLength(msg);
  if (autoField) {
    let sum = 0;
    for (const f of msg.fields) {
      if (f.offset < 0) continue;
      sum += f.sizeExpr ? 0 : f.size;
    }
    frameLen = sum;
    values = { ...values, [autoField.name]: frameLen };
  }
  if (frameLen < 0) {
    const lenField = msg.fields.find((f) => f.name === "len" || f.name === "length" || f.name === "len_field");
    const explicit = lenField ? Number(values[lenField.name]) : NaN;
    frameLen = Number.isFinite(explicit) && explicit > 0 ? explicit : 0;
    if (!frameLen) {
      throw new Error("变长协议需要提供长度字段（len）的值才能组包");
    }
  }

  const layout = resolveLayout(msg, frameLen);
  const buf = new Array<number>(frameLen).fill(0);
  const crcField = findChecksum(msg);
  const crcResolved = crcField ? layout.find((l) => l.field.id === crcField.id) : undefined;

  // 先填非校验字段（计算字段按顺序用已写入的值求值）
  const env: Record<string, number> = { len: frameLen, length: frameLen, 数据长度: frameLen, 长度: frameLen, 帧长度: frameLen };
  for (const { field: f, offset, size } of layout) {
    if (f.type === "crc" || size <= 0) continue;
    // 固定字节字段：直接写 HEX
    if (f.hex) {
      const hb = hexToBytes(f.hex);
      for (let i = 0; i < Math.min(hb.length, size); i++) buf[offset + i] = hb[i] & 0xff;
      continue;
    }
    // 计算字段：值由表达式算出（如长度反码 0xFF - len）
    let num: number;
    if (f.valueExpr) {
      const v = evalExpr(normalizeExpr(f.valueExpr) as string, env);
      num = v === null ? 0 : Math.round(v);
    } else {
      const raw = values[f.name] !== undefined ? values[f.name] : f.value ?? 0;
      num = typeof raw === "boolean" ? (raw ? 1 : 0) : Number(raw) || 0;
    }
    env[f.name] = num;
    const be = bigEndianBytes(num, size);
    const wire = applyOrder(be, f.byteOrder ?? "ABCD");
    for (let i = 0; i < size && offset + i < frameLen; i++) buf[offset + i] = wire[i] & 0xff;
  }

  // 再算校验
  if (crcField && crcResolved) {
    const crcOff = crcResolved.offset;
    const val = computeChecksum(proto.checksum.algorithm, buf.slice(proto.checksum.from, crcOff));
    const be = bigEndianBytes(val, crcResolved.size);
    const wire = applyOrder(be, crcField.byteOrder ?? "BADC");
    for (let i = 0; i < crcResolved.size && crcOff + i < frameLen; i++) buf[crcOff + i] = wire[i] & 0xff;
  }

  return buf;
}

function hexToBytes(hex?: string): number[] {
  if (!hex) return [];
  const clean = hex.replace(/[^0-9a-fA-F]/g, "");
  const out: number[] = [];
  for (let i = 0; i + 1 < clean.length; i += 2) out.push(parseInt(clean.slice(i, i + 2), 16));
  return out;
}

/** 解析多选（位掩码）或单选枚举匹配的标签列表 */
export function decodeEnumLabels(
  value: number,
  enumMap?: Record<number, string>,
  enumMulti?: boolean,
): { labels: string[]; unknownMask: number } {
  if (!enumMap) return { labels: [], unknownMask: value };
  if (enumMulti) {
    if (value === 0) {
      return enumMap[0] ? { labels: [enumMap[0]], unknownMask: 0 } : { labels: [], unknownMask: 0 };
    }
    const keys = Object.keys(enumMap)
      .map(Number)
      .filter((k) => Number.isFinite(k) && k > 0)
      .sort((a, b) => a - b);
    const labels: string[] = [];
    let covered = 0;
    for (const k of keys) {
      if ((value & k) === k && (covered & k) !== k) {
        labels.push(enumMap[k]);
        covered |= k;
      }
    }
    return { labels, unknownMask: value & ~covered };
  }
  const exact = enumMap[value];
  return exact ? { labels: [exact], unknownMask: 0 } : { labels: [], unknownMask: value };
}

/** 格式化枚举显示：单选显示 "01 名称"，多选显示 "03 [名称1 + 名称2]" */
export function formatEnumValue(
  value: number,
  enumMap?: Record<number, string>,
  enumMulti?: boolean,
  size = 1,
  base: "hex" | "dec" = "hex",
): string {
  const numStr =
    base === "hex"
      ? value.toString(16).toUpperCase().padStart(Math.max(2, size * 2), "0")
      : String(value);
  if (!enumMap || Object.keys(enumMap).length === 0) return numStr;
  const { labels, unknownMask } = decodeEnumLabels(value, enumMap, enumMulti);
  if (enumMulti) {
    if (value === 0 && labels.length === 0) return `${numStr} (未选)`;
    const parts = [...labels];
    if (unknownMask > 0) {
      parts.push(`0x${unknownMask.toString(16).toUpperCase()}`);
    }
    return parts.length > 0 ? `${numStr} [${parts.join(" + ")}]` : numStr;
  }
  return labels.length > 0 ? `${numStr} ${labels[0]}` : numStr;
}

function decodeOne(f: PdlField, bytes: number[], offset: number, size: number): DecodedField {
  const wire = bytes.slice(offset, offset + size);
  // 固定字节字段：显示 HEX，并逐字节校验
  if (f.hex) {
    const expect = hexToBytes(f.hex);
    const ok = expect.length === wire.length && expect.every((b, i) => b === wire[i]);
    return {
      field: f,
      raw: wire,
      value: wire.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" "),
      display: wire.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" "),
      ok,
      error: ok ? undefined : `期望 ${f.hex}，实际 ${wire.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ")}`,
    };
  }
  const be = undoOrder(wire, f.byteOrder ?? "ABCD");
  let value: number | string | boolean = 0;

  switch (f.type) {
    case "uint":
    case "reserved":
    case "crc":
    case "timestamp":
      value = readBigEndian(be, false);
      break;
    case "int":
      value = readBigEndian(be, true);
      break;
    case "float":
      value = be.length === 4 ? new DataView(new Uint8Array(be).buffer).getFloat32(0) : 0;
      break;
    case "bool": {
      const bit = f.bits ? Number(f.bits) : 0;
      value = bitsOf(wire[0] ?? 0, bit, bit) === 1;
      break;
    }
    case "bitfield": {
      const [from, to] = (f.bits ?? "7..0").split("..").map(Number);
      value = bitsOf(wire[0] ?? 0, from, to);
      break;
    }
    case "bcd":
      value = Number(be.map((b) => b.toString(16).padStart(2, "0")).join("")) || 0;
      break;
    case "enum":
      value = readBigEndian(be, false);
      break;
    case "string":
      value = be.map((b) => (b >= 0x20 && b <= 0x7e ? String.fromCharCode(b) : "·")).join("");
      break;
    default:
      value = readBigEndian(be, false);
  }

  let display: string;
  const hasEnum = typeof value === "number" && !!f.enumMap && Object.keys(f.enumMap).length > 0;
  const enumDecoded = hasEnum ? decodeEnumLabels(Number(value), f.enumMap, f.enumMulti) : null;
  if (hasEnum && (enumDecoded!.labels.length > 0 || f.enumMulti || f.type === "enum")) {
    display = formatEnumValue(Number(value), f.enumMap, f.enumMulti, size, f.valueFormat ?? "hex");
  } else if (f.valueFormat === "hex" && typeof value === "number") {
    display = value.toString(16).toUpperCase().padStart(Math.max(2, size * 2), "0");
  } else if (f.type === "enum") {
    display = String(value);
  } else if (f.type === "bool") {
    display = value ? "1" : "0";
  } else if (f.type === "string") {
    display = String(value);
  } else {
    display = `${value}${f.unit ?? ""}`;
  }

  let ok = true;
  let error: string | undefined;
  if (f.expect !== undefined && Number(value) !== f.expect) {
    ok = false;
    error = `期望 0x${f.expect.toString(16).toUpperCase()}，实际 0x${Number(value).toString(16).toUpperCase()}`;
  }

  return { field: f, raw: wire, value, display, ok, error };
}

export interface DecodeResult {
  msg: PdlMessage;
  fields: DecodedField[];
  crcOk: boolean;
  crcExpected: string;
  crcActual: string;
  diffBytes: number[];
  /** 帧头/固定值校验失败 */
  headerOk: boolean;
  headerError?: string;
  /** 长度字段与实到字节数是否一致 */
  lengthOk: boolean;
  lengthError?: string;
  /** 这一帧是否匹配当前协议（长度/帧头都对得上） */
  matched: boolean;
  /** 不匹配的原因 */
  matchError?: string;
}

export interface MsgCmdInfo {
  field: PdlField;
  offset: number;
  size: number;
  /** 该报文期望的一个或多个命令字值 */
  allowed: number[];
  /** 主命令值 */
  primary?: number;
  /** 是否单命令固定匹配 */
  singleFixed: boolean;
  hex: string;
  label: string;
}

/** 判断一个字段是否为命令字 / 功能码 */
export function isCmdField(f: PdlField): boolean {
  if (f.type === "crc" || f.auto || f.valueExpr) return false;
  const nm = f.name.trim();
  if (/^(cmd|func|code|opcode|command|msg_?id|msg_?type|cmd_?id|cmd_?code|frame_?type|命令|命令字?|命令码?|指令|指令码?|功能|功能码|类型码)$/i.test(nm)) return true;
  const ds = (f.desc ?? "").trim();
  return /^(?:命令|指令|功能|类型码)\b/i.test(ds) || /[\s(（](?:命令|指令|功能码)/.test(ds);
}

function parseCmdNumeric(val: number | string | undefined, valueFormat?: "dec" | "hex"): number | undefined {
  if (val === undefined || val === null) return undefined;
  if (typeof val === "number") return Number.isFinite(val) ? val : undefined;
  const s = String(val).trim();
  if (!s) return undefined;
  if (/^0x[0-9a-f]+$/i.test(s)) {
    const n = parseInt(s.slice(2), 16);
    return Number.isFinite(n) ? n : undefined;
  }
  if (valueFormat === "hex" || /[a-f]/i.test(s)) {
    if (/^[0-9a-f]+$/i.test(s)) {
      const n = parseInt(s, 16);
      return Number.isFinite(n) ? n : undefined;
    }
  }
  const n = Number(s);
  return Number.isFinite(n) ? n : undefined;
}

/** 从一条报文定义中提取命令字（CMD）规格 */
export function extractMessageCmdMeta(msg: PdlMessage): MsgCmdInfo | null {
  const f = msg.fields.find(isCmdField);
  if (!f || f.offset < 0 || f.size <= 0 || f.size > 4) return null;
  const layout = resolveLayout(msg, Math.max(messageLength(msg), f.offset + f.size));
  const r = layout.find((l) => l.field.id === f.id);
  if (!r) return null;

  let primary: number | undefined;
  let allowed: number[] = [];
  let singleFixed = false;

  if (f.hex) {
    const hb = hexToBytes(f.hex);
    if (hb.length > 0) {
      primary = readBigEndian(undoOrder(hb, f.byteOrder ?? "ABCD"), false);
      allowed = [primary];
      singleFixed = true;
    }
  }
  if (!singleFixed && f.expect !== undefined) {
    primary = parseCmdNumeric(f.expect, f.valueFormat);
    if (primary !== undefined) {
      allowed = [primary];
      singleFixed = true;
    }
  }
  if (!singleFixed) {
    const enumKeys = f.enumMap
      ? Object.keys(f.enumMap).map(Number).filter((n) => Number.isFinite(n))
      : [];
    const parsedVal = parseCmdNumeric(f.value, f.valueFormat);
    if (enumKeys.length > 1) {
      allowed = enumKeys;
      primary = parsedVal !== undefined ? parsedVal : enumKeys[0];
      singleFixed = false;
    } else if (enumKeys.length === 1) {
      primary = parsedVal !== undefined ? parsedVal : enumKeys[0];
      allowed = [primary];
      singleFixed = true;
    } else if (parsedVal !== undefined && parsedVal !== 0) {
      primary = parsedVal;
      allowed = [primary];
      singleFixed = true;
    }
  }

  const pad = Math.max(2, r.size * 2);
  const hex = primary !== undefined ? primary.toString(16).toUpperCase().padStart(pad, "0") : "";
  const enumLabel = primary !== undefined && f.enumMap?.[primary] ? f.enumMap[primary] : "";
  const label = enumLabel || msg.name || (f.desc ?? "").trim() || (hex ? `CMD ${hex}` : "CMD");
  return { field: f, offset: r.offset, size: r.size, allowed, primary, singleFixed, hex, label };
}

function matchPrefixOk(proto: PdlProtocol, msg: PdlMessage, bytes: number[]): boolean {
  const headerField = msg.fields.find((f) => f.offset === 0 && f.hex && !isCmdField(f));
  if (headerField?.hex) {
    const hb = hexToBytes(headerField.hex);
    if (hb.length > 0) {
      return bytes.length < hb.length || hb.every((b, i) => bytes[i] === b);
    }
  }
  const prefix = proto.framing.prefix ? proto.framing.prefix.replace(/\s/g, "") : "";
  if (prefix) {
    const pb = hexToBytes(prefix);
    if (bytes.length >= pb.length && !pb.every((b, i) => bytes[i] === b)) return false;
  }
  return true;
}

export function readActualCmd(msg: PdlMessage, bytes: number[]): { value: number; hex: string } | null {
  const meta = extractMessageCmdMeta(msg);
  if (!meta || bytes.length < meta.offset + meta.size) return null;
  const wire = bytes.slice(meta.offset, meta.offset + meta.size);
  const value = readBigEndian(undoOrder(wire, meta.field.byteOrder ?? "ABCD"), false);
  const hex = value.toString(16).toUpperCase().padStart(Math.max(2, meta.size * 2), "0");
  return { value, hex };
}

export function detectMessage(proto: PdlProtocol, bytes: number[]): PdlMessage {
  if (!proto.messages.length) return { id: "raw", name: "原始", fields: [] };
  if (proto.messages.length === 1) return proto.messages[0];

  // 1) 按帧头筛选
  const headPool = proto.messages.filter((m) => matchPrefixOk(proto, m, bytes));
  const pool = headPool.length > 0 ? headPool : proto.messages;

  // 2) 优先按 CMD 命令字筛选（先按 CMD 筛选，再在命中的报文中按长度区分，防止同长度报文互相误认）
  const cmdExactPool: PdlMessage[] = [];
  const cmdAllowedPool: PdlMessage[] = [];
  for (const m of pool) {
    const meta = extractMessageCmdMeta(m);
    const actual = meta ? readActualCmd(m, bytes) : null;
    if (!meta || !actual) continue;
    if (meta.primary !== undefined && actual.value === meta.primary) {
      cmdExactPool.push(m);
    } else if (meta.allowed.includes(actual.value)) {
      cmdAllowedPool.push(m);
    }
  }
  const afterCmd = cmdExactPool.length > 0 ? cmdExactPool : cmdAllowedPool.length > 0 ? cmdAllowedPool : pool;

  // 3) 定长匹配
  const exact = afterCmd.filter((m) => messageLength(m) === bytes.length);
  if (exact.length >= 1) return exact[0];

  // 4) 兜底：长度最接近的
  return afterCmd
    .slice()
    .sort((a, b) => {
      const la = messageLength(a);
      const lb = messageLength(b);
      return Math.abs((la < 0 ? bytes.length : la) - bytes.length) - Math.abs((lb < 0 ? bytes.length : lb) - bytes.length);
    })[0];
}

export interface ProtocolMatchResult {
  proto: PdlProtocol;
  decode: DecodeResult;
  score: number;
  cmdMatched: boolean;
  cmdMismatch: boolean;
  customMatched?: boolean;
  customReason?: string;
  cmdHex?: string;
  cmdLabel?: string;
}

export type TerminalMatchMode = "auto" | "locked" | "raw";

function matchPatternTokens(pattern: string, bytes: number[]): { ok: boolean; reason?: string } {
  const tokens = pattern.trim().split(/\s+/).filter(Boolean);
  if (!tokens.length) return { ok: true };
  if (bytes.length < tokens.length) {
    return { ok: false, reason: `帧长 ${bytes.length}B 短于通配模式 ${tokens.length}B` };
  }
  for (let i = 0; i < tokens.length; i++) {
    const tk = tokens[i].toUpperCase();
    if (tk === "??" || tk === "*" || tk === "?") continue;
    const expected = parseInt(tk, 16);
    if (!Number.isFinite(expected)) {
      return { ok: false, reason: `通配模式第 ${i + 1} 项 "${tokens[i]}" 不是合法十六进制` };
    }
    if ((bytes[i] & 0xff) !== (expected & 0xff)) {
      const actualHex = (bytes[i] & 0xff).toString(16).toUpperCase().padStart(2, "0");
      return { ok: false, reason: `通配模式偏移 ${i} 期望 ${tk}，实际 ${actualHex}` };
    }
  }
  return { ok: true };
}

/** 根据协议里自定义的 TerminalMatchRule 判断该帧是否命中 */
export function evaluateTerminalMatchRule(
  proto: PdlProtocol,
  bytes: number[],
  dir: "rx" | "tx",
): { ok: boolean; reason?: string; decode: DecodeResult } {
  const rule = proto.matchRule;
  const decode = decodeFrame(proto, bytes);
  if (!rule?.enabled) return { ok: false, reason: "未启用自定义规则", decode };

  if (rule.onlyDir && rule.onlyDir !== "all" && rule.onlyDir !== dir) {
    return { ok: false, reason: `方向不符（规则仅匹配${rule.onlyDir === "rx" ? "收 RX" : "发 TX"}）`, decode };
  }

  if (rule.pattern?.trim()) {
    const patRes = matchPatternTokens(rule.pattern, bytes);
    if (!patRes.ok) return { ok: false, reason: patRes.reason, decode };
  }

  const activeConds = (rule.conditions ?? []).filter((c) => c.hex.trim().length > 0);
  if (activeConds.length > 0) {
    const logic = rule.logic ?? "all";
    const condResults = activeConds.map((cond) => {
      const start = cond.offset < 0 ? bytes.length + cond.offset : cond.offset;
      const maskBytes = cond.mask?.trim() ? parseHex(cond.mask) : [];
      const alts = cond.hex
        .split(/[,，/|]+/)
        .map((s) => parseHex(s))
        .filter((arr) => arr.length > 0);
      if (!alts.length) return { ok: false, msg: `偏移 ${cond.offset} 期望值无效` };
      const hitAlt = alts.some((alt) => {
        if (start < 0 || start + alt.length > bytes.length) return false;
        return alt.every((eb, j) => {
          const m = maskBytes.length ? maskBytes[j % maskBytes.length] & 0xff : 0xff;
          return (bytes[start + j] & m) === (eb & m);
        });
      });
      if (hitAlt) return { ok: true, msg: "" };
      const actualSlice = start >= 0 && start < bytes.length ? toHex(bytes.slice(start, start + alts[0].length)) : "越界";
      return { ok: false, msg: `偏移 ${cond.offset} 期望 ${cond.hex}，实际 ${actualSlice}` };
    });

    const passed = logic === "any" ? condResults.some((r) => r.ok) : condResults.every((r) => r.ok);
    if (!passed) {
      const firstFail = condResults.find((r) => !r.ok);
      return { ok: false, reason: firstFail?.msg || "字节条件未满足", decode };
    }
  }

  if (rule.requireLength) {
    const expectedLen = messageLength(decode.msg);
    if (!decode.lengthOk || (expectedLen > 0 && bytes.length !== expectedLen)) {
      return {
        ok: false,
        reason: expectedLen > 0 ? `长度不符（期望 ${expectedLen}B，实际 ${bytes.length}B）` : decode.lengthError || "长度字段不自洽",
        decode,
      };
    }
  }

  if (rule.requireChecksum && !decode.crcOk) {
    return { ok: false, reason: `校验未通过（期望 ${decode.crcExpected || "—"}，实际 ${decode.crcActual || "—"}）`, decode };
  }

  return { ok: true, decode };
}

/**
 * 统一的终端帧协议解析入口：
 * - matchMode = "raw": 纯原始透传，不套任何协议
 * - matchMode = "locked": 严格只用 activeProtocolId 指定的那一条协议（若有自定义规则同步校验）
 * - matchMode = "auto": 优先按已启用「自定义规则」的协议（按 priority 高→低）匹配；未命中再走 CMD 优先打分
 */
export function resolveFrameDecode(
  protocols: PdlProtocol[],
  bytes: number[],
  dir: "rx" | "tx",
  activeProtocolId?: string,
  matchMode: TerminalMatchMode = "auto",
): {
  matched: boolean;
  proto?: PdlProtocol;
  decode?: DecodeResult;
  cmdHex?: string;
  cmdLabel?: string;
  banner?: string;
} {
  if (matchMode === "raw" || !protocols.length) {
    return { matched: false };
  }

  const extractCmd = (msg: PdlMessage) => {
    const meta = extractMessageCmdMeta(msg);
    const actual = meta ? readActualCmd(msg, bytes) : null;
    if (!meta || !actual) return { cmdHex: undefined, cmdLabel: undefined };
    const enumLbl = meta.field.enumMap?.[actual.value];
    return {
      cmdHex: actual.hex,
      cmdLabel: enumLbl || (meta.allowed.includes(actual.value) ? msg.name : `CMD 0x${actual.hex}`),
    };
  };

  if (matchMode === "locked") {
    const target = protocols.find((p) => p.id === activeProtocolId);
    if (!target) return { matched: false };
    if (target.matchRule?.enabled) {
      const ev = evaluateTerminalMatchRule(target, bytes, dir);
      const { cmdHex, cmdLabel } = extractCmd(ev.decode.msg);
      return {
        matched: ev.ok,
        proto: target,
        decode: ev.decode,
        cmdHex,
        cmdLabel: ev.ok ? cmdLabel || ev.decode.msg.name : undefined,
        banner: ev.ok ? (!ev.decode.lengthOk ? `长度不符：${ev.decode.lengthError}` : undefined) : ev.reason,
      };
    }
    const d = decodeFrame(target, bytes);
    const { cmdHex, cmdLabel } = extractCmd(d.msg);
    return {
      matched: d.matched,
      proto: target,
      decode: d,
      cmdHex,
      cmdLabel: d.matched ? cmdLabel : undefined,
      banner: d.matched ? (!d.lengthOk ? `长度不符：${d.lengthError}` : undefined) : d.matchError,
    };
  }

  // auto 模式：1) 先跑所有开启了自定义规则的协议（优先级高到低）
  const customProtos = protocols
    .filter((p) => p.matchRule?.enabled)
    .slice()
    .sort((a, b) => {
      const pa = a.matchRule?.priority ?? 10;
      const pb = b.matchRule?.priority ?? 10;
      if (pb !== pa) return pb - pa;
      if (a.id === activeProtocolId) return -1;
      if (b.id === activeProtocolId) return 1;
      return 0;
    });

  for (const cp of customProtos) {
    const ev = evaluateTerminalMatchRule(cp, bytes, dir);
    if (ev.ok) {
      const { cmdHex, cmdLabel } = extractCmd(ev.decode.msg);
      return {
        matched: true,
        proto: cp,
        decode: ev.decode,
        cmdHex,
        cmdLabel: cmdLabel || ev.decode.msg.name,
        banner: !ev.decode.lengthOk ? `长度不符：${ev.decode.lengthError}` : undefined,
      };
    }
  }

  // 2) 未启用自定义规则的协议走 CMD 优先综合打分
  const fallbackPool = protocols.filter((p) => !p.matchRule?.enabled);
  const best = matchBestProtocol(fallbackPool, bytes, dir, activeProtocolId);
  if (!best) {
    // 全部协议都启用了自定义规则且均未命中
    return { matched: false, banner: "未命中任何自定义匹配规则" };
  }

  const multiProtoCmdFail = Boolean(best.cmdMismatch && fallbackPool.length > 1);
  const isMatched = multiProtoCmdFail ? false : best.decode.matched;
  return {
    matched: isMatched,
    proto: best.proto,
    decode: best.decode,
    cmdHex: best.cmdHex,
    cmdLabel: isMatched ? best.cmdLabel : best.cmdHex ? `未匹配 CMD 0x${best.cmdHex}` : undefined,
    banner:
      multiProtoCmdFail && best.cmdHex
        ? `未匹配到 CMD 0x${best.cmdHex} 对应的协议`
        : isMatched
          ? !best.decode.lengthOk
            ? `长度不符：${best.decode.lengthError}`
            : undefined
          : best.decode.matchError,
  };
}

/**
 * 在多协议集合中按「CMD 优先 + 帧头 + 校验 + 长度 + 收发方向」筛选最匹配的一条协议。
 */
export function matchBestProtocol(
  protocols: PdlProtocol[],
  bytes: number[],
  dir: "rx" | "tx",
  activeProtocolId?: string,
): ProtocolMatchResult | null {
  if (!protocols.length) return null;

  let best: ProtocolMatchResult | null = null;
  for (const p of protocols) {
    const d = decodeFrame(p, bytes);
    const msg = d.msg;
    const meta = extractMessageCmdMeta(msg);
    const actual = meta ? readActualCmd(msg, bytes) : null;

    let score = 0;
    let cmdMatched = false;
    let cmdMismatch = false;
    let cmdHex: string | undefined;
    let cmdLabel: string | undefined;

    if (meta && actual) {
      cmdHex = actual.hex;
      const enumLbl = meta.field.enumMap?.[actual.value];
      cmdLabel = enumLbl || (meta.allowed.includes(actual.value) ? (msg.name || p.name) : `CMD 0x${actual.hex}`);

      if (meta.primary !== undefined && actual.value === meta.primary) {
        score += 55;
        cmdMatched = true;
      } else if (meta.allowed.includes(actual.value)) {
        score += 40;
        cmdMatched = true;
      } else if (meta.allowed.length > 0) {
        score -= 65;
        cmdMismatch = true;
      }
    }

    const hasFixedNonCmd = msg.fields.some((f) => f.hex && !isCmdField(f)) || Boolean(p.framing.prefix);
    const nonCmdBad = d.fields.some((f) => !f.ok && !isCmdField(f.field));
    if (nonCmdBad || !matchPrefixOk(p, msg, bytes)) {
      score -= 45;
    } else if (hasFixedNonCmd) {
      score += 25;
    }

    const hasCrc = d.fields.some((f) => f.field.type === "crc");
    if (hasCrc) {
      score += d.crcOk ? 30 : -15;
    }

    const expectedLen = messageLength(msg);
    if (expectedLen > 0) {
      if (bytes.length === expectedLen && d.lengthOk) {
        score += 35;
      } else {
        score -= 45;
      }
    } else if (d.lengthOk) {
      score += 18;
    } else {
      score -= 30;
    }

    if (d.matched && d.lengthOk) {
      score += 20;
    }

    if (dir === "rx") {
      if (p.direction === "rx") score += 6;
      else if (!p.direction || p.direction === "both") score += 3;
    } else {
      if (p.direction === "tx") score += 6;
      else if (!p.direction || p.direction === "both") score += 3;
    }

    if (activeProtocolId && p.id === activeProtocolId) score += 2;

    const cand: ProtocolMatchResult = { proto: p, decode: d, score, cmdMatched, cmdMismatch, cmdHex, cmdLabel };
    if (!best || cand.score > best.score) best = cand;
  }

  return best;
}

export function decodeFrame(proto: PdlProtocol, bytes: number[]): DecodeResult {
  if (!proto?.messages?.length) {
    return {
      msg: { id: "raw", name: "原始", fields: [] },
      fields: [],
      crcOk: true,
      crcExpected: "",
      crcActual: "",
      diffBytes: [],
      headerOk: true,
      lengthOk: true,
      matched: true,
    };
  }
  const msg = detectMessage(proto, bytes) ?? proto.messages[0];
  const frameLen = bytes.length;
  const layout = msg ? resolveLayout(msg, frameLen) : [];
  const autoField = msg ? msg.fields.find((f) => f.auto === "frameLength") ?? msg.fields.find((f) => /^(len|length|数据长度|长度|帧长度)$/i.test(f.name) && f.type !== "crc" && !msg.fields.some((g) => g.sizeExpr)) : undefined;
  const fields = layout.map((l) => decodeOne(l.field, bytes, l.offset, l.size));

  // 自动整帧长度字段：解出的值应等于实际帧长
  if (autoField) {
    const af = fields.find((x) => x.field.id === autoField.id);
    if (af) {
      const same = Number(af.value) === frameLen;
      af.ok = same;
      af.error = same ? undefined : `期望 ${frameLen}，实际 ${af.value}`;
    }
  }

  // 计算字段（如长度反码 FF-len）：用已解出的值算一遍，和实际字节比对
  const env: Record<string, number> = { len: frameLen, length: frameLen, 数据长度: frameLen, 长度: frameLen, 帧长度: frameLen };
  for (const f of fields) {
    if (typeof f.value === "number") env[f.field.name] = f.value;
  }
  for (const f of fields) {
    if (!f.field.valueExpr) continue;
    const expect = evalExpr(normalizeExpr(f.field.valueExpr) as string, env);
    if (expect === null) continue;
    const actual = Number(f.value);
    const same = Math.round(expect) === actual;
    f.ok = same;
    f.error = same ? undefined : `期望 ${Math.round(expect).toString(16).toUpperCase()}，实际 ${actual.toString(16).toUpperCase()}`;
    f.display = `${actual.toString(16).toUpperCase().padStart(Math.max(2, f.raw.length * 2), "0")}${same ? "" : " ⚠"}`;
  }

  // 帧头/固定值
  const badFixed = fields.find((f) => !f.ok);
  const headerOk = !badFixed;
  const headerError = badFixed ? `${badFixed.field.name} ${badFixed.error}` : undefined;

  // 长度字段自洽
  let lengthOk = true;
  let lengthError: string | undefined;
  const lenField = msg.fields.find((f) => f.name === "len" || f.name === "length");
  if (lenField) {
    const lr = layout.find((l) => l.field.id === lenField.id);
    if (lr) {
      const declared = Number(fields.find((f) => f.field.id === lenField.id)?.value ?? 0);
      const includesHeader = proto.framing.lengthField?.includesHeader !== false;
      const expect = includesHeader ? frameLen : frameLen - (proto.framing.prefix ? proto.framing.prefix.replace(/\s/g, "").length / 2 : 0);
      if (declared && declared !== expect) {
        lengthOk = false;
        lengthError = `长度字段声明 ${declared}B，实际 ${expect}B`;
      }
    }
  }

  // 校验
  const crcField = findChecksum(msg);
  const crcResolved = crcField ? layout.find((l) => l.field.id === crcField.id) : undefined;
  let crcOk = true;
  let crcExpected = "";
  let crcActual = "";
  const diffBytes: number[] = [];

  if (crcField && crcResolved) {
    const crcOff = crcResolved.offset;
    const expect = computeChecksum(proto.checksum.algorithm, bytes.slice(proto.checksum.from, crcOff));
    const wire = bytes.slice(crcOff, crcOff + crcResolved.size);
    const actual = readBigEndian(undoOrder(wire, crcField.byteOrder ?? "BADC"), false);
    crcOk = expect === actual;
    const expectWire = applyOrder(bigEndianBytes(expect, crcResolved.size), crcField.byteOrder ?? "BADC");
    crcExpected = expectWire.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
    crcActual = wire.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ");
    if (!crcOk) for (let i = 0; i < wire.length; i++) diffBytes.push(crcOff + i);
  }

  // 帧是否匹配协议：长度必须对得上，固定帧头必须一致
  const expectedLen = messageLength(msg);
  const lengthMismatch = expectedLen > 0 && frameLen !== expectedLen;
  const headerMismatch = !headerOk;
  const matched = !lengthMismatch && !headerMismatch;
  const matchError = lengthMismatch
    ? `这帧 ${frameLen} 字节，当前协议要求 ${expectedLen} 字节 —— 不是同一帧，校验无意义`
    : headerMismatch
      ? `帧头不匹配：${headerError}`
      : undefined;

  return {
    msg,
    fields,
    crcOk,
    crcExpected,
    crcActual,
    diffBytes,
    headerOk,
    headerError,
    lengthOk,
    lengthError,
    matched,
    matchError,
  };
}

/** 校验算法 → 字节数（复用 crc 模块的定义） */
export function checksumSize(algorithm: string): number {
  return checksumSizeOf(algorithm as Parameters<typeof checksumSizeOf>[0]);
}

/**
 * 给一段裸字节追加校验和。
 * **不要求协议里有 crc 字段**：算法可直接指定，字节数按算法推断
 * （CRC16 低字节先，其余单字节）
 */
export function appendChecksum(proto: PdlProtocol, body: number[], algorithm?: string): number[] {
  if (!body.length) return body.slice();
  const alg = (algorithm ?? proto.checksum.algorithm) as Parameters<typeof computeChecksum>[0];
  const crcField = findChecksum(proto.messages[0]);
  const size = crcField?.size ?? checksumSize(alg as string);
  const from = proto.checksum.from ?? 0;
  const value = computeChecksum(alg, body.slice(from));
  const be = bigEndianBytes(value, size);
  const wire = applyOrder(be, crcField?.byteOrder ?? (size > 1 ? "BADC" : "ABCD"));
  return [...body, ...wire];
}

/** 协议里是否有校验字段 */
export function hasChecksum(proto: PdlProtocol): boolean {
  return !!findChecksum(proto.messages[0]);
}

export interface RoundTripResult {
  ok: boolean;
  sample: number[];
  rebuilt: number[];
  diffIndexes: number[];
  message: PdlMessage;
  checksumOnly: boolean;
}

export function roundTrip(proto: PdlProtocol, sample: number[], overrideMsgId?: string): RoundTripResult {
  const msg = overrideMsgId ? proto.messages.find((m) => m.id === overrideMsgId) ?? detectMessage(proto, sample) : detectMessage(proto, sample);
  const decoded = decodeFrame(proto, sample);
  const values: Record<string, number | string | boolean> = {};
  for (const d of decoded.fields) {
    if (d.field.type === "crc" || d.field.offset < 0) continue;
    values[d.field.name] = d.value as number;
  }
  const rebuilt = encodeMessage(proto, msg, values);
  const diffIndexes: number[] = [];
  const n = Math.max(sample.length, rebuilt.length);
  for (let i = 0; i < n; i++) {
    if (sample[i] !== rebuilt[i]) diffIndexes.push(i);
  }
  const crcField = findChecksum(msg);
  const layout = resolveLayout(msg, sample.length);
  const crcResolved = crcField ? layout.find((l) => l.field.id === crcField.id) : undefined;
  const crcIdx = crcResolved?.offset ?? sample.length;
  const checksumOnly = diffIndexes.every((i) => i >= crcIdx);
  return { ok: diffIndexes.length === 0, sample, rebuilt, diffIndexes, message: msg, checksumOnly };
}

/** 用样例帧穷举校验算法 */
export function detectChecksum(proto: PdlProtocol, sample: number[]): { alg: string; ok: boolean }[] {
  const msg = detectMessage(proto, sample);
  const layout = resolveLayout(msg, sample.length);
  const crcField = findChecksum(msg);
  const crcResolved = crcField ? layout.find((l) => l.field.id === crcField.id) : undefined;
  if (!crcField || !crcResolved) return [];
  const wire = sample.slice(crcResolved.offset, crcResolved.offset + crcResolved.size);
  const actual = readBigEndian(undoOrder(wire, crcField.byteOrder ?? (crcResolved.size > 1 ? "BADC" : "ABCD")), false);
  const body = sample.slice(proto.checksum.from, crcResolved.offset);
  const algs = CHECKSUM_ALGORITHMS.filter((a) => checksumSizeOf(a) === crcResolved.size);
  return algs.map((alg) => ({ alg, ok: computeChecksum(alg, body) === actual }));
}

export interface AutoSplitResult {
  fields: PdlField[];
  checksumAlgorithm?: ChecksumAlgorithm;
  checksumFrom?: number;
  framingMode: PdlProtocol["framing"]["mode"];
  prefix?: string;
}

/** 从字段表自动推导准确的流式分帧配置（帧头前缀 + 相对长度字段偏移） */
export function inferFramingFromFields(fields: PdlField[], fallbackHeaderHex?: string): PdlProtocol["framing"] {
  const sorted = fields.filter((f) => f.offset >= 0).slice().sort((a, b) => a.offset - b.offset);
  const hdrBytes: number[] = [];
  let cursor = 0;
  for (const f of sorted) {
    if (f.offset !== cursor) break;
    if (f.hex && !isCmdField(f)) {
      const b = hexToBytes(f.hex);
      hdrBytes.push(...b);
      cursor += f.size;
    } else if (/^(head|header)$/i.test(f.name) && typeof f.expect === "number" && f.size > 0 && f.size <= 4) {
      hdrBytes.push(...bigEndianBytes(f.expect, f.size));
      cursor += f.size;
    } else {
      break;
    }
  }
  const fallbackBytes = parseHex(fallbackHeaderHex ?? "");
  const prefixBytes = hdrBytes.length ? hdrBytes : fallbackBytes;
  const prefix = prefixBytes.length ? toHex(prefixBytes) : undefined;

  const hasVarExpr = sorted.some((f) => Boolean(f.sizeExpr));
  const lenField = sorted.find(
    (f) =>
      f.type !== "crc" &&
      (f.auto === "frameLength" || (/^(len|length|数据长度|长度|帧长度)$/i.test(f.name) && !hasVarExpr)),
  );
  if (lenField) {
    return {
      mode: "length-field",
      gapMs: 20,
      prefix,
      lengthField: {
        offset: Math.max(0, lenField.offset - prefixBytes.length),
        size: Math.max(1, lenField.size),
        includesHeader: true,
      },
    };
  }
  if (sorted.length > 0 && !hasVarExpr) {
    return { mode: "fixed", gapMs: 20, prefix };
  }
  return { mode: "silence-gap", gapMs: 20, prefix };
}

/** 按产品自定义默认帧头 / 校验算法改写协议模板 */
export function applyProductDefaultsToProtocol(
  proto: PdlProtocol,
  defaultHeader?: string,
  defaultChecksum?: ChecksumAlgorithm,
  templateId?: string,
): PdlProtocol {
  const hdrBytes = parseHex(defaultHeader ?? "");
  const hdrHex = hdrBytes.length ? toHex(hdrBytes) : "";
  const isModbus = templateId === "modbus";

  let changed = false;
  let nextAlgorithm = proto.checksum.algorithm;
  if (defaultChecksum && !isModbus && templateId !== "blank") {
    nextAlgorithm = defaultChecksum;
    changed = true;
  } else if (defaultChecksum && templateId === "blank") {
    nextAlgorithm = defaultChecksum;
  }

  const nextMessages = proto.messages.map((m) => {
    let off = 0;
    const fields = m.fields.map((raw, idx) => {
      let f = { ...raw };
      if (hdrHex && !isModbus && idx === 0 && (f.hex !== undefined || /^(header|head)$/i.test(f.name))) {
        f = {
          ...f,
          type: "bytes",
          hex: hdrHex,
          size: hdrBytes.length,
          value: 0,
          expect: undefined,
          desc: "帧头（产品默认）",
        };
        changed = true;
      }
      if (defaultChecksum && !isModbus && f.type === "crc") {
        const cSize = checksumSizeOf(defaultChecksum);
        f = {
          ...f,
          size: cSize,
          byteOrder: cSize > 1 ? "BADC" : "ABCD",
          name: cSize === 2 ? "crc16" : "sum",
          desc: `${defaultChecksum}（产品默认）`,
        };
      }
      if (f.offset >= 0 && !f.offsetExpr) {
        f.offset = off;
        off += Math.max(0, f.size);
      }
      return f;
    });
    return { ...m, fields };
  });

  const nextFraming: PdlProtocol["framing"] = hdrHex && !isModbus
    ? { ...proto.framing, prefix: hdrHex }
    : { ...proto.framing };

  const out: PdlProtocol = {
    ...proto,
    framing: nextFraming,
    checksum: { ...proto.checksum, algorithm: nextAlgorithm },
    messages: nextMessages,
  };

  if (changed && out.sampleFrame && out.messages[0]?.fields.length) {
    try {
      out.sampleFrame = toHex(encodeMessage(out, out.messages[0], {}));
    } catch {
      out.sampleFrame = "";
    }
  }
  return out;
}

/**
 * 智能自动拆字段：根据抓到的真实 HEX 报文自动识别：
 * 1) 帧尾校验（CRC16/MODBUS、ADD8、XOR8 等 22 种算法及起始偏移）
 * 2) 帧头（优先匹配产品默认帧头，否则自动识别 1~2B）、整帧长度(len)、长度反码(0xFF-len)
 * 3) 命令字(cmd) 与 1B/2B 数据字段（绝不粗暴塞成一个整帧）
 */
export function autoSplitHexFields(bytes: number[], preferredHeaderHex?: string): AutoSplitResult {
  if (!bytes.length) return { fields: [], framingMode: "fixed" };
  const stamp = Date.now();
  const makeId = (idx: number) => `f${stamp}_${idx}`;

  if (bytes.length === 1) {
    return {
      fields: [
        {
          id: makeId(0),
          name: "data1",
          type: "uint",
          size: 1,
          offset: 0,
          value: bytes[0],
          valueFormat: "hex",
          desc: "数据",
        },
      ],
      framingMode: "fixed",
    };
  }

  // 1. 探测帧尾校验算法（优先 2 字节 CRC16，再探测 1 字节校验）
  let crcMatch: { alg: ChecksumAlgorithm; size: number; from: number; byteOrder: ByteOrder } | undefined;
  if (bytes.length >= 4) {
    const algs2: ChecksumAlgorithm[] = [
      "CRC16/MODBUS",
      "CRC16/CCITT",
      "CRC16/XMODEM",
      "CRC16/ARC",
      "CRC16/X25",
      "CRC16/DNP",
      "CRC16/USB",
      "FLETCHER16",
      "ADD16",
    ];
    outer2: for (const from of bytes.length >= 6 ? [0, 2] : [0]) {
      const body = bytes.slice(from, bytes.length - 2);
      const tail = bytes.slice(bytes.length - 2);
      for (const alg of algs2) {
        const expected = computeChecksum(alg, body);
        for (const order of ["BADC", "ABCD"] as ByteOrder[]) {
          const actual = readBigEndian(undoOrder(tail, order), false);
          if (expected === actual) {
            crcMatch = { alg, size: 2, from, byteOrder: order };
            break outer2;
          }
        }
      }
    }
    if (!crcMatch) {
      const algs1: ChecksumAlgorithm[] = [
        "ADD8",
        "XOR8",
        "BCC",
        "INV8",
        "NEG8",
        "LRC",
        "CRC8",
        "CRC8/MAXIM",
        "CRC8/SAE-J1850",
        "CRC8/ROHC",
      ];
      outer1: for (const from of bytes.length >= 5 ? [0, 2] : [0]) {
        const body = bytes.slice(from, bytes.length - 1);
        const tailVal = bytes[bytes.length - 1];
        for (const alg of algs1) {
          if (computeChecksum(alg, body) === tailVal) {
            crcMatch = { alg, size: 1, from, byteOrder: "ABCD" };
            break outer1;
          }
        }
      }
    }
  }

  const payloadEnd = crcMatch ? bytes.length - crcMatch.size : bytes.length;
  const fields: PdlField[] = [];
  const pushNum = (name: string, start: number, size: number, desc: string, extra?: Partial<PdlField>) => {
    const seg = bytes.slice(start, start + size);
    const val = seg.reduce((acc, b) => (acc << 8) | b, 0);
    fields.push({
      id: makeId(fields.length),
      name,
      type: "uint",
      size,
      offset: start,
      byteOrder: size > 1 ? "ABCD" : undefined,
      value: val,
      valueFormat: "hex",
      desc,
      ...extra,
    });
  };
  const pushHeader = (start: number, size: number) => {
    const seg = bytes.slice(start, start + size);
    fields.push({
      id: makeId(fields.length),
      name: "header",
      type: "bytes",
      size,
      offset: start,
      value: 0,
      valueFormat: "hex",
      hex: toHex(seg),
      desc: "帧头（固定）",
    });
  };

  let cursor = 0;
  let hasCmd = false;
  const preferredHdr = parseHex(preferredHeaderHex ?? "");
  const matchesPreferredHdr =
    preferredHdr.length > 0 &&
    payloadEnd > preferredHdr.length &&
    preferredHdr.every((b, i) => bytes[i] === b);

  // 2. 识别典型协议头（产品自定义帧头优先 / Modbus / 帧头+长度(+反码) / 通用帧头）
  if (matchesPreferredHdr) {
    pushHeader(0, preferredHdr.length);
    cursor = preferredHdr.length;
    if (cursor < payloadEnd && bytes[cursor] === bytes.length) {
      pushNum("len", cursor, 1, "整帧长度", { auto: "frameLength" });
      cursor++;
      if (cursor < payloadEnd && bytes[cursor] === ((0xff - bytes.length) & 0xff)) {
        pushNum("lenInv", cursor, 1, "长度反码", { valueExpr: "0xFF - len" });
        cursor++;
      } else if (cursor < payloadEnd && bytes[cursor] === ((0x100 - bytes.length) & 0xff)) {
        pushNum("lenComp", cursor, 1, "长度补码", { valueExpr: "0x100 - len" });
        cursor++;
      }
    }
  } else if (crcMatch?.alg === "CRC16/MODBUS" && payloadEnd >= 4 && crcMatch.from === 0) {
    pushNum("addr", 0, 1, "从站地址");
    pushNum("func", 1, 1, "功能码");
    cursor = 2;
    hasCmd = true;
  } else if (payloadEnd >= 3 && bytes[2] === bytes.length) {
    pushHeader(0, 2);
    pushNum("len", 2, 1, "整帧长度", { auto: "frameLength" });
    cursor = 3;
    if (cursor < payloadEnd && bytes[cursor] === ((0xff - bytes.length) & 0xff)) {
      pushNum("lenInv", cursor, 1, "长度反码", { valueExpr: "0xFF - len" });
      cursor++;
    } else if (cursor < payloadEnd && bytes[cursor] === ((0x100 - bytes.length) & 0xff)) {
      pushNum("lenComp", cursor, 1, "长度补码", { valueExpr: "0x100 - len" });
      cursor++;
    }
  } else if (payloadEnd >= 2 && bytes[1] === bytes.length) {
    pushHeader(0, 1);
    pushNum("len", 1, 1, "整帧长度", { auto: "frameLength" });
    cursor = 2;
  } else if (payloadEnd >= 4) {
    pushHeader(0, 2);
    cursor = 2;
  } else if (payloadEnd >= 3) {
    pushHeader(0, 1);
    cursor = 1;
  } else {
    for (let i = 0; i < payloadEnd; i++) {
      pushNum(i === 0 ? "addr" : `data${i}`, i, 1, i === 0 ? "地址/命令" : "数据");
    }
    cursor = payloadEnd;
  }

  // 3. 拆分剩余命令与数据字段（优先拆为 1B cmd + 1B/2B dataN）
  let rem = payloadEnd - cursor;
  if (rem >= 2 && !hasCmd) {
    pushNum("cmd", cursor, 1, "命令字");
    cursor += 1;
    rem -= 1;
    hasCmd = true;
  }
  let dataIdx = 1;
  while (rem > 0) {
    const sz = rem === 1 || (rem >= 3 && rem % 2 === 1) ? 1 : 2;
    pushNum(`data${dataIdx++}`, cursor, sz, sz === 2 ? "数据（2字节）" : "数据");
    cursor += sz;
    rem -= sz;
  }

  // 4. 帧尾校验字段
  if (crcMatch) {
    fields.push({
      id: makeId(fields.length),
      name: crcMatch.size === 2 ? "crc16" : "sum",
      type: "crc",
      size: crcMatch.size,
      offset: payloadEnd,
      byteOrder: crcMatch.byteOrder,
      value: 0,
      valueFormat: "hex",
      desc: crcMatch.alg,
    });
  }

  const headerField = fields.find((f) => f.name === "header" && f.hex);
  return {
    fields,
    checksumAlgorithm: crcMatch?.alg,
    checksumFrom: crcMatch?.from ?? 0,
    framingMode: "fixed",
    prefix: headerField?.hex,
  };
}
