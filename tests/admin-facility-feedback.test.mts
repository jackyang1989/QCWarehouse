// Standalone, no database or network: node --import tsx --test tests/admin-facility-feedback.test.mts
import assert from "node:assert/strict";
import test from "node:test";
import {createElement as h} from "react";
import {renderToStaticMarkup as render} from "react-dom/server";
import {Equipment} from "../app/admin-equipment";
import type {FacilityContext} from "../app/admin-facilities";
import {facilityReadError,facilityWriteError} from "../app/admin-facility-feedback";
import {LocaleContext} from "../app/locale-context";

const zh=(cn:string)=>cn;
const en=(_:string,us:string)=>us;

test("M34/M35: staff failures retain the recovery action, not raw response text or printer policy",()=>{
  for (const [code,cn,us] of [
    ["WAREHOUSE_SCOPE_DENIED","授权范围","warehouse assignments"],
    ["NETWORK_ERROR","结果未知","may already be saved"],
    ["RECORD_CONFLICT","编码重复","duplicate code"],
    ["STAFF_REAUTH_REQUIRED","MFA","MFA"],
    ["TRANSFER_DISCREPANCY_OPEN","不能再次调出","unresolved discrepancy"],
    ["STATION_CODE_EXISTS","工位编号已存在","Station code already exists"],
    ["INVALID_SCALE_WEIGHT","允差","within tolerance"],
    ["PREREGISTRATION_REQUIRED","预登记","preregistered"],
    ["SELF_APPROVAL_FORBIDDEN","自己的设备申请","Another authorized employee"],
    ["INVALID_DEVICE_HANDOFF_KEY","公钥","public key"],
  ]) {
    assert.ok(facilityWriteError(zh,code).includes(cn),code);
    assert.ok(facilityWriteError(en,code).includes(us),code);
  }
  assert.doesNotMatch(facilityWriteError(zh,"WAREHOUSE_SCOPE_DENIED",403),/打印/);
  assert.match(facilityWriteError(en,undefined,401),/Sign in/);
  assert.match(facilityWriteError(zh,"OTHER",403),/无权/);
  assert.match(facilityReadError(zh,true),/登录状态/);
  assert.match(facilityReadError(en,false),/reload/);
});

for (const locale of ["zh-CN","en-US"] as const) {
  const l=locale==="zh-CN"?zh:en;
  const site={id:"s1",warehouse_code:"WARE-A",status:"active"};
  const station={id:"w1",station_code:"ST-1",station_type:"A_receiving",required_device_roles:["scanner"],status:"active"};
  const device={id:"d1",workstation_id:"w1",device_code:"SCAN-1",device_role:"scanner",manufacturer:"原厂 & Co",model:"A<B",
    approval_status:"approved",online_status:"offline",recent_logs:[{log_type:"maintenance",outcome:"passed",recorded_by_name:"周一",notes:"原始记录"}]};
  const pending={device_code:"SCAN-2",requested_by:"self",request_status:"pending",device_role:"scanner",ownership_type:"warehouse_owned",applicant:"陈先生"};
  function screen(isDevicePage:boolean,superAdmin=false,editor?:FacilityContext["editor"]) {
    const ctx:FacilityContext={
      l, site,sites:[site],detail:{warehouse:site,zones:[]},actor:{id:"self"},superAdmin,editor,
      name:()=>l("收货台","Receiving"),edit:()=>assert.fail(),save:async()=>assert.fail(),send:async()=>assert.fail(),
    };
    return render(h(LocaleContext.Provider,{value:{locale,saving:false,switchLocale:async()=>{}}},
      h(Equipment,{ctx,isDevicePage,editing:!!editor,stations:[station],devices:[device],requests:[pending],
        policy:{warehouse_id:"*",mode:"preregistered_only",max_lease_minutes:60},
        candidates:[],skills:[{display_name:"欧阳",user_id:"self",status:"expired",skill_code:"apparel:inspection"}]})));
  }
  test("M35: "+locale+" scoped device access, original names and maintenance history",()=>{
    const page=screen(true);
    for(const phrase of [l("申请设备授权","Request access"),l("预登记设备","Preregister"),l("等待他人审核","Await another reviewer"),
      l("分钟","min"),l("已批准","Approved"),l("离线","Offline"),"原厂 &amp; Co","A&lt;B","陈先生"]) assert.ok(page.includes(phrase),phrase);
    assert.ok(!page.includes(l("配置本仓策略","Configure policy")));
    assert.ok(screen(true,true).includes(l("配置本仓策略","Configure policy")));
    assert.equal(screen(true,true,{title:"Review",operation:"decision",record:pending}),"");
    const details=screen(true,false,{title:"Details",operation:"detail",record:device});
    assert.ok(details.includes(l("维护检查通过","Maintenance check passed")));
    assert.ok(details.includes("周一") && details.includes("原始记录"));
    assert.ok(!details.includes("maintenance:passed"));
  });

  test("M35: "+locale+" station and device forms have usable localized labels and preserve wire values",()=>{
    const page=screen(false);
    assert.ok(page.includes(l("已过期","Expired")) && page.includes("apparel:inspection"));
    assert.ok(!page.includes(l("复审","Review")));
    const form=screen(false,false,{title:"Station",operation:"station",record:{}});
    assert.ok(form.includes(l("工位编号","Station code")) && form.includes('value="A_receiving"'));
    const request=screen(true,false,{title:"Request",operation:"request",record:{}});
    assert.ok(request.includes(l("设备资产编号","Asset code")) && request.includes('value="warehouse_owned"'));
    assert.ok(request.includes('type="password"') && request.includes('name="instance"'));
    assert.ok(!request.includes("device_secret"));
  });
}
