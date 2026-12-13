import assert from "node:assert/strict";
import { test } from "node:test";
import {
  confirmedInspectionDraft, inspectionBindings, inspectionDraftReading, inspectionFocusTarget, sameInspectionTarget,
} from "../app/warehouse-inspection-focus";
import {
  advanceInspectionQueue, correctedInspectionHead, inspectionCommand, inspectionReadbackReady, readOfflineQueue,
  recheckOfflineWrite, reviewableInspectionHead, saveInspectionItem, stageInspectionCorrection,
  validInspectionAttempt, validInspectionReason, verifiedInspectionReplay, writeOfflineQueue,
  type OfflineQueueItem, type OfflineQueueStore,
} from "../app/warehouse-inspection-queue";
import { idempotent } from "../packages/core/common";
import { autosaveWorkbenchSchema } from "../packages/core/inspection-workbench";
import { legacySymmetricTolerance } from "../packages/core/inspection";
import type { DB } from "../packages/db";
import { evaluateBenchmarkMeasurement, parseMeasurementSelection } from "../packages/core/measurement-execution";

test("RP-04: legacy PDF shows only exact symmetric measurement tolerances without floating-point tails", () => {
  const label = (min: number, target: number, max: number, unit: string|null = "cm") =>
    legacySymmetricTolerance({ tolerance_min:min, target, tolerance_max:max, unit });
  assert.equal(label(52,52.1,52.2), " ±0.1 cm");
  assert.equal(label(53.7,53.9,54.1), " ±0.2 cm");
  assert.equal(label(52,52.5,53), " ±0.5 cm");
  assert.equal(label(0.000001,0.000002,0.000003,"mm"), " ±0.000001 mm");
  assert.equal(label(52,52.1,52.2000001), "");
  assert.equal(label(52,52.1,52.3), "");
  assert.equal(label(52,52,52), "");
  assert.equal(label(52,52.5,53,null), "");
  assert.equal(legacySymmetricTolerance({ tolerance_min:52, target:52.5, unit:"cm" }), "");
});

test("T24: same-point readings require one verified member in the source group and comparable units", async () => {
  const { comparisonMetricSpreads, refreshGroupMeasurements } = await import("../packages/core/report-reinspection-groups");
  const members = ["a","b","c","d"].map((item_id,i) => ({
    item_id, item_code:"UNIT-" + item_id.toUpperCase(), group_id: i < 2 ? "g1" : "g2",
  }));
  const tasks = [{id:"t1",group_id:"g1"},{id:"t2",group_id:"g2"},
    {id:"t3",item_code:"UNIT-B",warehouse_item_id:"b"},
    {id:"recheck",item_code:"UNIT-B",warehouse_item_id:"b",reinspection:true}];
  const scoped = {
    tasks:tasks.map(t=>({...t,compiled_modules:["M02"]})),group_ids:["g1","g2"],
    points:[{point_id:"width",method_en:"tape",unit:"cm"}],
  };
  const row = (component:string, typed_value:number, unit:string|null, task_id="t1") => ({
    id:component, task_id, component, item_key:"width", status:"RECORDED", typed_value, unit, method:"tape",
  });
  const a = row("a",21.5,"inch"), b = row("UNIT-B",40.1,"cm");
  const matrix = (...rows:ReturnType<typeof row>[]) => comparisonMetricSpreads(
    rows,members,4,new Set(["width"]),new Map([["t3","UNIT-B"]]),scoped,
  );
  const complete = matrix(a,b,row("c",42,"cm","t2"),row("d",43,"cm","t2"));
  assert.equal(complete.length,2);
  assert.deepEqual(complete.map(m=>[m.group_id,m.display_diff]),[["g1","5.7126 inch"],["g2","1 cm"]]);
  assert.deepEqual(complete[0].values_by_member,{"UNIT-A":21.5,"UNIT-B":15.7874});
  assert.deepEqual(complete[1].values_by_member,{"UNIT-C":42,"UNIT-D":43});
  for (const [rows,count] of [
    [[a,b,row("unknown",911,"cm")],2],
    [[a,row("UNIT-A",40,"cm")],0],
    [[a,row("b",40,null)],1],
    [[a,row("b",40,"kg")],1],
    [[row("a",40,"kg"),row("b",41,"kg")],0],
    [[row("a",40,"??"),row("b",41,"??")],0],
    [[a,row("b",40,9 as unknown as string)],1],
    [[a,{...b,method:"different tape method"}],1],
    [[a,row("d",43,"cm")],1],
    [[row("main",21.5,"inch"),row("main",40.1,"cm","t3")],1],
  ] as const) {
    const [m] = matrix(...rows);
    assert.equal(m.sample_count_recorded,count);
    assert.equal(m.max_minus_min,null);
    assert.equal(m.display_diff,"—");
    assert(m.unverified_count && m.unverified_count > 0);
  }
  const revised = {...b, task_id:"recheck", source_task_id:"t1", source_result_id:"previous",typed_value:50.8};
  const facts = { tasks,report_kind:"sample_comparison",inspection_results:[a,revised,row("c",42,"cm","t2"),row("d",43,"cm","t2")],
    comparison:{members,group_ids:scoped.group_ids,expected_member_count:4,metric_spreads:complete,side_by_side_evidence:[]} };
  refreshGroupMeasurements(facts,new Set(["previous"]));
  assert.deepEqual(facts.comparison.metric_spreads.map(m=>m.display_diff),["1.5 inch","1 cm"]);
  assert.deepEqual(facts.comparison.metric_spreads[1], complete[1]);
  assert.deepEqual(complete.map(m=>m.display_diff),["5.7126 inch","1 cm"]);
});

test("RP-04: bilingual diagram readings follow frozen item and point identities across pages and reinspection", async () => {
  const { SEED_MEASUREMENT_TEMPLATES } = await import("../packages/core/measurement-seed");
  const { getDefaultReportTemplateSpecs } = await import("../packages/core/report-templates");
  const { sha256Canonical } = await import("../packages/core/report-facts");
  const { buildCanonicalRenderDocument, prepareReportIllustrations, renderReportHtml, renderReportPdf } =
    await import("../packages/core/report-renderer");
  const { inspectPdf } = await import("./_helpers/pdf-inspection");
  const tee = SEED_MEASUREMENT_TEMPLATES.find(t => t.code === "short_sleeve_top")!;
  const [length, chest] = tee.points;
  const measurement_diagrams = [{ view: tee.views[0], points: [length, chest] }];
  const { comparisonMetricSpreads } = await import("../packages/core/report-reinspection-groups");
  const m02 = { compiled_modules:["M02"],measurement_scope:{point_ids:[length.point_id,chest.point_id]} };
  const tasks = Array.from({ length: 100 }, (_, i) => ({ ...m02,id:"task-" + i,item_code:"ITEM-" + (100 + i) }));
  const readings = tasks.map((t, i) => ({
    id:"r-" + i, task_id:t.id, item_key:chest.point_id, method:chest.method_en, point_label_en:chest.name_en, point_label_zh:chest.name_zh,
    status:"RECORDED", component:"measurement",
    unit:i === 0 ? "inch" : "cm", typed_value:i === 0 ? "21.50" : 40 + i / 10,
    tolerance:i <= 1 ? { customer_supplied:true, within_customer_tolerance:i === 0, target:54, plus:1, minus:1,
      unit:"cm", deviation:i === 0 ? 0.61 : -13.9 } : null,
  }));
  const cases = [
    { ...readings[0], item_key:length.point_id, status:"NOT_TESTED", typed_value:null, tolerance:null },
    { ...readings[1], item_key:length.point_id, status:"NOT_APPLICABLE", typed_value:null, tolerance:null },
    { ...readings[2], item_key:length.point_id, typed_value:null },
    { ...readings[3], item_key:length.point_id, typed_value:0 },
  ].map(row => ({...row, id:"length-"+row.id, method:length.method_en, point_label_en:length.name_en, point_label_zh:length.name_zh}));
  const facts = {
    report_kind:"product_inspection", business_report_code:"RP04-DIAGRAM-TEST", tasks, measurement_diagrams,
    scope:{order_public_no:"TEST-ONLY",category_slug:"apparel",offer_sku_code:"M02"},
    sampling_disclosure:{declared_qty:100, arrived_physical_qty:100, selected_for_inspection_qty:100},
    inspection_results:[...cases, ...readings.slice().reverse()],
  };
  const render = async (input: Record<string, unknown>, locale: "zh-CN" | "en-US", kind:string,fixture=kind) => {
    const template = { ...getDefaultReportTemplateSpecs().find(t => t.template_kind === kind)!,
      version_id:"diagram-template", version_no:1, semantic_version:"diagram-test", config_hash:sha256Canonical(kind) };
    const { document, source_document_hash } = buildCanonicalRenderDocument({
      template, locale, facts:input, factVersionId:"test-frozen", factVersion:1, factHash:sha256Canonical(input),
    });
    await assert.rejects(prepareReportIllustrations(document, { ...input, inspection_results:[] }),
      {code:"REPORT_QA_DRIFT_DETECTED"});
    const images = await prepareReportIllustrations(document, input);
    assert.throws(()=>renderReportHtml(document,sha256Canonical("different"),images),{code:"REPORT_QA_DRIFT_DETECTED"});
    const { html } = renderReportHtml(document, source_document_hash, images);
    const { bytes } = await renderReportPdf(document, source_document_hash, images);
    assert.equal(source_document_hash, sha256Canonical(document));
    assert(html.includes(source_document_hash));
    assert(html.includes("data:image/png;base64,"));
    const legend = html.split('<figure class="measurement-diagram">')[1]?.split("<figcaption>")[1]?.split("</figcaption>")[0];
    assert(legend, "The actual measurement figure must include its own per-item legend.");
    const pages: string[] = JSON.parse(await inspectPdf(bytes, `
import sys, json, pypdfium2 as pdfium
doc = pdfium.PdfDocument(sys.stdin.buffer.read())
texts = []
for page in doc:
    bmp = page.render(scale=1, grayscale=True)
    assert min(bytes(bmp.buffer)) < 120
    chars = page.get_textpage()
    texts.append(chars.get_text_bounded())
    for i in range(chars.count_chars()):
        if chars.get_text_range(i, 1).strip():
            x0,y0,x1,y1 = chars.get_charbox(i)
            assert x0 >= 0 and y0 >= 0 and x1 <= page.get_width() and y1 <= page.get_height()
print(json.dumps(texts))
`));
    if (process.env.QCW_CAPTURE_REPORT_FIXTURES === "1") {
      const { mkdirSync, writeFileSync } = await import("node:fs");
      mkdirSync(".next/qc-report-review/verified", {recursive:true});
      const stem = ".next/qc-report-review/verified/diagram-" + fixture + "-" + locale;
      writeFileSync(stem+".pdf", bytes);
      writeFileSync(stem+".html", html);
    }
    const body = html.split(/<body[^>]*>/)[1].replace(/<[^>]*>/g," ").replace(/\s+/g,"");
    const pdf = pages.join("").replace(/\s+/g,"");
    return { legend, pages:pages.map(p=>p.replace(/\s+/g, "")),outputs:[body,pdf] };
  };

  for (const locale of ["zh-CN", "en-US"] as const) {
    const zh = locale === "zh-CN";
    const { legend, pages, outputs } = await render(facts, locale, "product_inspection");
    const title = zh ? tee.views[0].label_zh : tee.views[0].label_en;
    const illustratedPages = pages.filter(p=>p.includes(title.replace(/\s+/g,"")));
    assert(illustratedPages.length >= 2);
    for (const row of [
      ["ITEM-100", "21.50 inch", zh ? "公差内" : "Within tolerance"],
      ["ITEM-101", "40.1 cm", zh ? "超出公差" : "Outside tolerance"],
      ["ITEM-199", "49.9 cm", zh ? "仅记录" : "Recorded only"],
      ["ITEM-100", zh ? "未检测" : "Not tested"],
      ["ITEM-101", zh ? "不适用" : "Not applicable"],
      ["ITEM-102", zh ? "缺少读数" : "Reading missing"],
      ["ITEM-103", "0 cm", zh ? "仅记录" : "Recorded only"],
    ]) {
      const line = row.join(" · ");
      assert(legend.includes(line), line);
      assert(illustratedPages.some(p => p.includes(line.replace(/\s+/g,""))), line);
    }
    assert.equal(legend.match(/ITEM-\d{3}/g)?.length, 104);
    for (const text of outputs) {
      assert.equal(text.split(zh ? "缺少读数":"Readingmissing").length,3);
      assert(text.includes("50.0%(1/2)"));
    }
    const groups = ["g","h"];
    const members = ["a","b","c","d"].map((item_id,i)=>({
      item_id,item_code:"UNIT-"+item_id.toUpperCase(),group_id:groups[Math.floor(i/2)],
      supplier_alias:"Supplier "+(i+1),product_name:"Tee",sku_code:"TEE-"+(i+1),color_label:"Navy",size_label:"M",
    }));
    const groupTasks = [{...m02,id:"group",group_id:"g"},{...m02,id:"group-2",group_id:"h"},
      {id:"recheck",item_code:"UNIT-B",warehouse_item_id:"b",reinspection:true,compiled_modules:["M02"]}];
    const groupResults = [
      { ...readings[0],task_id:"group",component:"a" },
      { ...readings[1],task_id:"recheck",component:"UNIT-B",source_task_id:"group",attempt:2 },
      { ...readings[2],task_id:"group-2",component:"c",typed_value:42 },
      { ...readings[3],task_id:"group-2",component:"d",typed_value:43 },
    ];
    const spreads = comparisonMetricSpreads(groupResults,members,4,new Set([chest.point_id]),new Map(),
      {tasks:groupTasks,group_ids:groups});
    const group = {
      ...facts, report_kind:"sample_comparison",
      sampling_disclosure:{declared_qty:4, arrived_physical_qty:4, selected_for_inspection_qty:4},
      tasks:groupTasks,inspection_results:groupResults,
      comparison:{members,group_ids:groups,expected_member_count:4,metric_spreads:spreads},
    };
    const opposed = await render(group,locale,"sample_comparison");
    assert(opposed.legend.includes("UNIT-A · 21.50 inch"));
    assert(opposed.legend.includes("UNIT-B · 40.1 cm"));
    assert(!opposed.legend.includes("911"));
    assert(opposed.pages.some(p=>p.includes("UNIT-B·40.1cm")));
    for (const text of opposed.outputs) for (const value of ["UNIT-A:21.5","UNIT-B:15.7874","5.7126inch","UNIT-C:42","UNIT-D:43","1cm"]) {
      assert(text.includes(value),value);
    }
    const unbound = { ...group, inspection_results:[...groupResults,
      {...readings[0],task_id:"group",component:"d",typed_value:911},
      {...readings[0],task_id:"group",component:"unknown",typed_value:917},
      {...readings[0],task_id:"other",component:"a",typed_value:924}],
      tasks:[...groupTasks,{id:"other",group_id:"g",compiled_modules:["M05"]}],
      comparison:{...group.comparison,members:[...members,{item_id:"a",item_code:"UNIT-X",group_id:"g"}]} };
    const ambiguous = await render(unbound,locale,"reinspection_revision");
    assert(!ambiguous.legend.includes("UNIT-A") && !ambiguous.legend.includes("UNIT-X"));
    assert(ambiguous.legend.includes(zh ? "实物待核实" : "Item unverified"));
    const rejected = await render(unbound,locale,"sample_comparison","comparison_unverified");
    for (const text of [...ambiguous.outputs,...rejected.outputs]) {
      assert(!/911inch|917inch|924inch|21\.50inch|5\.7126inch|\+0\.61/.test(text));
      assert(text.includes(zh ? "实物待核实" : "Itemunverified"));
      assert(text.includes(zh ? "未计入" : "Excludedfromthetolerancerate"));
    }
    for (const text of rejected.outputs) {
      assert(!text.includes("UNIT-X") && !text.includes("UNIT-A"));
      assert(text.includes(zh ? "身份待核实的记录：2条":"Unverifiedidentityrecords:2."));
      assert(text.includes(zh ? "样品码供应商品名SKU颜色尺码":"SampleSupplierProductSKUColorSize"));
      assert(text.includes("0.0%(0/1)") && text.includes("1/2") && text.includes("2/2"));
      assert(text.includes("UNIT-B:15.7874") && text.includes("UNIT-C:42") && text.includes("UNIT-D:43"));
    }
    const supplement = await render({ ...facts, tasks:[tasks[0]],
      sampling_disclosure:{declared_qty:1, arrived_physical_qty:1, selected_for_inspection_qty:1},
      inspection_results:[{...readings[0], unit:null}, cases[0]] }, locale, "measurement_supplement");
    assert(supplement.legend.includes(zh ? "单位待核实" : "Unit unverified"));
    assert(!supplement.legend.includes(zh ? "公差内" : "Within tolerance"));
    for (const text of supplement.outputs) {
      assert(!text.includes("100.0%") && !text.includes("+0.61"));
      assert(text.includes(zh ? "未计入" : "Excludedfromthetolerancerate"));
    }
    const golden = await render({ ...group, report_kind:"golden_sample_matching", comparison:undefined,
      sampling_disclosure:{declared_qty:2, arrived_physical_qty:2, selected_for_inspection_qty:2},
      inspection_results:[{ ...readings[1], task_id:"group", component:"uuid", item_code:"UNIT-SIGNED" },
        { ...readings[0], task_id:"group", component:"historical-id", typed_value:812 }] },locale,"golden_sample_matching");
    assert(golden.legend.includes("UNIT-SIGNED · 40.1 cm"));
    assert(!golden.legend.includes("812") && !golden.legend.includes("historical-id"));
    assert(golden.pages.some(p=>p.includes("UNIT-SIGNED·40.1cm")));
    for (const text of golden.outputs) {
      assert(!text.includes("812inch") && !text.includes("+0.61") && text.includes("0.0%(0/1)"));
      assert(text.includes(zh ? "未计入" : "Excludedfromthetolerancerate"));
    }

    const archived = {value:52,unit:"cm",method_en:chest.method_en,tolerance_plus:1,tolerance_minus:1};
    const benchmark = {id:"reference",benchmark_code:"GOLDEN-1",version:1,state:"sealed",seal_code:"SEAL-1",
      archived_measurement_spec_hash:sha256Canonical(archived),measurement_snapshot:{[chest.point_id]:archived}};
    const positive = {benchmark_code:benchmark.benchmark_code,metric_key:chest.point_id,
      ...evaluateBenchmarkMeasurement({baseline:archived,actual:52,actualUnit:"cm",actualMethod:chest.method_en}),display_delta:"0 cm"};
    const paired = async (changes:Record<string,unknown>[],suffix:string) => {
      const records = changes.map((_,i)=>({...readings[2],id:"match-"+i,task_id:"group",component:"named-"+i,
        item_code:"MEMBER-"+i,typed_value:"52.00"}));
      const comparisons=changes.map((change,i)=>({...positive,item_code:records[i].item_code,...change}));
      if (changes.length>1) comparisons.push({...comparisons.at(-1)!});
      return render({...facts,report_kind:"golden_sample_matching",tasks:[groupTasks[0]],
        sampling_disclosure:{declared_qty:records.length,arrived_physical_qty:records.length,selected_for_inspection_qty:records.length},
        inspection_results:records, golden_benchmark:{benchmarks:[benchmark],
          locked_benchmarks:[{...benchmark,benchmark_id:benchmark.id}],benchmark_deltas:comparisons},
      },locale,"golden_sample_matching","golden_"+suffix);
    };
    const good = await paired([{}],"reference");
    for (const text of good.outputs) {
      assert(text.includes(zh ? "在公差内" : "Withintolerance") && text.includes("52.00cm"));
      assert(text.includes(zh ? "基准公差内" : "Withinbenchmarktolerance"));
      assert(!text.includes(chest.point_id) && !text.includes("method_en"));
    }
    const staleOnly = await paired([{actual_value:959,delta:907,display_delta:"+907 cm"}],"stale_single");
    for (const text of staleOnly.outputs) {
      assert(text.includes("52.00cm") && !/959cm|907cm/.test(text));
      assert(!text.includes(zh ? "在公差内" : "Withintolerance") && text.includes(zh ? "待复核":"Reviewrequired"));
      assert(text.includes(zh ? "基准待核实":"Benchmarkunverified"));
    }
    const stale = await paired([
      {actual_value:959,delta:907,display_delta:"+907 cm"}, {baseline_value:878}, {delta:-928,display_delta:"-928 cm"},
      {display_delta:"+999 cm"},{tolerance_plus:900},{comparison_status:"outside_tolerance"}, {},
    ],"stale");
    for (const text of stale.outputs) {
      assert(text.includes("52.00cm") && !/959cm|907cm|878cm|928cm|999cm/.test(text));
      assert(!text.includes(zh ? "在公差内" : "Withintolerance") && !text.includes(zh ? "超出公差":"Outsidetolerance"));
      assert.equal(text.split(zh ? "待复核":"Reviewrequired").length-1,8);
    }
  }
});

test("QC-AUD-010: archived methods and asymmetric limits determine the signed deviation in the actual unit", () => {
  const baseline = { value: 520, unit: "mm", method: "Relaxed flat tape", tolerance_plus: 5, tolerance_minus: 10 };
  const evaluate = (actual: number) => evaluateBenchmarkMeasurement({
    baseline, actual, actualMethod: "relaxed   flat tape", actualUnit: "cm",
  });
  const reading = evaluate(52.5);
  assert.deepEqual([reading.original_baseline_value, reading.baseline_unit, reading.unit, reading.baseline_value,
    reading.tolerance_plus, reading.tolerance_minus, reading.delta], [520, "mm", "cm", 52, 0.5, 1, 0.5]);
  assert.equal(reading.comparison_status, "within_tolerance");
  assert.equal(evaluate(51).comparison_status, "within_tolerance");
  assert.equal(evaluate(50.9).comparison_status, "outside_tolerance");
  assert.equal(evaluate(52.6).comparison_status, "outside_tolerance");
  const converted = evaluateBenchmarkMeasurement({
    baseline: { value: 20, unit: "inch", method_en: "flat" }, actual: 50.8, actualUnit: "cm", actualMethod: "flat",
  });
  assert.equal(converted.delta, 0);
  assert.equal(converted.comparison_status, "comparable");
  assert.equal(converted.tolerance_minus, null);
});

test("QC-AUD-010: a legacy scalar, changing method, partial tolerance or incompatible unit cannot certify a match", () => {
  for (const baseline of [52, { value: 52, method: "flat" }, { value: 52, unit: "cm" },
    { value: 52, unit: "cm", method: "stretched" }, { value: 52, unit: "cm", method: "flat", tolerance_plus: 3 },
    { value: 52, unit: "cm", method: "flat", tolerance: { unit: "inch", plus: 2, minus: 2 } },
    { value: 52, unit: "cm", method: "flat", tolerance: -9 }, { value: 52, unit: "kg", method: "flat" },
  ]) {
    const v = evaluateBenchmarkMeasurement({ baseline, actual: 52, actualUnit: "cm", actualMethod: "flat" });
    assert.equal(v.comparison_status, "review_required");
    assert.equal(v.delta, null);
    assert.equal(v.baseline_value, null);
    assert.equal(v.original_baseline_value, 52);
  }
});

test("QC-AUD-011: disallow ambiguous selection, customer-supplied method, empty or duplicated point names", () => {
  const s = { mode: "specified", template_version_id: "44ad69b0-b546-49cc-adcb-87c29d4aede9", point_ids: ["hem", "size", "hood"] };
  assert.deepEqual(parseMeasurementSelection(s), s);
  for (const invalid of [null, { ...s, mode: "prefix" }, { ...s, point_ids: [] }, { ...s, point_ids: ["a1", "a1", "a3"] },
    { ...s, method_en: "custom" }, { ...s, template_version_id: undefined },
  ]) assert.throws(() => parseMeasurementSelection(invalid), { code: "MEASUREMENT_SCOPE_UNAVAILABLE" });
});

test("H08: navigation uses the exact sample and check, including distinct SVG IDs and reinspection keys", () => {
  const groups = ["main", "measurement", "sample-b"].map(id => ({
    member: { id }, checks: [{ key: "chest_width" }, { key: "sleeve_width" }],
  }));
  for (const [component, point_id] of [["main", "P01"], ["measurement", "chest_width"], ["sample-b", "P02"]]) {
    const point = { component, point_id, check_key: "chest_width" };
    assert.deepEqual(inspectionFocusTarget(true, point, groups),
      { pointId: point_id, rowKey: component + ":chest_width" });
  }
});

test("H08: a read-only, unavailable or ambiguous binding cannot redirect to a sibling reading", () => {
  const target = { point_id: "front", component: "sample-b", check_key: "width" };
  const sample = { member: { id: "sample-b" }, checks: [{ key: "width" }] };
  const other = { member: { id: "sample-a" }, checks: [{ key: "width" }] };
  assert.equal(inspectionFocusTarget(false, target, [sample, other]), null);
  assert.equal(inspectionFocusTarget(true, undefined, [sample]), null);
  assert.equal(inspectionFocusTarget(true, { ...target, component: "" }, [sample]), null);
  assert.equal(inspectionFocusTarget(true, { ...target, component: "sample-b:top" }, [
    { ...sample, checks: [{ key: "top:width" }] },
    { ...sample, member: { id: "sample-b:top" } },
  ]), null);
  for (const groups of [
    [other], [sample, sample],
    [other, { ...sample, checks: [{ key: "front" }] }],
    [other, { ...sample, checks: [{ key: "width" }, { key: "width" }] }],
    [other, { ...sample, member: { ...sample.member, is_reference: true } }],
    [other, { ...sample, checks: [{ key: "width", limit_en: "visual check" }] }],
  ]) assert.equal(inspectionFocusTarget(true, target, groups), null);
});

test("H08: reverse focus and camera selection match one task, component, check and diagram point", () => {
  const groups = ["main", "sample-b"].map(id => ({ member: { id }, checks: [{ key: "width" }, { key: "length" }] }));
  const a = { component: "main", check_key: "width", point_id: "P01" };
  const b = { ...a, component: "sample-b", point_id: "P02" };
  const points = [a, b];
  const bindings = inspectionBindings("task-1", true, points, groups);
  const first = bindings.get("main:width"), second = bindings.get("sample-b:width");
  assert.equal(first?.pointId, "P01");
  assert.equal(second?.pointId, "P02");
  assert.equal(sameInspectionTarget(first, second), false);
  assert.equal(sameInspectionTarget(first, inspectionBindings("task-1", true, [b, a], groups).get("main:width")), true);
  for (const replacement of [
    inspectionBindings("task-2", true, points, groups),
    inspectionBindings("task-1", false, points, groups),
    inspectionBindings("task-1", true, [{ ...a, point_id: "P03" }], groups),
    inspectionBindings("task-1", true, [a, { ...a, point_id: "P04" }], groups),
    inspectionBindings("task-1", true, [a, { ...b, point_id: "P01" }], groups),
    inspectionBindings("task-1", true, [a, a], groups),
  ]) assert.equal(sameInspectionTarget(first, replacement.get("main:width")), false);
  assert.equal(sameInspectionTarget(undefined, undefined), false);
});

test("H08: only a fresh server measurement confirms a draft, not an old value, receipt or cleared field", () => {
  const target = { taskId: "task-1", pointId: "P01", rowKey: "measurement:width", component: "measurement", checkKey: "width" };
  const draft = { value: "54.50", target, submitted: { attempt: 2, seq: 8 } };
  const saved = { point_id: "P01", component: "measurement", check_key: "width", status: "RECORDED",
    actual_value: 54.5, attempt: 2, result_id: "new" };
  assert.equal(confirmedInspectionDraft(draft, "task-1", "8", [saved]), true);
  assert.equal(confirmedInspectionDraft(draft, "task-1", 9, [saved]), true);
  assert.equal(confirmedInspectionDraft(draft, "task-2", 8, [saved]), false);
  assert.equal(confirmedInspectionDraft(draft, "task-1", 7, [saved]), false);
  assert.equal(confirmedInspectionDraft({ ...draft, submitted: undefined }, "task-1", 8, [saved]), false);
  assert.equal(confirmedInspectionDraft({ ...draft, value: "54.6" }, "task-1", 8, [saved]), false);
  for (const change of [
    { attempt: 1 }, { result_id: null }, { status: "PENDING" }, { actual_value: null },
    { component: "other" }, { point_id: "P02" }, { check_key: "length" },
  ]) assert.equal(confirmedInspectionDraft(draft, "task-1", 8, [{ ...saved, ...change }]), false);
  const zero = [{ ...saved, actual_value: 0 }];
  assert.equal(confirmedInspectionDraft({ ...draft, value: "0" }, "task-1", 8, zero), true);
  assert.equal(confirmedInspectionDraft({ ...draft, value: "" }, "task-1", 8, zero), false);
});

test("H08: preview only the bound edit, preserving typed precision, zero and a cleared draft", () => {
  const target = { taskId: "task", pointId: "P02", rowKey: "b:width", component: "b", checkKey: "width" };
  const draft = { target, value: "22.60" };
  assert.equal(inspectionDraftReading(target, draft, "cm"), "22.60 cm");
  assert.equal(inspectionDraftReading(target, { ...draft, value: "0" }, "cm"), "0 cm");
  assert.equal(inspectionDraftReading(target, { ...draft, value: "" }, "cm"), "—");
  assert.equal(inspectionDraftReading(target, undefined, "cm"), null);
  assert.equal(inspectionDraftReading(undefined, draft, "cm"), null);
  for (const mismatch of [{ taskId: "new" }, { pointId: "P03" }, { component: "a" }, { checkKey: "height" }]) {
    assert.equal(inspectionDraftReading({ ...target, ...mismatch }, draft, "cm"), null);
  }
});

function queueItem(client_seq: number, item_key: string): OfflineQueueItem {
  return { client_seq, revision: 4, created_at: "2026-12-13T00:00:00Z", results: [
    { component: "measurement", item_key, attempt: 2, method: "Flat tape", status: "RECORDED",
      typed_value: 54.5, unit: "cm", evidence_ids: ["new-photo"], details: { note_zh: "平铺" } },
  ] };
}

test("H09: unavailable, damaged, changed and non-persistent storage must not report a saved draft", async () => {
  const denied = () => { throw new Error("denied"); };
  const empty: OfflineQueueStore = { next_seq: 1, pending: [] };
  const entry = queueItem(1, "chest");
  const next = { next_seq: 2, pending: [entry] };
  let raw: string | null = null;
  const storage = { getItem: () => raw, setItem: (_: string, value: string) => { raw = value; } };
  assert.deepEqual(readOfflineQueue("task", () => storage), empty);
  assert.equal(readOfflineQueue("task", denied), null);
  for (const invalid of ["", "{", "{}", "null", JSON.stringify({ next_seq: 2, pending: [entry, entry] }),
    JSON.stringify({ next_seq: 1, pending: [entry] }), JSON.stringify({ next_seq: 2, pending: [{}] }),
    JSON.stringify({ next_seq: 3, pending: [entry, { ...entry, client_seq: 2 }] })]) {
    raw = invalid;
    assert.equal(readOfflineQueue("task", () => storage), null);
    assert.equal(writeOfflineQueue("task", empty, next, () => storage), false);
    assert.equal(raw, invalid);
  }
  raw = null;
  for (const fail of [denied, () => undefined]) {
    const status = await saveInspectionItem(empty, entry, async () => "unavailable",
      updated => writeOfflineQueue("task", empty, updated, () => ({ ...storage, setItem: fail })));
    assert.equal(status, "storage-failed");
    assert.deepEqual(entry.results[0].evidence_ids, ["new-photo"]);
  }
  assert.equal(writeOfflineQueue("task", empty, next, () => storage), true);
  assert.equal(writeOfflineQueue("task", empty, empty, () => storage), false);
  assert.deepEqual(readOfflineQueue("task", () => storage), next);
});

test("H09: a failed first upload keeps later saves behind it, even after transport recovers", async () => {
  let queue: OfflineQueueStore = { next_seq: 1, pending: [] };
  const sent: number[] = [];
  const persist = (next: OfflineQueueStore) => { queue = next; return true; };
  const original = queueItem(1, "chest");
  await saveInspectionItem(queue, original, async entry => { sent.push(entry.client_seq); return "unavailable"; }, persist);
  const online = async (entry: OfflineQueueItem) => { sent.push(entry.client_seq); return "accepted" as const; };
  await saveInspectionItem(queue, queueItem(2, "sleeve"), online, persist);
  assert.equal(await saveInspectionItem(queue, queueItem(3, "chest"), online, persist), "blocked");
  assert.equal(await saveInspectionItem(queue, queueItem(3, "length"), online, () => false), "storage-failed");
  assert.deepEqual(sent, [1]);
  assert.deepEqual(queue.pending.map(item => item.client_seq), [1, 2]);
  assert.deepEqual(queue.pending[0], original);
  const tail = advanceInspectionQueue(queue);
  assert.deepEqual(tail.pending.map(item => [item.client_seq, item.revision]), [[2, 5]]);
  assert.equal(queue.pending[1].revision, 4);
  assert.deepEqual(advanceInspectionQueue(tail), { next_seq: 3, pending: [] });
});

test("H09: a sequence replay alone cannot consume another actor's, round's or sample's evidence", async () => {
  const entry = queueItem(1, "chest");
  const row = { ...entry.results[0], id: "saved", recorded_by: "operator", current_round: true };
  const task = { id: "task", revision: 5, last_sync_client_seq: "1", results: [row] };
  assert.equal(verifiedInspectionReplay(entry, "task", "operator", task), true);
  for (const mismatch of [{ id: "sibling" }, { revision: 6 }, { last_sync_client_seq: "2" }, { results: [] }]) {
    assert.equal(verifiedInspectionReplay(entry, "task", "operator", { ...task, ...mismatch }), false);
  }
  for (const mismatch of [{ recorded_by: "other" }, { current_round: false }, { component: "sample-b" },
    { attempt: 1 }, { typed_value: 55 }, { evidence_ids: ["old-photo"] }, { details: { note_zh: "不同" } }]) {
    assert.equal(verifiedInspectionReplay(entry, "task", "operator", { ...task, results: [{ ...row, ...mismatch }] }), false);
  }
  assert.equal(await saveInspectionItem({ next_seq: 1, pending: [] }, entry, async () => "conflict",
    () => assert.fail("unverified receipt must not be treated as saved")), "conflict");
});

test("H09: a second edit waits until both the accepted sequence and revision are visible", () => {
  const accepted = { seq: 12, revision: 7 };
  assert.equal(inspectionReadbackReady(null, 0, 1), true);
  for (const [seq, rev] of [[11, 6], [11, 7], [12, 6], [undefined, 7], [12, undefined]]) {
    assert.equal(inspectionReadbackReady(accepted, seq, rev), false);
  }
  assert.equal(inspectionReadbackReady(accepted, "12", 7), true);
  assert.equal(inspectionReadbackReady(accepted, 13, 8), true);
});

test("H09: non-measurement exceptions require a reason and never a reading before enqueue", () => {
  for (const status of ["NOT_TESTED", "NOT_APPLICABLE", "BLOCKED"]) {
    for (const reason of ["", "  ", undefined, null, "a".repeat(1001)]) assert.equal(validInspectionReason(status, reason), false);
    assert.equal(validInspectionReason(status, "missing fixture", 0), false);
    assert.equal(validInspectionReason(status, "missing fixture"), true);
  }
  assert.equal(validInspectionReason("RECORDED", undefined, 12.5), true);
});

test("H09: a rejected draft can resume only at its current assigned sample, check and original attempt", () => {
  const entry = queueItem(5, "chest");
  const current = { sameTask: true, sameSample: true, writable: true, component: "measurement", checkKey: "chest",
    seq: "4", revision: 7, method: "Flat tape", unit: "cm", attempts: [{ attempt: 1 }] };
  assert.equal(reviewableInspectionHead(entry, current), true);
  for (const change of [
    { sameTask: false }, { sameSample: false }, { writable: false }, { component: "sibling" }, { checkKey: "sleeve" },
    { seq: 5 }, { seq: null }, { revision: 3 }, { method: "Stretch" }, { unit: "mm" }, { attempts: [] },
    { attempts: [{ attempt: 1 }, { attempt: 2 }] }, { attempts: [{ attempt: 2 }] },
  ]) assert.equal(reviewableInspectionHead(entry, { ...current, ...change }), false);
  assert.equal(reviewableInspectionHead({ ...entry, results: [...entry.results, ...entry.results] }, current), false);
});

test("H09: explicit correction retains the original queue, sequence, media and unsubmitted tail", () => {
  const original = queueItem(1, "chest"), next = queueItem(2, "sleeve");
  const queue = { next_seq: 3, pending: [original, next] };
  const snapshot = structuredClone(queue);
  const corrected = { ...original.results[0], typed_value: 53.6 };
  assert.equal(correctedInspectionHead(queue, original, 7, false, corrected), null);
  for (const change of [{ item_key: "sleeve" }, { component: "other" }, { method: "tension" }, { attempt: 3 },
    { evidence_ids: [] }, { evidence_ids: ["replacement"] }]) {
    assert.equal(correctedInspectionHead(queue, original, 7, true, { ...corrected, ...change }), null);
  }
  assert.equal(correctedInspectionHead(queue, next, 7, true, next.results[0]), null);
  assert.equal(correctedInspectionHead(queue, { ...original, revision: 6 }, 7, true, corrected), null);
  assert.deepEqual(correctedInspectionHead(queue, original, 7, true, corrected),
    { ...original, revision: 7, results: [corrected] });
  assert.deepEqual(queue, snapshot);
});

test("H09: a legacy rejected missing reason may be amended without changing its identity or clearing the original", () => {
  const original = queueItem(1, "chest");
  const row = original.results[0];
  row.status = "NOT_TESTED";
  delete row.typed_value;
  delete row.unit;
  const queue = { next_seq: 2, pending: [original] };
  assert.equal(correctedInspectionHead(queue, original, 4, true, row), null);
  const edited = { ...row, reason: "Measuring fixture unavailable" };
  assert.deepEqual(correctedInspectionHead(queue, original, 4, true, edited)?.results, [edited]);
  assert.equal(original.results[0].reason, undefined);
});

test("H09: enforce the server's 20-attempt cap before sending or queueing", async () => {
  for (const attempt of [0, 1, 2, 20, 21, 1.5]) {
    const entry = queueItem(7, "width");
    entry.results[0].attempt = attempt;
    delete entry.results[0].evidence_ids;
    assert.equal(validInspectionAttempt(attempt), autosaveWorkbenchSchema.safeParse(inspectionCommand(entry)).success);
    if (!validInspectionAttempt(attempt)) {
      assert.equal(await saveInspectionItem({ next_seq: 7, pending: [] }, entry,
        async () => assert.fail("no send"), () => assert.fail("no enqueue")), "attempt-limit");
    }
  }
});

function retainedWinner(attempt: 2 | 3) {
  const entry = queueItem(7, "chest");
  entry.request_id = crypto.randomUUID();
  const photo = crypto.randomUUID();
  const expected = { ...entry.results[0], attempt, is_final: true, typed_value: 54.5, evidence_ids: [photo] };
  entry.results = [expected];
  const submitted = { ...expected, id: "submitted", task_id: "task", is_final: false,
    recorded_by: "inspector", evidence_ids: [] as string[] };
  const winner = { ...submitted, id: "winner", attempt: 1, typed_value: 54.6, is_final: true, evidence_ids: [photo] };
  const middle = { ...submitted, id: "middle", attempt: 2, typed_value: 56 };
  const receipt = { ok: true, idempotent: false, last_sync_client_seq: 7, workbench_autosave_at: "2026-12-13T00:07:00Z",
    task: { id: "task", revision: 5, template_version_id: "v1" } };
  const task = { ...receipt.task, workbench_autosave_at: receipt.workbench_autosave_at, last_sync_client_seq: "7",
    assignee_id: "inspector", state: "IN_PROGRESS", can_resume: true,
    results: attempt === 2 ? [winner, submitted] : [winner, middle, submitted] };
  return { entry, photo, winner, submitted, receipt, task };
}

test("H09: retained winner needs an exact keyed receipt, current attempt and unique same-sample originals", () => {
  for (const attempt of [2, 3] as const) {
    const { entry, photo, winner, submitted, receipt, task } = retainedWinner(attempt);
    const verify = (snapshot: typeof task) => verifiedInspectionReplay(entry, "task", "inspector", snapshot, receipt);
    assert.equal(verify(task), true);
    assert.equal(verifiedInspectionReplay(entry, "task", "inspector", task), false);
    assert.equal(verifiedInspectionReplay({ ...entry, request_id: undefined }, "task", "inspector", task, receipt), false);
    for (const mismatch of [
      { idempotent: true }, { ok: false }, { last_sync_client_seq: 6 }, { workbench_autosave_at: "older" },
      { task: { ...receipt.task, template_version_id: "old" } }, { task: { ...receipt.task, revision: 4 } },
    ]) assert.equal(verifiedInspectionReplay(entry, "task", "inspector", task, { ...receipt, ...mismatch }), false);
    assert.equal(verify({ ...task, assignee_id: "other" }), false);
    assert.equal(verify({ ...task, can_resume: false }), false);
    assert.equal(verify({ ...task, results: task.results.concat(submitted) }), false);
    const swap = (row: typeof submitted, fields: Record<string, unknown>) =>
      ({ ...task, results: task.results.map(record => record === row ? { ...record, ...fields } : record) });
    for (const bad of [
      { current_round: false }, { component: "other" }, { task_id: "other" }, { recorded_by: "other" },
      { evidence_ids: ["other"] }, { evidence_ids: [photo, "other"] }, { is_final: false }, { method: "other" },
    ]) assert.equal(verify(swap(winner, bad)), false);
    for (const bad of [
      { current_round: false }, { recorded_by: "other" }, { typed_value: 54.6 }, { evidence_ids: [photo] },
      { evidence_ids: ["other"] }, { unit: "mm" }, { details: { note_zh: "已修改" } },
    ]) assert.equal(verify(swap(submitted, bad)), false);
    const reinspection = { ...task, reinspection: {}, results: task.results.map(row => ({ ...row, current_round: true })) };
    assert.equal(verifiedInspectionReplay(entry, "task", "inspector", reinspection, receipt), false);
    const unchanged = { ...reinspection, results: reinspection.results.map(row =>
      ({ ...row, evidence_ids: row.id === submitted.id ? [photo] : [] })) };
    assert.equal(verifiedInspectionReplay(entry, "task", "inspector", unchanged, receipt), true);
  }
});

test("H09: lost correction response uses the same persisted command, key and actual hash cache; no cache is not proof", async () => {
  const { entry, receipt, task } = retainedWinner(2);
  const original = { ...entry, request_id: crypto.randomUUID(), revision: 3,
    results: [{ ...entry.results[0], typed_value: 52.0 }] };
  const tail = queueItem(8, "sleeve");
  const queue = { next_seq: 9, pending: [original, tail] };
  const staged = stageInspectionCorrection(queue, entry, () => entry.request_id!);
  let raw = JSON.stringify(queue);
  const open = () => ({ getItem: () => raw, setItem: (_key: string, value: string) => { raw = value; } });
  assert.equal(writeOfflineQueue("actor-task", queue, staged, open), true);
  const persisted = readOfflineQueue("actor-task", open)!;
  const head = persisted.pending[0];
  assert.deepEqual(head.corrected_from?.results, original.results);
  assert.deepEqual(head.results, entry.results);
  const broken = structuredClone(persisted);
  broken.pending[0].corrected_from!.results[0].evidence_ids = ["different"];
  assert.equal(readOfflineQueue("actor-task", () => ({ ...open(), getItem: () => JSON.stringify(broken) })), null);
  assert.equal(head.request_id, entry.request_id);
  assert.equal(stageInspectionCorrection(persisted, head, () => assert.fail("a replay cannot rotate keys")).pending[0].request_id, head.request_id);
  assert.deepEqual(advanceInspectionQueue(persisted).pending, [tail]);
  assert.equal("corrected_from" in inspectionCommand(head), false);
  assert.equal("request_id" in inspectionCommand(head), false);

  // The same schema and idempotency implementation as extraWrite, with an
  // in-memory transaction store in place of PostgreSQL for this unit test.
  const cache = new Map<string, { request_hash: string; response: unknown }>();
  const db = { query: async (sql: string, params: string[]) => {
    if (sql.startsWith("select pg_advisory")) return { rows: [] };
    const id = params[0] + ":" + params[1];
    if (sql.startsWith("select request_hash")) return { rows: cache.has(id) ? [cache.get(id)] : [] };
    assert(sql.startsWith("insert into idempotency_keys"));
    cache.set(id, { request_hash: params[2], response: JSON.parse(params[3]) });
    return { rows: [] };
  } } as unknown as DB;
  let writes = 0;
  const send = (command: OfflineQueueItem, scope = "inspector:/staff/inspection-tasks/task/autosave") =>
    idempotent(db, scope, command.request_id!, autosaveWorkbenchSchema.parse(inspectionCommand(command)), async () =>
      writes++ === 0 ? receipt : { ...receipt, idempotent: true });
  await send(staged.pending[0]); // Success response never reaches the caller.
  const replay = await send(head);
  assert.equal(writes, 1);
  assert.equal(verifiedInspectionReplay(head, "task", "inspector", task, replay), true);
  await assert.rejects(send({ ...head, results: original.results }), { code: "IDEMPOTENCY_CONFLICT" });
  for (const scope of ["other:/staff/inspection-tasks/task/autosave", "inspector:/staff/inspection-tasks/other/autosave"]) {
    assert.equal(verifiedInspectionReplay(head, "task", "inspector", task, await send(head, scope)), false);
  }
  cache.clear();
  assert.equal(verifiedInspectionReplay(head, "task", "inspector", task, await send(head)), false);
  assert.deepEqual(readOfflineQueue("actor-task", open), persisted);
});

test("H17: a failed local verification needs read-only reconciliation before any corrected draft can be sent", () => {
  const key = "operator:task";
  const original = queueItem(1, "chest");
  original.request_id = crypto.randomUUID();
  original.results[0].typed_value = 48.3;
  const before = { next_seq: 3, pending: [original, queueItem(2, "sleeve")] };
  const edit = { ...original.results[0], typed_value: 48.6, evidence_ids: ["new-photo", "detail"] };
  const approved = correctedInspectionHead(before, original, 5, true, edit)!;
  const after = stageInspectionCorrection(before, approved);
  const write = { key, before, after };
  for (const fault of ["before-read", "set", "after-read"]) {
    let raw = JSON.stringify(before), reads = 0, writes = 0;
    const open = () => ({
      getItem: (k: string) => {
        assert.equal(k, key);
        reads++;
        if ((fault === "before-read" && reads === 1) || (fault === "after-read" && reads === 2)) throw new Error("read failed");
        return raw;
      },
      setItem: (k: string, value: string) => {
        assert.equal(k, key);
        if (fault === "set") throw new Error("storage full");
        raw = value;
        writes++;
      },
    });
    assert.equal(writeOfflineQueue(key, before, after, open), false);
    const persisted = fault === "after-read";
    const readsBefore = reads;
    assert.equal(recheckOfflineWrite("other:task", write, open), null);
    assert.equal(reads, readsBefore);
    const checked = recheckOfflineWrite(key, write, open)!;
    assert.equal(reads, readsBefore + 1);
    assert.equal(writes, persisted ? 1 : 0, "a local check cannot retry a write");
    assert.equal(checked.applied, persisted);
    assert.deepEqual(checked.queue, persisted ? after : before);
    const [head, tail] = checked.queue.pending;
    assert.deepEqual(tail, before.pending[1]);
    assert.equal(correctedInspectionHead(checked.queue, original, 5, false, edit), null);
    if (persisted) {
      assert.equal(correctedInspectionHead(checked.queue, original, 5, true, edit), null);
      assert.equal(head.results[0].typed_value, 48.6);
      assert.equal(head.request_id, after.pending[0].request_id);
      assert.equal(head.corrected_from?.results[0].typed_value, 48.3);
      const nextEdit = { ...edit, typed_value: 48.7 };
      const next = stageInspectionCorrection(checked.queue, correctedInspectionHead(checked.queue, head, 6, true, nextEdit)!);
      assert.equal(next.pending[0].corrected_from?.results[0].typed_value, 48.3);
      assert.equal(next.pending[0].results[0].typed_value, 48.7);
    } else {
      assert.deepEqual(correctedInspectionHead(checked.queue, original, 5, true, edit), approved);
      assert.deepEqual(edit.evidence_ids, ["new-photo", "detail"]);
      assert.equal(edit.typed_value, 48.6);
    }
    for (raw of ["{", JSON.stringify({ ...after, next_seq: 5 }), JSON.stringify(advanceInspectionQueue(after))]) {
      assert.equal(recheckOfflineWrite(key, write, open), null);
    }
    assert.equal(writes, persisted ? 1 : 0);
  }
});

test("H17: a fourth or later non-final reading requires its own receipt and photos, and the archived first-three decision", () => {
  for (const [first, index, min, median, count] of [
    [[50, 51, 50.1], 0, 0.1, false, 4],
    [[50, 51, 51.1], 1, 0.1, false, 4],
    [[50, 55, 52], 2, 2, true, 4],
    [[50, 50.2, 50.4], 0, 0.2, false, 5],
    [[50, 51, 50.1], 0, 0.1, false, 20],
  ] as const) {
    const { entry, task, receipt, photo } = retainedWinner(3);
    entry.revision = 5;
    entry.client_seq = count;
    const submitted = { ...entry.results[0], attempt: count, typed_value: 50.3 };
    entry.results = [submitted];
    assert.equal(autosaveWorkbenchSchema.safeParse(inspectionCommand(entry)).success, true);
    const decision = { min_diff: min, threshold: 0.5,
      ...(median ? { uncertain: true, median_selected: true } : { retry_required: false }) };
    const rows: Record<string, unknown>[] = Array.from({ length: count }, (_, i) => ({
      ...submitted, id: "r" + i, task_id: "task", recorded_by: "inspector", attempt: i + 1,
      typed_value: first[i] ?? 50.3, is_final: i === index,
      details: i === index ? decision : submitted.details,
      evidence_ids: i === count - 1 ? [photo] : i === index && !median ? ["old-photo"] : [],
    }));
    const ack = { ...receipt, last_sync_client_seq: count, task: { ...receipt.task, revision: 6 } };
    const snapshot = { ...task, revision: 6, last_sync_client_seq: String(count), results: rows };
    const verify = (results: typeof rows) => verifiedInspectionReplay(entry, "task", "inspector", { ...snapshot, results }, ack);
    const changed = (which: number, patch: Record<string, unknown>) =>
      rows.map((row, i) => i === which ? { ...row, ...patch } : row);
    assert.equal(verify([...rows].reverse()), true);
    assert.equal(verifiedInspectionReplay(entry, "task", "inspector", snapshot), false);
    assert.equal(verifiedInspectionReplay(entry, "task", "inspector", snapshot, { ...ack, idempotent: true }), false);
    assert.equal(verify(rows.slice(1)), false);
    for (const patch of [{ current_round: false }, { task_id: "wrong" }, { recorded_by: "other" },
      { details: null }, { details: { ...decision, min_diff: 10 } }, { evidence_ids: [photo] },
      { details: { ...decision, ...(median ? { median_selected: false } : { retry_required: true }) } }]) {
      assert.equal(verify(changed(index, patch)), false);
    }
    for (const patch of [{ current_round: false }, { recorded_by: "other" }, { typed_value: 50.2 },
      { evidence_ids: [] }, { evidence_ids: [photo, "foreign"] }, { is_final: true }]) {
      assert.equal(verify(changed(count - 1, patch)), false);
    }
    const wrongWinner = (index + 1) % 3;
    assert.equal(verify(changed(index, { is_final: false }).map((r, i) =>
      i === wrongWinner ? { ...r, is_final: true, details: decision } : r)), false);
    assert.equal(verify(changed(count - 1, { evidence_ids: [] }).map((r, i) =>
      i === index ? { ...r, evidence_ids: [photo] } : r)), false);
    if (count === 4) {
      const current = rows.map(r => ({ ...r, current_round: true, attempt: Number(r.attempt) + 1 }));
      const old = { ...rows[0], current_round: false, id: "historical", is_final: true, typed_value: 100, evidence_ids: ["old"] };
      const recheck = { ...entry, results: [{ ...submitted, attempt: 5 }] };
      const reinspection = { ...snapshot, reinspection: {}, results: [old, ...current] };
      assert.equal(verifiedInspectionReplay(recheck, "task", "inspector", reinspection, ack), true);
      assert.equal(verifiedInspectionReplay(recheck, "task", "inspector", { ...reinspection,
        results: [old, ...rows.map((r, i) => ({ ...r, attempt: i + 2 }))] }, ack), false);
    }
  }
});
