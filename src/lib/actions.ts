/**
 * 共用动作（新建 / 重命名 / 删除 / 绑定协议）。
 * 结构：产品 → 子产品（固定协议）→ 角色 / 用例 / 规则；套件在产品级。
 */
import { useStore } from "../engine/store";
import { PROTOCOL_TEMPLATES } from "../engine/pdl";
import { CHECKSUM_ALGORITHMS, type ChecksumAlgorithm } from "../engine/crc";
import type { CaseItem, CaseStep, ProductItem, RoleItem, RuleItem, SubProductItem, SuiteItem } from "../engine/types";

const s = () => useStore.getState();

/* ---------------- 通用 ---------------- */
export function confirmDelete(title: string, desc: string, onOk: () => void) {
  s().openDialog({ kind: "confirm", title, desc, danger: true, okText: "删除", onOk });
}

function prompt(title: string, label: string, value: string, okText: string, onOk: (v: string) => void, desc?: string) {
  s().openDialog({
    kind: "form",
    title,
    desc,
    fields: [{ key: "name", label, value }],
    okText,
    onOk: (v) => v.name?.trim() && onOk(v.name.trim()),
  });
}

/* ---------------- 工作区 ---------------- */
export function newProduct() {
  s().openDialog({
    kind: "form",
    title: "新建工作区（产品）",
    desc: "不同产品帧头各不相同，可在创建时直接指定默认帧头与校验算法；后续新建协议和 AI 抽取会自动优先沿用。",
    fields: [
      { key: "name", label: "产品名称", value: "", placeholder: "例如：操作控制板 V2" },
      { key: "defaultHeader", label: "默认帧头 (HEX)", value: "", placeholder: "可选，如 CA 35 / DE 21 / AA 55" },
      {
        key: "defaultChecksum",
        label: "默认校验算法",
        type: "select",
        value: "",
        options: [
          { value: "", label: "不指定（沿用各模板默认值）" },
          ...CHECKSUM_ALGORITHMS.map((a) => ({ value: a, label: a })),
        ],
      },
    ],
    okText: "创建",
    onOk: (v) => {
      const name = v.name?.trim();
      if (!name) return;
      s().createProduct(name, {
        defaultHeader: v.defaultHeader?.trim() || undefined,
        defaultChecksum: (v.defaultChecksum || undefined) as ChecksumAlgorithm | undefined,
      });
    },
  });
}
export function editProductDefaults(p: ProductItem) {
  s().openDialog({
    kind: "form",
    title: `产品默认帧头与校验 · ${p.name}`,
    desc: "每个产品的帧头都不一样：设置默认帧头后，在本产品下「新建协议」「从报文拆分」「AI 抽取」都会自动按此帧头处理。",
    fields: [
      { key: "name", label: "产品名称", value: p.name },
      { key: "defaultHeader", label: "默认帧头 (HEX)", value: p.defaultHeader ?? "", placeholder: "如 CA 35 / DE 21 / AA 55（留空不预设）" },
      {
        key: "defaultChecksum",
        label: "默认校验算法",
        type: "select",
        value: p.defaultChecksum ?? "",
        options: [
          { value: "", label: "不指定（沿用各模板默认值）" },
          ...CHECKSUM_ALGORITHMS.map((a) => ({ value: a, label: a })),
        ],
      },
    ],
    okText: "保存默认配置",
    onOk: (v) => {
      s().updateProduct(p.id, {
        name: v.name?.trim() || p.name,
        defaultHeader: v.defaultHeader?.trim() ?? "",
        defaultChecksum: (v.defaultChecksum || undefined) as ChecksumAlgorithm | undefined,
      });
    },
  });
}
export function renameProduct(p: ProductItem) {
  prompt("重命名工作区", "工作区名称", p.name, "保存", (name) => s().renameProduct(p.id, name));
}
export function deleteProduct(p: ProductItem) {
  confirmDelete("删除工作区", `确定删除「${p.name}」？其下协议和用例会一并移除。`, () => s().deleteProduct(p.id));
}

/* ---------------- 子产品 ---------------- */
export function newSubProduct() {
  s().openDialog({
    kind: "form",
    title: "新建子产品",
    desc: "子产品 = 一个被测算的功能单元（起升控制 / 小车控制…）。先选协议类型，之后可以在它下面加多个协议（心跳 / 上线 / 查询…）。",
    fields: [
      { key: "name", label: "名称", value: "", placeholder: "例如：起升控制" },
      {
        key: "template",
        label: "协议类型",
        type: "select" as const,
        value: "plc",
        options: PROTOCOL_TEMPLATES.map((t) => ({ value: t.id, label: `${t.label} — ${t.desc}` })),
      },
    ],
    okText: "创建",
    onOk: (v) => {
      if (!v.name?.trim()) return;
      s().createSubProduct(v.name.trim(), v.template || "plc");
    },
  });
}

export function renameSubProduct(sp: SubProductItem) {
  prompt("重命名子产品", "名称", sp.name, "保存", (name) => s().updateSubProduct(sp.id, { name }));
}

export function deleteSubProduct(sp: SubProductItem) {
  confirmDelete(
    "删除子产品",
    `确定删除「${sp.name}」？其下角色、用例、规则会一并移除（协议保留）。`,
    () => s().deleteSubProduct(sp.id),
  );
}

/** 给子产品挑一个协议（已有协议里选，或新建） */
export function pickSubProductProtocol(sp: SubProductItem) {
  const st = s();
  const opts = st.protocols.map((p) => ({ value: p.id, label: `${p.name} ${p.version}` }));
  st.openDialog({
    kind: "form",
    title: `为「${sp.name}」选择协议`,
    desc: opts.length ? "每个子产品固定绑定一个协议。" : "还没有协议，先去「协议」页新建，或用 AI 草稿生成。",
    fields: opts.length
      ? [{ key: "protocolId", label: "协议", type: "select" as const, value: sp.protocolId || opts[0].value, options: opts }]
      : [{ key: "protocolId", label: "协议", value: "" }],
    okText: "绑定",
    onOk: (v) => {
      if (!v.protocolId?.trim()) return;
      s().updateSubProduct(sp.id, { protocolId: v.protocolId.trim() });
      s().setActiveSubProduct(sp.id);
    },
  });
}

/* ---------------- 角色 ---------------- */
export function newRole() {
  const st = s();
  if (!st.subProducts.length) {
    st.openDialog({
      kind: "confirm",
      title: "先建子产品",
      desc: "角色属于某个子产品，请先新建一个子产品。",
      okText: "去新建子产品",
      onOk: () => newSubProduct(),
    });
    return;
  }
  st.openDialog({
    kind: "form",
    title: "新建角色",
    desc: "角色 = 总线上的一个身份（起升PLC / 上位机 / 变频器）。串口在顶栏选，不属于角色。",
    fields: [
      { key: "name", label: "角色名", value: "", placeholder: "例如：起升PLC" },
      { key: "address", label: "站号", value: "1", type: "number" },
      { key: "note", label: "备注", value: "", placeholder: "可选" },
    ],
    okText: "创建",
    onOk: (v) => {
      if (!v.name?.trim()) return;
      s().createRole({ name: v.name.trim(), address: Number(v.address) || 0, note: v.note?.trim() || undefined });
    },
  });
}

export function editRole(r: RoleItem) {
  s().openDialog({
    kind: "form",
    title: `编辑角色「${r.name}」`,
    fields: [
      { key: "name", label: "角色名", value: r.name },
      { key: "address", label: "站号", value: String(r.address), type: "number" },
      { key: "note", label: "备注", value: r.note ?? "" },
    ],
    okText: "保存",
    onOk: (v) => {
      if (!v.name?.trim()) return;
      s().updateRole(r.id, { name: v.name.trim(), address: Number(v.address) || 0, note: v.note?.trim() || undefined });
    },
  });
}

export function deleteRole(r: RoleItem) {
  confirmDelete("删除角色", `确定删除「${r.name}」？`, () => s().deleteRole(r.id));
}

/* ---------------- 协议 ---------------- */
export function newProtocol() {
  s().openDialog({
    kind: "form",
    title: "新建协议",
    desc: "一个工作区可以有多个协议（心跳 / 控制 / 查询…），各自独立定义帧结构。",
    fields: [
      { key: "name", label: "协议名", value: "", placeholder: "例如：心跳 / 车辆上线" },
      {
        key: "template",
        label: "协议类型",
        type: "select" as const,
        value: "plc",
        options: PROTOCOL_TEMPLATES.map((t) => ({ value: t.id, label: `${t.label} — ${t.desc}` })),
      },
    ],
    okText: "创建",
    onOk: (v) => {
      if (!v.name?.trim()) return;
      s().createProtocol(v.name.trim(), v.template || "plc");
    },
  });
}
export function renameProtocol(id: string, name: string) {
  prompt("重命名协议", "协议名", name, "保存", (v) => s().updateProtocol(id, { name: v }));
}
export function deleteProtocol(id: string, name: string) {
  confirmDelete("删除协议", `确定删除「${name}」？`, () => s().deleteProtocol(id));
}

/* ---------------- 用例 ---------------- */
export function newCase() {
  prompt("新建用例", "用例名", "", "创建", (name) => s().createCase(name), "用例可绑定一个或多个通信协议进行周期/递增下发和断言。");
}
export function renameCase(c: CaseItem) {
  prompt("重命名用例", "用例名", c.name, "保存", (name) => s().updateCase(c.id, { name }));
}
export function deleteCase(c: CaseItem) {
  confirmDelete("删除用例", `确定删除「${c.name}」？`, () => s().deleteCase(c.id));
}

/**
 * 一键生成示例用例：用当前协议生成一个图形化下发任务 + 可选字段断言
 */
export async function createSampleCase() {
  const st = s();
  const proto = st.protocols.find((p) => p.id === st.activeProtocolId);
  if (!proto || !proto.messages[0]?.fields.length) {
    st.openDialog({
      kind: "confirm",
      title: "先有协议才能生成用例",
      desc: "当前没有选中的协议，或者协议里还没有字段。先去「协议」页建好帧结构。",
      okText: "去协议页",
      onOk: () => s().setView("protocol"),
    });
    return;
  }
  const msg = proto.messages[0];
  const target = msg.fields.find(
    (f) => f.type !== "crc" && !f.auto && !f.valueExpr && f.hex === undefined && f.type !== "bytes" && typeof f.value === "number",
  );
  const steps: CaseStep[] = target
    ? [
        {
          id: `s${Date.now()}b`,
          kind: "expect",
          text: "expect",
          detail: "field",
          fields: [{ label: target.name, value: `equals ${Number(target.value ?? 0)}` }],
          timeout: "within 2s",
        },
      ]
    : [];
  s().createCase(`${proto.name} 冒烟`);
  const id = s().activeCaseId;
  s().updateCase(id, {
    intervalMs: 1000,
    repeat: 1,
    actions: [
      {
        id: `act_${Date.now()}`,
        name: `下发「${proto.name}」`,
        protocolId: proto.id,
        messageId: msg.id,
        intervalMs: 1000,
        enabled: true,
        fields: [],
      },
    ],
    steps,
    stepCount: steps.length,
    assertionCount: steps.length,
  });
  s().setView("case");
}

/* ---------------- 规则 ---------------- */
export function newRule() {
  s().openDialog({
    kind: "form",
    title: "新建规则",
    desc: "规则常驻：触发器 → 动作。周期类规则在开启顶栏「自动发送」后由引擎真实驱动。",
    fields: [
      { key: "name", label: "规则名", value: "", placeholder: "例如：心跳 1000ms" },
      { key: "trigger", label: "触发", value: "每 1000ms", placeholder: "每 1000ms / onConnect" },
      { key: "action", label: "动作", value: "发查询帧" },
    ],
    okText: "创建",
    onOk: (v) => {
      if (!v.name?.trim()) return;
      s().createRule(v.name.trim(), v.trigger?.trim() || "每 1000ms", v.action?.trim() || "发查询帧");
    },
  });
}
export function renameRule(r: RuleItem) {
  prompt("重命名规则", "规则名", r.name, "保存", (name) => s().updateRule(r.id, { name }));
}
export function deleteRule(r: RuleItem) {
  confirmDelete("删除规则", `确定删除「${r.name}」？`, () => s().deleteRule(r.id));
}

/* ---------------- 套件 ---------------- */
export function newSuite() {
  s().openDialog({
    kind: "form",
    title: "新建套件",
    desc: "套件按标签筛选用例；标签留空表示包含全部用例。",
    fields: [
      { key: "name", label: "套件名", value: "", placeholder: "例如：专项回归" },
      { key: "tag", label: "标签", value: "", placeholder: "留空=全部" },
    ],
    okText: "创建",
    onOk: (v) => {
      if (!v.name?.trim()) return;
      s().createSuite(v.name.trim(), v.tag?.trim() || undefined);
    },
  });
}
export function deleteSuite(st: SuiteItem) {
  confirmDelete("删除套件", `确定删除「${st.name}」？用例不会被删除。`, () => s().deleteSuite(st.id));
}
