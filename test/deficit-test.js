// Headless checks of the Calorie Deficit card (Firebase replaced by a stub; no real data).
// Burned = maintenance (BMR) + cardio; compared with eaten. Days with no food logged are left out of totals.
// Run: node test/deficit-test.js   (needs Google Chrome and playwright-core; set PLAYWRIGHT_CORE if needed)
const path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGE = 'file://' + path.join(__dirname, '..', 'index.html');

const ds = (n) => { const x = new Date(); x.setDate(x.getDate() - n); return x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0'); };
// Last 7 days (6 days ago .. today). BMR only recorded 6 days ago (1800) and 2 days ago (1850).
const DAYS = {
  6: { basal: 1800, cardio: 0,   eaten: 1500 },  // deficit 300
  5: {              cardio: 300, eaten: 1900 },  // maint 1800 (latest before) -> burned 2100, deficit 200
  4: {              cardio: 0,   eaten: 2300 },  // maint 1800 -> over by 500
  3: {              cardio: 0,   eaten: null },  // no food logged -> left out
  2: { basal: 1850, cardio: 0,   eaten: 1350 },  // deficit 500
  1: {              cardio: 200, eaten: 1650 },  // maint 1850 -> burned 2050, deficit 400
  0: {              cardio: 300, eaten: 1700 },  // today: 1850 + 300 - 1700 = 450
};
const EXPECT_TOTAL = 300 + 200 - 500 + 500 + 400 + 450; // 1350
const stub = (opts) => `
(() => {
  const ds = ${ds.toString()};
  const DAYS = ${JSON.stringify(DAYS)};
  const P = { basalByDate: {}, activityByDate: {}, foodDataByDate: {}, weightByDate: { [ds(0)]: 176 }, weightLiftedByDate: {}, workoutDataByDate: {}, workoutTypes: {}, customFoods: {} };
  for (const [n, d] of Object.entries(DAYS)) {
    const date = ds(+n);
    if (${opts.todayUnlogged ? 'true' : 'false'} && +n === 0) { if (d.cardio) P.activityByDate[date] = d.cardio; continue; }
    if (d.basal) P.basalByDate[date] = d.basal;
    if (d.cardio) P.activityByDate[date] = d.cardio;
    if (d.eaten != null) P.foodDataByDate[date] = { meal: { name: 'Meal', calories: d.eaten, quantity: 1, totalCalories: d.eaten } };
  }
  ${opts.longHistory ? "for (let n = 7; n < 120; n++) { const date = ds(n); P.foodDataByDate[date] = { meal: { name: 'Meal', calories: 1600, quantity: 1, totalCalories: 1600 } }; }" : ''}
  const user = { uid: 'u1', email: 't@example.com' };
  const auth = { onAuthStateChanged(cb) { setTimeout(() => cb(user), 10); return () => {}; }, signOut: () => Promise.resolve(), currentUser: user };
  const docRef = (p) => ({ collection: (n) => colRef(p + '/' + n),
    get: () => Promise.resolve(p.endsWith('/progress/data') ? { exists: true, data: () => JSON.parse(JSON.stringify(P)) }
      : { exists: true, data: () => ({ age: 30, heightFt: 5, heightIn: 10, weight: 176, bmr: 1900 }) }),
    set: () => Promise.resolve(), update: () => Promise.resolve(), delete: () => Promise.resolve() });
  const colRef = (p) => ({ doc: (id) => docRef(p + '/' + id), get: () => Promise.resolve({ forEach() {} }) });
  window.firebase = { initializeApp() {}, auth: () => auth, firestore: () => ({ collection: (n) => colRef(n) }) };
})();`;

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const fails = [];
  const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail)}`); };
  const open = async (opts = {}) => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    page.__errors = [];
    page.on('pageerror', (e) => page.__errors.push(e.message));
    await page.route(/gstatic\.com\/firebasejs\//, (r) => r.fulfill({ contentType: 'text/javascript', body: /firebase-app-compat\.js/.test(r.request().url()) ? stub(opts) : '' }));
    await page.goto(PAGE, { waitUntil: 'load' });
    await page.waitForFunction(() => document.querySelector('#mobileDeficitSummary .sum-range'), null, { timeout: 15000 });
    // the app records today's BMR from the profile when it loads; put the test's numbers back and redraw
    await page.evaluate((todayBasal) => { if (todayBasal) basalByDate[todayStr()] = todayBasal; else delete basalByDate[todayStr()]; renderDeficit(); }, null);
    return { ctx, page };
  };
  const state = (page) => page.evaluate(() => {
    const rows = mobileTotalChart.$rows;
    return {
      labels: mobileTotalChart.data.labels, maint: mobileTotalChart.data.datasets[0].data, cardio: mobileTotalChart.data.datasets[1].data,
      eaten: mobileTotalChart.data.datasets[2].data, rows,
      eatenColors: rows.map((r, i) => mobileTotalChart.data.datasets[2].backgroundColor({ chart: mobileTotalChart, dataIndex: i })),
      today: document.getElementById('mobileDeficitToday').innerText.replace(/\s+/g, ' ').trim(),
      todayClass: (document.querySelector('#mobileDeficitToday .rc-total') || {}).className,
      summary: document.getElementById('mobileDeficitSummary').textContent.replace(/\s+/g, ' ').trim(),
      summaryGood: !!document.querySelector('#mobileDeficitSummary .deficit-good'),
      active: [...document.querySelectorAll('#mobile-slide-2 .seg-btn.active')].map(b => b.dataset.range),
      desktopSummary: document.getElementById('deficitSummary').textContent.replace(/\s+/g, ' ').trim(),
      colors: deficitColors,
    };
  });
  try {
    let { ctx, page } = await open();
    await page.evaluate(() => { try { localStorage.removeItem('deficitRange'); } catch (e) {} deficitRange = '7'; renderDeficit(); });
    let s = await state(page);
    check('7 days: one bar group per day, oldest first', s.labels.length === 7 && s.labels[0] === s.rows[0].date && s.rows[6].date === s.rows[6].label, s.labels);
    check('maintenance fills unrecorded days from the latest BMR before them', JSON.stringify(s.maint) === JSON.stringify([1800, 1800, 1800, 1800, 1850, 1850, 1850]), s.maint);
    check('cardio comes from logged activity', JSON.stringify(s.cardio) === JSON.stringify([0, 300, 0, 0, 0, 200, 300]), s.cardio);
    check('the day with no food has no eaten bar', s.eaten[3] === null && s.eaten.filter(v => v === null).length === 1, s.eaten);
    check('eaten bars are green when under and red when over', s.eatenColors[0] === s.colors.under && s.eatenColors[2] === s.colors.over && s.eatenColors[6] === s.colors.under, s.eatenColors);
    check("today's receipt: 1,850 + 300 − 1,700 = 450 deficit (green)",
      /Maintenance 1,850/.test(s.today) && /Cardio \+300/.test(s.today) && /Eaten −1,700/.test(s.today) && /Deficit today ✓ 450/.test(s.today) && /deficit-good/.test(s.todayClass), s.today);
    check(`7-day total is ${EXPECT_TOTAL.toLocaleString()} kcal deficit, unlogged day left out`,
      s.summary.includes(`${EXPECT_TOTAL.toLocaleString()} calorie deficit`) && s.summaryGood && /Under on 5 of 6 logged days/.test(s.summary) && /1 day with no food logged left out/.test(s.summary), s.summary);
    check('fat equivalent shown (1,350 / 3,500 ≈ 0.4 lb)', /≈ 0\.4 lb of fat/.test(s.summary), s.summary);
    check('desktop card shows the same summary', s.desktopSummary === s.summary, s.desktopSummary);
    check('7 days is selected', JSON.stringify(s.active) === '["7"]', s.active);

    await page.evaluate(() => showSlide(1));
    await page.waitForTimeout(450);
    await page.click('#mobile-slide-2 .seg-btn[data-range="30"]');
    s = await state(page);
    check('30 days: 30 bars, same total (no other food logged)', s.labels.length === 30 && s.summary.startsWith('Last 30 days') && s.summary.includes(`${EXPECT_TOTAL.toLocaleString()} calorie deficit`), [s.labels.length, s.summary]);
    check('the chosen range is remembered on this device', await page.evaluate(() => localStorage.getItem('deficitRange')) === '30');

    // an over day in the tooltip footer
    const footer = await page.evaluate(() => { const i = mobileTotalChart.$rows.findIndex(r => r.logged && r.deficit < 0);
      return mobileTotalChart.options.plugins.tooltip.callbacks.footer([{ chart: mobileTotalChart, dataIndex: i }]); });
    check('tooltip says "Over by 500 calories" on the over day', footer === 'Over by 500 calories', footer);

    // light theme recolors
    await page.evaluate(() => applyTheme('light'));
    s = await state(page);
    check('light theme uses its own colors', s.colors.under === '#10b981' && s.colors.over === '#ef4444', s.colors);
    check('no page errors', page.__errors.length === 0, page.__errors);
    await ctx.close();

    // today with no food logged
    ({ ctx, page } = await open({ todayUnlogged: true }));
    await page.evaluate(() => { deficitRange = '7'; renderDeficit(); });
    s = await state(page);
    check('no food yet today: shows room left (maintenance + cardio)', /Room left today 2,150/.test(s.today) && /No food logged yet today/.test(s.today), s.today);
    await ctx.close();

    // long history in "All": one bar per week
    ({ ctx, page } = await open({ longHistory: true }));
    await page.evaluate(() => { deficitRange = 'all'; defaultTimescale = 'day'; renderDeficit(); });
    s = await state(page);
    const mondays = s.rows.every(r => new Date(r.date + 'T12:00:00').getDay() === 1);
    check('All with 4 months of data: weekly bars starting on Mondays', s.rows.length >= 16 && s.rows.length <= 19 && mondays && s.rows[0].bucket === 'week', [s.rows.length, s.rows[0]]);
    check('All summary counts every logged day', /All time/.test(s.summary) && /of 119 logged days/.test(s.summary), s.summary);
    check('no page errors (long history)', page.__errors.length === 0, page.__errors);
    await ctx.close();
  } finally {
    await browser.close();
  }
  console.log(fails.length ? `${fails.length} failed` : 'all passed');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
