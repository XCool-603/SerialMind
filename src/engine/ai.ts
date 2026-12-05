/**
 * AI 草稿助手（定稿 §7）
 *
 * 定位：AI 只产出「草稿」，人确认后才写入协议。永远不静默改配置。
 * 两条路径：
 *  1) 本地确定性抽取（无需 Key、无需联网）：C 结构体 / 字段表格 / 样例帧 → PDL 草稿
 *  2) 远程模型（OpenAI 兼容）：把文档丢给模型，要求返回同构 JSON，再走同一套校验器
 * 无论走哪条，产物都要过 Validator：字段连续性、长度自洽、样例帧 round-trip、校验算法穷举。
 */
import { roundTrip, detectChecksum, encodeMessage, detectMessage, inferFramingFromFields, applyProductDefaultsToProtocol } from "./codec";
import { BINARY_PROTOCOL, CRANE_PROTOCOL, messageLength, type PdlField, type PdlMessage, type PdlProtocol } from "./pdl";
import { parseHex, toHex } from "./bytes";
import type { ChecksumAlgorithm } from "./crc";

export interface DraftIssue {
  level: "info" | "warn" | "error";
  text: string;
}

export interface DraftResult {
  /** 多协议时：按数据头/方向自动分组后的全部协议（protocol 是第一个） */
  protocols?: PdlProtocol[];
  protocol: PdlProtocol;
  sample: number[];
  roundTripOk: boolean;
  diffIndexes: number[];
  checksumCandidates: { alg: string; ok: boolean }[];
  issues: DraftIssue[];
  source: "local" | "remote";
  usedChecksum: ChecksumAlgorithm;
}

/* ---------------- 输入预处理 ---------------- */

const C_TYPE_MAP: Record<string, { type: PdlField["type"]; size: number; byteOrder?: PdlField["byteOrder"] }> = {
  uint8_t: { type: "uint", size: 1 },
  u8: { type: "uint", size: 1 },
  uint16_t: { type: "uint", size: 2, byteOrder: "ABCD" },
  u16: { type: "uint", size: 2, byteOrder: "ABCD" },
  uint32_t: { type: "uint", size: 4, byteOrder: "ABCD" },
  u32: { type: "uint", size: 4, byteOrder: "ABCD" },
  int8_t: { type: "int", size: 1 },
  int16_t: { type: "int", size: 2, byteOrder: "ABCD" },
  int32_t: { type: "int", size: 4, byteOrder: "ABCD" },
  float: { type: "float", size: 4, byteOrder: "ABCD" },
  double: { type: "float", size: 8 },
};

function extractSample(text: string): number[] {
  // 找最长的一串十六进制字节
  const matches = text.match(/(?:0x)?[0-9A-Fa-f]{2}(?:[\s,]+(?:0x)?[0-9A-Fa-f]{2}){3,}/g) ?? [];
  let best: number[] = [];
  for (const m of matches) {
    const bytes = parseHex(m);
    if (bytes.length > best.length) best = bytes;
  }
  return best;
}

function extractCStruct(text: string): PdlField[] | null {
  const structMatch = text.match(/(?:typedef\s+)?struct\s*\{([\s\S]{20,2000}?)\}\s*(\w+)?\s*;/);
  if (!structMatch) return null;
  const body = structMatch[1];
  const re = /(uint8_t|uint16_t|uint32_t|int8_t|int16_t|int32_t|float|double|u8|u16|u32)\s+(\w+)\s*(?:\[(\d+)\])?\s*;/g;
  const fields: PdlField[] = [];
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    const [, ctype, name, arr] = m;
    const base = C_TYPE_MAP[ctype];
    if (!base) continue;
    const count = arr ? Number(arr) : 1;
    fields.push({
      id: name,
      name,
      type: count > 1 ? "bytes" : base.type,
      size: base.size * count,
      offset: 0,
      byteOrder: base.byteOrder,
      value: 0,
      desc: `来自 C 结构体 ${ctype}${count > 1 ? `[${count}]` : ""}`,
    });
  }
  return fields.length >= 2 ? fields : null;
}

function extractTable(text: string): PdlField[] | null {
  const fields: PdlField[] = [];
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    // 形如： 0  addr  uint8  1  从站地址   或   0 | addr | 1 | 从站地址
    const cells = line.split(/[|,\t]+|\s{2,}/).map((c) => c.trim()).filter(Boolean);
    if (cells.length < 3) continue;
    const off = Number(cells[0]);
    if (!Number.isFinite(off) || off < 0 || off > 512) continue;
    const name = cells[1];
    if (!/^[A-Za-z_][\w]*$/.test(name)) continue;
    // 类型/长度：找 uint8/uint16/1/2/4
    let size = 0;
    let type: PdlField["type"] = "uint";
    for (const c of cells.slice(2)) {
      const t = c.toLowerCase();
      if (/^uint8|^u8$/.test(t)) {
        size = 1;
        type = "uint";
      } else if (/^uint16|^u16$/.test(t)) {
        size = 2;
        type = "uint";
      } else if (/^uint32|^u32$/.test(t)) {
        size = 4;
        type = "uint";
      } else if (/^int16/.test(t)) {
        size = 2;
        type = "int";
      } else if (/^enum/.test(t)) {
        size = size || 1;
        type = "enum";
      } else if (/^crc|校验/.test(t)) {
        size = 2;
        type = "crc";
      } else if (/^(1|2|4|8)$/.test(t) && !size) {
        size = Number(t);
      }
      if (size) break;
    }
    if (!size) continue;
    const desc = cells[cells.length - 1];
    fields.push({
      id: name,
      name,
      type,
      size,
      offset: off,
      byteOrder: size > 1 ? "ABCD" : undefined,
      value: 0,
      desc: desc && desc !== name && !/^\d+$/.test(desc) ? desc : undefined,
    });
  }
  return fields.length >= 3 ? fields : null;
}

function normalizeOffsets(fields: PdlField[]): PdlField[] {
  const sorted = fields.slice().sort((a, b) => a.offset - b.offset);
  let cursor = 0;
  return sorted.map((f) => {
    const offset = f.offset >= cursor ? f.offset : cursor;
    cursor = offset + f.size;
    return { ...f, offset };
  });
}

/* ---------------- 校验器（定稿 §7.5） ---------------- */

export function validateDraft(protocol: PdlProtocol, sample: number[]): DraftResult {
  const issues: DraftIssue[] = [];
  const msg: PdlMessage = protocol.messages[0];

  // 1. 字段连续性
  const sorted = msg.fields.filter((f) => f.offset >= 0).slice().sort((a, b) => a.offset - b.offset);
  let cursor = 0;
  for (const f of sorted) {
    if (f.offset > cursor) issues.push({ level: "warn", text: `offset ${cursor}~${f.offset - 1} 存在空洞，已按 reserved 处理` });
    if (f.offset < cursor) issues.push({ level: "error", text: `字段 ${f.name} 与前一字段重叠` });
    cursor = Math.max(cursor, f.offset + f.size);
  }

  // 2. 长度自洽
  const len = messageLength(msg);
  if (sample.length && len !== sample.length) {
    issues.push({ level: "warn", text: `声明帧长 ${len}B 与样例帧 ${sample.length}B 不一致` });
  }

  // 3. 校验算法穷举（这是算得出来的，不问模型）
  let usedChecksum: ChecksumAlgorithm = protocol.checksum.algorithm;
  let checksumCandidates: { alg: string; ok: boolean }[] = [];
  if (sample.length) {
    checksumCandidates = detectChecksum(protocol, sample);
    const hit = checksumCandidates.filter((c) => c.ok);
    if (hit.length === 1) {
      usedChecksum = hit[0].alg as ChecksumAlgorithm;
      issues.push({ level: "info", text: `样例帧唯一命中校验算法：${usedChecksum}（已自动采用）` });
    } else if (hit.length > 1) {
      issues.push({ level: "warn", text: `样例帧命中多个校验算法（${hit.map((h) => h.alg).join(" / ")}），需人工确认` });
    } else if (checksumCandidates.length) {
      issues.push({ level: "error", text: "样例帧未命中任何内置校验算法，可能是自定义算法或校验范围不同" });
    }
  }

  // 4. round-trip
  let roundTripOk = false;
  let diffIndexes: number[] = [];
  if (sample.length) {
    try {
      const rt = roundTrip({ ...protocol, checksum: { ...protocol.checksum, algorithm: usedChecksum } }, sample, msg.id);
      roundTripOk = rt.ok;
      diffIndexes = rt.diffIndexes;
      if (!rt.ok) issues.push({ level: "error", text: `round-trip 失败：${diffIndexes.length} 个字节差异` });
      else issues.push({ level: "info", text: "round-trip 逐字节一致" });
    } catch (e) {
      issues.push({ level: "error", text: `round-trip 异常：${(e as Error).message}` });
    }
  } else {
    issues.push({ level: "warn", text: "未提供样例帧，无法做 round-trip 与校验算法判定" });
  }

  return {
    protocol: { ...protocol, checksum: { ...protocol.checksum, algorithm: usedChecksum } },
    sample,
    roundTripOk,
    diffIndexes,
    checksumCandidates,
    issues,
    source: "local",
    usedChecksum,
  };
}

/* ---------------- 本地确定性抽取 ---------------- */

const KEYWORDS = /^(byte|bytes|b|hex|bit|bits|uint|int|float|enum|bool|str|string|crc|abcd|badc|cdab|dcba|big|little|msb|lsb)$/i;

/**
 * 自由文本协议解析：支持中文说明 + 英文标识符 + N字节 的写法，例如
 *   帧头 AA 55 固定2字节
 *   命令码 cmd 1字节 01=启动 02=停止
 *   电压 voltage 2字节 单位0.1V 大端
 *   校验 CRC16/MODBUS 低字节在前
 *   示例帧: AA 55 01 00 64 01 2C 3F 8E
 */
function extractLooseLines(text: string): PdlField[] | null {
  const sample = extractSample(text);
  let fields: PdlField[] = [];
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);

  const pickName = (raw: string, idx: number): string => {
    const words = (raw.match(/[A-Za-z_][A-Za-z0-9_]{1,24}/g) ?? []).filter(
      (w) => !KEYWORDS.test(w) && !/^(CRC\d*|MODBUS|CCITT|XOR\d*|ADD\d*|LRC|BCC|ASCII|UTF8)$/i.test(w) && !/^[0-9A-Fa-f]{2}$/.test(w),
    );
    if (words.length) return words[0];
    const zh = raw
      .replace(/[A-Za-z0-9\s:：/.,，;；()（）、\-+*=]/g, "")
      .replace(/(固定|字节|单位|大端|小端|低字节|高字节|在前|在后|自动|待确认|枚举|状态)/g, "")
      .trim();
    return zh.slice(0, 10) || `field${idx + 1}`;
  };

  for (const raw of lines) {
    if (/^(示例帧|样例帧|sample|example)\s*[:：]/i.test(raw)) continue;

    const mByte = raw.match(/(\d+)\s*(字节|byte|bytes|B)(?![A-Za-z0-9])/i);
    const mBits = raw.match(/\b(?:u|s)?int(8|16|32|64)\b/i) ?? raw.match(/\bfloat(32|64)\b/i);
    const isChecksum = /校验|checksum|crc\d*/i.test(raw);

    if (!mByte && !mBits && !isChecksum) continue;

    let size = 0;
    if (mByte) size = Number(mByte[1]);
    else if (mBits) size = Number(mBits[1]) / 8;
    let type: PdlField["type"] = "uint";

    if (isChecksum && !mByte && !mBits) {
      type = "crc";
      size = /crc32/i.test(raw) ? 4 : /xor8|add8|sum8|lrc|bcc/i.test(raw) ? 1 : 2;
    } else if (isChecksum) {
      type = "crc";
    } else if (/枚举|状态|=\s*\w/.test(raw) && size === 1) {
      type = "enum";
    }

    const hexM = raw.match(/\b((?:[0-9A-Fa-f]{2}\s+)+[0-9A-Fa-f]{2})\b/);
    const isFixedHeader = /帧头|起始|同步|header|sof/i.test(raw) && !!hexM;

    let name = pickName(raw, fields.length);
    if (type === "crc") name = size === 4 ? "crc32" : size === 1 ? "crc8" : "crc16";
    const byteOrder: PdlField["byteOrder"] | undefined =
      size > 1 && type !== "crc"
        ? /小端|DCBA|低字节在前|低字节先/i.test(raw)
          ? "DCBA"
          : "ABCD"
        : undefined;

    fields.push({
      id: `${name}_${fields.length}`,
      name,
      type,
      size,
      offset: 0,
      value: undefined,
      byteOrder,
      hex: isFixedHeader && hexM ? hexM[1].toUpperCase() : undefined,
      valueFormat: size >= 2 ? "hex" : undefined,
      desc: raw.slice(0, 40),
    } as PdlField);
  }

  if (fields.length < 2) return null;
  fields = enrichFields(mergeBytePairs(fields), text);

  // 按出现顺序线性排布偏移
  let off = 0;
  for (const f of fields) {
    f.offset = off;
    off += f.size;
  }

  // 用样例帧填默认值（校验字段除外）
  if (sample.length) {
    for (const f of fields) {
      if (f.type === "crc" || f.hex || !f.size) continue;
      const slice = sample.slice(f.offset, f.offset + f.size);
      if (slice.length !== f.size) continue;
      const big = f.byteOrder !== "DCBA";
      let v = 0;
      for (let i = 0; i < slice.length; i++) {
        v = v * 256 + (big ? slice[i] : slice[slice.length - 1 - i]);
      }
      f.value = v;
    }
  }
  return fields;
}
/* ---------------- 从文档「说明区」补全字段语义（枚举 / 位段 / 缩放 / 默认值） ---------------- */

const normName = (s: string) =>
  s
    .replace(/[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳⑾⑿⒀⒁⒂⒃⒄⒅⒆⒇]/g, "")
    .replace(/[（(]\s*\d+\s*[)）]/g, "")
    .replace(/[：:、，,。.\s]/g, "")
    .replace(/[Hh]$|高$/, "")
    .replace(/[Ll]$|低$/, "")
    .trim();

interface FieldMeta {
  enumMap?: Record<number, string>;
  bits?: string;
  desc?: string;
  scale?: number;
  value?: number;
}

/** 扫文档，把「系统状态① / 01=上电状态 / bit0=… / 获取电压/10 / 默认值：25」挂到对应字段 */
function collectFieldMeta(text: string): Map<string, FieldMeta> {
  const meta = new Map<string, FieldMeta>();
  const get = (k: string) => {
    if (!meta.has(k)) meta.set(k, {});
    return meta.get(k)!;
  };

  let current = "";

  for (const raw of text.split(/\r?\n/)) {
    const cells = raw.split("\t").map((c) => c.trim()).filter(Boolean);
    if (!cells.length) continue;

    for (const cell of cells) {
      const enumM = cell.match(/^(?:0x)?([0-9A-Fa-f]{1,2})\s*=\s*(.+)$/);
      const bitM = cell.match(/^bit\s*(\d+)\s*(?:=\s*1)?\s*[：:]?\s*(.*)$/i);
      const rangeM = cell.match(/^设置范围\s*[：:]\s*(-?\d+)\s*[-~]\s*(-?\d+)$/);
      const defM = cell.match(/^默认值\s*[：:]\s*(-?\d+)$/);
      const scaleM = cell.match(/\/(\d+)\s*[（(]\s*\d+\s*位小数/);

      if (enumM && current) {
        const key = parseInt(enumM[1], 16);
        if (Number.isFinite(key)) get(current).enumMap = { ...(get(current).enumMap ?? {}), [key]: enumM[2].trim() };
        continue;
      }
      if (bitM && current) {
        const one = `bit${bitM[1]}${bitM[2] ? ` ${bitM[2].trim()}` : ""}`;
        const prev = get(current).bits;
        get(current).bits = prev ? `${prev}; ${one}` : one;
        continue;
      }
      if (rangeM && current) {
        get(current).desc = [get(current).desc, `范围 ${rangeM[1]}~${rangeM[2]}`].filter(Boolean).join(" · ");
        continue;
      }
      if (defM && current) {
        get(current).value = Number(defM[1]);
        continue;
      }
      if (scaleM && current) {
        const div = Number(scaleM[1]);
        if (div > 0) get(current).scale = div;
        get(current).desc = [get(current).desc, cell].filter(Boolean).join(" · ");
        continue;
      }

      if (cell.length <= 24 && !/^\d+$/.test(cell)) {
        const k = normName(cell);
        if (k) {
          current = k;
          if (!get(k).desc) get(k).desc = cell;
        }
      }
    }
  }
  return meta;
}

/** 把说明区语义合进字段 */
function enrichFields(fields: PdlField[], text: string): PdlField[] {
  const meta = collectFieldMeta(text);
  if (!meta.size) return fields;
  return fields.map((f) => {
    const m = meta.get(normName(f.name));
    if (!m) return f;
    return {
      ...f,
      enumMap: m.enumMap ?? f.enumMap,
      bits: m.bits ?? f.bits,
      scale: m.scale ?? f.scale,
      value: f.value ?? m.value,
      desc: m.desc ?? f.desc,
      type: m.enumMap ? "enum" : f.type,
    } as PdlField;
  });
}

/**
 * 自动合并成对的字节字段：
 *   A相电压H + A相电压L  ->  A相电压 (2B, ABCD)
 *   自动运行时间H + 自动运行时间L -> 2B
 * 只合并「名字前缀相同、一个 H/高、一个 L/低、各 1 字节、位置相邻」的字段。
 */
function mergeBytePairs(fields: PdlField[]): PdlField[] {
  const out: PdlField[] = [];
  for (let i = 0; i < fields.length; i++) {
    const a = fields[i];
    const b = fields[i + 1];
    if (!b) {
      out.push(a);
      continue;
    }
    const na = a.name.trim();
    const nb = b.name.trim();
    const isHigh = (n: string) => /H$|高$|[Hh]igh$/i.test(n);
    const isLow = (n: string) => /L$|低$|[Ll]ow$/i.test(n);
    const strip = (n: string) => n.replace(/(H|L|高|低|[Hh]igh|[Ll]ow)$/i, "").trim();

    const sameBase = strip(na) === strip(nb) && strip(na) !== "";
    const mergeable =
      sameBase &&
      a.type === "uint" &&
      b.type === "uint" &&
      a.size === 1 &&
      b.size === 1 &&
      !a.hex &&
      !b.hex &&
      isHigh(na) &&
      isLow(nb);

    if (mergeable) {
      out.push({
        ...a,
        name: strip(na),
        size: 2,
        byteOrder: "ABCD",
        desc: `${strip(na)}（由 ${na} + ${nb} 合并）`,
      } as PdlField);
      i++;
      continue;
    }
    out.push(a);
  }
  // 重新排偏移
  let off = 0;
  for (const f of out) {
    f.offset = off;
    off += f.size;
  }
  return out;
}
/** 按 Excel/文本多行引号安全切分记录（不拆断 "..." 引号内的换行） */
function splitQuotedRecords(text: string): string[] {
  const records: string[] = [];
  let cur = "";
  let inQuote = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') {
      if (inQuote && text[i + 1] === '"') {
        cur += '"';
        i++;
      } else {
        inQuote = !inQuote;
        cur += ch;
      }
      continue;
    }
    if ((ch === "\n" || ch === "\r") && !inQuote) {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      if (cur.trim()) records.push(cur);
      cur = "";
      continue;
    }
    if (ch === "\r" || ch === "\n") {
      if (ch === "\r" && text[i + 1] === "\n") i++;
      cur += " ";
      continue;
    }
    cur += ch;
  }
  if (cur.trim()) records.push(cur);
  return records;
}

/** 把一行（TSV 或带引号的空格分隔行）拆成单元格 */
function splitRowCells(record: string): string[] {
  if (record.includes("\t")) {
    return record
      .split("\t")
      .map((c) => c.trim().replace(/^"(.*)"$/, "$1").trim())
      .filter((c) => c.length > 0);
  }
  const out: string[] = [];
  const re = /"([^"]*)"|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(record))) {
    const val = (m[1] !== undefined ? m[1] : m[2]).trim();
    if (val) out.push(val);
  }
  return out;
}

/** 从单元格文字提取干净字段名与附加属性（位段/枚举/长度/缩放） */
function parseSmartDataCell(rawCell: string, seq: number): Partial<PdlField> & { isChecksum?: boolean; checksumAlg?: ChecksumAlgorithm } {
  const cell = rawCell.trim();
  if (/^(?:总加和|累加和|校验和?|sum\d*|add\d*|xor\d*|crc\d*)$/i.test(cell)) {
    const isXor = /xor/i.test(cell);
    const isCrc16 = /crc16|modbus/i.test(cell);
    return {
      isChecksum: true,
      checksumAlg: isCrc16 ? "CRC16/MODBUS" : isXor ? "XOR8" : "ADD8",
    };
  }
  if (/^0x[0-9A-Fa-f]{2}$/i.test(cell)) {
    const b = parseInt(cell.slice(2), 16);
    const hex = b.toString(16).toUpperCase().padStart(2, "0");
    return {
      name: `fixed_${hex}`,
      type: "bytes",
      size: 1,
      hex,
      value: b,
      desc: `固定字节 ${cell}`,
    };
  }
  // 提取短名称：先取首段（遇到 bit / BIT / 0- / ( / N*1 截断）
  const nameMatch = cell.match(/^([^\s(（:：]+)/);
  let name = (nameMatch?.[1] ?? `data${seq}`).replace(/["'“”]/g, "").slice(0, 14);
  if (!name || /^\d+$/.test(name)) name = `data${seq}`;

  // 推断长度：含 bit8..bit15 / BIT15 / 2字节 -> 2字节；含 4字节 -> 4字节；默认 1字节
  let size = 1;
  if (/bit\s*(?:8|9|1[0-5])\b|2\s*字节|uint16|u16/i.test(cell)) size = 2;
  else if (/bit\s*(?:1[6-9]|2\d|3[01])\b|4\s*字节|uint32|u32/i.test(cell)) size = 4;

  // 位段与枚举提取
  const hasBit = /bit\s*\d+/i.test(cell);
  const enumMap: Record<number, string> = {};
  const enumRe = /(?:^|[\s(（,;])(?:0x)?(\d{1,2})\s*[-=：:]\s*([^\s)）,;]+)/g;
  let em: RegExpExecArray | null;
  while ((em = enumRe.exec(cell))) {
    // 排除 BIT0-7 或 0-100 这种范围
    if (/^\d+$/.test(em[2]) || /^bit/i.test(em[2])) continue;
    enumMap[Number(em[1])] = em[2];
  }
  const hasEnum = Object.keys(enumMap).length >= 2;

  const scaleM = cell.match(/0\s*-\s*(\d+)\s*[（(]\s*0\s*-\s*(\d+(?:\.\d+)?)/);
  let scale: number | undefined;
  if (scaleM) {
    const rawMax = Number(scaleM[1]);
    const physMax = Number(scaleM[2]);
    if (rawMax > 0 && physMax > 0 && rawMax !== physMax) scale = rawMax / physMax;
  }

  return {
    name,
    type: hasBit ? "bitfield" : hasEnum ? "enum" : "uint",
    size,
    byteOrder: size > 1 ? "ABCD" : undefined,
    bits: hasBit ? cell.replace(/\s+/g, " ") : undefined,
    enumMap: hasEnum ? enumMap : undefined,
    scale,
    value: 0,
    desc: cell.replace(/\s+/g, " "),
  };
}

/** 解析 Excel/TSV/空格表格的「多报文/多协议文本」：支持多行引号单元、方向->功能、0x头/反码/n/255-n/0x指令/总加和 */
type TsvGroups = { head: string; dir: string; names: string[]; checksumAlg: ChecksumAlgorithm }[];
function extractTsvMessages(text: string): { msgs: PdlMessage[]; groups: TsvGroups } | null {
  const records = splitQuotedRecords(text);
  const msgs: PdlMessage[] = [];
  const groups: TsvGroups = [];
  const stripMark = (s: string) => s.replace(/[①②③④⑤⑥⑦⑧⑨⑩⑪⑫⑬⑭⑮⑯⑰⑱⑲⑳⑾⑿⒀⒁⒂⒃⒄⒅⒆⒇]|（\d+）|\(\d+\)/g, "").trim();

  for (const rec of records) {
    const cleanedRec = rec.replace(/^(?:请)?(?:帮我)?(?:添加|生成|创建|新建|解析)(?:几个|以下|下面|如下)?协议\s*[:：]?\s*/, "");
    const rawCells = splitRowCells(cleanedRec);
    if (rawCells.length < 6) continue;

    // 合并形如 ["CSVS", "->操作控制板"] 的方向 token
    const cells: string[] = [];
    for (let i = 0; i < rawCells.length; i++) {
      const cur = rawCells[i];
      const next = rawCells[i + 1];
      if (next && (/^[-=]*>$/.test(next) || /^->|^→/.test(next)) && cells.length === 0) {
        cells.push(`${cur} ${next}`.replace(/\s*->\s*/g, " → "));
        i++;
      } else {
        cells.push(cur);
      }
    }

    // 在行里找帧头(0xHH)和长度/指令锚点
    const isHexByte = (s: string) => /^0x[0-9A-Fa-f]{2}$/i.test(s);
    let headIdx = -1;
    let cmdIdx = -1;
    for (let i = 1; i < cells.length - 2; i++) {
      if (!isHexByte(cells[i])) continue;
      // 经典 0xHead [0xHeadInv] [n] [255-n] 0xCmd
      for (let j = i + 1; j <= Math.min(i + 4, cells.length - 1); j++) {
        if (j >= i + 2 && isHexByte(cells[j])) {
          headIdx = i;
          cmdIdx = j;
          break;
        }
      }
      if (headIdx >= 0) break;
    }
    if (headIdx < 0 || cmdIdx < 0) continue;

    const prefixCells = cells.slice(0, headIdx);
    const fnName = stripMark(prefixCells[prefixCells.length - 1] || "") || `指令${cells[cmdIdx]}`;
    const dir = prefixCells.length > 1 ? prefixCells.slice(0, -1).join(" ").replace(/\s*->\s*/g, " → ").trim() : "";

    const headByte = parseInt(cells[headIdx].slice(2), 16);
    const headHex = headByte.toString(16).toUpperCase().padStart(2, "0");
    const mId = msgs.length;
    const fields: PdlField[] = [
      { id: `h${mId}`, name: "head", type: "bytes", size: 1, offset: 0, hex: headHex, desc: `数据头（${dir || "固定"}）` } as PdlField,
    ];

    let off = 1;
    for (let k = headIdx + 1; k < cmdIdx; k++) {
      const tok = cells[k];
      if (isHexByte(tok)) {
        const b = parseInt(tok.slice(2), 16);
        const h2 = b.toString(16).toUpperCase().padStart(2, "0");
        const isInv = (headByte ^ 0xff) === b;
        fields.push({
          id: `hi${mId}_${k}`,
          name: isInv ? "headInv" : `head2`,
          type: "bytes",
          size: 1,
          offset: off++,
          hex: h2,
          desc: isInv ? "头反码" : "扩展帧头",
        } as PdlField);
      } else if (/^(?:n|len|length|长度)$/i.test(tok)) {
        fields.push({
          id: `len${mId}_${k}`,
          name: "len",
          type: "uint",
          size: 1,
          offset: off++,
          auto: "frameLength",
          desc: "整帧长度（自动）",
        } as PdlField);
      } else if (/^(?:255|0xff)\s*-\s*(?:n|len|length|长度)$/i.test(tok)) {
        fields.push({
          id: `li${mId}_${k}`,
          name: "lenInv",
          type: "uint",
          size: 1,
          offset: off++,
          valueExpr: "0xFF - len",
          desc: "长度反码（自动）",
        } as PdlField);
      } else if (/^(?:256|0x100)\s*-\s*(?:n|len|length|长度)$/i.test(tok)) {
        fields.push({
          id: `lc${mId}_${k}`,
          name: "lenComp",
          type: "uint",
          size: 1,
          offset: off++,
          valueExpr: "0x100 - len",
          desc: "长度补码（自动）",
        } as PdlField);
      } else {
        fields.push({
          id: `pre${mId}_${k}`,
          name: stripMark(tok).slice(0, 12) || `pre${k}`,
          type: "uint",
          size: 1,
          offset: off++,
          value: 0,
          desc: tok,
        } as PdlField);
      }
    }

    const cmdVal = parseInt(cells[cmdIdx].slice(2), 16);
    fields.push({
      id: `c${mId}`,
      name: "cmd",
      type: "uint",
      size: 1,
      offset: off++,
      value: cmdVal,
      expect: cmdVal,
      valueFormat: "hex",
      desc: `指令 ${cells[cmdIdx].toUpperCase()}`,
    } as PdlField);

    let seq = 0;
    let checksumAlg: ChecksumAlgorithm = "ADD8";
    for (let i = cmdIdx + 1; i < cells.length; i++) {
      const c = cells[i];
      if (!c) continue;
      const smart = parseSmartDataCell(c, ++seq);
      if (smart.isChecksum) {
        checksumAlg = smart.checksumAlg ?? "ADD8";
        const sz = checksumAlg.startsWith("CRC16") || checksumAlg === "ADD16" ? 2 : 1;
        fields.push({
          id: `s${mId}`,
          name: sz === 2 ? "crc16" : "sum",
          type: "crc",
          size: sz,
          offset: off,
          byteOrder: sz === 2 ? "BADC" : "ABCD",
          desc: `${c}（${checksumAlg}）`,
        } as PdlField);
        off += sz;
        break;
      }
      const sz = smart.size ?? 1;
      fields.push({
        id: `d${mId}_${i}`,
        name: stripMark(smart.name || "") || `data${seq}`,
        type: smart.type ?? "uint",
        size: sz,
        offset: off,
        byteOrder: smart.byteOrder,
        bits: smart.bits,
        enumMap: smart.enumMap,
        scale: smart.scale,
        hex: smart.hex,
        value: smart.value ?? 0,
        desc: smart.desc ?? c,
      } as PdlField);
      off += sz;
    }

    const merged = enrichFields(mergeBytePairs(fields), text);
    let o2 = 0;
    for (const f of merged) {
      f.offset = o2;
      o2 += f.size;
    }
    msgs.push({ id: `m${mId}`, name: fnName, fields: merged });

    const g = groups.find((x) => x.head === headHex);
    if (g) {
      g.names.push(fnName);
      if (!g.dir && dir) g.dir = dir;
    } else {
      groups.push({ head: headHex, dir, names: [fnName], checksumAlg });
    }
  }
  return msgs.length ? { msgs, groups } : null;
}

export interface AiDraftOptions {
  defaultHeader?: string;
  defaultChecksum?: ChecksumAlgorithm;
}

export function localDraft(text: string, opts?: AiDraftOptions): DraftResult {
  const sample = extractSample(text);

  // 多报文表格（Excel / 带引号或空格粘贴）：按「数据头」自动拆成多个协议/报文
  const tsv = extractTsvMessages(text);
  if (tsv) {
    const byHead = new Map<string, PdlMessage[]>();
    for (const m of tsv.msgs) {
      const h = (m.fields[0]?.hex ?? "??").toUpperCase();
      if (!byHead.has(h)) byHead.set(h, []);
      byHead.get(h)!.push(m);
    }
    const protos: PdlProtocol[] = [];
    let idx = 0;
    for (const [head, list] of byHead) {
      const grp = tsv.groups.find((g) => g.head === head);
      const alg = grp?.checksumAlg ?? opts?.defaultChecksum ?? "ADD8";
      const dirTxt = `${grp?.dir ?? ""} ${list.map((m) => m.name).join(" ")}`;
      const isRx = /应答|回复|上报|反馈|响应|控制板\s*[→>-]+\s*CSVS/i.test(dirTxt);
      const isTx = /请求|下发|设定|控制|CSVS\s*[→>-]+\s*/i.test(dirTxt) && !isRx;
      protos.push({
        ...BINARY_PROTOCOL,
        id: `draft-${Date.now()}-${idx++}`,
        name: grp?.dir ? grp.dir.replace(/\s*->\s*/g, " → ").trim() : `协议 ${head}`,
        version: "v1",
        direction: isRx ? "rx" : isTx ? "tx" : "both",
        framing: inferFramingFromFields(list[0].fields, opts?.defaultHeader),
        checksum: { algorithm: alg, from: 0, to: "len-1", endian: "little" },
        messages: list,
        sampleFrame: sample.length ? toHex(sample) : "",
        updatedAt: "刚刚",
      });
    }
    const first = protos[0];
    return {
      ...validateDraft(first, sample),
      protocols: protos,
      issues: [
        {
          level: "info",
          text: `识别到 ${protos.length} 个协议分组 / ${tsv.msgs.length} 条报文：${tsv.msgs
            .map((m) => `${m.name}(${m.fields.length}字段)`)
            .join("、")}。校验算法：${first.checksum.algorithm}`,
        },
      ],
    };
  }

  let fields = extractCStruct(text) ?? extractTable(text) ?? extractLooseLines(text);

  // 垃圾结果保护：解析出来大部分是 crc / 没有可读名字，说明认错了，退回骨架并提示
  if (fields && fields.length >= 2) {
    const crcLike = fields.filter((f) => f.type === "crc").length;
    const named = fields.filter((f) => f.name && !/^crc\d*$/i.test(f.name)).length;
    if (crcLike > fields.length / 2 || named === 0) fields = null;
  }

  if (!fields || fields.length < 2) {
    // 完全无法抽取时，给出可编辑的骨架（优先沿用当前产品的自定义默认帧头）
    const defHdr = parseHex(opts?.defaultHeader ?? "");
    const hdrHex = defHdr.length ? toHex(defHdr) : "AA 55";
    fields = normalizeOffsets([
      { id: "header", name: "header", type: "bytes", size: defHdr.length || 2, offset: 0, hex: hdrHex, desc: defHdr.length ? "帧头（产品默认）" : "帧头（待确认）" },
      { id: "len", name: "len", type: "uint", size: 1, offset: 2, value: sample.length || 8, auto: "frameLength", desc: "帧长度（待确认）" },
      { id: "cmd", name: "cmd", type: "uint", size: 1, offset: 3, value: 1, valueFormat: "hex", desc: "命令字（待确认）" },
      { id: "data", name: "data", type: "bytes", size: 0, offset: 4, sizeExpr: "len - 5", desc: "数据域（变长，待确认）" },
      { id: "sum", name: "sum", type: "crc", size: 1, offset: 0, offsetExpr: "len - 1", desc: "校验（待确认）" },
    ]);
  } else {
    fields = normalizeOffsets(fields);
    // 若样例帧存在且末尾 2 字节像校验，补一个 crc 字段
    const hasCrc = fields.some((f) => f.type === "crc");
    const len = fields.reduce((a, f) => Math.max(a, f.offset + f.size), 0);
    if (!hasCrc && sample.length && len === sample.length) {
      // 最后一字段当校验
      const last = fields[fields.length - 1];
      if (last.size === 2 || last.size === 1) {
        fields[fields.length - 1] = { ...last, type: "crc", name: "crc16", byteOrder: "BADC", desc: "校验（由样例帧推断）" };
      }
    }
  }

  const msg: PdlMessage = { id: "status", name: "状态上报", fields };
  let protocol: PdlProtocol = {
    ...BINARY_PROTOCOL,
    id: `draft-${Date.now()}`,
    name: "AI 草稿协议",
    version: "v1",
    framing: inferFramingFromFields(fields, opts?.defaultHeader),
    checksum: { algorithm: opts?.defaultChecksum ?? "CRC16/MODBUS", from: 0, to: "len-2", endian: "little" },
    messages: [msg],
    sampleFrame: sample.length ? toHex(sample) : "",
    updatedAt: "刚刚",
  };
  if (opts?.defaultHeader && !fields.some((f) => f.offset === 0 && f.hex)) {
    protocol = applyProductDefaultsToProtocol(protocol, opts.defaultHeader, opts.defaultChecksum);
  }

  const result = validateDraft(protocol, sample);
  const issues = [...result.issues];
  if (!extractCStruct(text) && !extractTable(text) && !extractLooseLines(text)) {
    issues.unshift({ level: "warn", text: "未能从文本中识别出字段表或 C 结构体，已给出骨架，请手动补全" });
  }
  return { ...result, issues };
}

/* ---------------- 远程模型（OpenAI 兼容） ---------------- */

export interface AiConfig {
  baseUrl: string;
  apiKey: string;
  model: string;
}

const CFG_KEY = "serialmind.ai";

export function loadAiConfig(): AiConfig {
  try {
    const raw = localStorage.getItem(CFG_KEY);
    if (raw) return JSON.parse(raw) as AiConfig;
  } catch {
    /* ignore */
  }
  return { baseUrl: "https://api.deepseek.com/v1", apiKey: "", model: "deepseek-chat" };
}

export function saveAiConfig(c: AiConfig): void {
  localStorage.setItem(CFG_KEY, JSON.stringify(c));
}

/**
 * 统一的 POST 出口：
 * - 桌面版（Tauri）走 Rust 侧 reqwest，绕开 WebView 的 CORS 限制 —— 中转站基本都不给 CORS 头
 * - 浏览器里仍然用 fetch
 */
async function aiFetch(
  url: string,
  apiKey: string,
  payload: unknown,
  timeoutMs = 60000,
  method: "GET" | "POST" = "POST",
): Promise<{ ok: boolean; status: number; text: () => Promise<string>; json: () => Promise<unknown> }> {
  const w = window as unknown as { __TAURI_INTERNALS__?: unknown; __TAURI__?: unknown };
  const inTauri = Boolean(w.__TAURI_INTERNALS__ || w.__TAURI__);
  if (inTauri) {
    try {
      const core = await import("@tauri-apps/api/core");
      const r = await core.invoke<{ status: number; body: string }>("ai_http", {
        url,
        method,
        apiKey: apiKey.trim(),
        body: method === "GET" ? null : JSON.stringify(payload),
        timeoutMs,
      });
      return {
        ok: r.status >= 200 && r.status < 300,
        status: r.status,
        text: async () => r.body,
        json: async () => JSON.parse(r.body) as unknown,
      };
    } catch (e) {
      // 老版本桌面端没有这个命令时，退回 fetch（会被 CORS 限制，但至少不是白屏）
      const msg = String((e as Error)?.message ?? e);
      if (!/not found|unknown command|Command .* not found/i.test(msg)) {
        return {
          ok: false,
          status: 0,
          text: async () => msg,
          json: async () => JSON.parse("{}") as unknown,
        };
      }
    }
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    const res = await fetch(url, {
      method,
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${apiKey.trim()}` },
      body: method === "GET" ? undefined : JSON.stringify(payload),
      signal: ctrl.signal,
    });
    return { ok: res.ok, status: res.status, text: () => res.text(), json: () => res.json() as Promise<unknown> };
  } finally {
    clearTimeout(timer);
  }
}

/** 把用户填的 Base URL 归一化成 chat/completions 的完整地址 */
export function resolveChatUrl(baseUrl: string): string {
  let b = (baseUrl || "").trim().replace(/\/+$/, "");
  b = b.replace(/\/chat\/completions$/i, "");
  if (/^https?:\/\/[^/]+$/i.test(b)) b += "/v1";
  return `${b}/chat/completions`;
}

/** 拉取 /models 列表：第三方中转的模型 id 往往不是 deepseek-chat，必须先看它支持什么 */
export async function listAiModels(cfg: AiConfig): Promise<{ ok: boolean; models: string[]; message: string }> {
  if (!cfg.baseUrl.trim()) return { ok: false, models: [], message: "还没填 Base URL" };
  const base = cfg.baseUrl.trim().replace(/\/+$/, "").replace(/\/chat\/completions$/i, "");
  const url = `${base.replace(/\/v1$/, "")}/v1/models`;
  try {
    const res = await aiFetch(url, cfg.apiKey, undefined, 20000, "GET");
    const text = await res.text();
    if (!res.ok) return { ok: false, models: [], message: explainStatus(res.status, text, url) };
    const data = JSON.parse(text) as { data?: { id?: string; is_default?: boolean }[] };
    const list = (data.data ?? []).map((m) => m.id ?? "").filter(Boolean);
    if (!list.length) return { ok: false, models: [], message: "这个地址没有返回任何模型" };
    const def = (data.data ?? []).find((m) => m.is_default)?.id;
    return { ok: true, models: list, message: `共 ${list.length} 个模型${def ? `，默认 ${def}` : ""}` };
  } catch (e) {
    return { ok: false, models: [], message: `读取模型列表失败：${String((e as Error).message ?? e)}` };
  }
}

/** 把 HTTP 状态码翻译成能照着做的提示 */
function explainStatus(status: number, body: string, url: string): string {
  const brief = body.replace(/\s+/g, " ").slice(0, 200);
  // status 0 = 底层请求没拿到任何响应（超时/连不上），直接给原因，别加 "HTTP 0"
  if (status === 0) return `${brief}　—— 网络层面没拿到响应。先在浏览器确认这个地址能打开，再确认服务商在线。`;
  if (status === 401) return `HTTP 401 · API Key 无效或已过期。去 platform.deepseek.com 重新生成，确认没有多余空格。(${brief})`;
  if (status === 402) return `HTTP 402 · 账户余额不足。(${brief})`;
  if (status === 403) return `HTTP 403 · 无权访问该模型，检查 Key 的权限或换成 deepseek-chat。(${brief})`;
  if (status === 404) return `HTTP 404 · 地址不对。当前请求 ${url}，Base URL 应填 https://api.deepseek.com 或 https://api.deepseek.com/v1（不要带 /chat/completions）。(${brief})`;
  if (/no_healthy_account/i.test(body)) {
    return `HTTP 503 · no_healthy_account：中转站后端账号池里没有可用账号（不是你的 Key 或地址问题，Key 已验证有效）。换官方 https://api.deepseek.com，或把这个错误发给中转服务商。(${brief})`;
  }
  if (status === 429) return `HTTP 429 · 请求太频繁或额度用尽，稍后再试。(${brief})`;
  if (status === 502 || status === 504) return `HTTP ${status} · 中转/网关没有响应（服务挂了或上游不可用）。换 https://api.deepseek.com 或联系中转服务商。(${brief})`;
  if (status >= 500) return `HTTP ${status} · 服务端错误，稍后重试。(${brief})`;
  return `HTTP ${status} · ${brief}`;
}

/** 测试连接：发一条最小请求，验证 baseUrl / API Key / 模型名是否可用 */
export async function testAiConfig(cfg: AiConfig): Promise<{ ok: boolean; message: string; ms: number }> {
  const t0 = performance.now();
  if (!cfg.apiKey.trim()) return { ok: false, message: "还没填 API Key", ms: 0 };
  if (!cfg.baseUrl.trim()) return { ok: false, message: "还没填 Base URL", ms: 0 };
  try {
    const res = await aiFetch(resolveChatUrl(cfg.baseUrl), cfg.apiKey, { model: cfg.model, max_tokens: 1, messages: [{ role: "user", content: "hi" }] }, 20000);
    const ms = Math.round(performance.now() - t0);
    if (!res.ok) { const body = await res.text().catch(() => ""); return { ok: false, message: explainStatus(res.status, body, resolveChatUrl(cfg.baseUrl)), ms }; }
    const data = (await res.json()) as { model?: string };
    return { ok: true, message: `连通 · ${data.model ?? cfg.model} · ${ms}ms`, ms };
  } catch (e) {
    const aborted = (e as Error).name === "AbortError";
      return {
        ok: false,
        message: aborted
          ? `请求超时（20 秒无响应）：${resolveChatUrl(cfg.baseUrl)} 这个地址连上了但不回数据，通常是中转服务挂了。换 https://api.deepseek.com 试试。`
          : `网络错误：${String((e as Error).message ?? e)}（请求 ${resolveChatUrl(cfg.baseUrl)}；若开了代理/VPN 或离线请检查网络）`,
        ms: Math.round(performance.now() - t0),
      };
  }
}

const SYSTEM_PROMPT = `你是嵌入式串口协议抽取器。只输出一个合法 JSON 对象，严禁 Markdown 代码块或任何解释。
如果文档只描述 1 条协议，输出 {"name":"协议名","checksum":{"algorithm":"ADD8|XOR8|CRC16/MODBUS|CRC16/CCITT|CRC8|null"},"fields":[...]}；
如果文档包含多条协议或指令（例如心跳请求 0xB0、车头请求 0xB2、车厢请求 0xB3），必须输出：
{"protocols":[{"name":"协议名","checksum":{"algorithm":"ADD8|XOR8|CRC16/MODBUS|null"},"fields":[{"name":"字段名","type":"uint|int|float|bool|enum|bitfield|bytes|crc","size":字节数,"offset":偏移,"byteOrder":"ABCD|DCBA","hex":"固定HEX(如CA)","value":默认值,"auto":"frameLength(仅长度n)","valueExpr":"0xFF - len(仅反码255-n)","enumMap":{"0":"停","1":"前进"},"enumMulti":true,"bits":"bit说明","desc":"完整说明"}]}],"unresolved":[]}
规则：
1. 固定帧头如 0xCA / 0x35 用 type:"bytes", hex:"CA"；整帧长度 n 用 auto:"frameLength"；长度反码 255-n 用 valueExpr:"0xFF - len"；指令码如 0xB0 用 value:176。
2. 含 bit0-bit15 的位域用 size:2, type:"bitfield"；总加和/累加和用 type:"crc", size:1, checksum.algorithm:"ADD8"。
3. 字段偏移按顺序连续递增，不得重叠。`;
/** 从文档里看出帧结构关键词时，给模型一些确定性提示，减少它「不敢猜」的待确认项 */
function frameHints(text: string): string {
  const hits: string[] = [];
  if (/头反码|0xFF\s*-\s*头/i.test(text)) hits.push("头反码 = 0xFF - 数据头（1 字节）");
  if (/长度反码|255\s*-\s*n|0xFF\s*-\s*len/i.test(text)) hits.push("长度字段 n 设 auto='frameLength'，长度反码 255-n 设 valueExpr='0xFF - len'（1 字节）");
  if (/数据头|->|→/.test(text)) hits.push("包含多条不同指令/请求时，请在 protocols 数组里为每条协议/指令单独输出一个协议对象");
  if (/校验和|累加和|总加和/.test(text)) hits.push('总加和/累加和按「累加和取低 8 位 ADD8」给出 checksum.algorithm = "ADD8"，最后附加 1 字节 crc 字段 sum');
  if (/bit\s*(?:8|9|1[0-5])/i.test(text)) hits.push("含 bit8~bit15 的位段必须设 size: 2");
  if (/\bH\b.*\bL\b|高字节|低字节/.test(text)) hits.push("成对的 H/L 字段合并成一个多字节字段，高字节在前 → byteOrder = \"ABCD\"");
  if (/示例帧|样例帧/.test(text)) hits.push("用示例帧反推字段总长度与偏移，务必让总长度等于示例帧字节数");
  if (!hits.length) return "";
  return `\n【从文档中识别到的结构提示（请遵循）】\n- ${hits.join("\n- ")}\n`;
}
/** 发一轮对话，拿回 content 文本（自包含 prompt，适配丢 system 的中转站） */
async function chatContent(cfg: AiConfig, messages: unknown[], timeoutMs = 60000): Promise<string> {
  const res = await aiFetch(resolveChatUrl(cfg.baseUrl), cfg.apiKey, {
    model: cfg.model,
    temperature: 0,
    messages,
  }, timeoutMs);
  if (!res.ok) throw new Error(`模型调用失败 ${res.status}：${(await res.text()).slice(0, 200)}`);
  const data = (await res.json()) as { choices?: { message?: { content?: string } }[] };
  return data.choices?.[0]?.message?.content ?? "";
}

/** 要模型输出 JSON：第一次不合格就带上它的回复再要一次，明确「只输出 JSON」 */
async function chatJson(cfg: AiConfig, messages: unknown[], timeoutMs = 60000): Promise<{ value: unknown; error?: string }> {
  const first = await chatContent(cfg, messages, timeoutMs);
  const picked = extractJsonBlock(first);
  if (picked.value) return picked;

  const retry = [
    ...messages,
    { role: "assistant", content: first.slice(0, 2000) },
    {
      role: "user",
      content:
        "你上面这条回复不是合法 JSON。请只输出一个 JSON 对象：第一个字符必须是 { ，最后一个字符必须是 }；不要任何解释、不要提问、不要 Markdown 代码块。",
    },
  ];
  const second = await chatContent(cfg, retry, timeoutMs);
  const picked2 = extractJsonBlock(second);
  if (picked2.value) return picked2;
  return { value: null, error: `连续两次都没返回 JSON。最后一次内容：${second.slice(0, 100)}…` };
}


/**
 * 从模型返回里挖出 JSON：
 * 模型经常先来一段"这是一份……"的解释，再贴 ```json 代码块，甚至 JSON 里还有注释/尾逗号。
 * 这里做：去代码块 → 找第一个 { 或 [ → 括号配对截取 → 宽松修复 → parse
 */
export function extractJsonBlock(raw: string): { value: unknown; error?: string } {
  let s = (raw ?? "").trim();
  if (!s) return { value: null, error: "模型返回为空" };

  // 去掉 ``` 围栏
  s = s.replace(/```json/gi, "```").replace(/```/g, "").trim();

  const tryParse = (x: string) => {
    try {
      return { ok: true as const, v: JSON.parse(x) };
    } catch {
      return { ok: false as const };
    }
  };

  const direct = tryParse(s);
  if (direct.ok) return { value: direct.v };

  // 找第一个 { 或 [，按括号配对截取
  const start = s.search(/[{[]/);
  if (start >= 0) {
    const open = s[start];
    const close = open === "{" ? "}" : "]";
    let depth = 0;
    let inStr = false;
    let esc = false;
    for (let i = start; i < s.length; i++) {
      const c = s[i];
      if (inStr) {
        if (esc) esc = false;
        else if (c === "\\") esc = true;
        else if (c === '"') inStr = false;
        continue;
      }
      if (c === '"') inStr = true;
      else if (c === open) depth++;
      else if (c === close) {
        depth--;
        if (depth === 0) {
          const slice = s.slice(start, i + 1);
          const r = tryParse(slice);
          if (r.ok) return { value: r.v };
          // 宽松修复：去行注释 / 尾逗号
          const cleaned = slice
            .replace(/^\s*\/\/.*$/gm, "")
            .replace(/,\s*([}\]])/g, "$1");
          const r2 = tryParse(cleaned);
          if (r2.ok) return { value: r2.v };
          return { value: null, error: `模型返回的内容不是合法 JSON（开头：${slice.slice(0, 60)}…）` };
        }
      }
    }
  }

  return { value: null, error: `模型没按 JSON 返回，内容是：${s.slice(0, 80)}…` };
}
type RemoteRawField = {
  name: string;
  type?: string;
  size?: number;
  offset?: number;
  byteOrder?: string;
  hex?: string;
  value?: number;
  auto?: string;
  valueExpr?: string;
  enumMap?: Record<string, string>;
  enumMulti?: boolean;
  bits?: string;
  desc?: string;
};

function mapRemoteFields(raw: RemoteRawField[] | undefined, fallbackLen: number, strictCmd = false): PdlField[] {
  const allowed: PdlField["type"][] = ["uint", "int", "float", "bool", "enum", "bitfield", "bytes", "string", "crc", "bcd"];
  const list = (raw ?? []).map((f, i) => {
    const t = allowed.includes(f.type as PdlField["type"]) ? (f.type as PdlField["type"]) : f.hex ? "bytes" : "uint";
    const emap: Record<number, string> | undefined =
      f.enumMap && typeof f.enumMap === "object"
        ? Object.fromEntries(
            Object.entries(f.enumMap)
              .map(([k, v]) => [Number(k), String(v)] as const)
              .filter(([k]) => Number.isFinite(k)),
          )
        : undefined;
    const isCmd = /^(cmd|func|code|opcode|command|命令字?|指令码?|功能码)$/i.test((f.name || "").trim());
    const hasMultiEnum = emap && Object.keys(emap).length > 1;
    const expectVal = strictCmd && isCmd && !hasMultiEnum && typeof f.value === "number" ? f.value : undefined;
    return {
      id: `${f.name || "f"}_${i}`,
      name: f.name || `field${i + 1}`,
      type: t,
      size: Number(f.size) || 1,
      offset: typeof f.offset === "number" ? f.offset : i,
      byteOrder: (f.byteOrder as PdlField["byteOrder"]) ?? undefined,
      hex: f.hex ? String(f.hex).replace(/^0x/i, "").toUpperCase() : undefined,
      value: typeof f.value === "number" ? f.value : 0,
      expect: expectVal,
      valueFormat: isCmd ? "hex" : undefined,
      auto: f.auto === "frameLength" ? ("frameLength" as const) : undefined,
      valueExpr: f.valueExpr || undefined,
      enumMap: emap && Object.keys(emap).length ? emap : undefined,
      enumMulti: f.enumMulti ? true : undefined,
      bits: f.bits || undefined,
      desc: f.desc,
    } as PdlField;
  });
  return normalizeOffsets(
    list.length ? list : [{ id: "payload", name: "payload", type: "bytes", size: Math.max(1, fallbackLen), offset: 0 }],
  );
}

export async function remoteDraft(text: string, cfg: AiConfig, opts?: AiDraftOptions): Promise<DraftResult> {
  const hdrHint = opts?.defaultHeader ? `\n- 当前产品配置的默认帧头为 ${opts.defaultHeader}，若文档未显式写其它帧头可优先使用它` : "";
  const messages = [
    { role: "system", content: SYSTEM_PROMPT },
    { role: "user", content: `${SYSTEM_PROMPT}\n${frameHints(text)}${hdrHint}\n=== 待解析文档开始 ===\n${text.slice(0, 12000)}\n=== 待解析文档结束 ===\n\n现在请直接输出 JSON（只输出 JSON 对象本身，不要 Markdown、不要解释、不要提问）。` },
  ];
  const picked = await chatJson(cfg, messages);
  if (!picked.value) throw new Error(picked.error ?? "模型返回无法解析");
  const parsed = picked.value as {
    name?: string;
    protocols?: { name?: string; fields?: RemoteRawField[]; checksum?: { algorithm?: string | null } }[];
    messages?: { name?: string; fields?: RemoteRawField[] }[];
    fields?: RemoteRawField[];
    checksum?: { algorithm?: string | null };
    unresolved?: string[];
  };

  const sample = extractSample(text);
  const now = Date.now();
  let protos: PdlProtocol[] = [];

  if (Array.isArray(parsed.protocols) && parsed.protocols.length > 0) {
    protos = parsed.protocols.map((rp, idx) => {
      const flds = mapRemoteFields(rp.fields, sample.length, parsed.protocols!.length > 1);
      const alg = (rp.checksum?.algorithm || parsed.checksum?.algorithm || opts?.defaultChecksum || "ADD8") as ChecksumAlgorithm;
      const dirHint = rp.name || "";
      const isRx = /应答|回复|上报|反馈|响应|控制板\s*[→>-]+\s*CSVS/i.test(dirHint);
      const isTx = /请求|下发|设定|控制|CSVS\s*[→>-]+\s*/i.test(dirHint) && !isRx;
      return {
        ...BINARY_PROTOCOL,
        id: `draft-${now}-${idx}`,
        name: rp.name || `AI 协议 ${idx + 1}`,
        version: "v1",
        direction: isRx ? "rx" : isTx ? "tx" : "both",
        framing: inferFramingFromFields(flds, opts?.defaultHeader),
        checksum: { algorithm: alg, from: 0, to: "len-1", endian: "little" },
        messages: [{ id: `m${idx}`, name: rp.name || `报文 ${idx + 1}`, fields: flds }],
        sampleFrame: sample.length ? toHex(sample) : "",
        updatedAt: "刚刚",
      };
    });
  } else if (Array.isArray(parsed.messages) && parsed.messages.length > 0) {
    const alg = (parsed.checksum?.algorithm || opts?.defaultChecksum || "ADD8") as ChecksumAlgorithm;
    const msgs = parsed.messages.map((rm, idx) => ({
      id: `m${idx}`,
      name: rm.name || `报文 ${idx + 1}`,
      fields: mapRemoteFields(rm.fields, sample.length, parsed.messages!.length > 1),
    }));
    protos = [
      {
        ...BINARY_PROTOCOL,
        id: `draft-${now}`,
        name: parsed.name || "AI 草稿协议（远程）",
        version: "v1",
        framing: inferFramingFromFields(msgs[0]?.fields ?? [], opts?.defaultHeader),
        checksum: { algorithm: alg, from: 0, to: "len-1", endian: "little" },
        messages: msgs,
        sampleFrame: sample.length ? toHex(sample) : "",
        updatedAt: "刚刚",
      },
    ];
  } else {
    const flds = mapRemoteFields(parsed.fields, sample.length);
    const alg = (parsed.checksum?.algorithm || opts?.defaultChecksum || "CRC16/MODBUS") as ChecksumAlgorithm;
    protos = [
      {
        ...BINARY_PROTOCOL,
        id: `draft-${now}`,
        name: parsed.name || "AI 草稿协议（远程）",
        version: "v1",
        framing: inferFramingFromFields(flds, opts?.defaultHeader),
        checksum: { algorithm: alg, from: 0, to: "len-2", endian: "little" },
        messages: [{ id: "status", name: "状态上报", fields: flds }],
        sampleFrame: sample.length ? toHex(sample) : "",
        updatedAt: "刚刚",
      },
    ];
  }

  const protocol = protos[0];
  const result = validateDraft(protocol, sample);
  const issues = [...result.issues];
  if (protos.length > 1) {
    issues.unshift({ level: "info", text: `DeepSeek 生成了 ${protos.length} 个独立协议：${protos.map((p) => p.name).join("、")}` });
  }
  for (const u of parsed.unresolved ?? []) issues.push({ level: "warn", text: `待确认：${u}` });
  return { ...result, protocols: protos.length > 1 ? protos : undefined, issues, source: "remote" };
}

/** 把草稿应用到指定产品（返回可写库的协议对象） */
export function draftToProtocol(d: DraftResult, productId: string, name: string): PdlProtocol {
  return {
    ...d.protocol,
    id: `proto-${Date.now()}`,
    name,
    version: "v1",
    productId,
    messages: d.protocol.messages.map((m) => ({
      ...m,
      fields: m.fields.map((f) => ({ ...f })),
    })),
  };
}

/** 供 UI 预览：用草稿协议组包一次 */
export function previewBytes(d: DraftResult): string {
  try {
    const msg = d.protocol.messages[0];
    const bytes = encodeMessage(d.protocol, msg, {});
    return toHex(bytes);
  } catch {
    return "—";
  }
}

export { detectMessage };

/* ================= 自动化测试用例与产品 AI 生成（支持 DeepSeek） ================= */

export interface GeneratedCaseAction {
  protocolId: string;
  protocolName: string;
  intervalMs: number;
  fields: { fieldName: string; step: number; customInit?: number }[];
}

export interface GeneratedCaseDraft {
  name: string;
  intervalMs: number;
  repeat: number;
  actions: GeneratedCaseAction[];
  assertions: { expectHex?: string; fieldName?: string; op: string; val: string | number }[];
  explanation: string;
}

export interface GeneratedProductDraft {
  productName: string;
  subProductName: string;
  protocols: {
    name: string;
    fields: PdlField[];
    checksumAlg: ChecksumAlgorithm;
    sampleFrame?: string;
  }[];
  caseName: string;
  caseActions: {
    protocolIndex: number;
    intervalMs: number;
    fields: { fieldName: string; step: number; customInit?: number }[];
  }[];
  explanation: string;
}

/** 本地规则推演生成测试用例（离线无需 Key） */
export function localGenerateCaseDraft(userPrompt: string, protocols: PdlProtocol[]): GeneratedCaseDraft {
  const actions: GeneratedCaseAction[] = [];
  const text = userPrompt.toLowerCase();

  // 1. 尝试匹配心跳
  const hasHeartbeat = text.includes("心跳") || text.includes("heartbeat") || text.includes("ping");
  const hbProto = protocols.find((p) => p.name.includes("心跳") || p.name.toLowerCase().includes("heartbeat")) ?? protocols[0];

  if (hasHeartbeat && hbProto) {
    actions.push({
      protocolId: hbProto.id,
      protocolName: hbProto.name,
      intervalMs: 1000,
      fields: [],
    });
  }

  // 2. 尝试匹配业务协议（得分、行走、状态）
  const statusProto = protocols.find((p) => p.id !== hbProto?.id) ?? hbProto ?? protocols[0];
  if (statusProto) {
    const fieldsRules: { fieldName: string; step: number; customInit?: number }[] = [];
    const fields = statusProto.messages[0]?.fields.filter((f) => f.type !== "crc" && f.offset >= 0) ?? [];

    for (const f of fields) {
      const fn = f.name.toLowerCase();
      // 得分 +1
      if ((fn.includes("分") || fn.includes("score")) && (text.includes("分") || text.includes("+1") || text.includes("1"))) {
        fieldsRules.push({ fieldName: f.name, step: 1, customInit: 0 });
      }
      // 行走 +10
      else if ((fn.includes("走") || fn.includes("距") || fn.includes("distance") || fn.includes("pos")) && (text.includes("走") || text.includes("距") || text.includes("+10") || text.includes("10"))) {
        fieldsRules.push({ fieldName: f.name, step: 10, customInit: 0 });
      }
      // 速度 +5
      else if ((fn.includes("速") || fn.includes("speed")) && text.includes("速")) {
        fieldsRules.push({ fieldName: f.name, step: 5, customInit: 0 });
      }
    }

    // 如果没命中具体名字，但用户提到了数字增量，为前两个数值字段绑定步长
    if (fieldsRules.length === 0 && fields.length > 0) {
      const numericFields = fields.filter((f) => f.type === "uint" || f.type === "int");
      if (numericFields[0]) fieldsRules.push({ fieldName: numericFields[0].name, step: 1, customInit: 0 });
      if (numericFields[1]) fieldsRules.push({ fieldName: numericFields[1].name, step: 10, customInit: 0 });
    }

    actions.push({
      protocolId: statusProto.id,
      protocolName: statusProto.name,
      intervalMs: 1000,
      fields: fieldsRules,
    });
  }

  return {
    name: userPrompt.length > 20 ? userPrompt.slice(0, 18) + "…" : userPrompt || "自动化自增测试",
    intervalMs: 1000,
    repeat: 100,
    actions: actions.length > 0 ? actions : (statusProto ? [{ protocolId: statusProto.id, protocolName: statusProto.name, intervalMs: 1000, fields: [] }] : []),
    assertions: [],
    explanation: "本地离线引擎：已自动匹配协议并为得分/行走字段绑定自增步长（无需联网）。",
  };
}

/** 调用 DeepSeek / OpenAI 模型生成自动化测试用例 */
export async function remoteGenerateCaseDraft(userPrompt: string, protocols: PdlProtocol[], cfg: AiConfig): Promise<GeneratedCaseDraft> {
  const protoDescriptions = protocols.map((p, i) => {
    const flds = p.messages[0]?.fields.filter((f) => f.type !== "crc" && f.offset >= 0).map((f) => `${f.name}(${f.type},初始${f.value ?? 0})`).join(", ");
    return `${i + 1}. 协议名称: "${p.name}", id: "${p.id}", 可用字段: [${flds}]`;
  }).join("\n");

  const system = `你是嵌入式串口自动化专家。在串口自动化测试中，“变量”永远都是通信协议里的字段数据。
现有通信协议列表：
${protoDescriptions}

用户需求：${userPrompt}

请根据用户需求，从已有协议列表中挑出需要执行的协议，并为其中的字段配置步长（step：每次自增/自减多少）和初始值（customInit）。
要求：只输出标准 JSON 格式，不要 Markdown 代码块，不要额外文字说明。
JSON 格式示例：
{
  "name": "用例名称",
  "intervalMs": 1000,
  "repeat": 100,
  "actions": [
    {
      "protocolId": "协议ID",
      "protocolName": "协议名称",
      "intervalMs": 1000,
      "fields": [
        { "fieldName": "字段名", "step": 1, "customInit": 0 }
      ]
    }
  ],
  "assertions": [],
  "explanation": "简短设计意图"
}`;

  const messages = [
    { role: "system", content: system },
    { role: "user", content: `请根据下面的需求编排自动化测试用例，并直接输出 JSON（只输出 JSON 对象，不要解释、不要提问）。\n\n需求：${userPrompt}` },
  ];
  const picked = await chatJson(cfg, messages);
  if (!picked.value) throw new Error(picked.error ?? "模型返回无法解析");
  const parsed = picked.value as GeneratedCaseDraft;

  // 校验补齐协议 ID
  const fixedActions: GeneratedCaseAction[] = (parsed.actions ?? []).map((act) => {
    const matchedProto = protocols.find((p) => p.id === act.protocolId || p.name === act.protocolName) ?? protocols[0];
    return {
      protocolId: matchedProto?.id ?? act.protocolId,
      protocolName: matchedProto?.name ?? act.protocolName,
      intervalMs: Number(act.intervalMs) || 1000,
      fields: (act.fields ?? []).map((f) => ({
        fieldName: f.fieldName,
        step: Number(f.step) || 0,
        customInit: f.customInit !== undefined ? Number(f.customInit) : undefined,
      })),
    };
  });

  return {
    name: parsed.name || "AI 编排自动化用例",
    intervalMs: Number(parsed.intervalMs) || 1000,
    repeat: Number(parsed.repeat) || 100,
    actions: fixedActions,
    assertions: parsed.assertions ?? [],
    explanation: parsed.explanation || "由 DeepSeek 模型智能编排生成。",
  };
}

/** 本地生成整套产品与测试（离线无需 Key） */
export function localGenerateProductDraft(userPrompt: string): GeneratedProductDraft {
  const prodName = userPrompt.trim() || "智能车载控制终端";
  return {
    productName: prodName,
    subProductName: "主控制器MCU",
    protocols: [
      {
        name: "心跳保活帧",
        checksumAlg: "ADD8",
        fields: [
          { id: "h1", name: "帧头", type: "uint", size: 1, offset: 0, value: 0x7e, hex: "7E", desc: "固定起始符" },
          { id: "h2", name: "功能码", type: "uint", size: 1, offset: 1, value: 0x01, desc: "01=心跳" },
          { id: "h3", name: "心跳计数", type: "uint", size: 2, offset: 2, value: 0, desc: "序列号" },
          { id: "h4", name: "校验和", type: "crc", size: 1, offset: 4, desc: "SUM8校验" },
          { id: "h5", name: "帧尾", type: "uint", size: 1, offset: 5, value: 0x7e, hex: "7E", desc: "固定结束符" },
        ],
        sampleFrame: "7E 01 00 00 7F 7E",
      },
      {
        name: "车辆状态上报帧",
        checksumAlg: "CRC16/MODBUS",
        fields: [
          { id: "v1", name: "帧头", type: "uint", size: 1, offset: 0, value: 0xaa, hex: "AA", desc: "固定起始符" },
          { id: "v2", name: "命令字", type: "uint", size: 1, offset: 1, value: 0x02, desc: "02=状态" },
          { id: "v3", name: "车辆得分", type: "uint", size: 2, offset: 2, value: 0, desc: "实时比赛得分" },
          { id: "v4", name: "行走距离", type: "uint", size: 4, offset: 4, value: 0, desc: "行驶距离(米)" },
          { id: "v5", name: "当前车速", type: "uint", size: 2, offset: 8, value: 20, desc: "速度(km/h)" },
          { id: "v6", name: "CRC校验", type: "crc", size: 2, offset: 10, desc: "CRC16低字节先" },
          { id: "v7", name: "帧尾", type: "uint", size: 1, offset: 12, value: 0x55, hex: "55", desc: "固定结束符" },
        ],
        sampleFrame: "AA 02 00 00 00 00 00 00 00 14 38 F7 55",
      },
    ],
    caseName: `${prodName} 自动化自增测试`,
    caseActions: [
      {
        protocolIndex: 0,
        intervalMs: 1000,
        fields: [{ fieldName: "心跳计数", step: 1, customInit: 0 }],
      },
      {
        protocolIndex: 1,
        intervalMs: 1000,
        fields: [
          { fieldName: "车辆得分", step: 1, customInit: 0 },
          { fieldName: "行走距离", step: 10, customInit: 0 },
        ],
      },
    ],
    explanation: "本地离线生成：包含标准心跳保活帧与车辆状态上报帧，并预置了每秒得分+1与行走+10米的自动化测试用例。",
  };
}

/** 远程 DeepSeek 生成整套产品与测试 */
export async function remoteGenerateProductDraft(userPrompt: string, cfg: AiConfig): Promise<GeneratedProductDraft> {
  const system = `你是嵌入式软硬件架构专家。请根据用户的一句话产品设想，设计该产品的完整串口通信方案。
方案必须包含：
1. 产品名称与子产品模块名称
2. 2个通信协议（通常为心跳保活帧和状态交互帧，必须包含清晰的字段名、类型uint/int/bytes/crc、字节大小size、偏移offset、默认值value）
3. 1个全自动测试用例（引用生成的协议，并在关键字段上配置每秒递增步长step）
必须只返回纯 JSON，严禁输出任何 Markdown 标记或多余文字。
JSON 格式：
{
  "productName": "产品名称",
  "subProductName": "主模块MCU",
  "protocols": [
    {
      "name": "协议名称",
      "checksumAlg": "CRC16/MODBUS",
      "fields": [
        { "name": "帧头", "type": "uint", "size": 1, "offset": 0, "value": 126, "hex": "7E", "desc": "说明" },
        { "name": "校验码", "type": "crc", "size": 2, "offset": 5, "desc": "CRC" }
      ]
    }
  ],
  "caseName": "自动化测试用例名称",
  "caseActions": [
    {
      "protocolIndex": 1,
      "intervalMs": 1000,
      "fields": [{ "fieldName": "字段名", "step": 10, "customInit": 0 }]
    }
  ],
  "explanation": "设计意图"
}`;

  const messages = [
    { role: "system", content: system },
    { role: "user", content: `请根据下面的需求设计整套产品，并直接输出 JSON（只输出 JSON 对象，不要解释、不要提问）。\n\n需求：${userPrompt}` },
  ];
  const picked = await chatJson(cfg, messages);
  if (!picked.value) throw new Error(picked.error ?? "模型返回无法解析");
  const parsed = picked.value as GeneratedProductDraft;

  // 格式化字段
  const formattedProtocols = (parsed.protocols ?? []).map((p, pIdx) => {
    let curOff = 0;
    const flds: PdlField[] = (p.fields ?? []).map((f, fIdx) => {
      const size = Number(f.size) || 1;
      const off = typeof f.offset === "number" ? f.offset : curOff;
      curOff = off + size;
      return {
        id: `f_${pIdx}_${fIdx}_${Date.now()}`,
        name: f.name,
        type: (["uint", "int", "float", "bool", "enum", "bytes", "crc", "reserved"].includes(f.type) ? f.type : "uint") as PdlField["type"],
        size,
        offset: off,
        value: f.value ?? 0,
        hex: f.hex,
        desc: f.desc,
      };
    });
    return {
      name: p.name,
      checksumAlg: (p.checksumAlg as ChecksumAlgorithm) || "CRC16/MODBUS",
      fields: flds,
      sampleFrame: p.sampleFrame,
    };
  });

  return {
    productName: parsed.productName || userPrompt,
    subProductName: parsed.subProductName || "主控制器",
    protocols: formattedProtocols,
    caseName: parsed.caseName || `${parsed.productName} 自动化测试`,
    caseActions: parsed.caseActions ?? [],
    explanation: parsed.explanation || "由 DeepSeek 模型智能架构生成。",
  };
}
