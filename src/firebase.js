import { initializeApp } from "firebase/app";
import { getFirestore } from "firebase/firestore";
import { getStorage } from "firebase/storage";
import { getAnalytics } from "firebase/analytics";

const firebaseConfig = {
  apiKey:            import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain:        import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId:         import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket:     import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId:             import.meta.env.VITE_FIREBASE_APP_ID,
  measurementId:     import.meta.env.VITE_FIREBASE_MEASUREMENT_ID,
};

// Only initialise Firebase if real keys are provided
const hasFirebaseKeys =
  firebaseConfig.apiKey && !firebaseConfig.apiKey.includes("your_");

let db = null;
let storage = null;
let analytics = null;

if (hasFirebaseKeys) {
  try {
    const app = initializeApp(firebaseConfig);
    db      = getFirestore(app);
    storage = getStorage(app);
    analytics = getAnalytics(app);
  } catch (e) {
    console.warn("Firebase init failed:", e.message);
  }
} else {
  console.warn("Firebase keys not set — map/save features disabled. Add keys to .env to enable.");
}

export { db, storage, analytics };
