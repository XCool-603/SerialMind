import type { PdlProtocol, PdlMessage, PdlField } from "./pdl";
import type {
  CaseItem,
  CasePacketAction,
  CaseStep,
  ProductItem,
  QuickSendItem,
  RoleItem,
  RuleItem,
  SubProductItem,
  SuiteItem,
} from "./types";
import { APP_VERSION } from "./version";

export const BUNDLE_SCHEMA = "serialmind-bundle-v1" as const;

export interface BucketData {
  subProducts: SubProductItem[];
  roles: RoleItem[];
  protocols: PdlProtocol[];
  rules: RuleItem[];
  cases: CaseItem[];
  suites: SuiteItem[];
}

export type ExportScope = "all" | "product" | "protocol";
export type ImportMode = "merge" | "replace";

export interface SerialMindExportBundle {
  schema: typeof BUNDLE_SCHEMA;
  exportedAt: string;
  appVersion: string;
  scope: ExportScope;
  activeProductId?: string;
  activeProtocolId?: string;
  note?: string;
  products: ProductItem[];
  subProducts: SubProductItem[];
  roles: RoleItem[];
  protocols: PdlProtocol[];
  rules: RuleItem[];
  cases: CaseItem[];
  suites: SuiteItem[];
  quickSends?: QuickSendItem[];
}

export interface ImportSummary {
  scope: ExportScope;
  sourceLabel: string;
  exportedAt?: string;
  appVersion?: string;
  productCount: number;
  subProductCount: number;
  roleCount: number;
  protocolCount: number;
  ruleCount: number;
  caseCount: number;
  suiteCount: number;
  quickSendCount: number;
}

export type ParseImportResult =
  | { ok: true; bundle: SerialMindExportBundle; summary: ImportSummary }
  | { ok: false; error: string };

export function defaultMakeId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

function cloneJson<T>(v: T): T {
  return JSON.parse(JSON.stringify(v)) as T;
}

function isProtocolLike(x: unknown): x is PdlProtocol {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  const o = x as Record<string, unknown>;
  return typeof o.name === "string" && Array.isArray(o.messages);
}

function normalizeProtocol(p: PdlProtocol, makeId: () => string): PdlProtocol {
  const c = cloneJson(p);
  if (!c.id) c.id = makeId();
  if (!c.version) c.version = "v1.0";
  c.messages = (c.messages ?? []).map((m) => ({
    ...m,
    id: m.id || makeId(),
    name: m.name || "默认报文",
    fields: (m.fields ?? []).map((f) => ({
      ...f,
      id: f.id || makeId(),
    })),
  }));
  return c;
}

/** 构造可导出/同步的 JSON Bundle */
export function buildExportBundle(opts: {
  scope: ExportScope;
  products: ProductItem[];
  buckets: Record<string, BucketData>;
  activeProductId: string;
  activeProtocolId?: string;
  protocolId?: string;
  quickSends?: QuickSendItem[];
  note?: string;
}): SerialMindExportBundle {
  const { scope, products, buckets, activeProductId, activeProtocolId, protocolId, quickSends, note } = opts;
  const now = new Date().toISOString();

  if (scope === "protocol") {
    const bucket = buckets[activeProductId];
    const proto = bucket?.protocols.find((p) => p.id === protocolId) ?? bucket?.protocols[0];
    const prod = products.find((p) => p.id === activeProductId);
    return {
      schema: BUNDLE_SCHEMA,
      exportedAt: now,
      appVersion: APP_VERSION,
      scope: "protocol",
      note: note ?? (proto ? `单协议导出：${proto.name}` : "单协议导出"),
      products: prod ? [cloneJson(prod)] : [],
      subProducts: [],
      roles: [],
      protocols: proto ? [cloneJson(proto)] : [],
      rules: [],
      cases: [],
      suites: [],
    };
  }

  if (scope === "product") {
    const prod = products.find((p) => p.id === activeProductId);
    const b = buckets[activeProductId] ?? {
      subProducts: [],
      roles: [],
      protocols: [],
      rules: [],
      cases: [],
      suites: [],
    };
    return {
      schema: BUNDLE_SCHEMA,
      exportedAt: now,
      appVersion: APP_VERSION,
      scope: "product",
      activeProductId,
      activeProtocolId: activeProtocolId || protocolId,
      note: note ?? (prod ? `工作区导出：${prod.name}` : "工作区导出"),
      products: prod ? [cloneJson(prod)] : [],
      subProducts: cloneJson(b.subProducts),
      roles: cloneJson(b.roles),
      protocols: cloneJson(b.protocols),
      rules: cloneJson(b.rules),
      cases: cloneJson(b.cases),
      suites: cloneJson(b.suites),
      quickSends: quickSends ? cloneJson(quickSends) : undefined,
    };
  }

  // scope === "all"
  const allBuckets = products.map(
    (p) =>
      buckets[p.id] ?? {
        subProducts: [],
        roles: [],
        protocols: [],
        rules: [],
        cases: [],
        suites: [],
      },
  );
  return {
    schema: BUNDLE_SCHEMA,
    exportedAt: now,
    appVersion: APP_VERSION,
    scope: "all",
    activeProductId,
    activeProtocolId: activeProtocolId || protocolId,
    note: note ?? `全量工作区导出（${products.length} 个产品/工作区）`,
    products: cloneJson(products),
    subProducts: cloneJson(allBuckets.flatMap((b) => b.subProducts)),
    roles: cloneJson(allBuckets.flatMap((b) => b.roles)),
    protocols: cloneJson(allBuckets.flatMap((b) => b.protocols)),
    rules: cloneJson(allBuckets.flatMap((b) => b.rules)),
    cases: cloneJson(allBuckets.flatMap((b) => b.cases)),
    suites: cloneJson(allBuckets.flatMap((b) => b.suites)),
    quickSends: quickSends ? cloneJson(quickSends) : undefined,
  };
}

/** 解析并校验导入 JSON（兼容 full bundle / 单协议 / 协议数组） */
export function parseImportPayload(raw: string): ParseImportResult {
  const trimmed = raw.trim();
  if (!trimmed) return { ok: false, error: "JSON 内容为空" };

  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch (e) {
    return { ok: false, error: `JSON 语法解析失败：${(e as Error).message}` };
  }

  const makeId = defaultMakeId;

  // 情况 1：直接是一个协议数组 PdlProtocol[]
  if (Array.isArray(parsed)) {
    const protos = parsed.filter(isProtocolLike).map((p) => normalizeProtocol(p, makeId));
    if (!protos.length) {
      return { ok: false, error: "数组中未检测到有效的协议定义（需包含 name 与 messages 字段）" };
    }
    const bundle: SerialMindExportBundle = {
      schema: BUNDLE_SCHEMA,
      exportedAt: "",
      appVersion: "",
      scope: "protocol",
      products: [],
      subProducts: [],
      roles: [],
      protocols: protos,
      rules: [],
      cases: [],
      suites: [],
    };
    return {
      ok: true,
      bundle,
      summary: {
        scope: "protocol",
        sourceLabel: `协议数组（${protos.length} 份）`,
        productCount: 0,
        subProductCount: 0,
        roleCount: 0,
        protocolCount: protos.length,
        ruleCount: 0,
        caseCount: 0,
        suiteCount: 0,
        quickSendCount: 0,
      },
    };
  }

  if (!parsed || typeof parsed !== "object") {
    return { ok: false, error: "根节点必须是 JSON 对象或协议数组" };
  }

  const obj = parsed as Record<string, unknown>;

  // 情况 2：单份 PdlProtocol JSON
  if (isProtocolLike(obj) && !Array.isArray(obj.protocols)) {
    const proto = normalizeProtocol(obj, makeId);
    const bundle: SerialMindExportBundle = {
      schema: BUNDLE_SCHEMA,
      exportedAt: "",
      appVersion: "",
      scope: "protocol",
      products: [],
      subProducts: [],
      roles: [],
      protocols: [proto],
      rules: [],
      cases: [],
      suites: [],
    };
    return {
      ok: true,
      bundle,
      summary: {
        scope: "protocol",
        sourceLabel: `单协议：${proto.name}`,
        productCount: 0,
        subProductCount: 0,
        roleCount: 0,
        protocolCount: 1,
        ruleCount: 0,
        caseCount: 0,
        suiteCount: 0,
        quickSendCount: 0,
      },
    };
  }

  // 情况 3：标准 SerialMind Bundle（兼容省略字段的轻量包）
  const products = Array.isArray(obj.products) ? (cloneJson(obj.products) as ProductItem[]) : [];
  const subProducts = Array.isArray(obj.subProducts) ? (cloneJson(obj.subProducts) as SubProductItem[]) : [];
  const roles = Array.isArray(obj.roles) ? (cloneJson(obj.roles) as RoleItem[]) : [];
  const rawProtocols = Array.isArray(obj.protocols) ? obj.protocols : [];
  const protocols = rawProtocols.filter(isProtocolLike).map((p) => normalizeProtocol(p, makeId));
  const rules = Array.isArray(obj.rules) ? (cloneJson(obj.rules) as RuleItem[]) : [];
  const cases = Array.isArray(obj.cases) ? (cloneJson(obj.cases) as CaseItem[]) : [];
  const suites = Array.isArray(obj.suites) ? (cloneJson(obj.suites) as SuiteItem[]) : [];
  const quickSends = Array.isArray(obj.quickSends) ? (cloneJson(obj.quickSends) as QuickSendItem[]) : undefined;

  if (!products.length && !protocols.length && !cases.length && !subProducts.length && !quickSends?.length) {
    return {
      ok: false,
      error: "未识别为 SerialMind 导入包（缺少 products / protocols / cases / quickSends 等有效数据）",
    };
  }

  const scopeRaw = obj.scope;
  const scope: ExportScope =
    scopeRaw === "protocol" || scopeRaw === "product" || scopeRaw === "all"
      ? scopeRaw
      : products.length > 1
        ? "all"
        : protocols.length > 0 && !products.length && !cases.length
          ? "protocol"
          : "product";

  const exportedAt = typeof obj.exportedAt === "string" ? obj.exportedAt : undefined;
  const appVersion = typeof obj.appVersion === "string" ? obj.appVersion : undefined;
  const activeProductId = typeof obj.activeProductId === "string" && obj.activeProductId ? obj.activeProductId : undefined;
  const activeProtocolId = typeof obj.activeProtocolId === "string" && obj.activeProtocolId ? obj.activeProtocolId : undefined;
  const bundle: SerialMindExportBundle = {
    schema: BUNDLE_SCHEMA,
    exportedAt: exportedAt ?? "",
    appVersion: appVersion ?? "",
    scope,
    activeProductId,
    activeProtocolId,
    note: typeof obj.note === "string" ? obj.note : undefined,
    products,
    subProducts,
    roles,
    protocols,
    rules,
    cases,
    suites,
    quickSends,
  };

  return {
    ok: true,
    bundle,
    summary: {
      scope,
      sourceLabel:
        bundle.note ||
        (scope === "all"
          ? `全量工作区包（${products.length} 工作区）`
          : scope === "product"
            ? `工作区包（${products[0]?.name ?? "未命名"}）`
            : `协议包（${protocols.length} 份协议）`),
      exportedAt,
      appVersion,
      productCount: products.length,
      subProductCount: subProducts.length,
      roleCount: roles.length,
      protocolCount: protocols.length,
      ruleCount: rules.length,
      caseCount: cases.length,
      suiteCount: suites.length,
      quickSendCount: quickSends?.length ?? 0,
    },
  };
}

function remapSteps(steps: CaseStep[], makeId: () => string): CaseStep[] {
  return steps.map((st) => ({
    ...cloneJson(st),
    id: makeId(),
    children: st.children ? remapSteps(st.children, makeId) : undefined,
    elseChildren: st.elseChildren ? remapSteps(st.elseChildren, makeId) : undefined,
  }));
}

function remapBucketEntities(params: {
  subProducts: SubProductItem[];
  roles: RoleItem[];
  protocols: PdlProtocol[];
  rules: RuleItem[];
  cases: CaseItem[];
  suites: SuiteItem[];
  productMap: Map<string, string>;
  fallbackProductId: string;
  makeId: () => string;
}): BucketData {
  const { productMap, fallbackProductId, makeId } = params;

  const mapPid = (pid?: string) => (pid && productMap.get(pid)) || fallbackProductId;

  const subMap = new Map<string, string>();
  for (const sp of params.subProducts) {
    subMap.set(sp.id, makeId());
  }

  const protoMap = new Map<string, string>();
  const msgMap = new Map<string, string>();
  for (const p of params.protocols) {
    protoMap.set(p.id, makeId());
    for (const m of p.messages ?? []) {
      msgMap.set(m.id, makeId());
    }
  }

  const roleMap = new Map<string, string>();
  for (const r of params.roles) {
    roleMap.set(r.id, makeId());
  }

  const protocols: PdlProtocol[] = params.protocols.map((p) => {
    const newId = protoMap.get(p.id)!;
    const messages: PdlMessage[] = (p.messages ?? []).map((m) => ({
      ...cloneJson(m),
      id: msgMap.get(m.id) ?? makeId(),
      fields: (m.fields ?? []).map((f): PdlField => ({
        ...cloneJson(f),
        id: makeId(),
      })),
    }));
    return {
      ...cloneJson(p),
      id: newId,
      productId: mapPid(p.productId),
      subProductId: p.subProductId ? (subMap.get(p.subProductId) ?? p.subProductId) : "",
      messages,
    };
  });

  const subProducts: SubProductItem[] = params.subProducts.map((sp) => ({
    ...cloneJson(sp),
    id: subMap.get(sp.id)!,
    productId: mapPid(sp.productId),
    protocolId: sp.protocolId ? (protoMap.get(sp.protocolId) ?? sp.protocolId) : "",
  }));

  const roles: RoleItem[] = params.roles.map((r) => ({
    ...cloneJson(r),
    id: roleMap.get(r.id)!,
    subProductId: subMap.get(r.subProductId) ?? r.subProductId,
  }));

  const rules: RuleItem[] = params.rules.map((rl) => ({
    ...cloneJson(rl),
    id: makeId(),
    subProductId: subMap.get(rl.subProductId) ?? rl.subProductId,
  }));

  const cases: CaseItem[] = params.cases.map((c) => {
    const actions: CasePacketAction[] | undefined = c.actions?.map((a) => ({
      ...cloneJson(a),
      id: makeId(),
      protocolId: protoMap.get(a.protocolId) ?? a.protocolId,
      messageId: a.messageId ? (msgMap.get(a.messageId) ?? a.messageId) : undefined,
    }));
    return {
      ...cloneJson(c),
      id: makeId(),
      productId: mapPid(c.productId),
      subProductId: c.subProductId ? (subMap.get(c.subProductId) ?? c.subProductId) : "",
      roleId: c.roleId ? (roleMap.get(c.roleId) ?? c.roleId) : "",
      targetMessageId: c.targetMessageId ? (msgMap.get(c.targetMessageId) ?? c.targetMessageId) : undefined,
      actions,
      steps: remapSteps(c.steps ?? [], makeId),
    };
  });

  const suites: SuiteItem[] = params.suites.map((su) => ({
    ...cloneJson(su),
    id: makeId(),
    productId: mapPid(su.productId),
  }));

  return { subProducts, roles, protocols, rules, cases, suites };
}

/** 生成忽略导出时间戳与临时激活游标的工作区内容指纹，避免局域网同步误判或回环 */
export function workspaceContentKey(rawOrBundle: string | SerialMindExportBundle): string {
  try {
    const obj =
      typeof rawOrBundle === "string"
        ? (JSON.parse(rawOrBundle) as Partial<SerialMindExportBundle>)
        : rawOrBundle;
    if (!obj || typeof obj !== "object") return String(rawOrBundle ?? "");
    return JSON.stringify({
      products: obj.products ?? [],
      subProducts: obj.subProducts ?? [],
      roles: obj.roles ?? [],
      protocols: obj.protocols ?? [],
      rules: obj.rules ?? [],
      cases: obj.cases ?? [],
      suites: obj.suites ?? [],
      quickSends: obj.quickSends ?? null,
    });
  } catch {
    return typeof rawOrBundle === "string" ? rawOrBundle.trim() : "";
  }
}

/** 将解析后的 Bundle 合并或覆盖到现有工作区结构，返回新状态与统计信息 */
export function applyImportBundle(opts: {
  products: ProductItem[];
  buckets: Record<string, BucketData>;
  activeProductId: string;
  bundle: SerialMindExportBundle;
  mode: ImportMode;
  mergeIntoActiveProduct?: boolean;
  preferBundleSelection?: boolean;
  makeId?: () => string;
}): {
  products: ProductItem[];
  buckets: Record<string, BucketData>;
  nextActiveProductId: string;
  nextActiveProtocolId?: string;
  importedProtocols: number;
  importedCases: number;
  importedProducts: number;
} {
  const {
    products: prevProducts,
    buckets: prevBuckets,
    activeProductId,
    bundle,
    mode,
    mergeIntoActiveProduct = false,
    preferBundleSelection = false,
    makeId = defaultMakeId,
  } = opts;

  const products = cloneJson(prevProducts);
  const buckets: Record<string, BucketData> = {};
  for (const [k, v] of Object.entries(prevBuckets)) {
    buckets[k] = cloneJson(v);
  }

  const ensureBucket = (pid: string): BucketData => {
    if (!buckets[pid]) {
      buckets[pid] = { subProducts: [], roles: [], protocols: [], rules: [], cases: [], suites: [] };
    }
    return buckets[pid];
  };

  if (mode === "replace") {
    if (bundle.scope === "all" && bundle.products.length > 0) {
      const nextProducts = cloneJson(bundle.products);
      const nextBuckets: Record<string, BucketData> = {};
      const firstId = nextProducts[0].id;
      for (const p of nextProducts) {
        nextBuckets[p.id] = {
          subProducts: cloneJson(bundle.subProducts.filter((x) => x.productId === p.id)),
          roles: cloneJson(
            bundle.roles.filter((r) => bundle.subProducts.some((sp) => sp.id === r.subProductId && sp.productId === p.id)),
          ),
          protocols: cloneJson(bundle.protocols.filter((x) => (x.productId || firstId) === p.id)),
          rules: cloneJson(
            bundle.rules.filter((r) => bundle.subProducts.some((sp) => sp.id === r.subProductId && sp.productId === p.id)),
          ),
          cases: cloneJson(
            bundle.cases.filter((c) => {
              if (c.productId) return c.productId === p.id;
              const spHit = bundle.subProducts.find((sp) => sp.id === c.subProductId);
              return spHit ? spHit.productId === p.id : p.id === firstId;
            }),
          ),
          suites: cloneJson(bundle.suites.filter((s) => s.productId === p.id)),
        };
      }
      const bundlePid = bundle.activeProductId && nextBuckets[bundle.activeProductId] ? bundle.activeProductId : "";
      const nextActiveProductId = preferBundleSelection
        ? bundlePid || (nextBuckets[activeProductId] ? activeProductId : firstId)
        : nextBuckets[activeProductId]
          ? activeProductId
          : bundlePid || firstId;
      const targetBucket = nextBuckets[nextActiveProductId];
      const nextActiveProtocolId =
        bundle.activeProtocolId && targetBucket?.protocols.some((p) => p.id === bundle.activeProtocolId)
          ? bundle.activeProtocolId
          : undefined;
      return {
        products: nextProducts,
        buckets: nextBuckets,
        nextActiveProductId,
        nextActiveProtocolId,
        importedProtocols: bundle.protocols.length,
        importedCases: bundle.cases.length,
        importedProducts: nextProducts.length,
      };
    }

    // replace for single product or protocol into activeProductId
    const targetPid = activeProductId || products[0]?.id || makeId();
    if (!products.some((p) => p.id === targetPid)) {
      const srcProd = bundle.products[0];
      products.push(
        srcProd
          ? { ...cloneJson(srcProd), id: targetPid }
          : { id: targetPid, name: "默认工作区" },
      );
    } else if (bundle.scope === "product" && bundle.products[0]) {
      const srcProd = bundle.products[0];
      const idx = products.findIndex((p) => p.id === targetPid);
      products[idx] = {
        ...products[idx],
        name: srcProd.name || products[idx].name,
        description: srcProd.description ?? products[idx].description,
        defaultHeader: srcProd.defaultHeader ?? products[idx].defaultHeader,
        defaultChecksum: srcProd.defaultChecksum ?? products[idx].defaultChecksum,
      };
    }

    if (bundle.scope === "protocol") {
      const b = ensureBucket(targetPid);
      const pidMap = new Map<string, string>();
      const remapped = remapBucketEntities({
        subProducts: [],
        roles: [],
        protocols: bundle.protocols,
        rules: [],
        cases: [],
        suites: [],
        productMap: pidMap,
        fallbackProductId: targetPid,
        makeId,
      });
      for (const np of remapped.protocols) {
        const hitIdx = b.protocols.findIndex((x) => x.name === np.name && x.version === np.version);
        if (hitIdx >= 0) {
          b.protocols[hitIdx] = { ...np, id: b.protocols[hitIdx].id };
        } else {
          b.protocols.unshift(np);
        }
      }
      return {
        products,
        buckets,
        nextActiveProductId: targetPid,
        importedProtocols: remapped.protocols.length,
        importedCases: 0,
        importedProducts: 0,
      };
    }

    const srcPid = bundle.products[0]?.id ?? "";
    const pidMap = new Map<string, string>();
    if (srcPid) pidMap.set(srcPid, targetPid);
    buckets[targetPid] = remapBucketEntities({
      subProducts: bundle.subProducts,
      roles: bundle.roles,
      protocols: bundle.protocols,
      rules: bundle.rules,
      cases: bundle.cases,
      suites: bundle.suites,
      productMap: pidMap,
      fallbackProductId: targetPid,
      makeId,
    });
    return {
      products,
      buckets,
      nextActiveProductId: targetPid,
      importedProtocols: buckets[targetPid].protocols.length,
      importedCases: buckets[targetPid].cases.length,
      importedProducts: 1,
    };
  }

  // mode === "merge"
  const shouldMergeIntoActive =
    mergeIntoActiveProduct || bundle.scope === "protocol" || bundle.products.length === 0;

  if (shouldMergeIntoActive) {
    const targetPid = activeProductId || products[0]?.id || makeId();
    if (!products.some((p) => p.id === targetPid)) {
      products.push({ id: targetPid, name: bundle.products[0]?.name || "默认工作区" });
    }
    const pidMap = new Map<string, string>();
    for (const p of bundle.products) pidMap.set(p.id, targetPid);
    const remapped = remapBucketEntities({
      subProducts: bundle.subProducts,
      roles: bundle.roles,
      protocols: bundle.protocols,
      rules: bundle.rules,
      cases: bundle.cases,
      suites: bundle.suites,
      productMap: pidMap,
      fallbackProductId: targetPid,
      makeId,
    });
    const b = ensureBucket(targetPid);
    b.subProducts.push(...remapped.subProducts);
    b.roles.push(...remapped.roles);
    b.protocols = [...remapped.protocols, ...b.protocols];
    b.rules.push(...remapped.rules);
    b.cases.push(...remapped.cases);
    for (const su of remapped.suites) {
      if (!b.suites.some((x) => x.name === su.name)) b.suites.push(su);
    }
    return {
      products,
      buckets,
      nextActiveProductId: targetPid,
      importedProtocols: remapped.protocols.length,
      importedCases: remapped.cases.length,
      importedProducts: 0,
    };
  }

  // merge creating new product buckets (preserving workspace boundaries)
  const existingNames = new Set(products.map((p) => p.name));
  const pidMap = new Map<string, string>();
  const newProducts: ProductItem[] = [];
  for (const p of bundle.products) {
    const nid = makeId();
    pidMap.set(p.id, nid);
    let name = p.name || "导入工作区";
    if (existingNames.has(name)) name = `${name} (导入)`;
    while (existingNames.has(name)) name = `${name}_`;
    existingNames.add(name);
    const np: ProductItem = { ...cloneJson(p), id: nid, name };
    products.push(np);
    newProducts.push(np);
  }
  const fallbackPid = newProducts[0].id;
  const remapped = remapBucketEntities({
    subProducts: bundle.subProducts,
    roles: bundle.roles,
    protocols: bundle.protocols,
    rules: bundle.rules,
    cases: bundle.cases,
    suites: bundle.suites,
    productMap: pidMap,
    fallbackProductId: fallbackPid,
    makeId,
  });

  for (const np of newProducts) {
    buckets[np.id] = {
      subProducts: remapped.subProducts.filter((x) => x.productId === np.id),
      roles: remapped.roles.filter((r) =>
        remapped.subProducts.some((sp) => sp.id === r.subProductId && sp.productId === np.id),
      ),
      protocols: remapped.protocols.filter((x) => (x.productId || fallbackPid) === np.id),
      rules: remapped.rules.filter((r) =>
        remapped.subProducts.some((sp) => sp.id === r.subProductId && sp.productId === np.id),
      ),
      cases: remapped.cases.filter((c) => {
        if (c.productId) return c.productId === np.id;
        const spHit = remapped.subProducts.find((sp) => sp.id === c.subProductId);
        return spHit ? spHit.productId === np.id : np.id === fallbackPid;
      }),
      suites: remapped.suites.filter((s) => s.productId === np.id),
    };
  }

  return {
    products,
    buckets,
    nextActiveProductId: newProducts[0].id,
    importedProtocols: remapped.protocols.length,
    importedCases: remapped.cases.length,
    importedProducts: newProducts.length,
  };
}

/** 触发浏览器下载 .json 文件 */
export function downloadJsonFile(filename: string, content: string): void {
  const blob = new Blob([content], { type: "application/json;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
