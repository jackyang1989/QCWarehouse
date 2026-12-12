import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { Pool } from "pg";
import { inspectCandidate } from "./review-rendered-candidate";
import { reportPhoto } from "./report-photo";

type Client = {
  fetch(path:string,body?:unknown,method?:string,expected?:number):Promise<{body:any}>;
  fetchRaw(path:string,body?:unknown,method?:string,expected?:number):Promise<{buffer:Buffer}>;
};

type Source = {
  orderId:string; lineId:string; rootId:string; itemId:string; component:string;
  reportId:string; releaseId:string; values:Record<string,number>;
  members: {id:string;code:string}[];
  verifyWorkstation?:(view:{taskPath:string;detail:any;worker:Client;support:Client;foreignReviewer:Client})=>Promise<void>;
};

type People = {
  customer: Client; support: Client; operator: {client:Client; userId:string};
  reviewer: Client; manager:Client; authorizer:Client; foreignReviewer:Client;
};

type Result = {
  id:string; task_id:string; item_key:string; component:string;
  unit:string; method:string; typed_value:number;
};

// After the initial published fixture, all decisions, photos, readings and
// state transitions go through role-scoped routes. SQL only observes lineage.
export async function repeatGroupVisit(pool:Pool, people:People, source:Source) {
  const { customer, support, operator, reviewer, manager, authorizer, foreignReviewer }=people;
  const worker=operator.client;
  const {orderId,lineId,rootId,itemId,component,reportId,releaseId,values}=source;
  const snapshot=async()=>(await pool.query(
    `select f.id,f.facts,f.fact_hash,r.published_variants_manifest from report_publish_releases r
     join report_fact_versions f on f.id=r.fact_version_id and f.fact_hash=r.fact_hash
     where r.id=$1 and r.business_report_id=$2`, [releaseId,reportId])).rows[0];
  const before=await snapshot();
  const previous:Result[]=before.facts.inspection_results.filter((p:Result)=>p.component===component);
  assert.deepEqual(previous.map(p=>p.item_key).sort(),Object.keys(values).sort());
  const measurements=async()=>(await pool.query(
    "select * from inspection_results where id=any($1::uuid[]) or task_id=$2 order by id",
    [previous.map(p=>p.id),rootId])).rows;
  const immutable=await measurements();
  const reportPath="/me/business-reports/"+reportId;
  const customerReport=(await customer.fetch(reportPath)).body;
  assert.equal(customerReport.order_id,orderId);
  assert.equal(customerReport.business_report_id,reportId);
  const release=customerReport.review_release;
  assert.equal(release?.release_id,releaseId,"customer must see the selected preceding physical release");
  const sample=customerReport.review_items.find((row:{item_id:string})=>row.item_id===itemId);
  assert.equal(sample?.code,source.members.find(m=>m.id===itemId)?.code);
  assert.equal(sample?.can_request_reinspection,true);
  const request={
    order_id:customerReport.order_id,item_id:sample.item_id,report_id:customerReport.business_report_id,
    subject:"Recheck this sample",message:"Only this member appears to have an incorrect measurement.",
  };
  const customerPath="/me/support/cases";
  const scope={...request,taxonomy_code:"inspection_retest",report_review_intent:"reinspection_request",
    affected_release_id:release.release_id};
  if(before.facts.reinspection) {
    const earlier=before.facts.reinspection.source_release_id;
    assert(earlier && earlier!==releaseId);
    // A legacy link with no release is ambiguous; a superseded release is not an alternative.
    const tickets=async()=>(await pool.query("select id from tickets where order_id=$1 order by id",[orderId])).rows;
    const initialTickets=await tickets();
    for(const stale of [{...request,taxonomy_code:"inspection_retest"},{...scope,affected_release_id:earlier}]) {
      const rejected=await customer.fetch(customerPath,stale,"POST",409);
      assert.equal(rejected.body.error.code,"SUPPORT_CONTEXT_MISMATCH");
    }
    assert.deepEqual(await tickets(),initialTickets);
  }
  const mixed=await customer.fetch(customerPath,{...scope,taxonomy_code:"report_revision"},"POST",409);
  assert.equal(mixed.body.error.code,"SUPPORT_CONTEXT_MISMATCH");
  const ticket=(await customer.fetch(customerPath,scope,"POST",201)).body;
  const expected={release_code:release.release_code,fact_version:release.fact_version,intent:scope.report_review_intent};
  assert.deepEqual((await customer.fetch("/cases/"+ticket.id)).body.source.report_release,expected);
  const path="/staff/support/tickets/"+ticket.id;
  const staffView=(await support.fetch(path)).body;
  assert.deepEqual(staffView.source.report_release,expected);
  const eligible=staffView.eligible_reports;
  assert.equal(eligible.length,1);
  assert(eligible.some((r:any)=>r.id===reportId && r.affected_release_id===releaseId));
  const requested=(await support.fetch(path+"/collaborations",{
    collab_type:"reinspection_retest",business_report_id:reportId,affected_release_id:releaseId,
    correction_kind:"major_factual_error",severity:"major",responsibility:"platform_error",
    assigned_role:"reviewer",due_at:new Date(Date.now()+86400_000).toISOString(),
    title:"Verify the exact member on this release",instructions:"Correct only this sample with new measurements.",
  },"POST",201)).body;
  const caseId=requested.linked_entity_id;
  const progress=async()=>(await support.fetch(path)).body.collaborations.find((c:any)=>c.id===requested.id).reinspection;
  assert.equal((await progress()).stage,"approval_required");
  const correction="/staff/reports/corrections/"+caseId;
  const authorize=correction+"/reinspection/start";
  await foreignReviewer.fetch(authorize,{authorize:true},"POST",403);
  await worker.fetch(authorize,{authorize:true},"POST",403);
  const jobs=(await authorizer.fetch(authorize,{authorize:true})).body.reinspection.jobs;
  assert.equal(jobs.length,1);
  assert.deepEqual((await authorizer.fetch(authorize,{authorize:true})).body.reinspection.jobs,jobs);
  const jobId=jobs[0].id;
  assert.notEqual(jobId,rootId);
  const {rows:[record]}=await pool.query(
    `select rt.source_task_id,rt.points,rt.warehouse_item_id,d.id work_id,d.required_skill_code
       from report_reinspection_tasks rt join dispatch_work_items d on d.inspection_task_id=rt.task_id
       join inspection_tasks t on t.id=rt.task_id and t.assignment_id=rt.source_assignment_id
       join inspection_tasks src on src.id=rt.source_task_id and src.warehouse_id=t.warehouse_id
         and src.sampling_plan_version_id=t.sampling_plan_version_id and src.required_skill_code=d.required_skill_code
       where rt.task_id=$1`,[jobId]);
  assert.equal(record.source_task_id,rootId);
  assert.equal(record.warehouse_item_id,itemId);
  assert.deepEqual(record.points.map((r:Result)=>r.id).sort(),previous.map(p=>p.id).sort());

  const taskPath="/staff/inspection-tasks/"+jobId;
  const dispatch="/staff/dispatch/work-items/"+record.work_id;
  const assign={assignee_id:operator.userId,reason:"Repeat the agreed checks on this member only."};
  const skill=record.required_skill_code;
  assert.match(skill,/:(compare|reference_match)$/);
  const certification="/staff/inspector-skills";
  const grant={user_id:operator.userId,skill_code:skill,status:"active"};
  await reviewer.fetch(certification,{...grant,skill_code:"unlisted-category:compare"},"PUT",422);
  await reviewer.fetch(certification,{...grant,skill_code:skill.split(":")[0]+"_legacy"},"PUT");
  await reviewer.fetch(certification,{...grant,status:"suspended"},"PUT");
  await manager.fetch(dispatch+"/assign",assign,"POST",409);
  await reviewer.fetch(certification,{...grant,valid_until:new Date(Date.now()-3600_000).toISOString()},"PUT");
  await manager.fetch(dispatch+"/assign",assign,"POST",409);
  await reviewer.fetch(certification,grant,"PUT");
  const visible=(await worker.fetch("/staff/desk")).body.tasks.find((t:any)=>t.id===jobId);
  assert.equal(visible.can_claim,true);
  assert.equal(visible.reinspection.case_id,caseId);
  await manager.fetch(dispatch+"/assign",assign);
  const lease=(await worker.fetch(dispatch+"/leases",{duration_minutes:120},"POST",201)).body.lease;
  assert.equal(lease.holder_user_id,operator.userId);
  const detail=(await worker.fetch(taskPath)).body;
  await source.verifyWorkstation?.({taskPath,detail,worker,support,foreignReviewer});
  assert.deepEqual(detail.reinspection.points.map((p:any)=>[p.key,p.value]).sort(),
    previous.map(p=>[p.item_key,p.typed_value]).sort());
  const started=(await worker.fetch(taskPath+"/start",{revision:detail.revision})).body;
  const rows=[];
  const originals=[];
  for(const p of previous) {
    const card=await reportPhoto(jobId.slice(0,6)+" "+p.item_key+" "+values[p.item_key]);
    const input={kind:"shot",mime:"image/jpeg",size_bytes:card.bytes.length,sha256:card.digest,
      task_id:jobId,component,point_code:p.item_key};
    const other=before.facts.inspection_results.find((r:Result)=>r.component!==component);
    await worker.fetch("/media/upload-url",{...input,component:other.component},"POST",422);
    const uploaded=(await worker.fetch("/media/upload-url",input,"POST",201)).body;
    const put=new URL(uploaded.upload_url);
    await worker.fetchRaw(put.pathname.replace(/^\/api\/v1/,"")+put.search,card.bytes,"PUT");
    const resource="/media/"+uploaded.media_id;
    const media=(await worker.fetch(resource+"/complete",{})).body;
    assert.equal(media.status,"ready");
    await foreignReviewer.fetch(resource+"/url",undefined,"GET",404);
    const read=new URL((await reviewer.fetch(resource+"/url")).body.url);
    assert.deepEqual((await reviewer.fetchRaw(resource+read.search)).buffer,card.bytes);
    originals.push(card.digest);
    rows.push({item_key:p.item_key,method:p.method,unit:p.unit,component,attempt:1,status:"RECORDED",
      typed_value:values[p.item_key],is_final:true,evidence_ids:[uploaded.media_id]});
  }
  const draft={revision:started.revision,client_seq:1,results:rows};
  const saved=(await worker.fetch(taskPath+"/autosave",draft)).body;
  await worker.fetch(taskPath+"/submit",{revision:saved.task.revision});
  const prepared=(await worker.fetch("/staff/reports/business/one-click-submit",{
    order_line_id:lineId,report_kind:before.facts.report_kind,force_refreeze:true,reinspection_case_id:caseId,
    notes:"Supersede only the remeasured sample on this report.",
  },"POST",201)).body;
  assert.equal(prepared.business_report.id,reportId);
  const revised=prepared.fact_version.facts;
  assert.notEqual(prepared.fact_version.fact_hash,before.fact_hash);
  assert.equal(revised.reinspection.source_release_id,releaseId);
  assert.equal(revised.reinspection.source_fact_id,before.id);
  assert.equal(revised.inspection_results.length,before.facts.inspection_results.length);
  const siblings=(facts:any)=>facts.inspection_results.filter((r:Result)=>r.component!==component);
  assert.deepEqual(siblings(revised),siblings(before.facts));
  for (const p of previous) {
    const now=revised.inspection_results.find((r:Result)=>r.component===component && r.item_key===p.item_key);
    assert.deepEqual([now.source_task_id,now.previous_task_id,now.source_result_id,now.task_id,now.typed_value],
      [rootId,p.task_id,p.id,jobId,values[p.item_key]]);
  }
  for (const digest of originals)
    assert(revised.evidence_index.some((e:any)=>e.task_id===jobId && e.original_sha256===digest));
  for(const render of prepared.render_jobs)
    await worker.fetch("/staff/reports/render-jobs/"+render.job.id+"/execute",{});
  const report="/staff/reports/business/"+reportId;
  const latest=(await reviewer.fetch(report)).body;
  const qaDetail=(await reviewer.fetch(report+"/qa-workbench")).body;
  const code=revised.tasks.find((t:any)=>t.id===jobId).item_code;
  for(const diff of [qaDetail.revision_diff,qaDetail.published_baseline_diff]) {
    assert.equal(diff.measurement_and_fact_diffs.length,previous.length);
    for (const p of previous) {
      const d=diff.measurement_and_fact_diffs.find((row:any)=>row.item_key===p.item_key);
      assert.deepEqual([d.change,d.item_code,d.before_value,d.after_value,d.before_unit,d.after_unit],
        ["modified",code,p.typed_value,values[p.item_key],p.unit,p.unit]);
    }
  }
  const variants=latest.variants.filter((v:any)=>v.fact_version_id===prepared.fact_version.id);
  assert(variants.length>=2);
  const qa=(id:string)=>"/staff/reports/variants/"+id+"/qa-review";
  await authorizer.fetch(qa(variants[0].id),{...await inspectCandidate(authorizer,variants[0].id),decision:"approve"},"POST",403);
  // Three comparison members (or five matching members) share one root
  // and checkpoint. This amendment retests C, not B. A flag on issued B
  // must carry B's exact original value without reopening either task.
  if (!before.facts.reinspection) {
    const selected=source.members[1]!;
    const sibling=source.members[0]!;
    const reading=(m:typeof selected)=>revised.inspection_results.find((r:Result)=>
      r.item_key==="chest_width" && [m.id,m.code].includes(r.component));
    const second=reading(selected);
    assert.equal(second.task_id,rootId);
    for(const m of source.members) {
      const match=qaDetail.group_point_members.filter((p:any)=>p.result_id===reading(m).id);
      assert.deepEqual(match,[{result_id:reading(m).id,item_code:m.code}]);
    }
    const chosen=variants[0].id;
    await inspectCandidate(reviewer,chosen);
    const flag=(identity:Record<string,string>,status:number)=>reviewer.fetch("/staff/reports/variants/"+chosen+"/qa-return",{
      reason:"Confirm this exact member against its original record.",items:[{
        target_type:"measurement_point",task_id:rootId,target_ref:"chest_width",
        issue_category:"DATA_PHOTO_MISMATCH",owner_role:"inspector",reason:"Verify sample B, not its neighbor.",...identity,
      }],
    },"POST",status);
    const taskStates=async()=>(await pool.query("select id,state,revision from inspection_tasks where id=any($1::uuid[]) order by id",
      [[rootId,jobId]])).rows;
    const states=await taskStates();
    assert.equal(states.find(t=>t.id===rootId).state,"QA_APPROVED");
    assert.equal(states.find(t=>t.id===jobId).state,"SUBMITTED");
    const oldCount=qaDetail.return_items.length;
    await flag({},409);
    await flag({item_code:selected.code},409);
    await flag({result_id:reading(sibling).id,item_code:selected.code},422);
    await flag({result_id:second.id,item_code:selected.code,task_id:jobId},422);
    await flag({result_id:previous.find(r=>r.item_key==="chest_width")!.id,item_code:selected.code},422);
    assert.equal((await reviewer.fetch(report+"/qa-workbench")).body.return_items.length,oldCount);
    const returned=(await flag({result_id:second.id,item_code:selected.code},201)).body;
    assert.deepEqual(returned.reopened_task_ids,[]);
    assert.deepEqual(await taskStates(),states);
    const [only]=returned.return_items;
    assert.equal(returned.return_items.length,1);
    assert.equal(only.task_id,rootId);
    assert.equal(only.item_code,selected.code);
    assert.deepEqual(only.before_snapshot.result,second);
    assert.equal(only.before_snapshot.warehouse_item_id,selected.id);
    assert.equal(only.before_snapshot.fact_version_id,prepared.fact_version.id);
    assert.equal(only.before_snapshot.review_case_id,caseId);
    assert.equal(only.before_snapshot.history_only,true);
    const resolution="/staff/reports/qa-returns/"+only.id;
    await worker.fetch(resolution+"/resolve",{resolution_note:"Verified sample B's unchanged issued reading against the original, not a remeasurement."});
    await reviewer.fetch(resolution+"/verify",{});
    assert.deepEqual(await taskStates(),states);
  }
  const candidates=[];
  for(const v of variants) {
    const candidate=await inspectCandidate(reviewer,v.id);
    await reviewer.fetch(qa(v.id),{...candidate,decision:"approve",note:"Verified current and superseded readings."});
    candidates.push({variant_id:v.id,sha256:candidate.candidate_sha256});
  }
  const amended=(await reviewer.fetch(report+"/publish-release",{
    release_kind:"amendment",notes:"Release revised matrix with previous report preserved.",
    expected_fact_version_id:prepared.fact_version.id,expected_candidates:candidates,
  })).body.release;
  assert.notEqual(amended.id,releaseId);
  assert.equal((await progress()).stage,"published");
  const done=(await reviewer.fetch(correction+"/complete-revision",{
    new_release_id:amended.id,resolution_note:"Confirmed against the actual sample; prior report retained.",
  })).body.case;
  assert.equal(done.status,"superseded");
  assert.equal(done.new_release_id,amended.id);
  assert.deepEqual(await snapshot(),before);
  assert.deepEqual(await measurements(),immutable);
  const digest=(bytes:Buffer)=>createHash("sha256").update(bytes).digest("hex");
  const html:Record<string,string>={};
  for (const row of amended.published_variants_manifest) {
    if (row.artifact_kind==="pdf") {
      const file=await customer.fetchRaw("/me/business-reports/"+reportId+"/file?locale="+row.locale+"&format=pdf&release_id="+amended.id);
      assert.equal(digest(file.buffer),row.sha256);
    } else if (row.artifact_kind==="online_document") {
      const file=await reviewer.fetchRaw("/staff/reports/render-artifacts/"+row.render_artifact_id+"/download");
      assert.equal(digest(file.buffer),row.sha256);
      html[row.locale]=file.buffer.toString("utf8");
    }
  }
  assert(html["en-US"] && html["zh-CN"]);
  return {releaseId:amended.id,jobId,before:before.facts,after:revised,html};
}
