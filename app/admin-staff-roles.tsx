"use client";

import Link from "next/link";
import { useSearchParams } from "next/navigation";
import { useState } from "react";
import type { Locale, StaffHub } from "./admin-staff-desk";
import { ErrorBlock, Form, ModalDrawer, Panel, Table, Tag, text, useLoad, useWorkspaceStamp, type Row } from "./ui";

const areas: Record<string,string> = {
  staff:"员工", audit:"审计", orders:"订单", tickets:"工单", customers:"客户", notifications:"消息", warehouse:"仓库",
  labels:"标签", qc:"质检", golden:"金样", report:"报告", logistics:"物流", address:"地址", finance:"财务", catalog:"目录",
  shipping_rates:"运费", freight:"运费规则", legal:"条款", config:"业务配置", commercial_approval:"商业审批", device:"设备",
  capture_channel:"拍摄通道", media:"媒体", capture_verification:"拍摄验证", ai:"AI", cms:"网站内容", inquiries:"咨询",
  system:"系统", ocr:"文字识别", payments:"支付", storage:"仓储", billing:"应收",
};
const actions: Record<string,string> = {
  read:"查看", invite:"邀请", edit:"编辑", grant_roles:"调整角色", assign_warehouse:"分配仓库", disable:"停用",
  revoke_session:"撤销会话", recover:"安全恢复", manual_quote:"人工报价", scope_change:"变更范围", instructions_manage:"管理追加指令",
  instructions_apply:"执行指令", instructions_propose:"提出指令", instructions_fee_waive:"减免指令费用", cancel:"取消",
  manage:"管理", read_pii:"查看个人信息", export:"导出", read_own:"查看本人消息", read_scoped:"按范围查看", send:"发送",
  broadcast:"广播", templates:"维护模板", intake:"实收", identify:"核身", sampling:"抽样", task_compile:"生成任务",
  receiving_exception:"收货异常", claim_decide:"认领裁定", print:"打印", template_manage:"管理模板", template_publish:"发布模板",
  printer_configure:"打印机配置", move:"移库", stocktake_entry:"盘点录入", stocktake_approve:"盘点审批", freeze:"冻结",
  incident:"库存事故", claim_task:"领取任务", execute:"执行检查", instruction_acknowledge:"确认指令", upload_evidence:"上传证据",
  retest:"复测", exception_manage:"管理异常", finding_translate:"翻译发现", compare_assess:"对比评估", candidate_manage:"候选管理",
  vault_seal:"封样", callout_manage:"调样管理", policy_manage:"管理政策", contract_manage:"管理合同", lifecycle_manage:"生命周期管理",
  lifecycle_unfreeze:"解除冻结", submit:"提交", qa_reject:"复核退回", qa_approve:"复核通过", report_publish:"发布报告",
  facts_read:"查看事实", facts_freeze:"冻结事实", render_enqueue:"排队渲染", locale_supplement:"补充语言版本",
  templates_read:"查看模板", templates_manage:"管理模板", templates_publish:"发布模板", render_execute:"执行渲染",
  pick_pack:"拣货打包", quote:"报价", address_edit:"修改地址", dispatch:"发运", handover:"交接", tracking_correct:"纠正轨迹",
  cost_read:"查看成本", read_customer:"查看客户地址", copy_shipping_text:"复制寄送信息", read_receivables:"查看应收",
  read_cost_profit:"查看成本利润", manual_receipt_record:"录入人工收款", manual_receipt_verify:"核实人工收款",
  refund_request:"发起退款", refund_approve:"批准退款", dispute:"争议处理", reconcile:"对账", edit_draft:"编辑草稿",
  review:"复核", publish_rollback:"发布或回退", configure:"配置", manage_draft:"管理草稿", publish:"发布", fx_manage:"管理汇率",
  prepare:"准备签收", decide:"裁定", apply:"申请", approve:"审批", control_lease:"控制租约", revoke:"撤销", pair:"配对",
  control:"控制", release_approve:"放行审批", upload:"上传", annotate:"标注", delete_approve:"删除审批", record:"记录",
  translate_field:"翻译字段", translate_batch:"批量翻译", review_publish:"审核发布", media_manage:"管理媒体", funnel_read:"查看漏斗",
  quote_approve:"报价审批", b2b_profile_manage:"管理企业档案", restriction_manage:"管理限制", receiving_code_rotate:"轮换收件码",
  receiving_code_resolve:"解析收件码", integrations:"集成配置", secrets_rotate:"轮换密钥", outbox_retry:"重试出站消息",
  backup_run:"执行备份", recovery_approve:"恢复审批", health:"健康监控", test_extract:"试提取", diagnose:"诊断",
  policy_publish:"发布政策", clock_manage:"管理计时", fee_waive:"费用减免", obligations_manage:"管理应收项目",
  waiver_approve:"减免审批", reconcile_adjust:"调账",
};
function permission(code:string, l:Locale) {
  const [area, action] = code.split(".");
  return l(areas[area] || area,area.replaceAll("_"," ")) + " · " + l(actions[action] || action,action.replaceAll("_"," "));
}
function label(role:Row, l:Locale) {
  if (role.is_system_preset) return l("系统预置","System");
  if (role.status === "draft") return l("待独立复核","Awaiting review");
  return role.status === "archived" ? l("已归档","Archived") : l("已发布","Published");
}

export function RolesDesk({hub}: {hub:StaffHub}) {
  const {l,roles,roleName} = hub;
  const [create,setCreate] = useState(false), [message,setMessage] = useState(""), [query,setQuery] = useState("");
  const search=useSearchParams();
  const chosen=roles.find(r => r.id === search.get("role"));
  const navigate = (id?:string) => history.replaceState(null, "", location.pathname + (id ? "?role=" + id : ""));
  const list = roles.filter(r => [r.display_name_zh,r.display_name_en,r.role_code,label(r,l)].some(s=>s.toLowerCase().includes(query.toLowerCase().trim())));
  return <>
    {message && <p role="status" className="notice">{message}</p>}
    <Panel title={l("岗位与授权范围","Roles and permissions")}
      subtitle={l("预置岗位不可改写；新职责请创建独立角色。","System roles are locked. Create a custom role for additional duties.")}
      badge={<button className="button primary" onClick={()=>setCreate(true)}>{l("新建自定义角色","Create custom role")}</button>}>
      <label>{l("按名称、编码或状态搜索","Find by name, code or status")}<input type="search" value={query} onChange={e=>setQuery(e.target.value)}/></label>
      <Table headers={[l("角色","Role"),l("状态","Status"),l("权限","Grants"),l("分配人数","Assigned"),l("操作","Action")]}
        rows={list.map(r=>[
          <div key="name" className="cell-stack"><strong>{roleName(r)}</strong><small>{r.role_code} · v{r.version}</small></div>,
          <Tag key="state" tone={r.status==="active"?"green":r.status==="draft"?"yellow":"gray"}>{label(r,l)}</Tag>,
          r.permissions.length, r.is_system_preset ? hub.staff.filter(s => s.roles.includes(r.role_code) && s.user_status==="active").length : r.assigned_custom_count,
          <button key="details" className="button sm" type="button" onClick={()=>navigate(r.id)}>{l("权限与影响","Review impact")}</button>,
        ])} empty={l("未找到符合条件的角色。","No matching roles.")}/>
    </Panel>
    {create && <ModalDrawer open wide title={l("新建自定义角色","Create custom role")} onClose={()=>setCreate(false)}>
      <RoleDraft hub={hub} onDone={id => {
        setCreate(false); setQuery(""); navigate(id);
        setMessage(l("草稿已保存，请由另一位管理员复核发布。","Draft saved. Another administrator must review and publish it."));
      }}/>
    </ModalDrawer>}
    {chosen && <ModalDrawer open wide title={roleName(chosen)} subtitle={label(chosen,l)+" · v"+chosen.version} onClose={()=>navigate()}>
      <RoleDetail key={chosen.id} hub={hub} role={chosen}/>
    </ModalDrawer>}
  </>;
}

function RoleDraft({hub,onDone}:{hub:StaffHub; onDone:(id:string)=>void}) {
  const {l,policies,save}=hub;
  const [codes,setCodes]=useState<string[]>([]), [filter,setFilter]=useState("");
  const matches=policies.filter(p=>(permission(p.code,l)+" "+p.code).toLowerCase().includes(filter.toLowerCase().trim()));
  const restricted=policies.filter(p=>codes.includes(p.code) && (p.mfa||p.independent));
  return <Form label={l("保存草稿","Save draft")} idempotent submitDisabled={codes.length===0 || codes.length>100}
    run={async(f,key)=>{
      const r=await save("/staff/admin/rbac/roles",{
        role_code:text(f,"code"),display_name_zh:text(f,"zh"),display_name_en:text(f,"en"),permissions:codes,
      },key);
      onDone(r.id);
    }}>
    <label>{l("角色编码（小写字母开头，可含数字和下划线）","Role code (start with lowercase letter, digits and underscores allowed)")}
      <input name="code" required pattern="[a-z][a-z0-9_]{1,49}" minLength={2} maxLength={50}/>
    </label>
    <div className="fields">
      <label>{l("中文名称","Chinese name")}<input name="zh" required maxLength={80}/></label>
      <label>{l("英文名称","English name")}<input name="en" required maxLength={80}/></label>
    </div>
    <label>{l("搜索权限或业务模块","Find a permission or module")}<input type="search" value={filter} onChange={e=>setFilter(e.target.value)}/></label>
    <p role="status">{l("已选择","Selected")} {codes.length} / 100 · {l("需双因素验证或独立复核","MFA or independent review")} {restricted.length}</p>
    <div style={{maxHeight:"40vh",overflowY:"auto"}}>
      {matches.map(p=><label key={p.code} className="check">
        <input type="checkbox" name="permission" value={p.code} checked={codes.includes(p.code)}
          onChange={e=>setCodes(e.target.checked ? [...codes,p.code] : codes.filter(k=>k!==p.code))}/>
        {permission(p.code,l)}
        {p.mfa&&<Tag>MFA</Tag>}{p.independent&&<Tag>{l("独立复核","Independent")}</Tag>}{p.warehouse&&<Tag>{l("仓库范围","Site scope")}</Tag>}
      </label>)}
      {!matches.length && <p className="muted">{l("未找到匹配的权限。","No matching permission.")}</p>}
    </div>
    <input type="hidden" name="selected" value={codes.join(",")}/>
  </Form>;
}

function RoleDetail({role,hub}:{role:Row;hub:StaffHub}) {
  const {l,actor,staff,warehouses,warehouseName,save}=hub;
  const base="/staff/admin/rbac/roles/"+role.id;
  const {data,error,reload}=useLoad(role.is_system_preset ? null : base+"/impact");
  const [message,setMessage]=useState(""),[archiving,setArchiving]=useState(false),[removing,setRemoving]=useState("");
  const stamp=useWorkspaceStamp();
  const saved = (msg:string)=>{setMessage(msg);reload();setArchiving(false);setRemoving("");};
  if (error) return <ErrorBlock error={error}/>;
  if (!role.is_system_preset && !data) return <p role="status">{l("正在核对影响…","Checking impact…")}</p>;
  const members:Row[] = role.is_system_preset ? staff.filter(s=>s.roles.includes(role.role_code)&&s.user_status==="active") : data?.assignments;
  const author=staff.find(s=>s.user_id===role.created_by);
  const draft=role.status==="draft", active=role.status==="active";
  return <>
    {message && <div className="notice" role="status">{message}</div>}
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
        (s.warehouse_scope||s.allowed_warehouse_ids||[]).map((id:string)=>{
          const w=warehouses.find(w=>w.id===id);return w?warehouseName(w):l("历史仓库","Historical site");
        }).join(" / ")||l("遵循员工范围","Employee scope"),
        role.is_system_preset ? <Link key="preset" href="/admin/users">{l("管理预置岗位","Manage presets")}</Link> :
          removing===s.user_id ? <Form key="remove" inline idempotent label={l("确认撤权并登出","Revoke and sign out")} run={async(_,key)=>{
            await save("/staff/admin/rbac/assignments",{user_id:s.user_id,role_id:role.id},key,"DELETE");
            saved(l("已撤销授权和旧会话。","Access and old sessions revoked."));
          }} secondaryActions={<button type="button" className="button sm" onClick={()=>setRemoving("")}>{l("取消","Cancel")}</button>}>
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
    {!role.is_system_preset && !members.length && role.status!=="archived" &&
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
  const eligible=staff.filter(s=>s.user_id!==actor.id && s.employment_status==="active" && s.user_status==="active" && s.roles.length && !members.some(m=>m.user_id===s.user_id));
  const person=eligible.find(s=>s.user_id===assigning);
  const sites=warehouses.filter(w=>person && (!person.allowed_warehouse_ids.length || person.allowed_warehouse_ids.includes(w.id)));
  const needsSite=hub.policies.some(p=>p.warehouse && role.permissions.includes(p.code));
  return <Panel title={l("分配角色","Assign role")}>
    <Form key={members.length} label={l("确认授权并撤销旧会话","Grant and revoke old sessions")} idempotent submitDisabled={!person || (needsSite && !sites.length)}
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
