const { chromium, devices } = require('playwright');
const assert = require('node:assert/strict');
const fs = require('node:fs');

async function run(browser, base, mode) {
  const origin = new URL(base).origin;
  const options = mode === 'mobile' ? devices['Pixel 7'] : {viewport: {width: 1365, height: 900}};
  const context = await browser.newContext({...options, serviceWorkers: 'block'});
  const page = await context.newPage();
  page.setDefaultTimeout(15000);
  const result = {base, mode};
  const thirdParties = new Set();
  const blocked = [];
  const lookup = [];
  await context.route('**/*', async route => {
    const req=route.request();
    const url=new URL(req.url());
    if (url.protocol !== 'https:' || req.method() !== 'GET' ||
        /MigrationSample|migration-sample|SyntheticLetter/i.test(req.url() + (req.postData() || ''))) {
      let path=url.pathname;
      if (url.protocol==='mailto:' || path.includes('@')) path='[redacted]';
      const includesTestFields=/MigrationSample|migration-sample|SyntheticLetter/i.test(req.url() + (req.postData() || ''));
      blocked.push({host:url.hostname,method:req.method(),path,includesTestFields});
      return route.abort();
    }
    if (url.origin !== origin) thirdParties.add(url.hostname);
    if (url.hostname === 'represent.opennorth.ca') {
      const referrer=(await req.allHeaders()).referer || '';
      lookup.push({pathIsPostal: /^\/postcodes\/[A-Z0-9]{6}\/$/.test(url.pathname), referrer: referrer ? new URL(referrer).pathname : null});
    }
    return route.continue();
  });
  try {
    const response=await page.goto(base+'/join', {waitUntil:'domcontentloaded'});
    assert.equal(response.status(),200);
    const headers=await response.allHeaders();
    result.headers=Object.fromEntries(['referrer-policy','x-content-type-options','strict-transport-security','content-security-policy','x-robots-tag'].map(k=>[k,headers[k]||null]));
    result.canonical=await page.locator('link[rel=canonical]').getAttribute('href');
    assert.equal(await page.locator('#join-form').getAttribute('data-endpoint'),'');
    result.joinRecipient=await page.locator('#join-form').getAttribute('data-inbox');
    assert.equal(result.joinRecipient,'team@pauseaitoronto.info');
    await page.fill('[name=name]','MigrationSample');
    await page.fill('[name=email]','migration-sample@example.invalid');
    await page.fill('[name=note]','SyntheticLetter');
    await page.click('#join-go');
    await page.locator('#join-done').waitFor({state:'visible'});
    assert.match(await page.innerText('#join-text'),/SyntheticLetter/);
    result.join='draft prepared';
    await page.goto(base+'/write-to-your-mp',{waitUntil:'domcontentloaded'});
    await page.fill('#postal','M5V 2T6');
    const repResponse=page.waitForResponse(r=>r.url().startsWith('https://represent.opennorth.ca/postcodes/'),{timeout:12000}).catch(()=>null);
    await page.click('#find-btn');
    result.postalStatus=(await repResponse)?.status()||null;
    await page.waitForFunction(()=>!document.querySelector('#step-letter').hidden || !!document.querySelector('#find-status').textContent);
    result.postalMatched=await page.locator('#step-letter').isVisible();
    await page.goto(base+'/write-to-your-mp?riding=beaches-east-york',{waitUntil:'domcontentloaded'});
    await page.locator('#step-letter').waitFor({state:'visible'});
    await page.fill('#letter','SyntheticLetter');
    await page.click('#to-send');
    await page.locator('#step-send').waitFor({state:'visible'});
    const mail=new URL(await page.locator('#send-mailto').getAttribute('href'));
    assert.equal(mail.protocol,'mailto:');
    assert.match(mail.pathname,/@parl\.gc\.ca$/i);
    assert.equal(mail.searchParams.get('body'),'SyntheticLetter');
    result.mpDraft='recipient and body verified';
    result.composeHosts=await page.locator('#send-gmail,#send-outlook').evaluateAll(links=>links.map(l=>new URL(l.href).hostname));
    result.storage=await page.evaluate(async()=>({local:localStorage.length, session:sessionStorage.length, visibleCookies:document.cookie.length>0, indexedDB:(await indexedDB.databases()).length,cache:(await caches.keys()).length}));
    await page.goto(base+'/donate',{waitUntil:'domcontentloaded'});
    result.paymentHost=new URL(await page.locator('#give-btn').getAttribute('href')).hostname;
    assert.equal(result.paymentHost,'donate.stripe.com');
    await page.goto(base+'/',{waitUntil:'domcontentloaded'});
    const event=page.locator('a[href="https://luma.com/pauseaitoronto"]').first();
    result.eventHost=new URL(await event.getAttribute('href')).hostname;
    result.missing=(await page.goto(base+'/migration-check-missing-page',{waitUntil:'domcontentloaded'})).status();
    assert.equal(result.missing,404);
    result.cookies=(await context.cookies([base])).map(c=>c.name);
  } catch(e) {result.error=String(e.message).split('\n').slice(0,2).join(' ');}
  result.externalRequests=[...thirdParties]; result.lookup=lookup; result.blockedRequests=blocked;
  await context.close();
  return result;
}

(async()=>{
  const browser=await chromium.launch({channel:'chrome',headless:true});
  const results=[];
  try {
    for (const base of process.argv.slice(2)) {
      for (const mode of ['desktop','mobile']) results.push(await run(browser,base,mode));
    }
  } finally {await browser.close();}
  const json=JSON.stringify(results,null,2);
  if(process.env.RESULT_FILE) fs.writeFileSync(process.env.RESULT_FILE,json,{mode:0o600});
  console.log(json);
  if(results.some(r=>r.error || !r.postalMatched || r.blockedRequests.some(s=>s.includesTestFields)))process.exitCode=1;
})().catch(e=>{console.error(e.message);process.exitCode=1;});
