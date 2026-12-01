// Headless check of the streak calendar (Firebase replaced by a stub; no real data). The clock is fixed at
// Friday, Nov 20, 2026, noon. Workout days: Aug 3 (the first ever), Oct 5, Nov 14 (Sat), 15 (Sun), 18, 19, 20.
// Nov 10 has hiking with 0 calories and "Add calories" activity only: not a workout day (same rule as the streak).
//   - opens from the streak card and its Calendar button (phone and desktop), not from the Goal stat
//   - orange days, streak runs joined within a week row, today ringed, future days disabled
//   - month totals, what you did on a day (your cardio names), back to the first workout's month, no further;
//     swipe changes months; Escape and tapping outside close it
//   - centered, no sideways spill, square day cells at 320 and 390 px
// Run: node test/streak-calendar-test.js   (needs Google Chrome and playwright-core; set PLAYWRIGHT_CORE if needed)
const path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGE = 'file://' + path.join(__dirname, '..', 'index.html');

const STUB = `
(() => {
  const set = (name, weight, reps, i) => ({ workoutName: name, weight, reps, timestamp: '2026-01-01T00:00:0' + i + 'Z' });
  const progress = {
    weightByDate: { '2026-11-20': 176 }, basalByDate: { '2026-11-20': 1800 },
    activityByDate: { '2026-11-10': 400 },
    workoutDataByDate: {
      '2026-11-19': { treadmill: { calories: 300.4 }, elliptical: { calories: 250 } },
      '2026-11-15': { stairs: { calories: 200 } },
      '2026-11-10': { hiking: { calories: 0 } },
    },
    weightLiftedByDate: {
      '2026-11-20': { a: set('Bench Press', 135, 10, 1), b: set('Bench Press', 135, 8, 2) },
      '2026-11-18': { c: set('Squat', 185, 5, 3) },
      '2026-11-14': { d: set('Deadlift', 225, 3, 4) },
      '2026-10-05': { e: set('Squat', 175, 5, 5) },
      '2026-08-03': { f: set('Bench Press', 115, 10, 6) },
    },
    workoutTypes: { 'Bench Press': { name: 'Bench Press', icon: '🏋️' }, 'Squat': { name: 'Squat', icon: '🏋️' }, 'Deadlift': { name: 'Deadlift', icon: '🏋️' } },
    cardioCustom: { elliptical: { name: 'Cross Trainer' } },
    streakData: { goal: 5 },
  };
  const user = { uid: 'u1', email: 'tester@example.com' };
  const auth = { onAuthStateChanged(cb) { setTimeout(() => cb(user), 10); return () => {}; }, signOut: () => Promise.resolve(),
    signInWithEmailAndPassword: () => Promise.resolve({ user }), currentUser: user };
  const docRef = (p) => ({
    collection: (n) => colRef(p + '/' + n),
    get: () => Promise.resolve(p.endsWith('/progress/data') ? { exists: true, data: () => JSON.parse(JSON.stringify(progress)) }
      : { exists: true, data: () => ({ age: 30, heightFt: 5, heightIn: 10, weight: 176, bmr: 1800 }) }),
    set: () => Promise.resolve(), update: () => Promise.resolve(), delete: () => Promise.resolve(),
  });
  const colRef = (p) => ({ doc: (id) => docRef(p + '/' + id), get: () => Promise.resolve({ forEach() {} }) });
  window.firebase = { initializeApp() {}, auth: () => auth, firestore: () => ({ collection: (n) => colRef(n) }) };
})();`;

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const fails = [];
  const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail)}`); };
  const open = async (width, height = 844) => {
    const mobile = width < 768;
    const ctx = await browser.newContext({ viewport: { width, height }, isMobile: mobile, hasTouch: mobile });
    const page = await ctx.newPage();
    page.__errors = [];
    page.on('pageerror', (e) => page.__errors.push(e.message));
    page.on('dialog', (d) => d.dismiss());
    await page.clock.setFixedTime(new Date(2026, 10, 20, 12, 0, 0));
    await page.route(/gstatic\.com\/firebasejs\//, (r) => r.fulfill({ contentType: 'text/javascript', body: /firebase-app-compat\.js/.test(r.request().url()) ? STUB : '' }));
    await page.goto(PAGE, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof workoutTypes !== 'undefined' && workoutTypes['Bench Press'] && !document.getElementById('appContent').classList.contains('hidden'), null, { timeout: 15000 });
    await page.waitForTimeout(1200); // the app's layout setup after loading
    return { ctx, page };
  };
  const isOpen = (page) => page.evaluate(() => !document.getElementById('streakCalendarModal').classList.contains('hidden'));
  const cal = (page) => page.evaluate(() => {
    const cells = [...document.querySelectorAll('#streakCalGrid .cal-cell')];
    const pick = (cls) => cells.filter(c => c.classList.contains(cls)).map(c => +c.dataset.date.slice(8));
    return {
      month: document.getElementById('streakCalMonth').textContent,
      summary: document.getElementById('streakCalSummary').textContent,
      blanks: document.querySelectorAll('#streakCalGrid > span').length, days: cells.length,
      done: pick('done'), joinL: pick('join-l'), joinR: pick('join-r'), today: pick('today'), selected: pick('selected'),
      disabled: cells.filter(c => c.disabled).map(c => +c.dataset.date.slice(8)),
      stats: ['streakCalDone', 'streakCalMissed', 'streakCalRun'].map(id => +document.getElementById(id).textContent),
      prev: document.getElementById('streakCalPrev').disabled, next: document.getElementById('streakCalNext').disabled,
      day: document.getElementById('streakCalDay').innerText.split('\n').map(s => s.trim()).filter(Boolean),
    };
  });
  try {
    // ---------------- phone ----------------
    const { ctx, page } = await open(390);
    check('streak on the card is 3 (Nov 18-20)', (await page.textContent('#mobileStreakCount')).trim() === '3');
    await page.click('#mobileGoalStreakStat');
    await page.waitForTimeout(400);
    check('tapping Goal does not open the calendar', !(await isOpen(page)));
    await page.click('.streak-module .streak-label');
    await page.waitForTimeout(300);
    check('tapping the streak card opens the calendar', await isOpen(page));
    let c = await cal(page);
    check('opens on this month with the streak summary', c.month === 'November 2026' && c.summary === '3-day streak · best 3 days', c);
    check('Nov 2026 starts on Sunday: no blanks, 30 days', c.blanks === 0 && c.days === 30, c);
    check('workout days are orange (not Nov 10: 0-calorie hiking, "Add calories" only)', JSON.stringify(c.done) === '[14,15,18,19,20]', c.done);
    check('streak runs are joined, not across Saturday -> Sunday', JSON.stringify(c.joinR) === '[18,19]' && JSON.stringify(c.joinL) === '[19,20]', { joinL: c.joinL, joinR: c.joinR });
    check('today is marked and selected; future days are disabled', JSON.stringify(c.today) === '[20]' && JSON.stringify(c.selected) === '[20]' && c.disabled.length === 10 && c.disabled[0] === 21, c);
    check('month totals: 5 workout days, 15 missed, best run 3', JSON.stringify(c.stats) === '[5,15,3]', c.stats);
    check('today\'s details: sets and reps', c.day.includes('🔥 Worked out') && c.day.includes('Bench Press: 2 sets, 18 reps'), c.day);
    check('next month is not offered', c.next === true && c.prev === false);

    await page.click('#streakCalGrid [data-date="2026-11-19"]');
    c = await cal(page);
    check('tap a day: its cardio, with your name for it', JSON.stringify(c.selected) === '[19]' && c.day[0] === 'Thursday, November 19, 2026' && c.day.includes('Treadmill: 300 calories') && c.day.includes('Cross Trainer: 250 calories'), c.day);
    await page.click('#streakCalGrid [data-date="2026-11-10"]');
    c = await cal(page);
    check('a day without a workout says so', c.day.includes('No workout') && c.day.length === 2, c.day);
    await page.click('#streakCalGrid [data-date="2026-11-25"]', { force: true });
    c = await cal(page);
    check('future days can\'t be picked', JSON.stringify(c.selected) === '[10]');

    await page.click('#streakCalPrev');
    c = await cal(page);
    check('back to October: 1 workout day, 30 missed, Oct 5 picked', c.month === 'October 2026' && JSON.stringify(c.done) === '[5]' && JSON.stringify(c.stats) === '[1,30,1]' && JSON.stringify(c.selected) === '[5]' && c.day.includes('Squat: 1 set, 5 reps') && c.blanks === 4, c);
    await page.click('#streakCalPrev');
    c = await cal(page);
    check('September: nothing, says so', c.month === 'September 2026' && c.done.length === 0 && c.day[0] === 'No workouts this month. Tap a day to see it.', c);
    await page.click('#streakCalPrev');
    c = await cal(page);
    check('August (first workout ever): can\'t go further back', c.month === 'August 2026' && JSON.stringify(c.done) === '[3]' && c.prev === true && c.next === false && c.stats[1] === 28, c);

    // swipe left = next month
    const swipe = (fromX, toX) => page.evaluate(([fromX, toX]) => {
      const g = document.getElementById('streakCalGrid'), r = g.getBoundingClientRect(), y = r.top + r.height / 2;
      const t = (x) => new Touch({ identifier: 1, target: g, clientX: x, clientY: y });
      g.dispatchEvent(new TouchEvent('touchstart', { touches: [t(fromX)], changedTouches: [t(fromX)], bubbles: true }));
      g.dispatchEvent(new TouchEvent('touchend', { touches: [], changedTouches: [t(toX)], bubbles: true }));
    }, [fromX, toX]);
    await swipe(300, 120);
    check('swipe left goes to the next month', (await cal(page)).month === 'September 2026');
    await swipe(120, 300);
    await swipe(120, 300);
    check('swipe right goes back, and stops at the first month', (await cal(page)).month === 'August 2026');
    await page.click('#streakCalNext'); await page.click('#streakCalNext'); await page.click('#streakCalNext');
    c = await cal(page);
    check('coming back to this month selects today again', c.month === 'November 2026' && JSON.stringify(c.selected) === '[20]', c.selected);

    const pos = await page.evaluate(() => {
      const r = document.querySelector('#streakCalendarModal .modal').getBoundingClientRect();
      return { above: Math.round(r.top), below: Math.round(innerHeight - r.bottom) };
    });
    check('the calendar is centered', Math.abs(pos.above - pos.below) <= 2, pos);
    await page.keyboard.press('Escape');
    check('Escape closes it', !(await isOpen(page)));
    await page.click('#mobileStreakCalendarBtn');
    await page.waitForTimeout(200);
    check('the Calendar button opens it', await isOpen(page));
    await page.mouse.click(6, 6);
    await page.waitForTimeout(200);
    check('tapping outside closes it', !(await isOpen(page)));
    check('phone: no page errors', page.__errors.length === 0, page.__errors);
    await ctx.close();

    // ---------------- sizes ----------------
    for (const [width, minCell] of [[320, 34], [390, 40]]) {
      const s = await open(width, 700);
      await s.page.evaluate(() => openStreakCalendar());
      await s.page.waitForTimeout(300);
      const r = await s.page.evaluate(() => {
        const docW = document.documentElement.clientWidth, out = [];
        document.querySelectorAll('#streakCalendarModal .modal *').forEach(el => { const b = el.getBoundingClientRect(); if (b.width && (b.right > docW + 1 || b.left < -1)) out.push(el.id || el.className); });
        const cell = document.querySelector('#streakCalGrid .cal-cell').getBoundingClientRect();
        const modal = document.querySelector('#streakCalendarModal .modal');
        return { out, w: Math.round(cell.width), h: Math.round(cell.height), scrolls: modal.scrollHeight > modal.clientHeight + 1 };
      });
      check(`${width}px: nothing spills sideways`, r.out.length === 0, r.out);
      check(`${width}px: day cells are square, ${minCell}px+`, r.w === r.h && r.w >= minCell, r);
      await s.ctx.close();
    }

    // ---------------- desktop ----------------
    const d = await open(1280, 900);
    await d.page.click('.streak-card .streak-label-large');
    await d.page.waitForTimeout(300);
    check('desktop: clicking the streak card opens the calendar', await isOpen(d.page));
    await d.page.click('#closeStreakCalendar');
    await d.page.click('#desktopStreakCalendarBtn');
    await d.page.waitForTimeout(200);
    check('desktop: the Calendar button opens it', await isOpen(d.page) && (await cal(d.page)).month === 'November 2026');
    check('desktop: no page errors', d.page.__errors.length === 0, d.page.__errors);
    await d.ctx.close();
  } catch (e) {
    fails.push('crash'); console.log('FAIL  crashed: ' + (e && e.stack || e));
  } finally {
    await browser.close();
  }
  console.log(fails.length ? `${fails.length} failed` : 'all passed');
  process.exit(fails.length ? 1 : 0);
})();
