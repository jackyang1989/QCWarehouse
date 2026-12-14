"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, Field, Form, ModalDrawer, Panel, RequestError, Select, Table, Tag, request, text, useLoad, useWorkspaceStamp, type Row } from "./ui";
import { RolesDesk } from "./admin-staff-roles";

export type Locale = (zh: string, en: string) => string;
export type StaffHub = {
  l: Locale; actor: Row; staff: Row[]; roles: Row[]; policies: Row[]; warehouses: Row[];
  save: (url: string, body: Row, key?: string, method?: string) => Promise<Row>;
  refresh: () => void;
  roleName: (role: Row) => string;
  warehouseName: (w: Row) => string;
};
type StateLabel = [string, string];
const states: Record<string, StateLabel> = {
  pending_onboarding:["待入职","Onboarding"], pending_activation:["待激活","Awaiting activation"], active:["在岗","Active"],
  on_leave:["暂离","On leave"], offboarded:["已离职","Offboarded"], disabled:["已停用","Disabled"], locked:["已锁定","Locked"],
  recovering:["恢复中","Recovering"], restricted:["访问受限","Restricted"], closed:["已注销","Closed"],
  pending:["待接受","Pending"], expired:["已过期","Expired"], revoked:["已撤销","Revoked"], accepted:["已接受","Accepted"],
  superseded:["已被新邀请替代","Superseded"], submitted:["已提交邮件商","Submitted"], queued:["待发送","Queued"],
  delivered:["已送达","Delivered"], unknown:["结果待核实","Unknown"], bounced:["退信","Bounced"], complained:["投诉","Complaint"],
  failed:["投递失败","Failed"], deferred:["延迟投递","Deferred"], pending_acceptance:["待接收","Pending acceptance"],
  completed:["已完成","Completed"], cancelled:["已取消","Cancelled"], handover_pending:["交接中","Awaiting handover"],
  open:["待处理","Open"], waiting_customer:["等待客户","Waiting for customer"], waiting_internal:["等待内部处理","Waiting internally"],
  READY:["待开始","Ready"], IN_PROGRESS:["作业中","In progress"],
  inspection:["质检","Inspection"], receiving:["收货","Receiving"], stocktake:["盘点","Stocktake"], packing:["打包","Packing"],
  qa_review:["复核","QA review"], ticket:["工单","Case"], queued_task:["待指派","Unassigned"],
  assigned:["已指派","Assigned"], in_progress:["作业中","In progress"], paused:["已暂停","Paused"],
};
const failedDelivery = ["bounced", "complained", "failed", "deferred", "unknown"];
const status = (code: string, l: Locale) => code && states[code] ? l(...states[code]) : code || "—";

const delivery = (r: Row, l: Locale) =>
  r.delivery_state === "queued" && ["accepted", "revoked", "superseded", "expired"].includes(r.invitation_status ?? r.status)
    ? l("邀请失效，不再发送", "Invalidated, will not send")
    : status(r.delivery_state, l);

export function StaffAdministration({ actor, rolesPage }: { actor: Row; rolesPage: boolean }) {
  const {locale} = useLocale();
  const l: Locale = (zh, en) => locale === "zh-CN" ? zh : en;
  const directory = useLoad("/staff/admin/employees"), catalog = useLoad("/staff/admin/rbac/roles"), sites = useLoad("/staff/warehouses");
  const [reauth, setReauth] = useState("");
  const refresh = () => { directory.reload(); catalog.reload(); sites.reload(); };
  const save: StaffHub["save"] = async (url, body, key, method = "POST") => {
    try {
      const result = await request(url, method, body, key);
      refresh();
      return result;
    } catch (e) {
      if (e instanceof RequestError && (e.code === "STAFF_REAUTH_REQUIRED" || e.status === 401)) {
        setReauth("/staff/login?next=" + encodeURIComponent(location.pathname + location.search));
        throw new Error(l("请重新验证员工身份，再返回此操作。", "Reauthenticate and return to this action."));
      }
      if (e instanceof RequestError && e.code === "EMAIL_CONFLICT") {
        throw new Error(l("此邮箱已有账号。请核对员工身份并改用独立工作邮箱。", "This address is in use. Verify the employee and use a separate work email."));
      }
      if (e instanceof RequestError && url.endsWith("/offboard")) {
        if (e.code==="INSPECTION_HANDOVER_REQUIRED")
          throw new Error(l("仍有在手质检未纳入交接。请核对质检和派工记录后刷新。","An inspection still needs handover. Review inspection and dispatch records, then refresh."));
        if (e.code==="STAFF_CUSTODY_HANDOVER_REQUIRED")
          throw new Error(l("仍有设备控制或已登记原件待核。请在班次交接中处理后刷新。","Device control or registered originals still need review. Check Shift Handover, then refresh."));
        if (e.code==="STAFF_NOT_ACTIVATED")
          throw new Error(l("员工尚未激活。请在邀请记录中撤销邀请。","This employee has not activated their account. Revoke the invitation instead."));
        if (e.code==="HANDOVER_CHANGED" || e.code==="HANDOVER_PENDING" || e.code==="HANDOVER_SNAPSHOT_STALE")
          throw new Error(l("交接事项已变化或仍待接班。请刷新记录后重新核对。","Handover details changed or acceptance is pending. Refresh the employee record."));
        if (["WAREHOUSE_SCOPE_DENIED","WAREHOUSE_SCOPE_FORBIDDEN","ASSIGNEE_INVALID","INVALID_HANDOVER_DELEGATE","ROLE_MISMATCH"].includes(e.code ?? ""))
          throw new Error(l("接手人账号、岗位或仓库范围不符。请刷新记录并重新选择。","The delegate’s account, role or warehouse scope is not eligible. Refresh and select again."));
      }
      throw e;
    }
  };
  const error = directory.error || catalog.error || sites.error;
  if (error) return <><ErrorBlock error={error}/><button className="button" onClick={refresh}>{l("重新加载","Retry")}</button></>;
  if (!directory.data || !catalog.data || !sites.data) return <p role="status">{l("正在核对员工与权限…", "Loading staff and roles…")}</p>;
  const hub: StaffHub = {
    actor, l, save, refresh, staff: directory.data.employees, roles: catalog.data.roles, policies: catalog.data.policies,
    warehouses: sites.data.warehouses.filter((w:Row) => w.status === "active"),
    roleName: r => l(r.display_name_zh, r.display_name_en),
    warehouseName: w => l(w.name_zh, w.name_en) + " · " + w.warehouse_code,
  };
  return <>
    <div className="page-head row">
      <div>
        <h1>{rolesPage ? l("角色授权","Role management") : l("员工入离职与邀请","Staff onboarding and offboarding")}</h1>
        <p className="muted">{rolesPage ? l("新角色由另一位管理员发布。授权或撤权后，受影响员工必须重新登录。","Another administrator must publish a new role. Changes sign affected staff out.")
          : l("先确认岗位和仓库，再通过工作邮箱邀请。收到邮件不代表员工已激活。","Check roles and warehouses before sending. Delivery does not activate an account.")}</p>
      </div>
      <div className="head-actions">
        <Link className="button sm" href="/admin/users">{l("预置岗位管理","Preset roles")}</Link>
        <Link className="button sm" href={rolesPage ? "/admin/invitations" : "/admin/roles"}>{rolesPage ? l("员工与邀请","Staff and invitations") : l("角色授权","Role management")}</Link>
        <button type="button" className="button sm" onClick={refresh}>{l("刷新","Refresh")}</button>
      </div>
    </div>
    {rolesPage ? <RolesDesk hub={hub}/> : <EmployeeDesk hub={hub}/>}
    {reauth && <ModalDrawer open centered compact title={l("请重新验证身份","Sign in again")} onClose={() => setReauth("")}>
      <p>{l("敏感操作要求 15 分钟内的双因素验证。请在新窗口登录，再回来重新提交。", "Sensitive changes require MFA within 15 minutes. Sign in in a new window, then retry here.")}</p>
      <a className="button primary" href={reauth} target="_blank" rel="noopener noreferrer">{l("验证员工身份","Verify staff identity")}</a>
    </ModalDrawer>}
  </>;
}

function EmployeeDesk({hub}: {hub: StaffHub}) {
  const {staff, l, roles, roleName} = hub;
  const params = useSearchParams(), stamp = useWorkspaceStamp();
  const [search, setSearch] = useState(""), [creating, setCreating] = useState(false), [message, setMessage] = useState("");
  const filter = params.get("state") || "all";
  const selected = staff.find(s => s.user_id === params.get("member"));
  const roleNames = (codes: string[]) => roles.filter(r => codes.includes(r.role_code)).map(roleName).join(" / ") || "—";
  function navigate(member?: string, state = filter, page = Number(params.get("page")) || 1) {
    const q = new URLSearchParams();
    if (member) q.set("member", member);
    if (state !== "all") q.set("state", state);
    if (page > 1) q.set("page", String(page));
    history.replaceState(null, "", location.pathname + (q.size ? "?" + q : ""));
  }
  const filters: [string, string, (r: Row) => boolean][] = [
    ["all",l("全部","All"),() => true],
    ["follow",l("需跟进","Needs attention"),r => r.employment_status === "pending_onboarding" &&
       (r.invitation_status !== "pending" || failedDelivery.includes(r.delivery_state))],
    ["pending",l("待入职","Onboarding"),r => r.employment_status === "pending_onboarding"],
    ["active",l("在岗","Active"),r => r.employment_status === "active" && r.user_status === "active"],
    ["inactive",l("已停用或暂离","Disabled or away"),r => r.employment_status === "on_leave" || (r.employment_status === "active" && r.user_status !== "active")],
    ["offboarded",l("已离职","Offboarded"),r => r.employment_status === "offboarded"],
  ];
  const check = filters.find(([id]) => id === filter)?.[2] || filters[0][2];
  const rows = staff.filter(s => check(s) && [s.display_name,s.work_email,s.employee_no].some(k => String(k || "").toLowerCase().includes(search.toLowerCase().trim())));
  const totalPages = Math.max(1, Math.ceil(rows.length / 15));
  const page = Math.min(totalPages, Math.max(1, Math.floor(Number(params.get("page"))) || 1));
  return <>
    {message && <p className="notice" role="status">{message}</p>}
    <Panel title={l("员工目录","Directory")} badge={<button className="button primary" onClick={() => setCreating(true)}>{l("新增员工并邀请","Invite employee")}</button>}>
      <div className="actions">{filters.map(([id, name, predicate]) =>
        <button type="button" key={id} className={"button sm" + (filter === id ? " primary" : "")} aria-pressed={filter === id}
          onClick={() => navigate(undefined,id,1)}>{name} · {staff.filter(predicate).length}</button>)}</div>
      <label>{l("搜索姓名、工号或工作邮箱","Search by name, employee number or work email")}
        <input type="search" value={search} onChange={e => {setSearch(e.target.value);navigate(undefined,filter,1);}}/>
      </label>
      <Table headers={[l("员工","Employee"),l("雇佣 · 账号","Employment · account"),l("岗位或预授权","Roles or preauthorization"),l("邀请 · 邮件","Invitation · email"),l("最近登录","Last sign-in"),l("操作","Action")]}
        rows={rows.slice((page-1)*15,page*15).map(r => [
          <div key="name" className="cell-stack"><strong>{r.display_name}</strong><small>{r.employee_no}</small><small>{r.work_email}</small></div>,
          <div key="status" className="cell-stack"><Tag>{status(r.employment_status,l)}</Tag><small>{r.user_status === "active" && r.account_security_status === "active" ? l("账号正常","Enabled")
            : status(r.account_security_status === "pending_activation" ? r.account_security_status : r.user_status,l)}</small></div>,
          roleNames(r.roles.length ? r.roles : r.preassigned_roles || []),
          <div key="delivery" className="cell-stack"><strong>{status(r.invitation_status,l)}</strong><small>{delivery(r,l)}</small></div>,
          r.last_login_at ? stamp(r.last_login_at) : l("尚未登录","Never"),
          <button key="detail" className="button sm" onClick={() => navigate(r.user_id)}>{l("查看与处理","Review")}</button>,
        ])} empty={l("未找到符合条件的员工。","No matching employees.")}/>
      {totalPages > 1 && <div className="actions">
        <button className="button sm" disabled={page === 1} onClick={() => navigate(undefined,filter,page-1)}>{l("上一页","Previous")}</button>
        <span>{page} / {totalPages}</span>
        <button className="button sm" disabled={page === totalPages} onClick={() => navigate(undefined,filter,page+1)}>{l("下一页","Next")}</button>
      </div>}
    </Panel>
    {creating && <ModalDrawer open title={l("新增员工并邀请","Invite employee")} onClose={() => setCreating(false)}>
      <InviteForm hub={hub} done={r => {
        setCreating(false); setSearch(""); navigate(r.user_id,"all",1);
        setMessage(l("已创建待激活档案，请核对邮件投递结果。","Employee created. Check delivery before following up.") + " " + r.employee_no);
      }}/>
    </ModalDrawer>}
    {selected && <ModalDrawer open wide title={selected.display_name} subtitle={[selected.employee_no,selected.work_email].filter(Boolean).join(" · ")} onClose={() => navigate()}>
      <EmployeeDetail key={selected.user_id} hub={hub} id={selected.user_id} roleNames={roleNames}/>
    </ModalDrawer>}
  </>;
}

function InviteForm({hub, done}: {hub: StaffHub; done: (r: Row) => void}) {
  const {l, roles, roleName, warehouses, warehouseName, save} = hub;
  const [grants, setGrants] = useState<string[]>([]), [sites, setSites] = useState<string[]>([]);
  const selected = roles.filter(r => grants.includes(r.role_code));
  const actions = new Set(selected.flatMap(r => r.permissions));
  const requiresSite = hub.policies.some(p => actions.has(p.code) && p.warehouse);
  return <Form label={l("发送工作邮箱邀请","Send invitation")} idempotent submitDisabled={!grants.length || (requiresSite && !sites.length)} run={async (f,key) => {
    const response = await save("/staff/admin/employees", {
      display_name:text(f,"name"), work_email:text(f,"email"), roles:grants,
      allowed_warehouse_ids:sites, default_warehouse_id:text(f,"home") || null, locale:text(f,"locale"), expiry_hours:Number(f.get("expiry")),
    }, key);
    done(response);
  }}>
    <label>{l("姓名","Name")}<input name="name" required minLength={2} maxLength={120}/></label>
    <label>{l("独立工作邮箱","Work email")}<input name="email" type="email" required maxLength={254}/></label>
    <Select name="locale" label={l("邀请语言","Invitation language")} value="zh-CN" choices={[{id:"zh-CN",label:l("简体中文","Simplified Chinese")},{id:"en-US",label:"English"}]}/>
    <Field name="expiry" label={l("有效期（小时，1–168）","Validity in hours (1–168)")} type="number" min={1} max={168} value={72}/>
    <fieldset><legend>{l("预授权岗位","Preauthorized roles")}</legend>
      {roles.filter(r => r.is_system_preset && r.status === "active").map(r => <label className="check" key={r.id}>
        <input type="checkbox" name="role" value={r.role_code} checked={grants.includes(r.role_code)}
          onChange={e => setGrants(e.target.checked ? [...grants,r.role_code] : grants.filter(g => g !== r.role_code))}/>{roleName(r)}
      </label>)}
    </fieldset>
    {!!warehouses.length && <fieldset><legend>{l("授权仓库","Authorized warehouses")}</legend>
      {warehouses.map(w => <label className="check" key={w.id}>
        <input type="checkbox" name="site" value={w.id} checked={sites.includes(w.id)}
          onChange={e => setSites(e.target.checked ? [...sites,w.id] : sites.filter(id => id !== w.id))}/>{warehouseName(w)}
      </label>)}
    </fieldset>}
    {requiresSite && !sites.length && <p className="notice">{warehouses.length
      ? l("该岗位必须选择作业仓库。","Select a warehouse for this operational role.")
      : l("没有可用仓库。请先启用作业仓库，不能默认授予全部仓库。","No active warehouse. Activate a site first; unrestricted access is not granted by default.")}</p>}
    {!!sites.length && <Select key={sites.join(",")} name="home" label={l("默认仓库","Default warehouse")} value={sites[0]}
      choices={warehouses.filter(w => sites.includes(w.id)).map(w => ({id:w.id,label:warehouseName(w)}))}/>}
    {grants.length > 0 && <p className="notice">{selected.map(roleName).join(" · ")} · {actions.size} {l("项权限，首次激活后生效。","permissions, effective after activation.")}</p>}
    {grants.includes("super_admin") && <label className="check"><input type="checkbox" required name="owner"/>{l("确认授予超级管理员权限","Confirm super administrator privileges")}</label>}
  </Form>;
}

function EmployeeDetail({hub, id, roleNames}: {hub: StaffHub; id: string; roleNames: (codes:string[]) => string}) {
  const {actor, l, save, staff, warehouses, warehouseName} = hub;
  const path = "/staff/admin/employees/" + id;
  const {data, error, reload, refreshing} = useLoad(path), stamp = useWorkspaceStamp();
  const [message, setMessage] = useState(""), [action, setAction] = useState("");
  if (error) return <ErrorBlock error={error}/>;
  if (!data) return <p role="status">{l("正在读取员工档案…","Loading employee…")}</p>;
  const employee: Row = data.profile, latest = data.invitations[0];
  const pending = employee.account_security_status === "pending_activation" || employee.employment_status === "pending_onboarding";
  const archived = employee.employment_status === "offboarded";
  const enabled = employee.user_status === "active" && !archived && !pending;
  const work: Row[] = data.open_work;
  const tickets: Row[] = data.open_tickets;
  const awaiting = work.some(w=>w.handover_id || w.unassigned || w.dispatch_status==="handover_pending");
  const unlinked: Row[] = data.unlinked_inspections ?? [];
  const deviceHolds: Row[] = data.custody_holds?.active_devices ?? [];
  const uploadHolds: Row[] = data.custody_holds?.open_uploads ?? [];
  const held = deviceHolds.length > 0 || uploadHolds.length > 0;
  const qaHandoverPending=work.some(w=>w.qa_return_handover_required===true);
  const departureBlocked = awaiting || unlinked.length > 0 || qaHandoverPending || (held && work.length === 0);
  const uploadLabels: Record<string,string> = {
    pending_upload:l("待补传","Pending upload"),
    pending_verification:l("待核验","Pending verification"),
    quarantined:l("隔离待复核","Quarantined for review"),
    manual_review:l("需人工核对","Manual verification required"),
  };
  const snapshot = [...work.map(w=>w.id+":"+w.execution_generation), ...tickets.map(k=>k.id+":"+k.revision)].join(",");
  const options = (item:Row, support:boolean) => staff.filter(s => s.user_id!==id && s.user_status==="active" &&
    s.employment_status==="active" && s.account_security_status==="active" &&
    (support ? s.roles.includes("support") || s.roles.includes("super_admin") : s.roles.includes(item.required_role)) &&
    (!item.warehouse_id || ((!s.allowed_warehouse_ids.length || s.allowed_warehouse_ids.includes(item.warehouse_id)) &&
      s.custom_warehouse_scopes.every((ids:string[])=>ids.includes(item.warehouse_id)))))
    .map(s=>({id:s.user_id,label:s.display_name+" · "+(s.employee_no || s.work_email)}));
  const taskLabel = (w:Row) => [l(w.name_zh,w.name_en),status(w.task_domain,l),w.source_entity_id].join(" · ");

  const warehouseLabels = (ids:string[]) => ids.map(id => {
    const w = warehouses.find(w => w.id === id);
    return w ? warehouseName(w) : l("历史仓库","Historical site");
  }).join(" / ") || l("未限定仓库","No warehouse restriction");
  const actions:Record<string,string> = {
    resend:l("重新发送邀请","Resend invitation"), revoke:l("撤销邀请","Revoke invitation"),
    sessions:l("撤销全部会话","Revoke all sessions"), disable:l("紧急停用","Disable immediately"),
    restore:l("恢复已停用账号","Restore disabled account"), offboard:work.length
      ? l("发起离职交接","Start departure handover") : tickets.length
      ? l("转派工单并归档","Reassign cases and archive") : l("离职归档","Archive departure"),
  };
  const available = pending ? ["resend", ...(latest?.status === "pending" ? ["revoke"] : [])] :
    (enabled ? ["sessions","disable","offboard"] : ["restore","offboard"]);
  return <>
    {message && <div className="notice" role="status">{message}</div>}
    <div className="actions">
      <Tag>{status(employee.employment_status,l)}</Tag>
      <Tag>{pending ? status("pending_activation",l) : enabled ? l("账号正常","Account enabled") : status(employee.user_status,l)}</Tag>
      {employee.offboarded_at && <span>{stamp(employee.offboarded_at)}</span>}
      <button className="button sm" type="button" onClick={()=>{setAction("");setMessage("");reload();hub.refresh();}}>{l("刷新记录","Refresh history")}</button>
    </div>
    <p>{pending ? l("预授权","Preauthorized") : l("岗位记录","Role record")} · {roleNames(pending ? latest?.preassigned_roles || [] : employee.roles)}</p>
    <p>{l("仓库范围","Warehouse scope")} · {warehouseLabels(employee.allowed_warehouse_ids)}</p>
    {!archived && actor.id !== id && <div className="actions">
      {available.filter(k=>k!=="offboard"||!departureBlocked).map(k => <button key={k} type="button" className={"button sm" + (action === k ? " primary" : "")}
        onClick={() => {setAction(k);setMessage("");}}>{actions[k]}</button>)}
    </div>}
    {action && !archived && available.includes(action) && !(action==="offboard" && departureBlocked) && <Panel title={actions[action]} subtitle={employee.display_name + " · " + employee.work_email}>
      <Form key={action==="offboard" ? action+snapshot : action} idempotent disabled={refreshing} label={l("确认","Confirm") + " · " + actions[action]}
        secondaryActions={<button type="button" className="button" onClick={() => setAction("")}>{l("取消","Cancel")}</button>}
        run={async (f,key) => {
          const reason = text(f,"reason");
          if (action === "resend" || action === "revoke") {
            await save(path + "/invitations/" + action, {}, key);
            setMessage(action === "resend" ? l("新邀请已创建。请核对投递结果，旧链接已失效。","Invitation reissued. Check delivery; the previous link is invalid.")
              : l("邀请已撤销。员工无法通过原链接激活。","Invitation revoked. The link cannot activate this account."));
          } else if (action === "sessions") {
            const r = await save(path + "/revoke-sessions",{reason},key);
            setMessage(l("已撤销会话：","Sessions revoked: ") + r.revoked_sessions_count);
          } else if (action === "offboard") {
            const r = await save(path + "/offboard", {
              reason, handover_items:[
                ...work.map(w=>({entity_type:"dispatch_work_item",entity_id:w.id,
                  to_user_id:text(f,"delegate-"+w.id),expected_generation:w.execution_generation})),
                ...tickets.map(k=>({entity_type:"tickets",entity_id:k.id,
                  to_user_id:text(f,"ticket-"+k.id),revision:k.revision})),
              ],
            },key);
            setMessage((r.departure_status==="handover_pending"
              ? l(`还有 ${r.pending_acceptance} 项待接班，员工未归档。接班后请刷新并确认离职。`,
                  `${r.pending_acceptance} pending acceptance. Not archived. Refresh and confirm departure after acceptance.`)
              : l("员工已归档，原会话已撤销。","Departure archived. Previous sessions revoked.")) +
              (r.cases_transferred ? l(` 工单已转派：${r.cases_transferred}。`,` Cases reassigned: ${r.cases_transferred}.`) : ""));
          } else {
            await save("/staff/users/" + id + "/status", {reason,status:action === "disable" ? "disabled" : "active"},key);
            setMessage(action === "disable" ? l("账号已停用，旧会话已撤销。未完成任务仍需交接。","Access suspended, sessions revoked. Open tasks still require handover.")
              : l("已恢复账号，需重新登录。","Account restored. A new sign-in is required."));
          }
          setAction(""); reload();
        }}>
        {action === "resend" && <p>{l("此操作使旧邀请和未完成的验证器设置失效。新链接仅发到此工作邮箱。","The old link and unfinished MFA setup will be invalidated. Only this work mailbox receives the new link.")}</p>}
        {action === "revoke" && <p>{l("当前邀请将立即失效。","The current link will stop working immediately.")}</p>}
        {action === "disable" && <p>{l("立即阻止登录，保留档案和未完成任务。","Block sign-in immediately without discarding tasks or history.")}</p>}
        {action === "offboard" && <>
          {work.map(w=><Select key={w.id} name={"delegate-"+w.id} label={l("任务接手人","Task delegate")+" · "+taskLabel(w)} choices={options(w,false)}/>)}
          {tickets.map(k=><Select key={k.id} name={"ticket-"+k.id}
            label={l("客服接手人","Case delegate")+" · "+k.public_no+" · "+status(k.state,l)} choices={options(k,true)}/>)}
          {work.length>0 ? <>
            <p>{l("工单立即转派，调度任务须由接手人在班次交接页核对并接班。本次不会归档或停用账号。","Cases transfer immediately. Dispatch requires the delegate to verify and accept on Shift Handover. This does not archive or disable access.")}</p>
            <label className="check"><input name="checked" type="checkbox" required/>{l("已核对任务、仓库与接手人，确认发起交接。","I have checked the tasks, warehouses and delegates.")}</label>
          </> :
            <label className="check"><input name="checked" type="checkbox" required/>{l("已逐项核对工单、审批、预约、设备、钥匙、实物和待传证据，确认交接与数据安全，办理离职并撤销访问。","I checked cases, approvals, appointments, devices, keys, physical custody and pending uploads. I confirm handover, data security, departure and access revocation.")}</label>}
          <p>{l("无合格接手人时，请先在对应工作台处理。需立即撤销访问请选择紧急停用。","If no eligible delegate is available, use the relevant workbench first. To revoke access now, disable immediately.")}</p>
        </>}
        {!pending && <label>{l("操作原因","Reason")}<textarea minLength={4} maxLength={500} name="reason" required/></label>}
      </Form>
    </Panel>}
    {held && <Panel title={l("设备与已登记原件待交接","Device control and registered originals")}
      badge={<Link href="/wh/shift-handover">{l("核对班次交接","Review Shift Handover")}</Link>}>
      <p className="notice">{l("归档前须完成设备接管与原件核验。系统只列已登记的原件；仍须现场确认未登记的离线文件。紧急停用不受影响。",
        "Verify device handover and originals before archiving. Only registered originals appear here; check unregistered offline files on site. Emergency disable remains available.")}</p>
      {deviceHolds.map((d,i)=><p key={d.device_code+":"+i}>{d.warehouse_code} · {d.device_code} · {d.kind==="paired_session" ?
        l("当前有配对会话","Active paired session") : l("持有当前设备控制","Current control lease")}</p>)}
      {uploadHolds.map((u,i)=><p key={u.warehouse_code+":"+i}>{u.warehouse_code} · {u.device_code || l("设备待核","Device to verify")} · {uploadLabels[u.kind] ?? l("待核","To verify")} · {u.count}</p>)}
    </Panel>}
    {unlinked.length > 0 && <Panel title={l("在手质检未纳入交接","Inspections outside dispatch handover")}
      badge={<Link href="/wh/inspection">{l("质检队列","Inspection queue")}</Link>}>
      <p className="notice">{archived
        ? l("员工已归档。请主管核实原作业人、登记派工并安排实际接班；此操作不会恢复旧账号。",
          "The employee is archived. Ask a supervisor to verify the original inspector, register dispatch and arrange acceptance. This does not restore the old account.")
        : l("不能归档。请先完成质检，或由主管核实原作业人并登记派工，再刷新档案办理交接。紧急停用不受影响。",
          "Departure blocked. Finish the inspection or have a supervisor register dispatch with the current inspector. Refresh to arrange handover. Emergency disable remains available.")}</p>
      {unlinked.map(t => <div key={t.id} className="cell-stack">
        <p>{t.warehouse_code ? warehouseName(t) : l("仓库待核","Warehouse to verify")} · {status(t.state,l)} · {t.id}</p>
        {t.warehouse_id && t.can_register === true && <Form idempotent disabled={refreshing}
          label={l("登记为原仓派工","Register dispatch at existing warehouse")}
          run={async (_form,key) => {
            await save("/staff/dispatch/work-items",{
              warehouse_id:t.warehouse_id,task_domain:"inspection",source_entity_id:t.id,inspection_task_id:t.id,
              required_role:"inspector",priority:t.priority,...(t.required_skill_code ? {required_skill_code:t.required_skill_code} : {}),
            },key);
            setMessage(archived || t.qa_return_handover_required===true
              ? l("已登记，保留原质检员记录。请主管在班次交接发起复核退回重派，由指定接手人核验并扫码接班。",
                "Dispatch registered with the original inspector recorded. A supervisor must start QA-return reassignment in Shift Handover, then the designated delegate verifies and scans to accept.")
              : l("已登记，仍由原质检员负责。请先发起离职交接并选择接手人，再由接手人在班次交接页核验接班。",
                "Dispatch registered. The original inspector is still responsible. Start departure handover and choose a delegate, then have the delegate verify and accept the task in Shift Handover."));
            reload();
          }}>
          <p>{l("登记不更换质检员，也不会归档员工。","Registration does not reassign the inspector or archive the employee.")}</p>
        </Form>}
        {t.warehouse_id && t.can_register !== true && <p>{l("该任务已有派工关联，请由主管核对现有记录，不要重复登记。",
          "A dispatch record is already linked. Ask a supervisor to verify it rather than registering again.")}</p>}
      </div>)}
      <Link href="/wh/shift-handover">{l("核对班次交接","Review Shift Handover")}</Link>
    </Panel>}
    {work.length > 0 && <Panel title={l("未完成的调度任务","Open dispatch tasks")} badge={<Link href="/wh/shift-handover">{l("班次交接","Shift Handover")}</Link>}>
      {qaHandoverPending && <p className="notice">{l("复核退回任务须由主管在班次交接重派，由指定人扫码接班；普通离职交接不能代替。",
        "A supervisor must reassign the returned task in Shift Handover and the designated inspector must scan to accept. A regular departure handover cannot replace this.")}</p>}
      {awaiting && !qaHandoverPending && <p className="notice">{l("尚有交接未确认或撤销后无人接班，不能归档。请在班次交接页核对，未指派任务由主管重新分派后刷新。","Departure blocked by an outstanding handover or unassigned task. Review Shift Handover, have a supervisor reassign unclaimed work, then refresh.")}</p>}
      {work.map(w => <p key={w.id}>{taskLabel(w)} · {status(w.dispatch_status==="queued"?"queued_task":w.dispatch_status,l)} · {stamp(w.sla_due_at)}
        {w.handover_id && (w.incoming ? l(" · 待该员工接班"," · Awaiting this employee") : " → "+w.delegate_name)}
        {w.qa_return_handover_required===true && w.warehouse_id && <> · <Link
          href={"/wh/shift-handover?"+new URLSearchParams({warehouse_id:w.warehouse_id,work_item_id:w.id}).toString()}>
          {l("打开此任务的班次交接","Open this task in Shift Handover")}</Link></>}</p>)}
    </Panel>}
    {tickets.length > 0 && <Panel title={l("未结客服工单","Open support cases")} badge={<Link href="/admin/tickets">{l("客服工作台","Support desk")}</Link>}>
      {tickets.map(k=><p key={k.id}><Link href={"/admin/tickets/"+k.id}>{k.public_no}</Link> · {status(k.state,l)}
        {k.warehouse_id && " · "+l(k.name_zh,k.name_en)} · {stamp(k.next_action_at)}</p>)}
    </Panel>}
    {latest && <Panel title={l("邀请与投递记录","Invitations and delivery")}>
      <Table headers={[l("签发人 · 时间","Issued by · time"),l("邀请","Invitation"),l("邮件","Email"),l("有效期至","Expires")]}
        rows={data.invitations.map((i:Row) => [
          <div key="issuer" className="cell-stack"><strong>{i.issuer}</strong><small>{stamp(i.created_at)}</small></div>,
          <div key="status" className="cell-stack"><Tag>{status(i.status,l)}</Tag><small>{stamp(i.accepted_at || i.revoked_at)}</small></div>,
          <div key="email" className="cell-stack"><strong>{delivery(i,l)}</strong><small>{i.error_code || stamp(i.delivery_updated_at)}</small></div>,
          stamp(i.expires_at),
        ])}/>
      {latest.status === "pending" && failedDelivery.includes(latest.delivery_state) && <p className="notice">{l("请先核实邮箱与投递通道，再重发。","Verify address and delivery settings before resending.")} <Link href="/admin/integrations/email">{l("邮件设置","Email settings")}</Link></p>}
    </Panel>}
    {data.effective && <Panel title={l("当前授权范围","Current grants")} badge={<Link href="/admin/roles">{l("管理角色","Manage roles")}</Link>}>
      <p>{l("有效仓库","Effective warehouses")} · {data.effective.warehouse_restricted && !data.effective.allowed_warehouse_ids.length
        ? l("无交集，不可跨仓作业","Empty intersection; no warehouse access") : warehouseLabels(data.effective.allowed_warehouse_ids)}</p>
      <p>{l("移动模块","Mobile modules")} · {data.effective.mobile_modules.join(" · ") || "—"}</p>
      <details><summary>{l("查看权限清单","View permissions")} · {data.effective.permissions.length}</summary>
        <p style={{overflowWrap:"anywhere"}}>{data.effective.permissions.join(" · ")}</p>
      </details>
    </Panel>}
    {!!data.sessions.length && <Panel title={l("员工会话","Staff sessions")}>
      <Table headers={[l("登录时间","Signed in"),l("双因素验证","MFA"),l("状态","Status")]} rows={data.sessions.map((s:Row) => [
        stamp(s.created_at),stamp(s.mfa_at),s.active ? l("有效","Valid") : s.revoked_at ? l("已撤销","Revoked") : l("已失效","Inactive"),
      ])}/>
    </Panel>}
    {!!data.handovers.length && <Panel title={l("交接记录","Handover history")}>
      {data.handovers.map((h:Row) => <p key={h.id}>{stamp(h.created_at)} · {h.previous_name} → {h.delegate_name} · {h.public_no || status(h.task_domain,l)} · {status(h.status,l)}
        {h.decision_at && " · "+stamp(h.decision_at)} · {h.reason}</p>)}
    </Panel>}
  </>;
}
