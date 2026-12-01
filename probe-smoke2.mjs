import { chromium } from "playwright";
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
let pass=0, fail=0; const fails=[];
const ok=(n,c,d="")=>{ if(c){pass++;console.log(`  OK  ${n}`);} else {fail++;fails.push(n);console.log(`  X   ${n}${d?" — "+d:""}`);} };
const b=await chromium.launch({channel:"msedge",headless:true});
const page=await (await b.newContext({viewport:{width:1440,height:900},locale:"zh-CN",acceptDownloads:true})).newPage();
const errs=[]; page.on("pageerror", e=>errs.push("PAGEERR: "+e.message.slice(0,150)));
page.on("console", m=>{ if(m.type()==="error" && !m.text().includes("404")) errs.push("CONSOLE: "+m.text().slice(0,120)); });
page.on("dialog", d => d.accept().catch(()=>{}));

const closeAnyDialog = async () => {
  for (let i=0;i<3;i++){
    if ((await page.locator(".dlg-mask").count())===0) return;
    await page.locator(".dlg-foot button", { hasText: "取消" }).first().click().catch(()=>{});
    await sleep(400);
  }
};

await page.goto("http://127.0.0.1:5399/",{waitUntil:"domcontentloaded",timeout:60000});
await sleep(3500);
await page.evaluate(() => { indexedDB.deleteDatabase("serialmind"); });
await page.reload({waitUntil:"domcontentloaded"}); await sleep(3500);
ok("页面加载", (await page.locator(".app").count())===1);

// 1. 协议页建协议
await page.locator(".tabbar .tab",{hasText:"协议"}).first().click(); await sleep(1500);
await page.locator("text=点此添加通信协议").first().click(); await sleep(1200);
await page.locator(".dlg input").first().fill("冒烟协议"); await sleep(200);
await page.locator(".dlg-foot button",{hasText:"创建"}).first().click(); await sleep(2000);
ok("1 建协议", (await page.locator(".sidebar").innerText()).includes("冒烟协议"));
ok("2 字段表渲染", (await page.locator("table tbody tr").count())>0);

// 3. 协议页编辑字段（点行内值）
const cellInput = page.locator("table tbody tr").first().locator("input").first();
ok("3 字段可编辑", (await cellInput.count())>0);

// 4. 测试页建用例
await page.locator(".tabbar .tab",{hasText:"测试"}).first().click(); await sleep(1500);
await page.locator("text=点此新建第一个自动化用例").first().click(); await sleep(1200);
await page.locator(".dlg input").first().fill("冒烟用例"); await sleep(200);
await page.locator(".dlg-foot button",{hasText:"创建"}).first().click(); await sleep(2000);
ok("4 建用例", (await page.locator(".sidebar").innerText()).includes("冒烟用例"));

// 5. 加协议下发任务
let added = false;
const t1 = page.locator("button",{hasText:"添加协议下发任务"}).first();
if ((await t1.count())>0) { await t1.click(); await sleep(1200); added = true; }
const t2 = page.locator("button",{hasText:"选择我的协议并添加任务"}).first();
if ((await t2.count())>0) { await t2.click(); await sleep(1800); added = true; }
ok("5 加协议下发任务", (await page.locator(".action-task-card").count())>=1, `cards=${await page.locator(".action-task-card").count()}`);

// 6. 任务卡片里改字段值
const cardInput = page.locator(".proto-field-table tbody input").first();
if ((await cardInput.count())>0) { await cardInput.fill("123"); await sleep(900); }
ok("6 任务字段可改 + 自动保存提示", (await page.locator("text=已自动保存").count())>0);

// 7. 运行用例
await page.locator("button",{hasText:"运行用例"}).first().click().catch(()=>{});
await sleep(8000);
const side = await page.locator(".case-side").innerText().catch(()=>"");
ok("7 运行用例产生结果", /通过|失败|共 \d+ 步|执行/.test(side), side.replace(/\s+/g," ").slice(0,70));

// 8. 报告页
await page.locator(".tabbar .tab",{hasText:"报告"}).first().click(); await sleep(2000);
const rpt = await page.locator("body").innerText();
ok("8 报告页有记录", /通过|失败|通过率|耗时/.test(rpt));

// 9. AI 面板
const ai = page.locator("button",{hasText:"AI 助手"}).first();
if ((await ai.count())>0) { await ai.click(); await sleep(1500); }
ok("9 AI 面板可开", (await page.locator("text=AI 智能设计中心").count())>0);
const modes = await page.locator("button",{hasText:/智能编排自动化用例|智能生成通信协议|智能架构整套产品/}).count();
ok("10 AI 三种模式都在", modes>=3, `${modes}`);
await page.keyboard.press("Escape"); await sleep(600);

// 11. 终端发送
await page.locator(".tabbar .tab",{hasText:"终端"}).first().click(); await sleep(1500);
ok("11 终端页可进入", (await page.locator("text=发送").count())>0);

ok("12 无 JS 报错", errs.length===0, errs.slice(0,3).join(" | "));
await page.screenshot({path:"D:/work/.Net/SScom2/smoke2.png"});
await b.close();
console.log(`\n结果：${pass}/${pass+fail} 通过`);
if (fails.length) console.log("失败项: " + fails.join(" | "));
