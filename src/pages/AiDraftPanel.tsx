import { useEffect, useMemo, useState } from "react";
import { useStore } from "../engine/store";
import { Icon, IC } from "../components/Icon";
import {
  localDraft,
  remoteDraft,
  loadAiConfig,
  saveAiConfig,
  testAiConfig,
  listAiModels,
  resolveChatUrl,
  draftToProtocol,
  previewBytes,
  localGenerateCaseDraft,
  remoteGenerateCaseDraft,
  localGenerateProductDraft,
  remoteGenerateProductDraft,
  type AiConfig,
  type DraftResult,
  type GeneratedCaseDraft,
  type GeneratedProductDraft,
} from "../engine/ai";
import { toHex } from "../engine/bytes";

type AiMode = "protocol" | "case" | "product";

const DEMO_DOC = `3.2 帧格式（起升PLC 控制协议 v3）

| offset | 字段名      | 类型     | 长度 | 说明                 |
| 0      | addr        | uint8    | 1    | 从站地址 1~247       |
| 1      | func        | uint8    | 1    | 功能码 03 读 / 06 写 |
| 2      | byte_count  | uint8    | 1    | 数据字节数           |
| 3      | position    | uint16   | 2    | 当前位置 mm          |
| 5      | in_position | uint8    | 1    | 在位标志位段         |
| 6      | target_point| uint16   | 2    | 目标点位             |
| 8      | speed_rpm   | int16    | 2    | 转速 有符号补码      |
| 10     | err_code    | uint8    | 1    | 故障码               |
| 11     | reserved    | uint8    | 2    | 保留字段             |
| 13     | crc16       | uint16   | 2    | CRC16/MODBUS 低字节先 |

样例帧：01 03 02 0B B8 01 00 03 FF 88 00 00 7B 88`;

const DEMO_CASE_PROMPT = `每秒发送心跳，并且车辆得分每秒+1，车辆行走距离每秒+10米，持续循环运行`;

const DEMO_PRODUCT_PROMPT = `四轮差速智能物流小车，支持心跳通信、行车得分与里程上报、速度控制`;

export function AiDraftPanel() {
  const {
    aiOpen,
    toggleAi,
    applyDraft,
    protocols,
    products,
    activeProductId,
    createCase,
    updateCase,
    setView,
    setActiveCase,
    createProduct,
    createProtocol,
    updateProtocol,
  } = useStore();
  const activeProduct = products.find((p) => p.id === activeProductId) ?? products[0];
  const aiOpts = { defaultHeader: activeProduct?.defaultHeader, defaultChecksum: activeProduct?.defaultChecksum };

  const [mode, setMode] = useState<AiMode>("case");

  // Esc 关闭面板（仅在面板打开时响应，避免在其它界面按 Esc 意外弹出）
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && useStore.getState().aiOpen) {
        e.stopPropagation();
        useStore.getState().toggleAi();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  const [doc, setDoc] = useState(DEMO_DOC);
  const [casePrompt, setCasePrompt] = useState(DEMO_CASE_PROMPT);
  const [productPrompt, setProductPrompt] = useState(DEMO_PRODUCT_PROMPT);

  // 产物草稿
  const [draft, setDraft] = useState<DraftResult | null>(null);
  const [caseDraft, setCaseDraft] = useState<GeneratedCaseDraft | null>(null);
  const [productDraft, setProductDraft] = useState<GeneratedProductDraft | null>(null);

  const [busy, setBusy] = useState(false);
  /** 远程生成时的即时提示：点下去立刻有反馈，别像卡死 */
  const [progress, setProgress] = useState<string | null>(null);
  /** 远程请求已等待秒数：让「没反应」变成「正在跑」 */
  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!progress) {
      setElapsed(0);
      return;
    }
    const t0 = Date.now();
    const id = setInterval(() => setElapsed(Math.round((Date.now() - t0) / 1000)), 500);
    return () => clearInterval(id);
  }, [progress]);
  const [err, setErr] = useState("");
  const [cfg, setCfg] = useState<AiConfig>(() => loadAiConfig());
  const [showCfg, setShowCfg] = useState(false);
  const [testMsg, setTestMsg] = useState<{ ok: boolean; message: string } | null>(null);
  const [testing, setTesting] = useState(false);
  const [modelList, setModelList] = useState<string[]>([]);
  const [loadingModels, setLoadingModels] = useState(false);
  const [name, setName] = useState("AI 通信协议");
  const [draftMsgIdx, setDraftMsgIdx] = useState(0);

  /** 扁平化展示草稿里的所有协议 / 报文，避免多协议/多指令时只能看到第一条 */
  const draftEntries = useMemo(() => {
    if (!draft) return [];
    const list: { key: string; label: string; proto: typeof draft.protocol; msg: typeof draft.protocol.messages[0] }[] = [];
    const ps = draft.protocols?.length ? draft.protocols : [draft.protocol];
    ps.forEach((p, pi) => {
      p.messages.forEach((m, mi) => {
        list.push({
          key: `${pi}-${mi}`,
          label: ps.length > 1 ? `${p.name}·${m.name}` : m.name,
          proto: p,
          msg: m,
        });
      });
    });
    return list;
  }, [draft]);

  const activeDraftEntry = draftEntries[Math.min(draftMsgIdx, Math.max(0, draftEntries.length - 1))];

  const preview = useMemo(() => {
    if (!activeDraftEntry) return draft ? previewBytes(draft) : "—";
    try {
      return previewBytes({ ...draft!, protocol: { ...activeDraftEntry.proto, messages: [activeDraftEntry.msg] } });
    } catch {
      return "—";
    }
  }, [draft, activeDraftEntry]);

  // 打开面板时若在用例模式且无草稿，自动跑一次示例
  useEffect(() => {
    if (!aiOpen) return;
    if (mode === "case" && !caseDraft) {
      setCaseDraft(localGenerateCaseDraft(casePrompt, protocols));
    }
  }, [aiOpen, mode]);

  if (!aiOpen) return null;

  /* ---------- 1. 协议生成 ---------- */
  const runProtocolLocal = () => {
    setErr("");
    setBusy(true);
    setDraftMsgIdx(0);
    try {
      setDraft(localDraft(doc, aiOpts));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const runProtocolRemote = async () => {
    setErr("");
    setDraftMsgIdx(0);
    if (!cfg.apiKey.trim()) {
      setShowCfg(true);
      try {
        const fallback = localDraft(doc, aiOpts);
        setDraft(fallback);
        setErr("未配置 DeepSeek API Key，请在上方设置中填写 Key；已先用本地规则为您智能解析");
      } catch {
        setErr("未配置 DeepSeek API Key：请在上方设置中填写，或点击「本地抽取（无需Key）」");
      }
      return;
    }
    setProgress(`正在请求 ${resolveChatUrl(cfg.baseUrl)} …（最多 60 秒，失败会自动回退本地抽取）`);
    setBusy(true);
    try {
      saveAiConfig(cfg);
      const remote = await remoteDraft(doc, cfg, aiOpts);
      let chosen = remote;
      try {
        const local = localDraft(doc, aiOpts);
        const remoteCount = (remote.protocols?.length ?? 1) * (remote.protocol.messages.length || 1);
        const localCount = (local.protocols?.length ?? 1) * (local.protocol.messages.length || 1);
        const localBetter =
          (!remote.roundTripOk && local.roundTripOk) ||
          (remoteCount === 1 && localCount > 1);
        if (localBetter) {
          chosen = local;
          setErr("模型仅返回单条通用帧，已改用本地规则按指令拆成多条报文");
        }
      } catch {
        /* 本地失败就用远程结果 */
      }
      setDraft(chosen);
    } catch (e) {
      setErr(`DeepSeek 调用失败：${(e as Error).message}，已自动回退本地规则抽取`);
      try {
        setDraft(localDraft(doc, aiOpts));
      } catch {
        /* noop */
      }
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const applyProtocol = (splitAsSeparate = false) => {
    if (!draft) return;
    if (splitAsSeparate && draftEntries.length > 1) {
      for (const entry of draftEntries) {
        applyDraft({
          ...entry.proto,
          productId: activeProductId,
          id: `${entry.proto.id}-${Math.random().toString(16).slice(2, 6)}`,
          name: entry.msg.name || entry.proto.name,
          messages: [{ ...entry.msg }],
        });
      }
    } else {
      const list = draft.protocols?.length
        ? draft.protocols
        : [draftToProtocol(draft, activeProductId, name.trim() || "AI 协议")];
      for (const p of list) {
        applyDraft({ ...p, productId: activeProductId, id: `${p.id}-${Math.random().toString(16).slice(2, 6)}` });
      }
    }
    setDraft(null);
    if (useStore.getState().aiOpen) toggleAi();
    setView("protocol");
  };
  const runCaseLocal = () => {
    setErr("");
    setBusy(true);
    try {
      setCaseDraft(localGenerateCaseDraft(casePrompt, protocols));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const runCaseRemote = async () => {
    setErr("");
    setProgress(`正在请求 ${resolveChatUrl(cfg.baseUrl)} …（最多 60 秒，失败会自动回退本地规则）`);
    if (!cfg.apiKey.trim()) {
      setErr("未配置 DeepSeek API Key，已为您使用本地离线规则引擎生成");
      runCaseLocal();
      return;
    }
    setBusy(true);
    try {
      saveAiConfig(cfg);
      const res = await remoteGenerateCaseDraft(casePrompt, protocols, cfg);
      setCaseDraft(res);
    } catch (e) {
      setErr(`DeepSeek 调用失败：${(e as Error).message}，已回退本地引擎推演`);
      runCaseLocal();
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const applyTestCase = () => {
    if (!caseDraft) return;
    const caseName = caseDraft.name || "AI 编排自动化用例";
    createCase(caseName);
    const createdId = useStore.getState().activeCaseId;
    if (createdId) {
      updateCase(createdId, {
        intervalMs: caseDraft.intervalMs,
        repeat: caseDraft.repeat,
        actions: caseDraft.actions.map((act, i) => ({
          id: `act_${Date.now()}_${i}`,
          name: `下发「${act.protocolName}」`,
          protocolId: act.protocolId,
          intervalMs: act.intervalMs,
          enabled: true,
          fields: act.fields.map((f) => ({
            fieldName: f.fieldName,
            step: f.step,
            customInit: f.customInit,
          })),
        })),
      });
      setActiveCase(createdId);
    }
    setCaseDraft(null);
    toggleAi();
    setView("case");
  };

  /* ---------- 3. 产品全套方案生成 ---------- */
  const runProductLocal = () => {
    setErr("");
    setBusy(true);
    try {
      setProductDraft(localGenerateProductDraft(productPrompt));
    } catch (e) {
      setErr((e as Error).message);
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const runProductRemote = async () => {
    setErr("");
    setProgress(`正在请求 ${resolveChatUrl(cfg.baseUrl)} …（最多 60 秒，失败会自动回退本地规则）`);
    if (!cfg.apiKey.trim()) {
      setErr("未配置 DeepSeek API Key，已为您使用本地离线方案架构引擎");
      runProductLocal();
      return;
    }
    setBusy(true);
    try {
      saveAiConfig(cfg);
      const res = await remoteGenerateProductDraft(productPrompt, cfg);
      setProductDraft(res);
    } catch (e) {
      setErr(`DeepSeek 调用失败：${(e as Error).message}，已回退本地生成`);
      runProductLocal();
    } finally {
      setProgress(null);
      setBusy(false);
    }
  };

  const applyProduct = () => {
    if (!productDraft) return;
    // 1. 创建工作区
    createProduct(productDraft.productName);
    const newProdId = useStore.getState().activeProductId;
    if (!newProdId) return;

    // 2. 为工作区创建协议
    const createdProtoIds: string[] = [];
    productDraft.protocols.forEach((proto) => {
      createProtocol(proto.name);
      const currId = useStore.getState().activeProtocolId;
      const curr = useStore.getState().protocols.find((p) => p.id === currId);
      if (curr) {
        createdProtoIds.push(curr.id);
        updateProtocol(curr.id, {
          checksum: { ...curr.checksum, algorithm: proto.checksumAlg },
          messages: [{ id: "m1", name: "默认数据包", fields: proto.fields }],
          sampleFrame: proto.sampleFrame,
        });
      }
    });

    // 3. 为工作区创建自动化用例
    createCase(productDraft.caseName);
    const cId = useStore.getState().activeCaseId;
    if (cId) {
      updateCase(cId, {
        intervalMs: 1000,
        repeat: 100,
        actions: productDraft.caseActions.map((ca, idx) => {
          const protoId = createdProtoIds[ca.protocolIndex] ?? createdProtoIds[0] ?? "";
          const targetProto = productDraft.protocols[ca.protocolIndex];
          return {
            id: `act_p_${Date.now()}_${idx}`,
            name: `下发「${targetProto?.name ?? "通信协议"}」`,
            protocolId: protoId,
            intervalMs: ca.intervalMs,
            enabled: true,
            fields: ca.fields,
          };
        }),
      });
      setActiveCase(cId);
    }

    setProductDraft(null);
    toggleAi();
    setView("case");
  };

  const sampleHex = draft ? toHex(draft.sample) : "";

  return (
    <div className="ai-mask" onClick={toggleAi}>
      <div className="ai-panel" onClick={(e) => e.stopPropagation()}>
        {/* 顶栏与模式 Tab */}
        <div className="ai-head">
          <Icon cp={IC.ai} size={15} color="var(--purple)" />
          <span className="ai-title">AI 智能设计中心</span>

          {/* 模式选择 Tab */}
          <div style={{ display: "flex", gap: 4, background: "var(--bg-panel-3)", padding: 3, borderRadius: 6, marginLeft: 12 }}>
            <button
              className={mode === "case" ? "chip active" : "chip"}
              style={{ height: 22, fontSize: 11, background: mode === "case" ? "var(--purple)" : "transparent", color: mode === "case" ? "#fff" : "var(--t2)" }}
              onClick={() => setMode("case")}
            >
              <Icon cp={IC.useCase} size={11} color={mode === "case" ? "#fff" : "var(--t2)"} />
              <span>智能编排自动化用例</span>
            </button>
            <button
              className={mode === "protocol" ? "chip active" : "chip"}
              style={{ height: 22, fontSize: 11, background: mode === "protocol" ? "var(--purple)" : "transparent", color: mode === "protocol" ? "#fff" : "var(--t2)" }}
              onClick={() => setMode("protocol")}
            >
              <Icon cp={IC.protocolDoc} size={11} color={mode === "protocol" ? "#fff" : "var(--t2)"} />
              <span>智能生成通信协议</span>
            </button>
            <button
              className={mode === "product" ? "chip active" : "chip"}
              style={{ height: 22, fontSize: 11, background: mode === "product" ? "var(--purple)" : "transparent", color: mode === "product" ? "#fff" : "var(--t2)" }}
              onClick={() => setMode("product")}
            >
              <Icon cp={IC.product} size={11} color={mode === "product" ? "#fff" : "var(--t2)"} />
              <span>智能架构整套产品</span>
            </button>
          </div>

          <span className="spacer" />
          <button
            type="button"
            className="tag-mini"
            style={{
              cursor: "pointer",
              color: cfg.apiKey.trim() ? "var(--green)" : "var(--amber)",
              borderColor: cfg.apiKey.trim() ? "#86efac" : "#fcd34d",
              background: cfg.apiKey.trim() ? "var(--bg-green)" : "var(--bg-amber)",
              fontWeight: 600,
            }}
            onClick={() => setShowCfg((v) => !v)}
            title="点击展开/收起 DeepSeek API Key 与模型配置"
          >
            {cfg.apiKey.trim() ? "✓ DeepSeek Key 已配" : "⚠ 未填 API Key · 点此配置"}
          </button>
          <span className="tag-mini" style={{ color: "var(--purple)", borderColor: "rgba(168,85,247,0.3)" }}>
            ⚡ DeepSeek 原生兼容
          </span>
          <button className="modal-close" onClick={toggleAi}>
            <Icon cp={IC.close} size={13} color="var(--t3)" />
          </button>
        </div>

        {/* 置顶状态/错误与 DeepSeek 配置浮层，避免小屏被挤到底部看不见 */}
        {progress && (
          <div className="ai-err" style={{ color: "var(--accent)", background: "var(--bg-blue)", borderBottom: "1px solid #bfdbfe", borderTop: "none" }}>
            <Icon cp={IC.history} size={11} color="var(--accent)" />
            <span>{progress} 已等待 {elapsed} 秒</span>
          </div>
        )}

        {err && (
          <div className="ai-err" style={{ borderTop: "none", borderBottom: "1px solid #fecaca" }}>
            <Icon cp={IC.warn} size={11} color="var(--red)" />
            <span>{err}</span>
          </div>
        )}

        {showCfg && (
          <div style={{ padding: "10px 16px", background: "var(--bg-panel-2)", borderBottom: "1px solid var(--line-2)", flex: "none" }}>
            <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: "var(--t1)" }}>DeepSeek / OpenAI 兼容模型设置</span>
              <button className="btn sm" onClick={() => setShowCfg(false)}>收起设置</button>
            </div>
            <div style={{ display: "flex", alignItems: "center", gap: 10, flexWrap: "wrap" }}>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
                <span>Base URL:</span>
                <input
                  className="proto-input"
                  style={{ width: 210 }}
                  value={cfg.baseUrl}
                  onChange={(e) => setCfg({ ...cfg, baseUrl: e.target.value })}
                />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
                <span>API Key:</span>
                <input
                  className="proto-input"
                  type="password"
                  placeholder="sk-..."
                  style={{ width: 190 }}
                  value={cfg.apiKey}
                  onChange={(e) => setCfg({ ...cfg, apiKey: e.target.value })}
                />
              </div>
              <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11 }}>
                <span>Model:</span>
                <input
                  className="proto-input"
                  style={{ width: 115 }}
                  value={cfg.model}
                  onChange={(e) => setCfg({ ...cfg, model: e.target.value })}
                />
                <button
                  className="btn sm"
                  disabled={loadingModels}
                  title="从 Base URL 的 /v1/models 拉取它支持的模型 id"
                  onClick={async () => {
                    setLoadingModels(true);
                    const r = await listAiModels(cfg);
                    setLoadingModels(false);
                    if (r.ok) { setModelList(r.models); setTestMsg({ ok: true, message: r.message }); }
                    else setTestMsg({ ok: false, message: r.message });
                  }}
                >
                  {loadingModels ? "拉取中…" : "拉取模型"}
                </button>
                {modelList.length > 0 && (
                  <select
                    className="cell-select"
                    style={{ height: 24, fontSize: 11, maxWidth: 180 }}
                    value={modelList.includes(cfg.model) ? cfg.model : ""}
                    onChange={(e) => setCfg({ ...cfg, model: e.target.value })}
                  >
                    <option value="">选模型…</option>
                    {modelList.map((m) => (
                      <option key={m} value={m}>{m}</option>
                    ))}
                  </select>
                )}
              </div>
              <button
                className="btn sm"
                disabled={testing}
                onClick={async () => {
                  setTesting(true);
                  setTestMsg(null);
                  const r = await testAiConfig(cfg);
                  setTestMsg(r);
                  setTesting(false);
                  if (r.ok) saveAiConfig(cfg);
                }}
              >
                {testing ? "测试中…" : "测试连通性"}
              </button>
              <button
                className="btn sm"
                onClick={() => {
                  saveAiConfig(cfg);
                  setTestMsg({ ok: true, message: "已保存到本机" });
                }}
              >
                保存配置
              </button>
              <span style={{ fontSize: 10, color: "var(--t4)" }}>→ {resolveChatUrl(cfg.baseUrl)}</span>
              {testMsg && (
                <span style={{ fontSize: 11, color: testMsg.ok ? "var(--green)" : "var(--red)" }}>
                  {testMsg.message}
                </span>
              )}
            </div>
          </div>
        )}

        {/* 主体根据 mode 动态展示 */}
        <div className="ai-body">
          {/* ===================== TAB 1: 自动化用例 ===================== */}
          {mode === "case" && (
            <>
              {/* 左：需求输入 */}
              <div className="ai-col">
                <div className="ai-col-title">
                  ① 输入自动化测试场景
                  <span className="spacer" />
                  <button className="btn sm" onClick={() => setCasePrompt(DEMO_CASE_PROMPT)}>
                    填入心跳与行走示例
                  </button>
                </div>
                <textarea
                  className="ai-textarea"
                  value={casePrompt}
                  onChange={(e) => setCasePrompt(e.target.value)}
                  placeholder="例如：循环发送心跳，并且车辆得分每秒+1，行走距离每秒+10米"
                  spellCheck={false}
                />
                <div className="ai-hint">
                  <strong>核心原则</strong>：自动化中的变量永远是协议里的字段。AI 会自动识别当前产品的所有通信协议，并为字段配置步长（step）与循环下发周期。
                </div>
                <div className="row gap-8">
                  <button className="btn" onClick={runCaseLocal} disabled={busy}>
                    <Icon cp={IC.search} size={11} color="var(--t2)" />
                    本地规则推演（无需Key）
                  </button>
                  <button
                    className="btn"
                    style={{ background: "var(--bg-purple-2)", borderColor: "var(--purple)", color: "var(--purple)", fontWeight: 600 }}
                    onClick={() => void runCaseRemote()}
                    disabled={busy}
                  >
                    <Icon cp={IC.ai} size={11} color="var(--purple)" />
                    {busy ? "生成中…" : "DeepSeek 模型生成"}
                  </button>
                  <button className="btn sm" onClick={() => setShowCfg((v) => !v)}>
                    DeepSeek 设置
                  </button>
                </div>
              </div>

              {/* 中：生成的任务与字段自增列表 */}
              <div className="ai-col">
                <div className="ai-col-title">
                  ② 编排的任务与字段自增步长
                  {caseDraft && <span className="tag-mini">{caseDraft.actions.length} 个协议任务</span>}
                  <span className="spacer" />
                </div>
                <div className="ai-scroll">
                  {!caseDraft ? (
                    <div className="ai-empty">在左侧输入需求后点击生成</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                      <div style={{ padding: "8px 10px", background: "var(--bg-panel-2)", borderRadius: 6, fontSize: 11 }}>
                        <div style={{ fontWeight: 600, color: "var(--t1)" }}>用例名: {caseDraft.name}</div>
                        <div style={{ color: "var(--t3)", marginTop: 2 }}>
                          周期: {caseDraft.intervalMs}ms · 轮次: {caseDraft.repeat} 轮
                        </div>
                      </div>

                      {caseDraft.actions.map((act, i) => (
                        <div key={i} style={{ padding: 10, background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", borderRadius: 6 }}>
                          <div style={{ display: "flex", alignItems: "center", gap: 6, marginBottom: 6 }}>
                            <span className="pill green" style={{ fontSize: 9 }}>任务 {i + 1}</span>
                            <span style={{ fontWeight: 600, color: "var(--t1)", fontSize: 12 }}>{act.protocolName}</span>
                          </div>
                          {act.fields.length === 0 ? (
                            <div style={{ fontSize: 10, color: "var(--t4)" }}>协议固定下发（无动态递增字段）</div>
                          ) : (
                            act.fields.map((f, fi) => (
                              <div key={fi} style={{ display: "flex", alignItems: "center", justifyContent: "space-between", fontSize: 11, padding: "3px 0" }}>
                                <span style={{ color: "var(--t2)" }}>字段「{f.fieldName}」:</span>
                                <span style={{ fontWeight: 600, color: "var(--green)" }}>每秒 +{f.step}</span>
                              </div>
                            ))
                          )}
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* 右：动态推演流水与说明 */}
              <div className="ai-col">
                <div className="ai-col-title">
                  ③ 动态推演预测（秒级发包）
                  <span className="spacer" />
                  {caseDraft && <span className="pill green">就地闭环</span>}
                </div>
                <div className="ai-scroll">
                  {caseDraft ? (
                    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                      <div className="ai-hint" style={{ color: "var(--t2)", background: "var(--bg-panel-2)", padding: 8, borderRadius: 6 }}>
                        💡 {caseDraft.explanation}
                      </div>
                      <div style={{ fontSize: 11, fontWeight: 600, color: "var(--t1)", marginTop: 4 }}>
                        预计发包流水推演：
                      </div>
                      <div style={{ padding: 8, background: "var(--bg-panel-2)", borderRadius: 6, border: "1px dashed var(--line-2)", fontSize: 10, fontFamily: "var(--font-mono, monospace)" }}>
                        <div style={{ color: "var(--t4)", marginBottom: 4 }}>// 第 1 轮发送</div>
                        {caseDraft.actions.map((act, idx) => (
                          <div key={idx} style={{ color: "var(--accent)", marginBottom: 2 }}>
                            [TX] {act.protocolName}: {act.fields.map((f) => `${f.fieldName}=${(f.customInit ?? 0)}`).join(", ") || "心跳数据"}
                          </div>
                        ))}
                        <div style={{ color: "var(--t4)", margin: "6px 0 4px" }}>// 第 2 轮发送 (1秒后)</div>
                        {caseDraft.actions.map((act, idx) => (
                          <div key={idx} style={{ color: "var(--green)", marginBottom: 2 }}>
                            [TX] {act.protocolName}: {act.fields.map((f) => `${f.fieldName}=${(f.customInit ?? 0) + f.step}`).join(", ") || "心跳数据"}
                          </div>
                        ))}
                        <div style={{ color: "var(--t4)", margin: "6px 0 4px" }}>// 第 3 轮发送 (2秒后)</div>
                        {caseDraft.actions.map((act, idx) => (
                          <div key={idx} style={{ color: "var(--green)", marginBottom: 2 }}>
                            [TX] {act.protocolName}: {act.fields.map((f) => `${f.fieldName}=${(f.customInit ?? 0) + f.step * 2}`).join(", ") || "心跳数据"}
                          </div>
                        ))}
                      </div>
                    </div>
                  ) : (
                    <div className="ai-empty">等待生成推演流水</div>
                  )}
                </div>
              </div>
            </>
          )}

          {/* ===================== TAB 2: 通信协议 ===================== */}
          {mode === "protocol" && (
            <>
              {/* 左：协议文档 */}
              <div className="ai-col">
                <div className="ai-col-title">
                  ① 粘贴协议文档 / 表格 / 结构体
                  <span className="spacer" />
                  <button className="btn sm" onClick={() => setDoc(DEMO_DOC)}>
                    填入示例
                  </button>
                </div>
                <textarea className="ai-textarea" value={doc} onChange={(e) => setDoc(e.target.value)} spellCheck={false} />
                <div className="ai-hint">
                  支持字段表格、C 结构体和样例报文。本地规则引擎不联网秒级解析；DeepSeek 可深度推理变长与复杂协议。
                </div>
                <div className="row gap-8">
                  <button className="btn" onClick={runProtocolLocal} disabled={busy}>
                    <Icon cp={IC.search} size={11} color="var(--t2)" />
                    本地抽取（无需Key）
                  </button>
                  <button
                    className="btn"
                    style={{ background: "var(--bg-purple-2)", borderColor: "var(--purple)", color: "var(--purple)", fontWeight: 600 }}
                    onClick={() => void runProtocolRemote()}
                    disabled={busy}
                  >
                    <Icon cp={IC.ai} size={11} color="var(--purple)" />
                    {busy ? "生成中…" : "DeepSeek 模型生成"}
                  </button>
                  <button className="btn sm" onClick={() => setShowCfg((v) => !v)}>
                    DeepSeek 设置
                  </button>
                </div>
              </div>

              {/* 中：提取的字段 */}
              <div className="ai-col">
                <div className="ai-col-title">
                  ② 草稿字段
                  {activeDraftEntry && <span className="tag-mini">{activeDraftEntry.msg.fields.length} 字段</span>}
                  {draftEntries.length > 1 && <span className="pill green">共 {draftEntries.length} 条报文</span>}
                  <span className="spacer" />
                </div>
                {draftEntries.length > 1 && (
                  <div style={{ display: "flex", flexWrap: "wrap", gap: 4, flex: "none" }}>
                    {draftEntries.map((ent, idx) => (
                      <button
                        key={ent.key}
                        type="button"
                        className={idx === Math.min(draftMsgIdx, draftEntries.length - 1) ? "chip active" : "chip"}
                        style={{ height: 22, fontSize: 10 }}
                        onClick={() => setDraftMsgIdx(idx)}
                      >
                        {ent.label} ({ent.msg.fields.length})
                      </button>
                    ))}
                  </div>
                )}
                {(draft?.issues?.length ?? 0) > 0 && (
                  <div style={{ margin: "2px 0 4px", display: "flex", flexDirection: "column", gap: 3 }}>
                    {draft!.issues.map((it, idx) => (
                      <div key={idx} style={{ fontSize: 10, color: it.level === "error" ? "var(--red)" : it.level === "warn" ? "var(--amber, #eab308)" : "var(--green)" }}>
                        {it.level === "error" ? "✗ " : it.level === "warn" ? "! " : "✓ "}{it.text}
                      </div>
                    ))}
                  </div>
                )}
                <div className="ai-scroll">
                  {!draft ? (
                    <div className="ai-empty">还没有草稿 —— 先点左侧抽取按钮</div>
                  ) : (
                    <table className="dt" style={{ background: "transparent" }}>
                      <thead>
                        <tr>
                          <th style={{ width: 38 }}>偏移</th>
                          <th>字段名</th>
                          <th style={{ width: 66 }}>类型</th>
                          <th style={{ width: 38 }}>长度</th>
                          <th>值 / 表达式</th>
                        </tr>
                      </thead>
                      <tbody>
                        {(activeDraftEntry?.msg.fields ?? draft.protocol.messages[0].fields).map((f) => (
                          <tr key={f.id}>
                            <td className="num">{f.offset < 0 ? "—" : f.offset}</td>
                            <td className="name" title={f.desc ?? ""}>{f.name}</td>
                            <td>
                              <span className={f.type === "crc" ? "type-pill crc" : "type-pill"}>{f.type}</span>
                            </td>
                            <td className="num">{f.size}</td>
                            <td className="num" style={{ fontSize: 10, color: "var(--t3)" }}>
                              {f.hex ?? (f.auto ? "自动长度" : f.valueExpr ?? (f.value !== undefined ? `0x${Number(f.value).toString(16).toUpperCase().padStart(2, "0")}` : "0"))}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  )}
                </div>
              </div>

              {/* 右：校验结果 */}
              <div className="ai-col">
                <div className="ai-col-title">
                  ③ 校验验证
                  <span className="spacer" />
                  {draft && (
                    <span
                      className={
                        draft.roundTripOk
                          ? "pill green"
                          : draft.sample.length === 0
                            ? "pill"
                            : "pill red"
                      }
                    >
                      {draft.roundTripOk
                        ? "round-trip 通过"
                        : draft.sample.length === 0
                          ? "组包预览可用（无样例帧）"
                          : "round-trip 未通过"}
                    </span>
                  )}
                </div>
                <div className="ai-scroll">
                  {draft ? (
                    <>
                      <div className="ai-kv">
                        <span>样例帧</span>
                        <span className="preview-hex" style={{ color: "var(--t1)" }}>
                          {sampleHex || "未提供（不影响保存使用）"}
                        </span>
                      </div>
                      <div className="ai-kv">
                        <span>组包预览{activeDraftEntry ? ` (${activeDraftEntry.label})` : ""}</span>
                        <span
                          className="preview-hex"
                          style={{
                            color: draft.sample.length === 0 || draft.roundTripOk ? "var(--accent)" : "var(--red)",
                          }}
                        >
                          {preview}
                        </span>
                      </div>
                      <div className="ai-kv">
                        <span>校验算法</span>
                        <span className="preview-hex" style={{ color: "var(--green)" }}>
                          {activeDraftEntry?.proto.checksum.algorithm ?? draft.usedChecksum}
                        </span>
                      </div>
                    </>
                  ) : (
                    <div className="ai-empty">校验结果会显示在这里</div>
                  )}
                </div>
              </div>
            </>
          )}

          {/* ===================== TAB 3: 产品全套 ===================== */}
          {mode === "product" && (
            <>
              {/* 左：输入产品设想 */}
              <div className="ai-col">
                <div className="ai-col-title">
                  ① 描述您的产品或设备
                  <span className="spacer" />
                  <button className="btn sm" onClick={() => setProductPrompt(DEMO_PRODUCT_PROMPT)}>
                    填入小车示例
                  </button>
                </div>
                <textarea
                  className="ai-textarea"
                  value={productPrompt}
                  onChange={(e) => setProductPrompt(e.target.value)}
                  placeholder="例如：智能四驱避障巡检小车，具有超声波雷达和得分计算功能"
                  spellCheck={false}
                />
                <div className="ai-hint">
                  根据您的产品设想，一键自动构建：产品名称、子模块MCU、2套标准通信协议（心跳+业务数据），以及对应的自动化自增测试用例。
                </div>
                <div className="row gap-8">
                  <button className="btn" onClick={runProductLocal} disabled={busy}>
                    <Icon cp={IC.search} size={11} color="var(--t2)" />
                    本地方案架构（无需Key）
                  </button>
                  <button
                    className="btn"
                    style={{ background: "var(--bg-purple-2)", borderColor: "var(--purple)", color: "var(--purple)", fontWeight: 600 }}
                    onClick={() => void runProductRemote()}
                    disabled={busy}
                  >
                    <Icon cp={IC.ai} size={11} color="var(--purple)" />
                    DeepSeek 模型架构
                  </button>
                  <button className="btn sm" onClick={() => setShowCfg((v) => !v)}>
                    DeepSeek 设置
                  </button>
                </div>
              </div>

              {/* 中：生成的通信协议 */}
              <div className="ai-col">
                <div className="ai-col-title">
                  ② 规划的通信协议
                  {productDraft && <span className="tag-mini">{productDraft.protocols.length} 个协议</span>}
                  <span className="spacer" />
                </div>
                <div className="ai-scroll">
                  {!productDraft ? (
                    <div className="ai-empty">输入产品设想后点击生成</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                      <div style={{ padding: "8px 10px", background: "var(--bg-panel-2)", borderRadius: 6, fontSize: 11 }}>
                        <div style={{ fontWeight: 600, color: "var(--t1)" }}>产品: {productDraft.productName}</div>
                        <div style={{ color: "var(--t3)", marginTop: 2 }}>模块: {productDraft.subProductName}</div>
                      </div>
                      {productDraft.protocols.map((p, i) => (
                        <div key={i} style={{ padding: 10, background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", borderRadius: 6 }}>
                          <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", marginBottom: 6 }}>
                            <span style={{ fontWeight: 600, color: "var(--t1)", fontSize: 12 }}>{p.name}</span>
                            <span className="tag-mini">{p.checksumAlg}</span>
                          </div>
                          <div style={{ fontSize: 10, color: "var(--t3)" }}>
                            字段: {p.fields.map((f) => f.name).join(" · ")}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* 右：配套自动化用例 */}
              <div className="ai-col">
                <div className="ai-col-title">
                  ③ 配套自动化测试用例
                  <span className="spacer" />
                </div>
                <div className="ai-scroll">
                  {!productDraft ? (
                    <div className="ai-empty">等待生成配套自动化方案</div>
                  ) : (
                    <div style={{ display: "flex", flexDirection: "column", gap: 10 }}>
                      <div style={{ padding: 10, background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", borderRadius: 6 }}>
                        <div style={{ fontWeight: 600, color: "var(--t1)", fontSize: 12, marginBottom: 4 }}>
                          {productDraft.caseName}
                        </div>
                        <div style={{ fontSize: 11, color: "var(--t3)", marginBottom: 8 }}>
                          💡 {productDraft.explanation}
                        </div>
                        <div style={{ fontSize: 10, color: "var(--green)" }}>
                          自动为业务协议字段绑定每秒自增，无需任何代码即可开箱执行测试。
                        </div>
                      </div>
                    </div>
                  )}
                </div>
              </div>
            </>
          )}
        </div>

        {/* 底部应用栏 */}
        <div className="ai-foot">
          <span className="ai-hint">生成后直接写入当前工作空间，随时可以在界面中继续调整。</span>
          <span className="spacer" />

          {mode === "case" && (
            <button className="btn-primary" disabled={!caseDraft} onClick={applyTestCase}>
              <Icon cp={IC.check} size={12} color="#fff" />
              <span>应用到自动化测试（立即使用）</span>
            </button>
          )}

          {mode === "protocol" && (
            <>
              <input
                className="dlg-input"
                style={{ width: 170 }}
                value={name}
                onChange={(e) => setName(e.target.value)}
                placeholder="协议名称"
              />
              {draftEntries.length > 1 && (
                <button className="btn" disabled={!draft} onClick={() => applyProtocol(true)}>
                  <Icon cp={IC.split} size={12} color="var(--accent)" />
                  <span>拆分为 {draftEntries.length} 个独立协议</span>
                </button>
              )}
              <button className="btn-primary" disabled={!draft} onClick={() => applyProtocol(false)}>
                <Icon cp={IC.check} size={12} color="#fff" />
                <span>应用到通信协议</span>
              </button>
            </>
          )}

          {mode === "product" && (
            <button className="btn-primary" disabled={!productDraft} onClick={applyProduct}>
              <Icon cp={IC.check} size={12} color="#fff" />
              <span>一键架构并创建整套产品</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
