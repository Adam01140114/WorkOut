// The Metrics tab (between Nutrition and Profile) and the desktop Metrics section, in headless Chrome through the
// Mac's own server: the 4th tab, empty cards for a new account, then made-up data with known answers: elliptical
// calories per minute up 14% ("Working harder"), treadmill calories per minute down only because of weight loss
// (Effort held), a lift getting stronger and one losing strength (estimated max), the weight trend, food averages,
// the 4-week glance, chart views, machine and lift picks, the time range, 320px phones, light theme, desktop.
// Throwaway data folder and account; nothing goes to Google or Firebase.
// Run: node test/metrics-test.js   (needs Google Chrome and playwright-core; SHOTS=dir saves screenshots)
const fs = require('fs');
const os = require('os');
const path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'workout-metrics-test-'));
process.env.DATA_DIR = DATA;
process.env.RATE_LIMIT_SCALE = '20';
const { start } = require('../server/server.js');
const SHOTS = process.env.SHOTS || '';

(async () => {
  const server = await start(0, '127.0.0.1');
  const ORIGIN = `http://127.0.0.1:${server.address().port}/`;
  const fails = [];
  const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail)}`); };
  const shot = async (page, name, full) => { if (SHOTS) { await page.waitForTimeout(400); await page.screenshot({ path: path.join(SHOTS, name + '.png'), fullPage: !!full }); } };
  await fetch(ORIGIN + 'api/auth/signup', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Workout-Client': '1' }, body: JSON.stringify({ email: 'metrics@example.com', password: 'metricspass1' }) });

  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const open = async (viewport, mobile) => {
    const ctx = await browser.newContext({ viewport, isMobile: mobile, hasTouch: mobile });
    const page = await ctx.newPage();
    page.__errors = []; page.__outside = [];
    page.on('pageerror', (e) => page.__errors.push(e.message));
    page.on('dialog', (d) => d.accept());
    await ctx.route(/gstatic\.com\/firebasejs\/|googleapis\.com|firebaseio\.com|firebaseapp\.com|anthropic\.com/, (r) => { page.__outside.push(r.request().url()); r.abort(); });
    return { ctx, page };
  };
  const visible = (page, id) => page.evaluate((id) => { const e = document.getElementById(id); if (!e || e.classList.contains('hidden')) return false; for (let x = e; x; x = x.parentElement) if (getComputedStyle(x).display === 'none') return false; return true; }, id);
  const signIn = async (page) => {
    await page.goto(ORIGIN);
    await page.waitForFunction(() => !document.getElementById('authModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#loginEmail', 'metrics@example.com');
    await page.fill('#loginPassword', 'metricspass1');
    await page.click('#loginBtn');
  };
  const waitApp = async (page) => {
    await page.waitForFunction(() => !document.getElementById('appContent').classList.contains('hidden') && typeof userProfile !== 'undefined' && userProfile, null, { timeout: 15000 });
    await page.waitForTimeout(600);
    if (await visible(page, 'weightLoggingModal')) await page.click('#closeWeightModal');
  };
  const tab = async (page, n) => {
    for (let i = 0; i < 5; i++) {
      await page.click(`.mobile-indicator:nth-child(${n})`);
      await page.waitForTimeout(500);
      if (await page.evaluate((n) => document.getElementById('mobile-slide-' + n).classList.contains('active'), n)) return;
    }
    throw new Error('tab ' + n + ' would not open');
  };
  const M = '#mobile-slide-3';
  const card = (id) => `${M} [data-metrics-card="${id}"]`;
  const text = (page, sel) => page.$eval(sel, (e) => e.innerText).then(t => t.replace(/\s+/g, ' ').trim());

  try {
    let { ctx, page } = await open({ width: 390, height: 844 }, true);
    await signIn(page);
    await page.waitForFunction(() => !document.getElementById('profileModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#setupAge', '35'); await page.fill('#setupHeightFt', '5'); await page.fill('#setupHeightIn', '11'); await page.fill('#setupWeight', '200');
    await page.click('#saveProfileBtn');
    await waitApp(page);

    // ---- the tab bar: Activity, Nutrition, Metrics, Profile
    const tabs = await page.$$eval('.mobile-indicator', (els) => els.map(e => e.getAttribute('aria-label')));
    check('the tab bar is Activity, Nutrition, Metrics, Profile', JSON.stringify(tabs) === '["Activity","Nutrition","Metrics","Profile"]', tabs);
    await tab(page, 3);
    check('the Metrics tab opens with its title', (await page.textContent('#mobileTitle')) === 'Metrics');
    const emptyCards = await page.$$eval(`${M} .metrics-empty`, (els) => els.length);
    check('a new account sees an empty note on each card (glance, cardio, strength, food)', emptyCards === 4, emptyCards);
    check('body weight shows the profile weigh-in', /200/.test(await text(page, card('body'))));
    await shot(page, '01-metrics-empty');
    await tab(page, 4);
    check('Profile is now the 4th tab and still fills in', (await page.textContent('#mobileTitle')) === 'Profile' && await visible(page, 'profileEmail'));

    // ---- made-up data with known answers
    await page.evaluate(() => {
      const t = todayStr(), day = (n) => shiftDay(t, -n);
      workoutDataByDate = {}; weightLiftedByDate = {}; activityByDate = {}; weightByDate = {}; foodDataByDate = {};
      const add = (d, key, e) => {
        const w = workoutDataByDate[d] || (workoutDataByDate[d] = {});
        const c = w[key] || (w[key] = { calories: 0, workouts: [] });
        c.calories += e.calories; c.workouts.push(e);
        activityByDate[d] = (activityByDate[d] || 0) + e.calories;
      };
      // elliptical: 4 sessions at 7 cal/min, then 4 at 8 cal/min (30 min each), a week apart
      for (let i = 0; i < 8; i++) add(day(56 - i * 7), 'elliptical', { m: 30, calories: i < 4 ? 210 : 240, at: new Date(Date.now() - (56 - i * 7) * 864e5).toISOString() });
      // treadmill: same speed, incline and time, but the person weighs less each time (calories follow the formula)
      [220, 216, 212, 200, 196, 192].forEach((w, i) => add(day(60 - i * 5), 'treadmill', { w, s: 3.5, g: 7.5, m: 30, calories: Math.round(calcTreadmillKcal(w, 3.5, 7.5, 30)) }));
      // lifting: Bench Press getting stronger, Squat losing strength (2 sets a day)
      const lift = (d, name, weight, reps, n) => { const x = weightLiftedByDate[d] || (weightLiftedByDate[d] = {}); x[name + '_' + d + '_' + n] = { workoutName: name, weight, reps, timestamp: d + 'T1' + n + ':00:00.000Z' }; };
      [135, 135, 140, 150, 155, 160].forEach((w, i) => { lift(day(40 - i * 6), 'Bench Press', w, 8, 1); lift(day(40 - i * 6), 'Bench Press', w - 20, 10, 2); });
      [225, 225, 230, 205, 200, 200].forEach((w, i) => { lift(day(41 - i * 6), 'Squat', w, 5, 1); });
      // weight: 200 -> 196 over the last 28 days, every 2 days
      for (let i = 0; i <= 14; i++) weightByDate[day(28 - i * 2)] = +(200 - i * (4 / 14)).toFixed(1);
      weightByDate[day(60)] = 205;
      // food: 10 days at 1,800
      for (let i = 0; i < 10; i++) foodDataByDate[day(i * 2)] = { f1: { name: 'Food', calories: 1800, quantity: 1, totalCalories: 1800 } };
      saveUserData(); updateCharts();
    });
    await tab(page, 3);
    await page.waitForTimeout(300);

    // glance: last 28 days vs the 28 before
    const expGlance = await page.evaluate(() => { const t = todayStr(); return { now: metricsWindow(shiftDay(t, -27), t), before: metricsWindow(shiftDay(t, -55), shiftDay(t, -28)) }; });
    const glance = await text(page, card('glance'));
    check('At a glance: weekly lifting sets and workout days, with arrows', glance.includes(`Lifting sets ${(expGlance.now.sets / 4).toLocaleString(undefined, { minimumFractionDigits: 1, maximumFractionDigits: 1 })} a week`) &&
      /Workout days [\d.]+ a week/.test(glance) && /[▲▼≈]/.test(glance), { glance, expGlance });

    // cardio: the most recent machine is picked first (elliptical, last session 7 days ago)
    let cardio = await text(page, card('cardio'));
    check('Cardio picks the machine used most recently (Elliptical)', (await page.getAttribute(`${card('cardio')} [data-metrics-cardio="elliptical"]`, 'aria-pressed')) === 'true');
    check('elliptical: 8.0 calories per minute, up 14%', /Calories per minute 8\.0 ▲ 14%/.test(cardio), cardio);
    check('says "Working harder: 14% more calories per minute than your 4 sessions before."', (await text(page, `${card('cardio')} [data-metrics-verdict]`)) === 'Working harder: 14% more calories per minute than your 4 sessions before.');
    const effortExp = (8 * 200 / (3.5 * (196 / 2.2046))).toFixed(1);
    check('Effort uses the weight on each day (no weight saved with elliptical sessions)', cardio.includes(`Effort ${effortExp} MET`), { cardio, effortExp });
    check('the stats: 8 sessions, 4.0 h, best 8.0 cal/min, 30 min average', /Sessions 8/.test(cardio) && /Total time 4\.0 h/.test(cardio) && /Best 8\.0 cal\/min/.test(cardio) && /Average session 30 min/.test(cardio), cardio);
    let pts = await page.evaluate(() => { const ch = METRICS.charts[0]; return { n: ch.data.datasets[0].data.length, label: ch.data.datasets[0].label, avg: ch.data.datasets[1] && ch.data.datasets[1].label, last: ch.data.datasets[0].data.slice(-1)[0] }; });
    check('the chart has a point per session and a 5-session average', pts.n === 8 && pts.label === 'Calories per minute' && pts.avg === 'Average of 5' && pts.last === 8, pts);
    await page.evaluate(() => document.querySelector('#mobile-slide-3 [data-metrics-card="cardio"]').scrollIntoView({ block: 'start' }));
    await shot(page, '02-metrics-cardio-elliptical');
    await page.click(`${card('cardio')} [data-metrics-seg="cardioView"] [data-value="effort"]`);
    pts = await page.evaluate(() => METRICS.charts[0].data.datasets[0].label);
    check('the Effort button switches the chart', pts === 'Effort' && (await page.getAttribute(`${card('cardio')} [data-value="effort"]`, 'aria-pressed')) === 'true', pts);

    // treadmill: calories per minute down 9%, but only because of weight loss
    await page.click(`${card('cardio')} [data-metrics-cardio="treadmill"]`);
    cardio = await text(page, card('cardio'));
    const verdict = await text(page, `${card('cardio')} [data-metrics-verdict]`);
    check('treadmill: calories per minute down, Effort the same', /Calories per minute [\d.]+ ▼ \d+%/.test(cardio) && /MET ≈ same/.test(cardio), cardio);
    check('and it says the drop comes from weighing less', /^Easier lately: \d+% fewer calories per minute than your 3 sessions before\. For your weight, your effort held up/.test(verdict), verdict);
    const views = await page.$$eval(`${card('cardio')} [data-metrics-seg="cardioView"] button`, (b) => b.map(x => x.textContent));
    check('treadmill views: Cal/min, Effort, Speed, Incline', JSON.stringify(views) === '["Cal/min","Effort","Speed","Incline"]', views);
    await page.click(`${card('cardio')} [data-value="speed"]`);
    check('Speed chart: 3.5 mph each time', await page.evaluate(() => METRICS.charts[0].data.datasets[0].data.every(v => v === 3.5)));

    // strength
    let strength = await text(page, card('strength'));
    check('Strength picks the lift done most recently (Bench Press)', (await page.getAttribute(`${card('strength')} [data-metrics-lift="Bench Press"]`, 'aria-pressed')) === 'true', strength);
    const benchExp = Math.round([150, 155, 160].reduce((t, w) => t + w * (1 + 8 / 30), 0) / 3);
    check(`bench: estimated max ${benchExp} lb, up`, strength.includes(`Estimated max ${benchExp.toLocaleString()} lb ▲`), { strength, benchExp });
    check('says "Getting stronger at Bench Press"', /^Getting stronger at Bench Press: estimated max up \d+% on your 3 sessions before\.$/.test(await text(page, `${card('strength')} [data-metrics-verdict]`)));
    check('best set and days lifted', /Days lifted 6/.test(strength) && /Best set 160 lb × 8/.test(strength) && /Total reps 108/.test(strength), strength);
    await page.click(`${card('strength')} [data-metrics-lift="Squat"]`);
    check('squat: "Losing strength at Squat"', /^Losing strength at Squat: estimated max down \d+% on your 3 sessions before\.$/.test(await text(page, `${card('strength')} [data-metrics-verdict]`)));
    await page.click(`${card('strength')} [data-metrics-seg="liftView"] [data-value="volume"]`);
    check('Volume chart: weight × reps each day', await page.evaluate(() => { const ch = METRICS.charts[1]; return ch.data.datasets[0].label === 'Volume' && ch.data.datasets[0].data[0] === 1125; }));
    await page.evaluate(() => document.querySelector('#mobile-slide-3 [data-metrics-card="strength"]').scrollIntoView({ block: 'start' }));
    await shot(page, '03-metrics-strength-squat');

    // body + food
    const body = await text(page, card('body'));
    const rate = await page.evaluate(() => weightTrend(30));
    check('Body weight: now 196, down 4 lb in 30 days (from the weigh-in 28 days ago, not 60), losing about 1.0 lb a week', /Now 196\.0 lb/.test(body) && /Last 30 days −4\.0 lb/.test(body) && /Since your first weigh-in \([^)]+\) −9\.0 lb/.test(body) && /Losing about 1\.0 lb a week over the last 30 days\./.test(body) && Math.abs(rate + 1) < 0.05, { body, rate });
    const food = await text(page, card('food'));
    check('Food: 10 of 30 days, 1,800 eaten a day', /Days with food logged 10 of 30/.test(food) && /Eaten a day 1,800 cal/.test(food), food);
    await page.evaluate(() => document.querySelector('#mobile-slide-3 [data-metrics-card="body"]').scrollIntoView({ block: 'start' }));
    await shot(page, '04-metrics-body-food');

    // range: 30 days keeps only recent sessions
    await page.click(`${M} [data-metrics-seg="range"] [data-value="30"]`);
    await page.click(`${card('cardio')} [data-metrics-cardio="elliptical"]`);
    cardio = await text(page, card('cardio'));
    check('30 days: only the elliptical sessions in the last 30 days', /Sessions 4/.test(cardio), cardio);
    check('the range is remembered', await page.evaluate(() => localStorage.getItem('metricsRange') === '30'));
    await page.click(`${M} [data-metrics-seg="range"] [data-value="all"]`);

    // new data shows right away
    await page.evaluate(() => { const d = todayStr(); const w = workoutDataByDate[d] || (workoutDataByDate[d] = {}); w.elliptical = { calories: 300, workouts: [{ m: 30, calories: 300, at: new Date().toISOString() }] }; activityByDate[d] = 300; updateCharts(); });
    check('a new session updates the tab right away', /Sessions 9/.test(await text(page, card('cardio'))));

    // ---- small phones, light theme
    await page.setViewportSize({ width: 320, height: 700 });
    await page.waitForTimeout(400);
    const over = await page.evaluate(() => { const s = document.getElementById('mobile-slide-3'); return [...s.querySelectorAll('*')].filter(el => { const r = el.getBoundingClientRect(); return r.width && (r.right > 321 || r.left < -1) && !el.closest('.metrics-picks'); }).map(el => el.className || el.tagName).slice(0, 5); });
    check('320px wide: nothing sticks out', over.length === 0, over);
    await page.evaluate(() => applyTheme('light'));
    await page.evaluate(() => document.getElementById('mobile-slide-3').scrollTop = 0);
    await shot(page, '05-metrics-320-light');
    await page.evaluate(() => applyTheme('dark'));
    check('phone: no page errors', page.__errors.length === 0, page.__errors);
    check('phone: nothing went to Google or Firebase', page.__outside.length === 0, page.__outside);
    await ctx.close();

    // ---- desktop
    ({ ctx, page } = await open({ width: 1280, height: 900 }, false));
    await signIn(page);
    await waitApp(page);
    await page.waitForTimeout(500);
    const D = '.desktop-container [data-metrics-root]';
    check('desktop: the Metrics section shows all six cards', (await page.$$(`${D} [data-metrics-card]`)).length === 6);
    const dc = await page.evaluate(() => METRICS.charts.map(c => c.canvas.offsetHeight));
    check('desktop: with both charts drawn, taller than on the phone', dc.length === 2 && dc.every(h => h >= 270), dc);
    check('desktop: the data saved on the phone is there', /Working harder/.test(await text(page, `${D} [data-metrics-card="cardio"]`)) || /Sessions 9/.test(await text(page, `${D} [data-metrics-card="cardio"]`)));
    await page.evaluate(() => document.querySelector('.desktop-container [data-metrics-card="cardio"]').scrollIntoView({ block: 'start' }));
    await shot(page, '06-desktop-metrics');
    check('desktop: no page errors', page.__errors.length === 0, page.__errors);
    await ctx.close();
  } catch (e) {
    console.error(e);
    fails.push('crashed');
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(DATA, { recursive: true, force: true });
    console.log(fails.length ? `\n${fails.length} FAILED: ${fails.join('; ')}` : '\nAll metrics checks passed.');
    process.exit(fails.length ? 1 : 0);
  }
})();
