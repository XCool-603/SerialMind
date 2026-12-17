/**
 * 串口 & 局域网传输适配层（五合一）：
 * 1. Tauri 桌面版：本地系统 COM / tty 串口
 * 2. Tauri / 局域网 TCP 客户端：`tcp://ip:port`（直连串口服务器/ESP32/USR-TCP232）
 * 3. 局域网共享串口代理：通过桌面主机开启的局域网服务远程读写主板串口（浏览器/其他电脑免装驱动）
 * 4. 浏览器直连：Web Serial API（localhost / HTTPS）
 * 5. 模拟设备：回环调试（__mock__）
 */

export interface PortEntry {
  name: string;
  detail: string;
}

export function isTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

export function isSerialSupported(): boolean {
  if (isTauri()) return true;
  if (typeof window !== "undefined") return true; // 至少支持模拟设备 / 局域网远程串口
  return typeof navigator !== "undefined" && "serial" in navigator;
}

export function hasWebSerial(): boolean {
  return typeof navigator !== "undefined" && "serial" in navigator;
}

async function tauriInvoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  const { invoke } = await import("@tauri-apps/api/core");
  return invoke<T>(cmd, args);
}

async function tauriListen(event: string, cb: (payload: unknown) => void): Promise<() => void> {
  const { listen } = await import("@tauri-apps/api/event");
  return listen(event, (e) => cb(e.payload));
}

interface SerialLike {
  open(opts: Record<string, unknown>): Promise<void>;
  close(): Promise<void>;
  readable: ReadableStream<Uint8Array> | null;
  writable: WritableStream<Uint8Array> | null;
  getInfo?(): { usbVendorId?: number; usbProductId?: number };
}

let tauriUnlisten: (() => void) | null = null;
let tauriUnlistenClosed: (() => void) | null = null;
let opened = false;

/* ---------------- 模拟串口（无硬件调试/自检用） ---------------- */

export const MOCK_PORT = "__mock__";
export const WEB_SERIAL_PORT = "__webserial__";
export const LAN_ATTACH_PORT = "__attach__";
export const LAN_HOST_PORT_PREFIX = "__host__:";
let mockHandler: DataHandler | null = null;

/* ---------------- TCP 目标记录 ---------------- */

const TCP_STORAGE_KEY = "serialmind.tcpTargets";
const LAN_REMOTE_KEY = "serialmind.lanRemoteBase";

export function loadTcpTargets(): string[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = localStorage.getItem(TCP_STORAGE_KEY);
    const arr = raw ? JSON.parse(raw) : [];
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === "string" && x.startsWith("tcp://")) : [];
  } catch {
    return [];
  }
}

export function saveTcpTarget(target: string) {
  const norm = target.startsWith("tcp://") ? target : `tcp://${target}`;
  const prev = loadTcpTargets().filter((x) => x !== norm);
  const next = [norm, ...prev].slice(0, 8);
  try {
    localStorage.setItem(TCP_STORAGE_KEY, JSON.stringify(next));
  } catch {
    /* noop */
  }
}

export function getLanRemoteBase(): string {
  if (typeof window === "undefined") return "";
  try {
    const saved = localStorage.getItem(LAN_REMOTE_KEY);
    if (saved) return saved.replace(/\/+$/, "");
  } catch {
    /* noop */
  }
  return "";
}

export function setLanRemoteBase(url: string) {
  if (typeof window === "undefined") return;
  const clean = url.trim().replace(/\/+$/, "");
  try {
    if (clean) localStorage.setItem(LAN_REMOTE_KEY, clean);
    else localStorage.removeItem(LAN_REMOTE_KEY);
  } catch {
    /* noop */
  }
}

/** 获取当前可用的局域网主机 HTTP API 基址（浏览器访问内置 LAN 服务时返回同源 ""；否则返回已配置的远程地址） */
export function resolveLanApiBase(): string | null {
  const configured = getLanRemoteBase();
  if (configured) return configured;
  if (!isTauri() && typeof window !== "undefined" && /^https?:$/.test(window.location.protocol)) {
    // 浏览器访问内置 HTTP 服务时走同源相对路径
    return "";
  }
  return null;
}

export interface LanInfo {
  ok?: boolean;
  app?: string;
  version?: string;
  connected?: boolean;
  portName?: string;
  httpPort?: number;
  httpsRunning?: boolean;
  httpsPort?: number;
  tcpPort?: number;
  workspaceSeq?: number;
  hasWorkspace?: boolean;
  ips?: string[];
}

export async function fetchLanInfo(base: string): Promise<LanInfo | null> {
  try {
    const resp = await fetch(`${base}/api/info`, { signal: AbortSignal.timeout(1200) });
    if (!resp.ok) return null;
    const ct = resp.headers.get("content-type") ?? "";
    if (!ct.includes("application/json")) return null;
    const j = (await resp.json()) as LanInfo;
    if (j?.app === "SerialMind" || (j?.ok === true && Array.isArray(j?.ips))) {
      return j;
    }
    return null;
  } catch {
    return null;
  }
}

export async function probeLanServer(base: string): Promise<boolean> {
  return (await fetchLanInfo(base)) !== null;
}

/* ---------------- 局域网 HTTP 串口代理（可选共享主机端口） ---------------- */

let lanActiveBase: string | null = null;
let lanActiveAttached = false;
let lanPollTimer: ReturnType<typeof setInterval> | null = null;
let lanLastSeq = 0;

function stopLanPoll() {
  if (lanPollTimer) {
    clearInterval(lanPollTimer);
    lanPollTimer = null;
  }
  lanActiveBase = null;
  lanActiveAttached = false;
}

/* ---------------- 浏览器（Web Serial） ---------------- */

let webPort: SerialLike | null = null;
let webReader: ReadableStreamDefaultReader<Uint8Array> | null = null;
let keepReading = false;

/* ---------------- 对外接口 ---------------- */

export type DataHandler = (bytes: number[]) => void;

export async function listPorts(includeLanHost = false): Promise<PortEntry[]> {
  const tcpEntries: PortEntry[] = loadTcpTargets().map((t) => ({
    name: t,
    detail: "TCP 串口服务器（局域网直连）",
  }));

  if (isTauri()) {
    const ports = await tauriInvoke<{ name: string; kind: string; detail: string }[]>("list_ports");
    const list = ports.map((p) => ({ name: p.name, detail: p.detail }));
    return [...list, ...tcpEntries];
  }

  // 仅当用户显式选择「控调试主机」时，才去拉取调试主机上的 COM 口与共享串口
  if (includeLanHost) {
    const base = resolveLanApiBase();
    if (base !== null) {
      const [info, hostPorts] = await Promise.all([
        fetchLanInfo(base),
        fetch(`${base}/api/serial/ports`, { signal: AbortSignal.timeout(1500) })
          .then(async (r) => (r.ok ? ((await r.json()) as { name: string; detail?: string }[]) : []))
          .catch(() => []),
      ]);
      const out: PortEntry[] = [];
      if (info?.connected && info.portName) {
        out.push({
          name: LAN_ATTACH_PORT,
          detail: `镜像主机当前打开的串口 (${info.portName})`,
        });
      }
      for (const hp of hostPorts) {
        out.push({
          name: `${LAN_HOST_PORT_PREFIX}${hp.name}`,
          detail: hp.detail ? `调试主机 · ${hp.detail}` : "调试主机串口",
        });
      }
      return [...out, ...tcpEntries];
    }
  }

  // 默认模式：严格只控当前用户自己电脑的本机串口（Web Serial），绝不混入主机端口
  const webList: PortEntry[] = [
    {
      name: WEB_SERIAL_PORT,
      detail: hasWebSerial()
        ? "选择本机 COM 口（浏览器 Web Serial）"
        : "需使用 https:// 打开本页面以选择本机 COM 口",
    },
  ];
  if (hasWebSerial()) {
    try {
      const nav = navigator as unknown as { serial: { getPorts: () => Promise<SerialLike[]> } };
      const ports = await Promise.race([
        nav.serial.getPorts(),
        new Promise<SerialLike[]>((resolve) => setTimeout(() => resolve([]), 400)),
      ]);
      ports.forEach((p, i) => {
        const info = p.getInfo?.() ?? {};
        const vid = info.usbVendorId?.toString(16).toUpperCase().padStart(4, "0") ?? "----";
        const pid = info.usbProductId?.toString(16).toUpperCase().padStart(4, "0") ?? "----";
        webList.unshift({ name: `WebSerial-${i + 1}`, detail: `本机已授权 USB ${vid}:${pid}` });
      });
    } catch {
      /* noop */
    }
  }
  return [...webList, ...tcpEntries];
}

export interface SerialOpts {
  path?: string;
  baud: number;
  dataBits?: number;
  stopBits?: number;
  parity?: "none" | "odd" | "even";
  flowControl?: "none" | "hardware" | "software";
}

function parseTcpTarget(path: string): { host: string; port: number } {
  const raw = path.slice("tcp://".length).trim();
  const lastColon = raw.lastIndexOf(":");
  if (lastColon <= 0) throw new Error(`TCP 地址格式应为 tcp://IP:端口，当前为 ${path}`);
  const host = raw.slice(0, lastColon).trim();
  const port = Number(raw.slice(lastColon + 1).trim());
  if (!host || !Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`TCP 端口号无效：${path}`);
  }
  return { host, port };
}

async function connectLanRemote(
  base: string,
  opts: SerialOpts,
  onData: DataHandler,
  onClosed?: () => void,
): Promise<string> {
  const rawPath = opts.path || LAN_ATTACH_PORT;
  const path = rawPath.startsWith(LAN_HOST_PORT_PREFIX) ? rawPath.slice(LAN_HOST_PORT_PREFIX.length) : rawPath;
  const resp = await fetch(`${base}/api/serial/open`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      path,
      baud: opts.baud,
      dataBits: opts.dataBits ?? 8,
      stopBits: opts.stopBits ?? 1,
      parity: opts.parity ?? "none",
      flowControl: opts.flowControl ?? "none",
    }),
  });
  const data = (await resp.json()) as { ok?: boolean; name?: string; error?: string; attached?: boolean };
  if (!resp.ok || !data.ok) {
    throw new Error(data.error || `连接局域网主机串口失败（HTTP ${resp.status}）`);
  }

  // 先取一次最新 seq，避免回放历史缓冲
  try {
    const p0 = await fetch(`${base}/api/serial/poll?since=0`);
    if (p0.ok) {
      const j0 = (await p0.json()) as { seq?: number };
      lanLastSeq = j0.seq ?? 0;
    } else {
      lanLastSeq = 0;
    }
  } catch {
    lanLastSeq = 0;
  }

  stopLanPoll();
  lanActiveBase = base;
  lanActiveAttached = !!data.attached || path === LAN_ATTACH_PORT;
  opened = true;

  let failCount = 0;
  lanPollTimer = setInterval(async () => {
    try {
      const r = await fetch(`${base}/api/serial/poll?since=${lanLastSeq}`, {
        signal: AbortSignal.timeout(1500),
      });
      if (!r.ok) {
        failCount++;
        if (failCount >= 10) {
          stopLanPoll();
          opened = false;
          onClosed?.();
        }
        return;
      }
      failCount = 0;
      const body = (await r.json()) as { seq: number; connected: boolean; chunks: number[][] };
      if (typeof body.seq === "number" && body.seq > lanLastSeq) {
        lanLastSeq = body.seq;
      }
      if (Array.isArray(body.chunks)) {
        for (const chunk of body.chunks) {
          if (chunk.length) onData(chunk);
        }
      }
      if (!body.connected) {
        stopLanPoll();
        opened = false;
        onClosed?.();
      }
    } catch {
      failCount++;
      if (failCount >= 10) {
        stopLanPoll();
        opened = false;
        onClosed?.();
      }
    }
  }, 30);

  return `LAN:${data.name || path}`;
}

export async function connectSerial(
  opts: SerialOpts,
  onData: DataHandler,
  onClosed?: () => void,
): Promise<string> {
  const path = opts.path ?? "";

  if (isTauri()) {
    if (!path) throw new Error("请先选择端口");

    // 如果选了远程局域网镜像，或配置了远程局域网且选了远程主机入口
    if (path === LAN_ATTACH_PORT) {
      const remoteBase = getLanRemoteBase();
      if (!remoteBase) throw new Error("请先在「局域网」面板配置主机 IP:端口");
      return connectLanRemote(remoteBase, opts, onData, onClosed);
    }

    if (path.startsWith("tcp://")) {
      const { host, port } = parseTcpTarget(path);
      saveTcpTarget(path);
      const name = await tauriInvoke<string>("open_tcp", { host, port });
      if (tauriUnlisten) tauriUnlisten();
      if (tauriUnlistenClosed) tauriUnlistenClosed();
      tauriUnlisten = await tauriListen("serial://data", (payload) => {
        if (Array.isArray(payload)) onData(payload as number[]);
      });
      tauriUnlistenClosed = await tauriListen("serial://closed", () => {
        opened = false;
        onClosed?.();
      });
      opened = true;
      return name;
    }

    const name = await tauriInvoke<string>("open_port", {
      path,
      baud: opts.baud,
      dataBits: opts.dataBits ?? 8,
      stopBits: opts.stopBits ?? 1,
      parity: opts.parity ?? "none",
      flowControl: opts.flowControl ?? "none",
    });
    if (tauriUnlisten) tauriUnlisten();
    if (tauriUnlistenClosed) tauriUnlistenClosed();
    tauriUnlisten = await tauriListen("serial://data", (payload) => {
      if (Array.isArray(payload)) onData(payload as number[]);
    });
    tauriUnlistenClosed = await tauriListen("serial://closed", () => {
      opened = false;
      onClosed?.();
    });
    opened = true;
    return name;
  }

  // 非 Tauri（局域网浏览器 / Web 版）：仅当明确切换「控调试主机」或选择 tcp:// 时走远程，其余一律打开客户端本机串口（Web Serial）
  if (path === LAN_ATTACH_PORT || path.startsWith(LAN_HOST_PORT_PREFIX) || path.startsWith("tcp://")) {
    const lanBase = resolveLanApiBase();
    if (lanBase !== null && (await probeLanServer(lanBase))) {
      if (path.startsWith("tcp://")) saveTcpTarget(path);
      return await connectLanRemote(lanBase, opts, onData, onClosed);
    }
    throw new Error("未检测到局域网调试主机服务，无法连接主机串口");
  }

  if (!hasWebSerial()) {
    if (typeof window !== "undefined" && !window.isSecureContext) {
      const info = await fetchLanInfo("");
      const httpsPort = info?.httpsRunning && info.httpsPort ? info.httpsPort : 8443;
      const httpsUrl = `https://${window.location.hostname}:${httpsPort}`;
      throw new Error(
        `浏览器安全限制：当前 HTTP 地址无法读取本机串口，请改用 HTTPS 地址打开：${httpsUrl}（点「高级 → 继续前往」后即可选本机 COM 口）`,
      );
    }
    throw new Error("当前浏览器不支持 Web Serial（请使用最新版 Chrome / Edge 打开，或使用 SerialMind 桌面端）");
  }

  const nav = navigator as unknown as {
    serial: {
      getPorts: () => Promise<(SerialLike & EventTarget)[]>;
      requestPort: () => Promise<SerialLike & EventTarget>;
    };
  };
  let chosen: (SerialLike & EventTarget) | undefined;
  const m = path.match(/^WebSerial-(\d+)$/);
  if (m) {
    const granted = await nav.serial.getPorts();
    chosen = granted[Number(m[1]) - 1];
  }
  if (!chosen) {
    chosen = await nav.serial.requestPort();
  }
  webPort = chosen;
  await webPort.open({
    baudRate: opts.baud,
    dataBits: opts.dataBits ?? 8,
    stopBits: opts.stopBits ?? 1,
    parity: opts.parity ?? "none",
    flowControl: opts.flowControl ?? "none",
    bufferSize: 65536,
  });
  const onDisconnect = () => {
    keepReading = false;
    opened = false;
    webPort = null;
    onClosed?.();
  };
  chosen.addEventListener?.("disconnect", onDisconnect, { once: true });
  keepReading = true;
  opened = true;
  void webReadLoop(onData);
  const info = webPort.getInfo?.() ?? {};
  const label =
    info.usbVendorId !== undefined
      ? `本机串口 (USB ${info.usbVendorId.toString(16).toUpperCase().padStart(4, "0")}:${(info.usbProductId ?? 0).toString(16).toUpperCase().padStart(4, "0")})`
      : "本机串口 (Web Serial)";
  return label;
}

async function webReadLoop(onData: DataHandler) {
  if (!webPort?.readable) return;
  webReader = webPort.readable.getReader();
  try {
    while (keepReading) {
      const { value, done } = await webReader.read();
      if (done) break;
      if (value && value.length) onData(Array.from(value));
    }
  } catch {
    /* 断开时忽略 */
  } finally {
    try {
      webReader?.releaseLock();
    } catch {
      /* noop */
    }
    webReader = null;
  }
}

export async function connectMock(baud: number, onData: DataHandler): Promise<string> {
  mockHandler = onData;
  opened = true;
  return `模拟设备（回环）@ ${baud}`;
}

export async function writeSerial(bytes: number[]): Promise<void> {
  if (mockHandler) {
    setTimeout(() => mockHandler?.(bytes.slice()), 10);
    return;
  }
  if (lanActiveBase !== null) {
    const resp = await fetch(`${lanActiveBase}/api/serial/write`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ bytes }),
    });
    if (!resp.ok) {
      const j = (await resp.json().catch(() => ({}))) as { error?: string };
      throw new Error(j.error || `局域网写入失败（HTTP ${resp.status}）`);
    }
    return;
  }
  if (isTauri()) {
    await tauriInvoke("write_port", { data: bytes });
    return;
  }
  if (!webPort?.writable) throw new Error("串口未打开");
  const writer = webPort.writable.getWriter();
  try {
    await writer.write(new Uint8Array(bytes));
  } finally {
    writer.releaseLock();
  }
}

export async function disconnectSerial(): Promise<void> {
  if (mockHandler) {
    mockHandler = null;
    opened = false;
    return;
  }
  if (lanActiveBase !== null) {
    const base = lanActiveBase;
    const attached = lanActiveAttached;
    stopLanPoll();
    if (!attached) {
      await fetch(`${base}/api/serial/close`, { method: "POST" }).catch(() => {});
    }
    opened = false;
    return;
  }
  if (isTauri()) {
    if (tauriUnlisten) {
      tauriUnlisten();
      tauriUnlisten = null;
    }
    if (tauriUnlistenClosed) {
      tauriUnlistenClosed();
      tauriUnlistenClosed = null;
    }
    await tauriInvoke("close_port");
    opened = false;
    return;
  }
  keepReading = false;
  try {
    await webReader?.cancel();
  } catch {
    /* noop */
  }
  try {
    await webPort?.close();
  } catch {
    /* noop */
  }
  webPort = null;
  opened = false;
}

export function isOpen(): boolean {
  return opened;
}
