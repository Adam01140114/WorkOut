// Headless check of the sign-in flow in index.html, with Firebase replaced by a stub
// (no real accounts or data are touched).
//   1. sign in when the database works        -> app opens, sign-in box closes
//   2. already signed in, database works      -> app opens
//   3. database refuses the profile read      -> sign-in box shows a clear error and the user is signed out
//      (before Nov 29, 2026 it reappeared with no message, which looked like "sign-in does nothing")
// Run: node test/app-auth-test.js   (needs Google Chrome and playwright-core;
//      set PLAYWRIGHT_CORE to its folder if it isn't installed next to this repo)
const path = require('path');
const { chromium } = require(process.env.PLAYWRIGHT_CORE || 'playwright-core');
const CHROME = process.env.CHROME || '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome';
const PAGE = 'file://' + path.join(__dirname, '..', 'index.html');

const stub = (mode, signedIn) => `
(() => {
  const MODE = ${JSON.stringify(mode)};
  window.__fb = { signOutCalls: 0 };
  const listeners = [];
  let current = ${signedIn ? "{ uid: 'u1', email: 'test@example.com' }" : 'null'};
  const emit = () => listeners.forEach(cb => cb(current));
  const signIn = (email) => { current = { uid: 'u1', email }; setTimeout(emit, 10); return Promise.resolve({ user: current }); };
  const auth = {
    onAuthStateChanged(cb) { listeners.push(cb); setTimeout(() => cb(current), 10); return () => {}; },
    signInWithEmailAndPassword: signIn,
    createUserWithEmailAndPassword: signIn,
    signOut() { window.__fb.signOutCalls++; current = null; setTimeout(emit, 10); return Promise.resolve(); },
    get currentUser() { return current; },
  };
  const denied = () => Promise.reject(Object.assign(new Error('Missing or insufficient permissions.'), { code: 'permission-denied' }));
  const docRef = (p) => ({
    collection: (n) => colRef(p + '/' + n),
    get() {
      if (MODE === 'denied') return denied();
      if (p.endsWith('/progress/data')) return Promise.resolve({ exists: false, data: () => undefined });
      return Promise.resolve({ exists: true, data: () => ({ age: 30, heightFt: 5, heightIn: 10, weight: 170, bmr: 1700 }) });
    },
    set: () => (MODE === 'denied' ? denied() : Promise.resolve()),
    update: () => (MODE === 'denied' ? denied() : Promise.resolve()),
    delete: () => Promise.resolve(),
  });
  const colRef = (p) => ({ doc: (id) => docRef(p + '/' + id) });
  window.firebase = { initializeApp() {}, auth: () => auth, firestore: () => ({ collection: (n) => colRef(n) }) };
})();`;

async function run(browser, name, mode, signedIn, act, expect) {
  const page = await browser.newPage({ viewport: { width: 414, height: 896 } });
  const errors = [];
  page.on('pageerror', (e) => errors.push(e.message));
  // The app's Firebase scripts: the app SDK becomes the stub, auth and firestore become empty.
  await page.route(/gstatic\.com\/firebasejs\//, (r) => r.fulfill({ contentType: 'text/javascript',
    body: /firebase-app-compat\.js/.test(r.request().url()) ? stub(mode, signedIn) : '' }));
  await page.goto(PAGE, { waitUntil: 'load' });
  await page.waitForTimeout(600);
  if (act) await act(page);
  await page.waitForTimeout(800);
  const state = await page.evaluate(() => {
    const vis = (id) => { const el = document.getElementById(id); return !!el && !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none'; };
    return { authModal: vis('authModal'), loginError: vis('loginError'),
      errorText: document.getElementById('loginError').textContent, signOutCalls: window.__fb.signOutCalls };
  });
  const problems = expect(state);
  if (errors.length) problems.push('page errors: ' + errors.join(' | '));
  console.log(`${problems.length ? 'FAIL' : 'pass'}  ${name}${problems.length ? '\n      ' + problems.join('\n      ') : ''}`);
  await page.close();
  return problems.length === 0;
}

(async () => {
  const browser = await chromium.launch({ executablePath: CHROME, headless: true });
  let ok = true;
  try {
    ok = (await run(browser, 'sign in with the Sign In button, database works', 'ok', false, async (page) => {
      await page.fill('#loginEmail', 'test@example.com');
      await page.fill('#loginPassword', 'not-a-real-password');
      await page.click('#loginBtn');
    }, (s) => [s.authModal && 'sign-in box still showing', s.loginError && 'error shown: ' + s.errorText].filter(Boolean))) && ok;

    ok = (await run(browser, 'already signed in, database works', 'ok', true, null,
      (s) => [s.authModal && 'sign-in box showing', s.loginError && 'error shown: ' + s.errorText].filter(Boolean))) && ok;

    ok = (await run(browser, 'database refuses the profile read', 'denied', true, null, (s) => [
      !s.authModal && 'sign-in box not showing',
      !s.loginError && 'no error message shown',
      !/security rules/.test(s.errorText) && 'error text does not explain the cause: ' + JSON.stringify(s.errorText),
      s.signOutCalls < 1 && 'user was not signed out',
    ].filter(Boolean))) && ok;
  } finally {
    await browser.close();
  }
  process.exit(ok ? 0 : 1);
})().catch((e) => { console.error('ERR', e.message); process.exit(1); });
