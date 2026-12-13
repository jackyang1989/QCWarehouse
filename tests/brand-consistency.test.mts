import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import sharp from "sharp";
import { BRAND_ASSETS, BRAND_COLOR_NAVY, BRAND_DOMAIN, BRAND_NAME, BRAND_UPPERCASE } from "../packages/core/brand.ts";

const ROOT = process.cwd();

test("brand configuration single source of truth", () => {
  assert.equal(BRAND_NAME, "QC Warehouse");
  assert.equal(BRAND_UPPERCASE, "QC WAREHOUSE");
  assert.equal(BRAND_DOMAIN, "qcwarehouse.com");
  assert.equal(BRAND_COLOR_NAVY, "#031129");
});

test("official brand PNG wordmarks and icons exist with exact alpha parity", async () => {
  const requiredFiles = [
    path.join(ROOT, "public", BRAND_ASSETS.wordmark),
    path.join(ROOT, "public", BRAND_ASSETS.wordmarkWhite),
    path.join(ROOT, "public", BRAND_ASSETS.openQc),
    path.join(ROOT, "public", BRAND_ASSETS.openQcWhite),
    path.join(ROOT, "public", BRAND_ASSETS.appIcon192),
    path.join(ROOT, "public", BRAND_ASSETS.appIcon512),
    path.join(ROOT, "app", "icon.svg"),
    path.join(ROOT, "app", "icon.png"),
    path.join(ROOT, "app", "apple-icon.png"),
  ];
  for (const file of requiredFiles) {
    assert.ok(fs.existsSync(file), `Missing brand asset: ${path.relative(ROOT, file)}`);
  }

  const navyWm = await sharp(path.join(ROOT, "public", BRAND_ASSETS.wordmark)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const whiteWm = await sharp(path.join(ROOT, "public", BRAND_ASSETS.wordmarkWhite)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(navyWm.info.width, BRAND_ASSETS.width);
  assert.equal(navyWm.info.height, BRAND_ASSETS.height);
  assert.equal(whiteWm.info.width, BRAND_ASSETS.width);
  assert.equal(whiteWm.info.height, BRAND_ASSETS.height);

  for (let i = 0; i < navyWm.data.length; i += 4) {
    assert.equal(navyWm.data[i + 3], whiteWm.data[i + 3], `Wordmark alpha mismatch at byte ${i}`);
    if (whiteWm.data[i + 3] > 200) {
      assert.equal(whiteWm.data[i], 255);
      assert.equal(whiteWm.data[i + 1], 255);
      assert.equal(whiteWm.data[i + 2], 255);
      assert.ok(navyWm.data[i] <= 5 && navyWm.data[i + 1] <= 20 && navyWm.data[i + 2] <= 46);
    }
  }

  const navyQ = await sharp(path.join(ROOT, "public", BRAND_ASSETS.openQc)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  const whiteQ = await sharp(path.join(ROOT, "public", BRAND_ASSETS.openQcWhite)).ensureAlpha().raw().toBuffer({ resolveWithObject: true });
  assert.equal(navyQ.info.width, BRAND_ASSETS.iconSize);
  assert.equal(navyQ.info.height, BRAND_ASSETS.iconSize);
  assert.equal(whiteQ.info.width, BRAND_ASSETS.iconSize);
  assert.equal(whiteQ.info.height, BRAND_ASSETS.iconSize);
  for (let i = 0; i < navyQ.data.length; i += 4) {
    assert.equal(navyQ.data[i + 3], whiteQ.data[i + 3], `Open QC icon alpha mismatch at byte ${i}`);
  }
});

test("legacy 3D cube mark and hardcoded concatenated brand spelling are removed", () => {
  const chrome = fs.readFileSync(path.join(ROOT, "app", "chrome.tsx"), "utf8");
  assert.doesNotMatch(chrome, /M19 3 33 11v16/);
  assert.doesNotMatch(chrome, /<span>QCWarehouse<\/span>|<span>QC Warehouse<\/span>/);
  assert.match(chrome, /BRAND_ASSETS\.wordmark/);

  const favicon = fs.readFileSync(path.join(ROOT, "app", "icon.svg"), "utf8");
  assert.doesNotMatch(favicon, /M19 3 33 11v16/);
  assert.match(favicon, /#031129/);

  const scanDirs = ["app", "packages", "public"];
  const skipExt = new Set([".png", ".jpg", ".jpeg", ".webp", ".pdf", ".ico", ".sql", ".DS_Store"]);
  const hits: string[] = [];

  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "migrations" || entry.name === "brand") continue;
        walk(full);
      } else if (!skipExt.has(path.extname(entry.name))) {
        const text = fs.readFileSync(full, "utf8");
        for (const [idx, line] of text.split("\n").entries()) {
          if (/QCWarehouse|QCWAREHOUSE/.test(line)) {
            hits.push(`${path.relative(ROOT, full)}:${idx + 1}:${line.trim()}`);
          }
        }
      }
    }
  }
  for (const d of scanDirs) walk(path.join(ROOT, d));
  assert.deepEqual(hits, [], `Found unstandardized user-facing brand spellings:\n${hits.join("\n")}`);
});

test("TASK-190/203 rendered navigation preserves each assigned destination once, including mobile-only roles", async () => {
  const { createElement: h } = await import("react");
  const { renderToStaticMarkup: render } = await import("react-dom/server");
  const { WorkspaceNavigation, QuickSwitch } = await import("../app/chrome");
  const { LocaleContext } = await import("../app/locale-context");
  const { canOpenStaffPage, resolvePortalRoute, staffTabs } = await import("../packages/core/portal-routes");
  const { t } = await import("../packages/core/i18n/messages");
  const presets = ["receiver","inspector","reviewer","warehouse_admin","support","finance","template_admin","super_admin"];
  const assignments = [...presets.map(role=>[role]), ["receiver","inspector","finance"], []];
  for (const locale of ["en-US","zh-CN"] as const) {
    for (const roles of assignments) {
      const permissions = roles.length ? [] : ["ocr.read"];
      const warehouse = staffTabs("warehouse",roles,permissions,locale);
      const admin = staffTabs("admin",roles,permissions,locale);
      for (const area of ["warehouse","admin"] as const) {
        const links = area==="admin" ? admin : warehouse;
        const destination = area==="admin" ? warehouse[0] : admin[0];
        const switcher = render(h(QuickSwitch,{active:area,locale,warehouse:warehouse[0],admin:admin[0]}));
        const targets = Array.from(switcher.matchAll(/href="([^"]+)"/g),m=>m[1]);
        assert.deepEqual(targets,destination?[destination[0]]:[],roles.join(",")+" "+area);
        const markup = render(h(LocaleContext.Provider,{value:{locale,saving:false,switchLocale:async()=>{}}},
          h(WorkspaceNavigation,{area,title:t(locale,area==="admin"?"workspace.adminTitle":"workspace.warehouseTitle"),
            links,path:links[0]?.[0]??"/none",mobileOpen:true,onCloseMobile:()=>{}})));
        const rendered = Array.from(markup.matchAll(/href="([^"]+)"/g),m=>m[1]);
        const assigned = links.map(([href])=>href);
        // Owners have separate catalog/config/template pages; a template-only
        // role still needs its original combined settings entry.
        const expected = assigned.filter(href=>href!=="/admin/settings" || !assigned.includes("/admin/catalog"));
        assert.deepEqual(rendered.sort(),expected.sort(),roles.join(",")+" "+area+" "+locale);
        for (const href of rendered) {
          const route = resolvePortalRoute(href);
          assert(route && canOpenStaffPage(href,route,roles,permissions),roles.join(",")+" "+href);
        }
        assert(markup.includes(t(locale,"workspace.closeNavigation")));
        assert.doesNotMatch(markup,/workspace\.group|a11y\./);
        if (locale==="en-US") assert.doesNotMatch(markup,/\p{Script=Han}/u);
      }
    }
  }
});

test("TASK-190 menu and breadcrumb share the authorized parent for deep links and legacy URLs", async () => {
  const { workspacePosition } = await import("../app/chrome");
  const { staffTabs, customerTabs, resolvePortalRoute } = await import("../packages/core/portal-routes");
  const id = "12345678-0000-4000-8000-000000000001";
  const cases = [
    ["/wh/inspect/"+id,"/wh/execute"], ["/wh/task/"+id,"/wh/execute"],
    ["/wh/orders/QW-TEST7/inspect","/wh/inspection"], ["/wh/queue","/wh/inspection"],
    ["/wh/compare/"+id,"/wh/compare"], ["/wh/qa/"+id,"/wh/review"],
    ["/admin/support/"+id,"/admin/tickets"], ["/admin/disposals/"+id,"/admin/dispositions"],
    ["/orders/QW-TEST7/report/versions/3","/reports"], ["/shipments/"+id,"/shipments"],
    ["/notifications","/account/notifications"], ["/cart","/orders/new"],
  ];
  for (const [path,expected] of cases) {
    const area = resolvePortalRoute(path)?.area;
    assert(area && area!=="public",path);
    const links = area==="customer" ? customerTabs : staffTabs(area,["super_admin"]);
    const {currentLink,parentLink} = workspacePosition(path,links);
    assert.equal((currentLink??parentLink)?.[0],expected,path);
  }
  const finance = staffTabs("admin",["finance"]);
  assert.equal(workspacePosition("/admin/exceptions",finance).currentLink,undefined);
  assert.equal(workspacePosition("/admin/support/"+id,finance).parentLink,undefined);
  assert.equal(workspacePosition("/wh/inspect/"+id,staffTabs("warehouse",["receiver"])).parentLink,undefined);
});

test("TASK-190/203 rendered public and workspace controls honor locale and never claim an unloaded inbox is empty", async () => {
  const { createElement: h } = await import("react");
  const { renderToStaticMarkup: render } = await import("react-dom/server");
  const { PublicHeader, SignOut } = await import("../app/chrome");
  const { WorkspaceNotificationBell } = await import("../app/notifications");
  const { t } = await import("../packages/core/i18n/messages");
  const customer = {id:"example",org:"example",roles:[],kind:"customer" as const};
  for (const locale of ["en-US","zh-CN"] as const) {
    const root=locale==="zh-CN"?"/zh":"";
    const header=render(h(PublicHeader,{actor:customer,path:root+"/pricing",locale}));
    assert(header.includes('href="'+root+'/pricing"'));
    assert(header.includes(t(locale,"a11y.brandHome",{brand:BRAND_NAME})));
    assert(header.includes(t(locale,"public.signOut")));
    assert(header.includes(t(locale,"a11y.openMenu")));
    assert(!header.includes("qcw.test"));
    for (const area of ["customer","warehouse","admin"] as const) {
      const actor=area==="customer"?customer:{id:"staff",org:null,roles:["super_admin"],kind:"staff" as const};
      const markup=render(h(WorkspaceNotificationBell,{area,actor,locale}));
      assert(markup.includes(t(locale,"bell.loading")));
      assert(!markup.includes(t(locale,"bell.unreadCount",{count:0})));
      assert(!markup.includes(t(locale,"bell.empty")));
      assert(render(h(SignOut,{actor,locale})).includes(t(locale,area==="customer"?"workspace.signOutCustomer":"workspace.signOutStaff")));
    }
  }
});

test("TASK-179: staff entry honors the resolved locale and keeps customer sign-in separate",async()=>{
  const {createElement:h}=await import("react");
  const {renderToStaticMarkup:render}=await import("react-dom/server");
  const {AccessShell,Login}=await import("../app/account-access");
  const {staffLoginCopy}=await import("../app/staff-login-copy");
  const {resolveAccountLocalePreferences}=await import("../packages/core/locale-contract");
  const page=(staff:boolean,next:string|null,demo:boolean,locale?:"zh-CN"|"en-US")=>
    render(h(AccessShell,{staff,locale,children:h(Login,{staff,next,locale,verify:false,
      methods:{email:true,demo,google:false,microsoft:false}})}));
  assert(page(true,null,false).includes("内部工作区登录"));
  assert(page(false,null,false).includes("Sign in or create an account"));
  for(const locale of ["zh-CN","en-US"] as const) {
    const zh=locale==="zh-CN";
    const resolved=resolveAccountLocalePreferences({surface:"staff",manualPreference:locale,
      acceptLanguageHeader:zh?"en-US":"zh-CN"}).uiLocale;
    for(const [next,heading] of [
      [null,zh?"内部工作区登录":"Staff sign-in"],
      ["/admin/payments",zh?"管理后台登录":"Admin sign-in"],
      ["/wh/inspection",zh?"仓库工作台登录":"Warehouse sign-in"],
    ] as const) {
      const copy=staffLoginCopy(next,resolved);
      assert.equal(copy.title,heading);
      for(const demo of [false,true]) {
        const html=page(true,next,demo,resolved);
        assert(html.includes(`lang="${locale}"`));
        for(const label of [heading,copy.description,copy.email,copy.password,copy.otp,copy.switchToRecovery,copy.withOtp]) {
          assert(html.includes(label));
        }
        assert(html.includes('name="otp"')&&!html.includes('name="recovery_code"'));
        assert(!html.includes("/account/recovery"));
        assert.equal(html.includes(zh?"获取测试验证码":"Get test code"),demo);
        if(!zh) assert.doesNotMatch(html,/\p{Script=Han}/u);
      }
      assert(copy.recoveryHelp.includes(zh?"粘贴":"paste")&&copy.recoveryHelp.includes(zh?"仅限":"only once"));
      assert(copy.switchToOtp.includes(zh?"验证器":"authenticator"));
    }
    const customer=page(false,null,false,resolved);
    assert(customer.includes(zh?"登录或创建客户账户":"Sign in or create an account"));
    assert(customer.includes("/account/recovery")&&!customer.includes('name="password"')&&!customer.includes('name="otp"'));
  }
});
