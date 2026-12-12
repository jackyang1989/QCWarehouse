"use client";

import Link from "next/link";
import { useState } from "react";
import { useLocale } from "../../i18n-client";
import { Empty, ErrorBlock, Form, Panel, RequestError, request, Tag, text, useLoad, type Row } from "../../ui";
import { EntityFields, entityType, readEntity, type Local } from "./entity";
import styles from "./setup.module.css";

const statusName = (key:string,l:Local) => ({
  draft:l("草稿","Draft"),active:l("使用中","Active"),paused:l("暂停","Paused"),legacy_only:l("仅原业务","Existing obligations only"),
  accepting_new:l("可接新单","Accepting new orders"),retired:l("已停用","Retired"),revoked:l("已撤销","Revoked"),
}[key] ?? l("待核实","Check status"));

export function OpeningDesk() {
  const {locale}=useLocale();
  const l:Local=(zh,en)=>locale==="en-US"?en:zh;
  const state=useLoad("/staff/admin/setup");
  const data=state.data;
  const [notice,setNotice]=useState("");
  const [tab,setTab]=useState<"plan"|"business"|"merchants">("plan");
  const [refresh,setRefresh]=useState(0);
  if(state.error)return <ErrorBlock error={state.error}/>;
  if(!data)return <p role="status">{l("正在读取开业条件…","Checking opening requirements…")}</p>;
  const c=data.counts, caps=data.readiness.capabilities;
  const entities: Row[]=data.entities, merchants: Row[]=data.instances;
  const active=entities.find(e=>e.status==="active" && e.is_default_for_new_orders);
  const commercial=data.commercial;
  async function save(path:string,payload:object,key?:string) {
    setNotice("");
    try {
      await request("/staff/admin/"+path,"POST",payload,key);
      setNotice(l("已保存。清单将依据最新状态更新，正式批准另行核验。","Saved. The checklist reflects current records. Formal approval remains separate."));
      setRefresh(v=>v+1);
      state.reload();
    } catch(err) {
      const code=err instanceof RequestError?err.code:"";
      if(code==="STAFF_REAUTH_REQUIRED") throw new Error(l("请重新使用员工密码和动态码登录，再继续操作。","Sign in again with your staff password and authenticator."));
      if(code==="MERCHANT_HAS_OPEN_OBLIGATIONS") throw new Error(l("原商户仍有未结义务，请改为仅原业务并核对退款、争议和结算。","Open obligations remain. Use existing obligations only and review refunds, disputes and settlements."));
      if(code==="REGISTRATION_NO_REQUIRED") throw new Error(l("公司须填写真实注册号。","A company needs its registration number."));
      throw err;
    }
  }
  const tasks:[string,string,boolean,string,("business"|"merchants")?][]=[
    [l("主体、品牌与条款","Operator, brand and terms"),active?active.public_trade_name:l("核对经营者和对外名称，个人无需公司登记号。","Review the trading identity. Individuals do not need a company number."),!!active,"/admin/legal","business"],
    [l("仓库与接单","Warehouse and intake"),l(`${c.warehouses} 个在用仓库，${c.locations} 个活跃库位；核实正式收件地址和营业日历。`,`${c.warehouses} active warehouses, ${c.locations} locations. Check the receiving address and calendar.`),!!(c.warehouses&&c.locations&&caps.default_warehouse.configured),"/admin/warehouses"],
    [l("团队与独立复核","Team and separation of duties"),l(`除本人外有 ${c.other_reviewers} 名复核员、${c.other_admins} 名管理员。敏感审批需独立责任人。`,`Other enrolled reviewers: ${c.other_reviewers}. Other administrators: ${c.other_admins}. Sensitive actions require an independent person.`),!!(c.other_reviewers&&c.other_admins),"/admin/invitations"],
    [l("工位与设备","Workstations and equipment"),l(`${c.workstations} 个在用工位，${c.devices} 台在线且获准设备。仍需核实相应能力和校准。`,`${c.workstations} active stations; ${c.devices} approved online devices. Check capabilities and calibration.`),!!(c.workstations&&c.devices),"/admin/devices"],
    [l("服务、价格与报告模板","Services, pricing and report templates"),l(`已发布价格版本 ${c.price_versions} 个，草稿不可售；商业批准需独立完成。`,`${c.price_versions} published price versions. Drafts cannot be sold. Business approval is separate.`),!!c.price_versions,"/admin/pricing"],
    [l("仓储与物流","Storage and shipping"),l(`已有 ${c.freight_versions} 个已生效历史费率版本。确认当前地区、计费和人工报价兜底。`,`${c.freight_versions} rate versions reached their effective date. Review regions, charges and manual quotes.`),!!c.freight_versions,"/admin/shipping-rates"],
    [l("支付与结算","Payments and settlements"),l("核验 Stripe 账户、回调、结算及退款。切换商户不会迁移历史收款责任。","Verify Stripe, webhooks, settlement and refunds. Merchant changes preserve historic liabilities."),caps.stripe_live.configured,"/admin/integrations/payments","merchants"],
    [l("原件、报告与备份","Originals, reports and backups"),l(`可读写私有主存储 ${c.private_stores} 个；实际回读和恢复演练另行核对。`,`${c.private_stores} writable private primary stores. Check readback and restore evidence separately.`),!!(c.private_stores&&data.recovery?.meets_target),"/admin/backups"],
    [l("通知与客服","Notifications and support"),l("验证邮件投递、付款和报告提醒及客服处理。可选 WhatsApp 默认关闭。","Verify email delivery, payment and report notices, and support. WhatsApp is optional and off by default."),caps.email_primary.verified_live_delivery,"/admin/integrations/email"],
    [l("客户登录","Customer sign-in"),"Google: "+(caps.google_oidc.configured?l("已配置","configured"):l("缺配置","missing"))+" · Microsoft: "+(caps.microsoft_oidc.configured?l("已配置","configured"):l("缺配置","missing"))+l("。两条正式回调须分别验证。"," · Verify both live callbacks independently."),caps.google_oidc.configured&&caps.microsoft_oidc.configured,"/admin/integrations"],
    [l("安全、监控与回退","Security, monitoring and rollback"),l("检查权限、备份、故障告警和部署回退。独立恢复不等于生产放行。","Check access, alerts and deployment rollback. Isolated recovery does not approve production."),!!data.recovery?.meets_target,"/admin/monitoring"],
  ];
  const sections=[["plan",l("准备清单","Checklist")],["business",l("经营主体","Operators")],["merchants",l("收款商户","Merchants")]] as const;
  return <div className={styles.registry}>
    <div className="page-head"><h1>{l("开业准备","Opening setup")}</h1>
      <div className="actions"><button className="button sm" type="button" onClick={()=>state.reload()}>{l("刷新进度","Refresh status")}</button>
        <Link className="button sm" href="/admin/config">{l("经营配置与审批","Business settings and approvals")}</Link></div></div>
    <section className={styles.state}>
      <div><strong>{l("尚未获准正式发布","Not approved for production")}</strong>
        <p>{commercial.status==="REAPPROVAL_REQUIRED_CONFIG_DRIFT"?l("配置已变化，需重新审批。","Configuration changed. Reapproval is required."):
          l(`商业前置待处理 ${commercial.missing.length} 项。配置、真实联通和发布签收分别核验。`,`${commercial.missing.length} business prerequisites remain. Configuration, live connectivity and release approval are separate.`)}</p>
      </div><Link href="/admin/operations">{l("查看运行检查","View operational checks")} →</Link>
    </section>
    <nav className="actions" aria-label={l("选择准备步骤","Opening steps")}>{sections.map(([key,label])=>
      <button type="button" className={"button "+(tab===key?"primary":"")} aria-pressed={tab===key} key={key} onClick={()=>{setNotice("");setTab(key);}}>{label}</button>)}</nav>
    {notice&&<p role="status" className="notice">{notice}</p>}
    {tab==="plan"&&<>
      <Panel title={l("先补齐配置，再核验真实结果","Configure first, then verify actual results")}>
        <p className="muted">{l("状态来自已保存的业务数据。完成配置后还需由相应责任人核验，不能手工勾选通过。","Based on saved business data. Configuration alone cannot replace independent checks.")}</p>
        {[...tasks].sort((a,b)=>Number(a[2])-Number(b[2])).map(([title,detail,ready,href,next])=>
          <div className={styles.fact} key={href}>
            <div><strong>{title}</strong> <Tag tone={ready?"blue":"yellow"}>{ready?l("有配置，待复核","Evidence to review"):l("待处理","Needs attention")}</Tag><p>{detail}</p></div>
            <div className="actions">{next&&<button className="button sm" onClick={()=>setTab(next)} type="button">{l("管理","Manage")}</button>}
              <Link className="button sm" href={href}>{next==="business"?l("核对条款","Terms"):next==="merchants"?l("支付渠道","Payment channels"):l("查看","Review")}</Link></div>
          </div>)}
      </Panel>
      <Panel title={l("可选及条件服务","Optional and conditional services")}>
        <p>{l("未完成真实验证的外部能力不能作为开业通过依据。可以先保留手工流程。","Unverified channels do not count as approved. Keep manual processing where available.")}</p>
        <div className="actions"><Link href="/admin/integrations/ocr">{l("文档识别","Document recognition")}</Link><Link href="/admin/notifications">{l("消息和 WhatsApp","Messages and WhatsApp")}</Link>
          <Link href="/admin/integrations/payments">{l("可选 PayPal","Optional PayPal")}</Link><Link href="/admin/logistics">{l("物流跟踪","Shipment tracking")}</Link></div>
      </Panel>
    </>}
    {tab==="business"&&<Panel title={l("主体记录与适用范围","Operators and responsibility")}>
      {!entities.length&&<Empty>{l("尚无经营主体，请先保存真实资料。","No business identity yet. Save the actual operator details first.")}</Empty>}
      {entities.map(e=><div key={e.id} className={styles.fact}>
        <div><strong>{e.public_trade_name}</strong> <Tag tone={e.is_default_for_new_orders?"blue":"gray"}>{e.is_default_for_new_orders?l("新委托默认主体","Default for new orders"):statusName(e.status,l)}</Tag>
          <p>{e.legal_name} · {entityType(e.entity_type,l)} · {e.jurisdiction} · {e.entity_code} v{e.version}</p>
          <p>{e.contact_email} · {e.service_address}</p>
          {e.registration_no&&<p>{l("登记号","Registration")}: {e.registration_no}</p>}
          {e.status!=="retired"&&!e.is_default_for_new_orders&&<details className={styles.drawer}>
            <summary>{l("更改新委托主体","Change the default operator")}</summary>
            <Form label={l("确认设为默认主体","Confirm default operator")} idempotent run={(_,key)=>save(`legal-entities/${e.id}/activate`,{},key)}>
              <label className={styles.check}><input type="checkbox" required/>{l("已核对收款、条款与对外身份。历史订单和退款责任不随此操作迁移。","I checked payment, terms and public identity. Prior orders and refunds retain the original operator.")}</label>
            </Form>
          </details>}
        </div>
      </div>)}
      <details className={styles.drawer} key={refresh}><summary>{l("新增经营主体草稿","Add an operator draft")}</summary>
        <Form label={l("保存草稿","Save draft")} idempotent run={(f,key)=>save("legal-entities",readEntity(f),key)}><EntityFields l={l}/></Form>
      </details>
    </Panel>}
    {tab==="merchants"&&<Panel title={l("收款账户与历史责任","Payment accounts and historical obligations")}>
      <p>{l("新增账户默认暂停。这里只登记非密钥信息；授权密钥及测试在支付渠道管理。","New accounts start paused. Store credentials and run authorized tests only in payment settings.")}</p>
      {merchants.length===0&&<Empty>{l("尚无收款账户。","No merchant accounts registered.")}</Empty>}
      {merchants.map(m=><div key={m.id} className={styles.fact}>
        <div><strong>{m.instance_code}</strong> <Tag tone="blue">{statusName(m.status,l)}</Tag>
          <p>{m.legal_name} · {m.provider==="stripe"?"Stripe":"PayPal"} · {m.environment==="live"?l("正式","Live"):l("沙盒","Sandbox")} · {m.supported_currencies.join(" / ")} · {m.settlement_account_masked}</p>
          {m.is_primary_for_new_orders&&<p>{l("新订单默认账户","Default account for new orders")}</p>}
          <Link href="/admin/integrations/payments">{l("管理通道和切换条件","Manage payment settings and routing")} →</Link>
        </div>
      </div>)}
      {active?<details key={refresh} className={styles.drawer}><summary>{l("登记暂停中的收款账户","Register a paused merchant account")}</summary>
        <Form label={l("保存为暂停状态","Save paused")} idempotent run={(f,key)=>save("merchant-instances",{
          instance_code:text(f,"instance_code"),legal_entity_id:text(f,"legal_entity_id"),provider:text(f,"provider"),environment:text(f,"environment"),
          external_account_id:text(f,"external_account_id"),settlement_account_masked:text(f,"settlement_account_masked"),
          supported_currencies:f.getAll("currencies"),status:"paused",is_primary_for_new_orders:false,
        },key)}>
          <label>{l("经营主体","Operator")}<select name="legal_entity_id" defaultValue={active.id}>{entities.filter(e=>e.status==="active").map(e=><option key={e.id} value={e.id}>{e.public_trade_name} · {e.entity_code}</option>)}</select></label>
          <div className={styles.pair}><label>{l("渠道","Provider")}<select name="provider"><option value="stripe">Stripe</option><option value="paypal_manual">{l("PayPal 人工收款","PayPal manual")}</option></select></label>
            <label>{l("使用环境","Environment")}<select name="environment"><option value="sandbox">{l("沙盒","Sandbox")}</option><option value="live">{l("正式（仅登记）","Live (registration only)")}</option></select></label></div>
          <label>{l("商户简称代码","Merchant code")}<input name="instance_code" minLength={2} maxLength={60} required/></label>
          <label>{l("平台商户编号（不可填密钥）","Provider account ID (never a key)")}<input name="external_account_id" minLength={2} maxLength={160} required/></label>
          <label>{l("已掩码的结算账户尾号","Masked settlement account ending")}<input name="settlement_account_masked" placeholder="•••• 1234" pattern="[^0-9]+[0-9]{2,4}" required/></label>
          <label>{l("支持币种","Currencies")}<select multiple name="currencies" defaultValue={["USD"]} required><option>USD</option><option>CNY</option></select></label>
        </Form>
      </details>:<button className="button" type="button" onClick={()=>setTab("business")}>{l("先设置默认经营主体","Set the default operator first")}</button>}
    </Panel>}
  </div>;
}
