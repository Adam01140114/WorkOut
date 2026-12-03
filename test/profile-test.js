// Headless checks of the Profile screen's "Your details" form (Firebase replaced by a stub; no real data).
// Run: node test/profile-test.js   (needs Google Chrome and playwright-core; set PLAYWRIGHT_CORE if needed)
const path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGE = 'file://' + path.join(__dirname, '..', 'index.html');

const STUB = `
(() => {
  const ds = (x) => x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
  const today = ds(new Date());
  const P = { weightByDate: { [today]: 176 }, basalByDate: {}, activityByDate: {}, foodDataByDate: {}, weightLiftedByDate: {}, workoutDataByDate: {},
              workoutTypes: {}, customFoods: {}, currentTheme: 'dark', defaultTimescale: 'day' };
  window.__updates = [];
  const user = { uid: 'u1', email: 'pat@example.com' };
  const auth = { onAuthStateChanged(cb) { setTimeout(() => cb(user), 10); return () => {}; }, signOut: () => Promise.resolve(), currentUser: user };
  const docRef = (p) => ({ collection: (n) => colRef(p + '/' + n),
    get: () => Promise.resolve(p.endsWith('/progress/data') ? { exists: true, data: () => JSON.parse(JSON.stringify(P)) }
      : { exists: true, data: () => ({ age: 30, heightFt: 5, heightIn: 10, weight: 176, bmr: 1765 }) }),
    set: () => Promise.resolve(), update: (d) => { window.__updates.push([p, JSON.parse(JSON.stringify(d))]); return Promise.resolve(); },
    delete: () => Promise.resolve() });
  const colRef = (p) => ({ doc: (id) => docRef(p + '/' + id), get: () => Promise.resolve({ forEach() {} }) });
  window.firebase = { initializeApp() {}, auth: () => auth, firestore: () => ({ collection: (n) => colRef(n) }) };
})();`;

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const fails = [];
  const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail)}`); };
  try {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route(/gstatic\.com\/firebasejs\//, (r) => r.fulfill({ contentType: 'text/javascript', body: /firebase-app-compat\.js/.test(r.request().url()) ? STUB : '' }));
    await page.goto(PAGE, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof userProfile !== 'undefined' && userProfile && document.getElementById('profileAge').value, null, { timeout: 15000 });
    await page.click('.mobile-indicator:nth-child(4)');
    await page.waitForTimeout(450);
    const form = () => page.evaluate(() => ({
      age: profileAge.value, ft: profileHeightFt.value, inch: profileHeightIn.value, weight: profileWeight.value,
      theme: profileTheme.value, timescale: profileTimescale.value, saveDisabled: saveProfileDetails.disabled,
      meta: profileMeta.textContent, error: profileDetailsError.classList.contains('hidden') ? '' : profileDetailsError.textContent,
      success: profileDetailsSuccess.classList.contains('hidden') ? '' : profileDetailsSuccess.textContent }));

    let f = await form();
    check('Profile shows age, height and weight without opening Settings',
      f.age === '30' && f.ft === '5' && f.inch === '10' && f.weight === '176' && await page.isVisible('#profileAge') && await page.isVisible('#profileWeight'), f);
    check('Profile shows theme and chart grouping', f.theme === 'dark' && f.timescale === 'day', f);
    check('Save is off until something changes', f.saveDisabled === true);
    check('no Settings button needed on the Profile screen', !(await page.$('#mobileOpenSettings')));

    // edit weight, switch tabs and back: the edit survives
    await page.fill('#profileWeight', '170');
    check('changing a field turns Save on', (await form()).saveDisabled === false);
    await page.click('.mobile-indicator:nth-child(1)'); await page.waitForTimeout(450);
    await page.click('.mobile-indicator:nth-child(4)'); await page.waitForTimeout(450);
    check('switching tabs keeps an unsaved edit', (await form()).weight === '170');

    await page.click('#saveProfileDetails');
    await page.waitForFunction(() => !profileDetailsSuccess.classList.contains('hidden'), null, { timeout: 5000 });
    f = await form();
    const upd = await page.evaluate(() => window.__updates.filter(([p]) => p === 'users/u1').pop());
    const expectBmr = await page.evaluate(() => Math.round(calcBMR(30, 170, 5, 10)));
    check('Save writes the new weight and BMR to your profile', upd && upd[1].weight === 170 && Math.round(upd[1].bmr) === expectBmr, upd);
    check('the profile card and today\'s maintenance use the new BMR',
      f.meta === `BMR ${expectBmr.toLocaleString()} calories/day · 170 lb` && await page.evaluate((b) => basalByDate[todayStr()] === b, expectBmr), [f.meta, expectBmr]);
    check('after saving: "Saved ✓" and Save is off again', f.success === 'Saved ✓' && f.saveDisabled === true, f);

    // validation
    await page.fill('#profileAge', '');
    await page.click('#saveProfileDetails');
    await page.waitForTimeout(200);
    f = await form();
    check('a blank age shows an error and nothing is saved', /fill in age, height and weight/.test(f.error) && await page.evaluate(() => userProfile.age === 30), f.error);
    await page.fill('#profileAge', '30');
    await page.fill('#profileHeightIn', '14');
    await page.click('#saveProfileDetails');
    await page.waitForTimeout(200);
    check('inches over 11 are refused', /between 0 and 11/.test((await form()).error));
    await page.fill('#profileHeightIn', '10');

    // theme from the Profile screen
    await page.selectOption('#profileTheme', 'light');
    await page.click('#saveProfileDetails');
    await page.waitForFunction(() => !profileDetailsSuccess.classList.contains('hidden'), null, { timeout: 5000 });
    check('switching the theme here applies light mode', await page.evaluate(() => document.documentElement.dataset.theme === 'light' && currentTheme === 'light'));

    // the Settings dialog (desktop) still saves, and the Profile screen follows
    await page.evaluate(() => showSettings());
    await page.fill('#settingsWeight', '168');
    await page.click('#saveSettings');
    await page.waitForFunction(() => document.getElementById('settingsModal').classList.contains('hidden'), null, { timeout: 5000 });
    f = await form();
    check('saving from the Settings dialog updates the Profile screen', f.weight === '168' && /168 lb/.test(f.meta), f);
    check('no page errors', errors.length === 0, errors);
    await ctx.close();
  } finally {
    await browser.close();
  }
  console.log(fails.length ? `${fails.length} failed` : 'all passed');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
