// The app opened from the Mac's own server (as on the Tailscale link), in headless Chrome:
//   - new account: create it, set up the profile, add a workout with an uploaded photo, reload, sign out/in,
//     wrong password, delete the account. Nothing goes to Google/Firebase servers.
//   - first sign-in of an account that only exists on Firebase: its profile, progress and photos are copied to
//     the Mac (Firebase is a fake here), then later sign-ins never touch Firebase.
// Uses a throwaway data folder. Run: node test/local-e2e-test.js  (needs Google Chrome and playwright-core)
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';

const DATA = fs.mkdtempSync(path.join(os.tmpdir(), 'workout-e2e-'));
process.env.DATA_DIR = DATA;
process.env.RATE_LIMIT_SCALE = '20';
const { start } = require('../server/server.js');

function makePng(w, h) {
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc = (buf) => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const chunk = (type, data) => { const len = Buffer.alloc(4); len.writeUInt32BE(data.length); const td = Buffer.concat([Buffer.from(type), data]); const c = Buffer.alloc(4); c.writeUInt32BE(crc(td)); return Buffer.concat([len, td, c]); };
  const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw[y * (w * 3 + 1) + 1 + x * 3 + 2] = 220;
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

// A fake Firebase SDK with one old account (old@example.com / oldpass1) holding data, for the copy check.
const FAKE_FIREBASE = `
(() => {
  const ts = (iso) => ({ toDate: () => new Date(iso) }); // Firestore Timestamp stand-in
  const x = new Date(), today = x.getFullYear() + '-' + String(x.getMonth() + 1).padStart(2, '0') + '-' + String(x.getDate()).padStart(2, '0');
  const DOCS = {
    'users/fbUid1': { age: 35, heightFt: 5, heightIn: 11, weight: 181, bmr: 1850, createdAt: ts('2026-01-02T03:04:05Z') },
    'users/fbUid1/progress/data': { weightByDate: { [today]: 181 }, basalByDate: { [today]: 1850 },
      workoutTypes: { Deadlift: { name: 'Deadlift', icon: '🏋️', imageUrl: 'img:img_old1', lastEntry: { weight: 225, reps: 5, date: today } } },
      weightLiftedByDate: { [today]: { a: { workoutName: 'Deadlift', weight: 225, reps: 5, timestamp: today + 'T09:00:00Z' } } },
      cardioCustom: { elliptical: { name: 'Cross Trainer' } }, lastUpdated: ts('2026-11-29T12:00:00Z') },
  };
  const IMAGES = { img_old1: { dataUrl: '__JPEG__', createdAt: ts('2026-11-01T00:00:00Z') } };
  window.__fb = { signIns: [], signOuts: 0, deletes: 0 };
  const snap = (p) => ({ exists: !!DOCS[p], id: p.split('/').pop(), data: () => DOCS[p] });
  const doc = (p) => ({ get: async () => snap(p), collection: (n) => col(p + '/' + n) });
  const col = (p) => ({ doc: (id) => doc(p + '/' + id), get: async () => {
    const list = p.endsWith('/images') ? Object.entries(IMAGES).map(([id, d]) => ({ id, data: () => d })) : [];
    return { forEach: (fn) => list.forEach(fn), docs: list };
  } });
  window.firebase = { initializeApp: (config, name) => ({
    name,
    auth: () => ({
      signInWithEmailAndPassword: async (email, pw) => {
        window.__fb.signIns.push(email);
        if (email.toLowerCase() === 'old@example.com' && pw === 'oldpass1') return { user: { uid: 'fbUid1', email } };
        const e = new Error('Firebase: wrong (auth/invalid-credential).'); e.code = 'auth/invalid-credential'; throw e;
      },
      signOut: async () => { window.__fb.signOuts++; },
    }),
    firestore: () => ({ collection: (n) => col(n) }),
    delete: async () => { window.__fb.deletes++; },
  }) };
})();`;

(async () => {
  const server = await start(0, '127.0.0.1');
  const ORIGIN = `http://127.0.0.1:${server.address().port}/`;
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  const fails = [];
  const check = (name, ok, detail) => { if (!ok) fails.push(name); console.log(`${ok ? 'pass' : 'FAIL'}  ${name}${ok || detail === undefined ? '' : '\n      ' + JSON.stringify(detail)}`); };
  const jpeg = 'data:image/png;base64,' + makePng(40, 40).toString('base64');

  const open = async () => {
    const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const page = await ctx.newPage();
    page.__errors = []; page.__google = []; page.__sdkLoads = 0;
    page.on('pageerror', (e) => page.__errors.push(e.message));
    if (process.env.DEBUG) page.on('console', (m) => console.log('  console:', m.text().slice(0, 160)));
    page.on('dialog', (d) => d.accept());
    // Firebase's SDK is the fake above; any real Google/Firebase server call is recorded and blocked.
    await ctx.route(/gstatic\.com\/firebasejs\//, (r) => {
      page.__sdkLoads++;
      r.fulfill({ contentType: 'text/javascript', body: /firebase-app-compat\.js/.test(r.request().url()) ? FAKE_FIREBASE.replace('__JPEG__', jpeg) : '' });
    });
    await ctx.route(/googleapis\.com|firebaseio\.com|firebaseapp\.com|identitytoolkit|securetoken/, (r) => { page.__google.push(r.request().url()); r.abort(); });
    return { ctx, page };
  };
  const visible = (page, id) => page.evaluate((id) => { const e = document.getElementById(id); return !!e && !e.classList.contains('hidden'); }, id);
  const closeWeightCheck = async (page) => { await page.waitForTimeout(600); if (await visible(page, 'weightLoggingModal')) await page.click('#closeWeightModal'); };
  const waitApp = async (page) => {
    await page.waitForFunction(() => !document.getElementById('appContent').classList.contains('hidden') && typeof userProfile !== 'undefined' && userProfile, null, { timeout: 15000 });
    await closeWeightCheck(page);
  };
  // The app re-runs its layout setup for a moment after sign-in (and may go back to the first tab): wait until
  // the Profile tab stays open.
  const profileTab = async (page) => {
    for (let i = 0; i < 5; i++) {
      await page.click('.mobile-indicator:nth-child(3)');
      await page.waitForTimeout(800);
      if (await page.evaluate(() => document.getElementById('mobile-slide-3').classList.contains('active'))) return;
    }
    throw new Error('the Profile tab would not stay open');
  };
  const serverDocs = () => {
    const { DatabaseSync } = require('node:sqlite');
    const db = new DatabaseSync(path.join(DATA, 'workout.db'), { readOnly: true });
    try { return { users: db.prepare('SELECT email FROM users ORDER BY email').all().map(r => r.email), docs: db.prepare('SELECT path FROM docs ORDER BY path').all().map(r => r.path) }; }
    finally { db.close(); }
  };

  try {
    // ================= new account =================
    let { ctx, page } = await open();
    await page.goto(ORIGIN);
    await page.waitForFunction(() => !document.getElementById('authModal').classList.contains('hidden'), null, { timeout: 15000 });
    check('signed out: the sign-in screen shows', await visible(page, 'authModal'));
    check('it says the data is saved on the Mac', (await page.textContent('#macStorageNote')) === 'Your data is saved on your Mac');
    check('the page uses the Mac, not the Firebase SDK', await page.evaluate(() => firebase.isLocalBackend === true));

    await page.click('#showSignup');
    await page.fill('#signupEmail', 'new@example.com');
    await page.fill('#signupPassword', 'newpass1');
    await page.fill('#confirmPassword', 'newpass1');
    await page.click('#signupBtn');
    await page.waitForFunction(() => !document.getElementById('profileModal').classList.contains('hidden'), null, { timeout: 15000 });
    check('sign up leads to profile setup', true);
    await page.fill('#setupAge', '30'); await page.fill('#setupHeightFt', '5'); await page.fill('#setupHeightIn', '10'); await page.fill('#setupWeight', '176');
    await page.click('#saveProfileBtn');
    await waitApp(page);
    check('profile saved, app shows', true);

    await page.evaluate(() => showMobileAddWorkoutModal());
    await page.fill('#mobileWorkoutName', 'Bench Press');
    await page.setInputFiles('#mobileWorkoutImageFile', { name: 'bench.png', mimeType: 'image/png', buffer: makePng(300, 200) });
    await page.waitForFunction(() => !!document.querySelector('#mobileWorkoutImagePreview img'), null, { timeout: 5000 });
    await page.click('#mobileAddWorkoutSubmit');
    await page.waitForTimeout(1500);
    let stored = serverDocs();
    check('workout and photo are saved on the Mac', stored.users.includes('new@example.com') && stored.docs.includes('progress/data') && stored.docs.some(p => /^images\/img_/.test(p)), stored);

    await page.reload();
    await waitApp(page);
    await page.waitForFunction(() => typeof workoutTypes !== 'undefined' && workoutTypes['Bench Press'] && document.querySelector('#mobileWorkoutMenu img.menu-image'), null, { timeout: 10000 });
    check('after a reload: still signed in, workout and photo are back', await page.evaluate(() => /^data:image\/jpeg/.test(document.querySelector('#mobileWorkoutMenu img.menu-image').src)));

    await profileTab(page);
    await page.click('#mobileLogoutBtn');
    await page.waitForFunction(() => !document.getElementById('authModal').classList.contains('hidden'), null, { timeout: 10000 });
    check('sign out', true);
    await page.fill('#loginEmail', 'new@example.com');
    await page.fill('#loginPassword', 'wrongpass');
    await page.click('#loginBtn');
    await page.waitForFunction(() => /wrong password/i.test(document.getElementById('loginError').textContent), null, { timeout: 10000 });
    check('wrong password is explained', true);
    await page.fill('#loginPassword', 'newpass1');
    await page.click('#loginBtn');
    await waitApp(page);
    await page.waitForFunction(() => typeof workoutTypes !== 'undefined' && workoutTypes['Bench Press'], null, { timeout: 10000 });
    check('sign in again: data is back', true);
    check('the Firebase SDK was loaded only for the sign-up check, never after', page.__sdkLoads === 3, page.__sdkLoads);

    await profileTab(page);
    await page.click('#mobileDeleteAccountBtn');
    await page.waitForFunction(() => !document.getElementById('authModal').classList.contains('hidden'), null, { timeout: 10000 });
    stored = serverDocs();
    check('delete account removes it and its data from the Mac', !stored.users.includes('new@example.com') && stored.docs.length === 0, stored);
    check('no request reached Google/Firebase servers', page.__google.length === 0, page.__google);
    check('no page errors (new account)', page.__errors.length === 0, page.__errors);
    await ctx.close();

    // ================= copy an old Firebase account =================
    ({ ctx, page } = await open());
    await page.goto(ORIGIN);
    await page.waitForFunction(() => !document.getElementById('authModal').classList.contains('hidden'), null, { timeout: 15000 });
    await page.fill('#loginEmail', 'nobody@example.com');
    await page.fill('#loginPassword', 'nopass12');
    await page.click('#loginBtn');
    await page.waitForFunction(() => /No account with that email on this Mac yet/.test(document.getElementById('loginError').textContent), null, { timeout: 10000 });
    check('unknown everywhere: says there is no account on this Mac yet', true);

    await page.fill('#loginEmail', 'old@example.com');
    await page.fill('#loginPassword', 'oldpass1');
    await page.click('#loginBtn');
    await waitApp(page);
    await page.waitForFunction(() => typeof workoutTypes !== 'undefined' && workoutTypes.Deadlift && document.querySelector('#mobileWorkoutMenu img.menu-image'), null, { timeout: 10000 });
    check('first sign-in copies the old account: profile, workouts and photo show', await page.evaluate(() => userProfile.age === 35 && /^data:image\/png/.test(document.querySelector('#mobileWorkoutMenu img.menu-image').src)));
    check('...cardio names too', await page.evaluate(() => document.querySelector('#mobileOpenElliptical .tile-name').textContent === 'Cross Trainer'));
    const fb = await page.evaluate(() => window.__fb);
    check('...then it signs out of Firebase and closes it', fb.signOuts === 1 && fb.deletes >= 1, fb);
    stored = serverDocs();
    check('...and the Mac has the account and its documents', stored.users.includes('old@example.com') && ['', 'images/img_old1', 'progress/data'].every(p => stored.docs.includes(p)), stored);
    const sdkAfterCopy = page.__sdkLoads;

    await page.reload();
    await waitApp(page);
    await page.waitForFunction(() => typeof workoutTypes !== 'undefined' && workoutTypes.Deadlift, null, { timeout: 10000 });
    await profileTab(page);
    await page.click('#mobileLogoutBtn');
    await page.waitForFunction(() => !document.getElementById('authModal').classList.contains('hidden'), null, { timeout: 10000 });
    await page.fill('#loginEmail', 'old@example.com');
    await page.fill('#loginPassword', 'oldpass1');
    await page.click('#loginBtn');
    await waitApp(page);
    check('later sign-ins never load Firebase again', page.__sdkLoads === sdkAfterCopy && (await page.evaluate(() => window.__fb === undefined)), { before: sdkAfterCopy, after: page.__sdkLoads });
    check('no request reached Google/Firebase servers (copy)', page.__google.length === 0, page.__google);
    check('no page errors (copy)', page.__errors.length === 0, page.__errors);
    await ctx.close();
  } catch (e) {
    fails.push('crash'); console.log('FAIL  crashed: ' + (e && e.stack || e));
  } finally {
    await browser.close();
    server.close();
    fs.rmSync(DATA, { recursive: true, force: true });
  }
  console.log(fails.length ? `${fails.length} failed` : 'all passed');
  process.exit(fails.length ? 1 : 0);
})();
