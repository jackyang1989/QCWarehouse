"use client";

import Link from "next/link";
import { localizeErrorCode } from "../packages/core/i18n/messages";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import { useLocale } from "./i18n-client";
import type { Locale, StaffHub } from "./admin-staff-desk";
import { ErrorBlock, Form, ModalDrawer, Panel, RequestError, Table, Tag, text, useLoad, useWorkspaceStamp, type Row } from "./ui";

const areas: Record<string, [string, string]> = {
  staff: ["员工", "Staff"], audit: ["审计", "Audit"], orders: ["订单", "Orders"], tickets: ["工单", "Tickets"],
  customers: ["客户", "Customers"], notifications: ["消息", "Notifications"], warehouse: ["仓库", "Warehouse"],
  labels: ["标签", "Labels"], qc: ["质检", "QC"], golden: ["金样", "Golden sample"], report: ["报告", "Reports"],
  logistics: ["物流", "Logistics"], address: ["地址", "Address"], finance: ["财务", "Finance"], catalog: ["目录", "Catalog"],
  shipping_rates: ["运费", "Shipping rates"], freight: ["运费规则", "Freight rules"], legal: ["条款", "Legal"],
  config: ["业务配置", "Config"], commercial_approval: ["商业审批", "Commercial approval"], device: ["设备", "Devices"],
  capture_channel: ["拍摄通道", "Capture channel"], media: ["媒体", "Media"], capture_verification: ["拍摄验证", "Capture verification"],
  ai: ["AI", "AI"], cms: ["网站内容", "CMS"], inquiries: ["咨询", "Inquiries"],
  system: ["系统", "System"], ocr: ["文字识别", "OCR"], payments: ["支付", "Payments"],
  storage: ["仓储", "Storage"], billing: ["应收", "Billing"],
};
const actions: Record<string, [string, string]> = {
  read: ["查看", "Read"], invite: ["邀请", "Invite"], edit: ["编辑", "Edit"], grant_roles: ["调整角色", "Grant roles"],
  assign_warehouse: ["分配仓库", "Assign warehouse"], disable: ["停用", "Disable"],
  revoke_session: ["撤销会话", "Revoke session"], recover: ["安全恢复", "Recover"], manual_quote: ["人工报价", "Manual quote"],
  scope_change: ["变更范围", "Scope change"], instructions_manage: ["管理追加指令", "Manage instructions"],
  instructions_apply: ["执行指令", "Apply instructions"], instructions_propose: ["提出指令", "Propose instructions"],
  instructions_fee_waive: ["减免指令费用", "Waive instruction fee"], cancel: ["取消", "Cancel"],
  manage: ["管理", "Manage"], read_pii: ["查看个人信息", "Read PII"], export: ["导出", "Export"],
  read_own: ["查看本人消息", "Read own messages"], read_scoped: ["按范围查看", "Read scoped"], send: ["发送", "Send"],
  broadcast: ["广播", "Broadcast"], templates: ["维护模板", "Manage templates"], intake: ["实收", "Intake"],
  identify: ["核身", "Identify"], sampling: ["抽样", "Sampling"], task_compile: ["生成任务", "Compile tasks"],
  receiving_exception: ["收货异常", "Receiving exception"], claim_decide: ["认领裁定", "Decide claim"],
  print: ["打印", "Print"], template_manage: ["管理模板", "Manage template"], template_publish: ["发布模板", "Publish template"],
  printer_configure: ["打印机配置", "Configure printer"], move: ["移库", "Move"], stocktake_entry: ["盘点录入", "Stocktake entry"],
  stocktake_approve: ["盘点审批", "Approve stocktake"], freeze: ["冻结", "Freeze"], incident: ["库存事故", "Inventory incident"],
  claim_task: ["领取任务", "Claim task"], execute: ["执行检查", "Execute inspection"],
  instruction_acknowledge: ["确认指令", "Acknowledge instruction"], upload_evidence: ["上传证据", "Upload evidence"],
  retest: ["复测", "Retest"], exception_manage: ["管理异常", "Manage exception"], finding_translate: ["翻译发现", "Translate findings"],
  compare_assess: ["对比评估", "Assess comparison"], candidate_manage: ["候选管理", "Manage candidates"],
  vault_seal: ["封样", "Seal vault"], callout_manage: ["调样管理", "Manage callouts"], policy_manage: ["管理政策", "Manage policy"],
  contract_manage: ["管理合同", "Manage contract"], lifecycle_manage: ["生命周期管理", "Manage lifecycle"],
  lifecycle_unfreeze: ["解除冻结", "Unfreeze lifecycle"], submit: ["提交", "Submit"], qa_reject: ["复核退回", "QA reject"],
  qa_approve: ["复核通过", "QA approve"], report_publish: ["发布报告", "Publish report"], facts_read: ["查看事实", "Read facts"],
  facts_freeze: ["冻结事实", "Freeze facts"], render_enqueue: ["排队渲染", "Enqueue render"],
  locale_supplement: ["补充语言版本", "Add locale supplement"], templates_read: ["查看模板", "Read templates"],
  templates_manage: ["管理模板", "Manage templates"], templates_publish: ["发布模板", "Publish templates"],
  render_execute: ["执行渲染", "Execute render"], pick_pack: ["拣货打包", "Pick & pack"], quote: ["报价", "Quote"],
  address_edit: ["修改地址", "Edit address"], dispatch: ["发运", "Dispatch"], handover: ["交接", "Handover"],
  tracking_correct: ["纠正轨迹", "Correct tracking"], cost_read: ["查看成本", "Read costs"],
  read_customer: ["查看客户地址", "Read customer address"], copy_shipping_text: ["复制寄送信息", "Copy shipping instructions"],
  read_receivables: ["查看应收", "Read receivables"], read_cost_profit: ["查看成本利润", "Read cost & profit"],
  manual_receipt_record: ["录入人工收款", "Record manual receipt"], manual_receipt_verify: ["核实人工收款", "Verify manual receipt"],
  refund_request: ["发起退款", "Request refund"], refund_approve: ["批准退款", "Approve refund"],
  dispute: ["争议处理", "Handle dispute"], reconcile: ["对账", "Reconcile"], edit_draft: ["编辑草稿", "Edit draft"],
  review: ["复核", "Review"], publish_rollback: ["发布或回退", "Publish or roll back"], configure: ["配置", "Configure"],
  manage_draft: ["管理草稿", "Manage draft"], publish: ["发布", "Publish"], fx_manage: ["管理汇率", "Manage FX rates"],
  prepare: ["准备签收", "Prepare"], decide: ["裁定", "Decide"], apply: ["申请", "Apply"], approve: ["审批", "Approve"],
  control_lease: ["控制租约", "Control lease"], revoke: ["撤销", "Revoke"], pair: ["配对", "Pair"], control: ["控制", "Control"],
  release_approve: ["放行审批", "Approve release"], upload: ["上传", "Upload"], annotate: ["标注", "Annotate"],
  delete_approve: ["删除审批", "Approve deletion"], record: ["记录", "Record"], translate_field: ["翻译字段", "Translate field"],
  translate_batch: ["批量翻译", "Batch translate"], review_publish: ["审核发布", "Review & publish"],
  media_manage: ["管理媒体", "Manage media"], funnel_read: ["查看漏斗", "Read funnel"], quote_approve: ["报价审批", "Approve quote"],
  b2b_profile_manage: ["管理企业档案", "Manage B2B profile"], restriction_manage: ["管理限制", "Manage restrictions"],
  receiving_code_rotate: ["轮换收件码", "Rotate receiving code"], receiving_code_resolve: ["解析收件码", "Resolve receiving code"],
  integrations: ["集成配置", "Integrations"], secrets_rotate: ["轮换密钥", "Rotate secrets"],
  outbox_retry: ["重试出站消息", "Retry outbox"], backup_run: ["执行备份", "Run backup"],
  recovery_approve: ["恢复审批", "Approve recovery"], health: ["健康监控", "Health monitoring"],
  test_extract: ["试提取", "Test extract"], diagnose: ["诊断", "Diagnose"], policy_publish: ["发布政策", "Publish policy"],
  clock_manage: ["管理计时", "Manage clocks"], fee_waive: ["费用减免", "Waive fee"],
  obligations_manage: ["管理应收项目", "Manage obligations"], waiver_approve: ["减免审批", "Approve waiver"],
  reconcile_adjust: ["调账", "Reconcile adjustment"],
};
function permission(code: string, l: Locale) {
  const [area, action] = code.split(".");
  const areaPair = areas[area];
  const actionPair = actions[action];
  return (areaPair ? l(...areaPair) : area.replaceAll("_", " ")) + " · " + (actionPair ? l(...actionPair) : action.replaceAll("_", " "));
}
function label(role:Row, l:Locale) {
  if (role.is_system_preset) return l("系统预置","System");
  if (role.pending_review) return l("现行 · 修订待审","Live · revision pending");
  if (role.status === "draft") return l("待独立复核","Awaiting review");
  return role.status === "archived" ? l("已归档","Archived") : l("已发布","Published");
}

export function RolesDesk({hub}: {hub:StaffHub}) {
  useLocale();
  const {l,roles,roleName} = hub;
  const [create,setCreate] = useState<Row|null>(null), [message,setMessage] = useState(""), [query,setQuery] = useState("");
  const search=useSearchParams();
  const chosen=roles.find(r => r.id === search.get("role"));
  const navigate = (id?:string) => history.replaceState(null, "", location.pathname + (id ? "?role=" + id : ""));
  const list = roles.filter(r => [r.display_name_zh,r.display_name_en,r.role_code,label(r,l)].some(s=>s.toLowerCase().includes(query.toLowerCase().trim())));
  return <>
    {message && <p role="status" className="notice">{message}</p>}
    <Panel title={l("岗位与授权范围","Roles and permissions")}
      subtitle={l("预置岗位不可改写；新职责请创建独立角色。","System roles are locked. Create a custom role for additional duties.")}
      badge={<button className="button primary" onClick={()=>setCreate({})}>{l("新建自定义角色","Create custom role")}</button>}>
      <label>{l("按名称、编码或状态搜索","Find by name, code or status")}<input type="search" value={query} onChange={e=>setQuery(e.target.value)}/></label>
      <Table headers={[l("角色","Role"),l("状态","Status"),l("权限","Grants"),l("分配人数","Assigned"),l("操作","Action")]}
        rows={list.map(r=>[
          <div key="name" className="cell-stack"><strong>{roleName(r)}</strong><small>{r.role_code} · v{r.version}</small></div>,
          <Tag key="state" tone={r.status==="active"?"green":r.status==="draft"?"yellow":"gray"}>{label(r,l)}</Tag>,
          r.permissions.length, r.is_system_preset ? hub.staff.filter(s => s.roles.includes(r.role_code) && s.user_status==="active").length : r.assigned_custom_count,
          <button key="details" className="button sm" type="button" onClick={()=>navigate(r.id)}>{l("权限与影响","Review impact")}</button>,
        ])} empty={l("未找到符合条件的角色。","No matching roles.")}/>
    </Panel>
    {create && <ModalDrawer open wide title={l("新建自定义角色","Create custom role")} onClose={()=>setCreate(null)}>
      <RoleDraft hub={hub} template={create.id ? create : undefined} onDone={id => {
        setCreate(null); setQuery(""); navigate(id);
        setMessage(l("草稿已保存，请由另一位管理员复核发布。","Draft saved. Another administrator must review and publish it."));
      }}/>
    </ModalDrawer>}
    {chosen && !create && <ModalDrawer open wide title={roleName(chosen)} subtitle={label(chosen,l)+" · v"+chosen.version} onClose={()=>navigate()}>
      <RoleDetail key={chosen.id} hub={hub} role={chosen} copy={()=>{navigate();setCreate(chosen);}}/>
    </ModalDrawer>}
  </>;
}

function roleError(cause:unknown,l:Locale) {
  if (cause instanceof RequestError) {
    if (cause.code==="NETWORK_ERROR") return l("连接中断，提交结果未知。请原样重试核对。","Connection lost. Retry the same request to check the outcome.");
    if (cause.code==="SELF_GRANT_FORBIDDEN") return l("不能变更自己的授权或限制，请由另一位管理员操作。","Another administrator must change your grants or restrictions.");
    if (cause.code==="RBAC_WAREHOUSE_SCOPE_REQUIRED") return l("请刷新并选择该员工授权范围内的在用仓库。","Refresh and select active sites within the employee’s scope.");
    if (cause.code==="UNKNOWN_PERMISSION_ACTION") return l("权限目录有变，请刷新后重新核对。","The permission catalog changed. Refresh and review again.");
    return l(localizeErrorCode(cause.code,"zh-CN","未能保存，请核对当前状态并刷新。"),
      localizeErrorCode(cause.code,"en-US","Could not save. Check the current state and refresh."));
  }
  return cause instanceof Error ? cause.message : l("未能保存。","Could not save.");
}

function RoleDraft({hub,onDone,template,revision,cancel}:{
  hub:StaffHub; onDone:(id:string)=>void; template?:Row; revision?:Row; cancel?:()=>void;
}) {
  const {l,policies,save}=hub;
  const [codes,setCodes]=useState<string[]>(()=>[...((revision ?? template)?.permissions ?? [])]), [filter,setFilter]=useState("");
  const matches=policies.filter(p=>(permission(p.code,l)+" "+p.code+" "+p.domain).toLowerCase().includes(filter.toLowerCase().trim()));
  const restricted=policies.filter(p=>codes.includes(p.code) && p.sensitive);
  const modules=[...new Set<string>(matches.map(p=>p.domain))];
  const toggle=(keys:string[],checked:boolean)=>setCodes(old=>checked
    ? [...new Set([...old,...keys])] : old.filter(code=>!keys.includes(code)));
  return <Form label={revision ? l("提交修订供独立复核","Submit revision for independent review") : l("保存草稿","Save draft")}
    idempotent submitDisabled={!codes.length || codes.length>100} formatError={e=>roleError(e,l)}
    secondaryActions={cancel && <button type="button" className="button" onClick={cancel}>{l("取消","Cancel")}</button>}
    run={async(f,key)=>{
      const settings={display_name_zh:text(f,"zh"),display_name_en:text(f,"en"),permissions:codes};
      if (revision) {
        await save("/staff/admin/rbac/roles/"+revision.id+"/revisions",{
          ...settings,base_version:revision.version,reason:text(f,"reason"),
        },key);
        onDone(revision.id);
      } else {
        const r=await save("/staff/admin/rbac/roles",{role_code:text(f,"code"),...settings},key);
        onDone(r.id);
      }
    }}>
    {template && <p className="notice">{l("仅复制权限，不继承岗位身份、员工、审批或仓库。","Only permissions are copied, not the role identity, employees, approvals or sites.")} · {hub.roleName(template)} v{template.version}</p>}
    {revision ? <p className="notice">{l("复核通过前，现行角色及员工授权保持不变。","The current role and assignments remain in effect until approval.")} · {revision.role_code} v{revision.version}</p>
      : <label>{l("角色编码（小写字母开头，可含数字和下划线）","Role code (start with lowercase letter, digits and underscores allowed)")}
        <input name="code" required pattern="[a-z][a-z0-9_]{1,49}" minLength={2} maxLength={50}/>
      </label>}
    <div className="fields">
      <label>{l("中文名称","Chinese name")}<input name="zh" defaultValue={revision?.display_name_zh} required maxLength={80}/></label>
      <label>{l("英文名称","English name")}<input name="en" defaultValue={revision?.display_name_en} required maxLength={80}/></label>
    </div>
    <label>{l("搜索权限或业务模块","Find a permission or module")}<input type="search" value={filter} onChange={e=>setFilter(e.target.value)}/></label>
    <p role="status">{l("已选择","Selected")} {codes.length} / 100 · {l("敏感或受限操作","Sensitive or restricted")} {restricted.length}</p>
    {codes.length>100 && <p role="alert">{l("单个角色最多 100 项权限，请缩小范围。","Reduce the selection to 100 permissions or fewer.")}</p>}
    <div style={{maxHeight:"40vh",overflowY:"auto"}}>
      {modules.map(domain=>{
        const rows=matches.filter(p=>p.domain===domain), keys=rows.map(p=>p.code);
        const count=keys.filter(k=>codes.includes(k)).length;
        return <details key={domain} open={!!filter || undefined}>
          <summary>{areas[domain] ? l(...areas[domain]) : domain} · {count}/{keys.length}</summary>
          <button type="button" className="button sm" onClick={()=>toggle(keys,count!==keys.length)}>
            {count===keys.length ? l("取消本组所示权限","Clear visible grants") : l("选中本组所示权限","Select visible grants")}
          </button>
          {rows.map(p=><label key={p.code} className="check">
            <input type="checkbox" checked={codes.includes(p.code)} onChange={e=>toggle([p.code],e.target.checked)}/>
            {permission(p.code,l)}
            {p.sensitive && <Tag tone="yellow">{l("敏感","Sensitive")}</Tag>}
            {p.mfa&&<Tag>MFA</Tag>}{p.independent&&<Tag>{l("独立复核","Independent")}</Tag>}{p.warehouse&&<Tag>{l("仓库范围","Site scope")}</Tag>}
          </label>)}
        </details>;
      })}
      {!matches.length && <p className="muted">{l("未找到匹配的权限。","No matching permission.")}</p>}
    </div>
    <input type="hidden" name="selected" value={codes.join(",")}/>
    {revision && <label>{l("修订理由","Reason for revision")}<textarea name="reason" required minLength={4} maxLength={500}/></label>}
  </Form>;
}

function RevisionReview({hub,impact,disabled,saved}:{hub:StaffHub;impact:Row;disabled:boolean;saved:(msg:string)=>void}) {
  const {l,actor,save,warehouses,warehouseName}=hub;
  const pending=impact.pending, members:Row[]=impact.assignments;
  const [decision,setDecision]=useState("");
  const stamp=useWorkspaceStamp();
  const author=pending.proposed_by===actor.id;
  const recipient=members.some(m=>m.user_id===actor.id || m.user_id===pending.proposed_by);
  const blocked=recipient || members.some(m=>m.scope_required || m.handover_required);
  const describe=(codes:string[])=>codes.map(code=>permission(code,l)).join(" / ")||l("无","None");
  const work:Record<string,string>={receiving:l("收货","Receiving"),packing:l("打包","Packing"),inspection:l("质检","Inspection"),
    qa_review:l("复核","QA"),ticket:l("客服工单","Support"),stocktake:l("盘点","Stocktake")};
  const choices:Record<string,string>={approve:l("独立复核并发布修订","Approve and publish revision"),reject:l("退回修订","Reject revision"),
    withdraw:l("撤回修订","Withdraw revision")};
  return <Panel title={l("修订影响","Revision impact")+" · v"+pending.base_version+" → v"+(pending.base_version+1)}
    subtitle={pending.author+" · "+stamp(pending.proposed_at)}>
    <p>{pending.display_name_zh} · {pending.display_name_en}</p>
    <p>{l("修订理由","Reason")}: {pending.reason}</p>
    <p><strong>{l("新增权限","Added")}</strong> · {describe(pending.added)}</p>
    <p><strong>{l("移除权限","Removed")}</strong> · {describe(pending.removed)}</p>
    {!!pending.high_risk_permissions.length && <p className="notice">{l("修订后敏感权限","Sensitive after revision")} · {describe(pending.high_risk_permissions)}</p>}
    <p>{l("按当前有效授权模拟，不改变权限，也不代替仓库、技能或业务审批。","This is a read-only permissions preview. Site, skill and operational checks still apply.")}</p>
    {members.map(m=><details key={m.user_id} open={m.scope_required||m.handover_required||undefined}>
      <summary>{m.display_name} {m.employee_no} · +{m.added.length} / −{m.removed.length} · {l("未结","Open")} {Object.values<number>(m.work).reduce((a,b)=>a+b,0)}</summary>
      <p>{l("有效仓库","Effective sites")}: {!m.warehouse_restricted ? l("未限定","Unrestricted") :
        m.effective_warehouses.map((id:string)=>{
          const w=warehouses.find(w=>w.id===id);
          return w ? warehouseName(w) : l("历史仓库","Historical site");
        }).join(" / ") || l("无交集","No overlap")}</p>
      {m.enabled ? <>
        <p>{l("实际新增","Effective additions")}: {describe(m.added)}</p>
        <p>{l("实际失去","Effective losses")}: {describe(m.removed)}</p>
      </> : <p>{l("账号不在岗或未启用，本次不会恢复访问。","This inactive employee will not regain access.")}</p>}
      <p>{Object.entries<number>(m.work).map(([k,n])=>work[k]+" · "+n).join(" / ")}</p>
      {m.scope_required && <p className="notice">{l("请先在下方分配区补充仓库限制。","Set a warehouse restriction below first.")}</p>}
      {m.handover_required && <p className="notice">
        <Link href={"/admin/invitations?member="+m.user_id}>{l("核对在手职责并办理交接","Review open duties and arrange handover")}</Link>
      </p>}
    </details>)}
    {recipient && <p className="notice">{l("修订人与复核人均不能是本角色成员。","Neither the author nor the approver may receive this role.")}</p>}
    <p>{l("预览有效至","Review by")} {stamp(impact.impact_expires_at)} · {l("过期或人员与任务变化时请刷新。","Refresh after expiry or changes to staff and work.")}</p>
    {author && <p>{l("须由另一位管理员复核。撤回后可重新提交。","A different administrator must review. You can withdraw and resubmit.")}</p>}
    <div className="actions">
      {(author?["withdraw"]:["approve","reject"]).map(k=><button type="button" className="button sm" key={k}
        aria-pressed={k===decision} disabled={disabled || (k==="approve" && blocked)} onClick={()=>setDecision(k)}>{choices[k]}</button>)}
    </div>
    {decision && <Form key={decision} idempotent disabled={disabled || (decision==="approve" && blocked)}
      label={l("确认","Confirm")+" · "+choices[decision]} formatError={e=>roleError(e,l)}
      secondaryActions={<button type="button" className="button" onClick={()=>setDecision("")}>{l("取消","Cancel")}</button>}
      run={async(f,key)=>{
        const result=await save("/staff/admin/rbac/roles/"+impact.role_id+"/revisions/"+pending.id+"/decision",{
          decision,reason:text(f,"reason"),impact_hash:impact.impact_hash,
        },key);
        setDecision("");
        saved(decision==="approve"
          ? l(`已发布 v${result.version}，影响 ${result.affected_users} 人，已撤销 ${result.revoked_sessions} 个会话。`,
              `Published v${result.version}. ${result.affected_users} affected; ${result.revoked_sessions} sessions revoked.`)
          : l("本次修订已结束，线上授权保持不变。","Review closed. Current grants are unchanged."));
      }}>
      <label>{l("处理理由","Decision rationale")}<textarea name="reason" required minLength={4} maxLength={500}/></label>
      {decision==="approve" && <label className="check"><input type="checkbox" name="confirm" required/>{l(
        "已核对权限、仓库与未结工作。发布后将退出受影响员工的会话并撤销其个人控制，不移交任务。","I reviewed grants, sites and open work. Publication signs affected employees out and revokes personal control without transferring work.")}</label>}
    </Form>}
  </Panel>;
}

function RoleDetail({role,hub,copy}:{role:Row;hub:StaffHub;copy:()=>void}) {
  const {l,actor,staff,warehouses,warehouseName,save}=hub;
  const base="/staff/admin/rbac/roles/"+role.id;
  const {data,error,reload,refreshing}=useLoad(role.is_system_preset ? null : base+"/impact",{clearOnDenied:true});
  const [editing,setEditing]=useState<Row|null>(null);
  const [message,setMessage]=useState(""),[archiving,setArchiving]=useState(false),[removing,setRemoving]=useState("");
  const stamp=useWorkspaceStamp();
  const saved = (msg:string)=>{setMessage(msg);reload();setArchiving(false);setRemoving("");};
  const outdated=data && (data.version!==role.version || data.status!==role.status);
  if (outdated && refreshing) return <p role="status">{l("正在刷新角色…","Refreshing role…")}</p>;
  if (error || outdated) return <>
    <ErrorBlock error={error || l("角色已变化，请刷新并重新核对。","This role changed. Refresh and review again.")}/>
    <button type="button" className="button" onClick={()=>{hub.refresh();reload();setEditing(null);}}>{l("刷新角色","Refresh role")}</button>
  </>;
  if (!role.is_system_preset && !data) return <p role="status">{l("正在核对影响…","Checking impact…")}</p>;
  const members:Row[] = role.is_system_preset ? staff.filter(s=>s.roles.includes(role.role_code)&&s.user_status==="active") : data?.assignments;
  const author=staff.find(s=>s.user_id===role.created_by);
  const draft=role.status==="draft", active=role.status==="active";
  return <>
    {message && <div className="notice" role="status">{message}</div>}
    {(active || role.is_system_preset) && <div className="actions">
      <button type="button" className="button sm" onClick={copy}>{l("复制为新角色","Copy to new role")}</button>
      {!role.is_system_preset && !data?.pending && !editing && <button type="button" className="button sm"
        disabled={refreshing || members.some(m=>m.user_id===actor.id)} onClick={()=>setEditing(role)}>{l("修订此角色","Revise this role")}</button>}
      {!role.is_system_preset && <button type="button" className="button sm" disabled={refreshing}
        onClick={()=>{reload();hub.refresh();}}>{l("刷新影响预览","Refresh impact")}</button>}
    </div>}
    {editing && active && !data?.pending && <Panel title={l("提交新版本","Propose a new version")}>
      <RoleDraft hub={hub} revision={editing} cancel={()=>setEditing(null)}
        onDone={()=>{setEditing(null);saved(l("修订已提交，请由另一位管理员核对影响后发布。","Revision submitted. A different administrator must review its impact."));}}/>
    </Panel>}
    {data?.pending && <RevisionReview key={data.impact_hash} hub={hub} impact={data} disabled={refreshing} saved={saved}/>}
    <Panel title={l("权限与影响预览","Permissions and impact")}>
      <p>{role.permissions.length} {l("项权限","permissions")} · {members.length} {l("名员工","staff")}{author ? " · "+l("创建人","Author")+": "+author.display_name : ""}</p>
      {!!data?.high_risk_permissions.length && <p className="notice">{l("高风险权限","Sensitive grants")} · {data?.high_risk_permissions.map((c:string)=>permission(c,l)).join(" / ")}</p>}
      <details open={draft}><summary>{l("权限明细","Grant details")}</summary>
        <ul>{role.permissions.map((code:string)=><li key={code}>{permission(code,l)}</li>)}</ul>
      </details>
      {draft && (role.created_by===actor.id
        ? <p className="notice">{l("您是创建人，不能自行发布。请由另一位管理员在此复核。","You authored this draft. A different administrator must publish it.")}</p>
        : <Form label={l("独立复核并发布","Approve and publish")} idempotent run={async(f,key)=>{
          await save(base+"/publish",{reason:text(f,"reason")},key); saved(l("角色已发布，可以分配。","Role published and ready to assign."));
        }}>
          <label>{l("复核结论与理由","Review rationale")}<textarea name="reason" minLength={4} maxLength={500} required/></label>
          <label className="check"><input type="checkbox" required name="confirm"/>{l("已核对授权范围和职责分离","I reviewed scope and separation of duties")}</label>
        </Form>)}
    </Panel>
    <Panel title={l("已分配员工","Assigned employees")}>
      <Table headers={[l("员工","Employee"),l("仓库限制","Warehouse scope"),l("操作","Action")]} rows={members.map(s=>[
        <Link key="profile" href={"/admin/invitations?member="+s.user_id}>{s.display_name} {s.employee_no}</Link>,
        s.scope_pending ? <Tag key="scope" tone="yellow">{l("待补仓库，此角色仓内权限未启用","Site required. This role’s warehouse grants are inactive.")}</Tag> :
        (s.warehouse_scope||s.allowed_warehouse_ids||[]).map((id:string)=>{
          const w=warehouses.find(w=>w.id===id);return w?warehouseName(w):l("历史仓库","Historical site");
        }).join(" / ")||l("遵循员工范围","Employee scope"),
        role.is_system_preset ? <Link key="preset" href="/admin/users">{l("管理预置岗位","Manage presets")}</Link> :
          s.user_id===actor.id ? l("请由其他管理员撤销","A different administrator must revoke this grant") :
          removing===s.user_id ? <Form key="remove" inline idempotent formatError={e=>roleError(e,l)} label={l("确认撤权并登出","Revoke and sign out")} run={async(_,key)=>{
            await save("/staff/admin/rbac/assignments",{user_id:s.user_id,role_id:role.id},key,"DELETE");
            saved(l("已撤销授权和旧会话。","Access and old sessions revoked."));
          }} secondaryActions={<button type="button" className="button sm" onClick={()=>setRemoving("")}>{l("取消","Cancel")}</button>}>
            <p>{l("这也会撤销个人控制。若本角色限制了仓库，移除后其余岗位的有效范围可能扩大。","This also revokes personal control. Removing a site restriction may widen the scope of remaining roles.")}</p>
            <input type="hidden" name="member" value={s.user_id}/>
          </Form> : <button key="revoke" type="button" className="button sm" onClick={()=>setRemoving(s.user_id)}>{l("撤销授权","Revoke")}</button>,
      ])} empty={l("尚未分配给员工。","No employees assigned.")}/>
    </Panel>
    {active && !role.is_system_preset && <AssignmentForm hub={hub} role={role} members={members} done={()=>saved(l("已授权，原会话已撤销。","Role granted and previous sessions revoked."))}/>}
    {!!data?.versions.length && <Panel title={l("发布历史","Publication history")}>
      {data?.versions.map((v:Row)=><details key={v.version}>
        <summary>v{v.version} · {stamp(v.created_at)} · {v.author} → {v.approver}</summary>
        <p>{v.change_reason}</p><p>{v.permissions.map((c:string)=>permission(c,l)).join(" / ")}</p>
      </details>)}
    </Panel>}
    {!!data?.decisions.length && <Panel title={l("修订处理记录","Revision decisions")}>
      {data.decisions.map((r:Row)=><details key={r.id}>
        <summary>v{r.base_version} · {r.status==="approved" ? l("已通过","Approved") : r.status==="rejected"
          ? l("已退回","Rejected") : l("已撤回","Withdrawn")} · {stamp(r.decided_at)}</summary>
        <p>{r.display_name_zh} · {r.display_name_en}</p>
        <p>{r.author} · {stamp(r.proposed_at)} · {r.reason}</p>
        <p>{r.reviewer} · {r.decision_reason}</p>
        <p>{r.permissions.map((code:string)=>permission(code,l)).join(" / ")}</p>
      </details>)}
    </Panel>}
    {!role.is_system_preset && !data?.pending && !editing && !members.length && role.status!=="archived" &&
      (archiving ? <Form label={l("确认归档","Confirm archive")} idempotent run={async(_,key)=>{
        await save(base+"/archive",{},key);saved(l("角色已归档。","Role archived."));
      }} secondaryActions={<button className="button" type="button" onClick={()=>setArchiving(false)}>{l("取消","Cancel")}</button>}>
        <p>{l("归档后不可再次分配。历史版本将保留。","This prevents new assignments and retains version history.")}</p>
      </Form> : <button type="button" className="button" onClick={()=>setArchiving(true)}>{l("归档角色","Archive role")}</button>)}
  </>;
}

function AssignmentForm({hub,role,members,done}:{hub:StaffHub;role:Row;members:Row[];done:()=>void}) {
  const {l,staff,actor,warehouses,warehouseName,save}=hub;
  const [assigning, setAssigning]=useState("");
  const eligible=staff.filter(s=>s.user_id!==actor.id && s.employment_status==="active" && s.user_status==="active" && s.roles.length && !members.some(m=>m.user_id===s.user_id && !m.scope_required));
  const person=eligible.find(s=>s.user_id===assigning);
  const sites=warehouses.filter(w=>w.status==="active" && person && (!person.allowed_warehouse_ids.length || person.allowed_warehouse_ids.includes(w.id)));
  const fixScope=members.some(m=>m.user_id===assigning && m.scope_required);
  const needsSite=fixScope || hub.policies.some(p=>p.warehouse && role.permissions.includes(p.code));
  return <Panel title={l("分配角色","Assign role")}>
    {fixScope && <p className="notice">{l("请选择在用仓库。保存会立即更新现行角色范围，撤销旧会话和个人控制。待审修订仍须独立复核。","Select active sites. Saving updates the current assignment and revokes old sessions and personal control. Pending revisions still require review.")}</p>}
    <Form key={members.length} formatError={e=>roleError(e,l)} label={fixScope ? l("指定仓库并登出","Set sites and sign out") : l("确认授权并撤销旧会话","Grant and revoke old sessions")} idempotent submitDisabled={!person || (needsSite && !sites.length)}
      run={async(f,key)=>{
        const scope=f.getAll("scope").map(String);
        if (needsSite && !scope.length) throw new Error(l("需要至少一个授权仓库。","Choose at least one authorized warehouse."));
        await save("/staff/admin/rbac/assignments",{user_id:assigning,role_id:role.id,warehouse_scope:scope},key);
        setAssigning("");done();
      }}>
      <label>{l("在岗员工（不可自授权）","Active employee (no self-grant)")}
        <select name="staff" value={assigning} required onChange={e=>setAssigning(e.target.value)}>
          <option value="">{l("选择员工","Choose an employee")}</option>
          {eligible.map(s=><option key={s.user_id} value={s.user_id}>{s.display_name} · {s.employee_no || s.work_email}</option>)}
        </select>
      </label>
      {person && <fieldset key={assigning}><legend>{l("附加仓库限制，与已有权限取交集","Additional warehouse scope intersects existing access")}</legend>
        {sites.map(w=><label className="check" key={w.id}><input type="checkbox" name="scope" value={w.id}/>{warehouseName(w)}</label>)}
        {!sites.length && <p>{needsSite?l("无匹配仓库，无法分配。","No eligible warehouse."):l("遵循员工现有仓库范围。","Existing employee scope applies.")}</p>}
      </fieldset>}
    </Form>
  </Panel>;
}
