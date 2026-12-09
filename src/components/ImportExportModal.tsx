import { useEffect, useMemo, useRef, useState } from "react";
import { Icon, IC } from "./Icon";
import { useStore } from "../engine/store";
import {
  downloadJsonFile,
  parseImportPayload,
  type ExportScope,
  type ImportMode,
} from "../engine/exchange";

type TabKey = "export" | "import";

export function ImportExportModal() {
  const open = useStore((s) => s.importExportModalOpen);
  const initialScope = useStore((s) => s.importExportScope);
  const initialProtoId = useStore((s) => s.importExportProtocolId);
  const close = useStore((s) => s.closeImportExportModal);

  const products = useStore((s) => s.products);
  const activeProductId = useStore((s) => s.activeProductId);
  const protocols = useStore((s) => s.protocols);
  const cases = useStore((s) => s.cases);
  const rules = useStore((s) => s.rules);
  const exportBundleJson = useStore((s) => s.exportBundleJson);
  const importBundleJson = useStore((s) => s.importBundleJson);

  const [tab, setTab] = useState<TabKey>("export");
  const [scope, setScope] = useState<ExportScope>(initialScope);
  const [protoId, setProtoId] = useState<string>(initialProtoId || protocols[0]?.id || "");
  const [copied, setCopied] = useState(false);

  const [rawJson, setRawJson] = useState("");
  const [importMode, setImportMode] = useState<ImportMode>("merge");
  const [mergeIntoActive, setMergeIntoActive] = useState(false);
  const [feedback, setFeedback] = useState<{ kind: "ok" | "err"; text: string } | null>(null);
  const fileRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!open) return;
    setScope(initialScope);
    if (initialProtoId) setProtoId(initialProtoId);
    setFeedback(null);
  }, [open, initialScope, initialProtoId]);

  const activeProd = products.find((p) => p.id === activeProductId);
  const effectiveProtoId = protocols.some((p) => p.id === protoId) ? protoId : (protocols[0]?.id ?? "");

  const exportedJson = useMemo(() => {
    if (!open || tab !== "export") return "";
    return exportBundleJson(scope, effectiveProtoId);
  }, [open, tab, scope, effectiveProtoId, exportBundleJson, protocols, cases, products]);

  const parsedPreview = useMemo(() => {
    if (!rawJson.trim()) return null;
    return parseImportPayload(rawJson);
  }, [rawJson]);

  if (!open) return null;

  const handleDownload = () => {
    const safeName = (
      scope === "all"
        ? "SerialMind-全部工作区"
        : scope === "product"
          ? `SerialMind-${activeProd?.name ?? "工作区"}`
          : `SerialMind-协议-${protocols.find((p) => p.id === effectiveProtoId)?.name ?? "protocol"}`
    ).replace(/[\\/:*?"<>|\s]+/g, "_");
    downloadJsonFile(`${safeName}.json`, exportedJson);
    setFeedback({ kind: "ok", text: `已导出 ${safeName}.json` });
  };

  const handleCopy = async () => {
    try {
      await navigator.clipboard.writeText(exportedJson);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      setFeedback({ kind: "err", text: "剪贴板写入受限，请直接全选下方文本框复制" });
    }
  };

  const handlePickFile = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const reader = new FileReader();
    reader.onload = () => {
      setRawJson(String(reader.result ?? ""));
      setFeedback(null);
    };
    reader.onerror = () => setFeedback({ kind: "err", text: "读取文件失败" });
    reader.readAsText(f, "utf-8");
    e.target.value = "";
  };

  const handleConfirmImport = () => {
    const res = importBundleJson(rawJson, {
      mode: importMode,
      mergeIntoActiveProduct: mergeIntoActive,
    });
    if (res.ok) {
      setFeedback({ kind: "ok", text: res.message });
    } else {
      setFeedback({ kind: "err", text: res.error });
    }
  };

  return (
    <div className="modal-mask" onClick={close}>
      <div className="modal" style={{ width: 720, maxHeight: "86vh" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="modal-icon" style={{ background: "var(--bg-blue)" }}>
            <Icon cp={IC.split} size={13} color="var(--accent)" />
          </span>
          <div style={{ flex: 1 }}>
            <div className="modal-title">导入 / 导出工作区与协议 (.json)</div>
            <div className="modal-sub">支持单协议、单个工作区/产品或全量配置迁移备份，跨电脑共享一键导入</div>
          </div>
          <button className="modal-close" onClick={close}>
            <Icon cp={IC.close} size={13} color="var(--t3)" />
          </button>
        </div>

        <div style={{ display: "flex", gap: 8, padding: "8px 20px 10px", borderBottom: "1px solid var(--line-3)" }}>
          <button
            className={tab === "export" ? "chip active" : "chip"}
            onClick={() => {
              setTab("export");
              setFeedback(null);
            }}
          >
            导出配置 (.json)
          </button>
          <button
            className={tab === "import" ? "chip active" : "chip"}
            onClick={() => {
              setTab("import");
              setFeedback(null);
            }}
          >
            导入配置 (.json / 粘贴)
          </button>
        </div>

        {tab === "export" ? (
          <div className="modal-body" style={{ padding: "14px 20px 20px", gap: 10 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
              <span style={{ fontSize: 11, color: "var(--t2)", fontWeight: 600 }}>导出范围：</span>
              {(
                [
                  ["product", `当前工作区（${activeProd?.name ?? "默认"}）`],
                  ["all", `全部工作区（${products.length} 个）`],
                  ["protocol", "单个协议"],
                ] as const
              ).map(([k, label]) => (
                <button key={k} className={scope === k ? "chip active" : "chip"} onClick={() => setScope(k)}>
                  {label}
                </button>
              ))}
              {scope === "protocol" && (
                <select
                  className="btn"
                  style={{ height: 26, fontSize: 11, padding: "0 8px" }}
                  value={effectiveProtoId}
                  onChange={(e) => setProtoId(e.target.value)}
                >
                  {protocols.map((p) => (
                    <option key={p.id} value={p.id}>
                      {p.name} ({p.version})
                    </option>
                  ))}
                  {!protocols.length && <option value="">当前工作区无协议</option>}
                </select>
              )}
            </div>

            <div style={{ display: "flex", gap: 8, alignItems: "center", fontSize: 11, color: "var(--t2)" }}>
              <span className="pill">
                {scope === "all"
                  ? `${products.length} 工作区 · 含全部协议/用例/规则`
                  : scope === "product"
                    ? `${protocols.length} 协议 · ${cases.length} 用例 · ${rules.length} 规则`
                    : `单协议定义（含字段、校验算法、终端匹配规则）`}
              </span>
              <span style={{ flex: 1 }} />
              <button className="btn" onClick={() => void handleCopy()}>
                <Icon cp={IC.copy} size={11} color="var(--t2)" />
                <span>{copied ? "已复制" : "复制 JSON"}</span>
              </button>
              <button className="btn btn-primary" onClick={handleDownload}>
                <Icon cp={IC.download} size={11} color="#fff" />
                <span>下载 .json 文件</span>
              </button>
            </div>

            <textarea
              readOnly
              value={exportedJson}
              style={{
                width: "100%",
                height: 290,
                resize: "vertical",
                fontFamily: "var(--mono)",
                fontSize: 11,
                lineHeight: 1.5,
                padding: 10,
                borderRadius: 6,
                border: "1px solid var(--line-2)",
                background: "var(--bg-panel-2)",
                color: "var(--t1)",
              }}
            />

            {feedback && (
              <div className={feedback.kind === "ok" ? "pill green" : "pill amber"} style={{ alignSelf: "flex-start" }}>
                {feedback.text}
              </div>
            )}
          </div>
        ) : (
          <div className="modal-body" style={{ padding: "12px 16px", gap: 10 }}>
            <div style={{ display: "flex", flexWrap: "wrap", gap: 8, alignItems: "center" }}>
              <input
                ref={fileRef}
                type="file"
                accept=".json,application/json"
                style={{ display: "none" }}
                onChange={handlePickFile}
              />
              <button className="btn btn-primary" onClick={() => fileRef.current?.click()}>
                <span>选择本地 .json 文件</span>
              </button>
              <span style={{ fontSize: 11, color: "var(--t3)" }}>或直接在下方文本框粘贴 JSON 内容（支持工作区包 / 单协议 / 协议数组）</span>
            </div>

            <textarea
              placeholder='在此粘贴导出的 SerialMind .json 内容，例如 {"schema":"serialmind-bundle-v1",...} 或单份协议 JSON'
              value={rawJson}
              onChange={(e) => {
                setRawJson(e.target.value);
                setFeedback(null);
              }}
              style={{
                width: "100%",
                height: 210,
                resize: "vertical",
                fontFamily: "var(--mono)",
                fontSize: 11,
                lineHeight: 1.5,
                padding: 10,
                borderRadius: 6,
                border: "1px solid var(--line-2)",
                background: "#fff",
                color: "var(--t1)",
              }}
            />

            {parsedPreview && (
              <div
                style={{
                  padding: "8px 10px",
                  borderRadius: 6,
                  background: parsedPreview.ok ? "var(--bg-blue)" : "#fef2f2",
                  border: `1px solid ${parsedPreview.ok ? "#bfdbfe" : "#fecaca"}`,
                  fontSize: 11,
                  color: parsedPreview.ok ? "var(--t1)" : "var(--red)",
                  display: "flex",
                  flexDirection: "column",
                  gap: 4,
                }}
              >
                {parsedPreview.ok ? (
                  <>
                    <div style={{ fontWeight: 600 }}>✓ 已识别：{parsedPreview.summary.sourceLabel}</div>
                    <div style={{ color: "var(--t2)" }}>
                      包含：{parsedPreview.summary.productCount} 个工作区 · {parsedPreview.summary.protocolCount} 份协议 ·{" "}
                      {parsedPreview.summary.caseCount} 条用例 · {parsedPreview.summary.ruleCount} 条规则
                      {parsedPreview.summary.quickSendCount > 0 ? ` · ${parsedPreview.summary.quickSendCount} 条快捷发送` : ""}
                    </div>
                  </>
                ) : (
                  <div>✗ {parsedPreview.error}</div>
                )}
              </div>
            )}

            <div style={{ display: "flex", flexWrap: "wrap", gap: 10, alignItems: "center", fontSize: 11 }}>
              <span style={{ color: "var(--t2)", fontWeight: 600 }}>导入策略：</span>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                <input type="radio" checked={importMode === "merge"} onChange={() => setImportMode("merge")} />
                <span>合并新增（保留现有配置并自动重排 ID）</span>
              </label>
              <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer" }}>
                <input type="radio" checked={importMode === "replace"} onChange={() => setImportMode("replace")} />
                <span style={{ color: "var(--red)" }}>覆盖替换</span>
              </label>

              {importMode === "merge" && parsedPreview?.ok && parsedPreview.summary.productCount > 0 && (
                <label style={{ display: "inline-flex", alignItems: "center", gap: 4, cursor: "pointer", color: "var(--t2)" }}>
                  <input
                    type="checkbox"
                    checked={mergeIntoActive}
                    onChange={(e) => setMergeIntoActive(e.target.checked)}
                  />
                  <span>合入当前工作区（不新建产品）</span>
                </label>
              )}

              <span style={{ flex: 1 }} />
              <button
                className="btn btn-primary"
                disabled={!parsedPreview || !parsedPreview.ok}
                onClick={handleConfirmImport}
              >
                <span>确认导入</span>
              </button>
            </div>

            {feedback && (
              <div className={feedback.kind === "ok" ? "pill green" : "pill amber"} style={{ alignSelf: "flex-start" }}>
                {feedback.text}
              </div>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
