/**
 * 验证全链路按 CMD 筛选与识别逻辑：
 *  1) 同一协议内多条同长度、同帧头报文，按 cmd（而非仅靠长度）准确分辨
 *  2) 多协议同帧头/同校验（如 心跳 0xB0 / 车头 0xB2 / 车厢 0xB3），按 cmd 准确匹配
 *  3) 同一 cmd 分收/发双向协议时，结合收发方向选出对应协议
 *  4) 未知 cmd（0xB9）不被误判为已有协议，标记 cmdMismatch
 *  5) AI 多行协议抽取（0xCA 0x35 n 255-n 0xB0/0xB2/0xB3）保留 cmd 精确 expect 与 meta
 *
 * 运行： npx tsx scripts/test-cmd-filter.ts
 */
import { PLC_PROTOCOL, type PdlProtocol } from "../src/engine/pdl";
import { applyProductDefaultsToProtocol, autoSplitHexFields, decodeFrame, detectMessage, encodeMessage, evaluateTerminalMatchRule, extractMessageCmdMeta, inferFramingFromFields, matchBestProtocol, resolveFrameDecode } from "../src/engine/codec";
import { parseHex, toHex } from "../src/engine/bytes";
import { localDraft } from "../src/engine/ai";

let pass = 0;
let fail = 0;
function check(name: string, ok: boolean, detail = "") {
  if (ok) {
    pass++;
    console.log(`  ✓ ${name}`);
  } else {
    fail++;
    console.log(`  ✗ ${name}${detail ? " — " + detail : ""}`);
  }
}

function makeSimpleCmdProto(id: string, name: string, cmdVal: number, direction: "tx" | "rx" | "both" = "both"): PdlProtocol {
  return {
    id,
    name,
    version: "v1",
    direction,
    framing: { mode: "length-field", gapMs: 20, prefix: "CA 35", lengthField: { offset: 2, size: 1, includesHeader: true } },
    checksum: { algorithm: "ADD8", from: 0, to: "len-1", endian: "big" },
    messages: [
      {
        id: `m_${cmdVal.toString(16)}`,
        name,
        fields: [
          { id: "h0", name: "head", type: "bytes", size: 2, offset: 0, hex: "CA 35" },
          { id: "len", name: "len", type: "uint", size: 1, offset: 2, auto: "frameLength", value: 8 },
          { id: "li", name: "lenInv", type: "uint", size: 1, offset: 3, valueExpr: "0xFF - len" },
          { id: "cmd", name: "cmd", type: "uint", size: 1, offset: 4, value: cmdVal, expect: cmdVal, valueFormat: "hex" },
          { id: "d1", name: "payload", type: "uint", size: 2, offset: 5, byteOrder: "ABCD", value: 0x0102 },
          { id: "sum", name: "sum", type: "crc", size: 1, offset: 7 },
        ],
      },
    ],
    sampleFrame: "",
    updatedAt: "—",
  };
}

console.log("\n[1] 同协议内多条同长度报文 → 优先按 CMD 区分");
{
  const p0 = makeSimpleCmdProto("p_b0", "心跳请求", 0xb0, "tx");
  const p2 = makeSimpleCmdProto("p_b2", "车头请求", 0xb2, "tx");
  const p3 = makeSimpleCmdProto("p_b3", "车厢请求", 0xb3, "tx");
  const combined: PdlProtocol = {
    ...p0,
    id: "combined",
    name: "CSVS -> 操作控制板",
    messages: [p0.messages[0], p2.messages[0], p3.messages[0]],
  };

  const b0 = encodeMessage(combined, combined.messages[0], { payload: 0x0001 });
  const b2 = encodeMessage(combined, combined.messages[1], { payload: 0x0002 });
  const b3 = encodeMessage(combined, combined.messages[2], { payload: 0x0003 });

  check("全部三帧长度完全相同（8B）", b0.length === 8 && b2.length === 8 && b3.length === 8);
  check("B0 帧识别为 心跳请求", detectMessage(combined, b0).id === "m_b0", detectMessage(combined, b0).name);
  check("B2 帧识别为 车头请求", detectMessage(combined, b2).id === "m_b2", detectMessage(combined, b2).name);
  check("B3 帧识别为 车厢请求", detectMessage(combined, b3).id === "m_b3", detectMessage(combined, b3).name);
  check("decodeFrame(B3) 命中车厢请求且 CRC 通过", decodeFrame(combined, b3).msg.id === "m_b3" && decodeFrame(combined, b3).crcOk);
}

console.log("\n[2] 多协议同帧头同长度同校验 → matchBestProtocol 按 CMD 筛选");
{
  const pB0 = makeSimpleCmdProto("p_b0", "心跳请求", 0xb0, "tx");
  const pB2 = makeSimpleCmdProto("p_b2", "车头请求", 0xb2, "tx");
  const pB3 = makeSimpleCmdProto("p_b3", "车厢请求", 0xb3, "tx");
  const protos = [pB0, pB2, pB3];

  const fB3 = encodeMessage(pB3, pB3.messages[0], { payload: 0x1122 });
  // 故意让 activeProtocolId 停在 p_b0 上，确认依然按 CMD 匹配到 p_b3
  const res = matchBestProtocol(protos, fB3, "tx", "p_b0");
  check("活跃协议是 B0，仍按 CMD 命中 车厢请求(p_b3)", res?.proto.id === "p_b3", res?.proto.name);
  check("cmdMatched=true 且 cmdHex=B3", res?.cmdMatched === true && res?.cmdHex === "B3", `${res?.cmdMatched}/${res?.cmdHex}`);
}

console.log("\n[3] 相同 CMD (0xB0) 的收/发双向协议 → CMD 命中后再按收发区分");
{
  const txB0 = makeSimpleCmdProto("tx_b0", "心跳下发", 0xb0, "tx");
  const rxB0 = makeSimpleCmdProto("rx_b0", "心跳应答", 0xb0, "rx");
  const f = encodeMessage(txB0, txB0.messages[0], {});

  const mTx = matchBestProtocol([rxB0, txB0], f, "tx");
  const mRx = matchBestProtocol([txB0, rxB0], f, "rx");
  check("发送方向命中 tx_b0", mTx?.proto.id === "tx_b0", mTx?.proto.id);
  check("接收方向命中 rx_b0", mRx?.proto.id === "rx_b0", mRx?.proto.id);
}

console.log("\n[4] 未知 CMD (0xB9) 不得被强行匹配到 0xB0");
{
  const pB0 = makeSimpleCmdProto("p_b0", "心跳请求", 0xb0, "tx");
  const pB9 = makeSimpleCmdProto("p_b9", "临时帧", 0xb9, "tx");
  const unknownFrame = encodeMessage(pB9, pB9.messages[0], {});
  const res = matchBestProtocol([pB0], unknownFrame, "rx");
  check("0xB9 对 0xB0 返回 cmdMismatch=true", res?.cmdMismatch === true, String(res?.cmdMismatch));
  check("仍然保留实际提取的 cmdHex=B9", res?.cmdHex === "B9", res?.cmdHex);
}

console.log("\n[5] AI TSV 多指令抽取 → 自动提取 CMD 期望值与元数据");
{
  const sampleDoc = `
CSVS ->操作控制板 心跳请求 0xCA 0x35 n 255-n 0xB0 通用控制标志 设定预启动时间 总加和
CSVS ->操作控制板 车头请求 0xCA 0x35 n 255-n 0xB2 车辆编号 车厢屏蔽 总加和
CSVS ->操作控制板 车厢请求 0xCA 0x35 n 255-n 0xB3 车辆编号 车厢编号 总加和
`;
  const draft = localDraft(sampleDoc);
  const proto = draft.protocols?.[0] ?? draft.protocol;
  check("抽取出 3 条报文", proto.messages.length === 3, `${proto.messages.length}`);
  const metas = proto.messages.map((m) => extractMessageCmdMeta(m));
  check("CMD 元数据依次为 B0 / B2 / B3", metas.map((m) => m?.hex).join("/") === "B0/B2/B3", metas.map((m) => m?.hex).join("/"));
  check("每个 CMD 都带有 exact expect", proto.messages.every((m) => typeof extractMessageCmdMeta(m)?.field.expect === "number"));
  check("AI 协议自动把 framing.prefix 设为 CA 35 而非硬编码 AA 55", proto.framing.prefix === "CA 35", proto.framing.prefix);
  check("AI 协议长度偏移相对帧头后为 0", proto.framing.lengthField?.offset === 0, String(proto.framing.lengthField?.offset));
}

console.log("\n[6] 每个产品自定义默认帧头 / 校验 → 模板改写 + 智能拆分");
{
  const customized = applyProductDefaultsToProtocol(PLC_PROTOCOL, "CA 35", "ADD8", "plc");
  check("定制后 framing.prefix 为 CA 35", customized.framing.prefix === "CA 35", customized.framing.prefix);
  check("首字段 hex 替换为 CA 35", customized.messages[0].fields[0].hex === "CA 35", customized.messages[0].fields[0].hex);

  // 3 字节自定义帧头：FE EF 01 | cmd=B0 | val=12 34 | sum
  const body3 = parseHex("FE EF 01 B0 12 34");
  const sum3 = body3.reduce((a, b) => (a + b) & 0xff, 0);
  const split3 = autoSplitHexFields([...body3, sum3], "FE EF 01");
  check("3字节产品默认帧头精准切出 3B header", split3.fields[0].name === "header" && split3.fields[0].hex === "FE EF 01" && split3.fields[0].size === 3, `${split3.fields[0].hex} (${split3.fields[0].size}B)`);
  check("紧接着正确拆出 cmd=B0", split3.fields[1].name === "cmd" && split3.fields[1].value === 0xb0);

  const inferred = inferFramingFromFields(customized.messages[0].fields, "CA 35");
  check("inferFramingFromFields 识别 length-field + CA 35", inferred.mode === "length-field" && inferred.prefix === "CA 35");
}

console.log("\n[7] 自定义终端匹配规则 → 偏移/掩码/通配符/优先级/锁定/透传");
{
  const pRuleHigh: PdlProtocol = {
    ...PLC_PROTOCOL,
    id: "custom-high",
    name: "高优自定义协议",
    matchRule: {
      enabled: true,
      logic: "all",
      priority: 20,
      onlyDir: "rx",
      conditions: [
        { id: "c1", offset: 0, hex: "AA 55" },
        { id: "c2", offset: 4, mask: "0F", hex: "05, 06" },
      ],
      pattern: "AA 55 ?? ?? ??",
      requireChecksum: false,
      requireLength: false,
    },
  };
  const pRuleLow: PdlProtocol = {
    ...PLC_PROTOCOL,
    id: "custom-low",
    name: "低优通用协议",
    matchRule: {
      enabled: true,
      logic: "all",
      priority: 5,
      conditions: [{ id: "c3", offset: 0, hex: "AA" }],
    },
  };
  const customBytes = parseHex("AA 55 09 F6 A5 01 02 03 99");
  const evalHighRx = evaluateTerminalMatchRule(pRuleHigh, customBytes, "rx");
  const evalHighTx = evaluateTerminalMatchRule(pRuleHigh, customBytes, "tx");
  check("掩码(0F)+通配模式命中 rx 方向", evalHighRx.ok === true, evalHighRx.reason ?? "");
  check("限 rx 的规则不命中 tx 方向", evalHighTx.ok === false, evalHighTx.reason ?? "");

  const rAuto = resolveFrameDecode([pRuleLow, pRuleHigh], customBytes, "rx", pRuleLow.id, "auto");
  check("auto 模式按优先级选中 高优自定义协议", rAuto.matched && rAuto.proto?.id === "custom-high", rAuto.proto?.name);

  const nonMatching = parseHex("11 22 33 44");
  const rReject = resolveFrameDecode([pRuleLow, pRuleHigh], nonMatching, "rx", pRuleLow.id, "auto");
  check("启用自定义规则但均不满足时，不强行兜底命中", rReject.matched === false);

  const rRaw = resolveFrameDecode([pRuleLow, pRuleHigh], customBytes, "rx", pRuleHigh.id, "raw");
  check("raw 模式纯原始透传不解析", rRaw.matched === false && rRaw.proto === undefined);

  const rLocked = resolveFrameDecode([pRuleLow, pRuleHigh], customBytes, "rx", pRuleLow.id, "locked");
  check("locked 模式严格锁定只用选中协议", rLocked.matched && rLocked.proto?.id === "custom-low", rLocked.proto?.id);
}

console.log("\n[8] 实机 DB 24 10B 心跳 (0xA1) vs 11B 车信息 (0xA2) → 不得误套 11B 车信息");
{
  const pHeartbeat = makeSimpleCmdProto("hb", "心跳", 0xa1, "both");
  pHeartbeat.framing = { mode: "fixed", gapMs: 20, prefix: "DB 24" };
  pHeartbeat.checksum = { algorithm: "ADD8", from: 0, to: "len-1", endian: "big" };
  pHeartbeat.messages[0].fields = [
    { id: "h", name: "header", type: "bytes", size: 2, offset: 0, value: 0, hex: "DB 24", valueFormat: "hex" },
    { id: "l", name: "len", type: "uint", size: 1, offset: 2, value: 10, auto: "frameLength", valueFormat: "hex" },
    { id: "li", name: "lenInv", type: "uint", size: 1, offset: 3, value: 0xf5, valueExpr: "0xFF - len", valueFormat: "hex" },
    { id: "c", name: "cmd", type: "uint", size: 1, offset: 4, value: "A1" as unknown as number, valueFormat: "hex" },
    { id: "d1", name: "flag", type: "uint", size: 1, offset: 5, value: 1 },
    { id: "d2", name: "res", type: "bytes", size: 3, offset: 6, value: 0, hex: "" },
    { id: "sum", name: "sum", type: "crc", size: 1, offset: 9, byteOrder: "ABCD", value: 0 },
  ];

  const pCarInfo = makeSimpleCmdProto("car", "车信息", 0xa2, "both");
  pCarInfo.framing = { mode: "fixed", gapMs: 20, prefix: "DB 24" };
  pCarInfo.checksum = { algorithm: "ADD8", from: 0, to: "len-1", endian: "big" };
  pCarInfo.messages[0].fields = [
    { id: "h", name: "header", type: "bytes", size: 2, offset: 0, value: 0, hex: "DB 24", valueFormat: "hex" },
    { id: "l", name: "len", type: "uint", size: 1, offset: 2, value: 11, auto: "frameLength", valueFormat: "hex" },
    { id: "li", name: "lenInv", type: "uint", size: 1, offset: 3, value: 0xf4, valueExpr: "0xFF - len", valueFormat: "hex" },
    { id: "c", name: "cmd", type: "uint", size: 1, offset: 4, value: 0xa2, expect: 0xa2, valueFormat: "hex" },
    { id: "d", name: "payload", type: "bytes", size: 5, offset: 5, value: 0 },
    { id: "sum", name: "sum", type: "crc", size: 1, offset: 10, byteOrder: "ABCD", value: 0 },
  ];

  const hbFrame = parseHex("DB 24 0A F5 A1 01 00 00 00 A0");
  // Even with activeProtocolId = 车信息 (11B) and string HEX "A1" in 心跳, auto picks 心跳!
  const resAuto = resolveFrameDecode([pCarInfo, pHeartbeat], hbFrame, "tx", pCarInfo.id, "auto");
  check("active=车信息(11B)时，发送 DB 24 0A F5 A1... 自动命中 10B 心跳", resAuto.matched && resAuto.proto?.id === "hb", resAuto.proto?.name);
  check("校验通过且识别 CMD=A1", resAuto.decode?.crcOk === true && resAuto.cmdHex === "A1");

  // Even when Heartbeat is incomplete (cmd.value=0 placeholder), length-matched 心跳 beats wrong-length 车信息
  const pHbZero = makeSimpleCmdProto("hb0", "心跳(占位)", 0, "rx");
  pHbZero.framing = pHeartbeat.framing;
  pHbZero.checksum = pHeartbeat.checksum;
  pHbZero.messages[0].fields = pHeartbeat.messages[0].fields.map((f) =>
    f.id === "c" ? { ...f, value: 0, expect: undefined } : f,
  );
  const resZero = resolveFrameDecode([pCarInfo, pHbZero], hbFrame, "tx", pCarInfo.id, "auto");
  check("心跳 cmd 为默认占位 0 且标记为 rx 时，仍命中 10B 心跳而非 11B 车信息", resZero.matched && resZero.proto?.id === "hb0", resZero.proto?.name);

  // When ONLY 车信息(11B) exists, matched MUST be false (length mismatch)
  const resOnlyCar = resolveFrameDecode([pCarInfo], hbFrame, "tx", pCarInfo.id, "auto");
  check("仅存在 11B 车信息时，10B 帧判定 matched=false", resOnlyCar.matched === false && Boolean(resOnlyCar.banner?.includes("11")));
}

console.log(`\n${"=".repeat(52)}`);
console.log(`结果：${pass} 通过 / ${fail} 失败`);
if (fail) process.exit(1);
console.log("全链路按 CMD 筛选与匹配验证通过 ✅");
