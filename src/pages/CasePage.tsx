import { useEffect, useMemo, useRef, useState } from "react";
import { encodeMessage, formatEnumValue } from "../engine/codec";
import { toHex } from "../engine/bytes";
import { useStore } from "../engine/store";
import type { CasePacketAction, CaseStep } from "../engine/types";
import type { PdlProtocol } from "../engine/pdl";
import { Icon, IC } from "../components/Icon";
import { EmptyState } from "../components/Empty";

/** 数值输入框：允许完整输入负号或清空，不抢光标 */
function NumInput({
  value,
  onCommit,
  placeholder,
  style,
}: {
  value: number;
  onCommit: (n: number) => void;
  placeholder?: string;
  style?: React.CSSProperties;
}) {
  const [draft, setDraft] = useState(String(value));
  const [focused, setFocused] = useState(false);

  useEffect(() => {
    if (!focused) setDraft(String(value));
  }, [value, focused]);

  return (
    <input
      type="text"
      inputMode="decimal"
      className="proto-input"
      style={style}
      placeholder={placeholder}
      value={focused ? draft : String(value)}
      onFocus={() => {
        setFocused(true);
        setDraft(String(value));
      }}
      onChange={(e) => {
        setDraft(e.target.value);
      }}
      onBlur={() => {
        setFocused(false);
        const s = draft.trim();
        const n = s === "" ? 0 : Number(s);
        onCommit(Number.isFinite(n) ? n : 0);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
      }}
    />
  );
}

/** 实时计算某个协议动作在第 round 轮的组包 HEX 与展示 */
function computeActionPreview(proto: PdlProtocol | undefined, action: CasePacketAction, round: number) {
  if (!proto) return { hex: "—", len: 0, valSummary: "" };
  const msg = (action.messageId ? proto.messages.find((m) => m.id === action.messageId) : null) ?? proto.messages[0];
  if (!msg) return { hex: "—", len: 0, valSummary: "" };

  try {
    const vals: Record<string, number | string | boolean> = {};
    for (const f of msg.fields) {
      if (f.type === "crc" || f.offset < 0) continue;
      vals[f.name] = Number(f.value ?? 0);
    }
    for (const r of action.fields ?? []) {
      const fld = msg.fields.find((f) => f.name === r.fieldName);
      if (!fld) continue;
      const base =
        r.customInit !== undefined
          ? r.customInit
          : r.initValue !== undefined && r.initValue !== null
            ? r.initValue
            : Number(fld.value ?? 0);
      const step = r.step ?? 0;
      vals[r.fieldName] = base + step * round;
    }
    const bytes = encodeMessage(proto, msg, vals);
    const valSummary = msg.fields
      .filter((f) => f.type !== "crc" && f.offset >= 0 && action.fields?.some((af) => af.fieldName === f.name && af.step !== 0))
      .map((f) => `${f.name}=${vals[f.name]}`)
      .join(", ");
    return {
      hex: toHex(bytes),
      len: bytes.length,
      valSummary: valSummary || "基准值",
    };
  } catch (e) {
    return { hex: "组包错误: " + (e as Error).message, len: 0, valSummary: "" };
  }
}

export function CasePage() {
  const {
    cases,
    protocols,
    activeCaseId,
    setActiveCase,
    createCase,
    duplicateCase,
    deleteCase,
    updateCase,
    runActiveCase,
    runActiveSuite,
    suites,
    setActiveSuite,
    running,
    liveSteps,
    runs,
    requestStop,
    clearRuns,
    connection,
    updateProtocol,
    openDialog,
    saveOk,
    saveError,
    lastSavedAt,
  } = useStore();

  const [query, setQuery] = useState("");
  const [tagFilter, setTagFilter] = useState("全部");
  const streamEndRef = useRef<HTMLDivElement | null>(null);
  const [collapsedActions, setCollapsedActions] = useState<Record<string, boolean>>({});
  const [streamHidden, setStreamHidden] = useState(false);
  const [editedHere, setEditedHere] = useState(false);
  const prevCaseIdRef = useRef<string | undefined>(undefined);
  const prevCaseObjRef = useRef<typeof cases[number] | undefined>(undefined);

  const active = cases.find((c) => c.id === activeCaseId) ?? cases[0];

  useEffect(() => {
    setStreamHidden(false);
    if (prevCaseIdRef.current !== active?.id) {
      prevCaseIdRef.current = active?.id;
      prevCaseObjRef.current = active;
      setEditedHere(false);
      return;
    }
    if (active && prevCaseObjRef.current && prevCaseObjRef.current !== active) {
      prevCaseObjRef.current = active;
      setEditedHere(true);
    }
  }, [active]);

  useEffect(() => {
    if (running && streamEndRef.current) {
      streamEndRef.current.scrollIntoView({ behavior: "auto" });
    }
  }, [liveSteps.length, running]);

  const handleRunClick = () => {
    setStreamHidden(false);
    if (running) {
      requestStop();
      return;
    }
    void runActiveCase();
  };

  const filtered = useMemo(() => {
    return cases.filter((c) => {
      if (query && !c.name.includes(query)) return false;
      if (tagFilter === "全部") return true;
      return c.tags.includes(tagFilter);
    });
  }, [cases, query, tagFilter]);

  const lastRun = runs.find((r) => r.caseId === active?.id);

  const actions: CasePacketAction[] = useMemo(() => {
    if (active?.actions && active.actions.length > 0) return active.actions;
    if (active?.fieldRules && active.fieldRules.length > 0 && protocols[0]) {
      const p = protocols[0];
      const msg = p.messages[0];
      return [
        {
          id: "act-legacy",
          name: `下发「${p.name}」`,
          protocolId: p.id,
          messageId: msg?.id,
          intervalMs: active.intervalMs ?? 1000,
          enabled: true,
          fields: active.fieldRules.map((r) => ({ fieldName: r.fieldName, initValue: r.initValue, step: r.step })),
        },
      ];
    }
    return [];
  }, [active?.actions, active?.fieldRules, active?.intervalMs, protocols]);

  const saveActions = (newActions: CasePacketAction[]) => {
    if (!active) return;
    updateCase(active.id, { actions: newActions });
  };

  const handleAddAction = (protoId?: string) => {
    if (!protocols.length) {
      void import("../lib/actions").then((m) => m.newProtocol());
      return;
    }
    const targetProto =
      (protoId ? protocols.find((p) => p.id === protoId) : null) ??
      protocols.find((p) => p.id === useStore.getState().activeProtocolId) ??
      protocols[0];
    if (!targetProto) return;
    const targetMsg = targetProto.messages[0];

    const newAct: CasePacketAction = {
      id: `act_${Date.now()}`,
      name: `下发「${targetProto.name}」`,
      protocolId: targetProto.id,
      messageId: targetMsg?.id,
      intervalMs: active.intervalMs ?? 1000,
      enabled: true,
      fields: [],
    };
    saveActions([...actions, newAct]);
  };

  const assertionSteps = useMemo(() => {
    return (active?.steps ?? []).filter((s) => s.kind === "expect" || s.kind === "assert");
  }, [active?.steps]);

  // 收集已选协议的所有非 crc 字段名，供断言下拉选用
  const availableAssertFields = useMemo(() => {
    const names = new Set<string>();
    for (const act of actions) {
      const p = protocols.find((x) => x.id === act.protocolId);
      const m = (act.messageId ? p?.messages.find((x) => x.id === act.messageId) : null) ?? p?.messages[0];
      for (const f of m?.fields ?? []) {
        if (f.type !== "crc" && f.offset >= 0) names.add(f.name);
      }
    }
    return [...names];
  }, [actions, protocols]);

  const handleAddAssertion = () => {
    if (!active) return;
    const newStep: CaseStep = {
      id: `s_assert_${Date.now()}`,
      kind: "assert",
      text: "断言回包",
      fields: [{ label: "hex", value: "01 03 ??" }],
      timeout: "2000ms",
    };
    updateCase(active.id, { steps: [...(active.steps ?? []), newStep] });
  };

  const handleDeleteAssertion = (stepId: string) => {
    if (!active) return;
    updateCase(active.id, { steps: (active.steps ?? []).filter((s) => s.id !== stepId) });
  };

  // 右侧展示的数据源：运行中显示 liveSteps，非运行显示 liveSteps（刚跑完）或持久化 lastRun.items
  const sideItems = streamHidden ? [] : running ? liveSteps : liveSteps.length > 0 ? liveSteps : lastRun?.items ?? [];

  if (!active) {
    return (
      <div className="page">
        <div className="content">
          <EmptyState
            icon={IC.case}
            title="还没有自动化用例"
            desc="用例用于循环下发通信协议、配置每轮字段增量和自动校验回包。"
          >
            <button className="btn-primary" onClick={() => createCase("自动化测试")}>
              <Icon cp={IC.plus} size={11} color="#fff" />
              新建用例
            </button>
          </EmptyState>
        </div>
      </div>
    );
  }

  return (
    <div className="page" style={{ padding: 0 }}>
      <div className="case-layout">
        {/* 左侧：用例列表 */}
        <div className="case-list" style={{ paddingTop: 14 }}>
          <div className="search-box">
            <Icon cp={IC.search} size={12} color="var(--t4)" />
            <input placeholder="搜索自动化用例" value={query} onChange={(e) => setQuery(e.target.value)} />
            <button
              className="add-btn"
              style={{ width: 18, height: 18 }}
              title="新建用例"
              onClick={() => void import("../lib/actions").then((m) => m.newCase())}
            >
              <Icon cp={IC.plus} size={11} color="var(--t2)" />
            </button>
          </div>

          <div className="case-chips">
            {["全部", "冒烟", "专项"].map((t) => (
              <button
                key={t}
                className={tagFilter === t ? "chip active" : "chip"}
                onClick={() => setTagFilter(t)}
                style={{ height: 20, fontSize: 10 }}
              >
                {t}
                {t === "全部" && <span style={{ color: "var(--t4)" }}>{cases.length}</span>}
              </button>
            ))}
            <span className="spacer" />
            {cases.length > 1 && (
              <button
                className="btn sm"
                style={{ height: 20, fontSize: 9, padding: "0 6px" }}
                disabled={running}
                title="批量运行当前所有用例并跳转到报告页"
                onClick={() => {
                  const targetSuite =
                    tagFilter !== "全部"
                      ? suites.find((s) => s.tag === tagFilter)
                      : suites.find((s) => !s.tag) ?? suites[0];
                  if (targetSuite) setActiveSuite(targetSuite.id);
                  void runActiveSuite();
                }}
              >
                批量跑
              </button>
            )}
          </div>

          <div className="case-items">
            {filtered.map((c) => (
              <div
                key={c.id}
                className={`case-card${c.id === activeCaseId ? " active" : ""}`}
                onClick={() => setActiveCase(c.id)}
              >
                <div className="case-card-top">
                  <span className="case-card-name">{c.name}</span>
                  <span className="spacer" />
                  {c.tags[0] && (
                    <span className="tag-mini" style={{ fontSize: 8 }}>
                      {c.tags[0]}
                    </span>
                  )}
                </div>
                <div className="case-card-meta">
                  {(c.actions?.length || (c.fieldRules?.length ? 1 : 0))} 个协议任务 · {c.steps?.length ?? 0} 个断言
                </div>
                <div className={`case-card-status ${c.status === "passed" ? "pass" : c.status === "failed" ? "fail" : "idle"}`}>
                  <Icon
                    cp={c.status === "passed" ? IC.check : c.status === "failed" ? IC.error : IC.history}
                    size={9}
                    color={c.status === "passed" ? "var(--green)" : c.status === "failed" ? "var(--red)" : "var(--t3)"}
                  />
                  <span>{c.statusText || "未运行"}</span>
                </div>
              </div>
            ))}
          </div>
        </div>

        {/* 中间主区：用例编排（去掉重复控制台，空间全留给任务编排） */}
        <div className="case-main" style={{ overflow: "hidden", padding: "0 20px" }}>
          <div className="case-main-top">
            <div className="case-head" style={{ marginBottom: 8 }}>
              <div style={{ flex: 1, minWidth: 0 }}>
                <div className="row gap-8" style={{ alignItems: "center", flexWrap: "wrap" }}>
                  <input
                    type="text"
                    className="proto-input"
                    style={{ fontSize: 15, fontWeight: 600, width: 220, height: 28, background: "transparent", border: "1px solid transparent" }}
                    value={active.name}
                    onChange={(e) => updateCase(active.id, { name: e.target.value })}
                  />
                  <input
                    type="text"
                    className="proto-input"
                    style={{ width: 130, height: 22, fontSize: 10, color: "var(--t2)" }}
                    placeholder="标签，如 冒烟,专项"
                    title="输入标签（逗号分隔），用于筛选和批量套件"
                    value={active.tags.join(", ")}
                    onChange={(e) => {
                      const tags = e.target.value
                        .split(/[,，\s]+/)
                        .map((x) => x.trim())
                        .filter(Boolean);
                      updateCase(active.id, { tags });
                    }}
                  />
                  {!saveOk ? (
                    <span className="tag-mini" style={{ color: "var(--red)" }} title={saveError}>
                      保存失败：{saveError || "未知错误"}
                    </span>
                  ) : editedHere && lastSavedAt ? (
                    <span className="tag-mini" style={{ color: "var(--green)" }} title="改动已自动保存到本地数据库">
                      已自动保存 {lastSavedAt}
                    </span>
                  ) : null}
                </div>
              </div>

              <div className="case-head-actions">
                <button
                  className="btn-primary"
                  style={{
                    height: 32,
                    padding: "0 18px",
                    fontSize: 12,
                    fontWeight: 600,
                    background: running ? "var(--red)" : "var(--green)",
                    borderColor: running ? "var(--red)" : "var(--green)",
                  }}
                  onClick={handleRunClick}
                  title={connection.connected ? "向真实串口下发执行" : "当前未连串口，将用本地模拟模式运行"}
                >
                  <Icon cp={running ? IC.close : IC.play} size={13} color="#fff" />
                  <span>{running ? "停止执行" : connection.connected ? "▶ 运行用例" : "▶ 模拟运行"}</span>
                </button>
              </div>
            </div>

            {/* 全局循环与周期控制栏 */}
            <div style={{ display: "flex", alignItems: "center", flexWrap: "wrap", gap: 12, padding: "8px 14px", background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", borderRadius: 8 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--t2)" }}>
                <span>每轮间隔:</span>
                <NumInput
                  style={{ width: 60 }}
                  value={active.intervalMs ?? 1000}
                  onCommit={(v) => updateCase(active.id, { intervalMs: Math.max(10, Math.round(v) || 1000) })}
                />
                <span>ms</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--t2)" }}>
                <span>循环轮次:</span>
                <NumInput
                  style={{ width: 55 }}
                  value={active.repeat ?? 100}
                  onCommit={(v) => updateCase(active.id, { repeat: Math.max(0, Math.round(v)) })}
                />
                <span style={{ color: "var(--t4)" }}>(0 = 持续)</span>
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--t2)" }} title="超过该时长自动停止（0 = 不限时）">
                <span>限时:</span>
                <NumInput
                  style={{ width: 50 }}
                  value={Math.round((active.maxDurationMs ?? 0) / 1000)}
                  onCommit={(v) => updateCase(active.id, { maxDurationMs: Math.max(0, Math.round(v) * 1000) })}
                />
                <span>秒</span>
              </div>
              <label style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11, color: "var(--t3)", cursor: "pointer", marginLeft: "auto" }}>
                <input
                  type="checkbox"
                  checked={active.stopOnFail !== false}
                  onChange={(e) => updateCase(active.id, { stopOnFail: e.target.checked })}
                />
                <span>断言失败即停</span>
              </label>
            </div>

            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginTop: 4 }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                <Icon cp={IC.protocol} size={14} color="var(--accent)" />
                <span style={{ fontSize: 13, fontWeight: 600, color: "var(--t1)" }}>协议自动化下发任务</span>
                <span className="tag-mini">{actions.length} 个任务</span>
              </div>
              {protocols.length > 0 && (
                <button
                  className="btn-primary"
                  style={{ height: 26, padding: "0 10px", fontSize: 11 }}
                  onClick={() => handleAddAction()}
                >
                  <Icon cp={IC.plus} size={11} color="#fff" />
                  <span>添加协议下发任务</span>
                </button>
              )}
            </div>
          </div>

          <div className="case-main-body">
            {actions.length === 0 && (
              <div style={{ padding: "28px 20px", textAlign: "center", background: "var(--bg-panel-1)", border: "1px dashed var(--line-2)", borderRadius: 8 }}>
                <div style={{ fontSize: 13, fontWeight: 600, color: "var(--t1)", marginBottom: 6 }}>
                  当前用例还没有配置协议下发任务
                </div>
                <div style={{ fontSize: 11, color: "var(--t3)", marginBottom: 14 }}>
                  {protocols.length > 0
                    ? "选择您已添加的通信协议，配置每轮增量后即可直接循环下发。"
                    : "当前工作区还没有通信协议，先去「协议」页新建一条。"}
                </div>
                {protocols.length > 0 ? (
                  <button
                    className="btn-primary"
                    style={{ height: 30, padding: "0 16px", fontSize: 12, margin: "0 auto", display: "inline-flex", alignItems: "center", gap: 6 }}
                    onClick={() => handleAddAction()}
                  >
                    <Icon cp={IC.plus} size={12} color="#fff" />
                    <span>选择我的协议并添加任务</span>
                  </button>
                ) : (
                  <button
                    className="btn-primary"
                    style={{ height: 30, padding: "0 16px", fontSize: 12, margin: "0 auto", display: "inline-flex", alignItems: "center", gap: 6 }}
                    onClick={() => useStore.getState().setView("protocol")}
                  >
                    <Icon cp={IC.protocolDoc} size={12} color="#fff" />
                    <span>去「协议」页新建协议</span>
                  </button>
                )}
              </div>
            )}

            {actions.map((act, actIdx) => {
              const currentProto = protocols.find((p) => p.id === act.protocolId) ?? protocols[0];
              const currentMsg = (act.messageId ? currentProto?.messages.find((m) => m.id === act.messageId) : null) ?? currentProto?.messages[0];
              const prev1 = computeActionPreview(currentProto, act, 0);
              const prev2 = computeActionPreview(currentProto, act, 1);
              const prev3 = computeActionPreview(currentProto, act, 2);
              const isCollapsed = Boolean(collapsedActions[act.id]);
              const stepFieldCount = (act.fields ?? []).filter((f) => f.step !== 0).length;

              return (
                <div key={act.id} className={`action-task-card${act.enabled === false ? " disabled" : ""}${isCollapsed ? " collapsed" : ""}`}>
                  <div className="action-task-head">
                    <button
                      className="btn sm"
                      style={{ height: 20, width: 20, padding: 0, border: "none", background: "transparent", cursor: "pointer", display: "inline-flex", alignItems: "center", justifyContent: "center" }}
                      onClick={() => setCollapsedActions((prev) => ({ ...prev, [act.id]: !prev[act.id] }))}
                      title={isCollapsed ? "展开" : "折叠"}
                    >
                      <Icon cp={isCollapsed ? IC.chevronRight : IC.chevronDown} size={11} color="var(--t2)" />
                    </button>
                    <input
                      type="checkbox"
                      checked={act.enabled !== false}
                      onChange={(e) => {
                        const next = actions.map((a, i) => (i === actIdx ? { ...a, enabled: e.target.checked } : a));
                        saveActions(next);
                      }}
                    />
                    <input
                      type="text"
                      className="proto-input"
                      style={{ width: 160, fontWeight: 600, color: "var(--t1)" }}
                      value={act.name}
                      onChange={(e) => {
                        const next = actions.map((a, i) => (i === actIdx ? { ...a, name: e.target.value } : a));
                        saveActions(next);
                      }}
                    />

                    <span style={{ fontSize: 11, color: "var(--t2)", marginLeft: 4, whiteSpace: "nowrap" }}>协议:</span>
                    <select
                      className="cell-select"
                      style={{ height: 26, fontSize: 11, background: "var(--bg-panel-2)", border: "1px solid var(--accent)", color: "var(--t1)", fontWeight: 600, borderRadius: 4, padding: "0 6px" }}
                      value={currentProto?.id}
                      onChange={(e) => {
                        const selectedProto = protocols.find((p) => p.id === e.target.value);
                        if (!selectedProto) return;
                        const m = selectedProto.messages[0];
                        const next = actions.map((a, i) =>
                          i === actIdx
                            ? {
                                ...a,
                                protocolId: selectedProto.id,
                                messageId: m?.id,
                                fields: [],
                                name: a.name.startsWith("下发") ? `下发「${selectedProto.name}」` : a.name,
                              }
                            : a,
                        );
                        saveActions(next);
                      }}
                    >
                      {protocols.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name}
                        </option>
                      ))}
                    </select>

                    {(currentProto?.messages.length ?? 0) > 1 && (
                      <>
                        <span style={{ fontSize: 11, color: "var(--t2)", whiteSpace: "nowrap" }}>报文:</span>
                        <select
                          className="cell-select"
                          style={{ height: 26, fontSize: 11, background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", color: "var(--t1)", fontWeight: 600, borderRadius: 4, padding: "0 6px" }}
                          value={currentMsg?.id ?? ""}
                          onChange={(e) => {
                            const next = actions.map((a, i) => (i === actIdx ? { ...a, messageId: e.target.value, fields: [] } : a));
                            saveActions(next);
                          }}
                        >
                          {currentProto?.messages.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name}
                            </option>
                          ))}
                        </select>
                      </>
                    )}

                    <span className="tag-mini" style={{ color: stepFieldCount > 0 ? "var(--green)" : "var(--accent)", fontSize: 10 }}>
                      {stepFieldCount} 个递增字段
                    </span>

                    <span className="spacer" />

                    <button
                      className="btn sm"
                      style={{ color: "var(--red)", borderColor: "rgba(239,68,68,0.3)" }}
                      onClick={() => saveActions(actions.filter((_, i) => i !== actIdx))}
                    >
                      <Icon cp={IC.trash} size={11} color="var(--red)" />
                      <span>删除</span>
                    </button>
                  </div>

                  <div className="action-task-body">
                    {(currentMsg?.fields.some((f) => f.hex) ?? false) && (
                      <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 10, color: "var(--t4)" }}>
                        <span>带「固定内容」的字段如需要递增，可一键改为可填数值：</span>
                        <button
                          className="btn sm"
                          style={{ height: 20, fontSize: 9, padding: "0 6px", color: "var(--accent)" }}
                          onClick={() => {
                            const protoId = currentProto?.id;
                            if (!protoId) return;
                            const target = useStore.getState().protocols.find((p) => p.id === protoId);
                            if (!target) return;
                            const messages = target.messages.map((m) => ({
                              ...m,
                              fields: m.fields.map((f) => (f.hex ? { ...f, hex: undefined, type: f.type === "bytes" ? "uint" : f.type } : f)),
                            }));
                            updateProtocol(protoId, { messages });
                          }}
                        >
                          全部改为可填
                        </button>
                      </div>
                    )}

                    <div className="proto-field-table-wrap">
                      <table className="proto-field-table">
                        <thead>
                          <tr>
                            <th style={{ width: "26%" }}>协议字段</th>
                            <th style={{ width: "22%" }}>初始基准值</th>
                            <th style={{ width: "24%" }}>每轮变化 (加多少)</th>
                            <th style={{ width: "28%" }}>推演 (第1轮 → 第2轮 → 第3轮)</th>
                          </tr>
                        </thead>
                        <tbody>
                          {currentMsg?.fields
                            .filter((f) => f.type !== "crc" && f.offset >= 0)
                            .map((fld) => {
                              const isFixed = Boolean(fld.hex);
                              const isAuto = Boolean(fld.auto || fld.valueExpr);
                              const rule = (act.fields ?? []).find((r) => r.fieldName === fld.name);
                              const protoDefault = Number(fld.value ?? 0);
                              const initVal = rule?.customInit !== undefined ? rule.customInit : protoDefault;
                              const isCustom = rule?.customInit !== undefined && rule.customInit !== protoDefault;
                              const stepVal = rule?.step ?? 0;

                              const updateFieldInit = (newInit: number) => {
                                const rest = (act.fields ?? []).filter((r) => r.fieldName !== fld.name);
                                if (newInit !== protoDefault || stepVal !== 0) {
                                  rest.push({
                                    fieldName: fld.name,
                                    customInit: newInit === protoDefault ? undefined : newInit,
                                    initValue: newInit,
                                    step: stepVal,
                                  });
                                }
                                saveActions(actions.map((a, i) => (i === actIdx ? { ...a, fields: rest } : a)));
                              };

                              const updateFieldStep = (newStep: number) => {
                                const rest = (act.fields ?? []).filter((r) => r.fieldName !== fld.name);
                                if (newStep !== 0 || isCustom) {
                                  rest.push({
                                    fieldName: fld.name,
                                    customInit: rule?.customInit,
                                    initValue: initVal,
                                    step: newStep,
                                  });
                                }
                                saveActions(actions.map((a, i) => (i === actIdx ? { ...a, fields: rest } : a)));
                              };

                              const resetToProtoDefault = () => {
                                const rest = (act.fields ?? []).filter((r) => r.fieldName !== fld.name);
                                if (stepVal !== 0) rest.push({ fieldName: fld.name, step: stepVal });
                                saveActions(actions.map((a, i) => (i === actIdx ? { ...a, fields: rest } : a)));
                              };

                              return (
                                <tr key={fld.id}>
                                  <td>
                                    <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                      <span style={{ fontWeight: 600, color: "var(--t1)" }}>{fld.name}</span>
                                      <span style={{ fontSize: 9, color: "var(--t4)" }}>
                                        ({fld.size}B {fld.type}{fld.unit ? ` · ${fld.unit}` : ""})
                                      </span>
                                    </div>
                                    {fld.desc && <div style={{ fontSize: 9, color: "var(--t4)" }}>{fld.desc}</div>}
                                  </td>
                                  <td>
                                    {isFixed ? (
                                      <span style={{ fontSize: 11, fontFamily: "var(--font-mono, monospace)", color: "var(--t2)" }}>{fld.hex}</span>
                                    ) : isAuto ? (
                                      <span style={{ fontSize: 10, color: "var(--t3)" }}>
                                        {fld.auto ? "整帧长度 (自动)" : fld.valueExpr}
                                      </span>
                                    ) : fld.enumMap && Object.keys(fld.enumMap).length > 0 ? (
                                      (() => {
                                        const enumEntries = Object.entries(fld.enumMap)
                                          .map(([k, v]) => [Number(k), v] as const)
                                          .filter(([k]) => Number.isFinite(k))
                                          .sort((a, b) => a[0] - b[0]);
                                        return fld.enumMulti ? (
                                          <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
                                            <div className="enum-chip-group">
                                              {enumEntries.map(([k, label]) => {
                                                const checked = k === 0 ? initVal === 0 : (initVal & k) === k;
                                                return (
                                                  <button
                                                    key={k}
                                                    type="button"
                                                    className={checked ? "enum-chip checked" : "enum-chip"}
                                                    onClick={() => updateFieldInit(k === 0 ? 0 : checked ? initVal & ~k : initVal | k)}
                                                  >
                                                    <span>{checked ? "☑" : "☐"}</span>
                                                    <span>{k} {label}</span>
                                                  </button>
                                                );
                                              })}
                                            </div>
                                            <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 10, color: "var(--accent)" }}>
                                              <span>{formatEnumValue(initVal, fld.enumMap, true, fld.size, fld.valueFormat ?? "hex")}</span>
                                              {isCustom && (
                                                <button
                                                  type="button"
                                                  className="btn sm"
                                                  style={{ height: 18, fontSize: 9, padding: "0 4px", color: "var(--accent)" }}
                                                  onClick={resetToProtoDefault}
                                                  title="恢复为协议默认值"
                                                >
                                                  重置
                                                </button>
                                              )}
                                            </div>
                                          </div>
                                        ) : (
                                          <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                                            <select
                                              className="proto-input"
                                              style={{ width: 130, borderColor: isCustom ? "var(--accent)" : "var(--line-2)" }}
                                              value={String(initVal)}
                                              onChange={(e) => updateFieldInit(Number(e.target.value))}
                                            >
                                              {!enumEntries.some(([k]) => k === initVal) && (
                                                <option value={String(initVal)}>{initVal} (当前值)</option>
                                              )}
                                              {enumEntries.map(([k, label]) => (
                                                <option key={k} value={String(k)}>
                                                  {fld.valueFormat === "dec"
                                                    ? `${k} ${label}`
                                                    : `${k.toString(16).padStart(2, "0").toUpperCase()} ${label}`}
                                                </option>
                                              ))}
                                            </select>
                                            {isCustom && (
                                              <button
                                                type="button"
                                                className="btn sm"
                                                style={{ height: 20, fontSize: 9, padding: "0 4px", color: "var(--accent)" }}
                                                onClick={resetToProtoDefault}
                                                title="恢复为协议默认值"
                                              >
                                                重置
                                              </button>
                                            )}
                                          </div>
                                        );
                                      })()
                                    ) : (
                                      <div style={{ display: "flex", alignItems: "center", gap: 4 }}>
                                        <NumInput
                                          style={{ width: 76, borderColor: isCustom ? "var(--accent)" : "var(--line-2)" }}
                                          value={initVal}
                                          onCommit={updateFieldInit}
                                        />
                                        {isCustom && (
                                          <button
                                            className="btn sm"
                                            style={{ height: 20, fontSize: 9, padding: "0 4px", color: "var(--accent)" }}
                                            onClick={resetToProtoDefault}
                                            title="恢复为协议默认值"
                                          >
                                            重置
                                          </button>
                                        )}
                                      </div>
                                    )}
                                  </td>
                                  <td>
                                    {isFixed || isAuto ? (
                                      <span style={{ fontSize: 10, color: "var(--t4)" }}>固定 / 自动</span>
                                    ) : (
                                      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                                        <NumInput
                                          style={{ width: 70 }}
                                          placeholder="0"
                                          value={stepVal}
                                          onCommit={updateFieldStep}
                                        />
                                        {stepVal !== 0 && (
                                          <span style={{ fontSize: 10, color: stepVal > 0 ? "var(--green)" : "var(--amber)", fontWeight: 600 }}>
                                            {stepVal > 0 ? `+${stepVal}/轮` : `${stepVal}/轮`}
                                          </span>
                                        )}
                                      </div>
                                    )}
                                  </td>
                                  <td style={{ fontSize: 11, fontFamily: "var(--font-mono, monospace)" }}>
                                    {isFixed ? (
                                      <span style={{ color: "var(--t3)" }}>{fld.hex}</span>
                                    ) : isAuto ? (
                                      <span style={{ color: "var(--t3)" }}>自动推导</span>
                                    ) : (
                                      <>
                                        <span style={{ color: "var(--t1)" }}>{initVal}</span>
                                        <span style={{ margin: "0 4px", color: "var(--t4)" }}>→</span>
                                        <span style={{ color: "var(--accent)" }}>{initVal + stepVal}</span>
                                        <span style={{ margin: "0 4px", color: "var(--t4)" }}>→</span>
                                        <span style={{ color: "var(--accent)" }}>{initVal + stepVal * 2}</span>
                                      </>
                                    )}
                                  </td>
                                </tr>
                              );
                            })}
                        </tbody>
                      </table>
                    </div>

                    <div className="hex-preview-box">
                      <div style={{ display: "flex", alignItems: "center", gap: 6, fontWeight: 600, color: "var(--t2)" }}>
                        <Icon cp={IC.terminal} size={11} color="var(--accent)" />
                        <span>「{currentProto?.name}」组包预览（每轮间隔 {active.intervalMs ?? 1000}ms）：</span>
                      </div>
                      <div className="hex-preview-line">
                        <span style={{ width: 52 }}>第 1 轮:</span>
                        <span className="hex-code">{prev1.hex}</span>
                        <span style={{ marginLeft: "auto", fontSize: 9, color: "var(--t4)" }}>{prev1.valSummary}</span>
                      </div>
                      <div className="hex-preview-line">
                        <span style={{ width: 52 }}>第 2 轮:</span>
                        <span className="hex-code">{prev2.hex}</span>
                        <span style={{ marginLeft: "auto", fontSize: 9, color: "var(--t4)" }}>{prev2.valSummary}</span>
                      </div>
                      <div className="hex-preview-line">
                        <span style={{ width: 52 }}>第 3 轮:</span>
                        <span className="hex-code">{prev3.hex}</span>
                        <span style={{ marginLeft: "auto", fontSize: 9, color: "var(--t4)" }}>{prev3.valSummary}</span>
                      </div>
                    </div>
                  </div>
                </div>
              );
            })}

            <button className="action-add-btn" onClick={() => handleAddAction()}>
              <Icon cp={IC.plus} size={13} color="var(--accent)" />
              <span>+ 添加协议下发任务</span>
            </button>

            {/* 响应断言与验证面板（支持 HEX通配 / 文本包含 / 正则 / 字段值比较） */}
            <div style={{ marginTop: 8, marginBottom: 10 }}>
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 8 }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <Icon cp={IC.check} size={14} color="var(--green)" />
                  <span style={{ fontSize: 13, fontWeight: 600, color: "var(--t1)" }}>响应断言与验证（可选，自动校验回包）</span>
                </div>
                <button className="btn sm" onClick={handleAddAssertion}>
                  <Icon cp={IC.plus} size={10} color="var(--t2)" />
                  <span>+ 添加断言</span>
                </button>
              </div>

              {assertionSteps.length === 0 ? (
                <div style={{ padding: "10px 14px", background: "var(--bg-panel-2)", border: "1px dashed var(--line-3)", borderRadius: 6, fontSize: 11, color: "var(--t4)" }}>
                  未配置断言，仅记录发送结果。点击「+ 添加断言」可校验 HEX 回包通配、文本包含或字段数值。
                </div>
              ) : (
                assertionSteps.map((step, sIdx) => {
                  const f0 = step.fields?.[0];
                  const mode = f0?.label || "hex";
                  const isKnownMode = mode === "hex" || mode === "contains" || mode === "regex";
                  return (
                    <div key={step.id} style={{ display: "flex", alignItems: "center", gap: 8, padding: "8px 12px", background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", borderRadius: 6, marginBottom: 6 }}>
                      <span style={{ fontSize: 11, color: "var(--t3)", width: 18 }}>{sIdx + 1}.</span>
                      <select
                        className="cell-select"
                        style={{ height: 24, fontSize: 11, width: 120, background: "var(--bg-main)", border: "1px solid var(--line-2)", borderRadius: 4, padding: "0 4px" }}
                        value={mode}
                        onChange={(e) => {
                          const nextMode = e.target.value;
                          const defVal =
                            nextMode === "hex"
                              ? "01 03 ??"
                              : nextMode === "contains"
                                ? "OK"
                                : nextMode === "regex"
                                  ? "OK|PASS"
                                  : "equals 0";
                          const nextSteps = (active.steps ?? []).map((s) =>
                            s.id === step.id ? { ...s, fields: [{ label: nextMode, value: f0?.value || defVal }] } : s,
                          );
                          updateCase(active.id, { steps: nextSteps });
                        }}
                      >
                        <option value="hex">HEX 通配</option>
                        <option value="contains">文本包含</option>
                        <option value="regex">正则匹配</option>
                        {availableAssertFields.map((fn) => (
                          <option key={fn} value={fn}>
                            字段：{fn}
                          </option>
                        ))}
                        {!isKnownMode && !availableAssertFields.includes(mode) && (
                          <option value={mode}>字段：{mode}</option>
                        )}
                      </select>
                      <input
                        type="text"
                        className="proto-input"
                        style={{ flex: 1 }}
                        placeholder={
                          mode === "hex"
                            ? "如 01 03 ?? ??（?? 匹配任意字节）"
                            : mode === "contains"
                              ? "如 OK"
                              : mode === "regex"
                                ? "如 TEMP=\\d+"
                                : "如 equals 3000 / range 10..50 / > 0"
                        }
                        value={f0?.value ?? ""}
                        onChange={(e) => {
                          const nextSteps = (active.steps ?? []).map((s) =>
                            s.id === step.id ? { ...s, fields: [{ label: mode, value: e.target.value }] } : s,
                          );
                          updateCase(active.id, { steps: nextSteps });
                        }}
                      />
                      <span style={{ fontSize: 11, color: "var(--t3)" }}>超时:</span>
                      <input
                        type="text"
                        className="proto-input"
                        style={{ width: 65 }}
                        value={step.timeout ?? "2000ms"}
                        onChange={(e) => {
                          const nextSteps = (active.steps ?? []).map((s) =>
                            s.id === step.id ? { ...s, timeout: e.target.value } : s,
                          );
                          updateCase(active.id, { steps: nextSteps });
                        }}
                      />
                      <button
                        className="icon-btn"
                        onClick={() => handleDeleteAssertion(step.id)}
                        title="删除断言"
                      >
                        <Icon cp={IC.trash} size={11} color="var(--red)" />
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div style={{ display: "flex", alignItems: "center", gap: 12, marginTop: 14, paddingTop: 12, borderTop: "1px solid var(--line-3)" }}>
              <span style={{ fontSize: 11, color: "var(--t3)" }}>
                {actions.length} 个下发任务 · {assertionSteps.length} 个断言
              </span>
              <span className="spacer" />
              <button className="btn sm" onClick={() => duplicateCase(active.id)}>
                <Icon cp={IC.copy} size={11} color="var(--t2)" />
                <span>复制用例</span>
              </button>
              <button
                className="btn sm"
                style={{ color: "var(--red)" }}
                onClick={() =>
                  openDialog({
                    kind: "confirm",
                    title: "删除用例",
                    desc: `确定删除用例「${active.name}」？`,
                    danger: true,
                    okText: "删除",
                    onOk: () => deleteCase(active.id),
                  })
                }
              >
                <Icon cp={IC.trash} size={11} color="var(--red)" />
                <span>删除用例</span>
              </button>
            </div>
          </div>
        </div>

        {/* 右侧：统一的执行实时流水与结果明细 */}
        <div className="case-side" style={{ width: 350, display: "flex", flexDirection: "column" }}>
          <div style={{ padding: "10px 12px", borderBottom: "1px solid var(--line-2)", display: "flex", alignItems: "center", gap: 6 }}>
            <span style={{ fontSize: 12, fontWeight: 600, color: "var(--t1)" }}>执行流水</span>
            <span className={connection.connected ? "pill green" : "pill amber"} style={{ fontSize: 9 }}>
              {connection.connected ? connection.port : "本地模拟"}
            </span>
            <span className="spacer" />
            {!running && (sideItems.length > 0 || lastRun) && (
              <button
                className="btn sm"
                style={{ height: 20, fontSize: 10 }}
                onClick={() => {
                  useStore.setState({ liveSteps: [] });
                  setStreamHidden(true);
                  clearRuns();
                }}
              >
                清空流水
              </button>
            )}
          </div>

          <div style={{ flex: 1, overflowY: "auto", padding: 12 }}>
            {running && (
              <div style={{ display: "flex", alignItems: "center", gap: 8, marginBottom: 10, padding: "8px 10px", background: "rgba(88, 166, 255, 0.1)", borderRadius: 6, border: "1px solid rgba(88, 166, 255, 0.3)" }}>
                <span className="dot on" style={{ background: "var(--green)", width: 8, height: 8 }} />
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--t1)" }}>正在执行中…</span>
                <span className="tag-mini" style={{ marginLeft: "auto" }}>已执行 {liveSteps.length} 步</span>
              </div>
            )}

            {!running && lastRun && !streamHidden && (
              <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 10, padding: "8px 10px", background: lastRun.status === "pass" ? "rgba(34, 197, 94, 0.1)" : "rgba(239, 68, 68, 0.1)", borderRadius: 6, border: `1px solid ${lastRun.status === "pass" ? "rgba(34, 197, 94, 0.3)" : "rgba(239, 68, 68, 0.3)"}` }}>
                <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
                  <Icon
                    cp={lastRun.status === "pass" ? IC.check : IC.error}
                    size={14}
                    color={lastRun.status === "pass" ? "var(--green)" : "var(--red)"}
                  />
                  <span style={{ fontSize: 12, fontWeight: 600, color: lastRun.status === "pass" ? "var(--green)" : "var(--red)" }}>
                    {lastRun.status === "pass" ? "执行通过" : "执行失败"}
                  </span>
                </div>
                <span style={{ fontSize: 10, color: "var(--t3)" }}>
                  {lastRun.durationMs}ms · {lastRun.items.length} 步
                </span>
              </div>
            )}

            {sideItems.length > 0 ? (
              <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
                {sideItems.map((it, i) => (
                  <div key={`${it.stepId}-${i}`} className={`apifox-step-card ${it.status}`}>
                    <div className="apifox-step-head">
                      <span style={{ color: it.status === "pass" ? "var(--green)" : "var(--red)", fontSize: 12 }}>
                        {it.status === "pass" ? "✓" : "✗"}
                      </span>
                      <span style={{ color: "var(--t1)", fontWeight: 600 }}>{it.text}</span>
                      <span style={{ marginLeft: "auto", fontSize: 9, color: "var(--t4)" }}>{it.startedAt}</span>
                    </div>
                    <div className="apifox-step-detail">
                      {it.frameHex && <div style={{ color: "var(--accent)" }}>HEX: {it.frameHex}</div>}
                      {it.expected && <div>参数: {it.expected}</div>}
                      {it.actual && <div>结果: {it.actual}</div>}
                      {it.error && <div style={{ color: "var(--red)" }}>错误: {it.error}</div>}
                    </div>
                  </div>
                ))}
                <div ref={streamEndRef} />
              </div>
            ) : (
              <div style={{ height: "100%", display: "flex", flexDirection: "column", alignItems: "center", justifyContent: "center", color: "var(--t4)", fontSize: 11, textAlign: "center", gap: 8 }}>
                <Icon cp={IC.history} size={28} color="var(--line-2)" />
                <span>点击「{connection.connected ? "运行用例" : "模拟运行"}」</span>
                <span>此处会实时滚动显示下发 HEX、字段值与断言结果</span>
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
