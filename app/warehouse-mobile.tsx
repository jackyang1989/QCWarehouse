"use client";

import Link from "next/link";
import { useCallback, useEffect, useState } from "react";
import { ErrorBlock, Form, Panel, request, stamp, Table, Tag, text, useLoad, type Row } from "./ui";

type OfflineDraft = {
  client_draft_id: string;
  draft_kind: "scan_note" | "receiving_intake" | "exception_report";
  warehouse_id?: string;
  payload: Record<string, unknown>;
  created_at: string;
};

export function WarehouseMobileDesk({ actor }: { actor: Row }) {
  const home = useLoad("/staff/mobile/home");
  const d = home.data;
  const isFixedStation = d?.active_session?.mode === "fixed_capture_station";
  const canLoadInbox = Boolean(d && !isFixedStation && d.capabilities?.inbox_notifications?.enabled);
  const storageKey = actor?.id ? `qcw_mobile_offline_drafts_v1:${actor.id}` : null;

  const [notice, setNotice] = useState<string>();
  const [err, setErr] = useState<string>();
  const [scanResult, setScanResult] = useState<Row | null>(null);
  const [offlineDrafts, setOfflineDrafts] = useState<OfflineDraft[]>([]);
  const [inboxRows, setInboxRows] = useState<Row[]>([]);

  useEffect(() => {
    if (!storageKey) return;
    try {
      const raw = window.localStorage.getItem(storageKey);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (Array.isArray(parsed)) setOfflineDrafts(parsed);
      } else {
        setOfflineDrafts([]);
      }
    } catch {
      // Ignore storage access errors in restricted webviews
    }
  }, [storageKey]);

  const reloadInbox = useCallback(async () => {
    if (!canLoadInbox) {
      setInboxRows([]);
      return;
    }
    try {
      const out = await request("/staff/mobile/inbox?category=all");
      setInboxRows(Array.isArray(out?.rows) ? out.rows : []);
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    }
  }, [canLoadInbox]);

  useEffect(() => {
    void reloadInbox();
  }, [reloadInbox]);

  function saveDrafts(next: OfflineDraft[]) {
    setOfflineDrafts(next);
    if (!storageKey) return;
    try {
      window.localStorage.setItem(storageKey, JSON.stringify(next));
    } catch {
      // Ignore localStorage quota failures
    }
  }

  const rolesList = Array.isArray(actor?.roles) ? actor.roles : [];
  const hasAnyHandheldCap = Boolean(
    d?.capabilities?.scan_lookup?.enabled ||
      d?.capabilities?.receiving_intake?.enabled ||
      d?.capabilities?.exception_report?.enabled,
  );

  return (
    <>
      <div className="page-head">
        <h1>仓库移动端按权作业中心（PAGE-H23 · {rolesList.join(" / ") || "staff"}）</h1>
        <p className="muted">
          遵循 §87.5 / §114.4：固定机位摄影与个人账号手持作业严格隔离；所有能力卡片与仓库作用域由服务端实时计算，离线草稿未获服务端确认前绝不冒充已入库。
        </p>
        <div className="actions" style={{ marginTop: 8 }}>
          <Link className="button sm" href="/wh/execute">PC 质检与摄影台</Link>
          {!isFixedStation && (
            <>
              <Link className="button sm" href="/wh/scan">PC 扫码工作台</Link>
              <Link className="button sm" href="/wh/receiving">PC 连续收货</Link>
              <Link className="button sm" href="/wh/notifications">员工个人收件箱</Link>
            </>
          )}
        </div>
      </div>

      {home.error && <ErrorBlock error={home.error} />}
      {err && <ErrorBlock error={err} />}
      {notice && <p className="notice" role="status">{notice}</p>}
      {!d && !home.error && <p role="status">正在加载服务端权威移动权限、模式会话与个人待办…</p>}

      {d && (
        <>
          <div className="metric-strip" aria-label="移动终端真实会话态势">
            <div className="metric">
              <span>当前终端模式</span>
              <strong>
                <Tag tone={isFixedStation ? "blue" : "green"}>
                  {d.active_session?.mode ?? "handheld_mobile (待激活)"}
                </Tag>
              </strong>
              <small>授权世代 v{d.auth_generation ?? 1} · 禁止切换岗位扩权</small>
            </div>
            <div className="metric">
              <span>占用机位控制租约</span>
              <strong>{(d.active_device_leases ?? []).length} 个</strong>
              <small>切换手持模式需显式释放租约</small>
            </div>
            <div className="metric">
              <span>授权仓库范围</span>
              <strong>{(d.authorized_warehouses ?? []).length} 仓</strong>
              <small>{(d.authorized_warehouses ?? []).map((w: Row) => w.warehouse_code).join(", ") || "默认全仓/无"}</small>
            </div>
            {!isFixedStation && (
              <div className="metric">
                <span>未读个人收件箱 / 本地草稿</span>
                <strong>{d.unread_inbox_count ?? 0} / {offlineDrafts.length}</strong>
                <small>离线草稿需重连重验权限后提交</small>
              </div>
            )}
          </div>

          <Panel title="终端工作模式隔离与显式控制权交接（§114.4）">
            <Form
              label="切换手机作业模式"
              run={async (f) => {
                setErr(undefined);
                const mode = text(f, "mode") || "handheld_mobile";
                const wh = text(f, "warehouse_id").trim();
                const dev = text(f, "device_id").trim();
                const res = await request("/staff/mobile/mode-switch", "POST", {
                  mode,
                  ...(dev ? { device_id: dev } : {}),
                  ...(wh ? { warehouse_id: wh } : {}),
                  release_active_lease: f.get("release_active_lease") === "on",
                });
                setNotice(`已切换至 ${mode}（释放机位租约 ${res.released_leases_count ?? 0} 个）。`);
                home.reload();
              }}
            >
              <div className="grid two">
                <label>目标模式
                  <select name="mode" defaultValue={d.active_session?.mode ?? "handheld_mobile"}>
                    {d.capabilities?.fixed_capture_station?.enabled && (
                      <option value="fixed_capture_station">fixed_capture_station（固定机位摄影设备模式）</option>
                    )}
                    <option value="handheld_mobile">handheld_mobile（个人员工手持移动作业）</option>
                  </select>
                </label>
                <label>目标仓库
                  <select name="warehouse_id" defaultValue={d.active_session?.warehouse_id ?? d.authorized_warehouses?.[0]?.id ?? ""}>
                    <option value="">默认授权仓库</option>
                    {(d.authorized_warehouses ?? []).map((w: Row) => (
                      <option key={w.id} value={w.id}>{w.warehouse_code} · {w.name_zh}</option>
                    ))}
                  </select>
                </label>
              </div>
              {d.capabilities?.fixed_capture_station?.enabled && (
                <label>固定机位已批准设备（进入 fixed_capture_station 必填）
                  <select name="device_id" defaultValue={d.active_session?.device_id ?? d.available_station_devices?.[0]?.id ?? ""}>
                    <option value="">— 不绑定设备（仅限 handheld_mobile）—</option>
                    {(d.available_station_devices ?? []).map((dev: Row) => (
                      <option key={dev.id} value={dev.id}>
                        {dev.device_code} ({dev.device_role} · {dev.warehouse_code} · {dev.online_status})
                      </option>
                    ))}
                  </select>
                </label>
              )}
              <label>
                <input type="checkbox" name="release_active_lease" /> 确认释放并交接当前占用中的 PC 摄影控制租约（从固定机位切回手持时必填）
              </label>
            </Form>
          </Panel>

          {isFixedStation ? (
            <Panel title="固定机位摄影隔离模式（fixed_capture_station）">
              <p className="notice" role="status">
                当前设备处于【固定机位摄影模式】（设备：{d.active_session?.device_code ?? d.active_session?.device_id ?? "已登记机位"}）。依据 §87.5 / §114.4 安全隔离规定，本模式已屏蔽个人收件箱、手持收货、扫码查单与离线草稿；如需恢复手持个人作业，请在上方勾选“确认释放并交接 PC 控制租约”后切换为 handheld_mobile。
              </p>
              <Link className="button sm" href="/wh/execute">前往 PC 多机位摄影控制台 →</Link>
            </Panel>
          ) : (
            <>
              <Panel title="按权能力清单（仅真实已就绪后端开放操作；214B 能力明确门禁隔离）">
                <Table
                  headers={["功能域", "状态", "权威说明 / 电脑端交接"]}
                  rows={[
                    ["扫码查询 (scan_lookup)", d.capabilities?.scan_lookup?.enabled ? <Tag tone="green">已开放</Tag> : <Tag tone="gray">无权限</Tag>, d.capabilities?.scan_lookup?.reason],
                    ["连续扫码收货 (receiving_intake)", d.capabilities?.receiving_intake?.enabled ? <Tag tone="green">已开放</Tag> : <Tag tone="gray">无权限</Tag>, d.capabilities?.receiving_intake?.reason],
                    ["收货/库存异常登记 (exception_report)", d.capabilities?.exception_report?.enabled ? <Tag tone="green">已开放</Tag> : <Tag tone="gray">无权限</Tag>, d.capabilities?.exception_report?.reason],
                    ["个人通知收件箱 (inbox_notifications)", d.capabilities?.inbox_notifications?.enabled ? <Tag tone="green">已开放</Tag> : <Tag tone="gray">无权限</Tag>, d.capabilities?.inbox_notifications?.reason],
                    ["上架移库 (inventory_putaway_move)", <Tag tone="blue">TASK-214B 门禁</Tag>, d.capabilities?.inventory_putaway_move?.reason],
                    ["库存盘点 (stocktake)", <Tag tone="blue">TASK-214B 门禁</Tag>, d.capabilities?.stocktake?.reason],
                    ["拣货打包 (picking_packing)", <Tag tone="blue">TASK-214B 门禁</Tag>, d.capabilities?.picking_packing?.reason],
                    ["出库逐箱交接 (outbound_handover)", <Tag tone="blue">TASK-214B 门禁</Tag>, d.capabilities?.outbound_handover?.reason],
                  ]}
                />
              </Panel>

              <div className="ops-columns">
                {d.capabilities?.scan_lookup?.enabled && (
                  <Panel title="移动端扫码查验（复用 scanWarehouseCode）">
                    <Form
                      label="扫码查询运单 / 包裹 / 实物条码"
                      run={async (f) => {
                        setErr(undefined);
                        const code = text(f, "code").trim();
                        const res = await request("/staff/mobile/scan", "POST", { code });
                        setScanResult(res);
                        setNotice(`扫码完成：${res.kind ?? "query"}。可点击下方 PC 交接链接继续。`);
                      }}
                    >
                      <label>条码 / 运单号<input name="code" placeholder="扫入或输入 PKG- / S- / 快递单号" required /></label>
                    </Form>
                    {scanResult && (
                      <div className="card" style={{ marginTop: 8 }}>
                        <div className="code">命中类型：{scanResult.kind ?? "unknown"}</div>
                        {scanResult.pc_handoff_url && (
                          <Link className="button sm" href={scanResult.pc_handoff_url}>交接回 PC 查看详情 →</Link>
                        )}
                      </div>
                    )}
                  </Panel>
                )}

                {d.capabilities?.receiving_intake?.enabled && (
                  <Panel title="连续扫码收货（复用 continuousCheckInParcel）">
                    <Form
                      label="提交服务器确认收货"
                      run={async (f) => {
                        setErr(undefined);
                        const note = text(f, "condition_note").trim();
                        const res = await request("/staff/mobile/receiving/intake", "POST", {
                          tracking_no: text(f, "tracking_no").trim(),
                          warehouse_id: text(f, "warehouse_id").trim() || undefined,
                          outer_media_ids: [text(f, "outer_media_id").trim()],
                          outer_condition: text(f, "outer_condition") || "intact",
                          ...(note ? { condition_note: note } : {}),
                        });
                        setNotice(`服务器已确认收货，包裹状态：${res.parcel?.state ?? "checked_in"}。`);
                        home.reload();
                      }}
                    >
                      <div className="grid two">
                        <label>卖家快递单号<input name="tracking_no" required minLength={5} /></label>
                        <label>外箱状态<select name="outer_condition" defaultValue="intact">
                          <option value="intact">完好 (intact)</option>
                          <option value="crushed">挤压变形 (crushed)</option>
                          <option value="torn">破损开裂 (torn)</option>
                          <option value="wet">水渍受潮 (wet)</option>
                        </select></label>
                      </div>
                      <div className="grid two">
                        <label>仓库 ID<select name="warehouse_id" defaultValue={d.authorized_warehouses?.[0]?.id ?? ""}>
                          {(d.authorized_warehouses ?? []).map((w: Row) => (
                            <option key={w.id} value={w.id}>{w.warehouse_code} · {w.name_zh}</option>
                          ))}
                        </select></label>
                        <label>外箱实拍证据 Media UUID<input name="outer_media_id" placeholder="先经认证上传会话上传后填入 UUID" required /></label>
                      </div>
                      <label>到仓外观备注（无主预报或外箱非完好单图时至少 4 字）<input name="condition_note" placeholder="如：面单清晰，外箱一角轻微受压" /></label>
                    </Form>
                  </Panel>
                )}
              </div>

              {(d.capabilities?.exception_report?.enabled || hasAnyHandheldCap) && (
                <div className="ops-columns">
                  {d.capabilities?.exception_report?.enabled && (
                    <Panel title="异常登记与取证（复用收货异常 / 事故域）">
                      <Form
                        label="登记包裹或实物异常"
                        run={async (f) => {
                          setErr(undefined);
                          const canRcvExc = Boolean(d.capabilities?.exception_report?.receiving_exception_enabled);
                          const pkgId = canRcvExc ? text(f, "package_id").trim() : "";
                          const itemCode = text(f, "item_code").trim();
                          const res = await request("/staff/mobile/exceptions", "POST", {
                            ...(pkgId ? { package_id: pkgId, exception_type: text(f, "exception_type") || "damaged_outer" } : {}),
                            ...(!pkgId && itemCode ? { item_code: itemCode, kind: "damage" } : {}),
                            note: text(f, "note").trim(),
                          });
                          setNotice(`已记录真实异常 (${res.source})，可跳转 PC 处理队列。`);
                          home.reload();
                        }}
                      >
                        <div className="grid two">
                          {d.capabilities?.exception_report?.receiving_exception_enabled && (
                            <label>包裹 UUID（收货异常填）<input name="package_id" placeholder="与右侧实物码二选一" /></label>
                          )}
                          <label>实物码（事故登记填）<input name="item_code" placeholder="如 S12345" /></label>
                        </div>
                        <div className="grid two">
                          {d.capabilities?.exception_report?.receiving_exception_enabled && (
                            <label>异常类型<select name="exception_type" defaultValue="damaged_outer">
                              <option value="damaged_outer">外箱破损</option>
                              <option value="unmatched_parcel">无主包裹</option>
                              <option value="wrong_item">错货</option>
                              <option value="overage_uncommissioned">多件未委托</option>
                              <option value="shortage_confirmed">确认短缺</option>
                              <option value="damaged_item">内物破损</option>
                              <option value="missing_component">缺配件</option>
                              <option value="duplicate_waybill_scan">重复扫描单号</option>
                              <option value="mislabelled_item">错贴标签</option>
                            </select></label>
                          )}
                          <label>现场说明<input name="note" minLength={4} required /></label>
                        </div>
                      </Form>
                    </Panel>
                  )}

                  {hasAnyHandheldCap && (
                    <Panel title="T41 离线草稿暂存（未确认不冒充入库 · 重连重验）">
                      {d.capabilities?.scan_lookup?.enabled && (
                        <Form
                          label="暂存本地扫码离线草稿（待重连后同步服务端）"
                          run={async (f) => {
                            const next: OfflineDraft[] = [
                              ...offlineDrafts,
                              {
                                client_draft_id: `mob-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
                                draft_kind: "scan_note",
                                warehouse_id: d.authorized_warehouses?.[0]?.id,
                                payload: { code: text(f, "code").trim() },
                                created_at: new Date().toISOString(),
                              },
                            ];
                            saveDrafts(next);
                            setNotice("已保存为【本地草稿（未提交服务器）】，请点击同步由服务端重验提交。");
                          }}
                        >
                          <label>离线暂存条码<input name="code" placeholder="断网时暂存的条码" required /></label>
                        </Form>
                      )}
                      {offlineDrafts.length > 0 && (
                        <button
                          type="button"
                          className="button sm"
                          style={{ marginTop: 8 }}
                          onClick={async () => {
                            setErr(undefined);
                            try {
                              const out = await request("/staff/mobile/offline-drafts/sync", "POST", {
                                drafts: offlineDrafts.map(({ client_draft_id, draft_kind, warehouse_id, payload }) => ({
                                  client_draft_id,
                                  draft_kind,
                                  ...(warehouse_id ? { warehouse_id } : {}),
                                  payload,
                                })),
                              });
                              saveDrafts([]);
                              setNotice(`离线草稿已由服务端重验处理：共 ${out.synced_count ?? 0} 条。`);
                              home.reload();
                            } catch (e) {
                              setErr(e instanceof Error ? e.message : String(e));
                            }
                          }}
                        >
                          重连同步本地草稿（{offlineDrafts.length} 条）
                        </button>
                      )}
                      <Table
                        headers={["草稿编号", "类型", "状态", "PC 交接 / 错误"]}
                        rows={(d.recent_offline_drafts ?? []).map((dr: Row) => [
                          <span key={dr.client_draft_id} className="code">{dr.client_draft_id}</span>,
                          dr.draft_kind,
                          <Tag tone={dr.status === "committed" ? "green" : "red"}>{dr.status}</Tag>,
                          dr.pc_handoff_url ? <Link className="button sm" href={dr.pc_handoff_url}>前往 PC</Link> : (dr.error_code ?? "—"),
                        ])}
                        empty="暂无离线同步记录。"
                      />
                    </Panel>
                  )}
                </div>
              )}

              {d.capabilities?.inbox_notifications?.enabled && (
                <Panel title="员工个人收件箱与已授权待办（仅当前登录账号）">
                  <Table
                    headers={["主题", "状态", "时间", "操作"]}
                    rows={inboxRows.slice(0, 10).map((m: Row) => [
                      <span key={m.id}><strong>{m.title}</strong> <span className="code">{m.template}</span></span>,
                      m.read_at ? <Tag tone="gray">已读</Tag> : <Tag tone="blue">未读</Tag>,
                      stamp(m.created_at),
                      !m.read_at ? (
                        <button
                          type="button"
                          className="button sm"
                          onClick={async () => {
                            setErr(undefined);
                            try {
                              await request(`/staff/mobile/inbox/${m.id}/read`, "POST", {});
                              await reloadInbox();
                              home.reload();
                            } catch (e) {
                              setErr(e instanceof Error ? e.message : String(e));
                            }
                          }}
                        >
                          标为已读
                        </button>
                      ) : (
                        "—"
                      ),
                    ])}
                    empty="个人收件箱暂无消息。"
                  />
                </Panel>
              )}
            </>
          )}
        </>
      )}
    </>
  );
}
