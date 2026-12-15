import assert from "node:assert/strict";
import {
  buildAutoReplyBytes,
  describeAutoReply,
  matchAutoReply,
  parseAutoReply,
  serializeAutoReply,
} from "../src/engine/autoreply";
import { CRANE_PROTOCOL, type PdlProtocol } from "../src/engine/pdl";
import { encodeMessage } from "../src/engine/codec";

const ackProto: PdlProtocol = {
  ...CRANE_PROTOCOL,
  id: "ack-proto",
  name: "心跳应答",
  framing: { mode: "fixed", length: 5, prefix: "DB 24" },
  checksum: { algorithm: "ADD8", from: 0, append: true },
  messages: [
    {
      id: "ack-msg",
      name: "应答",
      fields: [
        { id: "f1", name: "header", type: "bytes", size: 2, offset: 0, hex: "DB 24" },
        { id: "f2", name: "cmd", type: "uint", size: 1, offset: 2, value: 0xa1, valueFormat: "hex" },
        { id: "f3", name: "status", type: "uint", size: 1, offset: 3, value: 1 },
        { id: "f4", name: "sum", type: "crc", size: 1, offset: 4 },
      ],
    },
  ],
};

// 1. 序列化与反序列化
const spec = {
  matchKind: "cmd" as const,
  matchValue: "0x52",
  sendKind: "proto" as const,
  sendValue: "ack-proto::ack-msg",
  delayMs: 25,
};
const wire = serializeAutoReply(spec);
assert.equal(wire.trigger, "rx:cmd=52");
assert.equal(wire.action, "tx:proto=ack-proto::ack-msg@25ms");

const parsed = parseAutoReply(wire);
assert.ok(parsed);
assert.equal(parsed.matchValue, "52");
assert.equal(parsed.delayMs, 25);

// 2. CMD 匹配 + 坏校验拦截
assert.equal(matchAutoReply(parsed, { bytes: [0xaa, 0x55, 0x52], cmdHex: "52", crcOk: true }), true);
assert.equal(matchAutoReply(parsed, { bytes: [0xaa, 0x55, 0x52], cmdHex: "52", crcOk: false }), false);
assert.equal(matchAutoReply(parsed, { bytes: [0xaa, 0x55, 0x53], cmdHex: "53", crcOk: true }), false);

// 3. HEX 前缀匹配（允许 raw/unmatched 帧）
const hexSpec = {
  matchKind: "hex" as const,
  matchValue: "DB 24 0A",
  sendKind: "hex" as const,
  sendValue: "DB 24 0A F5 A1 01",
  delayMs: 0,
  autoCrc: true,
};
assert.equal(matchAutoReply(hexSpec, { bytes: [0xdb, 0x24, 0x0a, 0xf5], crcOk: false }), true);
assert.equal(matchAutoReply(hexSpec, { bytes: [0xdb, 0x24, 0x0b, 0xf5] }), false);

// 4. 协议匹配与编码生成
const builtProto = buildAutoReplyBytes(parsed, [ackProto]);
const expected = encodeMessage(ackProto, ackProto.messages[0], {});
assert.deepEqual(builtProto, expected);

const builtHex = buildAutoReplyBytes(hexSpec, [ackProto], "ADD8");
assert.equal(builtHex.length, 7);

const desc = describeAutoReply(parsed, [ackProto]);
assert.ok(desc.whenText.includes("0x52"));
assert.ok(desc.thenText.includes("心跳应答"));

console.log("[test-autoreply] OK: serialize, parse, match, and build passed.");
