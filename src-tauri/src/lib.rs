use std::collections::VecDeque;
use std::io::{ErrorKind, Read, Write};
use std::net::{IpAddr, Ipv4Addr, Shutdown, SocketAddr, TcpListener, TcpStream, ToSocketAddrs, UdpSocket};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use ring::rand::SystemRandom;
use ring::signature::{EcdsaKeyPair, KeyPair, ECDSA_P256_SHA256_ASN1_SIGNING};
use rustls::pki_types::{CertificateDer, PrivateKeyDer, PrivatePkcs8KeyDer};
use rustls::{ServerConfig, ServerConnection, StreamOwned};
use serde::{Deserialize, Serialize};
use serialport::{ClearBuffer, SerialPort, SerialPortType};
use tauri::{AppHandle, Emitter, Manager, State};

enum ActiveTransport {
    Serial(Box<dyn SerialPort>),
    Tcp(TcpStream),
}

impl ActiveTransport {
    fn write_bytes(&mut self, data: &[u8]) -> std::io::Result<()> {
        match self {
            ActiveTransport::Serial(p) => p.write_all(data),
            ActiveTransport::Tcp(s) => s.write_all(data),
        }
    }

    fn shutdown(&mut self) {
        match self {
            ActiveTransport::Serial(p) => {
                let _ = p.clear(ClearBuffer::All);
            }
            ActiveTransport::Tcp(s) => {
                let _ = s.shutdown(Shutdown::Both);
            }
        }
    }
}

#[derive(Clone, Serialize)]
struct RxChunk {
    seq: u64,
    bytes: Vec<u8>,
}

struct LanShared {
    http_running: AtomicBool,
    http_stop: Mutex<Option<Arc<AtomicBool>>>,
    http_port: Mutex<u16>,
    https_running: AtomicBool,
    https_stop: Mutex<Option<Arc<AtomicBool>>>,
    https_port: Mutex<u16>,
    tcp_running: AtomicBool,
    tcp_stop: Mutex<Option<Arc<AtomicBool>>>,
    tcp_port: Mutex<u16>,
    workspace_json: Mutex<String>,
    workspace_seq: AtomicU64,
    rx_seq: AtomicU64,
    rx_ring: Mutex<VecDeque<RxChunk>>,
    bridge_clients: Mutex<Vec<TcpStream>>,
}

impl Default for LanShared {
    fn default() -> Self {
        Self {
            http_running: AtomicBool::new(false),
            http_stop: Mutex::new(None),
            http_port: Mutex::new(8088),
            https_running: AtomicBool::new(false),
            https_stop: Mutex::new(None),
            https_port: Mutex::new(8443),
            tcp_running: AtomicBool::new(false),
            tcp_stop: Mutex::new(None),
            tcp_port: Mutex::new(0),
            workspace_json: Mutex::new("{}".to_string()),
            workspace_seq: AtomicU64::new(0),
            rx_seq: AtomicU64::new(0),
            rx_ring: Mutex::new(VecDeque::with_capacity(512)),
            bridge_clients: Mutex::new(Vec::new()),
        }
    }
}

impl LanShared {
    fn push_rx(&self, bytes: &[u8]) {
        if bytes.is_empty() {
            return;
        }
        let seq = self.rx_seq.fetch_add(1, Ordering::SeqCst) + 1;
        if let Ok(mut ring) = self.rx_ring.lock() {
            if ring.len() >= 500 {
                ring.pop_front();
            }
            ring.push_back(RxChunk {
                seq,
                bytes: bytes.to_vec(),
            });
        }
        if let Ok(mut clients) = self.bridge_clients.lock() {
            clients.retain_mut(|c| c.write_all(bytes).is_ok());
        }
    }
}

/// 串口/TCP 写句柄与读线程状态（跨桌面端口、TCP 透传及局域网代理共享）
struct SerialState {
    transport: Arc<Mutex<Option<ActiveTransport>>>,
    alive: Mutex<Option<Arc<AtomicBool>>>,
    port_name: Arc<Mutex<String>>,
    lan: Arc<LanShared>,
}

impl Default for SerialState {
    fn default() -> Self {
        Self {
            transport: Arc::new(Mutex::new(None)),
            alive: Mutex::new(None),
            port_name: Arc::new(Mutex::new(String::new())),
            lan: Arc::new(LanShared::default()),
        }
    }
}

#[derive(Serialize)]
struct PortInfo {
    name: String,
    kind: String,
    detail: String,
}

#[derive(Serialize)]
struct HttpResp {
    status: u16,
    body: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LanStatus {
    http_running: bool,
    http_port: u16,
    https_running: bool,
    https_port: u16,
    tcp_running: bool,
    tcp_port: u16,
    ips: Vec<String>,
    port_name: String,
    connected: bool,
}

fn collect_local_ips() -> Vec<String> {
    let mut ips: Vec<String> = Vec::new();
    if let Ok(sock) = UdpSocket::bind("0.0.0.0:0") {
        if sock.connect("8.8.8.8:80").is_ok() {
            if let Ok(addr) = sock.local_addr() {
                if let IpAddr::V4(v4) = addr.ip() {
                    if !v4.is_loopback() {
                        ips.push(v4.to_string());
                    }
                }
            }
        }
    }
    if let Ok(host) = std::env::var("COMPUTERNAME").or_else(|_| std::env::var("HOSTNAME")) {
        if let Ok(addrs) = format!("{host}:0").to_socket_addrs() {
            for a in addrs {
                if let IpAddr::V4(v4) = a.ip() {
                    let s = v4.to_string();
                    if !v4.is_loopback() && !s.starts_with("169.254.") && !ips.contains(&s) {
                        ips.push(s);
                    }
                }
            }
        }
    }
    if ips.is_empty() {
        ips.push("127.0.0.1".to_string());
    }
    ips
}

fn build_lan_status(state: &SerialState) -> LanStatus {
    let http_running = state.lan.http_running.load(Ordering::SeqCst);
    let https_running = state.lan.https_running.load(Ordering::SeqCst);
    let tcp_running = state.lan.tcp_running.load(Ordering::SeqCst);
    let http_port = *state.lan.http_port.lock().unwrap_or_else(|e| e.into_inner());
    let https_port = *state.lan.https_port.lock().unwrap_or_else(|e| e.into_inner());
    let tcp_port = *state.lan.tcp_port.lock().unwrap_or_else(|e| e.into_inner());
    let port_name = state.port_name.lock().unwrap_or_else(|e| e.into_inner()).clone();
    let connected = state
        .transport
        .lock()
        .map(|g| g.is_some())
        .unwrap_or(false);
    LanStatus {
        http_running,
        http_port,
        https_running,
        https_port,
        tcp_running,
        tcp_port,
        ips: collect_local_ips(),
        port_name,
        connected,
    }
}

fn stop_active_transport(state: &SerialState) {
    if let Ok(mut flag_guard) = state.alive.lock() {
        if let Some(old_flag) = flag_guard.take() {
            old_flag.store(false, Ordering::SeqCst);
        }
    }
    if let Ok(mut guard) = state.transport.lock() {
        if let Some(mut old) = guard.take() {
            old.shutdown();
        }
    }
    if let Ok(mut pn) = state.port_name.lock() {
        pn.clear();
    }
}

fn spawn_reader_loop<R: Read + Send + 'static>(
    app: AppHandle,
    mut reader: R,
    label: String,
    alive: Arc<AtomicBool>,
    transport: Arc<Mutex<Option<ActiveTransport>>>,
    port_name: Arc<Mutex<String>>,
    lan: Arc<LanShared>,
) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 8192];
        let mut unexpected_close = false;
        while alive.load(Ordering::SeqCst) {
            match reader.read(&mut buf) {
                Ok(0) => {
                    unexpected_close = true;
                    break;
                }
                Ok(n) => {
                    let slice = &buf[..n];
                    lan.push_rx(slice);
                    let _ = app.emit("serial://data", slice.to_vec());
                }
                Err(ref e) if e.kind() == ErrorKind::TimedOut || e.kind() == ErrorKind::WouldBlock => {}
                Err(ref e) if e.kind() == ErrorKind::Interrupted => {}
                Err(_) => {
                    unexpected_close = true;
                    break;
                }
            }
        }
        if unexpected_close && alive.load(Ordering::SeqCst) {
            if let Ok(mut g) = transport.lock() {
                *g = None;
            }
            if let Ok(mut pn) = port_name.lock() {
                pn.clear();
            }
            let _ = app.emit("serial://closed", label);
        }
    });
}

fn do_open_serial(
    app: &AppHandle,
    state: &SerialState,
    path: String,
    baud: u32,
    data_bits: Option<u8>,
    stop_bits: Option<u8>,
    parity: Option<String>,
    flow_control: Option<String>,
) -> Result<String, String> {
    stop_active_transport(state);

    let db = match data_bits.unwrap_or(8) {
        5 => serialport::DataBits::Five,
        6 => serialport::DataBits::Six,
        7 => serialport::DataBits::Seven,
        _ => serialport::DataBits::Eight,
    };
    let sb = match stop_bits.unwrap_or(1) {
        2 => serialport::StopBits::Two,
        _ => serialport::StopBits::One,
    };
    let par = match parity.as_deref().unwrap_or("none") {
        "odd" => serialport::Parity::Odd,
        "even" => serialport::Parity::Even,
        _ => serialport::Parity::None,
    };
    let fc = match flow_control.as_deref().unwrap_or("none") {
        "hardware" => serialport::FlowControl::Hardware,
        "software" => serialport::FlowControl::Software,
        _ => serialport::FlowControl::None,
    };

    let port = serialport::new(&path, baud)
        .data_bits(db)
        .parity(par)
        .stop_bits(sb)
        .flow_control(fc)
        .timeout(Duration::from_millis(50))
        .open()
        .map_err(|e| format!("打开 {path} 失败：{e}"))?;

    let reader = port.try_clone().map_err(|e| e.to_string())?;
    {
        let mut guard = state.transport.lock().map_err(|e| e.to_string())?;
        *guard = Some(ActiveTransport::Serial(port));
    }
    if let Ok(mut pn) = state.port_name.lock() {
        *pn = path.clone();
    }

    let alive = Arc::new(AtomicBool::new(true));
    if let Ok(mut flag_guard) = state.alive.lock() {
        *flag_guard = Some(alive.clone());
    }

    spawn_reader_loop(
        app.clone(),
        reader,
        path.clone(),
        alive,
        state.transport.clone(),
        state.port_name.clone(),
        state.lan.clone(),
    );

    Ok(path)
}

/// 走 Rust 侧发 HTTP，绕开 WebView 的 CORS 限制（第三方中转站通常不给 CORS 头）
#[tauri::command]
async fn ai_http(
    url: String,
    method: Option<String>,
    api_key: String,
    body: Option<String>,
    timeout_ms: Option<u64>,
) -> Result<HttpResp, String> {
    let ms = timeout_ms.unwrap_or(60_000).clamp(5_000, 180_000);
    let client = reqwest::Client::builder()
        .timeout(Duration::from_millis(ms))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败：{e}"))?;
    let is_get = method.as_deref().unwrap_or("POST").eq_ignore_ascii_case("GET");
    let mut req = if is_get {
        client.get(&url)
    } else {
        client.post(&url).header("Content-Type", "application/json")
    };
    req = req.header("Accept", "application/json");
    if !api_key.trim().is_empty() {
        req = req.header("Authorization", format!("Bearer {}", api_key.trim()));
    }
    if let Some(b) = body {
        req = req.body(b);
    }
    let res = req.send().await.map_err(|e| {
        if e.is_timeout() {
            format!("请求超时（{ms}ms 无响应）：{url}")
        } else {
            format!("请求失败：{e}")
        }
    })?;
    let status = res.status().as_u16();
    let text = res.text().await.map_err(|e| format!("读取响应失败：{e}"))?;
    Ok(HttpResp { status, body: text })
}

fn enum_ports_internal() -> Result<Vec<PortInfo>, String> {
    let ports = serialport::available_ports().map_err(|e| e.to_string())?;
    Ok(ports
        .into_iter()
        .map(|p| {
            let (kind, detail) = match &p.port_type {
                SerialPortType::UsbPort(info) => (
                    "usb".to_string(),
                    format!(
                        "{} VID:{:04X} PID:{:04X}",
                        info.product.clone().unwrap_or_else(|| "USB-SERIAL".into()),
                        info.vid,
                        info.pid
                    ),
                ),
                SerialPortType::BluetoothPort => ("bluetooth".to_string(), "蓝牙串口".to_string()),
                SerialPortType::PciPort => ("pci".to_string(), "PCI 串口".to_string()),
                SerialPortType::Unknown => ("unknown".to_string(), "未知设备".to_string()),
            };
            PortInfo {
                name: p.port_name,
                kind,
                detail,
            }
        })
        .collect())
}

#[tauri::command]
fn list_ports() -> Result<Vec<PortInfo>, String> {
    enum_ports_internal()
}

#[tauri::command]
fn open_port(
    app: AppHandle,
    state: State<'_, SerialState>,
    path: String,
    baud: u32,
    data_bits: Option<u8>,
    stop_bits: Option<u8>,
    parity: Option<String>,
    flow_control: Option<String>,
) -> Result<String, String> {
    do_open_serial(&app, &state, path, baud, data_bits, stop_bits, parity, flow_control)
}

#[tauri::command]
fn open_tcp(
    app: AppHandle,
    state: State<'_, SerialState>,
    host: String,
    port: u16,
) -> Result<String, String> {
    stop_active_transport(&state);

    let target = format!("{}:{}", host.trim(), port);
    let addr: SocketAddr = target
        .to_socket_addrs()
        .map_err(|e| format!("无法解析地址 {target}：{e}"))?
        .next()
        .ok_or_else(|| format!("地址 {target} 无可用 IP"))?;

    let stream = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
        .map_err(|e| format!("连接 {target} 失败：{e}"))?;
    let _ = stream.set_nodelay(true);
    let _ = stream.set_read_timeout(Some(Duration::from_millis(50)));
    let reader = stream.try_clone().map_err(|e| e.to_string())?;

    let label = format!("tcp://{target}");
    {
        let mut guard = state.transport.lock().map_err(|e| e.to_string())?;
        *guard = Some(ActiveTransport::Tcp(stream));
    }
    if let Ok(mut pn) = state.port_name.lock() {
        *pn = label.clone();
    }

    let alive = Arc::new(AtomicBool::new(true));
    if let Ok(mut flag_guard) = state.alive.lock() {
        *flag_guard = Some(alive.clone());
    }

    spawn_reader_loop(
        app,
        reader,
        label.clone(),
        alive,
        state.transport.clone(),
        state.port_name.clone(),
        state.lan.clone(),
    );

    Ok(label)
}

#[tauri::command]
fn write_port(state: State<'_, SerialState>, data: Vec<u8>) -> Result<(), String> {
    let mut guard = state.transport.lock().map_err(|e| e.to_string())?;
    match guard.as_mut() {
        Some(t) => t.write_bytes(&data).map_err(|e| e.to_string()),
        None => Err("串口/网络端口未打开".into()),
    }
}

#[tauri::command]
fn close_port(state: State<'_, SerialState>) -> Result<(), String> {
    stop_active_transport(&state);
    Ok(())
}

#[tauri::command]
fn get_local_ips() -> Vec<String> {
    collect_local_ips()
}

#[tauri::command]
fn lan_status(state: State<'_, SerialState>) -> LanStatus {
    build_lan_status(&state)
}

#[tauri::command]
fn lan_sync_workspace(state: State<'_, SerialState>, json: String) -> Result<u64, String> {
    let mut guard = state.lan.workspace_json.lock().map_err(|e| e.to_string())?;
    if *guard == json {
        return Ok(state.lan.workspace_seq.load(Ordering::SeqCst));
    }
    *guard = json;
    let seq = state.lan.workspace_seq.fetch_add(1, Ordering::SeqCst) + 1;
    Ok(seq)
}

fn mime_for_path(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".html") {
        "text/html; charset=utf-8"
    } else if lower.ends_with(".js") || lower.ends_with(".mjs") {
        "application/javascript; charset=utf-8"
    } else if lower.ends_with(".css") {
        "text/css; charset=utf-8"
    } else if lower.ends_with(".wasm") {
        "application/wasm"
    } else if lower.ends_with(".woff2") {
        "font/woff2"
    } else if lower.ends_with(".svg") {
        "image/svg+xml"
    } else if lower.ends_with(".png") {
        "image/png"
    } else if lower.ends_with(".ico") {
        "image/x-icon"
    } else if lower.ends_with(".json") {
        "application/json; charset=utf-8"
    } else {
        "application/octet-stream"
    }
}

fn read_asset_bytes(app: &AppHandle, req_path: &str) -> Option<(Vec<u8>, String)> {
    let clean = req_path.trim_start_matches('/');
    let rel = if clean.is_empty() { "index.html" } else { clean };
    if let Some(asset) = app.asset_resolver().get(rel.to_string()) {
        return Some((asset.bytes, asset.mime_type));
    }
    // 开发模式下若 asset_resolver 未内嵌 dist，兜底尝试读取工作目录下的 dist/
    let candidates = [
        PathBuf::from("dist").join(rel),
        PathBuf::from("..").join("dist").join(rel),
    ];
    for p in candidates {
        if let Ok(bytes) = std::fs::read(&p) {
            return Some((bytes, mime_for_path(rel).to_string()));
        }
    }
    None
}

fn der_tlv(tag: u8, body: &[u8]) -> Vec<u8> {
    let mut out = Vec::with_capacity(4 + body.len());
    out.push(tag);
    let len = body.len();
    if len < 128 {
        out.push(len as u8);
    } else if len <= 255 {
        out.push(0x81);
        out.push(len as u8);
    } else {
        out.push(0x82);
        out.push((len >> 8) as u8);
        out.push(len as u8);
    }
    out.extend_from_slice(body);
    out
}

fn der_seq(parts: &[&[u8]]) -> Vec<u8> {
    let mut inner = Vec::new();
    for p in parts {
        inner.extend_from_slice(p);
    }
    der_tlv(0x30, &inner)
}

fn der_set(parts: &[&[u8]]) -> Vec<u8> {
    let mut inner = Vec::new();
    for p in parts {
        inner.extend_from_slice(p);
    }
    der_tlv(0x31, &inner)
}

fn der_bit_string(bytes: &[u8]) -> Vec<u8> {
    let mut inner = Vec::with_capacity(1 + bytes.len());
    inner.push(0x00);
    inner.extend_from_slice(bytes);
    der_tlv(0x03, &inner)
}

fn build_self_signed_tls_config(ips: &[String]) -> Result<Arc<ServerConfig>, String> {
    let rng = SystemRandom::new();
    let pkcs8 = EcdsaKeyPair::generate_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, &rng)
        .map_err(|e| format!("生成 HTTPS 密钥失败：{e:?}"))?;
    let kp = EcdsaKeyPair::from_pkcs8(&ECDSA_P256_SHA256_ASN1_SIGNING, pkcs8.as_ref(), &rng)
        .map_err(|e| format!("解析 HTTPS 密钥失败：{e:?}"))?;

    // OIDs: ecdsa-with-SHA256, id-ecPublicKey, prime256v1, CN, subjectAltName
    let oid_ecdsa_sha256: &[u8] = &[0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x04, 0x03, 0x02];
    let oid_ec_pub: &[u8] = &[0x06, 0x07, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x02, 0x01];
    let oid_p256: &[u8] = &[0x06, 0x08, 0x2A, 0x86, 0x48, 0xCE, 0x3D, 0x03, 0x01, 0x07];
    let oid_cn: &[u8] = &[0x06, 0x03, 0x55, 0x04, 0x03];
    let oid_san: &[u8] = &[0x06, 0x03, 0x55, 0x1D, 0x11];

    let version_v3 = der_tlv(0xA0, &der_tlv(0x02, &[2]));
    let serial = der_tlv(0x02, &[0x01, 0x35, 0x79]);
    let sig_alg = der_seq(&[oid_ecdsa_sha256]);

    let cn_val = der_tlv(0x0C, b"SerialMind LAN");
    let atv = der_seq(&[oid_cn, &cn_val]);
    let rdn = der_set(&[&atv]);
    let name = der_seq(&[&rdn]);

    let t_before = der_tlv(0x17, b"250101000000Z");
    let t_after = der_tlv(0x17, b"451231235959Z");
    let validity = der_seq(&[&t_before, &t_after]);

    let spki_alg = der_seq(&[oid_ec_pub, oid_p256]);
    let spki_key = der_bit_string(kp.public_key().as_ref());
    let spki = der_seq(&[&spki_alg, &spki_key]);

    // subjectAltName: DNS:localhost + IP:127.0.0.1 + detected LAN IPs
    let mut san_entries = Vec::new();
    san_entries.push(der_tlv(0x82, b"localhost"));
    san_entries.push(der_tlv(0x87, &Ipv4Addr::new(127, 0, 0, 1).octets()));
    for ip_str in ips {
        if let Ok(ip) = ip_str.parse::<Ipv4Addr>() {
            san_entries.push(der_tlv(0x87, &ip.octets()));
        }
    }
    let mut san_inner = Vec::new();
    for e in &san_entries {
        san_inner.extend_from_slice(e);
    }
    let san_seq = der_tlv(0x30, &san_inner);
    let san_ext_val = der_tlv(0x04, &san_seq);
    let san_ext = der_seq(&[oid_san, &san_ext_val]);
    let exts_seq = der_seq(&[&san_ext]);
    let exts_tag = der_tlv(0xA3, &exts_seq);

    let tbs = der_seq(&[&version_v3, &serial, &sig_alg, &name, &validity, &name, &spki, &exts_tag]);
    let sig = kp
        .sign(&rng, &tbs)
        .map_err(|e| format!("签名 HTTPS 证书失败：{e:?}"))?;
    let sig_bits = der_bit_string(sig.as_ref());
    let cert_der = der_seq(&[&tbs, &sig_alg, &sig_bits]);

    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let cfg = ServerConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| format!("TLS 协议配置失败：{e}"))?
        .with_no_client_auth()
        .with_single_cert(
            vec![CertificateDer::from(cert_der)],
            PrivateKeyDer::Pkcs8(PrivatePkcs8KeyDer::from(pkcs8.as_ref().to_vec())),
        )
        .map_err(|e| format!("构建 TLS 配置失败：{e}"))?;
    Ok(Arc::new(cfg))
}

fn send_http_response<W: Write>(stream: &mut W, status: u16, status_text: &str, content_type: &str, body: &[u8]) {
    let head = format!(
        "HTTP/1.1 {status} {status_text}\r\nContent-Type: {content_type}\r\nContent-Length: {}\r\nAccess-Control-Allow-Origin: *\r\nAccess-Control-Allow-Methods: GET, POST, OPTIONS\r\nAccess-Control-Allow-Headers: Content-Type\r\nCache-Control: no-store\r\nConnection: close\r\n\r\n",
        body.len()
    );
    let _ = stream.write_all(head.as_bytes());
    let _ = stream.write_all(body);
    let _ = stream.flush();
}

fn read_http_request<R: Read>(stream: &mut R) -> Option<(String, String, Vec<u8>)> {
    let mut raw = Vec::with_capacity(4096);
    let mut tmp = [0u8; 4096];
    let mut header_end: Option<usize> = None;

    while header_end.is_none() {
        let n = stream.read(&mut tmp).ok()?;
        if n == 0 {
            return None;
        }
        raw.extend_from_slice(&tmp[..n]);
        if let Some(pos) = raw.windows(4).position(|w| w == b"\r\n\r\n") {
            header_end = Some(pos + 4);
        }
        if raw.len() > 65536 {
            return None;
        }
    }
    let hend = header_end?;
    let head_str = String::from_utf8_lossy(&raw[..hend]);
    let mut lines = head_str.lines();
    let req_line = lines.next()?.trim().to_string();
    let mut parts = req_line.split_whitespace();
    let method = parts.next()?.to_string();
    let target = parts.next()?.to_string();

    let mut content_len: usize = 0;
    for line in lines {
        if let Some((k, v)) = line.split_once(':') {
            if k.trim().eq_ignore_ascii_case("content-length") {
                content_len = v.trim().parse::<usize>().unwrap_or(0).min(16 * 1024 * 1024);
            }
        }
    }

    let mut body = raw[hend..].to_vec();
    while body.len() < content_len {
        let need = (content_len - body.len()).min(8192);
        let n = stream.read(&mut tmp[..need]).ok()?;
        if n == 0 {
            break;
        }
        body.extend_from_slice(&tmp[..n]);
    }
    body.truncate(content_len);
    Some((method, target, body))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct LanSerialOpenBody {
    path: String,
    baud: Option<u32>,
    data_bits: Option<u8>,
    stop_bits: Option<u8>,
    parity: Option<String>,
    flow_control: Option<String>,
}

#[derive(Deserialize)]
struct LanWriteBody {
    bytes: Vec<u8>,
}

fn handle_http_stream<S: Read + Write>(
    app: &AppHandle,
    mut stream: S,
    transport: &Arc<Mutex<Option<ActiveTransport>>>,
    alive: &Arc<Mutex<Option<Arc<AtomicBool>>>>,
    port_name: &Arc<Mutex<String>>,
    lan: &Arc<LanShared>,
) {
    let Some((method, target, body)) = read_http_request(&mut stream) else {
        return;
    };
    if method == "OPTIONS" {
        send_http_response(&mut stream, 204, "No Content", "text/plain", b"");
        return;
    }

    let (path, query) = target.split_once('?').unwrap_or((&target, ""));

    match (method.as_str(), path) {
        ("GET", "/api/info") => {
            let p_name = port_name.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let conn = transport.lock().map(|g| g.is_some()).unwrap_or(false);
            let http_port = *lan.http_port.lock().unwrap_or_else(|e| e.into_inner());
            let https_running = lan.https_running.load(Ordering::SeqCst);
            let https_port = *lan.https_port.lock().unwrap_or_else(|e| e.into_inner());
            let tcp_port = *lan.tcp_port.lock().unwrap_or_else(|e| e.into_inner());
            let ws_seq = lan.workspace_seq.load(Ordering::SeqCst);
            let has_ws = lan
                .workspace_json
                .lock()
                .map(|g| {
                    let t = g.trim();
                    !t.is_empty() && t != "{}"
                })
                .unwrap_or(false);
            let info = serde_json::json!({
                "ok": true,
                "app": "SerialMind",
                "version": env!("CARGO_PKG_VERSION"),
                "connected": conn,
                "portName": p_name,
                "httpPort": http_port,
                "httpsRunning": https_running,
                "httpsPort": https_port,
                "tcpPort": tcp_port,
                "workspaceSeq": ws_seq,
                "hasWorkspace": has_ws,
                "ips": collect_local_ips(),
            });
            send_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", info.to_string().as_bytes());
        }
        ("GET", "/api/workspace") => {
            let ws = lan.workspace_json.lock().unwrap_or_else(|e| e.into_inner()).clone();
            send_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", ws.as_bytes());
        }
        ("POST", "/api/workspace") => {
            let text = String::from_utf8_lossy(&body).to_string();
            if serde_json::from_str::<serde_json::Value>(&text).is_err() {
                send_http_response(&mut stream, 400, "Bad Request", "application/json", br#"{"ok":false,"error":"invalid json"}"#);
                return;
            }
            let seq = {
                if let Ok(mut g) = lan.workspace_json.lock() {
                    if *g != text {
                        *g = text.clone();
                        lan.workspace_seq.fetch_add(1, Ordering::SeqCst) + 1
                    } else {
                        lan.workspace_seq.load(Ordering::SeqCst)
                    }
                } else {
                    lan.workspace_seq.load(Ordering::SeqCst)
                }
            };
            let _ = app.emit("lan://workspace-updated", text);
            let resp = serde_json::json!({"ok": true, "workspaceSeq": seq}).to_string();
            send_http_response(&mut stream, 200, "OK", "application/json", resp.as_bytes());
        }
        ("GET", "/api/serial/ports") => match enum_ports_internal() {
            Ok(list) => {
                let s = serde_json::to_string(&list).unwrap_or_else(|_| "[]".into());
                send_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", s.as_bytes());
            }
            Err(e) => {
                let s = serde_json::json!({"ok": false, "error": e}).to_string();
                send_http_response(&mut stream, 500, "Error", "application/json; charset=utf-8", s.as_bytes());
            }
        },
        ("POST", "/api/serial/open") => {
            let parsed: Result<LanSerialOpenBody, _> = serde_json::from_slice(&body);
            let Ok(req) = parsed else {
                send_http_response(&mut stream, 400, "Bad Request", "application/json", br#"{"ok":false,"error":"bad json"}"#);
                return;
            };
            {
                let has_open = transport.lock().map(|g| g.is_some()).unwrap_or(false);
                let cur_name = port_name.lock().unwrap_or_else(|e| e.into_inner()).clone();
                if has_open && (req.path == "__attach__" || req.path == cur_name) {
                    let ok = serde_json::json!({"ok": true, "name": cur_name, "attached": true}).to_string();
                    send_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", ok.as_bytes());
                    return;
                }
                if req.path == "__attach__" && !has_open {
                    send_http_response(&mut stream, 400, "Bad Request", "application/json; charset=utf-8", r#"{"ok":false,"error":"主机当前未打开任何串口"}"#.as_bytes());
                    return;
                }
            }
            // 打开前清掉旧串口并复用内部打开逻辑
            if let Ok(mut fg) = alive.lock() {
                if let Some(old) = fg.take() {
                    old.store(false, Ordering::SeqCst);
                }
            }
            if let Ok(mut tg) = transport.lock() {
                if let Some(mut old) = tg.take() {
                    old.shutdown();
                }
            }
            if let Some(addr_raw) = req.path.strip_prefix("tcp://") {
                match addr_raw.to_socket_addrs().ok().and_then(|mut it| it.next()) {
                    None => {
                        let err = serde_json::json!({"ok": false, "error": format!("无法解析 TCP 地址：{addr_raw}")}).to_string();
                        send_http_response(&mut stream, 400, "Bad Request", "application/json; charset=utf-8", err.as_bytes());
                    }
                    Some(sock) => match TcpStream::connect_timeout(&sock, Duration::from_secs(4)) {
                        Ok(tcp) => {
                            let _ = tcp.set_read_timeout(Some(Duration::from_millis(50)));
                            let _ = tcp.set_nodelay(true);
                            if let Ok(reader) = tcp.try_clone() {
                                if let Ok(mut tg) = transport.lock() {
                                    *tg = Some(ActiveTransport::Tcp(tcp));
                                }
                                if let Ok(mut pn) = port_name.lock() {
                                    *pn = req.path.clone();
                                }
                                let flag = Arc::new(AtomicBool::new(true));
                                if let Ok(mut fg) = alive.lock() {
                                    *fg = Some(flag.clone());
                                }
                                spawn_reader_loop(
                                    app.clone(),
                                    reader,
                                    req.path.clone(),
                                    flag,
                                    transport.clone(),
                                    port_name.clone(),
                                    lan.clone(),
                                );
                                let ok = serde_json::json!({"ok": true, "name": req.path}).to_string();
                                send_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", ok.as_bytes());
                            } else {
                                send_http_response(&mut stream, 500, "Error", "application/json", br#"{"ok":false,"error":"clone tcp failed"}"#);
                            }
                        }
                        Err(e) => {
                            let err = serde_json::json!({"ok": false, "error": format!("TCP 连接失败：{e}")}).to_string();
                            send_http_response(&mut stream, 500, "Error", "application/json; charset=utf-8", err.as_bytes());
                        }
                    },
                }
                return;
            }
            let baud = req.baud.unwrap_or(115200);
            let db = match req.data_bits.unwrap_or(8) {
                5 => serialport::DataBits::Five,
                6 => serialport::DataBits::Six,
                7 => serialport::DataBits::Seven,
                _ => serialport::DataBits::Eight,
            };
            let sb = match req.stop_bits.unwrap_or(1) {
                2 => serialport::StopBits::Two,
                _ => serialport::StopBits::One,
            };
            let par = match req.parity.as_deref().unwrap_or("none") {
                "odd" => serialport::Parity::Odd,
                "even" => serialport::Parity::Even,
                _ => serialport::Parity::None,
            };
            let fc = match req.flow_control.as_deref().unwrap_or("none") {
                "hardware" => serialport::FlowControl::Hardware,
                "software" => serialport::FlowControl::Software,
                _ => serialport::FlowControl::None,
            };
            match serialport::new(&req.path, baud)
                .data_bits(db)
                .parity(par)
                .stop_bits(sb)
                .flow_control(fc)
                .timeout(Duration::from_millis(50))
                .open()
            {
                Ok(port) => {
                    if let Ok(reader) = port.try_clone() {
                        if let Ok(mut tg) = transport.lock() {
                            *tg = Some(ActiveTransport::Serial(port));
                        }
                        if let Ok(mut pn) = port_name.lock() {
                            *pn = req.path.clone();
                        }
                        let flag = Arc::new(AtomicBool::new(true));
                        if let Ok(mut fg) = alive.lock() {
                            *fg = Some(flag.clone());
                        }
                        spawn_reader_loop(
                            app.clone(),
                            reader,
                            req.path.clone(),
                            flag,
                            transport.clone(),
                            port_name.clone(),
                            lan.clone(),
                        );
                        let ok = serde_json::json!({"ok": true, "name": req.path}).to_string();
                        send_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", ok.as_bytes());
                    } else {
                        send_http_response(&mut stream, 500, "Error", "application/json", br#"{"ok":false,"error":"clone port failed"}"#);
                    }
                }
                Err(e) => {
                    let err = serde_json::json!({"ok": false, "error": format!("打开失败：{e}")}).to_string();
                    send_http_response(&mut stream, 500, "Error", "application/json; charset=utf-8", err.as_bytes());
                }
            }
        }
        ("POST", "/api/serial/close") => {
            if let Ok(mut fg) = alive.lock() {
                if let Some(old) = fg.take() {
                    old.store(false, Ordering::SeqCst);
                }
            }
            if let Ok(mut tg) = transport.lock() {
                if let Some(mut old) = tg.take() {
                    old.shutdown();
                }
            }
            if let Ok(mut pn) = port_name.lock() {
                pn.clear();
            }
            send_http_response(&mut stream, 200, "OK", "application/json", br#"{"ok":true}"#);
        }
        ("POST", "/api/serial/write") => {
            let parsed: Result<LanWriteBody, _> = serde_json::from_slice(&body);
            let Ok(req) = parsed else {
                send_http_response(&mut stream, 400, "Bad Request", "application/json", br#"{"ok":false,"error":"bad json"}"#);
                return;
            };
            let res = {
                let mut g = transport.lock().unwrap_or_else(|e| e.into_inner());
                match g.as_mut() {
                    Some(t) => t.write_bytes(&req.bytes).map_err(|e| e.to_string()),
                    None => Err("主机串口未打开".into()),
                }
            };
            match res {
                Ok(_) => send_http_response(&mut stream, 200, "OK", "application/json", br#"{"ok":true}"#),
                Err(e) => {
                    let err = serde_json::json!({"ok": false, "error": e}).to_string();
                    send_http_response(&mut stream, 400, "Bad Request", "application/json; charset=utf-8", err.as_bytes());
                }
            }
        }
        ("GET", "/api/serial/poll") => {
            let since: u64 = query
                .split('&')
                .find_map(|kv| kv.strip_prefix("since="))
                .and_then(|v| v.parse::<u64>().ok())
                .unwrap_or(0);
            let cur_seq = lan.rx_seq.load(Ordering::SeqCst);
            let chunks: Vec<Vec<u8>> = lan
                .rx_ring
                .lock()
                .map(|ring| ring.iter().filter(|c| c.seq > since).map(|c| c.bytes.clone()).collect())
                .unwrap_or_default();
            let p_name = port_name.lock().unwrap_or_else(|e| e.into_inner()).clone();
            let conn = transport.lock().map(|g| g.is_some()).unwrap_or(false);
            let out = serde_json::json!({
                "seq": cur_seq,
                "connected": conn,
                "portName": p_name,
                "chunks": chunks,
            });
            send_http_response(&mut stream, 200, "OK", "application/json; charset=utf-8", out.to_string().as_bytes());
        }
        ("GET", _) => {
            if let Some((bytes, mime)) = read_asset_bytes(app, path) {
                send_http_response(&mut stream, 200, "OK", &mime, &bytes);
            } else if let Some((bytes, mime)) = read_asset_bytes(app, "index.html") {
                send_http_response(&mut stream, 200, "OK", &mime, &bytes);
            } else {
                send_http_response(
                    &mut stream,
                    404,
                    "Not Found",
                    "text/plain; charset=utf-8",
                    b"Asset not found. Run npm run build first.",
                );
            }
        }
        _ => {
            send_http_response(&mut stream, 404, "Not Found", "application/json", br#"{"ok":false,"error":"not found"}"#);
        }
    }
}

#[tauri::command]
fn lan_start(
    app: AppHandle,
    state: State<'_, SerialState>,
    http_port: Option<u16>,
    tcp_port: Option<u16>,
    https_port: Option<u16>,
) -> Result<LanStatus, String> {
    let hp = http_port.unwrap_or(8088);
    let sp = https_port.unwrap_or(8443);
    // 先停已有服务，避免端口占用
    if let Ok(mut g) = state.lan.http_stop.lock() {
        if let Some(flag) = g.take() {
            flag.store(false, Ordering::SeqCst);
        }
    }
    if let Ok(mut g) = state.lan.https_stop.lock() {
        if let Some(flag) = g.take() {
            flag.store(false, Ordering::SeqCst);
        }
    }
    if let Ok(mut g) = state.lan.tcp_stop.lock() {
        if let Some(flag) = g.take() {
            flag.store(false, Ordering::SeqCst);
        }
    }
    state.lan.http_running.store(false, Ordering::SeqCst);
    state.lan.https_running.store(false, Ordering::SeqCst);
    state.lan.tcp_running.store(false, Ordering::SeqCst);

    let listener = TcpListener::bind(("0.0.0.0", hp))
        .map_err(|e| format!("启动局域网 Web 服务失败（端口 {hp} 可能被占用）：{e}"))?;
    let _ = listener.set_nonblocking(true);

    let stop_flag = Arc::new(AtomicBool::new(true));
    if let Ok(mut g) = state.lan.http_stop.lock() {
        *g = Some(stop_flag.clone());
    }
    if let Ok(mut p) = state.lan.http_port.lock() {
        *p = hp;
    }
    state.lan.http_running.store(true, Ordering::SeqCst);

    let app_c = app.clone();
    let tr_c = state.transport.clone();
    let al_c = Arc::new(Mutex::new(None::<Arc<AtomicBool>>));
    let pn_c = state.port_name.clone();
    let lan_c = state.lan.clone();
    std::thread::spawn(move || {
        while stop_flag.load(Ordering::SeqCst) {
            match listener.accept() {
                Ok((stream, _)) => {
                    let app_t = app_c.clone();
                    let tr_t = tr_c.clone();
                    let al_t = al_c.clone();
                    let pn_t = pn_c.clone();
                    let lan_t = lan_c.clone();
                    std::thread::spawn(move || {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
                        let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
                        handle_http_stream(&app_t, stream, &tr_t, &al_t, &pn_t, &lan_t);
                    });
                }
                Err(ref e) if e.kind() == ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(30));
                }
                Err(_) => break,
            }
        }
        lan_c.http_running.store(false, Ordering::SeqCst);
    });

    // 内置 HTTPS 服务：使局域网内浏览器访问 https://<IP>:8443 时处于安全上下文，从而可直接调用 Web Serial 连接本机串口
    if sp > 0 {
        let ips = collect_local_ips();
        let tls_cfg = build_self_signed_tls_config(&ips)?;
        let tls_listener = TcpListener::bind(("0.0.0.0", sp))
            .map_err(|e| format!("启动局域网 HTTPS 服务失败（端口 {sp} 可能被占用）：{e}"))?;
        let _ = tls_listener.set_nonblocking(true);

        let https_flag = Arc::new(AtomicBool::new(true));
        if let Ok(mut g) = state.lan.https_stop.lock() {
            *g = Some(https_flag.clone());
        }
        if let Ok(mut p) = state.lan.https_port.lock() {
            *p = sp;
        }
        state.lan.https_running.store(true, Ordering::SeqCst);

        let app_s = app.clone();
        let tr_s = state.transport.clone();
        let al_s = Arc::new(Mutex::new(None::<Arc<AtomicBool>>));
        let pn_s = state.port_name.clone();
        let lan_s = state.lan.clone();
        std::thread::spawn(move || {
            while https_flag.load(Ordering::SeqCst) {
                match tls_listener.accept() {
                    Ok((stream, _)) => {
                        let cfg = tls_cfg.clone();
                        let app_t = app_s.clone();
                        let tr_t = tr_s.clone();
                        let al_t = al_s.clone();
                        let pn_t = pn_s.clone();
                        let lan_t = lan_s.clone();
                        std::thread::spawn(move || {
                            let _ = stream.set_nonblocking(false);
                            let _ = stream.set_read_timeout(Some(Duration::from_secs(10)));
                            let _ = stream.set_write_timeout(Some(Duration::from_secs(10)));
                            if let Ok(conn) = ServerConnection::new(cfg) {
                                let mut tls_stream = StreamOwned::new(conn, stream);
                                handle_http_stream(&app_t, &mut tls_stream, &tr_t, &al_t, &pn_t, &lan_t);
                                tls_stream.conn.send_close_notify();
                                let _ = tls_stream.flush();
                            }
                        });
                    }
                    Err(ref e) if e.kind() == ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(30));
                    }
                    Err(_) => break,
                }
            }
            lan_s.https_running.store(false, Ordering::SeqCst);
        });
    } else if let Ok(mut p) = state.lan.https_port.lock() {
        *p = 0;
    }

    if let Some(tp) = tcp_port.filter(|&x| x > 0) {
        let tcp_listener = TcpListener::bind(("0.0.0.0", tp))
            .map_err(|e| format!("启动 TCP 串口透传端口 {tp} 失败：{e}"))?;
        let _ = tcp_listener.set_nonblocking(true);
        let tcp_flag = Arc::new(AtomicBool::new(true));
        if let Ok(mut g) = state.lan.tcp_stop.lock() {
            *g = Some(tcp_flag.clone());
        }
        if let Ok(mut p) = state.lan.tcp_port.lock() {
            *p = tp;
        }
        state.lan.tcp_running.store(true, Ordering::SeqCst);

        let tr_b = state.transport.clone();
        let lan_b = state.lan.clone();
        std::thread::spawn(move || {
            while tcp_flag.load(Ordering::SeqCst) {
                match tcp_listener.accept() {
                    Ok((client, _)) => {
                        let _ = client.set_nodelay(true);
                        if let Ok(mut reader) = client.try_clone() {
                            if let Ok(mut list) = lan_b.bridge_clients.lock() {
                                list.push(client);
                            }
                            let tr_w = tr_b.clone();
                            let flag_r = tcp_flag.clone();
                            let _ = reader.set_read_timeout(Some(Duration::from_millis(80)));
                            std::thread::spawn(move || {
                                let mut buf = [0u8; 4096];
                                while flag_r.load(Ordering::SeqCst) {
                                    match reader.read(&mut buf) {
                                        Ok(0) => break,
                                        Ok(n) => {
                                            if let Ok(mut tg) = tr_w.lock() {
                                                if let Some(t) = tg.as_mut() {
                                                    let _ = t.write_bytes(&buf[..n]);
                                                }
                                            }
                                        }
                                        Err(ref e) if e.kind() == ErrorKind::TimedOut || e.kind() == ErrorKind::WouldBlock => {}
                                        Err(_) => break,
                                    }
                                }
                            });
                        }
                    }
                    Err(ref e) if e.kind() == ErrorKind::WouldBlock => {
                        std::thread::sleep(Duration::from_millis(40));
                    }
                    Err(_) => break,
                }
            }
            lan_b.tcp_running.store(false, Ordering::SeqCst);
        });
    } else if let Ok(mut p) = state.lan.tcp_port.lock() {
        *p = 0;
    }

    Ok(build_lan_status(&state))
}

#[tauri::command]
fn lan_stop(state: State<'_, SerialState>) -> LanStatus {
    if let Ok(mut g) = state.lan.http_stop.lock() {
        if let Some(flag) = g.take() {
            flag.store(false, Ordering::SeqCst);
        }
    }
    if let Ok(mut g) = state.lan.https_stop.lock() {
        if let Some(flag) = g.take() {
            flag.store(false, Ordering::SeqCst);
        }
    }
    if let Ok(mut g) = state.lan.tcp_stop.lock() {
        if let Some(flag) = g.take() {
            flag.store(false, Ordering::SeqCst);
        }
    }
    state.lan.http_running.store(false, Ordering::SeqCst);
    state.lan.https_running.store(false, Ordering::SeqCst);
    state.lan.tcp_running.store(false, Ordering::SeqCst);
    if let Ok(mut clients) = state.lan.bridge_clients.lock() {
        clients.clear();
    }
    build_lan_status(&state)
}

const B64_ALPHA: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

fn b64_encode(data: &[u8]) -> String {
    let mut out = String::with_capacity(data.len().div_ceil(3) * 4);
    for chunk in data.chunks(3) {
        let b0 = chunk[0] as u32;
        let b1 = if chunk.len() > 1 { chunk[1] as u32 } else { 0 };
        let b2 = if chunk.len() > 2 { chunk[2] as u32 } else { 0 };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(B64_ALPHA[((n >> 18) & 63) as usize] as char);
        out.push(B64_ALPHA[((n >> 12) & 63) as usize] as char);
        out.push(if chunk.len() > 1 { B64_ALPHA[((n >> 6) & 63) as usize] as char } else { '=' });
        out.push(if chunk.len() > 2 { B64_ALPHA[(n & 63) as usize] as char } else { '=' });
    }
    out
}

fn b64_decode(s: &str) -> Result<Vec<u8>, String> {
    let mut rev = [0xffu8; 256];
    for (i, &c) in B64_ALPHA.iter().enumerate() {
        rev[c as usize] = i as u8;
    }
    let clean: Vec<u8> = s.bytes().filter(|b| !b.is_ascii_whitespace()).collect();
    if clean.len() % 4 != 0 {
        return Err("Base64 长度无效".into());
    }
    let mut out = Vec::with_capacity((clean.len() / 4) * 3);
    for chunk in clean.chunks_exact(4) {
        let mut vals = [0u8; 4];
        let mut pad = 0usize;
        for i in 0..4 {
            let b = chunk[i];
            if b == b'=' {
                pad += 1;
                vals[i] = 0;
            } else {
                let v = rev[b as usize];
                if v == 0xff {
                    return Err("Base64 包含非法字符".into());
                }
                vals[i] = v;
            }
        }
        let n = ((vals[0] as u32) << 18)
            | ((vals[1] as u32) << 12)
            | ((vals[2] as u32) << 6)
            | (vals[3] as u32);
        out.push(((n >> 16) & 0xff) as u8);
        if pad < 2 {
            out.push(((n >> 8) & 0xff) as u8);
        }
        if pad < 1 {
            out.push((n & 0xff) as u8);
        }
    }
    Ok(out)
}

fn db_file_path(app: &AppHandle) -> Result<PathBuf, String> {
    let dir = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("无法获取应用数据目录: {e}"))?;
    std::fs::create_dir_all(&dir).map_err(|e| format!("创建数据目录失败: {e}"))?;
    Ok(dir.join("serialmind.sqlite"))
}

#[tauri::command]
fn db_load(app: AppHandle) -> Result<Option<String>, String> {
    let path = db_file_path(&app)?;
    if !path.exists() {
        return Ok(None);
    }
    let bytes = std::fs::read(&path).map_err(|e| format!("读取本地数据库文件失败: {e}"))?;
    if bytes.is_empty() {
        return Ok(None);
    }
    Ok(Some(b64_encode(&bytes)))
}

#[tauri::command]
fn db_save(app: AppHandle, b64: String) -> Result<String, String> {
    let path = db_file_path(&app)?;
    let bytes = b64_decode(&b64)?;
    let tmp = path.with_extension("sqlite.tmp");
    std::fs::write(&tmp, &bytes).map_err(|e| format!("写入临时数据库文件失败: {e}"))?;
    if let Err(e) = std::fs::rename(&tmp, &path) {
        // Fallback copy+remove if rename across devices/locks failed
        std::fs::write(&path, &bytes).map_err(|e2| format!("覆盖数据库文件失败: {e} / {e2}"))?;
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(path.to_string_lossy().into_owned())
}

#[tauri::command]
fn db_wipe(app: AppHandle) -> Result<(), String> {
    let path = db_file_path(&app)?;
    if path.exists() {
        std::fs::remove_file(&path).map_err(|e| format!("删除本地数据库文件失败: {e}"))?;
    }
    let tmp = path.with_extension("sqlite.tmp");
    if tmp.exists() {
        let _ = std::fs::remove_file(&tmp);
    }
    Ok(())
}

pub fn run() {
    tauri::Builder::default()
        .manage(SerialState::default())
        .invoke_handler(tauri::generate_handler![
            list_ports,
            open_port,
            open_tcp,
            write_port,
            close_port,
            ai_http,
            get_local_ips,
            lan_status,
            lan_start,
            lan_stop,
            lan_sync_workspace,
            db_load,
            db_save,
            db_wipe
        ])
        .run(tauri::generate_context!())
        .expect("error while running SerialMind");
}
