import { useState } from "react";
import { Icon, IC } from "./Icon";
import { evaluateTerminalMatchRule, isCmdField } from "../engine/codec";
import type { ByteMatchCondition, PdlProtocol, TerminalMatchRule } from "../engine/pdl";
import { parseHex, toHex } from "../engine/bytes";

export function defaultMatchRule(proto?: PdlProtocol): TerminalMatchRule {
  const m = proto?.messages[0];
  const conditions: ByteMatchCondition[] = [];
  if (m) {
    const hdr = m.fields.find((f) => f.offset === 0 && f.hex && !isCmdField(f));
    if (hdr?.hex) {
      conditions.push({
        id: `c_${Date.now()}_0`,
        offset: hdr.offset,
        hex: hdr.hex,
        note: "帧头",
      });
    }
    const cmd = m.fields.find(isCmdField);
    if (cmd && cmd.offset >= 0 && cmd.value !== undefined) {
      const hex = cmd.hex || Number(cmd.value).toString(16).toUpperCase().padStart(Math.max(2, cmd.size * 2), "0");
      conditions.push({
        id: `c_${Date.now()}_1`,
        offset: cmd.offset,
        hex,
        note: "命令字",
      });
    }
  }
  return {
    enabled: false,
    logic: "all",
    conditions,
    pattern: "",
    requireChecksum: false,
    requireLength: false,
    onlyDir: proto?.direction === "rx" ? "rx" : proto?.direction === "tx" ? "tx" : "all",
    priority: 10,
  };
}

interface Props {
  proto: PdlProtocol;
  sampleBytes: number[];
  compact?: boolean;
  onChange: (rule: TerminalMatchRule) => void;
}

/** 协议「自定义终端匹配规则」可视化编辑器（协议页与终端弹窗共用） */
export function MatchRuleEditor({ proto, sampleBytes, compact = false, onChange }: Props) {
  const rule: TerminalMatchRule = proto.matchRule ?? defaultMatchRule(proto);
  const [testDir, setTestDir] = useState<"rx" | "tx">(rule.onlyDir === "tx" ? "tx" : "rx");

  const patch = (p: Partial<TerminalMatchRule>) => onChange({ ...rule, ...p });

  const addCondition = (offset = 0, hex = "", note?: string) => {
    const next: ByteMatchCondition = {
      id: `cond_${Date.now()}_${Math.random().toString(16).slice(2, 6)}`,
      offset,
      hex,
      note,
    };
    patch({ enabled: true, conditions: [...(rule.conditions ?? []), next] });
  };

  const updateCond = (id: string, p: Partial<ByteMatchCondition>) => {
    patch({
      conditions: (rule.conditions ?? []).map((c) => (c.id === id ? { ...c, ...p } : c)),
    });
  };

  const removeCond = (id: string) => {
    patch({ conditions: (rule.conditions ?? []).filter((c) => c.id !== id) });
  };

  const buildWildcardFromSample = () => {
    if (!sampleBytes.length) return;
    const msg = proto.messages[0];
    const keepIdx = new Set<number>();
    if (msg) {
      for (const f of msg.fields) {
        if (f.offset < 0) continue;
        if (f.hex || f.expect !== undefined || isCmdField(f)) {
          for (let i = 0; i < f.size; i++) keepIdx.add(f.offset + i);
        }
      }
    }
    if (keepIdx.size === 0) {
      keepIdx.add(0);
      if (sampleBytes.length > 1) keepIdx.add(1);
    }
    const maxIdx = Math.min(sampleBytes.length - 1, Math.max(...keepIdx, 0));
    const tokens: string[] = [];
    for (let i = 0; i <= maxIdx; i++) {
      tokens.push(keepIdx.has(i) ? sampleBytes[i].toString(16).toUpperCase().padStart(2, "0") : "??");
    }
    patch({ enabled: true, pattern: tokens.join(" ") });
  };

  const liveEval =
    rule.enabled && sampleBytes.length > 0
      ? evaluateTerminalMatchRule({ ...proto, matchRule: rule }, sampleBytes, testDir)
      : null;

  return (
    <div style={{ display: "flex", flexDirection: "column", gap: compact ? 6 : 10, fontSize: 11 }}>
      {/* 总开关 + 优先级 */}
      <div style={{ display: "flex", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontWeight: 600, color: "var(--t1)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={Boolean(rule.enabled)}
            onChange={(e) => patch({ enabled: e.target.checked })}
          />
          <span>启用自定义终端匹配规则</span>
        </label>
        <span className="spacer" />
        <label style={{ display: "inline-flex", alignItems: "center", gap: 4, fontSize: 10, color: "var(--t3)" }} title="多条自定义规则同时命中时，数字越大越优先">
          <span>优先级</span>
          <input
            type="number"
            className="proto-input"
            style={{ width: 46, height: 22, textAlign: "center", fontSize: 10, border: "1px solid var(--line-2)", borderRadius: 4, background: "var(--bg-app)" }}
            value={rule.priority ?? 10}
            onChange={(e) => patch({ priority: Number(e.target.value) || 0 })}
          />
        </label>
      </div>

      {/* 方向 & 多条件逻辑 */}
      <div style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
        <span style={{ fontSize: 10, color: "var(--t3)" }}>适用方向:</span>
        {(
          [
            ["all", "收发通用"],
            ["rx", "仅收 RX"],
            ["tx", "仅发 TX"],
          ] as const
        ).map(([k, lbl]) => (
          <button
            key={k}
            type="button"
            className={(rule.onlyDir ?? "all") === k ? "chip active" : "chip"}
            style={{ height: 20, fontSize: 10, padding: "0 7px" }}
            onClick={() => patch({ enabled: true, onlyDir: k })}
          >
            {lbl}
          </button>
        ))}

        <span style={{ fontSize: 10, color: "var(--t3)", marginLeft: 4 }}>条件关系:</span>
        {(
          [
            ["all", "全部满足 (AND)"],
            ["any", "任一满足 (OR)"],
          ] as const
        ).map(([k, lbl]) => (
          <button
            key={k}
            type="button"
            className={(rule.logic ?? "all") === k ? "chip active" : "chip"}
            style={{ height: 20, fontSize: 10, padding: "0 7px" }}
            onClick={() => patch({ enabled: true, logic: k })}
          >
            {lbl}
          </button>
        ))}
      </div>

      {/* 样例字节快选条：点击任意字节直接添加条件 */}
      {sampleBytes.length > 0 && (
        <div style={{ background: "var(--bg-panel-2)", border: "1px solid var(--line-3)", borderRadius: 6, padding: "6px 8px" }}>
          <div style={{ fontSize: 10, color: "var(--t3)", marginBottom: 4 }}>
            点击样本帧字节可直接加入匹配条件（{sampleBytes.length} 字节）：
          </div>
          <div style={{ display: "flex", flexWrap: "wrap", gap: 4 }}>
            {sampleBytes.slice(0, 32).map((b, i) => {
              const hx = (b & 0xff).toString(16).toUpperCase().padStart(2, "0");
              const active = (rule.conditions ?? []).some((c) => c.offset === i && parseHex(c.hex)[0] === (b & 0xff));
              return (
                <button
                  key={i}
                  type="button"
                  className={active ? "cmd-chip active" : "cmd-chip"}
                  style={{ height: 20, fontSize: 10, padding: "0 5px" }}
                  title={`点击添加规则：偏移 ${i} == ${hx}`}
                  onClick={() => addCondition(i, hx)}
                >
                  <span style={{ opacity: 0.65, fontSize: 9 }}>{i}:</span>
                  <span>{hx}</span>
                </button>
              );
            })}
          </div>
        </div>
      )}

      {/* 字节偏移条件列表 */}
      <div style={{ display: "flex", flexDirection: "column", gap: 5 }}>
        <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
          <span style={{ fontSize: 10, fontWeight: 600, color: "var(--t2)" }}>字节偏移条件（偏移可填负数，如 -1 表示末字节）</span>
          <span className="spacer" />
          <button
            type="button"
            className="btn sm"
            style={{ height: 20, fontSize: 10, color: "var(--accent)" }}
            onClick={() => addCondition(0, "")}
          >
            <Icon cp={IC.plus} size={10} color="var(--accent)" />
            <span>添加条件</span>
          </button>
        </div>

        {(rule.conditions ?? []).length === 0 ? (
          <div style={{ fontSize: 10, color: "var(--t4)", padding: "4px 6px", background: "var(--bg-panel-2)", borderRadius: 4 }}>
            暂未配置字节偏移条件（可点击上方样本字节或「添加条件」，也可直接在下方填通配符模式）
          </div>
        ) : (
          (rule.conditions ?? []).map((cond) => (
            <div key={cond.id} style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}>
              <span style={{ fontSize: 10, color: "var(--t3)" }}>偏移</span>
              <input
                type="number"
                className="proto-input"
                style={{ width: 52, height: 24, textAlign: "center", fontSize: 11, border: "1px solid var(--line-2)", borderRadius: 4, background: "var(--bg-app)" }}
                value={cond.offset}
                title="0 开始的字节下标，负数表示从末尾倒数"
                onChange={(e) => updateCond(cond.id, { offset: Number(e.target.value) || 0 })}
              />
              <span style={{ fontSize: 10, color: "var(--t3)" }}>掩码</span>
              <input
                className="proto-input"
                style={{ width: 46, height: 24, textAlign: "center", fontSize: 11, fontFamily: "var(--font-mono, monospace)", border: "1px solid var(--line-2)", borderRadius: 4, background: "var(--bg-app)" }}
                value={cond.mask ?? ""}
                placeholder="FF"
                title="可选位掩码，如 0F 只比对低 4 位"
                onChange={(e) => updateCond(cond.id, { mask: e.target.value.toUpperCase() })}
              />
              <span style={{ fontSize: 10, color: "var(--t3)" }}>== HEX</span>
              <input
                className="proto-input"
                style={{ flex: 1, minWidth: 90, height: 24, fontSize: 11, fontFamily: "var(--font-mono, monospace)", border: "1px solid var(--line-2)", borderRadius: 4, padding: "0 6px", background: "var(--bg-app)" }}
                value={cond.hex}
                placeholder="如 B0 或 CA 35 或 B0, B2"
                title="期望十六进制字节；支持逗号分隔多个候选如 B0, B2"
                onChange={(e) => updateCond(cond.id, { hex: e.target.value.toUpperCase() })}
              />
              <button
                type="button"
                className="btn sm square"
                title="删除此条件"
                onClick={() => removeCond(cond.id)}
              >
                <Icon cp={IC.trash} size={10} color="var(--red)" />
              </button>
            </div>
          ))
        )}
      </div>

      {/* 通配符 HEX 模式 */}
      <div style={{ display: "flex", alignItems: "center", gap: 6 }}>
        <span style={{ fontSize: 10, color: "var(--t3)", flexShrink: 0 }}>通配模式</span>
        <span className="input-box" style={{ flex: 1 }}>
          <input
            value={rule.pattern ?? ""}
            placeholder="可选，如 CA 35 ?? ?? B0（?? 或 * 通配任意字节，支持前缀通配）"
            style={{ fontFamily: "var(--font-mono, monospace)" }}
            onChange={(e) => patch({ enabled: true, pattern: e.target.value.toUpperCase() })}
          />
        </span>
        {sampleBytes.length > 0 && (
          <button type="button" className="btn sm" style={{ height: 24, fontSize: 10 }} onClick={buildWildcardFromSample}>
            从样本生成
          </button>
        )}
      </div>

      {/* 校验 & 长度开关 */}
      <div style={{ display: "flex", alignItems: "center", gap: 12, flexWrap: "wrap" }}>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 10, color: "var(--t2)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={Boolean(rule.requireChecksum)}
            onChange={(e) => patch({ enabled: true, requireChecksum: e.target.checked })}
          />
          <span>要求校验通过才命中</span>
        </label>
        <label style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 10, color: "var(--t2)", cursor: "pointer" }}>
          <input
            type="checkbox"
            checked={Boolean(rule.requireLength)}
            onChange={(e) => patch({ enabled: true, requireLength: e.target.checked })}
          />
          <span>要求帧长一致才命中</span>
        </label>
      </div>

      {/* 实时验证预览 */}
      {rule.enabled && sampleBytes.length > 0 && (
        <div
          className={liveEval?.ok ? "result-ok" : "result-bad"}
          style={{ display: "flex", alignItems: "center", gap: 6, flexWrap: "wrap" }}
        >
          <span style={{ fontWeight: 600 }}>
            {liveEval?.ok ? `✓ 规则命中样本 (${toHex(sampleBytes.slice(0, 8))}${sampleBytes.length > 8 ? " …" : ""})` : `✗ 未命中：${liveEval?.reason}`}
          </span>
          <span className="spacer" />
          <button
            type="button"
            className="mini-btn"
            style={{ height: 18, fontSize: 9 }}
            onClick={() => setTestDir((d) => (d === "rx" ? "tx" : "rx"))}
            title="切换按收包或发包方向模拟匹配"
          >
            模拟方向: {testDir === "rx" ? "收 RX" : "发 TX"}
          </button>
        </div>
      )}
    </div>
  );
}
