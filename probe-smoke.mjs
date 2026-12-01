import { chromium } from "playwright";
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
let pass=0, fail=0;
const ok=(n,c,d="")=>{ if(c){pass++;console.log(`  OK  ${n}`);} else {fail++;console.log(`  X   ${n}${d?" — "+d:""}`);} };
const b=await chromium.launch({channel:"msedge",headless:true});
const page=await (await b.newContext({viewport:{width:1440,height:900},locale:"zh-CN",acceptDownloads:true})).newPage();
const errs=[]; page.on("pageerror", e=>errs.push("PAGEERR: "+e.message));
page.on("console", m=>{ if(m.type()==="error" && !m.text().includes("404")) errs.push("CONSOLE: "+m.text().slice(0,120)); });

await page.goto("http://127.0.0.1:5399/",{waitUntil:"domcontentloaded",timeout:60000});
await sleep(3500);
ok("页面加载", (await page.locator(".app").count())===1);
const tabs=(await page.locator(".tabbar .tab").allInnerTexts()).map(s=>s.trim()).filter(Boolean);
ok("四个页签", tabs.length===4, tabs.join("/"));

// 终端页
await page.locator(".tabbar .tab",{hasText:"终端"}).first().click(); await sleep(1200);
ok("终端页渲染", (await page.locator("text=发送").count())>0);
ok("终端有协议下拉/快捷指令", /通信协议|当前产品通讯协议/.test(await page.locator("body").innerText()));

// 协议页：建协议
await page.locator(".tabbar .tab",{hasText:"协议"}).first().click(); await sleep(1200);
const addProto = page.locator("text=点此添加通信协议").first();
if ((await addProto.count())>0) { await addProto.click(); await sleep(900); }
const dlg = page.locator(".dlg").first();
if ((await dlg.count())>0) { await page.locator(".dlg input").first().fill("冒烟协议"); await page.locator(".dlg-foot .btn-primary").click(); await sleep(1500); }
ok("能建协议", (await page.locator(".sidebar").innerText()).includes("冒烟协议"));
ok("字段表存在", (await page.locator("table").count())>0);

// 测试页：建用例 + 任务
await page.locator(".tabbar .tab",{hasText:"测试"}).first().click(); await sleep(1200);
const addCase = page.locator("text=点此新建第一个自动化用例").first();
if ((await addCase.count())>0) { await addCase.click(); await sleep(900); }
if ((await page.locator(".dlg").count())>0) { await page.locator(".dlg input").first().fill("冒烟用例"); await page.locator(".dlg-foot .btn-primary").click(); await sleep(1500); }
ok("能建用例", (await page.locator(".sidebar").innerText()).includes("冒烟用例"));
const taskBtn = page.locator("button",{hasText:"添加协议下发任务"}).first();
if ((await taskBtn.count())>0) { await taskBtn.click(); await sleep(900); }
const pickBtn = page.locator("button",{hasText:"选择我的协议并添加任务"}).first();
if ((await pickBtn.count())>0) { await pickBtn.click(); await sleep(1500); }
ok("能加协议下发任务", (await page.locator(".action-task-card").count())>=1);

// 运行（模拟模式）
page.on("dialog", d => d.accept().catch(()=>{}));
const runBtn = page.locator("button",{hasText:"运行用例"}).first();
if ((await runBtn.count())>0) { await runBtn.click(); await sleep(7000); }
const side = await page.locator(".case-side").innerText().catch(()=>"");
ok("能运行用例", /通过|失败|共 \d+ 步|执行/.test(side), side.replace(/\s+/g," ").slice(0,80));

// 报告页
await page.locator(".tabbar .tab",{hasText:"报告"}).first().click(); await sleep(1500);
ok("报告页有记录", /通过|失败|通过率/.test(await page.locator("body").innerText()));

// AI 面板
const aiBtn = page.locator("button",{hasText:"AI 助手"}).first();
if ((await aiBtn.count())>0) { await aiBtn.click(); await sleep(1200); }
const aiTabs = await page.locator("button",{hasText:/智能编排|智能生成|智能架构/}).count();
ok("AI 面板三个模式", aiTabs>=3, `${aiTabs} 个`);
await page.keyboard.press("Escape"); await sleep(500);

ok("无 JS 报错", errs.length===0, errs.slice(0,3).join(" | "));
await page.screenshot({path:"D:/work/.Net/SScom2/smoke.png"});
await b.close();
console.log(`\n结果：${pass}/${pass+fail} 通过`);
