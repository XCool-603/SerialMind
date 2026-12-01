import { chromium } from "playwright";
const sleep=(ms)=>new Promise(r=>setTimeout(r,ms));
const b=await chromium.launch({channel:"msedge",headless:true});
const page=await (await b.newContext({viewport:{width:1440,height:900},locale:"zh-CN"})).newPage();
page.on("pageerror", e=>console.log("[pageerror]", e.message.slice(0,200)));
await page.goto("http://127.0.0.1:5399/",{waitUntil:"domcontentloaded",timeout:60000});
await sleep(3200);
await page.locator(".tabbar .tab",{hasText:"协议"}).first().click(); await sleep(1000);
await page.locator("text=点此添加通信协议").first().click(); await sleep(1200);

const info = await page.evaluate(() => {
  const dlg = document.querySelector(".dlg");
  if (!dlg) return { dlg: false };
  const rows = [...dlg.querySelectorAll(".dlg-row")].map(r => {
    const label = r.querySelector("label,span")?.textContent?.trim().slice(0,20);
    const input = r.querySelector("input,select");
    return { label, tag: input?.tagName, type: input?.type, value: input?.value };
  });
  const btns = [...dlg.querySelectorAll("button")].map(x => ({ t: (x.textContent||"").trim(), disabled: x.disabled }));
  const foot = [...dlg.querySelectorAll(".dlg-foot button")].map(x => ({ t: (x.textContent||"").trim(), disabled: x.disabled }));
  return { dlg: true, title: dlg.querySelector(".dlg-title")?.textContent, rows, btns: btns.slice(-4), foot };
});
console.log(JSON.stringify(info, null, 1));
await page.screenshot({path:"D:/work/.Net/SScom2/dlg-stuck.png"});
await b.close();
