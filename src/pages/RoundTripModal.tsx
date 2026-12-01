import { useEffect, useMemo } from "react";
import { useStore } from "../engine/store";
import { Icon, IC } from "../components/Icon";
import { decodeFrame, detectChecksum, roundTrip } from "../engine/codec";
import { parseHex, toHex } from "../engine/bytes";
import { ALGORITHM_META, type ChecksumAlgorithm } from "../engine/crc";

export function RoundTripModal() {
  const { showRoundTripModal, setShowRoundTripModal, protocols, activeProtocolId, updateProtocol } = useStore();

  useEffect(() => {
    if (!showRoundTripModal) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        setShowRoundTripModal(false);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [showRoundTripModal, setShowRoundTripModal]);

  const proto = protocols.find((p) => p.id === activeProtocolId);
  const sample = useMemo(() => (proto?.sampleFrame ? parseHex(proto.sampleFrame) : []), [proto?.sampleFrame]);

  const rt = useMemo(() => {
    if (!proto || !sample.length) return null;
    try {
      return roundTrip(proto, sample);
    } catch {
      return null;
    }
  }, [proto, sample]);

  const dec = useMemo(() => {
    if (!proto || !sample.length) return null;
    try {
      return decodeFrame(proto, sample);
    } catch {
      return null;
    }
  }, [proto, sample]);

  const algHits = useMemo(() => {
    if (!proto || !sample.length) return [];
    try {
      return detectChecksum(proto, sample).filter((x) => x.ok);
    } catch {
      return [];
    }
  }, [proto, sample]);

  if (!showRoundTripModal || !proto) return null;

  const byteRow = (bytes: number[], diff: number[], kind: "sample" | "rebuilt") => (
    <div className="byte-chips">
      {bytes.map((b, i) => {
        const isDiff = diff.includes(i);
        const cls = isDiff ? (kind === "rebuilt" ? "byte-chip diff" : "byte-chip len") : "byte-chip";
        return (
          <span key={i} className={cls} title={`偏移 ${i}: 0x${b.toString(16).toUpperCase().padStart(2, "0")}`}>
            {b.toString(16).toUpperCase().padStart(2, "0")}
          </span>
        );
      })}
    </div>
  );

  return (
    <div className="modal-mask" onClick={() => setShowRoundTripModal(false)}>
      <div className="modal" style={{ width: 720 }} onClick={(e) => e.stopPropagation()}>
        <div className="modal-head">
          <span className="modal-icon" style={{ background: rt?.ok ? "var(--bg-green)" : undefined }}>
            <Icon cp={rt?.ok ? IC.check : IC.error} size={12} color={rt?.ok ? "var(--green)" : "var(--red)"} />
          </span>
          <div style={{ flex: 1 }}>
            <div className="row gap-8">
              <span className="modal-title">
                样例帧 round-trip 校验 · {proto.name}
              </span>
              {rt ? (
                <span className={rt.ok ? "pill green" : "pill red"}>
                  {rt.ok ? "逐字节一致" : `${rt.diffIndexes.length} 字节差异`}
                </span>
              ) : (
                <span className="pill amber">缺少样例帧</span>
              )}
            </div>
            <div className="modal-sub">
              {rt
                ? rt.ok
                  ? `解包「${rt.message.name}」后重新组包，与样例帧 ${rt.sample.length} 字节完全一致。`
                  : `解包「${rt.message.name}」后重新组包存在差异${rt.checksumOnly ? "（仅校验位不一致，可点击下方候选校验算法一键修正）" : "，请核对字段长度、字节序或校验起始偏移"}。`
                : "请先在协议页右侧填入一帧真实报文（HEX），再进行逐字节比对。"}
            </div>
          </div>
          <button className="modal-close" onClick={() => setShowRoundTripModal(false)}>
            <Icon cp={IC.close} size={13} color="var(--t3)" />
          </button>
        </div>

        <div className="modal-body">
          {rt && (
            <>
              <div>
                <div className="section-title">
                  <span>逐字节对比（报文：{rt.message.name}）</span>
                  <span className="legend-right">
                    <span>
                      <span className="legend-dot" style={{ background: "var(--bg-panel-4)" }} />
                      一致
                    </span>
                    <span>
                      <span className="legend-dot" style={{ background: "var(--red)" }} />
                      差异
                    </span>
                  </span>
                </div>
                <div className="byte-line">
                  <span className="label">样例帧</span>
                  {byteRow(rt.sample, [], "sample")}
                  <span className="tail">{rt.sample.length} 字节</span>
                </div>
                <div className="byte-line">
                  <span className="label">组包结果</span>
                  {byteRow(rt.rebuilt, rt.diffIndexes, "rebuilt")}
                  <span className="tail">{rt.rebuilt.length} 字节</span>
                </div>
                <div className="offset-line">
                  <span className="label">偏移</span>
                  <span className="offset-chips">
                    {rt.rebuilt.map((_, i) => (
                      <span key={i} className="offset-chip">
                        {i}
                      </span>
                    ))}
                  </span>
                </div>
              </div>

              {algHits.length > 0 && (
                <div className="cause-card">
                  <span className="cause-num">✓</span>
                  <div className="cause-main">
                    <div className="cause-head">
                      <span className="cause-title">校验算法穷举匹配（共命中 {algHits.length} 种）</span>
                      <span className="pill green" style={{ height: 15 }}>自动识别</span>
                    </div>
                    <div className="cause-desc">
                      当前算法：{ALGORITHM_META[proto.checksum.algorithm]?.label ?? proto.checksum.algorithm}（校验起点偏移 from={proto.checksum.from}）。以下算法与样例帧校验字节一致，点击即可直接应用：
                    </div>
                    <div className="cause-actions" style={{ flexWrap: "wrap", gap: 6 }}>
                      {algHits.map((hit) => {
                        const isCur = hit.alg === proto.checksum.algorithm;
                        return (
                          <button
                            key={hit.alg}
                            className={isCur ? "btn sm btn-primary" : "btn sm"}
                            onClick={() => {
                              updateProtocol(proto.id, { checksum: { ...proto.checksum, algorithm: hit.alg as ChecksumAlgorithm } });
                            }}
                          >
                            {isCur ? `✓ 当前已用 ${hit.alg}` : `应用 ${hit.alg}`}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>
              )}

              {dec && (
                <div className="selfcheck">
                  <div className="selfcheck-row">
                    <Icon cp={dec.lengthOk ? IC.check : IC.error} size={11} color={dec.lengthOk ? "var(--green)" : "var(--red)"} />
                    <span className="n">长度校验</span>
                    <span className={`v ${dec.lengthOk ? "ok" : "bad"}`}>
                      {dec.lengthOk ? `样例 ${rt.sample.length}B / 组包 ${rt.rebuilt.length}B` : dec.lengthError}
                    </span>
                  </div>
                  <div className="selfcheck-row">
                    <Icon cp={dec.headerOk ? IC.check : IC.error} size={11} color={dec.headerOk ? "var(--green)" : "var(--red)"} />
                    <span className="n">固定帧头 / 表达式校验</span>
                    <span className={`v ${dec.headerOk ? "ok" : "bad"}`}>
                      {dec.headerOk ? "通过" : dec.headerError}
                    </span>
                  </div>
                  <div className="selfcheck-row">
                    <Icon cp={dec.crcOk ? IC.check : IC.error} size={11} color={dec.crcOk ? "var(--green)" : "var(--red)"} />
                    <span className="n">校验位（{proto.checksum.algorithm}）</span>
                    <span className={`v ${dec.crcOk ? "ok" : "bad"}`}>
                      {dec.crcExpected ? (dec.crcOk ? `通过 (${dec.crcActual})` : `期望 ${dec.crcExpected}，实际 ${dec.crcActual}`) : "无校验字段"}
                    </span>
                  </div>
                  <div className="selfcheck-row">
                    <Icon cp={IC.list} size={11} color="var(--accent)" />
                    <span className="n">字段解包预览</span>
                    <span className="v" style={{ maxWidth: 420, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }} title={toHex(rt.sample)}>
                      {dec.fields.filter((f) => f.field.type !== "crc").map((f) => `${f.field.name}=${f.display}`).join(" · ") || "—"}
                    </span>
                  </div>
                </div>
              )}
            </>
          )}
        </div>

        <div className="modal-foot">
          <span className="spacer" />
          <button className="btn-primary" onClick={() => setShowRoundTripModal(false)}>
            关闭
          </button>
        </div>
      </div>
    </div>
  );
}
