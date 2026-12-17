import { useState } from "react";
import { useStore, type ViewKey } from "../engine/store";
import { getStorageError, getStorageMode } from "../engine/db";
import { hasWebSerial, isTauri, LAN_HOST_PORT_PREFIX } from "../engine/serial";
import { HelpModal } from "./HelpModal";
import { ImportExportModal } from "./ImportExportModal";
import { LanModal } from "./LanModal";
import { healthState } from "../engine/health";
import { Icon, IC } from "./Icon";
import { extractMessageCmdMeta } from "../engine/codec";

/* ================= 顶栏 ================= */

const BAUD_OPTIONS = [9600, 19200, 38400, 57600, 115200, 230400, 460800, 921600, 1500000, 2000000];

export function TopBar() {
  const {
    products,
    activeProductId,
    connection,
    availablePorts,
    frames,
    rxCount,
    txCount,
    switchProduct,
    refreshPorts,
    connectPort,
    disconnectPort,
    setSerialParam,
    health,
    isLanGuest,
    lanControlTarget,
    setLanControlTarget,
    lanHostHttpsPort,
  } = useStore();
  const inTauri = isTauri();
  const needHttpsForLocal =
    !inTauri &&
    lanControlTarget === "local" &&
    !hasWebSerial() &&
    typeof window !== "undefined" &&
    !window.isSecureContext;

  const hs = healthState(health);
  const [productMenu, setProductMenu] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const [portMenu, setPortMenu] = useState(false);

  const active = products.find((p) => p.id === activeProductId) ?? products[0];
  const fmt = (n: number) => n.toLocaleString("en-US");
  const frameRate = frames.filter((f) => Date.now() - f.ts < 1000).length;

  return (
    <header className="topbar">
      <div className="brand">
        <div className="brand-logo">SM</div>
        <div className="brand-name">SerialMind</div>
      </div>
      <div className="topbar-sep" />

      {/* 工作区切换 */}
      <div style={{ position: "relative" }}>
        <button className="product-switch" onClick={() => setProductMenu((v) => !v)} title="切换产品工作区 / 设置默认帧头">
          <Icon cp={IC.product} size={15} color="var(--accent)" />
          <span className="product-name">{active?.name ?? "默认工作区"}</span>
          {active?.defaultHeader && (
            <span
              className="tag-mini"
              style={{ fontSize: 9, fontFamily: "var(--font-mono, monospace)", color: "var(--accent)", background: "var(--bg-blue)", borderColor: "#bfdbfe", padding: "0 5px", height: 16 }}
            >
              {active.defaultHeader}
            </span>
          )}
          <Icon cp={IC.chevronDown} size={15} color="var(--t2)" />
        </button>
        {productMenu && (
          <>
            <div className="menu-mask" onClick={() => setProductMenu(false)} />
            <div className="menu">
              <div className="menu-title">工作区 / 产品（{products.length}）</div>
              {products.map((p) => (
                <button
                  key={p.id}
                  className={p.id === activeProductId ? "menu-item active" : "menu-item"}
                  onClick={() => {
                    switchProduct(p.id);
                    setProductMenu(false);
                  }}
                >
                  <Icon cp={IC.product} size={11} color={p.id === activeProductId ? "var(--accent)" : "var(--t4)"} />
                  <span>{p.name}</span>
                  {p.defaultHeader && (
                    <span className="tag-mini" style={{ fontSize: 9, fontFamily: "var(--font-mono, monospace)", marginLeft: 4 }}>
                      {p.defaultHeader}
                    </span>
                  )}
                  {p.id === activeProductId && <Icon cp={IC.check} size={11} color="var(--accent)" style={{ marginLeft: "auto" }} />}
                </button>
              ))}
              <div className="menu-sep" />
              <button
                className="menu-item"
                onClick={() => {
                  setProductMenu(false);
                  if (active) void import("../lib/actions").then((m) => m.editProductDefaults(active));
                }}
              >
                <Icon cp={IC.settings} size={11} color="var(--accent)" />
                <span>设置默认帧头 / 校验</span>
              </button>
              <button
                className="menu-item"
                onClick={() => {
                  setProductMenu(false);
                  void import("../lib/actions").then((m) => m.newProduct());
                }}
              >
                <Icon cp={IC.plus} size={11} color="var(--t2)" />
                <span>新建工作区 / 产品</span>
              </button>
              <button
                className="menu-item"
                onClick={() => {
                  setProductMenu(false);
                  if (active) void import("../lib/actions").then((m) => m.renameProduct(active));
                }}
              >
                <Icon cp={IC.edit} size={11} color="var(--t2)" />
                <span>重命名</span>
              </button>
              <button
                className="menu-item"
                onClick={() => {
                  setProductMenu(false);
                  useStore.getState().openImportExportModal("product");
                }}
              >
                <Icon cp={IC.download} size={11} color="var(--accent)" />
                <span>导入 / 导出 (.json)</span>
              </button>
              <button
                className="menu-item danger"
                onClick={() => {
                  setProductMenu(false);
                  if (active) void import("../lib/actions").then((m) => m.deleteProduct(active));
                }}
              >
                <Icon cp={IC.trash} size={11} color="var(--red)" />
                <span>删除工作区</span>
              </button>
            </div>
          </>
        )}
      </div>

      {/* 串口直接控制栏（SSCom 直观体验：端口 + 波特率 + 一键开关 + 参数） */}
      <div className="topbar-serial">
        {!inTauri && isLanGuest && (
          <div
            style={{
              display: "inline-flex",
              gap: 2,
              background: "var(--bg-panel-2)",
              border: "1px solid var(--line-2)",
              borderRadius: 6,
              padding: 2,
              flexShrink: 0,
            }}
            title="默认仅控您当前电脑的本机串口；如需操作主机硬件请显式切换到「调试主机」"
          >
            <button
              type="button"
              disabled={connection.connected}
              className={lanControlTarget === "local" ? "chip active" : "chip"}
              style={{ height: 22, fontSize: 10, padding: "0 6px" }}
              onClick={() => void setLanControlTarget("local")}
            >
              控本机
            </button>
            <button
              type="button"
              disabled={connection.connected}
              className={lanControlTarget === "host" ? "chip active" : "chip"}
              style={{ height: 22, fontSize: 10, padding: "0 6px" }}
              onClick={() => void setLanControlTarget("host")}
            >
              控主机
            </button>
          </div>
        )}
        <select
          className="cell-select"
          style={{ height: 28, fontSize: 11, background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", color: "var(--t1)", borderRadius: 6, padding: "0 6px", fontWeight: 600, width: 152, flexShrink: 0 }}
          value={connection.port}
          onFocus={() => void refreshPorts()}
          onChange={(e) => {
            if (e.target.value === "__lan_config__") {
              useStore.getState().setLanModalOpen(true);
              return;
            }
            setSerialParam({ port: e.target.value });
          }}
          disabled={connection.connected}
          title={
            lanControlTarget === "host" && !inTauri
              ? "已切换到「调试主机」模式：下列为主机端串口与网络透传"
              : "选择串口设备（默认只列您自己电脑的串口）"
          }
        >
          {availablePorts.length === 0 && <option value="">未检测到串口</option>}
          {connection.port && connection.port !== "__mock__" && !availablePorts.some((p) => p.name === connection.port) && (
            <option value={connection.port}>
              {connection.port.startsWith(LAN_HOST_PORT_PREFIX)
                ? `调试主机 ${connection.port.slice(LAN_HOST_PORT_PREFIX.length)} (上次)`
                : `${connection.port} (上次)`}
            </option>
          )}
          {availablePorts.map((p) => (
            <option key={p.name} value={p.name}>
              {p.name === "__webserial__"
                ? "本机串口 (浏览器选 COM)"
                : p.name === "__attach__"
                  ? "镜像主机当前串口"
                  : p.name.startsWith(LAN_HOST_PORT_PREFIX)
                    ? `调试主机 ${p.name.slice(LAN_HOST_PORT_PREFIX.length)}`
                    : p.name}{" "}
              {p.detail ? `(${p.detail})` : ""}
            </option>
          ))}
          <option value="__mock__">模拟设备 (回环测试)</option>
          <option value="__lan_config__">+ 局域网 / 调试主机 / TCP…</option>
        </select>

        {needHttpsForLocal && (
          <button
            type="button"
            className="btn sm"
            style={{
              height: 28,
              padding: "0 8px",
              fontSize: 10,
              background: "#fffbeb",
              borderColor: "#f59e0b",
              color: "#b45309",
              fontWeight: 600,
              whiteSpace: "nowrap",
              flexShrink: 0,
            }}
            title={`当前为 HTTP 页面，浏览器禁止访问本机串口；点此直接切换到 https://${window.location.hostname}:${lanHostHttpsPort}`}
            onClick={() => {
              window.location.href = `https://${window.location.hostname}:${lanHostHttpsPort}${window.location.hash || ""}`;
            }}
          >
            切 HTTPS 选本机串口
          </button>
        )}

        <button
          className="icon-btn"
          style={{ width: 28, height: 28, border: "1px solid var(--line-2)", background: "var(--bg-panel-2)", borderRadius: 6 }}
          onClick={() => void refreshPorts()}
          disabled={connection.connected}
          title={connection.connected ? "断开串口后可刷新端口列表" : "刷新可用串口列表 (插拔 USB 转串口后点此)"}
        >
          <Icon cp={IC.refresh} size={12} color="var(--t2)" />
        </button>

        <select
          className="cell-select"
          style={{ height: 28, fontSize: 11, background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", color: "var(--t1)", borderRadius: 6, padding: "0 6px", width: 76, flexShrink: 0 }}
          value={connection.baud}
          onChange={(e) => setSerialParam({ baud: Number(e.target.value) })}
          disabled={connection.connected}
          title="波特率"
        >
          {BAUD_OPTIONS.map((b) => (
            <option key={b} value={b}>{b}</option>
          ))}
        </select>

        {connection.connected ? (
          <button
            className="btn"
            style={{ height: 28, padding: "0 11px", fontSize: 11, background: "var(--red)", borderColor: "var(--red)", color: "#fff", fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap", flexShrink: 0 }}
            onClick={() => void disconnectPort()}
            title="点击关闭当前串口"
          >
            <span style={{ width: 6, height: 6, borderRadius: "50%", background: "#fff", display: "inline-block" }} />
            <span>关闭串口</span>
          </button>
        ) : (
          <button
            className="btn-primary"
            style={{ height: 28, padding: "0 11px", fontSize: 11, background: "var(--green)", borderColor: "var(--green)", color: "#fff", fontWeight: 600, display: "inline-flex", alignItems: "center", gap: 5, whiteSpace: "nowrap", flexShrink: 0 }}
            onClick={() => void connectPort(connection.port || availablePorts[0]?.name || "__mock__", connection.baud)}
            title="点击打开选中的串口"
          >
            <Icon cp={IC.play} size={10} color="#fff" />
            <span>打开串口</span>
          </button>
        )}

        <div style={{ position: "relative", flexShrink: 0 }}>
          <button
            className="btn sm"
            style={{ height: 28, fontSize: 10, padding: "0 7px", color: "var(--t3)", whiteSpace: "nowrap" }}
            onClick={() => setPortMenu((v) => !v)}
            title="数据位 / 校验位 / 停止位 / 流控 高级设置"
          >
            <span>{connection.frame}</span>
            <Icon cp={IC.settings} size={10} color="var(--t4)" />
          </button>

          {portMenu && (
            <>
              <div className="menu-mask" onClick={() => setPortMenu(false)} />
              <div className="menu" style={{ minWidth: 260, right: 0, left: "auto" }}>
                <div className="menu-title" style={{ display: "flex", alignItems: "center" }}>
                  <span>串口参数</span>
                  <button
                    className="btn sm"
                    style={{ marginLeft: "auto" }}
                    onClick={() => void refreshPorts()}
                  >
                    <Icon cp={IC.refresh} size={10} color="var(--t2)" />
                    刷新串口
                  </button>
                </div>
                <div className="menu-sep" />
                <div className="menu-title">数据位 / 校验 / 停止位</div>
                <div style={{ display: "flex", gap: 4, padding: "0 8px 6px", flexWrap: "wrap" }}>
                  {(["8N1", "8E1", "7E1", "8O1", "7N2"] as const).map((preset) => (
                    <button
                      key={preset}
                      className={connection.frame === preset ? "alg-chip active" : "alg-chip"}
                      onClick={() => {
                        const db = Number(preset[0]);
                        const par = preset[1] === "E" ? "even" : preset[1] === "O" ? "odd" : "none";
                        const sb = Number(preset[2]);
                        setSerialParam({ dataBits: db, parity: par, stopBits: sb });
                      }}
                    >
                      {preset}
                    </button>
                  ))}
                </div>
                <div style={{ display: "grid", gridTemplateColumns: "1fr 1fr", gap: 4, padding: "0 8px 6px" }}>
                  <select
                    className="cell-select"
                    style={{ height: 22, fontSize: 10, background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", borderRadius: 4 }}
                    value={connection.dataBits}
                    onChange={(e) => setSerialParam({ dataBits: Number(e.target.value) })}
                  >
                    {[5, 6, 7, 8].map((n) => (
                      <option key={n} value={n}>数据位 {n}</option>
                    ))}
                  </select>
                  <select
                    className="cell-select"
                    style={{ height: 22, fontSize: 10, background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", borderRadius: 4 }}
                    value={connection.parity}
                    onChange={(e) => setSerialParam({ parity: e.target.value as "none" | "odd" | "even" })}
                  >
                    <option value="none">无校验 N</option>
                    <option value="odd">奇校验 O</option>
                    <option value="even">偶校验 E</option>
                  </select>
                  <select
                    className="cell-select"
                    style={{ height: 22, fontSize: 10, background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", borderRadius: 4 }}
                    value={connection.stopBits}
                    onChange={(e) => setSerialParam({ stopBits: Number(e.target.value) })}
                  >
                    <option value={1}>停止位 1</option>
                    <option value={2}>停止位 2</option>
                  </select>
                  <select
                    className="cell-select"
                    style={{ height: 22, fontSize: 10, background: "var(--bg-panel-2)", border: "1px solid var(--line-2)", borderRadius: 4 }}
                    value={connection.flowControl}
                    onChange={(e) => setSerialParam({ flowControl: e.target.value as "none" | "hardware" | "software" })}
                  >
                    <option value="none">无流控</option>
                    <option value="hardware">硬件流控</option>
                    <option value="software">软件流控</option>
                  </select>
                </div>
                <div style={{ fontSize: 9, color: "var(--t4)", padding: "0 10px 6px" }}>
                  当前：{connection.frame} · 参数自动记忆
                </div>
              </div>
            </>
          )}
        </div>
      </div>

      <div className="topbar-mid">
        <div className="counter" title="已接收字节数">
          <Icon cp={IC.arrowRight} size={13} color="var(--green)" />
          <span className="counter-label">RX</span>
          <span className="counter-value">{fmt(rxCount)}</span>
        </div>
        <div className="counter" title="已发送字节数">
          <Icon cp={IC.arrowLeft} size={13} color="var(--cyan)" />
          <span className="counter-label">TX</span>
          <span className="counter-value">{fmt(txCount)}</span>
        </div>
        <button
          className="icon-btn"
          style={{ width: 20, height: 20, padding: 0 }}
          onClick={() => useStore.getState().resetCounters()}
          title="重置 RX/TX 计数器为 0"
        >
          <Icon cp={IC.refresh} size={10} color="var(--t4)" />
        </button>
        <span className="rate">{frameRate} 帧/s</span>
      </div>

      <div className="topbar-actions">
        <button
          className="ai-switch"
          style={{ background: "var(--bg-purple-2)", borderColor: "#d8b4fe" }}
          onClick={() => useStore.getState().toggleAi()}
          title="点击打开 AI 智能设计中心（支持 DeepSeek 生成协议/测试用例/整套产品）"
        >
          <Icon cp={IC.ai} size={14} color="var(--purple)" />
          <span className="ai-switch-label" style={{ color: "var(--purple)", fontWeight: 600 }}>✨ AI 助手 (DeepSeek)</span>
        </button>

        <button className="btn-primary" onClick={() => void useStore.getState().runActiveCase()}>
          <Icon cp={IC.play} size={14} color="#fff" />
          <span>运行当前用例</span>
        </button>

        <button className="icon-btn" title="帮助 / 关于" onClick={() => setHelpOpen(true)}>
          <span style={{ fontSize: 13, color: "var(--t2)", fontWeight: 600 }}>?</span>
        </button>
        <button className="icon-btn" title={health ? `上次验收 ${health.pass}/${health.total}${hs === "ok" ? " 通过" : " 有失败项"} · ${health.at}` : "自检 / 验收（不需要硬件）"} onClick={() => useStore.getState().setShowSelfTest(true)} style={{ position: "relative" }}>
          <Icon cp={IC.settings} size={15} color="var(--t2)" />{hs !== "none" && (<span className="health-dot" data-state={hs} style={{ position: "absolute", right: 4, top: 4, width: 6, height: 6, borderRadius: "50%", background: hs === "ok" ? "var(--green)" : hs === "bad" ? "var(--red)" : "#eab308" }} />)}
        </button>
      </div>
      {helpOpen && <HelpModal onClose={() => setHelpOpen(false)} />}
      <ImportExportModal />
      <LanModal />
    </header>
  );
}

/* ================= 视图页签 ================= */

const TABS: { key: ViewKey; label: string; icon: string }[] = [
  { key: "terminal", label: "终端", icon: IC.terminal },
  { key: "protocol", label: "协议", icon: IC.protocol },
  { key: "case", label: "测试", icon: IC.case },
  { key: "report", label: "报告", icon: IC.report },
];

export function TabBar() {
  const { activeView, setView, sidebarOpen, toggleSidebar, inspectorOpen, toggleInspector } = useStore();
  return (
    <nav className="tabbar">
      <button
        className="mini-btn ghost"
        style={{ height: 26, padding: "0 8px", marginRight: 4 }}
        onClick={toggleSidebar}
        title={sidebarOpen ? "收起左侧工作区栏" : "展开左侧工作区栏"}
      >
        <Icon cp={sidebarOpen ? IC.chevronDown : IC.chevronRight} size={11} color="var(--t3)" />
        <span>{sidebarOpen ? "收起边栏" : "工作区"}</span>
      </button>
      {TABS.map((t) => (
        <button key={t.key} className={activeView === t.key ? "tab active" : "tab"} onClick={() => setView(t.key)}>
          <Icon cp={t.icon} size={14} color={activeView === t.key ? "var(--t1)" : "var(--t3)"} />
          <span className="label">{t.label}</span>
        </button>
      ))}
      <div className="tabbar-right">
        <button
          className="mini-btn"
          onClick={() => useStore.getState().openImportExportModal("product")}
          title="导入 / 导出工作区与协议 (.json)"
        >
          <Icon cp={IC.download} size={11} color="var(--accent)" />
          <span>导入导出</span>
        </button>
        <button
          className="mini-btn"
          onClick={() => useStore.getState().setLanModalOpen(true)}
          title="局域网协同与本机串口 / TCP 串口"
        >
          <Icon cp={IC.link} size={11} color="var(--accent)" />
          <span>局域网</span>
        </button>
        {activeView === "terminal" && (
          <button
            className="mini-btn ghost"
            onClick={toggleInspector}
            title={inspectorOpen ? "收起右侧字段解析/曲线栏" : "展开右侧字段解析/曲线栏"}
          >
            <Icon cp={IC.list} size={11} color={inspectorOpen ? "var(--accent)" : "var(--t3)"} />
            <span>{inspectorOpen ? "隐藏解析栏" : "字段解析"}</span>
          </button>
        )}
      </div>
    </nav>
  );
}

/* ================= 左侧：通信协议 / 自动化测试 ================= */

type CtxItem = { label: string; danger?: boolean; onClick: () => void };
type Ctx = { x: number; y: number; items: CtxItem[] } | null;

export function Sidebar() {
  const {
    protocols,
    cases,
    activeProtocolId,
    activeCaseId,
    setActiveProtocol,
    setActiveCase,
    setView,
    activeView,
  } = useStore();

  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({});
  const [protoDirFilter, setProtoDirFilter] = useState<"all" | "tx" | "rx">("all");
  const [protoCmdFilter, setProtoCmdFilter] = useState<string>("all");
  const [ctx, setCtx] = useState<Ctx>(null);
  const [dragItem, setDragItem] = useState<{ kind: string; id: string } | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const [sidebarWidth, setSidebarWidth] = useState<number>(() => {
    if (typeof localStorage === "undefined") return 276;
    const n = Number(localStorage.getItem("serialmind.sidebarWidth"));
    return Number.isFinite(n) && n >= 190 && n <= 460 ? n : 276;
  });
  const moveNode = useStore((s) => s.moveNode);

  const startResizeSidebar = (e: React.MouseEvent) => {
    e.preventDefault();
    const startX = e.clientX;
    const startW = sidebarWidth;
    let latest = startW;
    const onMove = (ev: MouseEvent) => {
      latest = Math.max(190, Math.min(460, startW + (ev.clientX - startX)));
      setSidebarWidth(latest);
    };
    const onUp = () => {
      window.removeEventListener("mousemove", onMove);
      window.removeEventListener("mouseup", onUp);
      try {
        localStorage.setItem("serialmind.sidebarWidth", String(Math.round(latest)));
      } catch {
        /* noop */
      }
    };
    window.addEventListener("mousemove", onMove);
    window.addEventListener("mouseup", onUp);
  };

  /** 树节点拖拽：同类型之间可换位置 */
  const dnd = (kind: "subProduct" | "role" | "case" | "protocol", id: string) => ({
    draggable: true,
    onDragStart: (e: React.DragEvent) => {
      e.stopPropagation();
      setDragItem({ kind, id });
      e.dataTransfer.effectAllowed = "move";
      try {
        e.dataTransfer.setData("text/plain", id);
      } catch {
        /* noop */
      }
    },
    onDragOver: (e: React.DragEvent) => {
      if (!dragItem || dragItem.kind !== kind || dragItem.id === id) return;
      e.preventDefault();
      e.stopPropagation();
      setOverId(id);
    },
    onDragLeave: () => setOverId((cur) => (cur === id ? null : cur)),
    onDrop: (e: React.DragEvent) => {
      e.preventDefault();
      e.stopPropagation();
      if (dragItem && dragItem.kind === kind && dragItem.id !== id) moveNode(kind, dragItem.id, id);
      setDragItem(null);
      setOverId(null);
    },
    onDragEnd: () => {
      setDragItem(null);
      setOverId(null);
    },
  });
  const dropCls = (id: string) => (overId === id ? " drag-over" : "");

  /** 右键「上移/下移」：找邻居再 moveNode */
  const shift = (kind: "case" | "protocol", id: string, dir: -1 | 1) => {
    const s = useStore.getState();
    const all = kind === "case" ? s.cases : s.protocols;
    const i = all.findIndex((x) => x.id === id);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= all.length) return;
    moveNode(kind, id, all[j].id);
  };
  const toggle = (k: string) => setCollapsed((c) => ({ ...c, [k]: !c[k] }));
  const isCollapsed = (k: string) => !!collapsed[k];

  const openCtx = (e: React.MouseEvent, items: CtxItem[]) => {
    e.preventDefault();
    e.stopPropagation();
    setCtx({ x: e.clientX, y: e.clientY, items });
  };

  const actionBtn = (items: CtxItem[]) => (
    <button
      className="tree-add"
      title="更多"
      onClick={(e) => {
        e.stopPropagation();
        openCtx(e, items);
      }}
    >
      <Icon cp={IC.more} size={11} color="var(--t4)" />
    </button>
  );

  return (
    <aside className="sidebar" style={{ width: sidebarWidth }}>
      <div
        className="sidebar-resizer"
        title="左右拖拽调整左侧栏宽度"
        onMouseDown={startResizeSidebar}
      />
      <div className="sidebar-head">
        <span className="sidebar-title">串口自动化工作空间</span>
        <button
          className="add-btn"
          title="新建"
          onClick={(e) =>
            openCtx(e, [
              { label: "新建通信协议", onClick: () => void import("../lib/actions").then((m) => m.newProtocol()) },
              { label: "新建自动化用例", onClick: () => void import("../lib/actions").then((m) => m.newCase()) },
            ])
          }
        >
          <Icon cp={IC.plus} size={13} color="var(--t2)" />
        </button>
      </div>

      <div className="tree" style={{ padding: "6px 0" }}>
        {/* 1. 通信协议列表 */}
        <div className="tree-group" onClick={() => toggle("protocols")}>
          <Icon cp={IC.chevronDown} size={12} color="var(--t3)" style={{ transform: isCollapsed("protocols") ? "rotate(-90deg)" : "none" }} />
          <Icon cp={IC.protocol} size={13} color="var(--accent)" />
          <span className="label" style={{ fontWeight: 600 }}>通信协议</span>
          <span className="tree-count">{protocols.length}</span>
          <span className="spacer" />
          <button
            className="tree-add"
            title="新建通信协议"
            onClick={(e) => {
              e.stopPropagation();
              void import("../lib/actions").then((m) => m.newProtocol());
            }}
          >
            <Icon cp={IC.plus} size={11} color="var(--t4)" />
          </button>
        </div>

        {!isCollapsed("protocols") && (
          <div className="tree-children">
            {protocols.length > 0 && (() => {
              const allCmdChips: { hex: string; label: string }[] = [];
              const seen = new Set<string>();
              for (const pr of protocols) {
                for (const m of pr.messages) {
                  const cm = extractMessageCmdMeta(m);
                  if (!cm) continue;
                  const keys = cm.allowed.length > 0 ? cm.allowed : cm.primary !== undefined ? [cm.primary] : [];
                  for (const k of keys) {
                    const hex = k.toString(16).toUpperCase().padStart(Math.max(2, cm.size * 2), "0");
                    if (!seen.has(hex)) {
                      seen.add(hex);
                      allCmdChips.push({ hex, label: cm.field.enumMap?.[k] || m.name });
                    }
                  }
                }
              }
              return (
                <>
                  <div style={{ display: "flex", gap: 4, padding: "2px 12px 4px 26px", flexWrap: "wrap" }}>
                    {(
                      [
                        ["all", "全部"],
                        ["tx", "发"],
                        ["rx", "收"],
                      ] as const
                    ).map(([k, lbl]) => (
                      <button
                        key={k}
                        type="button"
                        className={protoDirFilter === k ? "chip active" : "chip"}
                        style={{ height: 18, fontSize: 9, padding: "0 7px" }}
                        onClick={() => setProtoDirFilter(k)}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                  {allCmdChips.length > 0 && (
                    <div style={{ display: "flex", gap: 4, padding: "0 12px 6px 26px", flexWrap: "wrap", alignItems: "center" }}>
                      <button
                        type="button"
                        className={protoCmdFilter === "all" ? "cmd-chip active" : "cmd-chip"}
                        style={{ height: 16, fontSize: 9, padding: "0 5px" }}
                        onClick={() => setProtoCmdFilter("all")}
                      >
                        全部CMD
                      </button>
                      {allCmdChips.map((c) => (
                        <button
                          key={c.hex}
                          type="button"
                          className={protoCmdFilter === c.hex ? "cmd-chip active" : "cmd-chip"}
                          style={{ height: 16, fontSize: 9, padding: "0 5px" }}
                          title={`按 CMD 0x${c.hex} (${c.label}) 筛选协议`}
                          onClick={() => setProtoCmdFilter((cur) => (cur === c.hex ? "all" : c.hex))}
                        >
                          0x{c.hex}
                        </button>
                      ))}
                    </div>
                  )}
                </>
              );
            })()}
            {protocols.length === 0 && (
              <div
                className="tree-empty"
                onClick={() => void import("../lib/actions").then((m) => m.newProtocol())}
              >
                + 点此添加通信协议
              </div>
            )}
            {protocols
              .filter((pr) => {
                const dirOk =
                  protoDirFilter === "all"
                    ? true
                    : protoDirFilter === "tx"
                      ? pr.direction !== "rx"
                      : pr.direction === "rx" || pr.direction === "both" || !pr.direction;
                if (!dirOk) return false;
                if (protoCmdFilter === "all") return true;
                return pr.messages.some((m) => {
                  const cm = extractMessageCmdMeta(m);
                  if (!cm) return false;
                  const keys = cm.allowed.length > 0 ? cm.allowed : cm.primary !== undefined ? [cm.primary] : [];
                  return keys.some((k) => k.toString(16).toUpperCase().padStart(Math.max(2, cm.size * 2), "0") === protoCmdFilter);
                });
              })
              .map((pr) => {
                const dirTag =
                  pr.direction === "tx"
                    ? { txt: "发", color: "var(--accent)", bg: "var(--bg-blue)", border: "#bfdbfe" }
                    : pr.direction === "rx"
                      ? { txt: "收", color: "var(--green)", bg: "var(--bg-green)", border: "#bbf7d0" }
                      : { txt: "收发", color: "var(--t3)", bg: "var(--bg-panel-3)", border: "var(--line-2)" };
                const firstCmd = pr.messages.map(extractMessageCmdMeta).find((c) => c?.hex);
                const dirMenu = [
                  { label: "设为「发」(下发协议)", onClick: () => useStore.getState().updateProtocol(pr.id, { direction: "tx" }) },
                  { label: "设为「收」(终端接收解析)", onClick: () => useStore.getState().updateProtocol(pr.id, { direction: "rx" }) },
                  { label: "设为「收发通用」", onClick: () => useStore.getState().updateProtocol(pr.id, { direction: "both" }) },
                ];
                return (
              <div
                key={pr.id}
                className={`tree-item indent-1${pr.id === activeProtocolId && activeView === "protocol" ? " active" : ""}${dropCls(pr.id)}`}
                title={`${pr.name} (${pr.version}) · 双击可重命名`}
                {...dnd("protocol", pr.id)}
                onClick={() => {
                  setActiveProtocol(pr.id);
                  setView("protocol");
                }}
                onDoubleClick={(e) => {
                  e.stopPropagation();
                  void import("../lib/actions").then((m) => m.renameProtocol(pr.id, pr.name));
                }}
                onContextMenu={(e) =>
                  openCtx(e, [
                    { label: "在终端发送", onClick: () => { setActiveProtocol(pr.id); void useStore.getState().sendProtocol(pr.id); } },
                    ...dirMenu,
                    { label: "重命名协议", onClick: () => void import("../lib/actions").then((m) => m.renameProtocol(pr.id, pr.name)) },
                    { label: "复制协议", onClick: () => useStore.getState().duplicateProtocol(pr.id) },
                    { label: "上移", onClick: () => shift("protocol", pr.id, -1) },
                    { label: "下移", onClick: () => shift("protocol", pr.id, 1) },
                    { label: "删除协议", danger: true, onClick: () => void import("../lib/actions").then((m) => m.deleteProtocol(pr.id, pr.name)) },
                  ])
                }
              >
                <Icon cp={IC.protocolDoc} size={12} color={pr.id === activeProtocolId && activeView === "protocol" ? "var(--accent)" : "var(--t4)"} />
                <span
                  className="tag-mini"
                  style={{ fontSize: 9, color: dirTag.color, background: dirTag.bg, borderColor: dirTag.border, padding: "0 4px", height: 15, flex: "none" }}
                >
                  {dirTag.txt}
                </span>
                {firstCmd?.hex && (
                  <span
                    className="tag-mini"
                    style={{ fontSize: 9, fontFamily: "var(--font-mono, monospace)", color: "#3730a3", background: "#eef2ff", borderColor: "#c7d2fe", padding: "0 4px", height: 15, flex: "none" }}
                  >
                    0x{firstCmd.hex}
                  </span>
                )}
                <span className="label">{pr.name}</span>
                <span className="tag-mini">{pr.messages[0]?.fields.length ?? 0} 段</span>
                <span className="spacer" />
                {pr.direction !== "rx" && (
                  <button
                    className="tree-add tree-send"
                    title="直接在终端发送此协议数据帧"
                    onClick={(e) => {
                      e.stopPropagation();
                      setActiveProtocol(pr.id);
                      void useStore.getState().sendProtocol(pr.id);
                    }}
                  >
                    <Icon cp={IC.arrowLeft} size={11} color="var(--green)" />
                  </button>
                )}
                <button
                  className="tree-add"
                  title="快速复制一份协议（保留字段和校验）"
                  onClick={(e) => {
                    e.stopPropagation();
                    useStore.getState().duplicateProtocol(pr.id);
                    setView("protocol");
                  }}
                >
                  <Icon cp={IC.split} size={10} color="var(--t3)" />
                </button>
                {actionBtn([
                  { label: "在终端发送", onClick: () => { setActiveProtocol(pr.id); void useStore.getState().sendProtocol(pr.id); } },
                  ...dirMenu,
                  { label: "重命名协议", onClick: () => void import("../lib/actions").then((m) => m.renameProtocol(pr.id, pr.name)) },
                  { label: "复制协议", onClick: () => useStore.getState().duplicateProtocol(pr.id) },
                  { label: "上移", onClick: () => shift("protocol", pr.id, -1) },
                  { label: "下移", onClick: () => shift("protocol", pr.id, 1) },
                  { label: "删除协议", danger: true, onClick: () => void import("../lib/actions").then((m) => m.deleteProtocol(pr.id, pr.name)) },
                ])}
              </div>
                );
              })}
          </div>
        )}

        {/* 2. 自动化测试列表 */}
        <div className="tree-group" style={{ marginTop: 10 }} onClick={() => toggle("cases")}>
          <Icon cp={IC.chevronDown} size={12} color="var(--t3)" style={{ transform: isCollapsed("cases") ? "rotate(-90deg)" : "none" }} />
          <Icon cp={IC.case} size={13} color="var(--green)" />
          <span className="label" style={{ fontWeight: 600 }}>自动化测试</span>
          <span className="tree-count">{cases.length}</span>
          <span className="spacer" />
          <button
            className="tree-add"
            title="新建自动化用例"
            onClick={(e) => {
              e.stopPropagation();
              void import("../lib/actions").then((m) => m.newCase());
            }}
          >
            <Icon cp={IC.plus} size={11} color="var(--t4)" />
          </button>
        </div>

        {!isCollapsed("cases") && (
          <div className="tree-children">
            {cases.length === 0 && (
              <div
                className="tree-empty"
                onClick={() => void import("../lib/actions").then((m) => m.newCase())}
              >
                + 点此新建第一个自动化用例
              </div>
            )}
            {cases.map((c) => (
              <div
                key={c.id}
                className={`tree-item indent-1${c.id === activeCaseId && activeView === "case" ? " active" : ""}${dropCls(c.id)}`}
                {...dnd("case", c.id)}
                onClick={() => {
                  setActiveCase(c.id);
                  setView("case");
                }}
                onContextMenu={(e) =>
                  openCtx(e, [
                    { label: "运行用例", onClick: () => { setActiveCase(c.id); void useStore.getState().runActiveCase(); } },
                    { label: "重命名用例", onClick: () => void import("../lib/actions").then((m) => m.renameCase(c)) },
                    { label: "复制用例", onClick: () => useStore.getState().duplicateCase(c.id) },
                    { label: "上移", onClick: () => shift("case", c.id, -1) },
                    { label: "下移", onClick: () => shift("case", c.id, 1) },
                    { label: "删除用例", danger: true, onClick: () => void import("../lib/actions").then((m) => m.deleteCase(c)) },
                  ])
                }
              >
                <Icon
                  cp={c.status === "passed" ? IC.check : c.status === "failed" ? IC.error : IC.case}
                  size={12}
                  color={c.status === "passed" ? "var(--green)" : c.status === "failed" ? "var(--red)" : "var(--t4)"}
                />
                <span className="label">{c.name}</span>
                <span className="tag-mini">{c.actions?.length ?? 1} 任务</span>
                <span className="spacer" />
                <button
                  className="tree-add tree-send"
                  title="运行这个自动化用例"
                  onClick={(e) => {
                    e.stopPropagation();
                    setActiveCase(c.id);
                    setView("case");
                    void useStore.getState().runActiveCase();
                  }}
                >
                  <Icon cp={IC.play} size={10} color="var(--green)" />
                </button>
                {actionBtn([
                  { label: "运行用例", onClick: () => { setActiveCase(c.id); void useStore.getState().runActiveCase(); } },
                  { label: "重命名用例", onClick: () => void import("../lib/actions").then((m) => m.renameCase(c)) },
                  { label: "复制用例", onClick: () => useStore.getState().duplicateCase(c.id) },
                  { label: "上移", onClick: () => shift("case", c.id, -1) },
                  { label: "下移", onClick: () => shift("case", c.id, 1) },
                  { label: "删除用例", danger: true, onClick: () => void import("../lib/actions").then((m) => m.deleteCase(c)) },
                ])}
              </div>
            ))}
          </div>
        )}
      </div>

      {ctx && (
        <>
          <div
            className="menu-mask"
            onClick={() => setCtx(null)}
            onContextMenu={(e) => {
              e.preventDefault();
              setCtx(null);
            }}
          />
          <div className="menu ctx-menu" style={{ left: ctx.x, top: ctx.y }}>
            {ctx.items.map((it, i) => (
              <button
                key={i}
                className={it.danger ? "menu-item danger" : "menu-item"}
                onClick={() => {
                  setCtx(null);
                  it.onClick();
                }}
              >
                <span>{it.label}</span>
              </button>
            ))}
          </div>
        </>
      )}
    </aside>
  );
}

/* ================= 状态栏 ================= */

export function StatusBar() {
  const { connection, dbStatus, dbError, saveOk, saveError, serialMsg, frames, openDialog, resetDatabase } = useStore();
  const mode = getStorageMode();
  const modeLabel =
    mode === "file"
      ? "本地文件已保存"
      : mode === "idb"
        ? "SQLite 已保存"
        : mode === "ls"
          ? "SQLite 已保存（localStorage）"
          : "SQLite 仅内存";
  const dbLabel =
    dbStatus === "error"
      ? "SQLite 异常"
      : dbStatus === "loading"
        ? "SQLite 载入中…"
        : !saveOk
          ? "保存失败"
          : modeLabel;
  const dbColor =
    dbStatus === "error" || !saveOk
      ? "var(--red)"
      : dbStatus === "ready"
        ? mode === "memory"
          ? "var(--amber)"
          : "var(--green)"
        : "var(--t3)";
  return (
    <footer className="statusbar">
      <span className={connection.connected ? "dot on" : "dot off"} />
      <span>
        {connection.port === "__mock__"
          ? "模拟设备"
          : connection.port === "__webserial__"
            ? "本机串口"
            : connection.port === "__attach__"
              ? "调试主机串口"
              : connection.port.startsWith(LAN_HOST_PORT_PREFIX)
                ? `调试主机 ${connection.port.slice(LAN_HOST_PORT_PREFIX.length)}`
                : connection.port || "未选择串口"}{" "}
        {connection.connected ? "已连接" : "未连接"}
        {connection.port ? ` · ${connection.baud} ${connection.frame}` : ""}
      </span>
      <span>·</span>
      <span>缓冲 {frames.length} / 2,000</span>
      <span>·</span>
      <span
        style={{
          color: dbColor,
          cursor: dbStatus === "error" ? "pointer" : "default",
          textDecoration: dbStatus === "error" ? "underline" : "none",
        }}
        title={
          dbStatus === "error"
            ? `${dbError}\n点击重置本地数据库`
            : !saveOk
              ? saveError
              : mode === "memory"
                ? getStorageError() || "当前仅保存在内存中，刷新/关闭后可能丢失"
                : ""
        }
        onClick={() => {
          if (dbStatus !== "error") return;
          openDialog({
            kind: "confirm",
            title: "数据库异常",
            desc: `错误：${dbError || "未知"}\n\n可以清空本地数据库重新开始（已保存的协议/用例会丢失）。`,
            danger: true,
            okText: "清空并重启",
            onOk: () => void resetDatabase(),
          });
        }}
      >
        {dbLabel}
        {dbStatus === "error" ? "（点击重置）" : ""}
      </span>
      <span style={{ color: !saveOk || serialMsg.startsWith("保存失败") ? "var(--red)" : "var(--t4)" }} className="ellipsis">
        {serialMsg}
      </span>
      <span className="right">
        <span>RX {frames.filter((f) => f.dir === "rx").length} · TX {frames.filter((f) => f.dir === "tx").length}</span>
      </span>
    </footer>
  );
}