import { useState } from "react";
import { Icon, IC } from "./Icon";
import { APP_VERSION } from "../engine/version";

type HelpTab = "quick" | "protocol" | "terminal" | "about";

const CARD_STYLE: React.CSSProperties = {
  background: "var(--bg-panel-2)",
  border: "1px solid var(--line-2)",
  borderRadius: 8,
  padding: "10px 12px",
  display: "flex",
  flexDirection: "column",
  gap: 6,
};

const TITLE_STYLE: React.CSSProperties = {
  fontSize: 12,
  fontWeight: 600,
  color: "var(--t1)",
  display: "flex",
  alignItems: "center",
  gap: 6,
};

const TEXT_STYLE: React.CSSProperties = {
  fontSize: 11,
  color: "var(--t2)",
  lineHeight: 1.65,
};

const CODE_STYLE: React.CSSProperties = {
  fontFamily: "var(--mono)",
  background: "var(--bg-blue)",
  color: "var(--accent-hover)",
  padding: "1px 5px",
  borderRadius: 4,
  fontSize: 10,
};

/** 帮助 / 使用文档 / 关于 */
export function HelpModal({ onClose }: { onClose: () => void }) {
  const [tab, setTab] = useState<HelpTab>("quick");

  return (
    <div className="modal-mask" onClick={onClose}>
      <div className="modal" style={{ width: 760, maxHeight: "84vh" }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="modal-icon" style={{ background: "var(--bg-blue)" }}>
            <Icon cp={IC.ai} size={12} color="var(--accent)" />
          </span>
          <div style={{ flex: 1 }}>
            <div className="modal-title">SerialMind 使用指南与文档</div>
            <div className="modal-sub">串口调试 · 协议解析（大小端 / 多选枚举） · 自动化回归测试</div>
          </div>
          <button className="modal-close" onClick={onClose}>
            <Icon cp={IC.close} size={13} color="var(--t3)" />
          </button>
        </div>

        <div style={{ display: "flex", gap: 6, padding: "8px 16px 4px", borderBottom: "1px solid var(--line-3)" }}>
          {(
            [
              ["quick", "1. 快速上手"],
              ["protocol", "2. 大小端与多选枚举"],
              ["terminal", "3. 终端与高效技巧"],
              ["about", "关于 / 文档路径"],
            ] as const
          ).map(([k, label]) => (
            <button key={k} className={tab === k ? "chip active" : "chip"} onClick={() => setTab(k)}>
              {label}
            </button>
          ))}
        </div>

        {tab === "quick" && (
          <div className="modal-body" style={{ maxHeight: "60vh", overflowY: "auto", padding: "12px 16px", gap: 10 }}>
            <div style={CARD_STYLE}>
              <div style={TITLE_STYLE}>
                <span className="pill green">第 1 步</span>
                <span>连接串口（或无硬件先选「模拟设备」）</span>
              </div>
              <div style={TEXT_STYLE}>
                在顶部栏直接选择 COM 口和波特率，点击绿色 <b style={{ color: "var(--green)" }}>打开串口</b>。插拔 USB 转串口后可点端口下拉框右侧的 <code style={CODE_STYLE}>↻</code> 刷新按钮；需要改 8N1/奇偶校验/停止位，点 <code style={CODE_STYLE}>8N1 ⚙</code>。没有硬件时选 <code style={CODE_STYLE}>模拟设备 (回环测试)</code> 即可走通收发与自动化测试。
              </div>
            </div>

            <div style={CARD_STYLE}>
              <div style={TITLE_STYLE}>
                <span className="pill">第 2 步</span>
                <span>配置通信协议（手动 / 从样例帧建 / AI 提取）</span>
              </div>
              <div style={TEXT_STYLE}>
                切到 <b>协议</b> 页（或点右上角 <b style={{ color: "var(--purple)" }}>✨ AI 助手</b> 直接粘贴说明书文字由 DeepSeek/本地规则自动建协议）：
                <br />• 已有真机报文：点 <code style={CODE_STYLE}>从样例帧建</code> 粘一帧 HEX（如 <code style={CODE_STYLE}>5:header,1:cmd,2:val</code>）。
                <br />• 不清楚校验算法：把真机报文贴到右侧 <code style={CODE_STYLE}>样例帧验证</code>，系统会自动穷举 22 种校验并给出命中算法，点击即可一键应用。
              </div>
            </div>

            <div style={CARD_STYLE}>
              <div style={TITLE_STYLE}>
                <span className="pill">第 3 步</span>
                <span>终端调试与协议实时解析</span>
              </div>
              <div style={TEXT_STYLE}>
                在 <b>终端</b> 页顶栏选择要解析的协议（也可切回「原始透传」），收发数据会自动按协议拆解每个字段并标记校验通过/失败；右侧「字段解析」栏可看字段树与实时数值曲线。
              </div>
            </div>

            <div style={CARD_STYLE}>
              <div style={TITLE_STYLE}>
                <span className="pill amber">第 4 步</span>
                <span>编排自动化用例 & 导出测试报告</span>
              </div>
              <div style={TEXT_STYLE}>
                切到 <b>测试</b> 页新建用例，添加多个协议下发任务（支持设置每轮初始值、枚举多选与自增步长，如每秒距离 +10），配置期望断言与循环轮次后点击 <b>运行用例</b>，完成后可在 <b>报告</b> 页查看通过率并导出 HTML / JUnit XML / CSV。
              </div>
            </div>
          </div>
        )}

        {tab === "protocol" && (
          <div className="modal-body" style={{ maxHeight: "60vh", overflowY: "auto", padding: "12px 16px", gap: 10 }}>
            <div style={CARD_STYLE}>
              <div style={TITLE_STYLE}>如何设置大端 / 小端（字节序）？</div>
              <div style={TEXT_STYLE}>
                1. 先看字段的 <b>「长度」列</b>：只有 <b>长度 ≥ 2 字节</b> 的数值字段才有大小端之分；1 字节字段固定显示 <code style={CODE_STYLE}>1B · HEX</code>（点击可切 10 进制）。
                <br />2. 把「长度」改成 <code style={CODE_STYLE}>2</code> 或 <code style={CODE_STYLE}>4</code> 后，相邻的 <code style={CODE_STYLE}>大小端 / 格式</code> 列会自动变为下拉框：
                <br />   • <code style={CODE_STYLE}>大端 (高前 · ABCD)</code>：例 <code style={CODE_STYLE}>0x1234</code> → 线序 <code style={CODE_STYLE}>12 34</code>（常见如 Modbus、PLC）
                <br />   • <code style={CODE_STYLE}>小端 (低前 · DCBA)</code>：例 <code style={CODE_STYLE}>0x1234</code> → 线序 <code style={CODE_STYLE}>34 12</code>（常见如 STM32 / x86 小端结构体）
                <br />   • 4 字节还支持字交换 <code style={CODE_STYLE}>BADC</code> / <code style={CODE_STYLE}>CDAB</code>；右侧栏也提供 <b>全部设为大端 / 小端</b> 快捷按钮。
              </div>
            </div>

            <div style={CARD_STYLE}>
              <div style={TITLE_STYLE}>如何设置枚举 & 支持多选叠加（如 1+2=3）？</div>
              <div style={TEXT_STYLE}>
                1. 把字段「类型」选为 <code style={CODE_STYLE}>enum</code>（或点击任意数值行尾的 <code style={CODE_STYLE}>枚</code> 图标）。
                <br />2. 点默认值列的 <code style={CODE_STYLE}>设枚举</code> 按钮打开可视化编辑器：
                <br />   • 普通单选：添加键值对如 <code style={CODE_STYLE}>0=停止</code>、<code style={CODE_STYLE}>1=运行</code>。
                <br />   • <b>多选按位叠加（1+2=3）</b>：勾选顶部 <code style={CODE_STYLE}>支持多选叠加（如 1 + 2 = 3）</code>，或直接点 <code style={CODE_STYLE}>一键位权 (1,2,4,8)</code> 自动生成 Bit0~Bit3 选项。
                <br />3. 保存后，在 <b>协议表 / 调试发送 / 测试用例</b> 里都会出现复选标签或下拉勾选框；同时勾选 <code style={CODE_STYLE}>1 功能1</code> 和 <code style={CODE_STYLE}>2 功能2</code> 会自动算成 <code style={CODE_STYLE}>03 [功能1 + 功能2]</code> 并组包发送，收包时也会自动拆出全部激活项！
              </div>
            </div>

            <div style={CARD_STYLE}>
              <div style={TITLE_STYLE}>常用自动字段与表达式</div>
              <div style={TEXT_STYLE}>
                点字段行尾 <code style={CODE_STYLE}>⚙</code> 可配置：
                <br />• <b>整帧长度</b>：自动填入帧总字节数（如字段名设为 <code style={CODE_STYLE}>len</code> / <code style={CODE_STYLE}>长度</code> 也会自动识别）。
                <br />• <b>长度反码</b>：选预设 <code style={CODE_STYLE}>0xFF - len</code> 或 <code style={CODE_STYLE}>0x100 - len</code>。
                <br />• <b>变长数据域</b>：长度列直接填表达式（如 <code style={CODE_STYLE}>len - 5</code>），帧尾校验动态偏移可填 <code style={CODE_STYLE}>len - 1</code>。
              </div>
            </div>
          </div>
        )}

        {tab === "terminal" && (
          <div className="modal-body" style={{ maxHeight: "60vh", overflowY: "auto", padding: "12px 16px", gap: 10 }}>
            <div style={CARD_STYLE}>
              <div style={TITLE_STYLE}>日常调试顺手技巧（SSCom 增强）</div>
              <div style={TEXT_STYLE}>
                • <b>自定义终端匹配规则</b>：点终端工具栏的 <code style={CODE_STYLE}>匹配规则</code>（或在协议页右侧「终端匹配规则」卡），可按字节偏移（含负数末位）、掩码（如 <code style={CODE_STYLE}>0F</code>）、多选 HEX（如 <code style={CODE_STYLE}>B0, B2</code>）、通配符（<code style={CODE_STYLE}>CA 35 ?? ?? B0</code>）、方向及优先级自定义命中条件，并一键按新规则重解已有终端日志；顶栏 <code style={CODE_STYLE}>解析:</code> 支持切换「自动按规则匹配 / 仅锁定单协议 / 原始透传」。
                <br />• <b>每产品自定义默认帧头</b>：点顶部工作区下拉菜单 <code style={CODE_STYLE}>设置默认帧头 / 校验</code>（或在协议页点 <code style={CODE_STYLE}>设为产品默认</code>），可为不同产品分别固定默认帧头（如 <code style={CODE_STYLE}>CA 35</code>、<code style={CODE_STYLE}>DE 21</code>），新建协议、自动拆字段与 AI 抽取都会自动沿用。
                <br />• <b>全链路按 CMD 筛选与识别</b>：终端工具栏新增 <code style={CODE_STYLE}>按 CMD 筛选</code> 栏，侧栏与快捷发送抽屉也支持按 <code style={CODE_STYLE}>0xCMD</code> 筛选；底层拆包与多协议匹配会优先比对 <code style={CODE_STYLE}>cmd / func / opcode</code> 命令字（再匹配帧头、长度、校验与收/发方向），同帧头、同长度的不同命令帧也能 100% 精确分流；点击日志行里的 <code style={CODE_STYLE}>0xCMD</code> 徽标即可一键过滤该命令。
                <br />• <b>收 / 发两大分类</b>：协议可标记为 <code style={CODE_STYLE}>发 · 主动下发</code>（侧栏筛选 + 快捷下发列表优先展示）或 <code style={CODE_STYLE}>收 · 接收解析</code>（终端收包自动优先匹配解释含义）；AI 导入多协议说明书时也会按流向自动分类。
                <br />• <b>终端先看用途，点开看详情</b>：终端行默认只展示 <code style={CODE_STYLE}>[协议·报文名] 核心字段=值</code> 的一句话语义摘要，快速掌握「这一帧是干嘛的」；点击任意一帧即可原地展开完整 HEX、ASCII 与全部字段逐项明细。
                <br />• <b>导入 / 导出 (.json)</b>：点顶栏 <code style={CODE_STYLE}>导入导出</code>（或工作区下拉菜单、协议页工具栏），可将单个协议、当前工作区或全部工作区导出为 <code style={CODE_STYLE}>.json</code> 文件，支持粘贴/选文件预览后选择「合并新增」或「覆盖替换」导入。
                <br />• <b>局域网协同与本机串口</b>：点顶栏 <code style={CODE_STYLE}>局域网</code>，桌面主机一键同时开启内置 <code style={CODE_STYLE}>HTTPS :8443</code> 与 HTTP <code style={CODE_STYLE}>:8088</code>；同事用 Chrome/Edge 访问 <code style={CODE_STYLE}>https://主机IP:8443</code>（点击继续前往）即可直连<b>自己电脑上的本地 COM 口</b>（Web Serial），并自动同步/推送协议和用例；也支持桌面端间拉取配置及 <code style={CODE_STYLE}>tcp://IP:端口</code> 串口服务器直连。
                <br />• <b>发送历史回溯</b>：在底部发送框按键盘 <code style={CODE_STYLE}>↑ / ↓</code> 可切换最近发送过的 20 条指令/报文，也可点 <code style={CODE_STYLE}>历史 ▾</code> 鼠标选取。
                <br />• <b>一键存为快捷指令</b>：输入框有内容时右侧会出现 <code style={CODE_STYLE}>+ 存快捷</code>，点一下即收入下方抽屉，支持勾选多条定时间隔轮询。
                <br />• <b>日志过滤</b>：工具栏搜索框支持按 HEX 字节、ASCII 文本、所属协议名或「错」（筛选校验失败帧）实时过滤。
                <br />• <b>收发中直接添加协议</b>：不用离开终端页！点工具栏解析框旁的 <code style={CODE_STYLE}>+ 协议</code>，或在右侧选中一帧报文后点 <code style={CODE_STYLE}>+ 以此帧建协议</code>，即可直接新建协议并立即启用解析。
                <br />• <b>抓包转协议验证</b>：点中终端里的任意一帧，在右侧「字段解析」卡片底部可一键 <code style={CODE_STYLE}>复制 HEX</code>、<code style={CODE_STYLE}>填入发送框</code> 修改重发，或直接点 <code style={CODE_STYLE}>用作样例校验</code> 跳到协议页对比和识别校验算法。
                <br />• <b>防打扰输入</b>：数值、长度表达式、样例帧与发送 HEX 均在移出文本框或按回车后才做校验与提交，输入中间态不再报错抢光标。
                <br />• <b>自动追加校验</b>：HEX 发送模式下勾选 <code style={CODE_STYLE}>自动校验</code> 可选 22 种算法自动计算并附加在发送内容末尾。
              </div>
            </div>
          </div>
        )}

        {tab === "about" && (
          <div className="modal-body" style={{ padding: "12px 16px", fontSize: 11, lineHeight: 1.9 }}>
            <div className="help-row">
              <span className="k">版本</span>
              <span className="v">SerialMind {APP_VERSION}</span>
            </div>
            <div className="help-row">
              <span className="k">技术架构</span>
              <span className="v">Tauri 2 (Rust) + React 19 + TypeScript</span>
            </div>
            <div className="help-row">
              <span className="k">本地数据库</span>
              <span className="v">本地 SQLite (sql.js WASM) 持久化于 IndexedDB，全部数据离线不出本机</span>
            </div>
            <div className="help-row">
              <span className="k">串口驱动</span>
              <span className="v">桌面端使用 Rust serialport（5/6/7/8 数据位，无/奇/偶校验，流控）；浏览器自动兼容 Web Serial</span>
            </div>
            <div className="help-row">
              <span className="k">内置校验算法</span>
              <span className="v">22 种（ADD8/ADD16/INV8/NEG8/LRC/XOR8/BCC/NEGXOR8/CRC8×4/CRC16×7/CRC32×2/Fletcher16）</span>
            </div>
            <div className="help-row">
              <span className="k">自检验收</span>
              <span className="v">点击顶栏右上角 ⚙ 图标可随时运行全链路自检（无需硬件）</span>
            </div>
            <div className="help-row">
              <span className="k">完整文档</span>
              <span className="v">README.md · docs/自动化配置指南.md · docs/协议配置与枚举大小端指南.md</span>
            </div>
          </div>
        )}

        <div className="modal-foot">
          <span className="spacer" />
          <button className="btn-primary" onClick={onClose}>
            知道了
          </button>
        </div>
      </div>
    </div>
  );
}
