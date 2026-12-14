"use client";

import Link from "next/link";
import { useEffect, useState } from "react";
import { useLocale } from "./locale-context";
import { ErrorBlock, Field, Form, ModalDrawer, Panel, RequestError, Select, Table, Tag, request, text, useLoad, useWorkspaceStamp, type Row } from "./ui";
import type { Locale } from "./admin-staff-desk";

const base = "/staff/admin/regions";
const useWords = (): Locale => {
  const { locale } = useLocale();
  return (zh, en) => locale === "zh-CN" ? zh : en;
};

export function RegionPicker({required = false, address = false, onSelect}: {
  required?: boolean; address?: boolean; onSelect?: (region: Row | undefined) => void;
}) {
  const l = useWords();
  const [search, setSearch] = useState("");
  const [term, setTerm] = useState("");
  const [selected, select] = useState<Row>();
  useEffect(() => {
    const delay = setTimeout(() => setTerm(search.trim()), 300);
    return () => clearTimeout(delay);
  }, [search]);
  const results = useLoad(term ? "/regions/search?q=" + encodeURIComponent(term) + (address ? "&market_scope=cn_mainland" : "") : null);
  const rows: Row[] = term === search.trim() ? results.data?.items ?? [] : [];
  const options = rows.filter(r => !address || ["county", "township"].includes(r.level) || r.is_terminal_official);
  const choose = (r?: Row) => { select(r); onSelect?.(r); };
  const title = address ? l("收发区域（区县或乡镇）", "Receiving area (county or township)") : l("查找有效行政区划", "Find an active region");
  return <div className="stack">
    <label>{title}
      <input type="search" autoComplete="off" maxLength={100} placeholder={l("中文名、拼音、别名或行政区划代码", "Name, pinyin, alias or official code")}
        value={search} onChange={e=>{setSearch(e.target.value); choose();}}
        onKeyDown={e=>{if(e.key==="Enter"){e.preventDefault();setTerm(search.trim());}}}/>
    </label>
    {results.error && term === search.trim() && <ErrorBlock error={results.error}/>}
    {(required || search.trim()) && <label>{l("核对上级路径后选择", "Confirm the full path")}
      <select name="region_id" value={selected?.id || ""} required={required || !!search.trim()}
        onChange={e=>choose(options.find(r=>r.id===e.target.value))}>
        <option value="">{l("请选择","Select a region")}</option>
        {options.map(r=><option key={r.id} value={r.id}>{r.path_zh} · {r.official_code}{r.matched_alias ? " · "+r.matched_alias : ""}</option>)}
      </select>
    </label>}
    {term && term === search.trim() && results.data && !options.length &&
      <small role="status">{l("未找到可选记录，请缩小范围或改用区县名称。", "No eligible match. Try a more precise county name.")}</small>}
    {selected && <div className="notice">
      <strong>{selected.path_zh}</strong><br/>{selected.name_en || selected.pinyin} · {selected.official_code}
      {selected.ambiguous_name && <p>{l("存在同名地区，请核对所在省市。","There are duplicate names. Verify the parent region.")}</p>}
      <input type="hidden" name="region_version_id" value={selected.version_id}/>
      {selected.ancestors.map((r:Row)=><input key={r.id} type="hidden" name={r.level+"_region_id"} value={r.id}/>)}
    </div>}
  </div>;
}

const aliases = [
  ["short_name","简称","Short name"], ["historical_name","历史名称","Former name"], ["pinyin","拼音","Pinyin"],
  ["english","英文名","English"], ["traditional_zh","繁体名称","Traditional Chinese"], ["logistics_park","物流园","Logistics park"],
];
type Save = (path: string, body: Row, key: string | undefined, message: string) => Promise<void>;

function RegionReference({save}: {save:Save}) {
  const l = useWords();
  const [id, set] = useState("");
  const [treeProvId, setTreeProvId] = useState("");
  const [treePrefId, setTreePrefId] = useState("");
  const [treeCountyId, setTreeCountyId] = useState("");
  const treeProvsLoad = useLoad("/regions/children?level=province&limit=100");
  const treeProvChildrenLoad = useLoad(treeProvId ? `/regions/children?parent_id=${treeProvId}&limit=200` : null);
  const treePrefChildrenLoad = useLoad(treePrefId ? `/regions/children?parent_id=${treePrefId}&limit=200` : null);
  const treeCountyChildrenLoad = useLoad(treeCountyId ? `/regions/children?parent_id=${treeCountyId}&limit=200` : null);
  const treeProvs: Row[] = treeProvsLoad.data?.items ?? [];
  const treeProvChildren: Row[] = treeProvChildrenLoad.data?.items ?? [];
  const treePrefs = treeProvChildren.filter((x) => x.level === "prefecture");
  const directProvCounties = treeProvChildren.filter((x) => x.level === "county");
  const treePrefChildren: Row[] = treePrefChildrenLoad.data?.items ?? [];
  const treeCounties = treePrefId ? treePrefChildren.filter((x) => x.level === "county") : directProvCounties;
  const directPrefTownships = treePrefId ? treePrefChildren.filter((x) => x.level === "township") : [];
  const treeTownships: Row[] = treeCountyId ? (treeCountyChildrenLoad.data?.items ?? []) : directPrefTownships;
  const {data,error,reload} = useLoad(id ? "/regions/" + id : null);
  const [edit, open] = useState<Row>();
  const trail = (r: Row) => <button key={r.id} className="button sm" type="button" onClick={()=>set(r.id)}>{r.name_zh} · {r.official_code}</button>;
  const close = () => {open(undefined); reload();};
  return <Panel title={l("区划四级级联浏览器与别名治理","4-Level Region Browser, Lookup & Aliases")} subtitle={l("按省、市、区县、乡镇四级联查或关键词检索当前生效版本；别名仅用于搜索匹配，不改变历史地址快照。","Browse province -> city -> county -> township hierarchy or search the active version. Aliases do not rewrite historical address snapshots.")}>
    <div className="grid cols4" style={{marginBottom:12}}>
      <label>{l("1. 省 / 直辖市 / 特别行政区","1. Province / Region")}
        <select value={treeProvId} onChange={e=>{const v=e.target.value; setTreeProvId(v); setTreePrefId(""); setTreeCountyId(""); if(v) set(v);}}>
          <option value="">{l("选择省级区划","Select province")} ({treeProvs.length})</option>
          {treeProvs.map(r=><option key={r.id} value={r.id}>{r.name_zh} · {r.official_code}</option>)}
        </select>
      </label>
      <label>{l("2. 地市 / 州 / 盟","2. Prefecture / City")}
        <select value={treePrefId} disabled={!treeProvId || treePrefs.length===0} onChange={e=>{const v=e.target.value; setTreePrefId(v); setTreeCountyId(""); if(v) set(v);}}>
          <option value="">{treePrefs.length===0 && treeProvId ? l("直辖/省直辖县级","Direct / Province-admin") : `${l("选择地市","Select city")} (${treePrefs.length})`}</option>
          {treePrefs.map(r=><option key={r.id} value={r.id}>{r.name_zh} · {r.official_code}</option>)}
        </select>
      </label>
      <label>{l("3. 区 / 县 / 县级市","3. County / District")}
        <select value={treeCountyId} disabled={!treeProvId || treeCounties.length===0} onChange={e=>{const v=e.target.value; setTreeCountyId(v); if(v) set(v);}}>
          <option value="">{treeCounties.length===0 && treePrefId ? l("地市直辖乡镇","City-direct townships") : `${l("选择区县","Select county")} (${treeCounties.length})`}</option>
          {treeCounties.map(r=><option key={r.id} value={r.id}>{r.name_zh} · {r.official_code}</option>)}
        </select>
      </label>
      <label>{l("4. 乡镇 / 街道","4. Township / Street")}
        <select value={treeTownships.some(r=>r.id===id)?id:""} disabled={treeTownships.length===0} onChange={e=>{if(e.target.value) set(e.target.value);}}>
          <option value="">{`${l("选择乡镇/街道","Select township/street")} (${treeTownships.length})`}</option>
          {treeTownships.map(r=><option key={r.id} value={r.id}>{r.name_zh} · {r.official_code}</option>)}
        </select>
      </label>
    </div>
    <RegionPicker onSelect={r=>set(r?.id || "")}/>
    {error && <ErrorBlock error={error}/>}
    {id && data && <>
      <div className="actions">{data.ancestors.map(trail)}</div>
      <div className="card-head"><div><h3>{data.region.name_zh} · {data.region.official_code}</h3>
        <p>{data.region.name_en || data.region.pinyin} · {l("引用地址快照","Linked address snapshots")} {data.references_summary.address_snapshot_count}</p>
      </div><button className="button sm" onClick={()=>open({})}>{l("新增别名","Add alias")}</button></div>
      {data.children.length>0 && <details><summary>{l("下级区划","Child regions")} · {data.children.length}</summary><div className="actions">{data.children.map(trail)}</div></details>}
      <Table headers={[l("别名","Alias"),l("类别","Kind"),l("来源依据","Source"),l("状态","State")]} rows={data.aliases.map((a:Row)=>{
        const type = aliases.find(([code])=>code===a.alias_kind);
        return [a.alias_text,type?l(type[1],type[2]):a.alias_kind,a.source_note || "—",a.status==="active" ?
          <button key="revoke" className="button sm" onClick={()=>open(a)}>{l("撤销","Revoke")}</button> : l("已撤销","Revoked")];
      })} empty={l("未配置别名","No aliases configured")}/>
      {data.change_mappings.length > 0 && <Table headers={[l("旧代码","Previous code"),l("新代码","New code"),l("变更","Change"),l("依据","Evidence")]}
        rows={data.change_mappings.map((r:Row)=>[r.from_official_code,r.to_official_code||"—",r.change_type,r.evidence_note||"—"])}/>}
      {edit && <ModalDrawer open title={data.region.name_zh+" · "+(edit.id?l("撤销别名","Revoke alias"):l("新增别名","New alias"))} onClose={()=>open(undefined)}>
        <Form idempotent label={edit.id?l("确认撤销","Confirm revocation"):l("保存别名","Save alias")} run={async(f,key)=>{
          await save("/aliases"+(edit.id?"/"+edit.id+"/revoke":""),edit.id?{}:{
            alias_text:text(f,"name"),alias_kind:text(f,"kind"),locale:text(f,"locale"),source_note:text(f,"source"),
            stable_region_key:data.region.stable_region_key,
          },key,l("已更新检索别名。","Alias updated."));
          close();
        }}>
          {edit.id ? <p>{l("停止使用此别名匹配新地址","Stop matching new addresses to this alias")}: {edit.alias_text}</p> :
            <><Field name="name" label={l("别名","Alias")}/><Select name="kind" label={l("类型","Type")} choices={aliases.map(([id,zh,en])=>({id,label:l(zh,en)}))}/>
              <Select name="locale" label={l("语言","Language")} value="zh-CN" choices={[{id:"zh-CN",label:l("中文","Chinese (zh-CN)")},{id:"en-US",label:"English"}]}/>
              <Field name="source" label={l("来源依据","Source or reference")}/></>}
        </Form>
      </ModalDrawer>}
    </>}
  </Panel>;
}

export function RegionAdministration({actor}: {actor:Row}) {
  const l = useWords(), stamp = useWorkspaceStamp();
  const versions = useLoad(base+"/versions"), overview = useLoad("/regions/overview");
  const [edit, open] = useState<Row>();
  const [result, notify] = useState("");
  const [reauth,setReauth] = useState(false);
  const [seedBusy, setSeedBusy] = useState(false);
  const [seedErr, setSeedErr] = useState("");
  const refresh = () => { versions.reload(); overview.reload(); };
  const save: Save = async (path, body, key, message) => {
    try {
      await request(base+path,"POST",body,key);
      notify(message); setReauth(false); refresh();
    } catch (error) {
      if (error instanceof RequestError && error.code==="REGION_REVIEW_STALE") {
        notify(""); refresh();
        open(current => current?.id && path==="/versions/"+current.id+"/publish" ? {...current,review_status:"stale"} : current);
        throw new Error(l("候选基准已过期或不完整，请以新编号重导。","The review basis changed or is incomplete. Reimport under a new code."));
      }
      if (error instanceof RequestError && (error.status===401 || error.code==="STAFF_REAUTH_REQUIRED")) setReauth(true);
      throw error;
    }
  };
  async function seedBundledNationalDataset() {
    setSeedBusy(true);
    setSeedErr("");
    notify("");
    try {
      const res = await request(base+"/seed-bundled","POST",{},crypto.randomUUID());
      setReauth(false);
      refresh();
      if (res?.skipped) {
        notify(l("内置全量四级行政区划库（mca-pcc-2026.10）已存在。", "Bundled 4-level national region dataset (mca-pcc-2026.10) is already loaded."));
      } else {
        const c = res?.counts ?? {};
        notify(
          l(
            `已导入国标四级区划（省级 ${c.provinces ?? 34} / 地市 ${c.prefectures ?? 333} / 区县 ${c.counties ?? 2873} / 乡镇 ${c.townships ?? 38930}），状态：${res?.status === "active" ? "已激活生效" : "待另一管理员复核激活"}。`,
            `Loaded 4-level national dataset (${c.provinces ?? 34} provinces, ${c.prefectures ?? 333} cities, ${c.counties ?? 2873} counties, ${c.townships ?? 38930} townships); status: ${res?.status === "active" ? "active" : "staged for independent review"}.`,
          ),
        );
      }
    } catch (error) {
      if (error instanceof RequestError && (error.status===401 || error.code==="STAFF_REAUTH_REQUIRED")) setReauth(true);
      setSeedErr(error instanceof Error ? error.message : l("导入内置四级区划库失败。","Failed to load bundled 4-level region dataset."));
    } finally {
      setSeedBusy(false);
    }
  }
  const state = (code:string)=> ({
    staged:l("待独立审核","Pending review"),active:l("已生效","Active"),superseded:l("已被替换","Superseded"),rolled_back:l("已回退","Rolled back"),
  } as Record<string,string>)[code] || code;
  const current = overview.data?.active_version;
  const needsImport = (r:Row) => r.status==="staged" && r.review_status!=="current";
  const staged:Row[] = versions.data?.versions?.filter((r:Row)=>r.status==="staged") || [];
  const blocked = staged.filter(needsImport).length;
  const error = versions.error || overview.error;
  const diff = (r:Row) => [
    [l("新增","Added"),r.diff_summary?.added],[l("删除","Removed"),r.diff_summary?.removed],
    [l("更名","Renamed"),r.diff_summary?.renamed],[l("上级调整","Reparented"),r.diff_summary?.reparented],
  ].filter(([,n])=>n!=null).map(([label,n])=>label+" "+n).join(" · ") || "—";
  const review = edit?.status==="staged";
  const authNote = <Link className="button sm" href="/staff/login?next=%2Fadmin%2Fsettings%2Fregions">{l("重新验证员工身份","Reauthenticate")}</Link>;
  return <>
    <div className="page-head row"><div><h1>{l("行政区划与地址版本","Regions and address versions")}</h1>
      <p>{l("导入、审核与切换分离。新地址按生效版本校验，已锁定快照保留原路径。","An independent reviewer activates datasets. Existing address snapshots keep their original path.")}</p></div>
      <div className="actions"><Link className="button" href="/admin/warehouses">{l("自营仓库","Warehouses")}</Link>
        {actor.roles.includes("super_admin") && current?.version_code !== "mca-pcc-2026.10" && (
          <button type="button" className="button" disabled={seedBusy} onClick={() => void seedBundledNationalDataset()}>
            {seedBusy ? l("正在导入 42,170 条区划…","Loading 42,170 regions…") : l("一键导入内置国标四级全量库","Load Bundled 4-Level National DB")}
          </button>
        )}
        <button className="button primary" onClick={()=>open({})}>{l("导入候选版本","Import candidate")}</button></div>
    </div>
    {result && <p role="status" className="notice success">{result}</p>}
    {seedErr && <ErrorBlock error={seedErr}/>}
    {reauth && authNote}
    {error ? <><ErrorBlock error={error}/><button className="button" onClick={refresh}>{l("重新读取","Retry")}</button></> :
      !versions.data || !overview.data ? <p role="status">{l("正在读取区划版本…","Loading versions…")}</p> : <>
        {!current ? <p className="notice warning">{l("尚无有效版本。请导入并由另一名管理员审核。","No active version. Import a candidate for another admin to review.")}</p> :
          <Panel title={current.version_code} badge={<Tag tone="green">{l("当前生效","In effect")}</Tag>}
            subtitle={[current.source_name,current.data_as_of,current.license].join(" · ")}>
            <div className="metric-strip">{[[l("省级","Provinces"),current.province_count],[l("地市","Prefectures"),current.prefecture_count],[l("区县","Counties"),current.county_count],[l("乡镇","Townships"),current.township_count]].map(([label,n])=>
              <div className="metric" key={label}><span>{label}</span><strong>{n ?? "—"}</strong></div>)}</div>
          </Panel>}
        <Panel title={l("版本审核与历史","Version reviews and history")} subtitle={l("待审核","Pending review")+" "+(staged.length-blocked)+" · "+l("需重导","Reimport required")+" "+blocked+" · "+l("含最近 50 条历史","Includes latest 50 historical records")}>
          <Table headers={[l("版本 · 发布日期","Version · dataset date"),l("来源 · 许可","Source · license"),l("变化与影响","Changes and impact"),l("状态","State"),l("操作","Action")]}
            rows={versions.data.versions.map((r:Row)=>[
              <div key="v" className="cell-stack"><strong>{r.version_code}</strong><small>{r.data_as_of}</small></div>,
              <div key="source" className="cell-stack"><strong>{r.source_name}</strong><small>{r.license}</small></div>,
              <div key="changes" className="cell-stack"><strong>{diff(r)}</strong><small>{l("基准版已有快照","Existing snapshots on base")} {r.impact_summary?.historical_snapshots_on_active ?? "—"}</small></div>,
              <Tag key="state">{needsImport(r)?l("需重导","Reimport required"):state(r.status)}</Tag>,
              <button className="button sm" key="action" onClick={()=>open(r)}>{r.status==="staged" && !needsImport(r)?l("复核","Review"):l("查看","Details")}</button>,
            ])} empty={l("尚未导入区划数据。","No imported datasets.")}/>
        </Panel>
        {current && <RegionReference key={current.id} save={save}/>}
      </>}
    {edit && <ModalDrawer open onClose={()=>open(undefined)} title={edit.version_code || l("导入区划候选版本","Import a region dataset")}>
      {reauth && authNote}
      {edit.id ? <>
        <p>{edit.source_name} · {edit.license} · {edit.data_as_of}</p>
        <p style={{overflowWrap:"anywhere"}}>{edit.source_url}<br/>SHA-256 · {edit.source_sha256}</p>
        <p>{l("导入","Imported")} · {edit.importer_name ?? "—"} · {stamp(edit.created_at)}</p>
        {edit.activated_at && <p>{l("最近生效操作","Last activated by")} · {edit.approver_name ?? "—"} · {stamp(edit.activated_at)}</p>}
        <p>{l("导入时对照版本","Compared at import against")} · {edit.impact_summary?.baseline
          ? edit.impact_summary.baseline.code ?? l("首次导入（无生效版本）","First import (no active version)")
          : l("未记录","Not recorded")}</p>
        <p>{diff(edit)}</p>
        <div className="notice">{l("原版本下历史地址快照数","Historical address snapshots on previous version")} {edit.impact_summary?.historical_snapshots_on_active ?? "—"}. {l("切换不改写历史记录。","Switching versions does not rewrite history.")}</div>
        {needsImport(edit) ? <>
          <p className="notice warning">{edit.review_status==="unknown"
            ? l("原候选未完整记录导入人或对照版本，不能直接发布。","The original importer or comparison basis was not recorded. This draft cannot be published.")
            : l("导入后生效版本已切换，原差异不再适用。","The active dataset changed after import. These differences are no longer current.")}
            {" "}{l("使用新版本编号重新导入原始文件，再交另一位管理员审核。","Reimport the source file under a new code for another administrator to review.")}</p>
          <button className="button primary" onClick={()=>open({})}>{l("重新导入","Reimport")}</button>
        </> : review && actor.id===edit.created_by ? <p className="notice warning">{l("你是导入人。须由另一名管理员核对来源与变化后发布。","Another administrator must review and publish your import.")}</p> :
          (review || ["superseded","rolled_back"].includes(edit.status)) && <Form idempotent label={review ? l("审核并发布","Approve and activate") : l("回退到此版本","Roll back to this version")} run={async(f,key)=>{
            await save("/versions/"+edit.id+(review?"/publish":"/rollback"),{reason:text(f,"reason")},key,edit.version_code+" · "+l("已生效","Activated")); open(undefined);
          }}>
            <label>{l("操作原因","Reason")}<textarea name="reason" minLength={4} maxLength={500} required/></label>
            <label className="check"><input type="checkbox" required/>{l("确认使用此版本校验后续地址","Validate all future addresses against this version")}</label>
          </Form>}
      </> : <DatasetImport save={save} close={()=>open(undefined)}/>}
    </ModalDrawer>}
  </>;
}

function DatasetImport({save,close}: {save:Save;close:()=>void}) {
  const l = useWords();
  return <Form idempotent label={l("校验并创建候选版本","Validate and stage")} run={async(f,key)=>{
    const file = f.get("dataset");
    if(!(file instanceof File) || !file.size) throw new Error(l("请选择非空区划文件。","Choose a non-empty dataset."));
    if(file.size > 24*1024*1024) throw new Error(l("文件超过 24 MiB，未导入。","File exceeds the 24 MiB limit; nothing imported."));
    const bytes = await file.arrayBuffer();
    let parsed;
    try { parsed = JSON.parse(new TextDecoder("utf-8",{fatal:true}).decode(bytes)); }
    catch { throw new Error(l("文件不是有效的 UTF-8 JSON。","Not valid UTF-8 JSON.")); }
    const regions = Array.isArray(parsed) ? parsed : parsed?.regions;
    if (!Array.isArray(regions) || !regions.length) throw new Error(l("缺少区划列表，尚未导入。","Missing regions; nothing imported."));
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256",bytes)), v=>v.toString(16).padStart(2,"0")).join("");
    const body = {version_code:text(f,"version"),source_name:text(f,"source"),source_url:text(f,"url"),license:text(f,"license"),
      data_as_of:text(f,"asof"),source_sha256:digest,regions,change_mappings:parsed.change_mappings ?? [],allow_mass_deletion:false};
    await save("/import",body,key,l("候选版本已创建，请由其他管理员审核。","Candidate staged for independent review.")); close();
  }}>
    <p className="notice">{l("仅接收已获许可的区划数据。选择完整数据文件，系统计算来源摘要，不执行自动发布或批量删除。","Use a licensed, complete dataset. Its checksum is calculated here; no automatic publication or mass deletion.")}</p>
    <Field name="version" label={l("版本编号","Version code")}/>
    <Field name="source" label={l("发布机构或数据源","Publisher or source")}/>
    <Field name="url" type="url" label={l("来源网址","Source URL")}/>
    <Field name="asof" type="date" label={l("数据日期","Dataset date")}/>
    <Field name="license" label={l("许可说明","License")}/>
    <label>{l("区划数据文件（JSON，限 24 MiB，含 regions 及可选 change_mappings）","Dataset JSON up to 24 MiB with regions and optional change_mappings")}<input type="file" name="dataset" accept=".json,application/json" required/></label>
  </Form>;
}
