import { appendChecksum, encodeMessage } from "./codec";
import { parseHex } from "./bytes";
import { RAW_PROTOCOL, type PdlProtocol } from "./pdl";
import type { RuleItem } from "./types";

export type AutoReplyMatchKind = "cmd" | "proto" | "hex";
export type AutoReplySendKind = "proto" | "hex";

export interface AutoReplyRuleSpec {
  matchKind: AutoReplyMatchKind;
  /** cmd: 十六进制命令字如 "52" / "A1"；proto: protocolId；hex: 前缀字节如 "DB 24 0A" */
  matchValue: string;
  sendKind: AutoReplySendKind;
  /** proto: "protocolId" 或 "protocolId::messageId"；hex: 完整响应 HEX */
  sendValue: string;
  delayMs: number;
  autoCrc?: boolean;
}

export function normalizeCmdHex(v: string): string {
  const clean = v.trim().replace(/^0x/i, "").replace(/\s+/g, "").toUpperCase();
  if (!clean) return "";
  return clean.length % 2 === 1 ? `0${clean}` : clean;
}

export function serializeAutoReply(spec: AutoReplyRuleSpec): { trigger: string; action: string } {
  const mv =
    spec.matchKind === "cmd"
      ? normalizeCmdHex(spec.matchValue)
      : spec.matchValue.trim();
  const delay = Math.max(0, Math.min(10000, Math.round(spec.delayMs || 0)));
  return {
    trigger: `rx:${spec.matchKind}=${mv}`,
    action: `tx:${spec.sendKind}=${spec.sendValue.trim()}@${delay}ms${spec.autoCrc ? "+crc" : ""}`,
  };
}

export function parseAutoReply(rule: Pick<RuleItem, "trigger" | "action">): AutoReplyRuleSpec | null {
  const tm = rule.trigger?.match(/^rx:(cmd|proto|hex)=(.+)$/i);
  const am = rule.action?.match(/^tx:(proto|hex)=(.+?)@(\d+)ms(\+crc)?$/i);
  if (!tm || !am) return null;
  const matchKind = tm[1].toLowerCase() as AutoReplyMatchKind;
  const sendKind = am[1].toLowerCase() as AutoReplySendKind;
  return {
    matchKind,
    matchValue: matchKind === "cmd" ? normalizeCmdHex(tm[2]) : tm[2].trim(),
    sendKind,
    sendValue: am[2].trim(),
    delayMs: Number(am[3]) || 0,
    autoCrc: Boolean(am[4]),
  };
}

export function describeAutoReply(
  spec: AutoReplyRuleSpec,
  protocols: PdlProtocol[],
): { whenText: string; thenText: string } {
  let whenText = "";
  if (spec.matchKind === "cmd") {
    whenText = `收到 CMD 0x${normalizeCmdHex(spec.matchValue)}`;
  } else if (spec.matchKind === "proto") {
    const p = protocols.find((x) => x.id === spec.matchValue);
    whenText = `收到协议「${p?.name ?? "已删除协议"}」`;
  } else {
    whenText = `收到前缀 ${spec.matchValue}`;
  }

  let thenText = "";
  if (spec.sendKind === "proto") {
    const [pid, mid] = spec.sendValue.split("::");
    const p = protocols.find((x) => x.id === pid);
    const m = p?.messages.find((x) => x.id === mid) ?? p?.messages[0];
    thenText = p
      ? `回「${p.name}${m && p.messages.length > 1 ? ` · ${m.name}` : ""}」`
      : "回（未找到协议）";
  } else {
    const short = spec.sendValue.length > 24 ? `${spec.sendValue.slice(0, 24)}…` : spec.sendValue;
    thenText = `回 HEX [${short}]${spec.autoCrc ? " +校验" : ""}`;
  }
  if (spec.delayMs > 0) {
    thenText = `延时 ${spec.delayMs}ms ${thenText}`;
  }
  return { whenText, thenText };
}

export function matchAutoReply(
  spec: AutoReplyRuleSpec,
  rx: { bytes: number[]; cmdHex?: string; protocolId?: string; crcOk?: boolean },
): boolean {
  if (!rx.bytes.length) return false;
  if (spec.matchKind === "cmd") {
    if (rx.crcOk === false) return false;
    const target = normalizeCmdHex(spec.matchValue);
    const actual = normalizeCmdHex(rx.cmdHex ?? "");
    return Boolean(target && actual && target === actual);
  }
  if (spec.matchKind === "proto") {
    if (rx.crcOk === false) return false;
    return Boolean(spec.matchValue && rx.protocolId === spec.matchValue);
  }
  const prefix = parseHex(spec.matchValue);
  if (!prefix.length || rx.bytes.length < prefix.length) return false;
  for (let i = 0; i < prefix.length; i++) {
    if (rx.bytes[i] !== prefix[i]) return false;
  }
  return true;
}

export function buildAutoReplyBytes(
  spec: AutoReplyRuleSpec,
  protocols: PdlProtocol[],
  fallbackAlgo = "ADD8",
): number[] {
  if (spec.sendKind === "proto") {
    const [pid, mid] = spec.sendValue.split("::");
    const proto = protocols.find((x) => x.id === pid);
    if (!proto) return [];
    const msg = (mid ? proto.messages.find((m) => m.id === mid) : undefined) ?? proto.messages[0];
    if (!msg) return [];
    return encodeMessage(proto, msg, {});
  }
  const raw = parseHex(spec.sendValue);
  if (!raw.length) return [];
  if (spec.autoCrc) {
    return appendChecksum(RAW_PROTOCOL, raw, fallbackAlgo);
  }
  return raw;
}
