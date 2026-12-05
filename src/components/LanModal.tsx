import { useEffect, useState } from "react";
import { Icon, IC } from "./Icon";
import { useStore } from "../engine/store";
import {
  getLanRemoteBase,
  isTauri,
  LAN_ATTACH_PORT,
  loadTcpTargets,
  probeLanServer,
  saveTcpTarget,
  setLanRemoteBase,
} from "../engine/serial";

interface LanStatusPayload {
  httpRunning: boolean;
  httpPort: number;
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
  const [status, setStatus] = useState<LanStatusPayload | null>(null);
  const [httpPort, setHttpPort] = useState(8088);
  const [tcpBridgePort, setTcpBridgePort] = useState(9000);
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
    if (!inTauri) return;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const st = await invoke<LanStatusPayload>("lan_status");
      setStatus(st);
    } catch {
      /* noop */
    }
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
          tcpPort: tcpBridgePort > 0 ? tcpBridgePort : null,
        });
        setStatus(st);
        setMsg({
          ok: true,
          text: `局域网服务已启动：HTTP :${st.httpPort}${st.tcpRunning ? ` / TCP 透传 :${st.tcpPort}` : ""}`,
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

  const handleProbeRemote = async () => {
    setBusy(true);
    setLanRemoteBase(remoteUrl);
    const ok = await probeLanServer(remoteUrl.replace(/\/+$/, ""));
    setBusy(false);
    if (ok) {
      void refreshPorts();
      setMsg({ ok: true, text: `已连通局域网主机 ${remoteUrl}（串口列表已刷新）` });
    } else {
      setMsg({ ok: false, text: `无法连接到 ${remoteUrl}/api/info，请检查主机服务是否开启及防火墙放行` });
    }
  };

  const handleConnectRemoteAttach = async () => {
    setLanRemoteBase(remoteUrl);
    await refreshPorts();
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

  return (
    <div className="modal-mask" onClick={() => setOpen(false)}>
      <div className="modal" style={{ width: 740, maxHeight: "86vh" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="modal-icon" style={{ background: "var(--bg-blue)" }}>
            <Icon cp={IC.link} size={13} color="var(--accent)" />
          </span>
          <div style={{ flex: 1 }}>
            <div className="modal-title">局域网协同与远程连接中心</div>
            <div className="modal-sub">
              支持共享本机网页与串口给同事免装使用 · 一键拉取/推送工作区 · 直连 TCP 串口服务器
            </div>
          </div>
          <button className="modal-close" onClick={() => setOpen(false)}>
            <Icon cp={IC.close} size={13} color="var(--t3)" />
          </button>
        </div>

        <div className="modal-body" style={{ padding: "12px 16px", gap: 12, maxHeight: "70vh", overflowY: "auto" }}>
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
                1. 开启本机局域网共享（作为主机）
              </span>
              <span className={status?.httpRunning ? "pill green" : "pill"}>
                {inTauri ? (status?.httpRunning ? "运行中" : "未开启") : "仅桌面端 (.exe) 可作主机"}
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
                    <span>HTTP 网页/同步端口：</span>
                    <input
                      type="number"
                      disabled={!!status?.httpRunning}
                      value={httpPort}
                      onChange={(e) => setHttpPort(Number(e.target.value) || 8088)}
                      style={{ width: 72, height: 24, padding: "0 6px", border: "1px solid var(--line-2)", borderRadius: 4 }}
                    />
                  </label>
                  <label style={{ display: "inline-flex", alignItems: "center", gap: 4 }}>
                    <span>TCP 串口透明透传端口（0 禁用）：</span>
                    <input
                      type="number"
                      disabled={!!status?.httpRunning}
                      value={tcpBridgePort}
                      onChange={(e) => setTcpBridgePort(Number(e.target.value) || 0)}
                      style={{ width: 72, height: 24, padding: "0 6px", border: "1px solid var(--line-2)", borderRadius: 4 }}
                    />
                  </label>
                </div>

                {status?.httpRunning && (
                  <div style={{ display: "flex", flexDirection: "column", gap: 4, fontSize: 11 }}>
                    <div style={{ color: "var(--t2)" }}>局域网任意设备浏览器访问以下地址即可免安装使用，并远程读写本机串口：</div>
                    <div style={{ display: "flex", flexWrap: "wrap", gap: 6 }}>
                      {(status.ips.length ? status.ips : ["127.0.0.1"]).map((ip) => {
                        const url = `http://${ip}:${status.httpPort}`;
                        return (
                          <div
                            key={ip}
                            style={{
                              display: "inline-flex",
                              alignItems: "center",
                              gap: 6,
                              padding: "3px 8px",
                              borderRadius: 5,
                              background: "#fff",
                              border: "1px solid var(--line-2)",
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
                    {status.tcpRunning && (
                      <div style={{ color: "var(--t3)", fontFamily: "var(--mono)" }}>
                        TCP 串口透传地址：{status.ips.map((ip) => `tcp://${ip}:${status.tcpPort}`).join(" / ")}
                      </div>
                    )}
                  </div>
                )}
              </>
            ) : (
              <div style={{ fontSize: 11, color: "var(--t2)" }}>
                在任意一台连着串口硬件的 Windows 电脑上打开 SerialMind 桌面端 → 点右上角「局域网」启动服务后，局域网内所有浏览器均可访问。
              </div>
            )}
          </div>

          {/* 二、连接远程局域网主机 */}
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
              2. 连接局域网内其他 SerialMind 主机（同步协议用例 / 远程共享串口）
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
                测试并刷新端口
              </button>
              <button className="btn btn-primary" disabled={busy} onClick={() => void handleConnectRemoteAttach()}>
                连接主机当前串口
              </button>
            </div>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap" }}>
              <button className="btn" disabled={busy} onClick={() => void handlePull("merge")}>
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
