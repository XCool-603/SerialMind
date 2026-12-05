import { useEffect, useState } from "react";
import { Icon, IC } from "./Icon";
import { useStore } from "../engine/store";
import {
  fetchLanInfo,
  getLanRemoteBase,
  hasWebSerial,
  isTauri,
  LAN_ATTACH_PORT,
  loadTcpTargets,
  probeLanServer,
  saveTcpTarget,
  setLanRemoteBase,
  WEB_SERIAL_PORT,
} from "../engine/serial";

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
  const pullWorkspaceFromLan = useStore((s) => s.pullWorkspaceFromLan);
  const pushWorkspaceToRemoteLan = useStore((s) => s.pushWorkspaceToRemoteLan);

  const inTauri = isTauri();
  const isHttpInsecure =
    !inTauri &&
    typeof window !== "undefined" &&
    window.location.protocol === "http:" &&
    !window.isSecureContext &&
    !hasWebSerial();

  const [status, setStatus] = useState<LanStatusPayload | null>(null);
  const [httpPort, setHttpPort] = useState(8088);
  const [httpsPort, setHttpsPort] = useState(8443);
  const [tcpBridgePort, setTcpBridgePort] = useState(9000);
  const [hostHttpsPort, setHostHttpsPort] = useState<number>(8443);
  const [busy, setBusy] = useState(false);

  const defaultRemote = (() => {
    const saved = getLanRemoteBase();
    if (saved) return saved;
    if (!inTauri && typeof window !== "undefined" && /^https?:$/.test(window.location.protocol)) {
      return window.location.origin;
    }
    return "http://192.168.1.50:8088";
  })();

  const [remoteUrl, setRemoteUrl] = useState(defaultRemote);
  const [tcpHost, setTcpHost] = useState("192.168.1.100");
  const [tcpTargetPort, setTcpTargetPort] = useState(9000);
  const [tcpList, setTcpList] = useState<string[]>(() => loadTcpTargets());
  const [msg, setMsg] = useState<{ ok: boolean; text: string } | null>(null);
  const [copiedUrl, setCopiedUrl] = useState("");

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
  };

  useEffect(() => {
    if (!open) return;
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
        setMsg({ ok: true, text: "已停止本机局域网服务" });
      } else {
        await syncWorkspaceToLan();
        const st = await invoke<LanStatusPayload>("lan_start", {
          httpPort,
          httpsPort: httpsPort > 0 ? httpsPort : 0,
          tcpPort: tcpBridgePort > 0 ? tcpBridgePort : null,
        });
        setStatus(st);
        setMsg({
          ok: true,
          text: `局域网服务已启动：HTTPS :${st.httpsPort} · HTTP :${st.httpPort}${st.tcpRunning ? ` · TCP :${st.tcpPort}` : ""}`,
        });
      }
    } catch (e) {
      setMsg({ ok: false, text: (e as Error).message || String(e) });
    } finally {
      setBusy(false);
    }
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

  const handleProbeRemote = async () => {
    setBusy(true);
    setLanRemoteBase(remoteUrl);
    const ok = await probeLanServer(remoteUrl.replace(/\/+$/, ""));
    setBusy(false);
    if (ok) {
      setMsg({ ok: true, text: `已连通局域网主机 ${remoteUrl}，可随时拉取/推送工作区配置` });
    } else {
      setMsg({ ok: false, text: `无法连接到 ${remoteUrl}/api/info，请检查主机服务是否开启及防火墙放行` });
    }
  };

  const handleConnectRemoteAttach = async () => {
    setLanRemoteBase(remoteUrl);
    await connectPort(LAN_ATTACH_PORT);
    setOpen(false);
  };

  const handlePull = async (mode: "merge" | "replace") => {
    setBusy(true);
    setLanRemoteBase(remoteUrl);
    const res = await pullWorkspaceFromLan(remoteUrl, mode);
    setBusy(false);
    setMsg({ ok: res.ok, text: res.message });
  };

  const handlePush = async () => {
    setBusy(true);
    setLanRemoteBase(remoteUrl);
    const res = await pushWorkspaceToRemoteLan(remoteUrl);
    setBusy(false);
    setMsg({ ok: res.ok, text: res.message });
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
      <div className="modal" style={{ width: 760, maxHeight: "88vh" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="modal-icon" style={{ background: "var(--bg-blue)" }}>
            <Icon cp={IC.link} size={13} color="var(--accent)" />
          </span>
          <div style={{ flex: 1 }}>
            <div className="modal-title">局域网协同与连接中心</div>
            <div className="modal-sub">
              局域网同事用浏览器打开 HTTPS 地址后即可直连自己电脑的本地 COM 口 · 同步协议与用例 · 支持 TCP 串口服务器
            </div>
          </div>
          <button className="modal-close" onClick={() => setOpen(false)}>
            <Icon cp={IC.close} size={13} color="var(--t3)" />
          </button>
        </div>

        <div className="modal-body" style={{ padding: "12px 16px", gap: 12, maxHeight: "72vh", overflowY: "auto" }}>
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
                <span className={hasWebSerial() ? "pill green" : "pill amber"}>
                  {hasWebSerial() ? "Web Serial 已就绪" : "当前 HTTP 页面未解锁本机串口"}
                </span>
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
                  Chrome / Edge 安全策略规定：非 localhost 的 <code style={{ fontFamily: "var(--mono)" }}>http://</code>{" "}
                  页面不能调用本机串口。
                  <br />• <b>方式 1（推荐，点右侧按钮）：</b>改用内置安全地址{" "}
                  <code style={{ fontFamily: "var(--mono)" }}>{httpsOriginNow}</code>（首次打开点「高级 → 继续前往」即可选本机 COM 口）。
                  <br />• <b>方式 2：</b>在 Chrome/Edge 地址栏打开{" "}
                  <code style={{ fontFamily: "var(--mono)" }}>chrome://flags/#unsafely-treat-insecure-origin-as-secure</code> 并填入{" "}
                  <code style={{ fontFamily: "var(--mono)" }}>{httpOriginNow}</code>；或在当前电脑安装 SerialMind 桌面端后在下方拉取工作区。
                </div>
              ) : (
                <div style={{ fontSize: 11, color: "var(--t2)" }}>
                  点击顶栏「打开串口」即可直接弹出当前电脑的本地串口列表，数据仅在您本地浏览器与硬件间收发，不走服务端串口。
                </div>
              )}
            </div>
          )}

          {/* 一、桌面端宿主共享服务 */}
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
            <div style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <span style={{ fontSize: 12, fontWeight: 600, color: "var(--t1)" }}>
                1. 开启本机局域网服务（共享网页端与协议用例库给同事）
              </span>
              <span className={status?.httpRunning ? "pill green" : "pill"}>
                {inTauri ? (status?.httpRunning ? "运行中" : "未开启") : "仅桌面端 (.exe) 可作宿主"}
              </span>
              <span style={{ flex: 1 }} />
              {inTauri && status?.httpRunning && (
                <button
                  className="btn"
                  onClick={() => void syncWorkspaceToLan().then(() => setMsg({ ok: true, text: "已同步当前最新工作区到局域网缓存" }))}
                >
                  <span>同步工作区快照</span>
                </button>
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

                {status?.httpRunning && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 6, fontSize: 11 }}>
                    {status.httpsRunning && (
                      <>
                        <div style={{ color: "var(--t1)", fontWeight: 600 }}>
                          ★ 推荐分享地址（同事浏览器打开后点「高级 → 继续前往」，即可直连他自己电脑的本地 COM 口）：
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
                      HTTP 备用地址（供桌面端拉取同步配置）：
                      {(status.ips.length ? status.ips : ["127.0.0.1"]).map((ip) => `http://${ip}:${status.httpPort}`).join(" / ")}
                    </div>
                  </div>
                )}
              </>
            ) : (
              <div style={{ fontSize: 11, color: "var(--t2)" }}>
                在任意一台电脑打开 SerialMind 桌面端 → 启动「局域网服务」后，团队其他电脑无需安装软件，用 Chrome/Edge 访问其 <code style={{ fontFamily: "var(--mono)" }}>https://IP:8443</code> 即可直接连接各自本地的串口硬件。
              </div>
            )}
          </div>

          {/* 二、局域网工作区同步 */}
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
              2. 与局域网主机同步协议与用例（连接您自己的本地串口进行测试）
            </div>
            <div style={{ display: "flex", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
              <input
                type="text"
                value={remoteUrl}
                onChange={(e) => setRemoteUrl(e.target.value)}
                placeholder="http://192.168.1.50:8088"
                style={{
                  flex: 1,
                  minWidth: 200,
                  height: 28,
                  padding: "0 8px",
                  borderRadius: 5,
                  border: "1px solid var(--line-2)",
                  fontFamily: "var(--mono)",
                  fontSize: 11,
                }}
              />
              <button className="btn" disabled={busy} onClick={() => void handleProbeRemote()}>
                测试连通性
              </button>
              <button className="btn" disabled={busy} onClick={() => void handleConnectRemoteAttach()} title="特殊场景：需要远程看服务端电脑所插串口时使用">
                镜像主机串口
              </button>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button className="btn btn-primary" disabled={busy} onClick={() => void handlePull("merge")}>
                从主机拉取配置（合并新增）
              </button>
              <button className="btn" disabled={busy} onClick={() => void handlePull("replace")}>
                从主机拉取配置（覆盖本地）
              </button>
              <button className="btn" disabled={busy} onClick={() => void handlePush()}>
                将本地配置推送到主机
              </button>
            </div>
          </div>

          {/* 三、直连局域网 TCP 串口服务器 */}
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
              3. 直连局域网 TCP 串口服务器 / 透传模块（tcp://IP:端口）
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
