import { useState } from "react";
import { useStore } from "../engine/store";
import { Icon, IC } from "./Icon";

/**
 * 快速开始：4 步，每步一个按钮，做完自动打勾
 * 只在"还没配完"时出现，配完自动消失（也可手动关掉）
 */
export function QuickStart() {
  const { connection, protocols, activeProtocolId, cases, activeCaseId, setView, runActiveCase, running, openDialog } = useStore();
  const [closed, setClosed] = useState(() => {
    try {
      return localStorage.getItem("serialmind.qs_closed") === "1";
    } catch {
      return false;
    }
  });

  const hasProtocol = !!protocols.find((p) => p.id === activeProtocolId && p.messages[0]?.fields.length);
  const hasCase = cases.length > 0 && cases.some((c) => c.steps.length > 0 || (c.actions?.length ?? 0) > 0);
  const connected = connection.connected;

  const steps = [
    { done: hasProtocol, label: "确认协议帧格式", hint: "协议页里帧结构对不对", action: () => setView("protocol"), btn: "去协议页" },
    {
      done: hasCase,
      label: "生成一个用例",
      hint: "自动建「发一帧 + 断言」",
      action: () => void import("../lib/actions").then((m) => m.createSampleCase()),
      btn: "一键生成",
    },
    {
      done: connected,
      label: "连接串口",
      hint: "点顶栏「选择串口」；没硬件就选「模拟设备」",
      action: () => void useStore.getState().refreshPorts(),
      btn: "刷新端口",
    },
    {
      done: false,
      label: "跑一次看报告",
      hint: "运行后自动跳到报告页",
      action: () => {
        if (activeCaseId) void runActiveCase();
        else setView("case");
      },
      btn: running ? "运行中…" : "运行用例",
    },
  ];

  const doneCount = steps.filter((s) => s.done).length;
  if (closed || doneCount >= 3) return null;

  return (
    <div className="quickstart">
      <div className="qs-head">
        <Icon cp={IC.play} size={12} color="var(--accent)" />
        <span className="qs-title">快速开始</span>
        <span className="qs-progress">
          {doneCount}/3 步已完成
        </span>
        <span className="spacer" />
        <button
          className="qs-close"
          title="隐藏"
          onClick={() => {
            setClosed(true);
            try {
              localStorage.setItem("serialmind.qs_closed", "1");
            } catch {
              /* noop */
            }
          }}
        >
          <Icon cp={IC.close} size={11} color="var(--t4)" />
        </button>
      </div>
      <div className="qs-steps">
        {steps.map((s, i) => (
          <div className={s.done ? "qs-step done" : "qs-step"} key={i}>
            <span className="qs-num">{s.done ? "✓" : i + 1}</span>
            <div className="qs-text">
              <div className="qs-label">{s.label}</div>
              <div className="qs-hint">{s.hint}</div>
            </div>
            <button className={s.done ? "qs-btn done" : "qs-btn"} onClick={s.action} disabled={running}>
              {s.done ? "已完成" : s.btn}
            </button>
          </div>
        ))}
      </div>
      <div className="qs-foot">
        <button
          className="qs-link"
          onClick={() =>
            openDialog({
              kind: "confirm",
              title: "5 分钟上手说明",
              desc: "① 顶栏选串口（没硬件可选「模拟设备」）→ 点「打开串口」\n② 「协议」页配好帧结构（长度 ≥2 可设大小端；类型选 enum 或点「枚」可设 1+2=3 多选枚举）\n③ 「终端」页可直接收发、按 ↑↓ 翻历史、+存快捷，或选中回包点「用作样例校验」\n④ 「测试」页配好递增字段和断言 → 点「运行用例」→ 「报告」页查看/导出\n\n右上角「?」按钮内含完整分模块说明。",
              okText: "知道了",
              onOk: () => {
                /* 关闭 */
              },
            })
          }
        >
          看完整说明
        </button>
      </div>
    </div>
  );
}
