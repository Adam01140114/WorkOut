// Copies one account's data from Firebase (the GitHub Pages copy) to the Mac, ready for when that person creates
// their account on the Tailscale link. For when the app's own copy at first sign-in doesn't work.
//
//   node server/firebase-to-mac.js someone@example.com
//
// It reads users/{uid} (profile), users/{uid}/progress/data and users/{uid}/images/* with the Mac's Firebase CLI
// sign-in (`firebase login`, an owner of project workout-b4051), so no password is needed or seen. The data is
// saved as DATA_DIR/pending-imports/<hash of the email>.json. When someone signs up on the Mac with that email
// (server.js, auth/signup), the account starts with this data and the file is removed. Unused files are ignored
// after 14 days. Firebase itself is only read, never changed.
'use strict';
process.removeAllListeners('warning');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const FT = process.env.FIREBASE_TOOLS_LIB || '/opt/homebrew/lib/node_modules/firebase-tools/lib/';
const PROJECT = process.env.FIREBASE_PROJECT || 'workout-b4051';
const DATA_DIR = path.resolve(process.env.DATA_DIR || '/Volumes/VCR Drive/WorkOut/data');
const pendingFile = (email) => path.join(DATA_DIR, 'pending-imports', crypto.createHash('sha256').update(email).digest('hex').slice(0, 32) + '.json');

// Firestore REST values -> the same plain JSON the app's own copy makes (timestamps become ISO strings).
function value(v) {
  if ('nullValue' in v) return null;
  if ('booleanValue' in v) return v.booleanValue;
  if ('integerValue' in v) return Number(v.integerValue);
  if ('doubleValue' in v) return v.doubleValue;
  if ('timestampValue' in v) return new Date(v.timestampValue).toISOString();
  if ('stringValue' in v) return v.stringValue;
  if ('bytesValue' in v) return v.bytesValue;
  if ('referenceValue' in v) return v.referenceValue;
  if ('geoPointValue' in v) return v.geoPointValue;
  if ('arrayValue' in v) return (v.arrayValue.values || []).map(value);
  if ('mapValue' in v) return fields(v.mapValue.fields || {});
  return null;
}
function fields(f) { const o = {}; for (const [k, v] of Object.entries(f || {})) o[k] = value(v); return o; }

async function main(emailArg) {
  const email = String(emailArg || '').trim().toLowerCase();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) { console.error('Usage: node server/firebase-to-mac.js someone@example.com'); process.exit(2); }
  if (!fs.existsSync(DATA_DIR)) { console.error(`No data folder at ${DATA_DIR}. Is the VCR Drive connected?`); process.exit(1); }

  const { requireAuth } = require(FT + 'requireAuth');
  const { Client } = require(FT + 'apiv2');
  const acct = require(FT + 'auth').getGlobalDefaultAccount();
  if (!acct) { console.error('The Firebase CLI is not signed in (run: firebase login).'); process.exit(1); }
  await requireAuth({ project: PROJECT, user: acct.user, tokens: acct.tokens });
  const idt = new Client({ urlPrefix: 'https://identitytoolkit.googleapis.com', auth: true, apiVersion: 'v1' });
  const fsApi = new Client({ urlPrefix: 'https://firestore.googleapis.com', auth: true, apiVersion: 'v1' });

  const found = ((await idt.post(`/projects/${PROJECT}/accounts:lookup`, { email: [email] })).body.users || [])[0];
  if (!found) { console.error(`No Firebase account with ${email}.`); process.exit(1); }
  const uid = found.localId;
  const base = `/projects/${PROJECT}/databases/(default)/documents/users/${uid}`;
  const getDoc = async (p) => {
    try { return fields((await fsApi.get(base + p)).body.fields); }
    catch (e) { if (e.status === 404 || (e.context && e.context.response && e.context.response.statusCode === 404)) return null; throw e; }
  };

  const docs = {};
  const profile = await getDoc('');
  if (profile) docs[''] = profile;
  const progress = await getDoc('/progress/data');
  if (progress) docs['progress/data'] = progress;
  let pageToken = '';
  do {
    const r = (await fsApi.get(base + '/images', { queryParams: { pageSize: '300', ...(pageToken ? { pageToken } : {}) } })).body;
    for (const d of r.documents || []) docs['images/' + d.name.split('/').pop()] = fields(d.fields);
    pageToken = r.nextPageToken || '';
  } while (pageToken);

  const dir = path.dirname(pendingFile(email));
  if (!fs.existsSync(dir)) fs.mkdirSync(dir, { mode: 0o700 });
  const out = { email, from: `firebase:${PROJECT}/${uid}`, createdAt: new Date().toISOString(), docs };
  const tmp = pendingFile(email) + '.tmp';
  fs.writeFileSync(tmp, JSON.stringify(out), { mode: 0o600 });
  fs.renameSync(tmp, pendingFile(email));

  const p = progress || {};
  const count = (o) => Object.keys(o || {}).length;
  console.log(`Ready for ${email} (Firebase ${uid}):`);
  console.log(`  profile: ${profile ? 'yes' : 'none'}; progress: ${progress ? 'yes' : 'none'}; photos: ${Object.keys(docs).filter((k) => k.startsWith('images/')).length}`);
  console.log(`  days with food: ${count(p.foodDataByDate)}, weights: ${count(p.weightByDate)}, workout days: ${count(p.workoutDataByDate)}, lifting days: ${count(p.weightLiftedByDate)}, workouts: ${count(p.workoutTypes)}, saved foods: ${count(p.customFoods)}`);
  console.log(`  ${(Buffer.byteLength(JSON.stringify(docs)) / 1024).toFixed(0)} KB in ${pendingFile(email)}`);
  console.log('  It becomes that account\'s data when the account is created on the Mac (Create one here, same email).');
}

module.exports = { pendingFile };
if (require.main === module) main(process.argv[2]).catch((e) => { console.error('Failed:', e.status || '', e.message); process.exit(1); });
