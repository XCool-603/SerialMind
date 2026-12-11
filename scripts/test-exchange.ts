import assert from "node:assert/strict";
import {
  applyImportBundle,
  buildExportBundle,
  parseImportPayload,
  workspaceContentKey,
  type BucketData,
} from "../src/engine/exchange";
import { CRANE_PROTOCOL, type PdlProtocol } from "../src/engine/pdl";
import type { CaseItem, ProductItem } from "../src/engine/types";

let seq = 1;
const makeId = () => `id-${seq++}`;

const protoA: PdlProtocol = {
  ...CRANE_PROTOCOL,
  id: "proto-1",
  name: "主控指令协议",
  productId: "prod-1",
  subProductId: "sub-1",
};

const caseA: CaseItem = {
  id: "case-1",
  productId: "prod-1",
  subProductId: "sub-1",
  name: "握手压测用例",
  roleId: "role-1",
  tags: ["冒烟"],
  status: "idle",
  statusText: "待运行",
  stepCount: 1,
  assertionCount: 0,
  steps: [{ id: "step-1", kind: "send", text: "CA 35 01" }],
  yaml: "",
  actions: [
    {
      id: "act-1",
      name: "周期握手",
      protocolId: "proto-1",
      messageId: protoA.messages[0]?.id,
      intervalMs: 500,
      enabled: true,
      fields: [],
    },
  ],
};

const products: ProductItem[] = [
  { id: "prod-1", name: "产品A", defaultHeader: "CA 35", defaultChecksum: "CRC16_MODBUS" },
];

const buckets: Record<string, BucketData> = {
  "prod-1": {
    subProducts: [{ id: "sub-1", productId: "prod-1", name: "主板", protocolId: "proto-1" }],
    roles: [{ id: "role-1", subProductId: "sub-1", name: "主机", address: 1 }],
    protocols: [protoA],
    rules: [],
    cases: [caseA],
    suites: [{ id: "suite-1", productId: "prod-1", name: "冒烟", count: 1, desc: "" }],
  },
};

// 1. 全量/工作区导出与解析校验
const bundleProduct = buildExportBundle({
  scope: "product",
  products,
  buckets,
  activeProductId: "prod-1",
  quickSends: [{ id: "qs1", enabled: true, hex: true, content: "CA 35", note: "测试" }],
});
const rawBundle = JSON.stringify(bundleProduct);
const parsed = parseImportPayload(rawBundle);
assert.equal(parsed.ok, true);
if (parsed.ok) {
  assert.equal(parsed.summary.scope, "product");
  assert.equal(parsed.summary.protocolCount, 1);
  assert.equal(parsed.summary.caseCount, 1);
  assert.equal(parsed.summary.quickSendCount, 1);
}

// 2. Merge 模式导入到新产品并校验 UUID 重排且内部外键保持一致
if (parsed.ok) {
  const merged = applyImportBundle({
    products,
    buckets,
    activeProductId: "prod-1",
    bundle: parsed.bundle,
    mode: "merge",
    mergeIntoActiveProduct: false,
    makeId,
  });
  assert.equal(merged.products.length, 2);
  const newProd = merged.products[1];
  assert.equal(newProd.name, "产品A (导入)");
  const newBucket = merged.buckets[newProd.id];
  assert.equal(newBucket.protocols.length, 1);
  assert.equal(newBucket.cases.length, 1);
  assert.notEqual(newBucket.protocols[0].id, "proto-1");
  assert.equal(newBucket.subProducts[0].protocolId, newBucket.protocols[0].id);
  assert.equal(newBucket.cases[0].actions?.[0].protocolId, newBucket.protocols[0].id);
  assert.equal(newBucket.cases[0].actions?.[0].messageId, newBucket.protocols[0].messages[0].id);
}

// 3. 单协议导出 & 直接粘贴单协议 JSON 导入当前工作区
const protoBundle = buildExportBundle({
  scope: "protocol",
  products,
  buckets,
  activeProductId: "prod-1",
  protocolId: "proto-1",
});
assert.equal(protoBundle.scope, "protocol");
assert.equal(protoBundle.protocols.length, 1);

const parsedSingle = parseImportPayload(JSON.stringify(protoA));
assert.equal(parsedSingle.ok, true);
if (parsedSingle.ok) {
  const mergedSingle = applyImportBundle({
    products,
    buckets,
    activeProductId: "prod-1",
    bundle: parsedSingle.bundle,
    mode: "merge",
    makeId,
  });
  assert.equal(mergedSingle.buckets["prod-1"].protocols.length, 2);
  assert.notEqual(mergedSingle.buckets["prod-1"].protocols[0].id, "proto-1");
}

// 4. 覆盖模式 (all scope)
const allBundle = buildExportBundle({
  scope: "all",
  products,
  buckets,
  activeProductId: "prod-1",
});
const replaced = applyImportBundle({
  products: [{ id: "other", name: "旧工作区" }],
  buckets: { other: { subProducts: [], roles: [], protocols: [], rules: [], cases: [], suites: [] } },
  activeProductId: "other",
  bundle: allBundle,
  mode: "replace",
  makeId,
});
assert.equal(replaced.products.length, 1);
assert.equal(replaced.products[0].id, "prod-1");
assert.equal(replaced.nextActiveProductId, "prod-1");

// 5. 非法 JSON 防护
const bad1 = parseImportPayload("{broken json");
assert.equal(bad1.ok, false);
const bad2 = parseImportPayload('{"foo": 123}');
assert.equal(bad2.ok, false);

// 6. migrate() 对老表（含 NOT NULL 列）重建后必须保留 default_header / default_checksum / sort_order
import initSqlJs from "sql.js";
import { migrate, hasColumn } from "../src/engine/migrate";

const SQL = await initSqlJs();
const d = new SQL.Database();
d.run(`CREATE TABLE product (id TEXT PRIMARY KEY, legacy_req TEXT NOT NULL, tenant_id TEXT NOT NULL DEFAULT 'local', name TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, rev INTEGER NOT NULL DEFAULT 1, deleted_at TEXT)`);
d.run(`INSERT INTO product (id, legacy_req, name, created_at, updated_at) VALUES ('p1', 'old', '产品1', '2025-01-01', '2025-01-01')`);
migrate(d);
assert.equal(hasColumn(d, "product", "default_header"), true);
assert.equal(hasColumn(d, "product", "default_checksum"), true);
assert.equal(hasColumn(d, "product", "sort_order"), true);
d.close();

// 7. 局域网协同：workspaceContentKey 忽略 exportedAt/游标差异，preferBundleSelection 优先选中宿主当前产品
const bLan1 = buildExportBundle({
  scope: "all",
  products: [
    { id: "empty-prod", name: "默认工作区" },
    { id: "host-prod", name: "盛唐御驾" },
  ],
  buckets: {
    "empty-prod": { subProducts: [], roles: [], protocols: [], rules: [], cases: [], suites: [] },
    "host-prod": { ...buckets["prod-1"], protocols: [{ ...protoA, id: "p-host", productId: "host-prod", name: "心跳应答" }] },
  },
  activeProductId: "host-prod",
  activeProtocolId: "p-host",
});
const bLan2 = { ...bLan1, exportedAt: "2099-01-01T00:00:00.000Z", activeProductId: "empty-prod" };
assert.equal(workspaceContentKey(JSON.stringify(bLan1)), workspaceContentKey(bLan2));

const parsedLan = parseImportPayload(JSON.stringify(bLan1));
assert.equal(parsedLan.ok, true);
if (parsedLan.ok) {
  const synced = applyImportBundle({
    products: [{ id: "empty-prod", name: "默认工作区" }],
    buckets: { "empty-prod": { subProducts: [], roles: [], protocols: [], rules: [], cases: [], suites: [] } },
    activeProductId: "empty-prod",
    bundle: parsedLan.bundle,
    mode: "replace",
    preferBundleSelection: true,
    makeId,
  });
  assert.equal(synced.nextActiveProductId, "host-prod");
  assert.equal(synced.nextActiveProtocolId, "p-host");
}

console.log("[test-exchange] OK: export/import bundle, UUID remap merge, replace, and migrate persistence passed.");
