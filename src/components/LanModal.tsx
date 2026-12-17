import { useEffect, useState } from "react";
import { Icon, IC } from "./Icon";
import { useStore } from "../engine/store";
import {
  fetchLanInfo,
  hasWebSerial,
  isTauri,
  LAN_ATTACH_PORT,
  loadTcpTargets,
  saveTcpTarget,
  WEB_SERIAL_PORT,
} from "../engine/serial";

export const LAN_SERVER_CFG_KEY = "serialmind.lanServerCfg";

export interface LanServerSavedCfg {
  autoStart: boolean;
  httpPort: number;
  httpsPort: number;
  tcpPort: number;
}

export function loadLanServerCfg(): LanServerSavedCfg {
  const def: LanServerSavedCfg = { autoStart: false, httpPort: 8088, httpsPort: 8443, tcpPort: 9000 };
  if (typeof localStorage === "undefined") return def;
  try {
    const raw = localStorage.getItem(LAN_SERVER_CFG_KEY);
    if (!raw) return def;
    const parsed = JSON.parse(raw) as Partial<LanServerSavedCfg>;
    return {
      autoStart: Boolean(parsed.autoStart),
      httpPort: Number(parsed.httpPort) || 8088,
      httpsPort: Number(parsed.httpsPort) || 8443,
      tcpPort: typeof parsed.tcpPort === "number" ? parsed.tcpPort : 9000,
    };
  } catch {
    return def;
  }
}

export function saveLanServerCfg(cfg: LanServerSavedCfg): void {
  if (typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(LAN_SERVER_CFG_KEY, JSON.stringify(cfg));
  } catch {
    /* noop */
  }
}

interface LanStatusPayload {
  httpRunning: boolean;
  httpPort: number;
  httpsRunning: boolean;
  httpsPort: number;
  tcpRunning: boolean;
  tcpPort: number;
  ips: string[];
  portName: string;
  connected: boolean;
}

export function LanModal() {
  const open = useStore((s) => s.lanModalOpen);
  const setOpen = useStore((s) => s.setLanModalOpen);
  const connectPort = useStore((s) => s.connectPort);
  const refreshPorts = useStore((s) => s.refreshPorts);
  const syncWorkspaceToLan = useStore((s) => s.syncWorkspaceToLan);
  const products = useStore((s) => s.products);
  const protocols = useStore((s) => s.protocols);
  const activeProductId = useStore((s) => s.activeProductId);
  const isLanGuest = useStore((s) => s.isLanGuest);
  const lanControlTarget = useStore((s) => s.lanControlTarget);
  const setLanControlTarget = useStore((s) => s.setLanControlTarget);
  const connected = useStore((s) => s.connection.connected);

  const inTauri = isTauri();
  const isHttpInsecure =
    !inTauri &&
    typeof window !== "undefined" &&
    window.location.protocol === "http:" &&
    !window.isSecureContext &&
    !hasWebSerial();

  const savedInit = loadLanServerCfg();
  const [status, setStatus] = useState<LanStatusPayload | null>(null);
  const [autoStart, setAutoStart] = useState(savedInit.autoStart);
  const [httpPort, setHttpPort] = useState(savedInit.httpPort);
  const [httpsPort, setHttpsPort] = useState(savedInit.httpsPort);
  const [tcpBridgePort, setTcpBridgePort] = useState(savedInit.tcpPort);
  const [hostHttpsPort, setHostHttpsPort] = useState<number>(8443);
  const [hostHasPort, setHostHasPort] = useState<string>("");
  const [busy, setBusy] = useState(false);

  const [tcpHost, setTcpHost] = useState("192.168.1.100");
  const [tcpTargetPort, setTcpTargetPort] = useState(9000);
  const [tcpList, setTcpList] = useState<string[]>(() => loadTcpTargets());
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedUrl, setCopiedUrl] = useState("");

  const activeProdName = products.find((p) => p.id === activeProductId)?.name ?? products[0]?.name ?? "默认工作区";

  const refreshStatus = async () => {
    if (inTauri) {
      try {
        const { invoke } = await import("@tauri-apps/api/core");
        const st = await invoke<LanStatusPayload>("lan_status");
        setStatus(st);
      } catch {
        /* noop */
      }
      return;
    }
    const info = await fetchLanInfo("");
    if (info?.httpsPort) setHostHttpsPort(info.httpsPort);
    setHostHasPort(info?.connected && info?.portName ? info.portName : "");
  };

  useEffect(() => {
    if (!open) return;
    const cfg = loadLanServerCfg();
    setAutoStart(cfg.autoStart);
    setTcpList(loadTcpTargets());
    void refreshStatus();
  }, [open]);

  if (!open) return null;

  const handleToggleServer = async () => {
    if (!inTauri) return;
    setBusy(true);
    setMsg(null);
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      if (status?.httpRunning) {
        const st = await invoke<LanStatusPayload>("lan_stop");
        setStatus(st);
        saveLanServerCfg({ autoStart: false, httpPort, httpsPort, tcpPort: tcpBridgePort });
        setAutoStart(false);
        setMsg({ ok: true, text: "已停止本机局域网服务（已同时关闭开机自启）" });
      } else {
        await syncWorkspaceToLan();
        const st = await invoke<LanStatusPayload>("lan_start", {
          httpPort,
          httpsPort: httpsPort > 0 ? httpsPort : 0,
          tcpPort: tcpBridgePort > 0 ? tcpBridgePort : null,
        });
        setStatus(st);
        saveLanServerCfg({ autoStart: true, httpPort, httpsPort, tcpPort: tcpBridgePort });
        setAutoStart(true);
        setMsg({
          ok: true,
          text: `局域网已开启：同事打开下方地址即可直接使用本机协议库（下次启动软件将自动开启）`,
        });
      }
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message || String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleToggleAutoStart = (checked: boolean) => {
    setAutoStart(checked);
    saveLanServerCfg({ autoStart: checked, httpPort, httpsPort, tcpPort: tcpBridgePort });
  };

  const handleCopy = async (u: string) => {
    try {
      await navigator.clipboard.writeText(u);
      setCopiedUrl(u);
      setTimeout(() => setCopiedUrl(""), 1500);
    } catch {
      setMsg({ ok: false, text: "复制失败，请手动选中复制" });
    }
  };

  const handleConnectLocalBrowserSerial = async () => {
    await connectPort(WEB_SERIAL_PORT);
    setOpen(false);
  };

  const handleSwitchToHttps = () => {
    if (typeof window === "undefined") return;
    window.location.href = `https://${window.location.hostname}:${hostHttpsPort}${window.location.hash || ""}`;
  };

  const handleConnectRemoteAttach = async () => {
    await connectPort(LAN_ATTACH_PORT);
    setOpen(false);
  };

  const handleConnectTcp = async (target?: string) => {
    const t = target ?? `tcp://${tcpHost.trim()}:${tcpTargetPort}`;
    saveTcpTarget(t);
    setTcpList(loadTcpTargets());
    await refreshPorts();
    await connectPort(t);
    setOpen(false);
  };

  const httpsOriginNow =
    typeof window !== "undefined" ? `https://${window.location.hostname}:${hostHttpsPort}` : `https://主机IP:${hostHttpsPort}`;
  const httpOriginNow = typeof window !== "undefined" ? window.location.origin : "";

  return (
    <div className="modal-mask" onClick={() => setOpen(false)}>
      <div className="modal" style={{ width: 720, maxHeight: "88vh" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="modal-icon" style={{ background: "var(--bg-blue)" }}>
            <Icon cp={IC.link} size={13} color="var(--accent)" />
          </span>
          <div style={{ flex: 1 }}>
            <div className="modal-title">局域网访问与网络串口</div>
            <div className="modal-sub">
              谁开启局域网服务，网页端就直接使用谁的协议库（自动实时跟随，无需同步） · 同事浏览器直连自己电脑的本地 COM 口
            </div>
          </div>
          <button className="modal-close" onClick={() => setOpen(false)}>
            <Icon cp={IC.close} size={13} color="var(--t3)" />
          </button>
        </div>

        <div className="modal-body" style={{ padding: "12px 16px", gap: 12, maxHeight: "74vh", overflowY: "auto" }}>
          {/* 浏览器端本机串口直连提示 */}
          {!inTauri && (
            <div
              style={{
                background: isHttpInsecure ? "#fffbeb" : "var(--bg-blue)",
                border: `1px solid ${isHttpInsecure ? "#fde68a" : "#bfdbfe"}`,
                borderRadius: 8,
                padding: "10px 12px",
                display: "flex",
                flexDirection: "column",
                gap: 6,
              }}
            >
              <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
                <span style={{ fontSize: 12, fontWeight: 600, color: "var(--t1)" }}>
                  浏览器连本机串口（使用您当前电脑上的 COM 口）
                </span>
                <span className="pill green">协议库：实时跟随局域网主机（{activeProdName} · {protocols.length} 份协议）</span>
                <span style={{ flex: 1 }} />
                {hasWebSerial() ? (
                  <button className="btn btn-primary" onClick={() => void handleConnectLocalBrowserSerial()}>
                    选择并打开本机 COM 口
                  </button>
                ) : (
                  <button className="btn btn-primary" onClick={handleSwitchToHttps}>
                    切换到 HTTPS 安全地址（推荐）
                  </button>
                )}
              </div>
              {isHttpInsecure ? (
                <div style={{ fontSize: 11, color: "var(--t2)", lineHeight: 1.65 }}>
                  Chrome / Edge 规定非 localhost 的 <code style={{ fontFamily: "var(--mono)" }}>http://</code> 页面禁用本机串口。
                  请点右上角切换到 <code style={{ fontFamily: "var(--mono)" }}>{httpsOriginNow}</code>（首次点浏览器「高级 → 继续前往」一次即可选本机 COM 口）；
                  或将 <code style={{ fontFamily: "var(--mono)" }}>{httpOriginNow}</code> 填入{" "}
                  <code style={{ fontFamily: "var(--mono)" }}>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code>。
                </div>
              ) : (
                <div style={{ display: "flex", alignItems: "center", justifyContent: "space-between", gap: 8, flexWrap: "wrap", fontSize: 11, color: "var(--t2)" }}>
                  <span>
                    默认仅控制您自己电脑的本地 COM 口（互不影响）；仅当需要控制主机上的串口时才切换调试主机。
                  </span>
                  <div style={{ display: "flex", gap: 6 }}>
                    {isLanGuest && (
                      <button
                        className="btn sm"
                        disabled={connected}
                        onClick={async () => {
                          await setLanControlTarget(lanControlTarget === "host" ? "local" : "host");
                          setOpen(false);
                        }}
                      >
                        {lanControlTarget === "host" ? "切回控本机串口" : "选中调试主机串口列表"}
                      </button>
                    )}
                    {hostHasPort && (
                      <button className="btn sm" onClick={() => void handleConnectRemoteAttach()} title="直接镜像查看服务端电脑当前已打开的串口">
                        镜像主机串口 ({hostHasPort})
                      </button>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* 一、桌面端宿主局域网服务 */}
          <div
            style={{
              background: "var(--bg-panel-2)",
              border: "1px solid var(--line-2)",
              borderRadius: 8,
              padding: "10px 12px",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: "var(--t1)" }}>
                1. 开启本机局域网服务（直接共享本机协议库：{activeProdName} · {protocols.length} 份协议）
              </span>
              <span className={status?.httpRunning ? "pill green" : "pill gray"}>
                {inTauri ? (status?.httpRunning ? "运行中" : "未开启") : "当前为网页客户端"}
              </span>
              <span style={{ flex: 1 }} />
              {inTauri && (
                <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11, color: "var(--t2)", cursor: "pointer" }}>
                  <input
                    type="checkbox"
                    checked={autoStart}
                    onChange={(e) => handleToggleAutoStart(e.target.checked)}
                  />
                  <span>启动软件时自动开启</span>
                </label>
              )}
              {inTauri && (
                <button
                  className={status?.httpRunning ? "btn" : "btn btn-primary"}
                  disabled={busy}
                  onClick={() => void handleToggleServer()}
                >
                  <span>{status?.httpRunning ? "停止局域网服务" : "启动局域网服务"}</span>
                </button>
              )}
            </div>

            {inTauri ? (
              <>
                <div style={{ display: "flex", gap: 10, alignItems: "center", flexWrap: "wrap", fontSize: 11, color: "var(--t2)" }}>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <span>HTTPS 端口（直连本机串口推荐）：</span>
                    <input
                      type="number"
                      disabled={!!status?.httpRunning}
                      value={httpsPort}
                      onChange={(e) => setHttpsPort(Number(e.target.value) || 8443)}
                      style={{ width: 68, height: 24, padding: "0 6px", border: "1px solid var(--line-2)", borderRadius: 4 }}
                    />
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <span>HTTP 端口：</span>
                    <input
                      type="number"
                      disabled={!!status?.httpRunning}
                      value={httpPort}
                      onChange={(e) => setHttpPort(Number(e.target.value) || 8088)}
                      style={{ width: 68, height: 24, padding: "0 6px", border: "1px solid var(--line-2)", borderRadius: 4 }}
                    />
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <span>TCP 透传（0 禁用）：</span>
                    <input
                      type="number"
                      disabled={!!status?.httpRunning}
                      value={tcpBridgePort}
                      onChange={(e) => setTcpBridgePort(Number(e.target.value) || 0)}
                      style={{ width: 64, height: 24, padding: "0 6px", border: "1px solid var(--line-2)", borderRadius: 4 }}
                    />
                  </label>
                </div>

                {status?.httpRunning ? (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 11 }}>
                    {status.httpsRunning && (
                      <>
                        <div style={{ color: "var(--t1)", fontWeight: 600 }}>
                          ★ 发给同事的浏览器地址（打开后自动加载本机全部协议，并可选他们自己电脑的 COM 口调试）：
                        </div>
                        <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                          {(status.ips.length ? status.ips : ["127.0.0.1"]).map((ip) => {
                            const url = `https://${ip}:${status.httpsPort}`;
                            return (
                              <div
                                key={url}
                                style={{
                                  display: "inline-flex",
                                  alignItems: "center",
                                  gap: 6,
                                  padding: "3px 8px",
                                  borderRadius: 5,
                                  background: "var(--bg-blue)",
                                  border: "1px solid #bfdbfe",
                                  fontFamily: "var(--mono)",
                                }}
                              >
                                <span>{url}</span>
                                <button className="btn" style={{ height: 20, padding: "0 6px", fontSize: 10 }} onClick={() => void handleCopy(url)}>
                                  {copiedUrl === url ? "已复制" : "复制"}
                                </button>
                              </div>
                            );
                          })}
                        </div>
                      </>
                    )}
                    <div style={{ color: "var(--t3)" }}>
                      HTTP 地址：{(status.ips.length ? status.ips : ["127.0.0.1"]).map((ip) => `http://${ip}:${status.httpPort}`).join(" / ")}
                      {" · "}本机修改任何协议后，所有已打开的局域网页面将在 2~3 秒内自动更新。
                    </div>
                  </div>
                ) : (
                  <div style={{ fontSize: 11, color: "var(--t3)" }}>
                    开启后无需导入导出或手动同步，局域网内打开上述网址的浏览器均直接按本机当前协议解析与发包。
                  </div>
                )}
              </>
            ) : (
              <div style={{ fontSize: 11, color: "var(--t2)" }}>
                您当前通过浏览器访问局域网主机，所有产品与协议均实时取自主机，无需配置任何同步项。
              </div>
            )}
          </div>

          {/* 二、直连局域网 TCP 串口服务器 */}
          <div
            style={{
              background: "var(--bg-panel-2)",
              border: "1px solid var(--line-2)",
              borderRadius: 8,
              padding: "10px 12px",
              display: "flex",
              flexDirection: "column",
              gap: 8,
            }}
          >
            <div style={{ fontSize: 12, fontWeight: 600, color: "var(--t1)" }}>
              2. 直连局域网 TCP 串口服务器 / 透传模块（tcp://IP:端口）
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              <input
                type="text"
                value={tcpHost}
                onChange={(e) => setTcpHost(e.target.value)}
                placeholder="IP 地址，如 192.168.1.100"
                style={{
                  width: 170,
                  height: 28,
                  padding: "0 8px",
                  borderRadius: 5,
                  border: "1px solid var(--line-2)",
                  fontFamily: "var(--mono)",
                  fontSize: 11,
                }}
              />
              <span style={{ color: "var(--t3)" }}>:</span>
              <input
                type="number"
                value={tcpTargetPort}
                onChange={(e) => setTcpTargetPort(Number(e.target.value) || 9000)}
                style={{
                  width: 80,
                  height: 28,
                  padding: "0 8px",
                  borderRadius: 5,
                  border: "1px solid var(--line-2)",
                  fontFamily: "var(--mono)",
                  fontSize: 11,
                }}
              />
              <button className="btn btn-primary" onClick={() => void handleConnectTcp()}>
                连接 TCP 设备
              </button>
            </div>
            {tcpList.length > 0 && (
              <div style={{ display: "flex", flexWrap: "wrap", gap: 6, alignItems: "center" }}>
                <span style={{ fontSize: 11, color: "var(--t3)" }}>最近使用：</span>
                {tcpList.map((t) => (
                  <button key={t} className="chip" style={{ fontFamily: "var(--mono)" }} onClick={() => void handleConnectTcp(t)}>
                    {t}
                  </button>
                ))}
              </div>
            )}
          </div>

          {msg && (
            <div className={msg.ok ? "pill green" : "pill amber"} style={{ alignSelf: "flex-start" }}>
              {msg.text}
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
