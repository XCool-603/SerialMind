import { chromium } from "playwright";
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const b=await chromium.launch({channel:"msedge",headless:true});
const page=await (await b.newContext({viewport:{width:1440,height:900},locale:"zh-CN"})).newPage();
page.on("pageerror", e=>console.log("[pageerror]", e.message.slice(0,200)));
await page.goto("http://127.0.0.1:5399/",{waitUntil:"domcontentloaded",timeout:60000});
await sleep(3200);
await page.locator(".tabbar .tab",{hasText:"协议"}).first().click(); await sleep(1000);
await page.locator("text=点此添加通信协议").first().click(); await sleep(1000);

const footCls = await page.locator(".dlg-foot button").evaluateAll(els => els.map(e => ({ t: (e.textContent||"").trim(), cls: e.className, disabled: e.disabled })));
console.log("底部按钮:", JSON.stringify(footCls));

await page.locator(".dlg input").first().fill("冒烟协议A");
await sleep(300);
const createBtn = page.locator(".dlg-foot button", { hasText: "创建" }).first();
console.log("创建按钮数:", await createBtn.count());
await createBtn.click();
await sleep(2000);
console.log("对话框还在吗:", await page.locator(".dlg").count());
console.log("侧栏:", (await page.locator(".sidebar").innerText()).replace(/\s+/g," ").slice(0,100));
await page.screenshot({path:"D:/work/.Net/SScom2/create-result.png"});
await b.close();
