import { useEffect, useMemo, useRef, useState } from "react";
import { useStore } from "../engine/store";
import { Icon, IC } from "../components/Icon";
import { EmptyState } from "../components/Empty";
import { MatchRuleEditor } from "../components/MatchRuleEditor";
import { ProtocolDebug } from "./ProtocolDebug";
import { parseHex, toHex, type ByteOrder } from "../engine/bytes";
import { messageLength, type PdlField, type PdlMessage, type PdlProtocol } from "../engine/pdl";
import { decodeEnumLabels, detectChecksum, extractMessageCmdMeta, formatEnumValue, roundTrip } from "../engine/codec";
import {
  ALGORITHM_GROUPS,
  ALGORITHM_META,
  CHECKSUM_ALGORITHMS,
  type ChecksumAlgorithm,
} from "../engine/crc";

/** 真正支持编解码的字段类型 */
const TYPE_OPTIONS: PdlField["type"][] = [
  "uint",
  "int",
  "float",
  "bcd",
  "bool",
  "bitfield",
  "enum",
  "bytes",
  "string",
  "crc",
];

const FRAMING_MODES: { key: PdlProtocol["framing"]["mode"]; label: string; hint: string }[] = [
  { key: "silence-gap", label: "静默间隔", hint: "按字节间隔断帧（最常见的私有协议）" },
  { key: "fixed", label: "定长", hint: "每帧字节数固定" },
  { key: "delimiter", label: "分隔符", hint: "用帧尾字节断帧，如 0D 0A" },
  { key: "length-field", label: "长度字段", hint: "帧内有长度字节" },
  { key: "script", label: "脚本", hint: "自定义分帧逻辑" },
];

/** 按当前顺序重算 offset（保留用户拖拽顺序，支持校验位后带帧尾字节） */
function recalc(fields: PdlField[]): PdlField[] {
  let off = 0;
  return fields.map((f) => {
    if (f.offset < 0) return f;
    if (f.offsetExpr) return { ...f };
    const next = { ...f, offset: off };
    off += Math.max(0, f.size);
    return next;
  });
}

function cloneMessages(msgs: PdlMessage[]): PdlMessage[] {
  return msgs.map((m) => ({ ...m, fields: m.fields.map((f) => ({ ...f })) }));
}

/** 枚举文本 → 映射（默认十六进制；d 前缀为十进制） */
function textToEnum(text?: string): Record<number, string> | undefined {
  if (!text || !text.trim()) return undefined;
  const out: Record<number, string> = {};
  for (const seg of text.split(/[,，;\n]+/)) {
    const m = seg.trim().match(/^(d\d+|0x[0-9a-fA-F]+|[0-9a-fA-F]{1,4})\s*[=:：]\s*(.+)$/i);
    if (!m) continue;
    const raw = m[1];
    const key = /^d\d+$/i.test(raw) ? Number(raw.slice(1)) : parseInt(raw.replace(/^0x/i, ""), 16);
    if (Number.isFinite(key)) out[key] = m[2].trim();
  }
  return Object.keys(out).length ? out : undefined;
}

function enumToText(map?: Record<number, string>): string {
  if (!map) return "";
  return Object.entries(map)
    .map(([k, v]) => `${Number(k).toString(16).toUpperCase()}=${v}`)
    .join(", ");
}

function parseEnumKeyInput(raw: string): number | null {
  const t = raw.trim();
  if (!t) return null;
  if (/^0x[0-9a-fA-F]+$/i.test(t)) return parseInt(t.slice(2), 16);
  if (/^d\d+$/i.test(t)) return Number(t.slice(1));
  if (/^[0-9a-fA-F]+$/.test(t) && /[a-fA-F]/.test(t)) return parseInt(t, 16);
  const n = Number(t);
  return Number.isFinite(n) ? Math.trunc(n) : null;
}

type EnumDraftRow = { keyText: string; label: string };

interface EnumEditorState {
  fieldId: string;
  fieldName: string;
  multi: boolean;
  rows: EnumDraftRow[];
  previewVal: number;
}

function formatFieldValue(f: PdlField): string {
  if (f.hex !== undefined) return f.hex;
  if (f.valueFormat === "hex") {
    return Number(f.value ?? 0).toString(16).toUpperCase().padStart(Math.max(2, (f.size || 1) * 2), "0");
  }
  return String(f.value ?? 0);
}

/** 通用失焦提交文本/数值输入框：输入过程不触发解析校验报错，移出焦点或按回车再验证提交 */
function BlurInput({
  value,
  className,
  type = "text",
  min,
  placeholder,
  title,
  onFocusChange,
  onCommit,
}: {
  value: string;
  className?: string;
  type?: "text" | "number";
  min?: number;
  placeholder?: string;
  title?: string;
  onFocusChange?: (focused: boolean) => void;
  onCommit: (val: string) => void;
}) {
  const [draft, setDraft] = useState(value);
  const [focused, setFocused] = useState(false);
  const draftRef = useRef(draft);
  const dirtyRef = useRef(false);
  const commitRef = useRef(onCommit);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  commitRef.current = onCommit;

  useEffect(() => {
    if (!focused) {
      setDraft(value);
      draftRef.current = value;
      dirtyRef.current = false;
    }
  }, [value, focused]);

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (dirtyRef.current) {
        dirtyRef.current = false;
        commitRef.current(draftRef.current);
      }
    };
  }, []);

  return (
    <input
      type={type}
      min={min}
      className={className}
      placeholder={placeholder}
      title={title}
      value={focused ? draft : value}
      onFocus={() => {
        setFocused(true);
        setDraft(value);
        draftRef.current = value;
        dirtyRef.current = false;
        onFocusChange?.(true);
      }}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        draftRef.current = next;
        dirtyRef.current = true;
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          if (dirtyRef.current) {
            dirtyRef.current = false;
            commitRef.current(draftRef.current);
          }
        }, 180);
      }}
      onBlur={() => {
        if (timerRef.current) clearTimeout(timerRef.current);
        setFocused(false);
        onFocusChange?.(false);
        if (dirtyRef.current || draftRef.current !== value) {
          dirtyRef.current = false;
          onCommit(draftRef.current);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}

/** 值输入框：输入过程自由不抢光标，停顿 180ms / 移出 / 回车实时自动保存 */
function FieldValueInput({
  field,
  onCommit,
}: {
  field: PdlField;
  onCommit: (patch: Partial<PdlField>) => void;
}) {
  const formatted = formatFieldValue(field);
  const [draft, setDraft] = useState(formatted);
  const [focused, setFocused] = useState(false);
  const draftRef = useRef(draft);
  const dirtyRef = useRef(false);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    if (!focused) {
      setDraft(formatted);
      draftRef.current = formatted;
      dirtyRef.current = false;
    }
  }, [formatted, focused]);

  const applyDraft = (raw: string) => {
    const s = raw.trim();
    if (!s) {
      onCommit({ value: 0, hex: undefined });
      return;
    }
    if (field.valueFormat === "hex" && /^[0-9a-fA-F]+$/.test(s)) {
      onCommit({ value: parseInt(s, 16) || 0, hex: undefined });
      return;
    }
    const looksHex = field.type === "bytes" || /\s/.test(s) || (/[a-fA-F]/.test(s) && !/^0x/i.test(s));
    if (looksHex && /^[0-9a-fA-F\s]+$/.test(s)) {
      const clean = s.replace(/\s/g, "");
      const bytes = Math.floor(clean.length / 2);
      onCommit({
        hex: s.toUpperCase(),
        value: 0,
        ...(field.sizeExpr || bytes < 1 ? {} : { size: bytes }),
      });
    } else if (/^0x[0-9a-fA-F]+$/i.test(s)) {
      onCommit({ value: Number(s), hex: undefined });
    } else {
      const num = Number(s);
      if (Number.isFinite(num)) onCommit({ value: num, hex: undefined });
    }
  };
  const applyRef = useRef(applyDraft);
  applyRef.current = applyDraft;

  useEffect(() => {
    return () => {
      if (timerRef.current) clearTimeout(timerRef.current);
      if (dirtyRef.current) {
        dirtyRef.current = false;
        applyRef.current(draftRef.current);
      }
    };
  }, []);

  return (
    <input
      className="cell-input"
      value={focused ? draft : formatted}
      title={field.valueFormat === "hex" ? "十六进制填写（自动实时保存，移出或回车确认）" : "十进制、0x十六进制或字节串（自动实时保存，移出或回车确认）"}
      placeholder={field.valueFormat === "hex" ? "0A" : "0 / 0x1F / DE 21"}
      onFocus={() => {
        setFocused(true);
        setDraft(formatted);
        draftRef.current = formatted;
        dirtyRef.current = false;
      }}
      onChange={(e) => {
        const next = e.target.value;
        setDraft(next);
        draftRef.current = next;
        dirtyRef.current = true;
        if (timerRef.current) clearTimeout(timerRef.current);
        timerRef.current = setTimeout(() => {
          if (dirtyRef.current) {
            dirtyRef.current = false;
            applyRef.current(draftRef.current);
          }
        }, 180);
      }}
      onBlur={() => {
        if (timerRef.current) clearTimeout(timerRef.current);
        setFocused(false);
        if (dirtyRef.current || draftRef.current !== formatted) {
          dirtyRef.current = false;
          applyDraft(draftRef.current);
        }
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.currentTarget.blur();
        }
      }}
    />
  );
}

export function ProtocolPage() {
  const {
    protocols,
    products,
    activeProductId,
    activeProtocolId,
    updateProtocol,
    updateProduct,
    duplicateProtocol,
    openDialog,
    setView,
    setShowRoundTripModal,
    saveOk,
    saveError,
    lastSavedAt,
  } = useStore();

  const activeProduct = products.find((p) => p.id === activeProductId) ?? products[0];
  const active = protocols.find((p) => p.id === activeProtocolId);

  const [messages, setMessages] = useState<PdlMessage[]>(() => (active ? cloneMessages(active.messages) : []));
  const [msgId, setMsgId] = useState(() => active?.messages[0]?.id ?? "");
  const [framing, setFraming] = useState<PdlProtocol["framing"]["mode"]>(active?.framing.mode ?? "silence-gap");
  const [gapMs, setGapMs] = useState(active?.framing.gapMs ?? 20);
  const [prefix, setPrefix] = useState(active?.framing.prefix ?? "");
  const [algorithm, setAlgorithm] = useState<ChecksumAlgorithm>(active?.checksum.algorithm ?? "ADD8");
  const [checksumFrom, setChecksumFrom] = useState(active?.checksum.from ?? 0);
  const [sampleHex, setSampleHex] = useState(active?.sampleFrame ?? "");
  const [editedHere, setEditedHere] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const [debugOpen, setDebugOpen] = useState(false);
  const [builderOpen, setBuilderOpen] = useState(false);
  const [builderSample, setBuilderSample] = useState("");
  const [builderSplit, setBuilderSplit] = useState("");
  const [dragFieldId, setDragFieldId] = useState<string | null>(null);
  const [dragReadyId, setDragReadyId] = useState<string | null>(null);
  const [overFieldId, setOverFieldId] = useState<string | null>(null);
  const [enumEditor, setEnumEditor] = useState<EnumEditorState | null>(null);
  const [multiOpenId, setMultiOpenId] = useState<string>("");
  const [sampleFocused, setSampleFocused] = useState(false);
  const [enumFocusIdx, setEnumFocusIdx] = useState<number | null>(null);

  useEffect(() => {
    if (!multiOpenId) return;
    const onDown = () => setMultiOpenId("");
    window.addEventListener("mousedown", onDown);
    return () => window.removeEventListener("mousedown", onDown);
  }, [multiOpenId]);

  // 切换协议 → 同步本地编辑态
  useEffect(() => {
    if (!active) return;
    setMessages(cloneMessages(active.messages));
    setMsgId(active.messages[0]?.id ?? "");
    setFraming(active.framing.mode);
    setGapMs(active.framing.gapMs);
    setPrefix(active.framing.prefix ?? "");
    setAlgorithm(active.checksum.algorithm);
    setChecksumFrom(active.checksum.from ?? 0);
    setSampleHex(active.sampleFrame ?? "");
    setEditedHere(false);
    setSelectedId("");
  }, [active?.id]);

  // 外部（例如 RoundTripModal 一键应用算法 或 Inspector 设为样例帧）改了当前协议时同步回来
  useEffect(() => {
    if (!active) return;
    if (active.checksum.algorithm !== algorithm) setAlgorithm(active.checksum.algorithm);
    if ((active.checksum.from ?? 0) !== checksumFrom) setChecksumFrom(active.checksum.from ?? 0);
    if ((active.sampleFrame ?? "") !== sampleHex) setSampleHex(active.sampleFrame ?? "");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [active?.checksum.algorithm, active?.checksum.from, active?.sampleFrame]);

  const msg = messages.find((m) => m.id === msgId) ?? messages[0];
  const fields = msg?.fields ?? [];
  const frameLen = msg ? messageLength(msg) : 0;

  const localProto: PdlProtocol | undefined = useMemo(() => {
    if (!active) return undefined;
    return {
      ...active,
      framing: { ...active.framing, mode: framing, gapMs, prefix: prefix.trim() || undefined },
      checksum: { ...active.checksum, algorithm, from: checksumFrom },
      messages,
    };
  }, [active, framing, gapMs, prefix, algorithm, checksumFrom, messages]);

  const sample = useMemo(() => parseHex(sampleHex), [sampleHex]);

  const rt = useMemo(() => {
    if (!localProto || !sample.length) return null;
    try {
      return roundTrip(localProto, sample, msg?.id);
    } catch {
      return null;
    }
  }, [localProto, sample, msg?.id]);

  const crcGuess = useMemo(() => {
    if (!localProto || !sample.length) return [];
    try {
      return detectChecksum(localProto, sample).filter((x) => x.ok);
    } catch {
      return [];
    }
  }, [localProto, sample]);

  const syncToStore = (
    nextMessages: PdlMessage[],
    nextFraming = framing,
    nextGap = gapMs,
    nextPrefix = prefix,
    nextAlgo = algorithm,
    nextFrom = checksumFrom,
    nextSample = sampleHex,
  ) => {
    if (!active) return;
    updateProtocol(active.id, {
      messages: nextMessages,
      framing: { ...active.framing, mode: nextFraming, gapMs: nextGap, prefix: nextPrefix.trim() || undefined },
      checksum: { ...active.checksum, algorithm: nextAlgo, from: nextFrom },
      sampleFrame: nextSample,
    });
    setEditedHere(true);
  };

  const patchFields = (next: PdlField[]) => {
    if (!msg) return;
    const nextMsgs = messages.map((m) => (m.id === msg.id ? { ...m, fields: next } : m));
    setMessages(nextMsgs);
    syncToStore(nextMsgs);
  };

  const updateField = (id: string, patch: Partial<PdlField>) => {
    patchFields(recalc(fields.map((f) => (f.id === id ? { ...f, ...patch } : f))));
  };

  /** 批量设置多字节数据字段的大小端（不覆盖固定字节/单字节/校验） */
  const applyEndianToAll = (order: ByteOrder) => {
    let changed = 0;
    const next = fields.map((f) => {
      if ((f.size > 1 || f.sizeExpr) && f.type !== "crc" && f.type !== "bytes" && f.hex === undefined) {
        changed++;
        return { ...f, byteOrder: order };
      }
      return f;
    });
    if (changed > 0) patchFields(recalc(next));
  };

  /** 打开可视化枚举编辑器（支持单选与多选叠加 1+2=3） */
  const openEnumEditor = (f: PdlField) => {
    const entries = Object.entries(f.enumMap ?? {})
      .map(([k, v]) => [Number(k), v] as const)
      .filter(([k]) => Number.isFinite(k))
      .sort((a, b) => a[0] - b[0]);
    const useHex = f.valueFormat !== "dec" && entries.some(([k]) => k > 9);
    const rows: EnumDraftRow[] = entries.length
      ? entries.map(([k, v]) => ({
          keyText: useHex ? `0x${k.toString(16).toUpperCase().padStart(2, "0")}` : String(k),
          label: v,
        }))
      : [
          { keyText: "1", label: "功能1" },
          { keyText: "2", label: "功能2" },
          { keyText: "4", label: "功能3" },
        ];
    setEnumEditor({
      fieldId: f.id,
      fieldName: f.name,
      multi: !!f.enumMulti,
      rows,
      previewVal: Number(f.value ?? (entries.length ? entries[0][0] : 0)) || 0,
    });
  };

  const saveEnumEditor = () => {
    if (!enumEditor) return;
    const nextMap: Record<number, string> = {};
    for (const r of enumEditor.rows) {
      const k = parseEnumKeyInput(r.keyText);
      const label = r.label.trim();
      if (k !== null && label) nextMap[k] = label;
    }
    const hasKeys = Object.keys(nextMap).length > 0;
    updateField(enumEditor.fieldId, {
      enumMap: hasKeys ? nextMap : undefined,
      enumMulti: hasKeys ? enumEditor.multi : undefined,
    });
    setEnumEditor(null);
  };

  const addField = () => {
    const f: PdlField = {
      id: `f${Date.now()}`,
      name: `field${fields.length + 1}`,
      type: "uint",
      size: 1,
      offset: 0,
      value: 0,
      valueFormat: "hex",
    };
    patchFields(recalc([...fields, f]));
    setSelectedId(f.id);
  };

  const insertFieldAfter = (afterId: string) => {
    const idx = fields.findIndex((x) => x.id === afterId);
    const f: PdlField = {
      id: `f${Date.now()}_${Math.random().toString(36).slice(2, 5)}`,
      name: `field${fields.length + 1}`,
      type: "uint",
      size: 1,
      offset: 0,
      value: 0,
      valueFormat: "hex",
    };
    const next = fields.slice();
    next.splice(idx >= 0 ? idx + 1 : next.length, 0, f);
    patchFields(recalc(next));
    setSelectedId(f.id);
  };

  const removeField = (id: string) => patchFields(recalc(fields.filter((f) => f.id !== id)));

  const moveFieldTo = (fromId: string, toId: string) => {
    const i = fields.findIndex((f) => f.id === fromId);
    const j = fields.findIndex((f) => f.id === toId);
    if (i < 0 || j < 0 || i === j) return;
    const next = fields.slice();
    const [item] = next.splice(i, 1);
    next.splice(j, 0, item);
    patchFields(recalc(next));
  };

  /** 高级设置弹窗：只放枚举 / 位段 / 自动表达式 / 变长表达式等低频项 */
  const editFieldAdvanced = (f: PdlField) => {
    const adv: {
      key: string;
      label: string;
      value: string;
      type?: "text" | "number" | "checkbox" | "select";
      options?: { value: string; label: string }[];
      placeholder?: string;
    }[] = [];

    if (f.type === "crc") {
      adv.push({
        key: "algorithm",
        label: "校验算法",
        type: "select",
        value: algorithm,
        options: CHECKSUM_ALGORITHMS.map((a) => ({ value: a, label: `${ALGORITHM_META[a].label} · ${ALGORITHM_META[a].formula}` })),
      });
    }

    if (f.type === "bytes" || f.hex) {
      adv.push({ key: "hex", label: "固定字节HEX（留空=可填数值）", value: f.hex ?? "", placeholder: "DE 21 09 F6 60" });
    }

    if (f.type !== "crc" && f.type !== "bytes") {
      adv.push({
        key: "valueExprPreset",
        label: "自动计算",
        type: "select",
        value:
          f.auto === "frameLength"
            ? "auto-len"
            : f.valueExpr === "0xFF - len"
              ? "ff-len"
              : f.valueExpr === "0x100 - len"
                ? "100-len"
                : f.valueExpr
                  ? "custom"
                  : "",
        options: [
          { value: "", label: "不自动（手动填值）" },
          { value: "auto-len", label: "整帧长度" },
          { value: "ff-len", label: "长度反码 0xFF - len" },
          { value: "100-len", label: "长度补码 0x100 - len" },
          { value: "custom", label: "自定义表达式" },
        ],
      });
      adv.push({ key: "valueExpr", label: "自定义表达式", value: f.valueExpr ?? "", placeholder: "如 0xFF - len" });
      adv.push({ key: "enumMap", label: "枚举映射", value: enumToText(f.enumMap), placeholder: "60=启动, 61=停止" });
      if (f.type === "bool" || f.type === "bitfield") {
        adv.push({ key: "bits", label: "位段", value: f.bits ?? "", placeholder: "15..0" });
      }
      adv.push({ key: "unit", label: "单位", value: f.unit ?? "", placeholder: "如 mm / m / V" });
    }

    adv.push({ key: "sizeExpr", label: "变长长度表达式", value: f.sizeExpr ?? "", placeholder: "如 len - 5" });
    adv.push({ key: "offsetExpr", label: "动态偏移表达式", value: f.offsetExpr ?? "", placeholder: "如 len - 1" });

    openDialog({
      kind: "form",
      title: `高级设置 · ${f.name}`,
      desc: "常用类型、字节序、进制格式已可直接内联修改；这里配置表达式、枚举与位段。",
      fields: adv,
      okText: "应用",
      onOk: (v) => {
        const nextAlgo = v.algorithm ? (v.algorithm as ChecksumAlgorithm) : algorithm;
        if (v.algorithm && nextAlgo !== algorithm) {
          setAlgorithm(nextAlgo);
        }
        const valueExpr =
          v.valueExprPreset === "auto-len"
            ? undefined
            : v.valueExprPreset === "ff-len"
              ? "0xFF - len"
              : v.valueExprPreset === "100-len"
                ? "0x100 - len"
                : v.valueExprPreset === "custom"
                  ? v.valueExpr?.trim() || undefined
                  : undefined;
        const nextMsgs = messages.map((m) =>
          m.id === msg?.id
            ? {
                ...m,
                fields: recalc(
                  m.fields.map((it) =>
                    it.id === f.id
                      ? {
                          ...it,
                          auto: v.valueExprPreset === "auto-len" ? ("frameLength" as const) : undefined,
                          valueExpr,
                          hex: v.hex !== undefined ? v.hex.trim() || undefined : it.hex,
                          sizeExpr: v.sizeExpr?.trim() || undefined,
                          offsetExpr: v.offsetExpr?.trim() || undefined,
                          enumMap: v.enumMap !== undefined ? textToEnum(v.enumMap) : it.enumMap,
                          bits: v.bits !== undefined ? v.bits.trim() || undefined : it.bits,
                          unit: v.unit !== undefined ? v.unit.trim() || undefined : it.unit,
                        }
                      : it,
                  ),
                ),
              }
            : m,
        );
        setMessages(nextMsgs);
        syncToStore(nextMsgs, framing, gapMs, prefix, nextAlgo);
      },
    });
  };

  /** 从样例帧按字节切分生成字段 */
  const buildFromSample = () => {
    const bytes = parseHex(builderSample);
    if (!bytes.length) return;
    const parts = builderSplit
      .split(/[,，]+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => {
        const [sizeStr, ...nameParts] = x.split(":");
        return { size: Number(sizeStr.trim()), name: nameParts.join(":").trim() };
      })
      .filter((p) => Number.isFinite(p.size) && p.size > 0);

    const whole = parts.length === 0;
    const useParts = whole ? [{ size: bytes.length, name: "frame" }] : parts;
    let off = 0;
    const out: PdlField[] = [];
    for (let i = 0; i < useParts.length; i++) {
      const size = Math.min(useParts[i].size, bytes.length - off);
      if (size <= 0) break;
      const seg = bytes.slice(off, off + size);
      const isHeader = i === 0 && off === 0;
      const isLast = i === useParts.length - 1;
      const given = useParts[i].name;
      const segVal = size <= 4 ? seg.reduce((acc, b) => (acc << 8) | b, 0) : 0;
      out.push({
        id: `f${Date.now()}_${i}`,
        name: given || (isHeader ? "header" : isLast && size <= 2 ? "value" : `field${i + 1}`),
        type: isHeader ? "bytes" : size > 4 ? "bytes" : "uint",
        size,
        offset: 0,
        byteOrder: size > 1 ? "ABCD" : undefined,
        value: isHeader ? 0 : segVal,
        valueFormat: "hex",
        hex: isHeader ? seg.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join(" ") : undefined,
        desc: whole ? "整帧（固定报文）" : isHeader ? "帧头（固定）" : isLast && size <= 2 ? "数值（2 字节）" : `字段 ${i + 1}`,
      });
      off += size;
    }
    if (!out.length) return;
    const built: PdlMessage = { id: msg?.id ?? "frame", name: msg?.name ?? "报文", fields: recalc(out) };
    const nextMsgs = messages.length ? messages.map((m) => (m.id === built.id ? built : m)) : [built];
    setMessages(nextMsgs);
    setMsgId(built.id);
    setSelectedId(built.fields[0].id);
    setSampleHex(builderSample);
    syncToStore(nextMsgs, framing, gapMs, prefix, algorithm, checksumFrom, builderSample);
    setBuilderOpen(false);
  };

  const addMessage = () => {
    const base = msg ?? messages[0];
    const cmdField = base?.fields.find((f) => f.name === "cmd" || f.name === "func" || f.name === "code");
    const m: PdlMessage = {
      id: `m${Date.now()}`,
      name: `报文${messages.length + 1}`,
      fields: (base?.fields ?? []).map((f) => (f.id === cmdField?.id ? { ...f, value: Number(f.value ?? 0) + 1 } : { ...f })),
    };
    const nextMsgs = [...messages, m];
    setMessages(nextMsgs);
    setMsgId(m.id);
    syncToStore(nextMsgs);
  };

  const removeMessage = () => {
    if (messages.length <= 1) return;
    const rest = messages.filter((m) => m.id !== msgId);
    setMessages(rest);
    setMsgId(rest[0].id);
    syncToStore(rest);
  };

  if (!active) {
    return (
      <div className="page">
        <div className="page-head">
          <div className="page-title-wrap">
            <div className="page-title">
              <span>协议</span>
            </div>
          </div>
        </div>
        <div className="page-body">
          <div className="panel" style={{ flex: 1 }}>
            <div className="panel-body">
              <EmptyState
                icon={IC.protocolDoc}
                title="还没有选中协议"
                desc="在左侧工作区栏点一个协议，或者新建一个（或用右上角 AI 助手从文档导入）。"
              >
                <button className="btn" onClick={() => void import("../lib/actions").then((m) => m.newProtocol())}>
                  <Icon cp={IC.plus} size={11} color="var(--t2)" />
                  新建协议
                </button>
              </EmptyState>
            </div>
          </div>
        </div>
      </div>
    );
  }

  const editMeta = () => {
    openDialog({
      kind: "form",
      title: "协议信息",
      desc: "名称和版本会显示在页面标题、测试报告和终端解析列表里",
      fields: [
        { key: "name", label: "协议名称", value: active.name, placeholder: "如 起升PLC 控制协议" },
        { key: "version", label: "版本号", value: active.version, placeholder: "如 v3 / 2026.10" },
      ],
      okText: "保存",
      onOk: (v) => {
        const name = (v.name ?? "").trim() || active.name;
        const version = (v.version ?? "").trim() || active.version;
        updateProtocol(active.id, { name, version, updatedAt: "刚刚" });
        setEditedHere(true);
      },
    });
  };

  return (
    <div className="page">
      {/* 头部 */}
      <div className="page-head">
        <div className="page-title-wrap">
          <div className="page-title">
            <span>{active.name}</span>
            <span className="tag-mini" title="点击修改协议名称 / 版本" style={{ cursor: "pointer" }} onClick={editMeta}>
              {active.version}
            </span>
            <div style={{ display: "inline-flex", gap: 2, background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", padding: 2, borderRadius: 6, marginLeft: 4 }}>
              {(
                [
                  ["tx", "发 · 主动下发"],
                  ["rx", "收 · 接收解析"],
                  ["both", "收发通用"],
                ] as const
              ).map(([dirKey, dirLabel]) => {
                const curDir = active.direction ?? "both";
                return (
                  <button
                    key={dirKey}
                    type="button"
                    className={curDir === dirKey ? "chip active" : "chip"}
                    style={{ height: 20, fontSize: 10, padding: "0 7px" }}
                    onClick={() => {
                      updateProtocol(active.id, { direction: dirKey });
                      setEditedHere(true);
                    }}
                    title={
                      dirKey === "rx"
                        ? "「收」协议专用于在终端自动识别设备上报数据并展示用途"
                        : dirKey === "tx"
                          ? "「发」协议出现在快捷发送列表中用于主动下发"
                          : "同时用于发送和接收解析"
                    }
                  >
                    {dirLabel}
                  </button>
                );
              })}
            </div>
            {sample.length > 0 &&
              (rt?.ok ? (
                <span className="pill green" style={{ height: 18 }}>
                  样例帧 round-trip 通过
                </span>
              ) : (
                <span className="pill amber" style={{ height: 18, cursor: "pointer" }} onClick={() => setShowRoundTripModal(true)}>
                  round-trip 未通过（点此排查）
                </span>
              ))}
            {!saveOk ? (
              <span className="tag-mini" style={{ color: "var(--red)" }} title={saveError}>
                保存失败：{saveError || "未知错误"}
              </span>
            ) : editedHere && lastSavedAt ? (
              <span className="tag-mini" style={{ color: "var(--green)" }}>
                已自动保存 {lastSavedAt}
              </span>
            ) : null}
          </div>
          <div className="page-sub">
            {fields.length} 字段 · {frameLen < 0 ? "变长帧" : `${frameLen} 字节`} · {ALGORITHM_META[algorithm]?.label} ·{" "}
            {FRAMING_MODES.find((f) => f.key === framing)?.label}分帧
          </div>
        </div>
        <div className="page-actions">
          <button className={debugOpen ? "btn btn-primary" : "btn"} onClick={() => setDebugOpen((v) => !v)}>
            <Icon cp={IC.terminal} size={11} color={debugOpen ? "#fff" : "var(--accent)"} />
            <span>{debugOpen ? "收起调试" : "调试发送"}</span>
          </button>
          <button className="btn" onClick={() => setShowRoundTripModal(true)} disabled={!sample.length} title="查看样例帧逐字节对比和算法识别">
            <Icon cp={IC.search} size={11} color="var(--t2)" />
            <span>校验详情</span>
          </button>
          <button className="btn" onClick={() => useStore.getState().openImportExportModal("protocol", active.id)} title="导出当前协议或导入他人分享的协议 JSON">
            <Icon cp={IC.download} size={11} color="var(--t2)" />
            <span>导入/导出</span>
          </button>
          <button className="btn" onClick={() => duplicateProtocol()}>
            <Icon cp={IC.split} size={11} color="var(--t2)" />
            <span>另存为新版本</span>
          </button>
          <button
            className="btn square"
            title="删除协议"
            onClick={() => void import("../lib/actions").then((m) => m.deleteProtocol(active.id, active.name))}
          >
            <Icon cp={IC.trash} size={11} color="var(--red)" />
          </button>
        </div>
      </div>

      {/* 主体 */}
      <div className="page-body">
        <div className="pdl-main">
          <div className="pdl-main-head">
            <span className="pdl-section-title">字段定义</span>
            <span className="tag-mini">{fields.length}</span>
            <select
              className="pdl-msg-select"
              value={msgId}
              onChange={(e) => {
                setMsgId(e.target.value);
                setSelectedId("");
              }}
            >
              {messages.map((m) => {
                const cm = extractMessageCmdMeta(m);
                return (
                  <option key={m.id} value={m.id}>
                    {cm?.hex ? `[0x${cm.hex}] ` : ""}{m.name}（{m.fields.length} 字段）
                  </option>
                );
              })}
            </select>
            {messages.length > 1 && (
              <div style={{ display: "inline-flex", alignItems: "center", gap: 4, flexWrap: "wrap" }}>
                {messages.map((m) => {
                  const cm = extractMessageCmdMeta(m);
                  if (!cm?.hex) return null;
                  return (
                    <button
                      key={m.id}
                      type="button"
                      className={m.id === msgId ? "cmd-chip active" : "cmd-chip"}
                      title={`切换到 ${m.name}（CMD 0x${cm.hex}）`}
                      onClick={() => {
                        setMsgId(m.id);
                        setSelectedId("");
                      }}
                    >
                      0x{cm.hex}
                    </button>
                  );
                })}
              </div>
            )}
            <button className="btn sm" title="新建报文（复制当前布局）" onClick={addMessage}>
              <Icon cp={IC.plus} size={10} color="var(--t2)" />
              <span>报文</span>
            </button>
            {messages.length > 1 && (
              <button className="btn sm square" title="删除当前报文" onClick={removeMessage}>
                <Icon cp={IC.trash} size={10} color="var(--red)" />
              </button>
            )}
            <span className="spacer" />
            <button
              className="btn sm"
              title="粘贴一帧真实报文，按字节切分成字段"
              onClick={() => {
                setBuilderSample(sampleHex || "");
                setBuilderSplit("");
                setBuilderOpen(true);
              }}
            >
              <Icon cp={IC.search} size={10} color="var(--accent)" />
              <span>从样例帧建</span>
            </button>
            <button className="btn sm" onClick={addField}>
              <Icon cp={IC.plus} size={10} color="var(--t2)" />
              <span>添加字段</span>
            </button>
          </div>

          <div className="pdl-table">
            <div className="pdl-tr head">
              <span className="drag-handle" />
              <span className="c-off">偏移</span>
              <span className="c-fname">字段名</span>
              <span className="c-ftype">类型</span>
              <span className="c-fsize">长度</span>
              <span className="c-forder" title="1字节无大小端；长度 ≥ 2 的数值字段可选大端(高前)/小端(低前)">大小端 / 格式</span>
              <span className="c-fvalue">默认值 / 枚举</span>
              <span className="c-fdesc">说明</span>
              <span className="c-fmore" />
            </div>

            {fields.length === 0 && (
              <div className="pdl-empty">
                <div className="empty-title">这个协议还没有字段</div>
                <div className="empty-desc">把一帧真实报文粘进来按字节切分，或者手动加字段。</div>
                <div className="row gap-8" style={{ marginTop: 10 }}>
                  <button
                    className="btn"
                    onClick={() => {
                      setBuilderSample("");
                      setBuilderSplit("");
                      setBuilderOpen(true);
                    }}
                  >
                    <Icon cp={IC.search} size={11} color="var(--accent)" />
                    从样例帧建
                  </button>
                  <button className="btn" onClick={addField}>
                    <Icon cp={IC.plus} size={11} color="var(--t2)" />
                    手动加字段
                  </button>
                </div>
              </div>
            )}

            {fields.map((f) => (
              <div
                key={f.id}
                className={`pdl-tr${f.id === selectedId ? " selected" : ""}${overFieldId === f.id ? " drag-over" : ""}`}
                draggable={dragReadyId === f.id}
                onMouseUp={() => setDragReadyId(null)}
                onDragStart={(e) => {
                  e.stopPropagation();
                  setDragFieldId(f.id);
                  e.dataTransfer.effectAllowed = "move";
                  try {
                    e.dataTransfer.setData("text/plain", f.id);
                  } catch {
                    /* noop */
                  }
                }}
                onDragOver={(e) => {
                  if (!dragFieldId || dragFieldId === f.id) return;
                  e.preventDefault();
                  setOverFieldId(f.id);
                }}
                onDragLeave={() => setOverFieldId((c) => (c === f.id ? null : c))}
                onDrop={(e) => {
                  e.preventDefault();
                  if (dragFieldId && dragFieldId !== f.id) moveFieldTo(dragFieldId, f.id);
                  setDragFieldId(null);
                  setOverFieldId(null);
                  setDragReadyId(null);
                }}
                onDragEnd={() => {
                  setDragFieldId(null);
                  setOverFieldId(null);
                  setDragReadyId(null);
                }}
                onClick={() => {
                  if (!window.getSelection()?.toString()) setSelectedId(f.id);
                }}
              >
                <span
                  className="drag-handle"
                  title="按住此处拖动调整顺序"
                  onMouseDown={() => setDragReadyId(f.id)}
                >
                  <span className="grip">⠿</span>
                </span>
                <span className="pdl-cell c-off">{f.offset < 0 ? "—" : f.offset}</span>

                <span className="c-fname">
                  <input className="cell-input" value={f.name} onChange={(e) => updateField(f.id, { name: e.target.value })} />
                </span>

                <span className="c-ftype">
                  <select
                    className="cell-select"
                    style={{ width: "100%", height: 22, fontSize: 10 }}
                    value={f.type}
                    onChange={(e) => {
                      const nextType = e.target.value as PdlField["type"];
                      const patch: Partial<PdlField> = { type: nextType };
                      if (nextType === "crc") {
                        patch.size = ALGORITHM_META[algorithm]?.size ?? f.size;
                        patch.hex = undefined;
                        if (patch.size > 1 && !f.byteOrder) patch.byteOrder = "BADC";
                      }
                      updateField(f.id, patch);
                    }}
                  >
                    {TYPE_OPTIONS.map((t) => (
                      <option key={t} value={t}>
                        {t}
                      </option>
                    ))}
                  </select>
                </span>

                <span className="c-fsize">
                  <BlurInput
                    className="cell-input num"
                    value={f.sizeExpr ?? String(f.size)}
                    title={f.sizeExpr ? "长度由表达式算出（移出或回车生效）" : "固定字节数（≥2 字节可配置大小端，移出或回车生效）"}
                    onCommit={(rawStr) => {
                      const raw = rawStr.trim();
                      if (!raw) return;
                      if (/^\d+$/.test(raw)) {
                        const nextSize = Math.max(1, Number(raw));
                        updateField(f.id, {
                          size: nextSize,
                          sizeExpr: undefined,
                          ...(nextSize > 1 && !f.byteOrder ? { byteOrder: "ABCD" } : {}),
                        });
                      } else {
                        updateField(f.id, { sizeExpr: raw });
                      }
                    }}
                  />
                </span>

                <span className="c-forder" onClick={(e) => e.stopPropagation()}>
                  {f.type === "bytes" || f.hex !== undefined ? (
                    <span className="tag-mini" style={{ fontSize: 9, color: "var(--t4)" }} title="固定字节按书写顺序原样发送">
                      按字节序
                    </span>
                  ) : f.size > 1 || (f.sizeExpr && f.type !== "crc") ? (
                    <select
                      className="cell-select"
                      style={{ width: "100%", height: 22, fontSize: 10 }}
                      value={f.byteOrder ?? (f.type === "crc" ? "BADC" : "ABCD")}
                      title="大端(高前): 0x1234 → 12 34；小端(低前): 0x1234 → 34 12"
                      onChange={(e) => updateField(f.id, { byteOrder: e.target.value as ByteOrder })}
                    >
                      <option value="ABCD">大端 (高前)</option>
                      <option value="DCBA">小端 (低前)</option>
                      {(f.size >= 4 || f.byteOrder === "BADC" || f.type === "crc") && (
                        <option value="BADC">{f.size === 2 ? "小端 (BADC)" : "BADC"}</option>
                      )}
                      {(f.size >= 4 || f.byteOrder === "CDAB") && <option value="CDAB">CDAB</option>}
                    </select>
                  ) : f.type !== "crc" ? (
                    <button
                      className="pdbg-fmt"
                      style={{ marginLeft: 0, width: "100%", height: 22, fontSize: 9 }}
                      title="当前 1 字节无大小端；把【长度】改为 2 或 4 即可切换大端/小端。点击切换 HEX/10进制"
                      onClick={(e) => {
                        e.stopPropagation();
                        updateField(f.id, { valueFormat: f.valueFormat === "hex" ? "dec" : "hex" });
                      }}
                    >
                      1B · {f.valueFormat === "dec" ? "10进制" : "HEX"}
                    </button>
                  ) : (
                    <span className="tag-mini" style={{ fontSize: 9, color: "var(--green)" }}>1B 校验</span>
                  )}
                </span>

                <span className="c-fvalue" onClick={(e) => e.stopPropagation()}>
                  {f.valueExpr || f.auto ? (
                    <span className="pdbg-fixed" title={f.auto ? "自动 = 整帧长度" : `自动计算：${f.valueExpr}`} style={{ width: "100%" }}>
                      {f.auto ? "自动 整帧长度" : `自动 ${f.valueExpr}`}
                    </span>
                  ) : f.type === "crc" ? (
                    <span className="pdbg-fixed" style={{ width: "100%", color: "var(--green)" }}>
                      {algorithm.replace("CRC16/", "")}
                    </span>
                  ) : f.enumMap && Object.keys(f.enumMap).length > 0 ? (
                    (() => {
                      const enumEntries = Object.entries(f.enumMap)
                        .map(([k, v]) => [Number(k), v] as const)
                        .filter(([k]) => Number.isFinite(k))
                        .sort((a, b) => a[0] - b[0]);
                      const curNum = Number(f.value ?? 0) || 0;
                      const fmtBase: "hex" | "dec" = f.valueFormat === "dec" ? "dec" : "hex";
                      const padLen = Math.max(2, (f.size || 1) * 2);
                      return f.enumMulti ? (
                        <div className="enum-multi-wrap" onMouseDown={(e) => e.stopPropagation()}>
                          <button
                            type="button"
                            className="enum-multi-trigger"
                            title="多选叠加枚举：点击勾选多个选项（例如 1+2=3）"
                            onClick={() => setMultiOpenId((id) => (id === f.id ? "" : f.id))}
                          >
                            <span className="txt">
                              {formatEnumValue(curNum, f.enumMap, true, f.size || 1, fmtBase)}
                            </span>
                            <span>▾</span>
                          </button>
                          <button
                            type="button"
                            className="enum-cfg-btn"
                            title="编辑枚举选项 / 多选叠加"
                            onClick={() => openEnumEditor(f)}
                          >
                            设枚举
                          </button>
                          {multiOpenId === f.id && (
                            <div className="enum-multi-pop" onMouseDown={(e) => e.stopPropagation()}>
                              <div className="enum-multi-pop-head">
                                <span>
                                  多选叠加 · 总值 {curNum} (0x{curNum.toString(16).toUpperCase().padStart(padLen, "0")})
                                </span>
                                <span style={{ display: "flex", gap: 6, alignItems: "center" }}>
                                  <button
                                    type="button"
                                    className="link-btn"
                                    onClick={() => updateField(f.id, { value: 0, hex: undefined })}
                                  >
                                    清零
                                  </button>
                                  <button type="button" className="enum-cfg-btn" onClick={() => setMultiOpenId("")}>
                                    完成
                                  </button>
                                </span>
                              </div>
                              <div className="enum-multi-list">
                                {enumEntries.map(([k, label]) => {
                                  const checked = k === 0 ? curNum === 0 : (curNum & k) === k;
                                  return (
                                    <label key={k} className={checked ? "enum-multi-opt checked" : "enum-multi-opt"}>
                                      <input
                                        type="checkbox"
                                        checked={checked}
                                        onChange={() => {
                                          const nextVal = k === 0 ? 0 : checked ? curNum & ~k : curNum | k;
                                          updateField(f.id, { value: nextVal, hex: undefined });
                                        }}
                                      />
                                      <span className="num" style={{ minWidth: 34, color: "var(--accent)", fontWeight: 600 }}>
                                        {fmtBase === "hex"
                                          ? `0x${k.toString(16).toUpperCase().padStart(2, "0")}`
                                          : String(k)}
                                      </span>
                                      <span style={{ flex: 1 }}>{label}</span>
                                    </label>
                                  );
                                })}
                              </div>
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="enum-multi-wrap">
                          <select
                            className="cell-select"
                            style={{ flex: 1, minWidth: 0, height: 22, fontSize: 10 }}
                            value={String(curNum)}
                            onChange={(e) => updateField(f.id, { value: Number(e.target.value), hex: undefined })}
                          >
                            {!enumEntries.some(([k]) => k === curNum) && (
                              <option value={String(curNum)}>{curNum} (当前值)</option>
                            )}
                            {enumEntries.map(([k, label]) => (
                              <option key={k} value={String(k)}>
                                {fmtBase === "hex"
                                  ? `${k.toString(16).toUpperCase().padStart(padLen, "0")} ${label}`
                                  : `${k} ${label}`}
                              </option>
                            ))}
                          </select>
                          <button
                            type="button"
                            className="enum-cfg-btn"
                            title="编辑枚举选项 / 切换多选 1+2=3"
                            onClick={() => openEnumEditor(f)}
                          >
                            设枚举
                          </button>
                        </div>
                      );
                    })()
                  ) : f.type === "enum" ? (
                    <div className="enum-multi-wrap">
                      <FieldValueInput field={f} onCommit={(patch) => updateField(f.id, patch)} />
                      <button
                        type="button"
                        className="enum-cfg-btn"
                        title="设置枚举选项（支持 1+2=3 多选叠加）"
                        onClick={() => openEnumEditor(f)}
                      >
                        设枚举
                      </button>
                    </div>
                  ) : (
                    <FieldValueInput field={f} onCommit={(patch) => updateField(f.id, patch)} />
                  )}
                </span>

                <span className="c-fdesc">
                  <input
                    className="cell-input"
                    value={f.desc ?? ""}
                    placeholder={
                      f.enumMap
                        ? `枚举${f.enumMulti ? "(多选)" : ""}：${enumToText(f.enumMap)}`
                        : f.type === "enum"
                          ? "点左侧「设枚举」配置选项"
                          : "说明"
                    }
                    title={f.enumMap ? enumToText(f.enumMap) : ""}
                    onChange={(e) => updateField(f.id, { desc: e.target.value })}
                  />
                </span>

                <span className="c-fmore">
                  {f.type !== "crc" && f.type !== "bytes" && !f.enumMap && f.type !== "enum" && (
                    <button
                      className="mv-btn"
                      title="设置枚举选项（支持 1+2=3 多选叠加）"
                      onClick={(e) => {
                        e.stopPropagation();
                        openEnumEditor(f);
                      }}
                    >
                      <span style={{ fontSize: 9, fontWeight: 600, color: "var(--accent)" }}>枚</span>
                    </button>
                  )}
                  {(f.sizeExpr || f.offsetExpr || f.enumMap || f.bits || f.hex) && (
                    <span
                      className="fx-badge"
                      title={[
                        f.hex ? `固定 ${f.hex}` : "",
                        f.enumMap ? `枚举${f.enumMulti ? "(多选)" : ""} ${enumToText(f.enumMap)}` : "",
                        f.bits ? `位段 ${f.bits}` : "",
                        f.sizeExpr ? `变长 ${f.sizeExpr}` : "",
                        f.offsetExpr ? `偏移 ${f.offsetExpr}` : "",
                      ]
                        .filter(Boolean)
                        .join(" · ")}
                    >
                      fx
                    </span>
                  )}
                  <button
                    className="mv-btn"
                    title="高级设置（表达式 / 枚举 / 位段 / 固定HEX）"
                    onClick={(e) => {
                      e.stopPropagation();
                      editFieldAdvanced(f);
                    }}
                  >
                    <Icon cp={IC.settings} size={10} color="var(--t3)" />
                  </button>
                  <button
                    className="mv-btn"
                    title="在此行下方插入字段"
                    onClick={(e) => {
                      e.stopPropagation();
                      insertFieldAfter(f.id);
                    }}
                  >
                    <Icon cp={IC.plus} size={10} color="var(--accent)" />
                  </button>
                  <button
                    className="mv-btn"
                    title="复制这个字段"
                    onClick={(e) => {
                      e.stopPropagation();
                      const i = fields.findIndex((x) => x.id === f.id);
                      const copy: PdlField = { ...f, id: `f${Date.now()}`, name: `${f.name}_copy` };
                      const next = fields.slice();
                      next.splice(i + 1, 0, copy);
                      patchFields(recalc(next));
                      setSelectedId(copy.id);
                    }}
                  >
                    <Icon cp={IC.split} size={10} color="var(--t3)" />
                  </button>
                  <button className="mv-btn" title="删除字段" onClick={(e) => { e.stopPropagation(); removeField(f.id); }}>
                    <Icon cp={IC.trash} size={11} color="var(--red)" />
                  </button>
                </span>
              </div>
            ))}

            <div className="pdl-add-row" onClick={addField}>
              <Icon cp={IC.plus} size={11} color="var(--t3)" />
              <span>添加字段 · 长度 ≥2 可设大小端，类型选 enum 或点「枚」可设多选枚举 (1+2=3)</span>
            </div>
          </div>
        </div>

        {/* 右侧设置 */}
        <div className="pdl-side">
          <div className="pdl-card">
            <div className="pdl-card-head">
              <span className="pdl-card-title">大小端（多字节字节序）</span>
              <span className="spacer" />
              <span className="tag-mini">
                {fields.filter((f) => (f.size > 1 || f.sizeExpr) && f.type !== "crc" && f.type !== "bytes" && f.hex === undefined).length} 个多字节
              </span>
            </div>
            <div style={{ padding: "8px 10px 10px", fontSize: 10, color: "var(--t3)", lineHeight: 1.55 }}>
              <div>• 1 字节字段无大小端；把字段「长度」设为 <b>2 或 4</b> 后，可在左侧「大小端 / 格式」列单独选择。</div>
              <div style={{ marginTop: 3, color: "var(--t2)" }}>
                例 <b>0x1234</b>：大端(高前)=<code className="num">12 34</code>，小端(低前)=<code className="num">34 12</code>
              </div>
              <div className="row gap-6" style={{ marginTop: 8 }}>
                <button className="btn sm" style={{ flex: 1 }} onClick={() => applyEndianToAll("ABCD")}>
                  全部设为大端 (高前)
                </button>
                <button className="btn sm" style={{ flex: 1 }} onClick={() => applyEndianToAll("DCBA")}>
                  全部设为小端 (低前)
                </button>
              </div>
            </div>
          </div>

          <div className="pdl-card">
            <div className="pdl-card-head">
              <span className="pdl-card-title">分帧方式</span>
              <span className="pdl-card-note">接收断帧</span>
            </div>
            <div className="seg">
              {FRAMING_MODES.map((m) => (
                <button
                  key={m.key}
                  className={framing === m.key ? "seg-btn active" : "seg-btn"}
                  title={m.hint}
                  onClick={() => {
                    setFraming(m.key);
                    syncToStore(messages, m.key);
                  }}
                >
                  {m.label}
                </button>
              ))}
            </div>
            <div className="field-line">
              <span className="k">帧头HEX</span>
              <span className="input-box">
                <BlurInput
                  value={prefix}
                  placeholder={activeProduct?.defaultHeader || "AA 55（可留空，移出后生效）"}
                  onCommit={(val) => {
                    setPrefix(val);
                    syncToStore(messages, framing, gapMs, val);
                  }}
                />
              </span>
            </div>
            {activeProduct && (
              <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap", fontSize: 10, color: "var(--t3)", paddingLeft: 2 }}>
                <span>产品默认帧头：{activeProduct.defaultHeader || "未设"}</span>
                {parseHex(prefix).length > 0 && toHex(parseHex(prefix)) !== activeProduct.defaultHeader && (
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => updateProduct(activeProduct.id, { defaultHeader: toHex(parseHex(prefix)) })}
                    title="保存当前帧头为该产品的默认帧头，后续新建协议和 AI 抽取会自动沿用"
                  >
                    设为产品默认
                  </button>
                )}
                {activeProduct.defaultHeader && toHex(parseHex(prefix)) !== activeProduct.defaultHeader && (
                  <button
                    type="button"
                    className="link-btn"
                    onClick={() => {
                      const hdr = activeProduct.defaultHeader!;
                      setPrefix(hdr);
                      syncToStore(messages, framing, gapMs, hdr);
                    }}
                  >
                    用默认({activeProduct.defaultHeader})
                  </button>
                )}
              </div>
            )}
            <div className="field-line">
              <span className="k">静默间隔</span>
              <span className="input-box">
                <BlurInput
                  className="num"
                  value={String(gapMs)}
                  onCommit={(val) => {
                    const num = Math.max(0, Number(val.trim()) || 0);
                    setGapMs(num);
                    syncToStore(messages, framing, num);
                  }}
                />
                <span className="unit">ms</span>
              </span>
            </div>
          </div>

          <div className="pdl-card">
            <div className="pdl-card-head">
              <Icon cp={IC.check} size={11} color="var(--green)" />
              <span className="pdl-card-title">校验算法</span>
              <span className="spacer" />
              <span className="pill green" style={{ height: 15 }}>
                {ALGORITHM_META[algorithm]?.size ?? 1} 字节
              </span>
            </div>
            <div className="alg-chips" style={{ maxHeight: 130, overflowY: "auto" }}>
              {ALGORITHM_GROUPS.map((g) => (
                <div key={g.group} style={{ display: "flex", flexWrap: "wrap", gap: 4, width: "100%" }}>
                  <span style={{ fontSize: 8, color: "var(--t5)", width: "100%", marginTop: 2 }}>{g.group}</span>
                  {g.items.map((a) => (
                    <button
                      key={a}
                      className={algorithm === a ? "alg-chip active" : "alg-chip"}
                      title={`${ALGORITHM_META[a].label} · ${ALGORITHM_META[a].formula} · ${ALGORITHM_META[a].size} 字节`}
                      onClick={() => {
                        setAlgorithm(a);
                        syncToStore(messages, framing, gapMs, prefix, a);
                      }}
                    >
                      {a.replace("CRC16/", "").replace("CRC8/", "8/")}
                    </button>
                  ))}
                </div>
              ))}
            </div>
            <div className="field-line" style={{ padding: "4px 10px" }}>
              <span className="k" title="从第几字节开始参与校验计算（例如跳过 2 字节帧头就填 2）">校验起点</span>
              <span className="input-box">
                <BlurInput
                  type="number"
                  className="num"
                  min={0}
                  value={String(checksumFrom)}
                  onCommit={(val) => {
                    const v = Math.max(0, Number(val.trim()) || 0);
                    setChecksumFrom(v);
                    syncToStore(messages, framing, gapMs, prefix, algorithm, v);
                  }}
                />
                <span className="unit">字节起</span>
              </span>
            </div>
            <div style={{ fontSize: 9, color: "var(--t4)", padding: "0 10px 8px", lineHeight: 1.5 }}>
              {ALGORITHM_META[algorithm]?.label} · {ALGORITHM_META[algorithm]?.formula}
            </div>
          </div>

          <div className="pdl-card">
            <div className="pdl-card-head">
              <Icon cp={IC.search} size={11} color="var(--t3)" />
              <span className="pdl-card-title">样例帧验证</span>
              <span className="spacer" />
              {sample.length > 0 && (
                <button className="mini-btn" style={{ height: 20, fontSize: 9, padding: "0 6px" }} onClick={() => setShowRoundTripModal(true)}>
                  逐字节对比
                </button>
              )}
            </div>
            <div className="field-line" style={{ padding: "6px 10px 0" }}>
              <span className="input-box" style={{ flex: 1 }}>
                <BlurInput
                  value={sampleHex}
                  placeholder="粘贴真实报文后移出或回车验证，如 DE 21 09 F6 60 00 00 00"
                  onFocusChange={setSampleFocused}
                  onCommit={(val) => {
                    setSampleHex(val);
                    syncToStore(messages, framing, gapMs, prefix, algorithm, checksumFrom, val);
                  }}
                />
              </span>
            </div>
            <div style={{ padding: "6px 10px 10px", fontSize: 9, lineHeight: 1.6 }}>
              {sampleFocused ? (
                <span style={{ color: "var(--t4)" }}>编辑中，移出文本框或按回车后自动验证并识别算法…</span>
              ) : !sample.length ? (
                <span style={{ color: "var(--t4)" }}>填一帧真实样例可自动比对字段与穷举校验算法</span>
              ) : rt ? (
                <>
                  <div style={{ color: "var(--t3)" }}>
                    组包结果 <span className="num" style={{ color: "var(--t1)" }}>{toHex(rt.rebuilt)}</span>
                  </div>
                  {rt.ok ? (
                    <div className="result-ok" style={{ marginTop: 4 }}>
                      <Icon cp={IC.check} size={10} color="var(--green)" />
                      <span>逐字节一致 · 验证通过</span>
                    </div>
                  ) : (
                    <div className="result-bad" style={{ marginTop: 4 }}>
                      <Icon cp={IC.warn} size={10} color="var(--red)" />
                      <span>
                        {rt.diffIndexes.length} 字节不一致
                        {rt.checksumOnly ? "（仅校验位差异）" : ""}
                      </span>
                    </div>
                  )}
                  {crcGuess.length > 0 && (
                    <div style={{ marginTop: 6, display: "flex", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
                      <span style={{ color: "var(--t3)" }}>命中算法：</span>
                      {crcGuess.map((g) => (
                        <button
                          key={g.alg}
                          className={g.alg === algorithm ? "alg-chip active" : "alg-chip"}
                          title="点击直接应用该算法"
                          onClick={() => {
                            const a = g.alg as ChecksumAlgorithm;
                            setAlgorithm(a);
                            syncToStore(messages, framing, gapMs, prefix, a);
                          }}
                        >
                          {g.alg}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              ) : (
                <span style={{ color: "var(--t4)" }}>无法解析这一帧（检查字段长度）</span>
              )}
            </div>
          </div>
          <div className="pdl-card">
            <div className="pdl-card-head">
              <Icon cp={IC.settings} size={11} color={active.matchRule?.enabled ? "var(--accent)" : "var(--t3)"} />
              <span className="pdl-card-title">终端匹配规则</span>
              <span className="spacer" />
              <span className={active.matchRule?.enabled ? "pill" : "tag-mini"} style={{ height: 16, fontSize: 9 }}>
                {active.matchRule?.enabled ? `已启用 · 优先级 ${active.matchRule.priority ?? 10}` : "默认自动"}
              </span>
            </div>
            <div style={{ padding: "8px 10px" }}>
              <MatchRuleEditor
                proto={active}
                sampleBytes={sample.length ? sample : (rt?.rebuilt ?? [])}
                compact
                onChange={(nextRule) => {
                  updateProtocol(active.id, { matchRule: nextRule });
                  setEditedHere(true);
                }}
              />
            </div>
          </div>
        </div>
      </div>

      {/* 可折叠调试发送面板 */}
      {debugOpen && msg && localProto && <ProtocolDebug proto={localProto} msg={msg} />}

      {/* 可视化枚举编辑器（支持 1+2=3 多选叠加） */}
      {enumEditor && (() => {
        const draftMap: Record<number, string> = {};
        for (const r of enumEditor.rows) {
          const k = parseEnumKeyInput(r.keyText);
          if (k !== null && r.label.trim()) draftMap[k] = r.label.trim();
        }
        const draftEntries = Object.entries(draftMap)
          .map(([k, v]) => [Number(k), v] as const)
          .sort((a, b) => a[0] - b[0]);
        return (
          <div className="modal-mask" onClick={() => setEnumEditor(null)}>
            <div className="modal" style={{ width: 560 }} onClick={(e) => e.stopPropagation()}>
              <div className="modal-head">
                <span className="modal-icon" style={{ background: "var(--bg-blue)" }}>
                  <Icon cp={IC.protocol} size={12} color="var(--accent)" />
                </span>
                <div style={{ flex: 1 }}>
                  <div className="modal-title">枚举设置 · {enumEditor.fieldName}</div>
                  <div className="modal-sub">
                    数值支持填 1、2、4（十进制）或 0x01、0x60（十六进制）；开启多选可按位权相加组合（如 1+2=3）
                  </div>
                </div>
                <button className="modal-close" onClick={() => setEnumEditor(null)}>
                  <Icon cp={IC.close} size={13} color="var(--t3)" />
                </button>
              </div>
              <div className="modal-body" style={{ maxHeight: "65vh", overflowY: "auto" }}>
                <div
                  style={{
                    display: "flex",
                    alignItems: "center",
                    gap: 10,
                    padding: "8px 10px",
                    background: enumEditor.multi ? "var(--bg-blue)" : "var(--bg-panel-2)",
                    border: `1px solid ${enumEditor.multi ? "var(--accent)" : "var(--line-2)"}`,
                    borderRadius: 6,
                  }}
                >
                  <label style={{ display: "flex", alignItems: "center", gap: 6, cursor: "pointer", fontSize: 12, fontWeight: 600, color: "var(--t1)" }}>
                    <input
                      type="checkbox"
                      checked={enumEditor.multi}
                      onChange={(e) => setEnumEditor((st) => (st ? { ...st, multi: e.target.checked } : st))}
                    />
                    <span>支持多选叠加（如 1 + 2 = 3）</span>
                  </label>
                  <span className="spacer" />
                  <button
                    type="button"
                    className="btn sm"
                    title="快速生成按位叠加的选项值 1, 2, 4, 8"
                    onClick={() =>
                      setEnumEditor((st) =>
                        st
                          ? {
                              ...st,
                              multi: true,
                              rows: [
                                { keyText: "1", label: st.rows[0]?.label || "选项A (Bit0)" },
                                { keyText: "2", label: st.rows[1]?.label || "选项B (Bit1)" },
                                { keyText: "4", label: st.rows[2]?.label || "选项C (Bit2)" },
                                { keyText: "8", label: st.rows[3]?.label || "选项D (Bit3)" },
                              ],
                              previewVal: 3,
                            }
                          : st,
                      )
                    }
                  >
                    一键位权 (1,2,4,8)
                  </button>
                  <button
                    type="button"
                    className="btn sm"
                    onClick={() =>
                      setEnumEditor((st) => {
                        if (!st) return st;
                        const nums = st.rows.map((r) => parseEnumKeyInput(r.keyText)).filter((n): n is number => n !== null);
                        const nextKey = st.multi
                          ? String(nums.length === 0 ? 1 : Math.pow(2, Math.max(0, Math.floor(Math.log2(Math.max(1, ...nums))) + 1)))
                          : String(nums.length === 0 ? 0 : Math.max(...nums) + 1);
                        return { ...st, rows: [...st.rows, { keyText: nextKey, label: `选项${st.rows.length + 1}` }] };
                      })
                    }
                  >
                    + 添加行
                  </button>
                </div>

                <div style={{ display: "flex", flexDirection: "column", gap: 6, marginTop: 4 }}>
                  {enumEditor.rows.map((row, idx) => {
                    const parsed = parseEnumKeyInput(row.keyText);
                    return (
                      <div key={idx} style={{ display: "flex", alignItems: "center", gap: 6 }}>
                        <span className="input-box" style={{ width: 92 }}>
                          <input
                            value={row.keyText}
                            placeholder="1 或 0x01"
                            onFocus={() => setEnumFocusIdx(idx)}
                            onBlur={() => setEnumFocusIdx((cur) => (cur === idx ? null : cur))}
                            onChange={(e) =>
                              setEnumEditor((st) =>
                                st
                                  ? {
                                      ...st,
                                      rows: st.rows.map((r, ri) => (ri === idx ? { ...r, keyText: e.target.value } : r)),
                                    }
                                  : st,
                              )
                            }
                          />
                        </span>
                        <span
                          className="tag-mini num"
                          style={{
                            minWidth: 74,
                            textAlign: "center",
                            color: enumFocusIdx === idx ? "var(--t4)" : parsed === null ? "var(--red)" : "var(--t3)",
                          }}
                        >
                          {enumFocusIdx === idx && parsed === null
                            ? "输入中..."
                            : parsed === null
                              ? "无效值"
                              : `${parsed} / 0x${parsed.toString(16).toUpperCase().padStart(2, "0")}`}
                        </span>
                        <span className="input-box" style={{ flex: 1 }}>
                          <input
                            value={row.label}
                            placeholder="选项名称（如 启动 / 报警A）"
                            onChange={(e) =>
                              setEnumEditor((st) =>
                                st
                                  ? {
                                      ...st,
                                      rows: st.rows.map((r, ri) => (ri === idx ? { ...r, label: e.target.value } : r)),
                                    }
                                  : st,
                              )
                            }
                          />
                        </span>
                        <button
                          type="button"
                          className="mv-btn"
                          title="删除此项"
                          onClick={() =>
                            setEnumEditor((st) =>
                              st ? { ...st, rows: st.rows.filter((_, ri) => ri !== idx) } : st,
                            )
                          }
                        >
                          <Icon cp={IC.trash} size={11} color="var(--red)" />
                        </button>
                      </div>
                    );
                  })}
                </div>

                {enumEditor.multi && draftEntries.length > 0 && (
                  <div
                    style={{
                      marginTop: 6,
                      padding: "8px 10px",
                      background: "var(--bg-panel-2)",
                      border: "1px solid var(--line-2)",
                      borderRadius: 6,
                      display: "flex",
                      flexDirection: "column",
                      gap: 6,
                    }}
                  >
                    <div style={{ fontSize: 10, color: "var(--t3)", fontWeight: 600 }}>
                      叠加效果试选（点击体验 1+2=3 组合）：
                    </div>
                    <div className="enum-chip-group">
                      {draftEntries.map(([k, lbl]) => {
                        const checked = k === 0 ? enumEditor.previewVal === 0 : (enumEditor.previewVal & k) === k;
                        return (
                          <button
                            key={k}
                            type="button"
                            className={checked ? "enum-chip checked" : "enum-chip"}
                            onClick={() =>
                              setEnumEditor((st) => {
                                if (!st) return st;
                                const nextVal = k === 0 ? 0 : checked ? st.previewVal & ~k : st.previewVal | k;
                                return { ...st, previewVal: nextVal };
                              })
                            }
                          >
                            <span>{checked ? "☑" : "☐"}</span>
                            <span>{k} {lbl}</span>
                          </button>
                        );
                      })}
                    </div>
                    <div style={{ fontSize: 11, color: "var(--t1)" }}>
                      当前组合值：<b className="num" style={{ color: "var(--accent)" }}>{formatEnumValue(enumEditor.previewVal, draftMap, true, 1, "dec")}</b>
                      <span style={{ color: "var(--t3)", marginLeft: 8 }}>
                        (HEX: 0x{enumEditor.previewVal.toString(16).toUpperCase().padStart(2, "0")})
                      </span>
                    </div>
                  </div>
                )}
              </div>
              <div className="modal-foot">
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    updateField(enumEditor.fieldId, { enumMap: undefined, enumMulti: undefined });
                    setEnumEditor(null);
                  }}
                >
                  清空枚举
                </button>
                <span className="spacer" />
                <button type="button" className="btn" onClick={() => setEnumEditor(null)}>取消</button>
                <button type="button" className="btn-primary" onClick={saveEnumEditor}>
                  <Icon cp={IC.check} size={12} color="#fff" />
                  <span>保存枚举</span>
                </button>
              </div>
            </div>
          </div>
        );
      })()}

      {/* 从样例帧建 */}
      {builderOpen && (
        <div className="modal-mask" onClick={() => setBuilderOpen(false)}>
          <div className="modal" style={{ width: 620 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span className="modal-icon" style={{ background: "var(--bg-blue)" }}>
                <Icon cp={IC.search} size={12} color="var(--accent)" />
              </span>
              <div style={{ flex: 1 }}>
                <div className="modal-title">从样例帧生成字段</div>
                <div className="modal-sub">粘贴一帧真实报文，按字节数切分，自动生成字段（首段作为固定帧头）</div>
              </div>
              <button className="modal-close" onClick={() => setBuilderOpen(false)}>
                <Icon cp={IC.close} size={13} color="var(--t3)" />
              </button>
            </div>
            <div className="modal-body">
              <div className="field-line">
                <span className="k" style={{ width: 78 }}>样例帧</span>
                <span className="input-box" style={{ flex: 1 }}>
                  <input value={builderSample} onChange={(e) => setBuilderSample(e.target.value)} placeholder="DE 21 09 F6 60 00 00 00" />
                </span>
              </div>
              <div className="field-line">
                <span className="k" style={{ width: 78 }}>切分</span>
                <span className="input-box" style={{ flex: 1 }}>
                  <input value={builderSplit} onChange={(e) => setBuilderSplit(e.target.value)} placeholder="留空=整帧一个字段；或 5:header,1:carNo,2:value" />
                </span>
              </div>
              <div style={{ fontSize: 10, color: "var(--t3)" }}>
                共 {parseHex(builderSample).length} 字节 · 切分后：
                {(() => {
                  const bytes = parseHex(builderSample);
                  const sizes = builderSplit
                    .split(/[,，]+/)
                    .map((x) => Number(x.split(":")[0]))
                    .filter((n) => Number.isFinite(n) && n > 0);
                  const use = sizes.length ? sizes : [bytes.length];
                  let off = 0;
                  const parts: string[] = [];
                  for (const s of use) {
                    const seg = bytes.slice(off, off + s);
                    if (!seg.length) break;
                    parts.push(`${off}~${off + seg.length - 1}: ${toHex(seg)}`);
                    off += seg.length;
                  }
                  return parts.length ? ` ${parts.join("  |  ")}` : " —";
                })()}
              </div>
            </div>
            <div className="modal-foot">
              <span className="spacer" />
              <button className="btn" onClick={() => setBuilderOpen(false)}>取消</button>
              <button className="btn-primary" onClick={buildFromSample}>
                <Icon cp={IC.check} size={12} color="#fff" />
                <span>生成字段</span>
              </button>
            </div>
          </div>
        </div>
      )}

      <div className="page-foot">
        <span>
          协议 {active.version} · {fields.length} 字段 · {frameLen < 0 ? "变长帧" : `${frameLen} 字节帧长`}
        </span>
        <span>·</span>
        <span style={{ color: "var(--green)" }}>改动自动保存</span>
        <span className="right">
          <button className="mini-btn" onClick={() => setView("terminal")}>
            去终端收发
          </button>
        </span>
      </div>
    </div>
  );
}
