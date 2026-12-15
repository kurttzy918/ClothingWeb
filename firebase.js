// firebase.js
import { initializeApp } from "https://www.gstatic.com/firebasejs/10.13.0/firebase-app.js";
import {
  getFirestore, collection, addDoc, onSnapshot, serverTimestamp,
  doc, getDoc, setDoc, updateDoc, deleteDoc, runTransaction,
  query, orderBy, getDocs
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-firestore.js";
import {
  getAuth, signInWithEmailAndPassword, signOut as fbSignOut, onAuthStateChanged
} from "https://www.gstatic.com/firebasejs/10.13.0/firebase-auth.js";

const firebaseConfig = {
  apiKey: "AIzaSyDT3huKGYUYjbJHU3w6JA4cX0nwtLdLyqk",
  authDomain: "kimkurtclothing.firebaseapp.com",
  projectId: "kimkurtclothing",
  storageBucket: "kimkurtclothing.firebasestorage.app",
  messagingSenderId: "85477968976",
  appId: "1:85477968976:web:f1dd06ecb3e1b771899555",
  measurementId: "G-2FJLYL7FB9"
};

const configured =
  !!firebaseConfig.projectId && !firebaseConfig.projectId.startsWith("YOUR_");

let app = null, db = null, auth = null;
if (configured) {
  try {
    app = initializeApp(firebaseConfig);
    db = getFirestore(app);
    auth = getAuth(app);
  } catch (err) {
    console.error("[KK_FB] Firebase init failed", err);
  }
}

export const fb = {
  ready: !!db,
  db, auth, app,
  serverTimestamp,

  watchCatalogue(cb) {
    if (!db) return () => {};
    return onSnapshot(collection(db, "products"), snap => {
      const map = {};
      snap.forEach(d => { map[d.id] = { id: d.id, ...d.data() }; });
      cb(map);
    }, err => console.error("[KK_FB] catalogue listener error", err));
  },

  watchInventory(cb) {
    if (!db) return () => {};
    return onSnapshot(collection(db, "inventory"), snap => {
      const map = {};
      snap.forEach(d => { map[d.id] = d.data().sizes || {}; });
      cb(map);
    }, err => console.error("[KK_FB] inventory listener error", err));
  },

  /* Models collection */
  watchModels(cb) {
    if (!db) return () => {};
    return onSnapshot(collection(db, "models"), snap => {
      const list = [];
      snap.forEach(d => list.push({ id: d.id, ...d.data() }));
      list.sort((a, b) => String(a.id).localeCompare(String(b.id), undefined, { numeric: true }));
      cb(list);
    }, err => console.error("[KK_FB] models listener error", err));
  },

  async saveModel(id, data) {
    if (!db) throw new Error("Firebase not connected");
    await setDoc(doc(db, "models", id), { ...data, updatedAt: serverTimestamp() }, { merge: true });
    return id;
  },

  async deleteModel(id) {
    if (!db) throw new Error("Firebase not connected");
    await deleteDoc(doc(db, "models", id));
  },

  async seedModels(models) {
    if (!db) throw new Error("Firebase not connected");
    const existing = await getDocs(collection(db, "models"));
    if (!existing.empty) throw new Error("Models collection is not empty — seeding skipped");
    for (const m of models) {
      const { id, ...rest } = m;
      await setDoc(doc(db, "models", id), { ...rest, updatedAt: serverTimestamp() });
    }
  },

  async submitInquiry(data) {
    if (!db) throw new Error("Firebase not connected");
    await addDoc(collection(db, "inquiries"), {
      ...data, status: "new", createdAt: serverTimestamp()
    });
  },

  async subscribe(email) {
    if (!db) throw new Error("Firebase not connected");
    await addDoc(collection(db, "subscribers"), {
      email, source: "web", createdAt: serverTimestamp()
    });
  },

  async createOrder(orderId, order) {
    if (!db) throw new Error("Firebase not connected");
    await setDoc(doc(db, "orders", orderId), order);
    return orderId;
  },

  async signIn(email, password) {
    if (!auth) throw new Error("Firebase Auth not configured");
    const cred = await signInWithEmailAndPassword(auth, email, password);
    return cred.user;
  },

  async signOut() {
    if (auth) await fbSignOut(auth);
  },

  onAuth(cb) {
    if (!auth) { cb(null); return () => {}; }
    return onAuthStateChanged(auth, cb);
  },

  async isAdmin(uid) {
    if (!db || !uid) return false;
    try {
      const snap = await getDoc(doc(db, "admins", uid));
      return snap.exists();
    } catch (err) {
      console.error("[KK_FB] admin check failed", err);
      return false;
    }
  },

  watchOrders(cb) {
    if (!db) return () => {};
    const q = query(collection(db, "orders"), orderBy("createdAt", "desc"));
    return onSnapshot(q, snap => {
      const list = [];
      snap.forEach(d => list.push({ id: d.id, ...d.data() }));
      cb(list);
    }, err => console.error("[KK_FB] orders listener error", err));
  },

  async confirmOrder(orderId) {
    if (!db) throw new Error("Firebase not connected");
    await runTransaction(db, async (tx) => {
      const orderRef = doc(db, "orders", orderId);
      const orderSnap = await tx.get(orderRef);
      if (!orderSnap.exists()) throw new Error("Order not found");
      const order = orderSnap.data();
      if (order.status !== "Pending Confirmation") {
        throw new Error(`Order is "${order.status}" — cannot confirm`);
      }

      const deduct = {};
      for (const it of order.items || []) {
        const key = it.productId + "|" + it.size;
        deduct[key] = (deduct[key] || 0) + it.qty;
      }

      const invRefs = {}, invData = {};
      for (const key of Object.keys(deduct)) {
        const pid = key.split("|")[0];
        if (!invRefs[pid]) {
          const r = doc(db, "inventory", pid);
          invRefs[pid] = r;
          const s = await tx.get(r);
          invData[pid] = s.exists() ? { ...(s.data().sizes || {}) } : {};
        }
      }

      for (const [key, qty] of Object.entries(deduct)) {
        const [pid, size] = key.split("|");
        const sizes = invData[pid];
        const avail = sizes[size] ?? 0;
        if (avail < qty) {
          throw new Error(`Insufficient stock for size ${size}: ${avail} available, ${qty} ordered`);
        }
        sizes[size] = avail - qty;
      }

      for (const [pid, sizes] of Object.entries(invData)) {
        tx.set(invRefs[pid], { sizes, updatedAt: serverTimestamp() }, { merge: true });
      }

      const history = Array.isArray(order.statusHistory) ? [...order.statusHistory] : [];
      history.push({ status: "Confirmed", at: Date.now() });
      tx.update(orderRef, {
        status: "Confirmed",
        statusHistory: history,
        updatedAt: serverTimestamp()
      });
    });
  },

  async setOrderStatus(orderId, status) {
    if (!db) throw new Error("Firebase not connected");
    const orderRef = doc(db, "orders", orderId);
    const snap = await getDoc(orderRef);
    if (!snap.exists()) throw new Error("Order not found");
    const data = snap.data();
    const history = Array.isArray(data.statusHistory) ? [...data.statusHistory] : [];
    history.push({ status, at: Date.now() });
    await updateDoc(orderRef, {
      status, statusHistory: history, updatedAt: serverTimestamp()
    });
  },

  watchProducts(cb) {
    if (!db) return () => {};
    return onSnapshot(collection(db, "products"), snap => {
      const list = [];
      snap.forEach(d => list.push({ id: d.id, ...d.data() }));
      cb(list);
    }, err => console.error("[KK_FB] products listener error", err));
  },

  async saveProduct(id, data) {
    if (!db) throw new Error("Firebase not connected");
    await setDoc(doc(db, "products", id), { ...data, updatedAt: serverTimestamp() }, { merge: true });
    return id;
  },

  async deleteProduct(id) {
    if (!db) throw new Error("Firebase not connected");
    await deleteDoc(doc(db, "products", id));
  },

  async setStock(productId, sizes) {
    if (!db) throw new Error("Firebase not connected");
    await setDoc(doc(db, "inventory", productId), { sizes, updatedAt: serverTimestamp() }, { merge: true });
  },

  watchInquiries(cb) {
    if (!db) return () => {};
    const q = query(collection(db, "inquiries"), orderBy("createdAt", "desc"));
    return onSnapshot(q, snap => {
      const list = [];
      snap.forEach(d => list.push({ id: d.id, ...d.data() }));
      cb(list);
    }, err => console.error("[KK_FB] inquiries listener error", err));
  },

  watchSubscribers(cb) {
    if (!db) return () => {};
    const q = query(collection(db, "subscribers"), orderBy("createdAt", "desc"));
    return onSnapshot(q, snap => {
      const list = [];
      snap.forEach(d => list.push({ id: d.id, ...d.data() }));
      cb(list);
    }, err => console.error("[KK_FB] subscribers listener error", err));
  },

  async seedCatalogue(products, inventory) {
    if (!db) throw new Error("Firebase not connected");
    const existing = await getDocs(collection(db, "products"));
    if (!existing.empty) throw new Error("Catalogue is not empty — seeding skipped");
    for (const p of products) {
      const { id, stock, ...rest } = p;
      await setDoc(doc(db, "products", id), { ...rest, updatedAt: serverTimestamp() });
      await setDoc(doc(db, "inventory", id), { sizes: stock || {}, updatedAt: serverTimestamp() });
    }
  }
};

export default fb;