// Headless check of "Today's Goal" on the workout entry screen (Firebase replaced by a stub; no real data).
// The goal counts reps for the day (not weight x reps volume) and defaults to 100 reps.
// Run: node test/goal-test.js   (needs Google Chrome and playwright-core; set PLAYWRIGHT_CORE if needed)
const path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGE = 'file://' + path.join(__dirname, '..', 'index.html');

// Saved data: 3 Bench Press sets of 10 today, 1 Squat set of 5 today, 50 Bench Press reps yesterday,
// and an old-style volume goal (workoutGoals: 1000) that must NOT become a 1,000-rep goal.
const STUB = `
(() => {
  const d = new Date(), y = new Date(Date.now() - 864e5);
  const ds = (x) => x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
  const set = (name, weight, reps, i) => ({ workoutName: name, weight, reps, timestamp: '2026-01-01T00:00:0' + i + 'Z' });
  const progress = {
    weightLiftedByDate: {
      [ds(d)]: { a: set('Bench Press', 60, 10, 1), b: set('Bench Press', 60, 10, 2), c: set('Bench Press', 60, 10, 3), s: set('Squat', 100, 5, 4) },
      [ds(y)]: { e: set('Bench Press', 60, 50, 5) },
    },
    workoutTypes: { 'Bench Press': { name: 'Bench Press', icon: '🏋️' }, 'Squat': { name: 'Squat', icon: '🏋️' } },
    workoutGoals: { 'Bench Press': 1000 },
  };
  window.__saved = null;
  const user = { uid: 'u1', email: 'test@example.com' };
  const auth = { onAuthStateChanged(cb) { setTimeout(() => cb(user), 10); return () => {}; },
    signOut: () => Promise.resolve(), signInWithEmailAndPassword: () => Promise.resolve({ user }), currentUser: user };
  const docRef = (p) => ({
    collection: (n) => colRef(p + '/' + n),
    get: () => Promise.resolve(p.endsWith('/progress/data')
      ? { exists: true, data: () => JSON.parse(JSON.stringify(progress)) }
      : { exists: true, data: () => ({ age: 30, heightFt: 5, heightIn: 10, weight: 170, bmr: 1700 }) }),
    set: (data) => { if (p.endsWith('/progress/data')) window.__saved = JSON.parse(JSON.stringify(data)); return Promise.resolve(); },
    update: () => Promise.resolve(), delete: () => Promise.resolve(),
  });
  const colRef = (p) => ({ doc: (id) => docRef(p + '/' + id) });
  window.firebase = { initializeApp() {}, auth: () => auth, firestore: () => ({ collection: (n) => colRef(n) }) };
})();`;

const read = (page, pre) => page.evaluate((pre) => ({
  label: document.querySelector(`label[for="${pre}GoalAmount"]`).textContent,
  amount: document.getElementById(pre + 'GoalAmount').value,
  pct: document.getElementById(pre + 'GoalPct').textContent,
  current: document.getElementById(pre + 'GoalCurrent').textContent,
  target: document.getElementById(pre + 'GoalTarget').textContent,
  complete: document.getElementById(pre + 'GoalModule').classList.contains('goal-complete'),
}), pre);

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const fails = [];
  const check = (name, got, want) => {
    const ok = JSON.stringify(got) === JSON.stringify(want);
    if (!ok) fails.push(name);
    console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok ? '' : `\n      got ${JSON.stringify(got)}\n      want ${JSON.stringify(want)}`}`);
  };
  try {
    const page = await browser.newPage({ viewport: { width: 414, height: 896 } });
    const errors = [];
    page.on('pageerror', (e) => errors.push(e.message));
    await page.route(/gstatic\.com\/firebasejs\//, (r) => r.fulfill({ contentType: 'text/javascript',
      body: /firebase-app-compat\.js/.test(r.request().url()) ? STUB : '' }));
    await page.goto(PAGE, { waitUntil: 'load' });
    await page.waitForFunction(() => typeof workoutTypes !== 'undefined' && workoutTypes['Bench Press'], null, { timeout: 15000 });

    // 1. Default 100 reps; today's Bench Press reps = 30 (yesterday's 50 and Squat's 5 don't count);
    //    the old 1000 volume goal is ignored.
    await page.evaluate(() => showWorkoutEntryModal('Bench Press'));
    let s = await read(page, 'workout');
    check('goal is in reps', /reps/i.test(s.label) && !/weight|volume/i.test(s.label), true);
    check('default goal and today\'s reps', [s.amount, s.current, s.target, s.pct], ['100', '30 reps', 'Goal: 100 reps', '30%']);

    // 2. Setting a goal of 40 reps: 75%, saved as workoutRepGoals, old volume field gone.
    await page.fill('#workoutGoalAmount', '40');
    await page.dispatchEvent('#workoutGoalAmount', 'change');
    await page.waitForTimeout(100);
    s = await read(page, 'workout');
    check('goal of 40 reps', [s.target, s.pct], ['Goal: 40 reps', '75%']);
    const saved = await page.evaluate(() => window.__saved);
    check('saved as workoutRepGoals', saved && [saved.workoutRepGoals, 'workoutGoals' in saved], [{ 'Bench Press': 40 }, false]);

    // 3. Logging one more set of 10 reaches the goal: 40 of 40.
    await page.fill('#workoutWeight', '60');
    await page.fill('#workoutReps', '10');
    await page.click('#workoutEntrySubmit');
    await page.waitForTimeout(300);
    s = await read(page, 'workout');
    check('logging 10 more reps completes it', [s.current, s.pct, s.complete], ['40 reps', '100%', true]);

    // 4. Clearing the goal goes back to the 100-rep default.
    await page.fill('#workoutGoalAmount', '');
    await page.dispatchEvent('#workoutGoalAmount', 'change');
    await page.evaluate(() => document.activeElement && document.activeElement.blur());
    await page.evaluate(() => updateGoalModule('workout', 'Bench Press', todayStr()));
    s = await read(page, 'workout');
    check('cleared goal returns to 100', [s.amount, s.target, s.pct], ['100', 'Goal: 100 reps', '40%']);

    // 5. Phone-size entry screen, another exercise: 5 of 100 reps.
    await page.evaluate(() => { hideWorkoutEntryModal(); showMobileWorkoutEntryModal('Squat'); });
    s = await read(page, 'mobileWorkout');
    check('phone screen, Squat', [s.amount, s.current, s.target, s.pct], ['100', '5 reps', 'Goal: 100 reps', '5%']);

    check('no page errors', errors, []);
  } finally {
    await browser.close();
  }
  console.log(fails.length ? `${fails.length} failed` : 'all passed');
  process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
