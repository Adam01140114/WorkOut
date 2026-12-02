// Stands in for the Firebase SDK when the app is opened from the Mac (the Tailscale link). index.html itself is
// unchanged: the Mac's server (server/server.js) swaps the three Firebase <script> tags for this file. It provides
// the part of the Firebase "compat" API the app uses, backed by the Mac's /api/:
//   firebase.initializeApp(config)
//   firebase.auth(): onAuthStateChanged, signInWithEmailAndPassword, createUserWithEmailAndPassword, signOut,
//                    currentUser { uid, email, delete() }
//   firebase.firestore(): collection(..).doc(..) get/set/update/delete, collection(..).get()
//
// Firebase is contacted in one case only: an account's first sign-in on the Mac (or a sign-up with an email the Mac
// doesn't know). Then this file signs in to Firebase with the same email and password, copies that account's profile,
// progress and photos to the Mac, signs out of Firebase, and never contacts Firebase for that account again.
// GitHub Pages doesn't load this file; that copy of the app keeps using Firebase.
(function () {
  'use strict';
  const BASE = location.pathname.replace(/[^/]*$/, ''); // "/workout/" on the Tailscale link, "/" on localhost
  const API = BASE + 'api/';
  const SDK = 'https://www.gstatic.com/firebasejs/10.7.1/';

  class FirebaseError extends Error {
    constructor(code, message) { super(message); this.name = 'FirebaseError'; this.code = code; }
  }

  async function call(method, route, body) {
    let res;
    try {
      res = await fetch(API + route, {
        method, credentials: 'same-origin', cache: 'no-store',
        headers: { 'X-Workout-Client': '1', 'X-Base-Path': BASE, ...(body === undefined ? {} : { 'Content-Type': 'application/json' }) },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
    } catch (e) {
      throw new FirebaseError('unavailable', "Can't reach the Mac right now. Check your connection and try again.");
    }
    let json = null;
    try { json = await res.json(); } catch (e) { /* not JSON */ }
    if (!res.ok) {
      const err = (json && json.error) || {};
      throw new FirebaseError(err.code || 'unknown', err.message || `The Mac answered ${res.status}. Please try again.`);
    }
    return json;
  }

  // JSON copy: Dates (and Firestore Timestamps) become ISO strings, undefined fields are dropped.
  function plain(v) {
    if (v === null || v === undefined) return v;
    if (typeof v.toDate === 'function') return v.toDate().toISOString();
    if (v instanceof Date) return v.toISOString();
    if (Array.isArray(v)) return v.map(plain);
    if (typeof v === 'object') {
      const out = {};
      for (const [k, x] of Object.entries(v)) if (x !== undefined) out[k] = plain(x);
      return out;
    }
    return v;
  }
  const enc = (segs) => segs.map(encodeURIComponent).join('/');

  // ---------------------------------------------------------------- auth
  let current = null, ready = false, config = null;
  const listeners = new Set();
  const auth = {
    currentUser: null,
    onAuthStateChanged(cb) {
      listeners.add(cb);
      if (ready) setTimeout(() => listeners.has(cb) && cb(current), 0);
      return () => listeners.delete(cb);
    },
    async signInWithEmailAndPassword(email, password) {
      try {
        const r = await call('POST', 'auth/login', { email, password });
        setUser(r.user);
        return { user: current };
      } catch (e) {
        if (e.code !== 'auth/user-not-found') throw e;
        if (await copyFromFirebase(email, password)) return { user: current };
        throw new FirebaseError('auth/user-not-found', 'No account with that email on this Mac yet. Tap "Create one here" to make one.');
      }
    },
    async createUserWithEmailAndPassword(email, password) {
      // Same email and password as an account on the old server? Bring that account's data along.
      if (await copyFromFirebase(email, password)) return { user: current };
      const r = await call('POST', 'auth/signup', { email, password });
      setUser(r.user);
      return { user: current };
    },
    async signOut() {
      await call('POST', 'auth/logout', {}).catch(() => {});
      setUser(null);
    },
  };
  function makeUser(u) {
    return u ? {
      uid: u.uid, email: u.email, emailVerified: false, isAnonymous: false, providerId: 'mac',
      delete: async () => { await call('DELETE', 'auth/account'); setUser(null); },
    } : null;
  }
  function setUser(u) {
    const was = current;
    if (!u && !was) { auth.currentUser = null; return; } // already signed out: don't announce it twice
    current = makeUser(u);
    auth.currentUser = current;
    ready = true;
    for (const cb of [...listeners]) {
      try { cb(current); } catch (e) { setTimeout(() => { throw e; }, 0); }
    }
  }
  call('GET', 'auth/me').then(
    (r) => { current = makeUser(r.user); auth.currentUser = current; },
    (e) => { console.warn('Could not check the sign-in:', e.message); },
  ).finally(() => {
    ready = true;
    for (const cb of [...listeners]) {
      try { cb(current); } catch (e) { setTimeout(() => { throw e; }, 0); }
    }
  });

  // ---------------------------------------------------------------- firestore
  function snapshot(segs, data) {
    return {
      id: segs[segs.length - 1],
      exists: data !== undefined,
      ref: docRef(segs),
      data: () => (data === undefined ? undefined : JSON.parse(JSON.stringify(data))),
    };
  }
  function docRef(segs) {
    return {
      id: segs[segs.length - 1],
      path: segs.join('/'),
      collection: (name) => colRef([...segs, String(name)]),
      async get() { const r = await call('GET', 'doc/' + enc(segs)); return snapshot(segs, r.exists ? r.data : undefined); },
      async set(data, opts) { await call('PUT', 'doc/' + enc(segs), { data: plain(data), merge: !!(opts && opts.merge) }); },
      async update(data) { await call('PATCH', 'doc/' + enc(segs), { data: plain(data) }); },
      async delete() { await call('DELETE', 'doc/' + enc(segs)); },
    };
  }
  function colRef(segs) {
    return {
      id: segs[segs.length - 1],
      path: segs.join('/'),
      doc: (id) => docRef([...segs, String(id)]),
      async get() {
        const r = await call('GET', 'list/' + enc(segs));
        const docs = r.docs.map(d => snapshot([...segs, d.id], d.data));
        return { docs, size: docs.length, empty: docs.length === 0, forEach: (fn) => docs.forEach(fn) };
      },
    };
  }
  const firestore = { collection: (name) => colRef([String(name)]) };

  // ---------------------------------------------------------------- one-time copy from Firebase
  const triedFirebase = new Set(); // email+password pairs Firebase already refused (sign-in retries while typing)
  let realFirebase = null;

  function loadScript(src) {
    return new Promise((ok, fail) => {
      const s = document.createElement('script');
      s.src = src; s.async = false;
      s.onload = ok; s.onerror = () => fail(new Error('could not load ' + src));
      document.head.appendChild(s);
    });
  }
  async function loadRealFirebase() {
    if (realFirebase) return realFirebase;
    const mine = window.firebase;
    try {
      window.firebase = undefined; // the SDK scripts register themselves on window.firebase
      const timeout = new Promise((_, fail) => setTimeout(() => fail(new Error('timed out')), 15000));
      await Promise.race([timeout, (async () => {
        await loadScript(SDK + 'firebase-app-compat.js');
        await loadScript(SDK + 'firebase-auth-compat.js');
        await loadScript(SDK + 'firebase-firestore-compat.js');
      })()]);
      if (!window.firebase || typeof window.firebase.initializeApp !== 'function') throw new Error('no SDK');
      realFirebase = window.firebase;
      return realFirebase;
    } finally {
      window.firebase = mine;
    }
  }

  function status(text) {
    for (const id of ['loginError', 'signupError']) {
      const err = document.getElementById(id);
      if (!err || !err.parentNode) continue;
      let p = document.getElementById(id + 'MacStatus');
      if (!p) {
        p = document.createElement('p');
        p.id = id + 'MacStatus'; p.className = 'auth-toggle'; p.setAttribute('role', 'status');
        err.parentNode.insertBefore(p, err);
      }
      p.textContent = text;
      p.hidden = !text;
    }
  }

  // Returns true when the account was copied (and is now signed in here), false when Firebase has no account
  // with this email and password (or can't be reached). Throws when the copy itself fails.
  async function copyFromFirebase(email, password) {
    const key = String(email).trim().toLowerCase() + '\n' + password;
    if (!config || triedFirebase.has(key)) return false;
    status('Checking the old server (Firebase) for your data…');
    let fb;
    try { fb = await loadRealFirebase(); }
    catch (e) { console.warn('Firebase is unavailable:', e.message); status(''); return false; }
    const app = fb.initializeApp(config, 'copy-to-mac-' + Date.now());
    let signedIn = false;
    try {
      let cred;
      try { cred = await app.auth().signInWithEmailAndPassword(String(email).trim(), password); }
      catch (e) { triedFirebase.add(key); status(''); return false; }
      signedIn = true;
      status('Copying your data to this Mac…');
      const uid = cred.user.uid, store = app.firestore(), user = store.collection('users').doc(uid);
      const docs = {};
      const profile = await user.get();
      if (profile.exists) docs[''] = plain(profile.data());
      const progress = await user.collection('progress').doc('data').get();
      if (progress.exists) docs['progress/data'] = plain(progress.data());
      const images = await user.collection('images').get();
      images.forEach(d => { docs['images/' + d.id] = plain(d.data()); });
      const r = await call('POST', 'auth/import', { email, password, docs });
      status('');
      setUser(r.user);
      return true;
    } catch (e) {
      status('');
      if (e instanceof FirebaseError && e.code.startsWith('auth/')) throw e;
      throw new FirebaseError('copy-failed', "Found your account on the old server, but couldn't copy its data to this Mac: " + (e.message || e));
    } finally {
      if (signedIn) { try { await app.auth().signOut(); } catch (e) { /* ignore */ } }
      try { await app.delete(); } catch (e) { /* ignore */ }
    }
  }

  // A line on the sign-in screen saying where this copy keeps its data.
  document.addEventListener('DOMContentLoaded', () => {
    const tag = document.querySelector('.auth-brand-tag');
    if (tag && !document.getElementById('macStorageNote')) {
      const note = document.createElement('div');
      note.id = 'macStorageNote'; note.className = 'auth-brand-tag';
      note.textContent = 'Your data is saved on your Mac';
      tag.after(note);
    }
  });

  window.firebase = {
    isLocalBackend: true,
    // For the Mac-only parts of the app (meal photos): calls this server's /api/ with the app's headers.
    localApi: { base: BASE, call },
    initializeApp(c) { config = c || null; return { name: '[DEFAULT]', options: c }; },
    auth: () => auth,
    firestore: () => firestore,
  };
})();
