import { useEffect, useMemo, useRef, useState } from "react";
import { useStore, type Frame, type Source } from "../engine/store";
import { toHex, asciiView, bytesToString, parseHex, stringToBytes } from "../engine/bytes";
import { Icon, IC } from "../components/Icon";
import { MatchRuleEditor } from "../components/MatchRuleEditor";
import { PROTOCOL_TEMPLATES, type PdlField, type PdlMessage, type PdlProtocol, type ProtocolDirection } from "../engine/pdl";
import { autoSplitHexFields, detectChecksum, encodeMessage, extractMessageCmdMeta, isCmdField } from "../engine/codec";
import { download, stampName } from "../lib/download";
import { ALGORITHM_GROUPS, ALGORITHM_META, type ChecksumAlgorithm } from "../engine/crc";

const SOURCE_LABEL: Record<Source, string> = {
  device: "设备",
  manual: "手动",
  period: "周期",
  trigger: "触发",
  case: "用例",
  reply: "应答",
  ai: "AI",
};

const FILTERS: { key: "all" | "rx" | "tx"; label: string }[] = [
  { key: "all", label: "全部" },
  { key: "rx", label: "收 (RX)" },
  { key: "tx", label: "发 (TX)" },
];

function DirCell({ dir }: { dir: "rx" | "tx" }) {
  return (
    <div className={`dir-cell ${dir}`}>
      <Icon cp={dir === "rx" ? IC.arrowRight : IC.arrowLeft} size={12} />
      <span>{dir === "rx" ? "收 RX" : "发 TX"}</span>
    </div>
  );
}

/** 从一帧记录提取 CMD（十六进制 + 名称） */
function getFrameCmd(f: Frame): { hex: string; label: string } | null {
  if (f.cmdHex) {
    return { hex: f.cmdHex.toUpperCase(), label: f.cmdLabel || f.messageName || "" };
  }
  const cmdDecoded = f.fields?.find((d) => isCmdField(d.field));
  if (!cmdDecoded) return null;
  const hex =
    cmdDecoded.raw.length > 0
      ? cmdDecoded.raw.map((b) => b.toString(16).toUpperCase().padStart(2, "0")).join("")
      : typeof cmdDecoded.value === "number"
        ? cmdDecoded.value.toString(16).toUpperCase().padStart(Math.max(2, cmdDecoded.field.size * 2), "0")
        : "";
  if (!hex) return null;
  const label =
    (typeof cmdDecoded.value === "number" ? cmdDecoded.field.enumMap?.[cmdDecoded.value] : undefined) ||
    f.messageName ||
    cmdDecoded.field.desc ||
    "";
  return { hex, label };
}

/** 一句话摘要：在终端里直接看出这一帧“是干嘛的”，不展示冗长明细 */
function summarizeFrame(f: Frame, proto?: PdlProtocol): { title: string; meaning: string } {
  if (f.matched !== false && f.fields && f.fields.length > 0) {
    const pName = f.protocolName || proto?.name || "";
    const mName = f.messageName || "";
    const title =
      mName && pName && mName !== pName
        ? `${pName} · ${mName}`
        : mName || pName || "已解析报文";

    const keyFields = f.fields.filter(
      (d) =>
        d.field.type !== "crc" &&
        !isCmdField(d.field) &&
        !d.field.hex &&
        !d.field.auto &&
        !d.field.valueExpr &&
        !/^(head|header|headinv|len|leninv|lencomp|帧头|头反码|长度|长度反码)$/i.test(d.field.name),
    );

    const pairs = (keyFields.length > 0 ? keyFields : f.fields.filter((d) => d.field.type !== "crc" && !isCmdField(d.field)))
      .slice(0, 4)
      .map((d) => `${d.field.name}=${d.display}`);
    const extra = keyFields.length > 4 ? ` 等${keyFields.length}项` : "";
    const meaning = pairs.length > 0 ? `${pairs.join(" · ")}${extra}` : mName || `${f.bytes.length} 字节固定帧`;
    return { title, meaning };
  }

  const isPrintableAscii =
    f.bytes.length > 0 &&
    f.bytes.every((b) => b === 10 || b === 13 || b === 9 || (b >= 32 && b <= 126));
  if (isPrintableAscii) {
    return { title: "文本", meaning: bytesToString(f.bytes).trim() || "(空白)" };
  }
  return {
    title: f.protocolId === "raw" ? "原始透传" : "未匹配协议",
    meaning: `${f.bytes.length}B: ${toHex(f.bytes.slice(0, 8))}${f.bytes.length > 8 ? " …" : ""}`,
  };
}

/** 点开后的完整详情卡片（控制台流式与报文表共用） */
function FrameDetailCard({
  frame,
  proto,
  onFillSend,
  onQuickProto,
}: {
  frame: Frame;
  proto?: PdlProtocol;
  onFillSend: (hex: string) => void;
  onQuickProto: (hex: string, dir: "rx" | "tx") => void;
}) {
  const [copied, setCopied] = useState(false);
  const fullHex = toHex(frame.bytes);
  const ascii = asciiView(frame.bytes);
  const fields = frame.fields ?? [];
  const hasCrc = fields.some((x) => x.field.type === "crc");

  return (
    <div className={`stream-detail ${frame.dir}`} onClick={(e) => e.stopPropagation()}>
      <div className="stream-detail-head">
        <span className="pill" style={{ height: 18 }}>
          {frame.dir === "rx" ? "收 RX" : "发 TX"} · #{frame.no}
        </span>
        <span style={{ color: "var(--t3)" }}>{frame.time}</span>
        <span className="tag-mini">来源：{SOURCE_LABEL[frame.source]}</span>
        <span style={{ color: frame.matched === false ? "var(--amber)" : "var(--accent)", fontWeight: 600 }}>
          {frame.protocolId === "raw"
            ? "原始透传"
            : frame.matched === false
              ? "未匹配协议"
              : [frame.protocolName || proto?.name, frame.messageName].filter(Boolean).join(" · ") || "—"}
        </span>
        {frame.matched !== false && hasCrc && (
          <span className={frame.crcOk ? "pill green" : "pill red"} style={{ height: 18 }}>
            {frame.crcOk ? "校验通过" : `校验失败（期望 ${frame.crcExpected}，实际 ${frame.crcActual}）`}
          </span>
        )}
        {frame.matched === false && frame.banner && (
          <span className="pill amber" style={{ height: 18 }}>
            {frame.banner}
          </span>
        )}
        <span className="spacer" />
        <button
          type="button"
          className="mini-btn"
          onClick={() => {
            void navigator.clipboard?.writeText(fullHex);
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          }}
        >
          {copied ? "✓ 已复制" : "复制 HEX"}
        </button>
        <button type="button" className="mini-btn" onClick={() => onFillSend(fullHex)}>
          填入发送框
        </button>
        <button
          type="button"
          className="mini-btn"
          style={{ color: "var(--accent)", borderColor: "#bfdbfe", background: "var(--bg-blue)" }}
          onClick={() => onQuickProto(fullHex, frame.dir)}
        >
          + 以此帧建协议
        </button>
      </div>

      <div className="stream-detail-hex">
        <span style={{ color: "var(--t4)", marginRight: 6 }}>HEX ({frame.bytes.length}B):</span>
        {fullHex}
        {ascii && (
          <span style={{ color: "var(--t3)", marginLeft: 12 }}>
            ASCII: {ascii}
          </span>
        )}
      </div>

      {frame.matched !== false && fields.length > 0 && (
        <div className="stream-detail-grid">
          {fields.map((d, i) => (
            <div key={`${d.field.id}-${i}`} className={`stream-detail-item${d.ok ? "" : " bad"}`}>
              <span className="k">{d.field.name}</span>
              <span className="raw">[{toHex(d.raw)}]</span>
              <span className="v">{d.display}</span>
              {!d.ok && d.error && <span style={{ color: "var(--red)", fontSize: 10 }}>{d.error}</span>}
            </div>
          ))}
        </div>
      )}
    </div>
  );
}

function getMessageBytes(p: PdlProtocol, msg: PdlMessage, overrides?: Record<string, number | string>): number[] {
  try {
    const values: Record<string, number | string> = {};
    for (const f of msg.fields) {
      if (f.value !== undefined) values[f.name] = f.value;
    }
    if (overrides) {
      for (const [k, raw] of Object.entries(overrides)) {
        if (raw === "" || raw === undefined) continue;
        if (typeof raw === "number") {
          values[k] = raw;
        } else {
          const s = raw.trim();
          const fDef = msg.fields.find((x) => x.name === k);
          if (/^0x[0-9a-f]+$/i.test(s)) {
            values[k] = parseInt(s, 16);
          } else if (fDef?.valueFormat === "hex" && /^[0-9a-f]+$/i.test(s) && /[a-f]/i.test(s)) {
            values[k] = parseInt(s, 16);
          } else {
            const n = Number(s);
            values[k] = Number.isFinite(n) ? n : s;
          }
        }
      }
    }
    return encodeMessage(p, msg, values);
  } catch {
    return p.sampleFrame ? parseHex(p.sampleFrame) : [];
  }
}

/** 失焦才校验提交的数字框，避免输入过程中自动跳回 0 */
function TermNumInput({
  value,
  style,
  title,
  onCommit,
}: {
  value: number;
  style?: React.CSSProperties;
  title?: string;
  onCommit: (n: number) => void;
}) {
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setDraft(String(value));
  }, [value, focused]);

  return (
    <input
      type="text"
      inputMode="numeric"
      style={style}
      title={title}
      value={focused ? draft : String(value)}
      onFocus={(e) => {
        setFocused(true);
        setDraft(String(value));
        e.currentTarget.select();
      }}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={() => {
        setFocused(false);
        const n = Number(draft.trim());
        onCommit(Number.isFinite(n) && n > 0 ? Math.round(n) : value);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}

export function TerminalPage() {
  const {
    frames,
    filter,
    setFilter,
    viewMode,
    setViewMode,
    termViewMode,
    setTermViewMode,
    showTimestamp,
    setShowTimestamp,
    autoScroll,
    setAutoScroll,
    paused,
    togglePause,
    clearFrames,
    selectedFrameId,
    selectFrame,
    sendInput,
    setSendInput,
    sendCurrent,
    sendMode,
    setSendMode,
    sendNewline,
    setSendNewline,
    clearOnSend,
    setClearOnSend,
    periodSend,
    togglePeriodSend,
    periodMs,
    setPeriodMs,
    autoChecksum,
    setAutoChecksum,
    checksumAlgorithm,
    setChecksumAlgorithm,
    connection,
    setView,
    quickSends,
    addQuickSend,
    updateQuickSend,
    deleteQuickSend,
    loopingQuick,
    toggleLoopQuickSend,
    loopIntervalMs,
    setLoopIntervalMs,
    currentLoopIndex,
    sendBytes,
    resetCounters,
    protocols,
    products,
    activeProductId,
    activeProtocolId,
    setActiveProtocol,
    matchMode,
    setMatchMode,
    redecodeFrames,
    createProtocol,
    updateProtocol,
  } = useStore();
  const activeProduct = products.find((p) => p.id === activeProductId) ?? products[0];
  const [matchModalOpen, setMatchModalOpen] = useState(false);
  const [ruleProtoId, setRuleProtoId] = useState("");

  const [expanded, setExpanded] = useState<Set<number>>(() => new Set());
  const [frameQuery, setFrameQuery] = useState("");
  const [cmdFilter, setCmdFilter] = useState<string>("all");
  const [mutedCmds, setMutedCmds] = useState<string[]>(() => {
    try {
      const raw = localStorage.getItem("serialmind.mutedCmds");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === "string") : [];
    } catch {
      return [];
    }
  });
  const toggleMuteCmd = (hex: string) => {
    setMutedCmds((prev) => {
      const next = prev.includes(hex) ? prev.filter((x) => x !== hex) : [...prev, hex];
      try {
        localStorage.setItem("serialmind.mutedCmds", JSON.stringify(next));
      } catch {
        /* noop */
      }
      return next;
    });
    if (cmdFilter === hex) setCmdFilter("all");
  };
  const [quickCmdFilter, setQuickCmdFilter] = useState<string>("all");
  const [quickOverrides, setQuickOverrides] = useState<Record<string, Record<string, number | string>>>({});
  const [expandedQuickParamKey, setExpandedQuickParamKey] = useState<string>("");
  const [historyOpen, setHistoryOpen] = useState(false);
  const [histCursor, setHistCursor] = useState(-1);
  const [sendFocused, setSendFocused] = useState(false);
  const [quickProtoOpen, setQuickProtoOpen] = useState(false);
  const [qpName, setQpName] = useState("");
  const [qpMode, setQpMode] = useState<"fromHex" | "template">("fromHex");
  const [qpTpl, setQpTpl] = useState("plc");
  const [qpHex, setQpHex] = useState("");
  const [qpSplit, setQpSplit] = useState("");
  const [qpPrefix, setQpPrefix] = useState("");
  const [qpDir, setQpDir] = useState<ProtocolDirection>("tx");
  const [showAllProtoDirs, setShowAllProtoDirs] = useState(false);
  const [sendHistory, setSendHistory] = useState<{ mode: "hex" | "text"; content: string }[]>(() => {
    try {
      const raw = localStorage.getItem("serialmind.sendHistory");
      const parsed = raw ? JSON.parse(raw) : [];
      return Array.isArray(parsed) ? parsed.slice(0, 20) : [];
    } catch {
      return [];
    }
  });
  const [quickPanelOpen, setQuickPanelOpen] = useState(() => {
    try {
      return localStorage.getItem("serialmind.quickPanel") === "1";
    } catch {
      return false;
    }
  });
  const toggleQuickPanel = (next: boolean) => {
    setQuickPanelOpen(next);
    try {
      localStorage.setItem("serialmind.quickPanel", next ? "1" : "0");
    } catch {
      /* noop */
    }
  };
  const [quickTab, setQuickTab] = useState<"quick" | "proto">(() => (protocols.length > 0 ? "proto" : "quick"));
  const [selectedMsgKeys, setSelectedMsgKeys] = useState<string[]>([]);
  const [loopingProto, setLoopingProto] = useState(false);
  const [currentLoopProtoIdx, setCurrentLoopProtoIdx] = useState(0);

  // 展平协议报文：快捷发送抽屉默认只显示「发」与「收发通用」协议，支持按 CMD 筛选
  const allProtoMsgsRaw = useMemo(() => {
    const list: { key: string; proto: PdlProtocol; msg: PdlMessage; cmdHex: string; cmdLabel: string }[] = [];
    for (const p of protocols) {
      if (!showAllProtoDirs && p.direction === "rx") continue;
      for (const m of p.messages) {
        const cm = extractMessageCmdMeta(m);
        list.push({ key: `${p.id}::${m.id}`, proto: p, msg: m, cmdHex: cm?.hex ?? "", cmdLabel: cm?.label ?? "" });
      }
    }
    return list;
  }, [protocols, showAllProtoDirs]);

  const quickCmdOptions = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of allProtoMsgsRaw) {
      if (item.cmdHex && !map.has(item.cmdHex)) map.set(item.cmdHex, item.cmdLabel);
    }
    return Array.from(map.entries()).map(([hex, label]) => ({ hex, label }));
  }, [allProtoMsgsRaw]);

  const allProtoMsgs = useMemo(
    () => (quickCmdFilter === "all" ? allProtoMsgsRaw : allProtoMsgsRaw.filter((x) => x.cmdHex === quickCmdFilter)),
    [allProtoMsgsRaw, quickCmdFilter],
  );

  useEffect(() => {
    if (allProtoMsgs.length > 0 && selectedMsgKeys.length === 0) {
      setSelectedMsgKeys(allProtoMsgs.map((x) => x.key));
    }
  }, [allProtoMsgs, selectedMsgKeys.length]);

  useEffect(() => {
    if (protocols.length === 0 && quickTab === "proto") setQuickTab("quick");
  }, [protocols.length, quickTab]);

  // 协议报文循环轮询
  useEffect(() => {
    if (!loopingProto) return;
    const activeList = allProtoMsgs.filter((x) => selectedMsgKeys.includes(x.key));
    if (activeList.length === 0) {
      setLoopingProto(false);
      return;
    }
    const timer = setInterval(() => {
      setCurrentLoopProtoIdx((prev) => {
        const nextIdx = (prev + 1) % activeList.length;
        const target = activeList[nextIdx];
        if (target) {
          const bytes = getMessageBytes(target.proto, target.msg, quickOverrides[target.key]);
          if (bytes.length) void sendBytes(bytes, "period");
        }
        return nextIdx;
      });
    }, Math.max(50, loopIntervalMs));
    return () => clearInterval(timer);
  }, [loopingProto, loopIntervalMs, allProtoMsgs, selectedMsgKeys, sendBytes, quickOverrides]);

  const streamEndRef = useRef<HTMLDivElement | null>(null);

  const link = connection;
  const proto = protocols.find((p) => p.id === activeProtocolId);

  useEffect(() => {
    if (proto) setChecksumAlgorithm(proto.checksum.algorithm);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [proto?.id]);

  const dirFrames = useMemo(
    () => (filter === "all" ? frames : frames.filter((f) => f.dir === filter)),
    [frames, filter],
  );

  const { cmdOptions, noCmdCount } = useMemo(() => {
    const map = new Map<string, { hex: string; label: string; count: number }>();
    // 1) 从当前协议配置收录所有已定义 CMD（按收发方向过滤）
    for (const p of protocols) {
      if (filter === "tx" && p.direction === "rx") continue;
      if (filter === "rx" && p.direction === "tx") continue;
      for (const m of p.messages) {
        const cm = extractMessageCmdMeta(m);
        if (!cm) continue;
        const keys = cm.allowed.length > 0 ? cm.allowed : cm.primary !== undefined ? [cm.primary] : [];
        for (const k of keys) {
          const hex = k.toString(16).toUpperCase().padStart(Math.max(2, cm.size * 2), "0");
          const lbl = cm.field.enumMap?.[k] || m.name || p.name;
          if (!map.has(hex)) map.set(hex, { hex, label: lbl, count: 0 });
        }
      }
    }
    // 2) 统计当前收发帧里的实际 CMD 分布
    let noCmd = 0;
    for (const f of dirFrames) {
      const c = getFrameCmd(f);
      if (!c) {
        noCmd++;
        continue;
      }
      const existing = map.get(c.hex);
      if (existing) {
        existing.count++;
        if (!existing.label && c.label) existing.label = c.label;
      } else {
        map.set(c.hex, { hex: c.hex, label: c.label, count: 1 });
      }
    }
    return { cmdOptions: Array.from(map.values()), noCmdCount: noCmd };
  }, [protocols, dirFrames, filter]);

  const shown = useMemo(() => {
    const q = frameQuery.trim().toLowerCase();
    return dirFrames.filter((f) => {
      const cmd = getFrameCmd(f);
      if (cmdFilter === "__none__" && cmd) return false;
      if (cmdFilter !== "all" && cmdFilter !== "__none__" && cmd?.hex !== cmdFilter) return false;
      if (cmdFilter === "all" && cmd && mutedCmds.includes(cmd.hex)) return false;
      if (!q) return true;
      const hex = toHex(f.bytes).toLowerCase();
      const ascii = bytesToString(f.bytes).toLowerCase();
      const pName = `${f.protocolName ?? ""} ${f.messageName ?? ""}`.toLowerCase();
      const cmdStr = cmd ? `0x${cmd.hex} ${cmd.hex} ${cmd.label}`.toLowerCase() : "";
      const sum = summarizeFrame(f).meaning.toLowerCase();
      return hex.includes(q) || ascii.includes(q) || pName.includes(q) || cmdStr.includes(q) || sum.includes(q) || (!f.crcOk && q.includes("错"));
    });
  }, [dirFrames, cmdFilter, mutedCmds, frameQuery]);

  /** 按 CMD 固定看板：每个 CMD / 未分类报文保留最新一帧，不随心跳刷屏丢失 */
  const kanbanCards = useMemo(() => {
    const q = frameQuery.trim().toLowerCase();
    const map = new Map<string, { key: string; frame: Frame; count: number; cmd: { hex: string; label: string } | null }>();
    for (const f of dirFrames) {
      const cmd = getFrameCmd(f);
      if (cmdFilter === "__none__" && cmd) continue;
      if (cmdFilter !== "all" && cmdFilter !== "__none__" && cmd?.hex !== cmdFilter) continue;
      if (cmdFilter === "all" && cmd && mutedCmds.includes(cmd.hex)) continue;
      if (q) {
        const hex = toHex(f.bytes).toLowerCase();
        const pName = `${f.protocolName ?? ""} ${f.messageName ?? ""}`.toLowerCase();
        const cmdStr = cmd ? `0x${cmd.hex} ${cmd.hex} ${cmd.label}`.toLowerCase() : "";
        if (!hex.includes(q) && !pName.includes(q) && !cmdStr.includes(q)) continue;
      }
      const cardKey = cmd ? `${f.dir}:CMD:${cmd.hex}` : `${f.dir}:RAW:${f.protocolId || "unmatched"}`;
      const prev = map.get(cardKey);
      map.set(cardKey, { key: cardKey, frame: f, count: (prev?.count ?? 0) + 1, cmd });
    }
    return Array.from(map.values());
  }, [dirFrames, cmdFilter, mutedCmds, frameQuery]);

  const rxFrameCount = useMemo(() => frames.filter((f) => f.dir === "rx").length, [frames]);
  const txFrameCount = useMemo(() => frames.filter((f) => f.dir === "tx").length, [frames]);

  const handleSend = () => {
    const trimmed = sendInput.trim();
    if (trimmed) {
      const nextHist = [
        { mode: sendMode, content: sendInput },
        ...sendHistory.filter((h) => !(h.mode === sendMode && h.content === sendInput)),
      ].slice(0, 20);
      setSendHistory(nextHist);
      setHistCursor(-1);
      try {
        localStorage.setItem("serialmind.sendHistory", JSON.stringify(nextHist));
      } catch {
        /* noop */
      }
    }
    sendCurrent();
  };

  const openQuickProto = (seedHex?: string, seedDir?: "rx" | "tx") => {
    const pickedFrame = selectedFrameId ? frames.find((f) => f.id === selectedFrameId) : undefined;
    const latestFrame = frames[frames.length - 1];
    const sendHex = sendMode === "hex" && parseHex(sendInput).length > 0 ? toHex(parseHex(sendInput)) : "";
    const autoHex =
      seedHex !== undefined
        ? seedHex
        : pickedFrame
          ? toHex(pickedFrame.bytes)
          : sendHex || (latestFrame ? toHex(latestFrame.bytes) : "");
    const autoBytes = parseHex(autoHex);
    const autoSplit = autoBytes.length ? autoSplitHexFields(autoBytes, activeProduct?.defaultHeader) : null;
    const inferredDir: ProtocolDirection =
      seedDir ?? (pickedFrame ? pickedFrame.dir : sendHex ? "tx" : latestFrame?.dir ?? "tx");
    setQpName(`协议${protocols.length + 1}`);
    setQpHex(autoHex);
    setQpMode(autoHex ? "fromHex" : "template");
    setQpTpl("plc");
    setQpSplit("");
    setQpPrefix(autoSplit?.prefix ?? activeProduct?.defaultHeader ?? "");
    setQpDir(inferredDir);
    setQuickProtoOpen(true);
  };

  useEffect(() => {
    const onQuick = (ev: Event) => {
      const ce = ev as CustomEvent<string | { hex: string; dir?: "rx" | "tx" } | undefined>;
      if (typeof ce.detail === "string" || ce.detail === undefined) {
        openQuickProto(ce.detail);
      } else {
        openQuickProto(ce.detail.hex, ce.detail.dir);
      }
    };
    window.addEventListener("serialmind:quick-proto", onQuick);
    return () => window.removeEventListener("serialmind:quick-proto", onQuick);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [frames.length, selectedFrameId, protocols.length, sendMode, sendInput]);

  const submitQuickProto = (goToEditor: boolean) => {
    const name = qpName.trim() || `协议${protocols.length + 1}`;
    if (qpMode === "template") {
      const id = createProtocol(name, qpTpl);
      updateProtocol(id, { direction: qpDir });
      setActiveProtocol(id);
      setQuickProtoOpen(false);
      if (goToEditor) setView("protocol");
      return;
    }
    const bytes = parseHex(qpHex);
    if (!bytes.length) {
      const id = createProtocol(name, "blank");
      updateProtocol(id, { direction: qpDir });
      setActiveProtocol(id);
      setQuickProtoOpen(false);
      if (goToEditor) setView("protocol");
      return;
    }
    const parts = qpSplit
      .split(/[,，]+/)
      .map((x) => x.trim())
      .filter(Boolean)
      .map((x) => {
        const [sizeStr, ...nameParts] = x.split(":");
        return { size: Number(sizeStr.trim()), name: nameParts.join(":").trim() };
      })
      .filter((p) => Number.isFinite(p.size) && p.size > 0);

    let out: PdlField[] = [];
    let autoRes: ReturnType<typeof autoSplitHexFields> | null = null;
    if (parts.length === 0) {
      // 留空时自动智能拆分为帧头/长度/命令/数据/校验字段，优先沿用输入帧头或产品默认帧头
      autoRes = autoSplitHexFields(bytes, qpPrefix.trim() || activeProduct?.defaultHeader);
      out = autoRes.fields;
    } else {
      let off = 0;
      for (let i = 0; i < parts.length; i++) {
        const size = Math.min(parts[i].size, bytes.length - off);
        if (size <= 0) break;
        const seg = bytes.slice(off, off + size);
        const isHeader = i === 0 && off === 0;
        const given = parts[i].name;
        out.push({
          id: `f${Date.now()}_${i}`,
          name: given || (isHeader ? "header" : `field${i + 1}`),
          type: isHeader || size > 4 ? "bytes" : "uint",
          size,
          offset: off,
          byteOrder: size > 1 ? "ABCD" : undefined,
          value: size <= 4 ? seg.reduce((acc, b) => (acc << 8) | b, 0) : 0,
          valueFormat: "hex",
          hex: isHeader ? toHex(seg) : undefined,
          desc: isHeader ? "帧头" : `字段 ${i + 1}`,
        });
        off += size;
      }
    }
    const id = createProtocol(name, "blank");
    const created = useStore.getState().protocols.find((p) => p.id === id);
    const msg: PdlMessage = { id: "frame", name: "默认报文", fields: out };
    const matchedCrc = autoRes?.checksumAlgorithm
      ? { alg: autoRes.checksumAlgorithm, from: autoRes.checksumFrom ?? 0 }
      : created && bytes.length >= 3
        ? (() => {
            const hit = detectChecksum({ ...created, messages: [msg] }, bytes).find((c) => c.ok);
            return hit ? { alg: hit.alg as ChecksumAlgorithm, from: 0 } : undefined;
          })()
        : undefined;
    updateProtocol(id, {
      direction: qpDir,
      messages: [msg],
      sampleFrame: toHex(bytes),
      framing: {
        mode: autoRes?.framingMode ?? "fixed",
        gapMs: 20,
        prefix: qpPrefix.trim() || autoRes?.prefix || undefined,
      },
      ...(matchedCrc && created
        ? { checksum: { ...created.checksum, algorithm: matchedCrc.alg, from: matchedCrc.from } }
        : {}),
    });
    setActiveProtocol(id);
    setQuickProtoOpen(false);
    if (goToEditor) setView("protocol");
  };

  useEffect(() => {
    if (autoScroll && streamEndRef.current) {
      streamEndRef.current.scrollIntoView({ behavior: "auto" });
    }
  }, [shown.length, autoScroll, termViewMode]);

  const isExpanded = (f: Frame) => expanded.has(f.id);

  const toggleExpand = (id: number) =>
    setExpanded((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });

  const protoById = (id?: string) => (id ? protocols.find((p) => p.id === id) : undefined) ?? proto;

  const sendLen = useMemo(() => {
    if (!sendInput) return 0;
    if (sendMode === "text") {
      let t = sendInput;
      if (sendNewline && !t.endsWith("\r\n")) t += "\r\n";
      return stringToBytes(t, true).length;
    }
    return parseHex(sendInput).length;
  }, [sendInput, sendMode, sendNewline]);

  const hexInvalid = useMemo(() => {
    if (sendMode !== "hex" || !sendInput.trim()) return false;
    return parseHex(sendInput).length === 0;
  }, [sendMode, sendInput]);

  return (
    <div className="term">
      {/* 顶栏工具栏 */}
      <div className="term-toolbar">
        {FILTERS.map((f) => {
          const count = f.key === "all" ? frames.length : f.key === "rx" ? rxFrameCount : txFrameCount;
          return (
            <button
              key={f.key}
              className={filter === f.key ? "chip active" : "chip"}
              onClick={() => setFilter(f.key)}
            >
              {f.key !== "all" && (
                <Icon
                  cp={f.key === "rx" ? IC.arrowRight : IC.arrowLeft}
                  size={12}
                  color={f.key === "rx" ? "var(--green)" : "var(--accent)"}
                />
              )}
              <span>{f.label}</span>
              <span style={{ fontSize: 10, opacity: 0.72 }}>{count}</span>
            </button>
          );
        })}

        {/* 解析策略选择：自动按规则匹配 / 原始透传 / 锁定单协议 + 自定义匹配规则入口 */}
        <div style={{ display: "flex", alignItems: "center", gap: 6, padding: "2px 8px", background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", borderRadius: 6, whiteSpace: "nowrap", flexShrink: 0 }}>
          <Icon cp={IC.protocol} size={12} color={matchMode === "raw" ? "var(--t4)" : "var(--accent)"} />
          <span style={{ fontSize: 11, color: "var(--t2)", fontWeight: 500, whiteSpace: "nowrap", flexShrink: 0 }}>解析:</span>
          <select
            className="cell-select"
            style={{ height: 22, fontSize: 11, background: "transparent", border: "none", color: "var(--t1)", fontWeight: 600, outline: "none", cursor: "pointer" }}
            value={matchMode === "raw" ? "__raw__" : matchMode === "auto" ? "__auto__" : activeProtocolId || "__auto__"}
            onChange={(e) => {
              const val = e.target.value;
              if (val === "__raw__") {
                setMatchMode("raw");
              } else if (val === "__auto__") {
                setMatchMode("auto");
              } else {
                setActiveProtocol(val);
                setMatchMode("locked");
              }
            }}
            title="切换终端解析模式：自动按自定义规则与 CMD 匹配 / 仅用所选单协议 / 原始透传"
          >
            <option value="__auto__" style={{ background: "var(--bg-panel)", color: "var(--t1)" }}>
              自动按规则匹配
            </option>
            <option value="__raw__" style={{ background: "var(--bg-panel)", color: "var(--t1)" }}>
              原始透传（不解析）
            </option>
            {protocols.map((p) => (
              <option key={p.id} value={p.id} style={{ background: "var(--bg-panel)", color: "var(--t1)" }}>
                锁定：{p.name}{p.matchRule?.enabled ? " ★自定义" : ""}
              </option>
            ))}
          </select>
          <button
            className="btn sm"
            style={{
              height: 20,
              padding: "0 6px",
              fontSize: 10,
              color: protocols.some((p) => p.matchRule?.enabled) ? "#fff" : "var(--t2)",
              borderColor: protocols.some((p) => p.matchRule?.enabled) ? "var(--accent)" : "var(--line-2)",
              background: protocols.some((p) => p.matchRule?.enabled) ? "var(--accent)" : "var(--bg-app)",
            }}
            onClick={() => {
              const selFrame = selectedFrameId ? frames.find((f) => f.id === selectedFrameId) : undefined;
              const targetId =
                (selFrame?.protocolId && selFrame.protocolId !== "raw" ? selFrame.protocolId : undefined) ||
                activeProtocolId ||
                protocols[0]?.id ||
                "";
              setRuleProtoId(targetId);
              setMatchModalOpen(true);
            }}
            title="自定义协议匹配终端报文的字节偏移、掩码、通配符、优先级与校验/长度条件"
          >
            <Icon cp={IC.settings} size={10} color={protocols.some((p) => p.matchRule?.enabled) ? "#fff" : "var(--t2)"} />
            <span>匹配规则</span>
          </button>
          <button
            className="btn sm"
            style={{ height: 20, padding: "0 6px", fontSize: 10, color: "var(--accent)", borderColor: "#bfdbfe", background: "var(--bg-blue)" }}
            onClick={() => openQuickProto()}
            title="不用切页面，直接在收发中新建协议（会自动预填当前/最近一帧报文）"
          >
            + 协议
          </button>
        </div>

        {/* 搜索过滤框 */}
        <div
          style={{
            display: "flex",
            alignItems: "center",
            gap: 4,
            height: 24,
            padding: "0 7px",
            background: "var(--bg-app)",
            border: "1px solid var(--line-2)",
            borderRadius: 6,
            width: 145,
          }}
        >
          <Icon cp={IC.search} size={11} color="var(--t4)" />
          <input
            style={{ width: "100%", border: "none", outline: "none", background: "transparent", fontSize: 11, color: "var(--t1)" }}
            value={frameQuery}
            onChange={(e) => setFrameQuery(e.target.value)}
            placeholder="过滤 HEX / 协议名"
            title="输入十六进制、文本或协议名过滤报文"
          />
          {frameQuery && (
            <button
              className="mv-btn"
              style={{ width: 14, height: 14 }}
              title="清除过滤"
              onClick={() => setFrameQuery("")}
            >
              <Icon cp={IC.close} size={9} color="var(--t4)" />
            </button>
          )}
        </div>

        <span className="spacer" />

        {/* 视图模式：控制台流式 / CMD 看板 / 报文表格 */}
        <div style={{ display: "flex", gap: 2, background: "var(--bg-panel-2)", padding: 2, borderRadius: 6 }}>
          <button
            className={termViewMode === "stream" ? "chip active" : "chip"}
            style={{ height: 22, fontSize: 11 }}
            onClick={() => setTermViewMode("stream")}
            title="像 SSCom 一样的连续控制台流式视图"
          >
            <Icon cp={IC.terminal} size={11} color={termViewMode === "stream" ? "var(--accent)" : "var(--t3)"} />
            控制台
          </button>
          <button
            className={termViewMode === "kanban" ? "chip active" : "chip"}
            style={{ height: 22, fontSize: 11 }}
            onClick={() => setTermViewMode("kanban")}
            title="按 CMD 固定最新状态卡片，心跳刷屏也不冲掉其他指令最新值"
          >
            <Icon cp={IC.report} size={11} color={termViewMode === "kanban" ? "var(--accent)" : "var(--t3)"} />
            CMD 看板
          </button>
          <button
            className={termViewMode === "table" ? "chip active" : "chip"}
            style={{ height: 22, fontSize: 11 }}
            onClick={() => setTermViewMode("table")}
            title="结构化协议报文表格视图"
          >
            <Icon cp={IC.protocol} size={11} color={termViewMode === "table" ? "var(--accent)" : "var(--t3)"} />
            报文表
          </button>
        </div>

        {/* 接收编码切换 HEX / ASCII */}
        {(["hex", "ascii"] as const).map((m) => (
          <button
            key={m}
            className={viewMode === m ? "chip active" : "chip"}
            onClick={() => setViewMode(m)}
          >
            {m === "hex" ? "HEX 接收" : "字符 接收"}
          </button>
        ))}

        {/* 时间戳与自动滚屏 */}
        <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: "var(--t2)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={showTimestamp}
            onChange={(e) => setShowTimestamp(e.target.checked)}
          />
          时间戳
        </label>
        <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 11, color: "var(--t2)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={autoScroll}
            onChange={(e) => setAutoScroll(e.target.checked)}
          />
          自动滚屏
        </label>

        {/* 暂停 */}
        <button className="tool-btn" onClick={togglePause} title={paused ? "继续接收显示" : "暂停接收显示"}>
          <Icon cp={paused ? IC.play : IC.pause} size={13} color={paused ? "var(--amber)" : "var(--t2)"} />
        </button>

        {/* 导出 */}
        <button
          className="tool-btn"
          title="导出日志到 .log 文件"
          onClick={() => {
            if (!frames.length) return;
            const lines = frames.map((f) => {
              const text = bytesToString(f.bytes);
              const hex = toHex(f.bytes);
              return `[${f.time}] [${f.dir === "rx" ? "RX" : "TX"}] ${text.trim()} | HEX: ${hex}`;
            });
            download(stampName("serialmind", "log"), lines.join("\n"));
          }}
        >
          <Icon cp={IC.download} size={13} color="var(--t2)" />
        </button>

        {/* 清屏 */}
        <button className="tool-btn" onClick={clearFrames} title="清空接收区">
          <Icon cp={IC.clear} size={13} color="var(--t2)" />
        </button>
      </div>

      {/* 按 CMD 命令字筛选栏 */}
      {(cmdOptions.length > 0 || (dirFrames.length > 0 && noCmdCount > 0)) && (
        <div className="cmd-filter-bar">
          <span className="cmd-filter-label">按 CMD 筛选</span>
          <button
            type="button"
            className={cmdFilter === "all" ? "cmd-chip active" : "cmd-chip"}
            onClick={() => setCmdFilter("all")}
          >
            <span>全部命令</span>
            <span className="cnt">({dirFrames.length})</span>
          </button>
          {cmdOptions.map((c) => {
            const isMuted = mutedCmds.includes(c.hex);
            return (
              <span
                key={c.hex}
                className={`cmd-chip${cmdFilter === c.hex ? " active" : ""}${isMuted ? " muted" : ""}`}
                style={{ cursor: "pointer", paddingRight: 4 }}
                title={
                  isMuted
                    ? `0x${c.hex} 已屏蔽刷屏（左键单独查看，点右侧恢复显示）`
                    : `左键只看 CMD 0x${c.hex}${c.label ? ` (${c.label})` : ""} · 点右侧 ⊘ 可屏蔽心跳等刷屏帧`
                }
                onClick={() => setCmdFilter((cur) => (cur === c.hex ? "all" : c.hex))}
                onContextMenu={(e) => {
                  e.preventDefault();
                  toggleMuteCmd(c.hex);
                }}
              >
                <span>0x{c.hex}</span>
                {c.label && <span className="lbl">{c.label}</span>}
                <span className="cnt">({c.count})</span>
                <button
                  type="button"
                  className="cmd-mute-btn"
                  title={isMuted ? `恢复显示 0x${c.hex}` : `屏蔽 0x${c.hex} 不在列表刷屏`}
                  onClick={(e) => {
                    e.stopPropagation();
                    toggleMuteCmd(c.hex);
                  }}
                >
                  {isMuted ? "↺" : "⊘"}
                </button>
              </span>
            );
          })}
          {mutedCmds.length > 0 && (
            <button
              type="button"
              className="link-btn"
              style={{ fontSize: 10, color: "var(--t3)" }}
              onClick={() => {
                setMutedCmds([]);
                try {
                  localStorage.removeItem("serialmind.mutedCmds");
                } catch {
                  /* noop */
                }
              }}
            >
              恢复全部屏蔽({mutedCmds.length})
            </button>
          )}
          {noCmdCount > 0 && (
            <button
              type="button"
              className={cmdFilter === "__none__" ? "cmd-chip active" : "cmd-chip"}
              style={cmdFilter === "__none__" ? undefined : { background: "var(--bg-muted)", borderColor: "var(--line-2)", color: "var(--t2)" }}
              onClick={() => setCmdFilter((cur) => (cur === "__none__" ? "all" : "__none__"))}
            >
              <span>无CMD</span>
              <span className="cnt">({noCmdCount})</span>
            </button>
          )}
        </div>
      )}

      {/* 视图渲染区 */}
      {termViewMode === "stream" ? (
        <div className="stream-console">
          {shown.length === 0 && (
            <div style={{ color: "var(--t4)", textAlign: "center", marginTop: 40 }}>
              {link.connected ? "串口已就绪，等待数据收发..." : "串口未连接 —— 在顶栏选串口（或模拟设备）并点击「打开串口」"}
            </div>
          )}
          {shown.map((f) => {
            const p = protoById(f.protocolId);
            const { title, meaning } = summarizeFrame(f, p);
            const cmd = getFrameCmd(f);
            const open = isExpanded(f);
            const showProtoBadge = f.protocolId && f.protocolId !== "raw" && f.matched !== false;
            return (
              <div key={f.id}>
                <div
                  className={`stream-line ${f.dir}${f.id === selectedFrameId ? " selected" : ""}${open ? " expanded" : ""}`}
                  onClick={() => {
                    if (window.getSelection()?.toString()) return;
                    selectFrame(f.id);
                    toggleExpand(f.id);
                  }}
                >
                  {showTimestamp && <span className="stream-time">[{f.time}]</span>}
                  <span className={`stream-badge ${f.dir}`}>{f.dir === "rx" ? "收 RX" : "发 TX"}</span>
                  {cmd && (
                    <button
                      type="button"
                      className={`cmd-chip${cmdFilter === cmd.hex ? " active" : ""}`}
                      style={{ height: 17, fontSize: 10, padding: "0 5px" }}
                      title={`点击按 CMD 0x${cmd.hex} 筛选`}
                      onClick={(e) => {
                        e.stopPropagation();
                        setCmdFilter((cur) => (cur === cmd.hex ? "all" : cmd.hex));
                      }}
                    >
                      0x{cmd.hex}
                    </button>
                  )}
                  <span
                    style={
                      showProtoBadge
                        ? { fontSize: 10, color: "var(--accent)", padding: "1px 6px", background: "rgba(37,99,235,0.1)", borderRadius: 4, fontWeight: 600, flexShrink: 0 }
                        : { fontSize: 10, color: "var(--t3)", padding: "1px 5px", background: "var(--bg-muted)", borderRadius: 4, flexShrink: 0 }
                    }
                  >
                    {title}
                  </span>
                  {!f.crcOk && f.matched !== false && (
                    <span style={{ fontSize: 10, color: "var(--red)", padding: "1px 5px", background: "rgba(239,68,68,0.12)", borderRadius: 4, flexShrink: 0 }}>
                      校验失败
                    </span>
                  )}
                  <span className="stream-summary">
                    {viewMode === "ascii" && f.matched === false ? bytesToString(f.bytes) : meaning}
                  </span>
                  <span className="stream-hint">{open ? "收起 ▴" : "详情 ▾"}</span>
                </div>
                {open && (
                  <FrameDetailCard
                    frame={f}
                    proto={p}
                    onFillSend={(hex) => {
                      setSendMode("hex");
                      setSendInput(hex);
                    }}
                    onQuickProto={(hex, dir) => openQuickProto(hex, dir)}
                  />
                )}
              </div>
            );
          })}
          <div ref={streamEndRef} />
        </div>
      ) : termViewMode === "kanban" ? (
        <div className="kanban-board">
          {kanbanCards.length === 0 ? (
            <div style={{ gridColumn: "1 / -1", color: "var(--t4)", textAlign: "center", marginTop: 40 }}>
              {link.connected ? "CMD 看板就绪，收到或发送任意命令后将在此固定显示最新值…" : "串口未连接 —— 打开串口后每个 CMD 将各自固定卡片实时刷新"}
            </div>
          ) : (
            kanbanCards.map(({ key, frame: f, count, cmd }) => {
              const p = protoById(f.protocolId);
              const { title } = summarizeFrame(f, p);
              const payloadFields = (f.fields ?? []).filter(
                (d) =>
                  d.field.type !== "crc" &&
                  !isCmdField(d.field) &&
                  !d.field.hex &&
                  !d.field.auto &&
                  !d.field.valueExpr &&
                  !/^(head|header|headinv|len|leninv|lencomp|帧头|头反码|长度|长度反码)$/i.test(d.field.name),
              );
              const showFields = payloadFields.length > 0 ? payloadFields : (f.fields ?? []).filter((d) => d.field.type !== "crc");
              return (
                <div
                  key={key}
                  className={`kanban-card${f.id === selectedFrameId ? " selected" : ""}${!f.crcOk && f.matched !== false ? " error" : ""}`}
                  onClick={() => selectFrame(f.id)}
                >
                  <div className="row gap-6" style={{ alignItems: "center" }}>
                    <span className={`pill ${f.dir === "rx" ? "green" : "blue"}`} style={{ fontSize: 10 }}>
                      {f.dir === "rx" ? "收 RX" : "发 TX"}
                    </span>
                    {cmd && (
                      <span className="cmd-chip" style={{ height: 18, fontSize: 10, padding: "0 6px" }}>
                        0x{cmd.hex}
                      </span>
                    )}
                    <span style={{ fontWeight: 600, fontSize: 12, color: "var(--t1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }}>
                      {f.protocolId === "raw" ? "原始透传" : title}
                    </span>
                    <span className="tag-mini">{count} 帧</span>
                  </div>

                  {showFields.length > 0 ? (
                    <div className="kanban-fields">
                      {showFields.map((d, idx) => (
                        <div className="kanban-kv" key={`${d.field.id}-${idx}`}>
                          <span className="k" title={d.field.desc || d.field.name}>{d.field.name}</span>
                          <span className="v" title={d.display}>{d.display}</span>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div style={{ fontSize: 11, color: "var(--t3)" }}>
                      {f.banner || `${f.bytes.length} 字节原始帧`}
                    </div>
                  )}

                  <div className="row gap-6" style={{ alignItems: "center", borderTop: "1px solid var(--line-3)", paddingTop: 6, fontSize: 10, color: "var(--t3)" }}>
                    <span style={{ fontFamily: "var(--mono)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", flex: 1 }} title={toHex(f.bytes)}>
                      {toHex(f.bytes)}
                    </span>
                    <span>{f.time}</span>
                    {f.matched !== false && (
                      <span style={{ color: f.crcOk ? "var(--green)" : "var(--red)", fontWeight: 600 }}>
                        {f.crcOk ? "CRC✓" : "CRC✗"}
                      </span>
                    )}
                    <button
                      type="button"
                      className="btn sm"
                      style={{ height: 18, fontSize: 9, padding: "0 5px" }}
                      onClick={(e) => {
                        e.stopPropagation();
                        setSendMode("hex");
                        setSendInput(toHex(f.bytes));
                      }}
                    >
                      填入
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      ) : (
        <>
          <div className="term-head">
            <span className="c-time">时间</span>
            <span className="c-dir">方向</span>
            <span className="c-no">帧号</span>
            <span style={{ width: 64, fontSize: 11, color: "var(--t3)", padding: "0 4px" }}>CMD</span>
            <span style={{ width: 130, fontSize: 11, color: "var(--t3)", padding: "0 6px" }}>协议 / 报文</span>
            <span className="c-src">来源</span>
            <span className="c-hex">用途摘要（点击展开详情）</span>
            <span className="c-len">长度</span>
          </div>

          <div className="term-list">
            {shown.length === 0 && (
              <div className="empty-state">
                <Icon cp={IC.terminal} size={26} color="var(--t5)" />
                <div className="empty-title">还没有任何报文</div>
              </div>
            )}
            {shown.map((f) => {
              const p = protoById(f.protocolId);
              const { title, meaning } = summarizeFrame(f, p);
              const cmd = getFrameCmd(f);
              const open = isExpanded(f);
              return (
                <div key={f.id}>
                  <div
                    className={`msg-row${f.id === selectedFrameId ? " selected" : ""}${!f.crcOk && f.matched !== false ? " error" : ""}`}
                    onClick={() => {
                      if (window.getSelection()?.toString()) return;
                      selectFrame(f.id);
                      toggleExpand(f.id);
                    }}
                  >
                    <span className="c-time">{f.time}</span>
                    <span className="c-dir">
                      <DirCell dir={f.dir} />
                    </span>
                    <span className="c-no">#{f.no}</span>
                    <span style={{ width: 64, padding: "0 4px", flexShrink: 0 }}>
                      {cmd ? (
                        <button
                          type="button"
                          className={`cmd-chip${cmdFilter === cmd.hex ? " active" : ""}`}
                          style={{ height: 17, fontSize: 10, padding: "0 5px" }}
                          title={`点击按 CMD 0x${cmd.hex} 筛选`}
                          onClick={(e) => {
                            e.stopPropagation();
                            setCmdFilter((cur) => (cur === cmd.hex ? "all" : cmd.hex));
                          }}
                        >
                          0x{cmd.hex}
                        </button>
                      ) : (
                        <span style={{ color: "var(--t4)", fontSize: 10 }}>—</span>
                      )}
                    </span>
                    <span style={{ width: 130, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", color: f.protocolId === "raw" ? "var(--t4)" : "var(--accent)", fontSize: 11, padding: "0 6px", fontWeight: 500 }}>
                      {f.protocolId === "raw" ? "原始透传" : title}
                    </span>
                    <span className="c-src">{SOURCE_LABEL[f.source]}</span>
                    <span className="c-hex" style={{ color: "var(--t1)", fontFamily: "var(--font-sans)" }}>
                      {viewMode === "ascii" && f.matched === false ? bytesToString(f.bytes) : meaning}
                    </span>
                    <span className="c-len">{f.bytes.length}B</span>
                  </div>
                  {open && (
                    <div style={{ padding: "4px 12px 8px 36px" }}>
                      <FrameDetailCard
                        frame={f}
                        proto={p}
                        onFillSend={(hex) => {
                          setSendMode("hex");
                          setSendInput(hex);
                        }}
                        onQuickProto={(hex, dir) => openQuickProto(hex, dir)}
                      />
                    </div>
                  )}
                </div>
              );
            })}
            <div ref={streamEndRef} />
          </div>
        </>
      )}

      {/* 底部统计栏 + 快捷抽屉开关 */}
      <div className="term-foot" style={{ display: "flex", alignItems: "center", padding: "0 12px" }}>
        <span>已记录 {shown.length} 帧</span>
        <span style={{ margin: "0 8px", color: "var(--t5)" }}>|</span>
        <button
          className="btn sm"
          style={{ height: 18, fontSize: 10, padding: "0 6px" }}
          onClick={resetCounters}
          title="将 RX / TX 字节计数清零"
        >
          清零计数
        </button>
        <span className="spacer" />
        <button
          className={quickPanelOpen ? "chip active" : "chip"}
          style={{ height: 20, fontSize: 10 }}
          onClick={() => toggleQuickPanel(!quickPanelOpen)}
        >
          <Icon cp={quickPanelOpen ? IC.chevronDown : IC.chevronRight} size={10} color="var(--accent)" />
          <span>快捷发送与协议报文 ({allProtoMsgs.length} 报文 / {quickSends.length} 指令)</span>
        </button>
      </div>

      {/* 折叠抽屉：快捷指令（AT/HEX） + 协议报文（支持多报文选择） */}
      {quickPanelOpen && (
        <div className="quick-panel">
          <div className="quick-panel-head">
            <div style={{ display: "flex", gap: 4 }}>
              <button
                className={quickTab === "proto" ? "chip active" : "chip"}
                style={{ height: 22, fontSize: 10 }}
                onClick={() => setQuickTab("proto")}
              >
                协议报文 ({allProtoMsgs.length})
              </button>
              <button
                className={quickTab === "quick" ? "chip active" : "chip"}
                style={{ height: 22, fontSize: 10 }}
                onClick={() => setQuickTab("quick")}
              >
                快捷指令 ({quickSends.length})
              </button>
            </div>
            <span className="spacer" />
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <label style={{ display: "flex", alignItems: "center", gap: 4, fontSize: 10, color: "var(--t2)" }}>
                <span>轮询间隔</span>
                <TermNumInput
                  style={{ width: 55, height: 20, background: "var(--bg-app)", border: "1px solid var(--line-2)", color: "var(--t1)", borderRadius: 3, padding: "0 4px", fontSize: 10 }}
                  value={loopIntervalMs}
                  onCommit={setLoopIntervalMs}
                />
                <span>ms</span>
              </label>
              {quickTab === "proto" ? (
                <>
                  <button
                    className={loopingProto ? "btn sm danger" : "btn sm"}
                    style={{ height: 22, fontSize: 10, background: loopingProto ? "var(--red)" : "var(--accent)", color: "#fff" }}
                    onClick={() => {
                      if (loopingProto) {
                        setLoopingProto(false);
                      } else if (allProtoMsgs.some((x) => selectedMsgKeys.includes(x.key))) {
                        setLoopingProto(true);
                      }
                    }}
                  >
                    <Icon cp={loopingProto ? IC.close : IC.play} size={10} color="#fff" />
                    <span>{loopingProto ? "停止轮询" : "轮询勾选报文"}</span>
                  </button>
                  {quickCmdOptions.length > 0 && (
                    <select
                      className="cell-select"
                      style={{ height: 22, fontSize: 10, padding: "0 4px", background: "var(--bg-app)", border: "1px solid var(--line-2)", borderRadius: 4, color: "var(--t1)" }}
                      value={quickCmdFilter}
                      onChange={(e) => setQuickCmdFilter(e.target.value)}
                      title="按 CMD 筛选可发送报文"
                    >
                      <option value="all">全部 CMD</option>
                      {quickCmdOptions.map((c) => (
                        <option key={c.hex} value={c.hex}>
                          0x{c.hex} {c.label ? `· ${c.label}` : ""}
                        </option>
                      ))}
                    </select>
                  )}
                  <button
                    className={showAllProtoDirs ? "chip active" : "chip"}
                    style={{ height: 22, fontSize: 10 }}
                    title="默认仅列出「发 / 收发」类可下发协议，点击切换查看全部"
                    onClick={() => setShowAllProtoDirs((v) => !v)}
                  >
                    {showAllProtoDirs ? "显示全部协议" : "仅发协议"}
                  </button>
                  <button
                    className="btn sm"
                    style={{ height: 22, fontSize: 10, color: "var(--accent)" }}
                    onClick={() => setView("protocol")}
                  >
                    <Icon cp={IC.plus} size={10} color="var(--accent)" />
                    <span>管理协议</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    className={loopingQuick ? "btn sm danger" : "btn sm"}
                    style={{ height: 22, fontSize: 10, background: loopingQuick ? "var(--red)" : "var(--accent)", color: "#fff" }}
                    onClick={toggleLoopQuickSend}
                  >
                    <Icon cp={loopingQuick ? IC.close : IC.play} size={10} color="#fff" />
                    <span>{loopingQuick ? "停止轮询" : "轮询勾选指令"}</span>
                  </button>
                  <button
                    className="btn sm"
                    style={{ height: 22, fontSize: 10, color: "var(--accent)" }}
                    onClick={() => addQuickSend({ hex: sendMode === "hex", content: sendInput || (sendMode === "hex" ? "01 03 00 00 00 02" : "AT"), note: "自定义" })}
                  >
                    <Icon cp={IC.plus} size={10} color="var(--accent)" />
                    <span>新增指令</span>
                  </button>
                </>
              )}
            </div>
          </div>

          <div className="quick-panel-body" style={{ maxHeight: 190, overflowY: "auto" }}>
            {quickTab === "proto" ? (
              allProtoMsgs.length === 0 ? (
                <div style={{ padding: "14px 20px", textAlign: "center", color: "var(--t3)", fontSize: 11 }}>
                  暂无匹配的协议报文，可调整 CMD 筛选、点击「管理协议」新建，或切换到「快捷指令」。
                </div>
              ) : (
                allProtoMsgs.map(({ key, proto: p, msg: m, cmdHex }, idx) => {
                  const overrides = quickOverrides[key];
                  const bytes = getMessageBytes(p, m, overrides);
                  const hexStr = toHex(bytes);
                  const isSelected = selectedMsgKeys.includes(key);
                  const isCurrentLooping = loopingProto && currentLoopProtoIdx === idx;
                  const editableFields = m.fields.filter(
                    (f) =>
                      !f.hex &&
                      !f.auto &&
                      !f.valueExpr &&
                      f.type !== "crc" &&
                      !isCmdField(f) &&
                      !/^(head|header|headinv|len|leninv|lencomp|帧头|头反码|长度|长度反码)$/i.test(f.name),
                  );
                  const paramOpen = expandedQuickParamKey === key;

                  return (
                    <div key={key} style={{ display: "flex", flexDirection: "column" }}>
                      <div
                        className={`quick-row${isCurrentLooping ? " active-loop" : ""}`}
                        style={{ display: "flex", alignItems: "center", gap: 8, padding: "4px 8px" }}
                      >
                        <input
                          type="checkbox"
                          checked={isSelected}
                          onChange={(e) => {
                            if (e.target.checked) setSelectedMsgKeys([...selectedMsgKeys, key]);
                            else setSelectedMsgKeys(selectedMsgKeys.filter((k) => k !== key));
                          }}
                        />
                        {cmdHex && (
                          <span className="cmd-chip" style={{ height: 17, fontSize: 10, padding: "0 5px" }}>
                            0x{cmdHex}
                          </span>
                        )}
                        <span style={{ fontWeight: 600, color: "var(--t1)", width: 150, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", fontSize: 11 }} title={`${p.name} · ${m.name}`}>
                          {p.name} · {m.name}
                        </span>
                        <span className="tag-mini" style={{ fontSize: 9, color: "var(--t3)", width: 64 }}>
                          {m.fields.length} 字段
                        </span>
                        <span
                          style={{
                            flex: 1,
                            minWidth: 0,
                            fontFamily: "var(--font-mono, monospace)",
                            fontSize: 10,
                            color: "var(--accent)",
                            overflow: "hidden",
                            textOverflow: "ellipsis",
                            whiteSpace: "nowrap",
                            background: "var(--bg-blue)",
                            border: "1px solid #bfdbfe",
                            padding: "2px 6px",
                            borderRadius: 3,
                          }}
                          title={hexStr}
                        >
                          {hexStr || "—"}
                        </span>
                        {editableFields.length > 0 && (
                          <button
                            type="button"
                            className={paramOpen ? "chip active" : "btn sm"}
                            style={{ height: 22, padding: "0 6px", fontSize: 10, flex: "none" }}
                            title="不切换页面，直接在这里临时修改发送参数"
                            onClick={() => setExpandedQuickParamKey((cur) => (cur === key ? "" : key))}
                          >
                            调参({editableFields.length})
                          </button>
                        )}
                        <button
                          className="quick-send-btn"
                          style={{ height: 22, padding: "0 10px", fontSize: 10, flex: "none" }}
                          onClick={() => {
                            if (bytes.length) void sendBytes(bytes, "manual");
                          }}
                        >
                          ▶ 发送
                        </button>
                        <button
                          className="btn sm"
                          style={{ height: 22, padding: "0 6px", fontSize: 10, flex: "none" }}
                          onClick={() => {
                            setSendMode("hex");
                            setSendInput(hexStr);
                          }}
                        >
                          填入
                        </button>
                      </div>
                      {paramOpen && editableFields.length > 0 && (
                        <div className="quick-param-tray">
                          {editableFields.map((f) => {
                            const curVal = overrides?.[f.name] ?? f.value ?? 0;
                            const enumEntries = f.enumMap
                              ? Object.entries(f.enumMap)
                                  .map(([k, lbl]) => [Number(k), lbl] as const)
                                  .filter(([k]) => Number.isFinite(k))
                              : [];
                            return (
                              <label key={f.id} className="quick-param-chip" title={f.desc || f.name}>
                                <span style={{ fontWeight: 600 }}>{f.name}:</span>
                                {enumEntries.length > 0 ? (
                                  <select
                                    value={String(Number(curVal) || 0)}
                                    onChange={(e) =>
                                      setQuickOverrides((prev) => ({
                                        ...prev,
                                        [key]: { ...(prev[key] ?? {}), [f.name]: Number(e.target.value) },
                                      }))
                                    }
                                  >
                                    {enumEntries.map(([k, lbl]) => (
                                      <option key={k} value={String(k)}>
                                        0x{k.toString(16).toUpperCase().padStart(2, "0")} {lbl}
                                      </option>
                                    ))}
                                  </select>
                                ) : (
                                  <input
                                    style={{ width: 64 }}
                                    value={String(curVal)}
                                    placeholder={String(f.value ?? 0)}
                                    onChange={(e) =>
                                      setQuickOverrides((prev) => ({
                                        ...prev,
                                        [key]: { ...(prev[key] ?? {}), [f.name]: e.target.value },
                                      }))
                                    }
                                  />
                                )}
                              </label>
                            );
                          })}
                          {overrides && (
                            <button
                              type="button"
                              className="link-btn"
                              style={{ fontSize: 10, color: "var(--t3)" }}
                              onClick={() =>
                                setQuickOverrides((prev) => {
                                  const next = { ...prev };
                                  delete next[key];
                                  return next;
                                })
                              }
                            >
                              重置默认
                            </button>
                          )}
                        </div>
                      )}
                    </div>
                  );
                })
              )
            ) : (
              quickSends.map((q, idx) => (
                <div
                  key={q.id}
                  className={`quick-row${loopingQuick && currentLoopIndex === idx ? " active-loop" : ""}`}
                >
                  <input
                    type="checkbox"
                    checked={q.enabled}
                    onChange={(e) => updateQuickSend(q.id, { enabled: e.target.checked })}
                  />
                  <button
                    className={`quick-mode-btn${q.hex ? " hex" : ""}`}
                    onClick={() => updateQuickSend(q.id, { hex: !q.hex })}
                    title="切换 HEX / 字符"
                  >
                    {q.hex ? "HEX" : "字符"}
                  </button>
                  <input
                    className="quick-input-content"
                    value={q.content}
                    onChange={(e) => updateQuickSend(q.id, { content: e.target.value })}
                    placeholder={q.hex ? "01 03 00 00 00 02" : "AT+CSQ"}
                  />
                  <input
                    className="quick-input-note"
                    value={q.note}
                    onChange={(e) => updateQuickSend(q.id, { note: e.target.value })}
                    placeholder="备注"
                  />
                  <button
                    className="quick-send-btn"
                    onClick={() => {
                      const bytes = q.hex
                        ? parseHex(q.content)
                        : stringToBytes(sendNewline && !q.content.endsWith("\r\n") ? `${q.content}\r\n` : q.content, true);
                      if (bytes.length) void sendBytes(bytes, "manual");
                    }}
                  >
                    ▶ 发送
                  </button>
                  <button
                    className="quick-del-btn"
                    title="删除"
                    onClick={() => deleteQuickSend(q.id)}
                  >
                    <Icon cp={IC.trash} size={11} />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}

      {/* 底部发送主区域（SSCom 风格） */}
      <div className="sendbar" style={{ position: "relative" }}>
        {historyOpen && sendHistory.length > 0 && (
          <>
            <div className="menu-mask" onClick={() => setHistoryOpen(false)} />
            <div
              className="menu"
              style={{ position: "absolute", left: 68, bottom: 44, minWidth: 320, maxWidth: 520, maxHeight: 220, overflowY: "auto", zIndex: 45 }}
            >
              <div className="menu-title">最近发送历史（输入框按 ↑ / ↓ 也可切换）</div>
              {sendHistory.map((h, hi) => (
                <button
                  key={`${h.mode}-${hi}`}
                  className="menu-item"
                  onClick={() => {
                    setSendMode(h.mode);
                    setSendInput(h.content);
                    setHistoryOpen(false);
                  }}
                >
                  <span className={`quick-mode-btn ${h.mode === "hex" ? "hex" : "text"}`} style={{ height: 18, fontSize: 9, flex: "none" }}>
                    {h.mode === "hex" ? "HEX" : "字符"}
                  </span>
                  <span className="ellipsis num" style={{ flex: 1, textAlign: "left" }}>{h.content}</span>
                </button>
              ))}
            </div>
          </>
        )}
        <div className="send-input-row">
          <button
            className={`quick-mode-btn ${sendMode === "hex" ? "hex" : "text"}`}
            style={{ width: 52, height: 26, fontSize: 11, fontWeight: "bold" }}
            onClick={() => setSendMode(sendMode === "hex" ? "text" : "hex")}
            title="点击切换发送模式（HEX 或 字符）"
          >
            {sendMode === "hex" ? "HEX" : "字符"}
          </button>

          {sendHistory.length > 0 && (
            <button
              className="btn sm"
              style={{ height: 26, fontSize: 10, padding: "0 7px", flex: "none" }}
              onClick={() => setHistoryOpen((v) => !v)}
              title="选择最近发送过的指令（也可以直接在输入框按 ↑ / ↓ 切换）"
            >
              历史 ▾
            </button>
          )}

          <input
            className="send-input"
            style={!sendFocused && hexInvalid ? { borderColor: "var(--red)" } : undefined}
            title={!sendFocused && hexInvalid ? "当前内容不是有效的十六进制字节（如 01 03 00）" : undefined}
            value={sendInput}
            onFocus={() => setSendFocused(true)}
            onBlur={() => setSendFocused(false)}
            onChange={(e) => {
              setSendInput(e.target.value);
              setHistCursor(-1);
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter") {
                handleSend();
              } else if (e.key === "ArrowUp" && sendHistory.length > 0) {
                e.preventDefault();
                const nextIdx = Math.min(histCursor + 1, sendHistory.length - 1);
                const item = sendHistory[nextIdx];
                if (item) {
                  setHistCursor(nextIdx);
                  setSendMode(item.mode);
                  setSendInput(item.content);
                }
              } else if (e.key === "ArrowDown" && histCursor >= 0) {
                e.preventDefault();
                const nextIdx = histCursor - 1;
                setHistCursor(nextIdx);
                if (nextIdx < 0) {
                  setSendInput("");
                } else {
                  const item = sendHistory[nextIdx];
                  if (item) {
                    setSendMode(item.mode);
                    setSendInput(item.content);
                  }
                }
              }
            }}
            placeholder={
              sendMode === "text"
                ? "输入普通文本或 AT 指令（支持 \\r\\n），回车发送 · ↑↓ 翻历史"
                : "输入十六进制字节（如 01 03 00 00 00 02），回车发送 · ↑↓ 翻历史"
            }
          />

          <span className="send-meta">
            <span>{sendLen} B</span>
            <span>·</span>

            {sendMode === "text" && (
              <label style={{ display: "flex", alignItems: "center", gap: 3, fontSize: 11, cursor: "pointer", color: sendNewline ? "var(--accent)" : "var(--t3)" }}>
                <input
                  type="checkbox"
                  checked={sendNewline}
                  onChange={(e) => setSendNewline(e.target.checked)}
                />
                加\r\n
              </label>
            )}

            <label style={{ display: "flex", alignItems: "center", gap: 3, fontSize: 11, cursor: "pointer", color: clearOnSend ? "var(--accent)" : "var(--t3)" }}>
              <input
                type="checkbox"
                checked={clearOnSend}
                onChange={(e) => setClearOnSend(e.target.checked)}
              />
              清空
            </label>

            <button
              className={periodSend ? "chip active" : "chip"}
              style={{ height: 22, color: periodSend ? "#fff" : undefined, background: periodSend ? "var(--green)" : undefined }}
              onClick={togglePeriodSend}
              title="定时循环发送当前内容"
            >
              <Icon cp={IC.refresh} size={10} color={periodSend ? "#fff" : "var(--t3)"} />
              定时
            </button>
            <TermNumInput
              style={{ width: 50, height: 20, background: "var(--bg-app)", border: "1px solid var(--line-2)", color: "var(--t1)", borderRadius: 3, padding: "0 4px", fontSize: 10 }}
              value={periodMs}
              onCommit={setPeriodMs}
              title="定时周期 (ms)"
            />
            <span style={{ fontSize: 10 }}>ms</span>

            {sendMode === "hex" && (
              <>
                <button
                  className={autoChecksum ? "chip active" : "chip"}
                  style={{ height: 22 }}
                  title="发送时自动在末尾追加校验和"
                  onClick={() => setAutoChecksum(!autoChecksum)}
                >
                  <Icon cp={IC.check} size={10} color={autoChecksum ? "var(--green)" : "var(--t4)"} />
                  自动校验
                </button>
                {autoChecksum && (
                  <select
                    className="cell-select"
                    style={{ height: 22, fontSize: 9, width: 135, border: "1px solid var(--line-2)", borderRadius: 4, background: "var(--bg-panel-2)" }}
                    value={checksumAlgorithm}
                    onChange={(e) => setChecksumAlgorithm(e.target.value)}
                    title="校验算法"
                  >
                    {ALGORITHM_GROUPS.map((g) => (
                      <optgroup key={g.group} label={g.group}>
                        {g.items.map((a) => (
                          <option key={a} value={a} title={ALGORITHM_META[a].formula}>
                            {ALGORITHM_META[a].label}
                          </option>
                        ))}
                      </optgroup>
                    ))}
                  </select>
                )}
              </>
            )}
          </span>

          {sendInput.trim() && (
            <button
              className="btn sm"
              style={{ height: 28, padding: "0 8px", fontSize: 11 }}
              title="把当前输入保存为一条「快捷指令」，并展开快捷抽屉"
              onClick={() => {
                addQuickSend({
                  hex: sendMode === "hex",
                  content: sendInput.trim(),
                  note: "常用指令",
                });
                setQuickTab("quick");
                toggleQuickPanel(true);
              }}
            >
              + 存快捷
            </button>
          )}

          <button
            className="btn-primary"
            style={{ height: 28, padding: "0 14px", fontSize: 12, fontWeight: "bold" }}
            onClick={handleSend}
          >
            发送
          </button>
        </div>
      </div>

      {/* 在收发页直接新建协议弹窗 */}
      {quickProtoOpen && (
        <div className="modal-mask" onClick={() => setQuickProtoOpen(false)}>
          <div className="modal" style={{ width: 560 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span className="modal-icon" style={{ background: "var(--bg-blue)" }}>
                <Icon cp={IC.protocol} size={12} color="var(--accent)" />
              </span>
              <div style={{ flex: 1 }}>
                <div className="modal-title">在收发中直接添加协议</div>
                <div className="modal-sub">无需切走页面：可从抓到的报文快速生成，或选用常用模板并立即启用解析</div>
              </div>
              <button className="modal-close" onClick={() => setQuickProtoOpen(false)}>
                <Icon cp={IC.close} size={13} color="var(--t3)" />
              </button>
            </div>
            <div className="modal-body">
              <div className="field-line">
                <span className="k" style={{ width: 82 }}>协议名称</span>
                <span className="input-box" style={{ flex: 1 }}>
                  <input value={qpName} onChange={(e) => setQpName(e.target.value)} placeholder="如：主板状态上报协议" autoFocus />
                </span>
              </div>

              <div className="field-line">
                <span className="k" style={{ width: 82 }}>协议分类</span>
                <div style={{ display: "flex", gap: 6, flex: 1 }}>
                  {(
                    [
                      { k: "tx", label: "发 · 主动下发" },
                      { k: "rx", label: "收 · 接收解析" },
                      { k: "both", label: "收发通用" },
                    ] as { k: ProtocolDirection; label: string }[]
                  ).map((d) => (
                    <button
                      key={d.k}
                      type="button"
                      className={qpDir === d.k ? "chip active" : "chip"}
                      style={{ flex: 1, justifyContent: "center" }}
                      onClick={() => setQpDir(d.k)}
                    >
                      {d.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="field-line">
                <span className="k" style={{ width: 82 }}>创建方式</span>
                <div className="row gap-6" style={{ flex: 1 }}>
                  <button
                    type="button"
                    className={qpMode === "fromHex" ? "chip active" : "chip"}
                    onClick={() => setQpMode("fromHex")}
                  >
                    从收发报文建协议
                  </button>
                  <button
                    type="button"
                    className={qpMode === "template" ? "chip active" : "chip"}
                    onClick={() => setQpMode("template")}
                  >
                    从标准模板新建
                  </button>
                </div>
              </div>

              {qpMode === "fromHex" ? (
                <>
                  <div className="field-line">
                    <span className="k" style={{ width: 82 }}>参考报文</span>
                    <span className="input-box" style={{ flex: 1 }}>
                      <input
                        value={qpHex}
                        onChange={(e) => setQpHex(e.target.value)}
                        placeholder="粘贴十六进制帧，如 DE 21 09 F6 60 01 00 00"
                      />
                    </span>
                  </div>
                  <div className="field-line">
                    <span className="k" style={{ width: 82 }}>字段切分</span>
                    <span className="input-box" style={{ flex: 1 }}>
                      <input
                        value={qpSplit}
                        onChange={(e) => setQpSplit(e.target.value)}
                        placeholder="留空=自动智能拆分（帧头/长度/命令/数据/校验）；也可填如 2:header,1:cmd,2:data"
                      />
                    </span>
                  </div>
                  <div className="field-line">
                    <span className="k" style={{ width: 82 }}>帧头HEX</span>
                    <span className="input-box" style={{ flex: 1 }}>
                      <input value={qpPrefix} onChange={(e) => setQpPrefix(e.target.value)} placeholder={activeProduct?.defaultHeader ? `产品默认 ${activeProduct.defaultHeader}` : "可选，如 AA 55"} />
                    </span>
                  </div>
                  <div style={{ fontSize: 10, color: "var(--t3)", background: "var(--bg-panel-2)", padding: "8px 10px", borderRadius: 6, border: "1px solid var(--line-3)", display: "flex", flexDirection: "column", gap: 6 }}>
                    {(() => {
                      const bs = parseHex(qpHex);
                      if (!bs.length) return <span>当前报文：0 字节（请输入 HEX 字节，或切换到标准模板）</span>;
                      const customParts = qpSplit
                        .split(/[,，]+/)
                        .map((x) => x.trim())
                        .filter(Boolean)
                        .map((x) => {
                          const [szStr, ...nm] = x.split(":");
                          return { size: Number(szStr), name: nm.join(":").trim() };
                        })
                        .filter((p) => Number.isFinite(p.size) && p.size > 0);
                      if (customParts.length > 0) {
                        let off = 0;
                        const segs: { label: string; hex: string }[] = [];
                        for (let idx = 0; idx < customParts.length; idx++) {
                          const chunk = bs.slice(off, off + customParts[idx].size);
                          if (!chunk.length) break;
                          segs.push({
                            label: `${customParts[idx].name || `field${idx + 1}`} (${chunk.length}B)`,
                            hex: toHex(chunk),
                          });
                          off += chunk.length;
                        }
                        return (
                          <>
                            <div>当前报文 {bs.length} 字节 · 手动切分 {segs.length} 个字段：</div>
                            <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                              {segs.map((sg, i) => (
                                <span key={i} className="tag-mini" style={{ background: "var(--bg-blue)", borderColor: "#bfdbfe", color: "var(--accent-hover)" }}>
                                  {sg.label}: <b className="num">{sg.hex}</b>
                                </span>
                              ))}
                            </div>
                          </>
                        );
                      }
                      const autoRes = autoSplitHexFields(bs, qpPrefix.trim() || activeProduct?.defaultHeader);
                      return (
                        <>
                          <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                            <span>
                              当前报文 {bs.length} 字节 · 已自动拆分为 <b style={{ color: "var(--accent)" }}>{autoRes.fields.length}</b> 个字段
                              {autoRes.checksumAlgorithm ? `（识别校验：${autoRes.checksumAlgorithm}）` : ""}：
                            </span>
                            <span className="spacer" />
                            <button
                              type="button"
                              className="link-btn"
                              onClick={() => setQpSplit(autoRes.fields.map((f) => `${f.size}:${f.name}`).join(","))}
                              title="把当前自动拆分规则填入上方输入框以便微调"
                            >
                              填入上方微调
                            </button>
                          </div>
                          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
                            {autoRes.fields.map((f) => (
                              <span key={f.id} className="tag-mini" style={{ background: "var(--bg-blue)", borderColor: "#bfdbfe", color: "var(--accent-hover)" }}>
                                {f.name} ({f.size}B): <b className="num">{toHex(bs.slice(f.offset, f.offset + f.size))}</b>
                              </span>
                            ))}
                          </div>
                        </>
                      );
                    })()}
                  </div>
                </>
              ) : (
                <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                  {PROTOCOL_TEMPLATES.map((t) => (
                    <label
                      key={t.id}
                      style={{
                        display: "flex",
                        alignItems: "center",
                        gap: 8,
                        padding: "7px 10px",
                        borderRadius: 6,
                        border: `1px solid ${qpTpl === t.id ? "var(--accent)" : "var(--line-2)"}`,
                        background: qpTpl === t.id ? "var(--bg-blue)" : "var(--bg-panel-2)",
                        cursor: "pointer",
                        fontSize: 11,
                      }}
                    >
                      <input type="radio" checked={qpTpl === t.id} onChange={() => setQpTpl(t.id)} />
                      <span style={{ fontWeight: 600, color: "var(--t1)" }}>{t.label}</span>
                      <span style={{ color: "var(--t3)" }}>— {t.desc}</span>
                    </label>
                  ))}
                </div>
              )}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={() => setQuickProtoOpen(false)}>取消</button>
              <span className="spacer" />
              <button type="button" className="btn" onClick={() => submitQuickProto(true)}>
                创建并去协议页编辑
              </button>
              <button type="button" className="btn-primary" onClick={() => submitQuickProto(false)}>
                <Icon cp={IC.check} size={12} color="#fff" />
                <span>创建并留在终端解析</span>
              </button>
            </div>
          </div>
        </div>
      )}

      {/* 自定义终端匹配规则弹窗 */}
      {matchModalOpen && (
        <div className="modal-mask" onClick={() => setMatchModalOpen(false)}>
          <div className="modal" style={{ width: 680 }} onClick={(e) => e.stopPropagation()}>
            <div className="modal-head">
              <span className="modal-icon" style={{ background: "var(--bg-blue)" }}>
                <Icon cp={IC.settings} size={12} color="var(--accent)" />
              </span>
              <div style={{ flex: 1 }}>
                <div className="modal-title">自定义终端协议匹配规则</div>
                <div className="modal-sub">
                  自定义字节偏移、掩码、通配符与优先级；启用自定义规则的协议将严格按你定义的规则命中终端报文
                </div>
              </div>
              <button className="modal-close" onClick={() => setMatchModalOpen(false)}>
                <Icon cp={IC.close} size={13} color="var(--t3)" />
              </button>
            </div>
            <div className="modal-body" style={{ gap: 12, maxHeight: "65vh", overflowY: "auto" }}>
              {protocols.length === 0 ? (
                <div style={{ padding: "18px 0", textAlign: "center", color: "var(--t3)", fontSize: 12 }}>
                  当前工作区还没有通信协议，先点「+ 协议」创建一条。
                </div>
              ) : (() => {
                const target = protocols.find((p) => p.id === ruleProtoId) ?? protocols[0];
                const sampleFrameObj =
                  (selectedFrameId ? frames.find((f) => f.id === selectedFrameId) : undefined) ??
                  frames[frames.length - 1];
                const sampleBytes = sampleFrameObj?.bytes ?? parseHex(target.sampleFrame || "");
                return (
                  <>
                    <div className="field-line">
                      <span className="k" style={{ width: 72 }}>选择协议</span>
                      <div style={{ display: "flex", gap: 6, flexWrap: "wrap", flex: 1 }}>
                        {protocols.map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            className={p.id === target.id ? "chip active" : "chip"}
                            style={{ height: 24, fontSize: 11 }}
                            onClick={() => setRuleProtoId(p.id)}
                          >
                            <span>{p.name}</span>
                            {p.matchRule?.enabled && (
                              <span style={{ fontSize: 9, color: p.id === target.id ? "var(--accent)" : "var(--green)", fontWeight: 700 }}>
                                ●自定义
                              </span>
                            )}
                          </button>
                        ))}
                      </div>
                    </div>

                    <MatchRuleEditor
                      proto={target}
                      sampleBytes={sampleBytes}
                      onChange={(nextRule) => updateProtocol(target.id, { matchRule: nextRule })}
                    />
                  </>
                );
              })()}
            </div>
            <div className="modal-foot">
              <button type="button" className="btn" onClick={() => setMatchModalOpen(false)}>关闭</button>
              <span className="spacer" />
              {protocols.length > 0 && (
                <button
                  type="button"
                  className="btn-primary"
                  onClick={() => {
                    if (matchMode === "raw") setMatchMode("auto");
                    redecodeFrames();
                    setMatchModalOpen(false);
                  }}
                >
                  <Icon cp={IC.check} size={12} color="#fff" />
                  <span>应用并重解当前日志（{frames.length} 条）</span>
                </button>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
