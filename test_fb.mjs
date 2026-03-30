import { initializeApp } from "firebase/app";
import { getFirestore, collection, getDocs, limit, query } from "firebase/firestore";

const firebaseConfig = {
  apiKey:            process.env.VITE_FIREBASE_API_KEY,
  authDomain:        process.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId:         process.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket:     process.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: process.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId:             process.env.VITE_FIREBASE_APP_ID
};

const app = initializeApp(firebaseConfig);
const db = getFirestore(app);

async function run() {
    try {
        const q = query(collection(db, 'reports'), limit(5));
        const snap = await getDocs(q);
        console.log("Number of reports fetched:", snap.size);
        snap.forEach(doc => {
           console.log("Report ID:", doc.id);
        });
        process.exit(0);
    } catch (e) {
        console.error("TEST FAILED:", e.message);
        process.exit(1);
    }
}
run();
