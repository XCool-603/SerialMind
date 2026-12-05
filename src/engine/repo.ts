/**
 * Repository 层（定稿 §9.2 第 6 条）
 * 所有 SQL 集中在这里，将来换成本地/远端双实现只改这一层。
 *
 * 结构：产品 → 子产品（固定协议）→ 角色 / 用例 / 规则；套件在产品级。
 */
import { flush, query, run, tableCount, tx, uuid, utcNow, exec } from "./db";
import type { CaseItem, CaseStep, ProductItem, RoleItem, RuleItem, RunResult, SubProductItem, SuiteItem } from "./types";
import type { ChecksumAlgorithm } from "./crc";

const TENANT = "local";

export interface Workspace {
  products: ProductItem[];
  subProducts: SubProductItem[];
  roles: RoleItem[];
  protocols: { id: string; productId: string; subProductId: string; name: string; version: string; pdlJson: string }[];
  cases: CaseItem[];
  suites: SuiteItem[];
  rules: RuleItem[];
}

function rows<T>(sql: string): T[] {
  return query<T>(sql);
}

function safeJson<T>(v: unknown, fallback: T): T {
  if (typeof v !== "string" || !v) return fallback;
  try {
    return JSON.parse(v) as T;
  } catch {
    return fallback;
  }
}

/* ---------------- 读取 ---------------- */

export function loadWorkspace(): Workspace {
  const products = rows<Record<string, unknown>>(`SELECT * FROM product WHERE deleted_at IS NULL ORDER BY COALESCE(sort_order, 0), created_at`).map((r) => ({
    id: String(r.id),
    name: String(r.name ?? ""),
    description: r.description ? String(r.description) : undefined,
    defaultHeader: r.default_header ? String(r.default_header) : undefined,
    defaultChecksum: r.default_checksum ? (String(r.default_checksum) as ChecksumAlgorithm) : undefined,
  }));

  const subProducts = rows<Record<string, unknown>>(`SELECT * FROM subproduct WHERE deleted_at IS NULL ORDER BY COALESCE(sort_order, 0), created_at`).map((r) => ({
    id: String(r.id),
    productId: String(r.product_id),
    name: String(r.name ?? ""),
    protocolId: String(r.protocol_id ?? ""),
    note: r.note ? String(r.note) : undefined,
    order: Number(r.sort_order ?? 0),
  }));

  const roles = rows<Record<string, unknown>>(`SELECT * FROM role WHERE deleted_at IS NULL ORDER BY COALESCE(sort_order, 0), created_at`).map((r) => ({
    id: String(r.id),
    subProductId: String(r.subproduct_id),
    name: String(r.name ?? ""),
    address: Number(r.address ?? 0),
    note: r.note ? String(r.note) : undefined,
    order: Number(r.sort_order ?? 0),
  }));

  const protocols = rows<Record<string, unknown>>(`SELECT * FROM protocol WHERE deleted_at IS NULL ORDER BY COALESCE(sort_order, 0), created_at`).map((r) => ({
    id: String(r.id),
    productId: String(r.product_id),
    subProductId: String(r.subproduct_id ?? ""),
    name: String(r.name ?? ""),
    version: String(r.version ?? "v1"),
    pdlJson: String(r.pdl_json ?? "{}"),
    order: Number(r.sort_order ?? 0),
  }));

  const cases = rows<Record<string, unknown>>(`SELECT * FROM case_item WHERE deleted_at IS NULL ORDER BY COALESCE(sort_order, 0), created_at`).map((r) => {
    const steps = safeJson<CaseStep[]>(r.steps_json, []);
    const cfg = safeJson<Partial<CaseItem>>(r.config_json, {});
    return {
      id: String(r.id),
      productId: r.product_id ? String(r.product_id) : undefined,
      subProductId: String(r.subproduct_id ?? ""),
      name: String(r.name ?? ""),
      roleId: String(r.role_id ?? ""),
      tags: safeJson<string[]>(r.tags, []),
      status: "idle" as const,
      statusText: "未运行",
      order: Number(r.sort_order ?? 0),
      stepCount: steps.length,
      assertionCount: steps.filter((s) => s.kind === "expect" || s.kind === "assertNo").length,
      dataDriven: r.data_source ? String(r.data_source) : undefined,
      actions: safeJson<CaseItem["actions"]>(r.actions_json, []) as CaseItem["actions"],
      steps,
      yaml: String(r.yaml ?? ""),
      repeat: cfg.repeat,
      intervalMs: cfg.intervalMs,
      retries: cfg.retries,
      maxDurationMs: cfg.maxDurationMs,
      stopOnFail: cfg.stopOnFail,
      vars: cfg.vars,
      targetMessageId: cfg.targetMessageId,
      fieldRules: cfg.fieldRules,
    };
  });

  const suites = rows<Record<string, unknown>>(`SELECT * FROM suite WHERE deleted_at IS NULL ORDER BY COALESCE(sort_order, 0), created_at`).map((r) => ({
    id: String(r.id),
    productId: String(r.product_id),
    name: String(r.name ?? ""),
    count: safeJson<string[]>(r.case_ids, []).length,
    desc: String(r.description ?? ""),
    tag: r.tag ? String(r.tag) : undefined,
    order: Number(r.sort_order ?? 0),
  }));

  const rules = rows<Record<string, unknown>>(`SELECT * FROM rule WHERE deleted_at IS NULL ORDER BY COALESCE(sort_order, 0), created_at`).map((r) => ({
    id: String(r.id),
    subProductId: String(r.subproduct_id ?? ""),
    name: String(r.name ?? ""),
    icon: String(r.icon ?? "\uF215"),
    iconColor: String(r.icon_color ?? "var(--green)"),
    trigger: String(r.trigger_text ?? ""),
    action: String(r.action_text ?? ""),
    enabled: Number(r.enabled ?? 1) === 1,
    hits: Number(r.hits ?? 0),
    lastRun: String(r.last_run ?? "—"),
    order: Number(r.sort_order ?? 0),
  }));

  return { products, subProducts, roles, protocols, cases, suites, rules };
}

export function isEmpty(): boolean {
  // 新版是扁平结构：没有产品也可能有协议 / 用例，不能只看产品表
  return tableCount("product") === 0 && tableCount("protocol") === 0 && tableCount("case_item") === 0;
}

/* ---------------- 写入（整体覆盖，数据量小、事务保证原子） ---------------- */

function dedupById<T extends { id?: string }>(items: T[]): T[] {
  const seen = new Set<string>();
  const out: T[] = [];
  for (const item of items) {
    const id = item?.id ? String(item.id) : uuid();
    if (seen.has(id)) continue;
    seen.add(id);
    out.push(item.id === id ? item : { ...item, id });
  }
  return out;
}

export function saveWorkspace(w: Workspace): void {
  const now = utcNow();
  const products = dedupById(w.products ?? []);
  const subProducts = dedupById(w.subProducts ?? []);
  const roles = dedupById(w.roles ?? []);
  const protocols = dedupById(w.protocols ?? []);
  const cases = dedupById(w.cases ?? []);
  const suites = dedupById(w.suites ?? []);
  const rules = dedupById(w.rules ?? []);
  const fallbackPid = products[0]?.id ?? "";

  tx(() => {
    exec(
      `DELETE FROM product; DELETE FROM subproduct; DELETE FROM role; DELETE FROM protocol;
       DELETE FROM case_item; DELETE FROM suite; DELETE FROM rule;`,
    );

    products.forEach((p, idx) => {
      run(`INSERT INTO product (id, tenant_id, name, description, default_header, default_checksum, created_at, updated_at, rev, sort_order) VALUES (?,?,?,?,?,?,?,?,1,?)`, [
        p.id,
        TENANT,
        p.name ?? "默认工作区",
        p.description ?? null,
        p.defaultHeader ?? null,
        p.defaultChecksum ?? null,
        now,
        now,
        idx,
      ]);
    });

    subProducts.forEach((sp, idx) => {
      run(
        `INSERT INTO subproduct (id, product_id, tenant_id, name, protocol_id, note, created_at, updated_at, rev, sort_order)
         VALUES (?,?,?,?,?,?,?,?,1,?)`,
        [sp.id, sp.productId ?? fallbackPid, TENANT, sp.name ?? "", sp.protocolId ?? "", sp.note ?? null, now, now, idx],
      );
    });

    roles.forEach((r, idx) => {
      run(
        `INSERT INTO role (id, subproduct_id, tenant_id, name, address, note, created_at, updated_at, rev, sort_order)
         VALUES (?,?,?,?,?,?,?,?,1,?)`,
        [r.id, r.subProductId ?? "", TENANT, r.name ?? "", Number(r.address ?? 0) || 0, r.note ?? null, now, now, idx],
      );
    });

    protocols.forEach((p, idx) => {
      run(
        `INSERT INTO protocol (id, product_id, subproduct_id, tenant_id, name, version, pdl_json, source_doc, created_at, updated_at, rev, sort_order)
         VALUES (?,?,?,?,?,?,?,?,?,?,1,?)`,
        [p.id, p.productId ?? fallbackPid, p.subProductId ?? "", TENANT, p.name ?? "未命名协议", p.version ?? "v1", p.pdlJson ?? "{}", null, now, now, idx],
      );
    });

    cases.forEach((c, idx) => {
      const sub = subProducts.find((s) => s.id === c.subProductId);
      const pid = c.productId || sub?.productId || fallbackPid;
      const cfg = {
        repeat: c.repeat,
        intervalMs: c.intervalMs,
        retries: c.retries,
        maxDurationMs: c.maxDurationMs,
        stopOnFail: c.stopOnFail,
        vars: c.vars,
        targetMessageId: c.targetMessageId,
        fieldRules: c.fieldRules,
      };
      run(
        `INSERT INTO case_item (id, product_id, subproduct_id, role_id, tenant_id, name, tags, steps_json, yaml, data_source, actions_json, config_json, created_at, updated_at, rev, sort_order)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`,
        [
          c.id,
          pid,
          c.subProductId ?? "",
          c.roleId ?? "",
          TENANT,
          c.name ?? "未命名用例",
          JSON.stringify(c.tags ?? []),
          JSON.stringify(c.steps ?? []),
          c.yaml ?? "",
          c.dataDriven ?? null,
          JSON.stringify(c.actions ?? []),
          JSON.stringify(cfg),
          now,
          now,
          idx,
        ],
      );
    });

    suites.forEach((s, idx) => {
      run(
        `INSERT INTO suite (id, product_id, tenant_id, name, case_ids, description, tag, created_at, updated_at, rev, sort_order)
         VALUES (?,?,?,?,?,?,?,?,?,1,?)`,
        [s.id, s.productId ?? fallbackPid, TENANT, s.name ?? "", JSON.stringify([]), s.desc ?? "", s.tag ?? null, now, now, idx],
      );
    });

    rules.forEach((r, idx) => {
      const sub = subProducts.find((s) => s.id === r.subProductId);
      run(
        `INSERT INTO rule (id, product_id, subproduct_id, tenant_id, name, icon, icon_color, trigger_text, action_text, enabled, hits, last_run, created_at, updated_at, rev, sort_order)
         VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,1,?)`,
        [
          r.id,
          sub?.productId ?? fallbackPid,
          r.subProductId ?? "",
          TENANT,
          r.name ?? "",
          r.icon ?? "\uF215",
          r.iconColor ?? "var(--green)",
          r.trigger ?? "",
          r.action ?? "",
          r.enabled ? 1 : 0,
          Number(r.hits ?? 0) || 0,
          r.lastRun ?? "—",
          now,
          now,
          idx,
        ],
      );
    });
  });
}

export async function persist(w: Workspace): Promise<void> {
  saveWorkspace(w);
  await flush();
}

/* ---------------- 运行结果（报告持久化） ---------------- */

export function loadRuns(limit = 200): RunResult[] {
  return rows<Record<string, unknown>>(`SELECT * FROM run_result ORDER BY created_at DESC LIMIT ${limit}`).map((r) => ({
    id: String(r.id),
    caseId: String(r.case_id ?? ""),
    caseName: String(r.case_name ?? ""),
    suite: String(r.suite ?? ""),
    startedAt: String(r.started_at ?? ""),
    durationMs: Number(r.duration_ms ?? 0),
    status: (r.status === "pass" ? "pass" : "fail") as RunResult["status"],
    items: safeJson<RunResult["items"]>(r.items_json, []),
    reason: r.reason ? String(r.reason) : undefined,
    stats: r.stats_json ? safeJson<RunResult["stats"]>(r.stats_json, undefined) : undefined,
  }));
}

export function appendRun(r: RunResult): void {
  run(
    `INSERT OR REPLACE INTO run_result (id, case_id, case_name, suite, status, duration_ms, started_at, reason, items_json, stats_json, created_at)
     VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    [
      r.id,
      r.caseId,
      r.caseName,
      r.suite,
      r.status,
      r.durationMs,
      r.startedAt,
      r.reason ?? null,
      JSON.stringify(r.items),
      r.stats ? JSON.stringify(r.stats) : null,
      new Date().toISOString(),
    ],
  );
}

export function clearRunsTable(): void {
  exec("DELETE FROM run_result");
}

export { uuid };
