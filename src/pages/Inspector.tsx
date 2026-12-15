import { useMemo, useState } from "react";
import { useStore } from "../engine/store";
import { Icon, IC } from "../components/Icon";
import { toHex } from "../engine/bytes";
import {
  describeAutoReply,
  parseAutoReply,
  serializeAutoReply,
  type AutoReplyMatchKind,
  type AutoReplySendKind,
} from "../engine/autoreply";

/** 真实曲线：数据来自「当前帧解出的某个数值字段」在最近帧里的序列 */
function CurveChart({ values, label }: { values: number[]; label: string }) {
  if (!values.length) {
    return (
      <div className="ai-empty" style={{ padding: "28px 8px" }}>
        暂无数据 —— 收到含「{label}」字段的帧后自动绘制
      </div>
    );
  }
  const min = Math.min(...values);
  const max = Math.max(...values);
  const span = max - min || 1;
  const w = 288;
  const h = 76;
  const step = values.length > 1 ? w / (values.length - 1) : w;
  const pts = values
    .map((v, i) => `${(i * step).toFixed(1)},${(h - ((v - min) / span) * (h - 16) - 8).toFixed(1)}`)
    .join(" ");
  const last = values[values.length - 1];
  return (
    <div className="curve-box">
      <svg width="100%" height={h} viewBox={`0 0 ${w} ${h}`} preserveAspectRatio="none">
        <line x1="0" y1={h - 8} x2={w} y2={h - 8} stroke="var(--line-3)" strokeWidth="1" />
        <polyline points={pts} fill="none" stroke="var(--green)" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" />
      </svg>
      <div className="curve-legend">
        <span className="dot" style={{ background: "var(--green)" }} />
        <span>{label}</span>
        <span className="spacer" />
        <span className="num">
          {last}（{values.length} 点）
        </span>
      </div>
    </div>
  );
}

export function Inspector() {
  const {
    frames,
    selectedFrameId,
    inspectorTab,
    setInspectorTab,
    setView,
    setSendMode,
    setSendInput,
    protocols,
    activeProtocolId,
    updateProtocol,
    rules,
    createRule,
    toggleRule,
    deleteRule,
  } = useStore();
  const [curveField, setCurveField] = useState("");
  const [copiedId, setCopiedId] = useState<number | null>(null);
  const [matchKind, setMatchKind] = useState<AutoReplyMatchKind>("cmd");
  const [matchVal, setMatchVal] = useState("A1");
  const [sendKind, setSendKind] = useState<AutoReplySendKind>("proto");
  const [sendProtoVal, setSendProtoVal] = useState("");
  const [sendHexVal, setSendHexVal] = useState("AA 55 06 00");
  const [delayMs, setDelayMs] = useState(10);
  const [autoCrc, setAutoCrc] = useState(false);

  const frame = useMemo(
    () => frames.find((f) => f.id === selectedFrameId) ?? frames[frames.length - 1],
    [frames, selectedFrameId],
  );

  const fields = frame?.fields ?? [];

  /** 可画曲线的数值字段（枚举/固定字节不算） */
  const numericNames = useMemo(() => {
    const set = new Set<string>();
    for (const fr of frames.slice(-60)) {
      for (const f of fr.fields ?? []) {
        if (typeof f.value === "number" && f.field.type !== "crc" && !f.field.hex) set.add(f.field.name);
      }
    }
    return [...set];
  }, [frames]);

  const activeCurve = curveField || numericNames[0] || "";

  const series = useMemo(() => {
    if (!activeCurve) return [];
    return frames
      .slice(-60)
      .map((fr) => {
        const f = (fr.fields ?? []).find((x) => x.field.name === activeCurve);
        return f && typeof f.value === "number" ? f.value : null;
      })
      .filter((v): v is number => v !== null);
  }, [frames, activeCurve]);

  const activeRulesCount = rules.filter((r) => r.enabled && parseAutoReply(r)).length;
  const TABS = [
    { key: "fields" as const, label: "字段树" },
    { key: "curve" as const, label: "曲线" },
    { key: "rules" as const, label: activeRulesCount > 0 ? `自动应答 (${activeRulesCount})` : "自动应答" },
  ];

  const protoOptions = useMemo(
    () =>
      protocols.flatMap((p) =>
        p.messages.map((m) => ({
          val: `${p.id}::${m.id}`,
          label: p.messages.length > 1 ? `${p.name} · ${m.name}` : p.name,
        })),
      ),
    [protocols],
  );

  const resolvedSendProto = sendProtoVal && protoOptions.some((x) => x.val === sendProtoVal)
    ? sendProtoVal
    : protoOptions[0]?.val ?? "";

  const handleAddRule = () => {
    const mv = matchKind === "proto" ? (matchVal || protocols[0]?.id || "") : matchVal.trim();
    if (!mv) return;
    const sv = sendKind === "proto" ? resolvedSendProto : sendHexVal.trim();
    if (!sv) return;
    const spec = { matchKind, matchValue: mv, sendKind, sendValue: sv, delayMs, autoCrc };
    const { trigger, action } = serializeAutoReply(spec);
    const { whenText, thenText } = describeAutoReply(spec, protocols);
    createRule(`${whenText} → ${thenText}`, trigger, action);
  };

  return (
    <aside className="inspector">
      <div className="inspector-tabs">
        {TABS.map((t) => (
          <button
            key={t.key}
            className={inspectorTab === t.key ? "chip active" : "chip"}
            onClick={() => setInspectorTab(t.key)}
          >
            {t.label}
          </button>
        ))}
      </div>

      {inspectorTab === "fields" && (
        <div className="inspector-body">
          {!frame ? (
            <div className="ai-empty" style={{ padding: "28px 8px" }}>
              还没有选中报文
            </div>
          ) : (
            <>
              <div className="insp-card">
                <div className="insp-card-head">
                  <span className="insp-card-title">
                    {frame.dir === "rx" ? "RX" : "TX"} #{frame.no} · {frame.time}
                  </span>
                  <span className={frame.matched === false ? "pill amber" : frame.crcOk ? "pill green" : "pill red"} style={{ height: 16 }}>
                    {frame.matched === false ? "不符合协议" : frame.crcOk ? "校验通过" : "校验失败"}
                  </span>
                </div>
                <div className="insp-hex">{toHex(frame.bytes)}</div>
                <div className="insp-meta">
                  {frame.bytes.length} 字节 · {frame.dir === "rx" ? "接收" : "发送"}
                  {frame.protocolName ? ` · 所属协议: ${frame.protocolName}` : ""}
                  {frame.banner ? ` · ${frame.banner}` : ""}
                </div>
                <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 8 }}>
                  <button
                    className="mini-btn"
                    title="复制这帧的十六进制字符串"
                    onClick={() => {
                      void navigator.clipboard?.writeText(toHex(frame.bytes));
                      setCopiedId(frame.id);
                      setTimeout(() => setCopiedId((c) => (c === frame.id ? null : c)), 1400);
                    }}
                  >
                    {copiedId === frame.id ? "✓ 已复制 HEX" : "复制 HEX"}
                  </button>
                  <button
                    className="mini-btn"
                    title="把这一帧填入底部发送框，方便修改某几个字节后重发"
                    onClick={() => {
                      setSendMode("hex");
                      setSendInput(toHex(frame.bytes));
                    }}
                  >
                    填入发送框
                  </button>
                  {protocols.length > 0 && (
                    <button
                      className="mini-btn"
                      title="把这一帧设为当前协议的「样例帧」并跳去协议页自动逐字节验证/识别校验算法"
                      onClick={() => {
                        const targetId = activeProtocolId || protocols[0].id;
                        updateProtocol(targetId, { sampleFrame: toHex(frame.bytes) });
                        setView("protocol");
                      }}
                    >
                      用作样例校验
                    </button>
                  )}
                  <button
                    className="mini-btn"
                    style={{ color: "var(--accent)", borderColor: "#bfdbfe", background: "var(--bg-blue)" }}
                    title="直接在当前收发界面以这帧报文为参考新建一条协议并立即启用解析"
                    onClick={() => {
                      window.dispatchEvent(new CustomEvent("serialmind:quick-proto", { detail: { hex: toHex(frame.bytes), dir: frame.dir } }));
                    }}
                  >
                    + 以此帧建协议
                  </button>
                </div>
              </div>

              <div className="insp-card">
                <div className="insp-card-head">
                  <Icon cp={IC.protocolDoc} size={11} color="var(--t3)" />
                  <span className="insp-card-title">{frame.matched === false ? "解包字段（不适用）" : `解包字段（${fields.length}）${frame.protocolName ? ` · ${frame.protocolName}` : ""}`}</span>
                  <span className="spacer" />
                  <button className="mini-btn" onClick={() => setView("protocol")}>
                    改协议
                  </button>
                </div>
                {frame.matched === false ? (
                  <div className="ai-empty" style={{ padding: "18px 8px", color: "var(--amber)", lineHeight: 1.6 }}>
                    {frame.banner ?? "这帧不符合当前协议，字段解析无意义"}
                  </div>
                ) : fields.length === 0 ? (
                  <div className="ai-empty" style={{ padding: "18px 8px" }}>
                    当前没有协议在解析 —— 去「协议」页选中你的协议
                  </div>
                ) : (
                  <div className="insp-fields">
                    {fields.map((f, i) => (
                      <div className={`insp-field${f.ok ? "" : " bad"}`} key={`${f.field.id}-${i}`}>
                        <span className="name">{f.field.name}</span>
                        <span className="raw">{toHex(f.raw)}</span>
                        <span className="value num">{f.display}</span>
                        {!f.ok && <span className="err">{f.error}</span>}
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      )}

      {inspectorTab === "curve" && (
        <div className="inspector-body">
          <div className="insp-card">
            <div className="insp-card-head">
              <Icon cp={IC.report} size={11} color="var(--t3)" />
              <span className="insp-card-title">曲线</span>
              <span className="spacer" />
              {numericNames.length > 0 && (
                <select
                  className="cell-select"
                  style={{ width: 96, height: 20, fontSize: 9 }}
                  value={activeCurve}
                  onChange={(e) => setCurveField(e.target.value)}
                >
                  {numericNames.map((n) => (
                    <option key={n} value={n}>
                      {n}
                    </option>
                  ))}
                </select>
              )}
            </div>
            {numericNames.length === 0 ? (
              <div className="ai-empty" style={{ padding: "28px 8px" }}>
                还没有可画曲线的数值字段 —— 先收到几帧，或去协议页确认字段类型
              </div>
            ) : (
              <CurveChart values={series} label={activeCurve} />
            )}
          </div>
        </div>
      )}

      {inspectorTab === "rules" && (
        <div className="inspector-body" style={{ display: "flex", flexDirection: "column", gap: 10 }}>
          <div className="insp-card" style={{ display: "flex", flexDirection: "column", gap: 8 }}>
            <div className="insp-card-head">
              <Icon cp={IC.reply} size={11} color="var(--accent)" />
              <span className="insp-card-title">新建 RX 自动应答规则</span>
              <span className="spacer" />
              {frame && (
                <button
                  type="button"
                  className="link-btn"
                  style={{ fontSize: 10 }}
                  title="把当前选中帧的 CMD 或前 3 字节填入匹配条件"
                  onClick={() => {
                    if (frame.cmdHex) {
                      setMatchKind("cmd");
                      setMatchVal(frame.cmdHex);
                    } else {
                      setMatchKind("hex");
                      setMatchVal(toHex(frame.bytes.slice(0, 4)));
                    }
                  }}
                >
                  取当前帧
                </button>
              )}
            </div>

            <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 11 }}>
              <div className="row gap-6" style={{ alignItems: "center" }}>
                <span style={{ color: "var(--t3)", width: 42, flexShrink: 0 }}>收到</span>
                <select
                  className="cell-select"
                  style={{ width: 92, height: 24, fontSize: 11 }}
                  value={matchKind}
                  onChange={(e) => {
                    const k = e.target.value as AutoReplyMatchKind;
                    setMatchKind(k);
                    if (k === "proto" && !protocols.some((p) => p.id === matchVal)) {
                      setMatchVal(protocols[0]?.id ?? "");
                    }
                  }}
                >
                  <option value="cmd">CMD 字节</option>
                  <option value="proto">匹配协议</option>
                  <option value="hex">HEX 前缀</option>
                </select>
                {matchKind === "proto" ? (
                  <select
                    className="cell-select"
                    style={{ flex: 1, minWidth: 0, height: 24, fontSize: 11 }}
                    value={protocols.some((p) => p.id === matchVal) ? matchVal : protocols[0]?.id ?? ""}
                    onChange={(e) => setMatchVal(e.target.value)}
                  >
                    {protocols.map((p) => (
                      <option key={p.id} value={p.id}>
                        {p.name}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="proto-input"
                    style={{ flex: 1, minWidth: 0, height: 24, fontSize: 11, fontFamily: "var(--mono)" }}
                    value={matchVal}
                    onChange={(e) => setMatchVal(e.target.value)}
                    placeholder={matchKind === "cmd" ? "如 A1 / 52" : "如 DB 24 0A"}
                  />
                )}
              </div>

              <div className="row gap-6" style={{ alignItems: "center" }}>
                <span style={{ color: "var(--t3)", width: 42, flexShrink: 0 }}>自动回</span>
                <select
                  className="cell-select"
                  style={{ width: 92, height: 24, fontSize: 11 }}
                  value={sendKind}
                  onChange={(e) => setSendKind(e.target.value as AutoReplySendKind)}
                >
                  <option value="proto">协议组包</option>
                  <option value="hex">固定 HEX</option>
                </select>
                {sendKind === "proto" ? (
                  <select
                    className="cell-select"
                    style={{ flex: 1, minWidth: 0, height: 24, fontSize: 11 }}
                    value={resolvedSendProto}
                    onChange={(e) => setSendProtoVal(e.target.value)}
                  >
                    {protoOptions.length === 0 && <option value="">暂无协议</option>}
                    {protoOptions.map((o) => (
                      <option key={o.val} value={o.val}>
                        {o.label}
                      </option>
                    ))}
                  </select>
                ) : (
                  <input
                    className="proto-input"
                    style={{ flex: 1, minWidth: 0, height: 24, fontSize: 11, fontFamily: "var(--mono)" }}
                    value={sendHexVal}
                    onChange={(e) => setSendHexVal(e.target.value)}
                    placeholder="如 DB 24 0A F5 A1 01 00 00 00"
                  />
                )}
              </div>

              <div className="row gap-8" style={{ alignItems: "center" }}>
                <span style={{ color: "var(--t3)", width: 42, flexShrink: 0 }}>延时</span>
                <input
                  type="number"
                  className="proto-input"
                  style={{ width: 64, height: 24, fontSize: 11 }}
                  value={delayMs}
                  min={0}
                  max={10000}
                  onChange={(e) => setDelayMs(Math.max(0, Number(e.target.value) || 0))}
                />
                <span style={{ color: "var(--t3)", fontSize: 10 }}>ms</span>
                {sendKind === "hex" && (
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, color: "var(--t2)", cursor: "pointer" }}>
                    <input type="checkbox" checked={autoCrc} onChange={(e) => setAutoCrc(e.target.checked)} />
                    补校验
                  </label>
                )}
                <span className="spacer" />
                <button
                  type="button"
                  className="btn-primary"
                  style={{ height: 24, fontSize: 11, padding: "0 10px" }}
                  disabled={sendKind === "proto" && !resolvedSendProto}
                  onClick={handleAddRule}
                >
                  + 添加规则
                </button>
              </div>
            </div>
          </div>

          <div className="insp-card" style={{ display: "flex", flexDirection: "column", gap: 6 }}>
            <div className="insp-card-head">
              <Icon cp={IC.protocol} size={11} color="var(--t3)" />
              <span className="insp-card-title">已配置应答 ({rules.filter((r) => parseAutoReply(r)).length})</span>
            </div>
            {rules.filter((r) => parseAutoReply(r)).length === 0 ? (
              <div className="ai-empty" style={{ padding: "18px 8px" }}>
                暂无自动应答规则 —— 开启串口收到匹配帧时自动回包（模拟设备应答非常方便）
              </div>
            ) : (
              rules.map((r) => {
                const spec = parseAutoReply(r);
                if (!spec) return null;
                const { whenText, thenText } = describeAutoReply(spec, protocols);
                return (
                  <div
                    key={r.id}
                    style={{
                      display: "flex",
                      alignItems: "center",
                      gap: 8,
                      padding: "6px 8px",
                      borderRadius: 6,
                      background: r.enabled ? "var(--bg-blue)" : "var(--bg-panel-2)",
                      border: `1px solid ${r.enabled ? "#bfdbfe" : "var(--line-3)"}`,
                    }}
                  >
                    <input
                      type="checkbox"
                      checked={r.enabled}
                      onChange={() => toggleRule(r.id)}
                      title="启用 / 暂停该条自动应答"
                    />
                    <div style={{ flex: 1, minWidth: 0 }}>
                      <div style={{ fontSize: 11, fontWeight: 600, color: "var(--t1)", overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={`${whenText} → ${thenText}`}>
                        {whenText} → {thenText}
                      </div>
                      <div style={{ fontSize: 10, color: "var(--t3)" }}>
                        已触发 {r.hits} 次{r.lastRun && r.lastRun !== "—" ? ` · 最近 ${r.lastRun}` : ""}
                      </div>
                    </div>
                    <button
                      type="button"
                      className="mv-btn"
                      title="删除规则"
                      onClick={() => deleteRule(r.id)}
                    >
                      <Icon cp={IC.trash} size={11} color="var(--red)" />
                    </button>
                  </div>
                );
              })
            )}
          </div>
        </div>
      )}

    </aside>
  );
}