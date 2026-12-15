// MOTRIVA accounts and cloud saving (Firebase Authentication + Cloud Firestore).
// The app always saves on the phone first. When signed in, it also saves one copy per user
// in Firestore at users/{uid}. Document photos are not uploaded.
const SDK = 'https://www.gstatic.com/firebasejs/13.4.0/';
const APP_VERSION = '1.4.0';
const cfg = window.MOTRIVA_FIREBASE || {};
const C = window.MTVCloud = { configured: !!cfg.apiKey, status: 'loading', user: null, last: null, error: null, conflict: null };
const emit = () => window.dispatchEvent(new Event('mtv-cloud'));
const MTV = () => window.MTV;

const MSG = {
  'auth/email-already-in-use': 'This email already has an account. Sign in instead.',
  'auth/invalid-email': 'That email address does not look right.',
  'auth/weak-password': 'Use a stronger password, at least 8 characters.',
  'auth/invalid-credential': 'Email or password is not correct.',
  'auth/wrong-password': 'Email or password is not correct.',
  'auth/user-not-found': 'Email or password is not correct.',
  'auth/missing-password': 'Enter your password.',
  'auth/too-many-requests': 'Too many tries. Wait a few minutes and try again.',
  'auth/network-request-failed': 'No internet connection. Try again when you are online.',
  'auth/requires-recent-login': 'Please sign in again, then try once more.',
  'auth/user-disabled': 'This account has been switched off.',
  'auth/operation-not-allowed': 'Email sign-in is not switched on in Firebase yet.',
  'auth/unauthorized-domain': 'This website is not on the Firebase allowed list yet.',
  'permission-denied': 'The account database refused the request. Check the Firestore rules.',
  'unavailable': 'No internet connection. Your records are safe on this phone.'
};
const nice = e => { const err = new Error(MSG[e && e.code] || (e && e.message) || 'Something went wrong. Try again.'); err.code = e && e.code; return err; };
const timeout = (p, ms) => Promise.race([p, new Promise((_, r) => setTimeout(() => r({ code: 'timeout' }), ms))]);

if (!C.configured) {
  C.status = 'off'; emit();
} else {
  try {
    const [fa, au, fs] = await Promise.all([
      import(SDK + 'firebase-app.js'),
      import(SDK + 'firebase-auth.js'),
      import(SDK + 'firebase-firestore.js')
    ]);
    const app = fa.initializeApp(cfg);
    const auth = au.getAuth(app);
    const db = fs.getFirestore(app);
    const ref = uid => fs.doc(db, 'users', uid);

    let timer = null, pending = false, busy = false, dirty = false;

    const strip = s => {
      const c = JSON.parse(JSON.stringify(s));
      for (const k of ['docs', 'fuel', 'services', 'vehicles']) c[k] = (c[k] || []).map(d => ({ ...d, img: d.img ? '__local__' : '' }));
      delete c.ui;
      return c;
    };

    async function push(force) {
      if (!C.user) return;
      const s = MTV().get();
      if (!s.profile || !s.profile.onboarded) return;
      if (!navigator.onLine) { C.status = 'waiting'; pending = true; emit(); return; }
      const data = JSON.stringify(strip(s));
      if (data.length > 900000) { C.status = 'error'; C.error = 'Too many records to save in one account copy. Export a backup.'; emit(); return; }
      C.status = 'syncing'; emit();
      try {
        await timeout(fs.setDoc(ref(C.user.uid), { data, mod: s.mod || Date.now(), email: C.user.email, app: APP_VERSION, saved: fs.serverTimestamp() }), 20000);
        if (s.owner !== C.user.uid) MTV().mark(C.user.uid);
        C.status = 'synced'; C.last = Date.now(); C.error = null; pending = false; dirty = false;
      } catch (e) {
        pending = true;
        if (e.code === 'timeout' || e.code === 'unavailable') { C.status = 'waiting'; }
        else { C.status = 'error'; C.error = nice(e).message; }
      }
      emit();
    }
    C.push = push;

    async function readCloud(uid) {
      const snap = await timeout(fs.getDoc(ref(uid)), 15000);
      if (!snap.exists()) return null;
      const d = snap.data();
      try { return { state: JSON.parse(d.data), mod: d.mod || 0 }; } catch (e) { return null; }
    }

    // Decide whose records win when a user signs in or opens the app.
    async function reconcile(interactive) {
      const uid = C.user.uid, local = MTV().get();
      let cloud;
      try { cloud = await readCloud(uid); }
      catch (e) { C.status = 'waiting'; emit(); return 'offline'; }
      const localHas = !MTV().isEmpty() && local.profile && local.profile.onboarded;
      if (!cloud) { if (localHas) await push(); else { C.status = 'idle'; emit(); } return 'empty'; }
      const mine = local.owner === uid;
      if (!localHas) { cloud.state.owner = uid; MTV().replace(cloud.state); C.status = 'synced'; C.last = Date.now(); emit(); return 'pulled'; }
      if (mine) {
        if ((cloud.mod || 0) > (local.mod || 0)) { cloud.state.owner = uid; MTV().replace(cloud.state); C.status = 'synced'; C.last = Date.now(); emit(); return 'pulled'; }
        if ((local.mod || 0) > (cloud.mod || 0)) { await push(); return 'pushed'; }
        C.status = 'synced'; C.last = Date.now(); emit(); return 'same';
      }
      // Phone has someone else's (or unowned) records and the account has records too.
      C.conflict = { cloud, cloudVehicles: (cloud.state.vehicles || []).length, cloudMod: cloud.mod };
      if (!interactive) { C.status = 'idle'; emit(); return 'conflict'; }
      return 'conflict';
    }

    C.resolve = async choice => {
      const cf = C.conflict; C.conflict = null;
      if (choice === 'cloud' && cf) { cf.cloud.state.owner = C.user.uid; MTV().replace(cf.cloud.state); C.status = 'synced'; C.last = Date.now(); emit(); }
      else { MTV().mark(C.user.uid); await push(true); }
    };

    C.signUp = async (email, pw) => {
      busy = true;
      try { const r = await au.createUserWithEmailAndPassword(auth, email, pw); C.user = r.user; await push(); emit(); }
      catch (e) { throw nice(e); }
      finally { busy = false; }
    };

    C.signIn = async (email, pw) => {
      busy = true;
      try { const r = await au.signInWithEmailAndPassword(auth, email, pw); C.user = r.user; emit(); return await reconcile(true); }
      catch (e) { throw nice(e); }
      finally { busy = false; }
    };

    C.reset = async email => { try { await au.sendPasswordResetEmail(auth, email); } catch (e) { throw nice(e); } };

    C.signOut = async () => {
      if (timer) { clearTimeout(timer); timer = null; }
      if (dirty || pending || C.status === 'error') await push(true);
      if (pending) return { ok: false, msg: 'Some changes are not in your account yet. Connect to the internet, then sign out.' };
      try { await au.signOut(auth); C.user = null; C.status = 'idle'; C.last = null; emit(); return { ok: true }; }
      catch (e) { return { ok: false, msg: nice(e).message }; }
    };

    C.wipe = async () => {
      if (!C.user) return;
      try { await timeout(fs.deleteDoc(ref(C.user.uid)), 15000); C.status = 'idle'; emit(); }
      catch (e) { throw e.code === 'timeout' ? new Error('No internet. Connect and try again.') : nice(e); }
    };

    C.deleteAccount = async pw => {
      const u = auth.currentUser;
      if (!u) throw new Error('You are not signed in.');
      try {
        await au.reauthenticateWithCredential(u, au.EmailAuthProvider.credential(u.email, pw));
        await timeout(fs.deleteDoc(ref(u.uid)), 15000);
        await au.deleteUser(u);
        C.user = null; C.status = 'idle'; emit();
      } catch (e) { throw e.code === 'timeout' ? new Error('No internet. Connect and try again.') : nice(e); }
    };

    window.addEventListener('mtv-saved', () => { if (!C.user) return; dirty = true; clearTimeout(timer); timer = setTimeout(() => { timer = null; push(); }, 1500); });
    window.addEventListener('online', () => { if (C.user && pending) push(); });

    C.status = 'idle';
    au.onAuthStateChanged(auth, async u => {
      C.user = u; emit();
      if (u && !busy) await reconcile(false);
    });
  } catch (e) {
    C.status = 'unavailable';
    C.error = navigator.onLine ? 'Could not load the account service.' : 'You are offline. Accounts will connect when you are online.';
    emit();
  }
}
