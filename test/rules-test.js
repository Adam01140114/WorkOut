// Checks firestore.rules with Google's Security Rules test API (no real data is read or written).
// Needs the Firebase CLI installed and logged in (`firebase login`) with access to workout-b4051.
// Run: node test/rules-test.js
const path = require('path');
const fs = require('fs');
const { execSync } = require('child_process');

const PROJECT = 'workout-b4051';
const FT = path.join(execSync('npm root -g').toString().trim(), 'firebase-tools', 'lib');
const { requireAuth } = require(path.join(FT, 'requireAuth'));
const auth = require(path.join(FT, 'auth'));
const { Client } = require(path.join(FT, 'apiv2'));

const DOCS = '/databases/(default)/documents';
const me = { uid: 'alice', token: { email: 'alice@example.com' } };
const cases = [
  // Your own profile and progress: everything the app does must be allowed.
  ['ALLOW', me,   'get',    `${DOCS}/users/alice`],
  ['ALLOW', me,   'create', `${DOCS}/users/alice`],
  ['ALLOW', me,   'update', `${DOCS}/users/alice`],
  ['ALLOW', me,   'delete', `${DOCS}/users/alice`],
  ['ALLOW', me,   'get',    `${DOCS}/users/alice/progress/data`],
  ['ALLOW', me,   'create', `${DOCS}/users/alice/progress/data`],
  ['ALLOW', me,   'update', `${DOCS}/users/alice/progress/data`],
  // Uploaded pictures (users/{uid}/images/{id}): yours only.
  ['ALLOW', me,   'get',    `${DOCS}/users/alice/images/img_1`],
  ['ALLOW', me,   'list',   `${DOCS}/users/alice/images`],
  ['ALLOW', me,   'create', `${DOCS}/users/alice/images/img_1`],
  ['ALLOW', me,   'delete', `${DOCS}/users/alice/images/img_1`],
  ['DENY',  me,   'get',    `${DOCS}/users/bob/images/img_1`],
  ['DENY',  me,   'list',   `${DOCS}/users/bob/images`],
  ['DENY',  null, 'get',    `${DOCS}/users/alice/images/img_1`],
  // Someone else's data: never.
  ['DENY',  me,   'get',    `${DOCS}/users/bob`],
  ['DENY',  me,   'update', `${DOCS}/users/bob`],
  ['DENY',  me,   'get',    `${DOCS}/users/bob/progress/data`],
  ['DENY',  me,   'update', `${DOCS}/users/bob/progress/data`],
  ['DENY',  me,   'list',   `${DOCS}/users`],
  // Signed out: nothing.
  ['DENY',  null, 'get',    `${DOCS}/users/alice`],
  ['DENY',  null, 'get',    `${DOCS}/users/alice/progress/data`],
  ['DENY',  null, 'list',   `${DOCS}/users`],
  // Anything outside users/: closed, even when signed in.
  ['DENY',  me,   'get',    `${DOCS}/other/thing`],
  ['DENY',  me,   'create', `${DOCS}/other/thing`],
  // Far in the future: the rules must not expire the way test-mode rules did (Sep 18, 2026).
  ['ALLOW', me,   'get',    `${DOCS}/users/alice`, '2099-01-01T00:00:00Z'],
];

(async () => {
  const a = auth.getGlobalDefaultAccount();
  if (!a) throw new Error('Run `firebase login` first.');
  await requireAuth({ user: a.user, tokens: a.tokens });
  const c = new Client({ urlPrefix: 'https://firebaserules.googleapis.com', apiVersion: 'v1', auth: true });
  const content = fs.readFileSync(path.join(__dirname, '..', 'firestore.rules'), 'utf8');
  const testCases = cases.map(([expectation, who, method, p, time]) => ({
    expectation,
    request: { auth: who, method, path: p, time: time || new Date().toISOString() },
    resource: { data: {} },
  }));
  const res = await c.post(`/projects/${PROJECT}:test`, {
    source: { files: [{ name: 'firestore.rules', content }] },
    testSuite: { testCases },
  });
  const results = res.body.testResults || [];
  let failed = 0;
  results.forEach((r, i) => {
    const [exp, who, method, p, time] = cases[i];
    const ok = r.state === 'SUCCESS';
    if (!ok) failed++;
    console.log(`${ok ? 'pass' : 'FAIL'}  ${exp.padEnd(5)} ${(who ? 'alice' : 'signed-out').padEnd(10)} ${method.padEnd(6)} ${p.replace(DOCS, '')}${time ? ' @' + time.slice(0, 4) : ''}${ok ? '' : '  ' + JSON.stringify(r.debugMessages || r.errors || r)}`);
  });
  if (res.body.issues && res.body.issues.length) { console.log('rule issues:', JSON.stringify(res.body.issues)); failed++; }
  console.log(`${results.length - failed}/${cases.length} passed`);
  process.exit(failed || results.length !== cases.length ? 1 : 0);
})().catch(e => { console.error('ERR', e.message); process.exit(1); });
