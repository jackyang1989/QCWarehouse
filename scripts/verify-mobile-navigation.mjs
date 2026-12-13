import assert from 'node:assert/strict';
import { setTimeout as sleep } from 'node:timers/promises';
// Run only with a fresh Chrome debug profile and a local QCW_DEMO=1 test instance.
function localOrigin(name) {
  const url = new URL(process.env[name] ?? 'about:blank');
  assert.equal(url.protocol, 'http:', name + ' must be an HTTP fixture');
  assert.equal(url.hostname, '127.0.0.1', name + ' must use a loopback port');
  assert(url.port && !url.username && !url.password && url.pathname === '/' && !url.search && !url.hash, name + ' must be a plain local origin');
  return url.origin;
}
const base = localOrigin('QCW_TEST_BROWSER_ORIGIN');
const cdp = localOrigin('QCW_TEST_CHROME_ORIGIN');
const target=await (await fetch(cdp+'/json/new?about:blank',{method:'PUT'})).json();
assert.equal(new URL(target.webSocketDebuggerUrl).host,new URL(cdp).host);
const ws=new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve,reject)=>{ws.onopen=resolve; ws.onerror=reject;});
let id=0;const pending=new Map();
ws.onmessage=e=>{const d=JSON.parse(e.data); if (!pending.has(d.id)) return; const {resolve,reject}=pending.get(d.id);pending.delete(d.id);d.error?reject(d.error):resolve(d.result);};
const call=(method,params={})=>new Promise((resolve,reject)=>{const key=++id;pending.set(key,{resolve,reject});ws.send(JSON.stringify({id:key,method,params}));});
async function js(expression) {const r=await call('Runtime.evaluate',{expression,returnByValue:true,awaitPromise:true});if(r.exceptionDetails)throw new Error(r.exceptionDetails.exception?.description??r.exceptionDetails.text);return r.result.value;}
async function until(expr,label){for(let n=0;n<150;n++){try{if(await js(expr))return;}catch{} await sleep(200);} throw new Error(label+' '+JSON.stringify(await js('({path:location.href,heading:document.querySelector("h1")?.textContent})')));}
async function tap(key,shift=false){const virtual=key==='Tab'?9:27;for(const type of ['rawKeyDown','keyUp'])await call('Input.dispatchKeyEvent',{type,key,code:key,windowsVirtualKeyCode:virtual,nativeVirtualKeyCode:virtual,modifiers:shift?8:0});}
async function navigate(path){await call('Page.navigate',{url:base+path});await until('document.readyState==="complete"','Page did not finish');}
async function clickSel(s){await until(`!!document.querySelector(${JSON.stringify(s)})`,'Control missing');await js(`document.querySelector(${JSON.stringify(s)}).click()`);}
const mobile=w=>call('Emulation.setDeviceMetricsOverride',{width:w,height:820,deviceScaleFactor:1,mobile:false});
async function drawer(button,dialog){
  await until(`!document.querySelector(${JSON.stringify(button)})?.disabled`,'Unready opener');
  for(let n=0;n<12;n++){await clickSel(button);await sleep(200);if(await js(`!!document.querySelector(${JSON.stringify(dialog+'[aria-modal="true"]')})`))break;}
  await until('document.activeElement.hasAttribute("data-mobile-navigation-close")','Drawer did not focus Close');
  const isInside=`document.activeElement.closest(${JSON.stringify(dialog)})!==null`;
  for(let n=0;n<20;n++){await tap('Tab');assert.equal(await js(isInside),true);}
  for(let n=0;n<20;n++){await tap('Tab',true);assert.equal(await js(isInside),true);}
  await tap('Escape');
  await until(`document.activeElement.matches(${JSON.stringify(button)})`,'Escape did not restore focus');
}
try{
 await call('Page.enable');
 const path='/zh/pricing?service=compare&qty=3#pricing-calculator';
 await mobile(360); await navigate(path);
 await until('document.querySelector(".public-menu-toggle")?.getBoundingClientRect().width>0','Mobile header missing');
 const estimateContext='document.querySelector("select[id^=svc-]")?.value==="compare" && document.querySelector("input[id^=qty-]")?.value==="3"';
 await until(estimateContext,'Comparison estimator did not load its service and quantity');
 const g=await js('({width:innerWidth,right:document.querySelector(".public-menu-toggle").getBoundingClientRect().right,scroll:document.documentElement.scrollWidth})');assert(g.right<=360,g);assert(g.scroll<=360,g);
 await drawer('.public-menu-toggle[aria-haspopup="dialog"]','#public-mobile-drawer');
 console.log('PASS Chinese pricing 360px: menu fits, focus cycles and Escape returns focus',JSON.stringify(g));
 await js('(()=>{const el=document.querySelector(".public-header-actions select");el.value="en-US";el.dispatchEvent(new Event("change",{bubbles:true}));})()');
 await until('location.pathname==="/pricing"','Did not switch to English');
 assert.equal(await js('location.search+location.hash'),'?service=compare&qty=3#pricing-calculator');
 await until(estimateContext,'Comparison service or quantity reset after switching language');
 await mobile(320);
 await drawer('.public-menu-toggle[aria-haspopup="dialog"]','#public-mobile-drawer');
 console.log('PASS language switch preserved service, quantity and anchor; English 320px drawer is usable');
 await navigate('/staff/login?next=%2Fwh');
 await until('Array.from(document.querySelectorAll("button")).some(b=>b.textContent.includes("(admin)"))','Demo staff sign-in button missing');
 await js('Array.from(document.querySelectorAll("button")).find(b=>b.textContent.includes("(admin)")).click()');
 await until('location.pathname === "/wh" && !!document.querySelector(".workspace-menu-toggle")','Warehouse fixture could not sign in');
 await drawer('.workspace-menu-toggle','#workspace-sidebar-nav');
 console.log('PASS warehouse workspace drawer: focus cycles and Escape returns focus');
 const warehouseLinks=await js('Array.from(document.querySelectorAll(".workspace-nav a"),el=>el.pathname)');
 for(const path of ["/wh/mobile-capture","/wh/receiving","/wh/identify","/wh/compare","/wh/putaway"]) {
   assert.equal(warehouseLinks.filter(href=>href===path).length,1,"Missing or duplicate staff tab: "+path);
 }
 for(const locale of ["en-US","zh-CN"]) {
   await js(`(()=>{const el=document.querySelector(".workspace-top select");
     if(el.value!==${JSON.stringify(locale)}){el.value=${JSON.stringify(locale)};el.dispatchEvent(new Event("change",{bubbles:true}));}})()`);
   await until(`document.querySelector(".workspace")?.lang===${JSON.stringify(locale)} && !document.querySelector(".workspace-top select")?.disabled`,"Workspace language not applied");
   assert.equal(await js("location.pathname"),"/wh");
   assert.equal(await js('document.querySelector(".workspace-signout button").textContent'),locale==="en-US"?"Sign out":"退出登录");
   for(const w of [320,360,390,768,1280,1440]) {
     await mobile(w);
     const geometry=await js(`(()=>{
       const width=document.documentElement.clientWidth;
       const buttons=Array.from(document.querySelectorAll(".workspace-top :is(a,button,select)")).filter(el=>el.getClientRects().length);
       const outside=buttons.filter(el=>{const r=el.getBoundingClientRect();return r.left<0||r.right>width+0.5;}).map(el=>el.className);
       return {width,outside,signout:document.querySelector(".workspace-signout button").getBoundingClientRect().width};
     })()`);
     assert(geometry.signout>0 && !geometry.outside.length,locale+" "+w+": "+JSON.stringify(geometry));
     await clickSel(".workspace-bell > button");
     await until("document.activeElement.matches('.workspace-notice-preview button')","Notification preview did not focus Close");
     assert(await js('(()=>{const r=document.querySelector(".workspace-notice-preview").getBoundingClientRect();return r.left>=0&&r.right<=document.documentElement.clientWidth+0.5})()'),"Inbox outside "+w);
     await tap("Escape");
     await until("document.activeElement.matches('.workspace-bell > button')","Inbox did not return focus");
   }
 }
 console.log("PASS both languages: role-assigned links, 12 header widths, keyboard-accessible inbox");
}finally{ws.close();await fetch(cdp+'/json/close/'+target.id).catch(()=>{});}
