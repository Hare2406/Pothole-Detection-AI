import { initializeApp } from "firebase/app";
import { getFirestore, collection, addDoc, serverTimestamp } from "firebase/firestore";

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

const dummyReports = [
  // Khairatabad
  { lat: 17.4124, lng: 78.4604, city: "Hyderabad", district: "Hyderabad", state: "Telangana", severity: "HIGH", confidence: 92, risk: "Immediate tyre burst risk", imageUrl: "https://loremflickr.com/400/300/pothole,road?lock=1" },
  { lat: 17.4105, lng: 78.4621, city: "Hyderabad", district: "Hyderabad", state: "Telangana", severity: "MEDIUM", confidence: 85, risk: "Slight alignment risk", imageUrl: "https://loremflickr.com/400/300/pothole,road?lock=2" },
  { lat: 17.4140, lng: 78.4580, city: "Hyderabad", district: "Hyderabad", state: "Telangana", severity: "HIGH", confidence: 96, risk: "Multiple deep craters", imageUrl: "https://loremflickr.com/400/300/pothole,road?lock=3" },
  // Lakdikapul
  { lat: 17.4022, lng: 78.4651, city: "Hyderabad", district: "Hyderabad", state: "Telangana", severity: "HIGH", confidence: 94, risk: "Accident risk for two-wheelers", imageUrl: "https://loremflickr.com/400/300/pothole,road?lock=4" },
  { lat: 17.4045, lng: 78.4630, city: "Hyderabad", district: "Hyderabad", state: "Telangana", severity: "LOW", confidence: 80, risk: "Minor surface damage", imageUrl: "https://loremflickr.com/400/300/pothole,road?lock=5" },
  { lat: 17.4005, lng: 78.4678, city: "Hyderabad", district: "Hyderabad", state: "Telangana", severity: "MEDIUM", confidence: 88, risk: "Waterlogging potential", imageUrl: "https://loremflickr.com/400/300/pothole,road?lock=6" }
];

async function seed() {
  console.log("Seeding dummy reports with real images to Firebase...");
  for (const report of dummyReports) {
    try {
      await addDoc(collection(db, "reports"), {
        imageUrl: report.imageUrl,
        severity: report.severity,
        confidenceScore: report.confidence,
        repairUrgency: report.severity === "HIGH" ? "Immediate" : "Within 1 week",
        lat: report.lat.toString(),
        lng: report.lng.toString(),
        accuracy: 10,
        city: report.city,
        state: report.state,
        district: report.district,
        road: "Main Road",
        dimensions: { estimatedWidth: "40cm", estimatedDepth: "10cm" },
        riskFactors: [report.risk],
        immediateAction: "Drive carefully",
        yoloDetected: true,
        yoloBoxes: 1,
        timestamp: serverTimestamp(),
      });
      console.log(`Added report at ${report.lat}, ${report.lng}`);
    } catch (e) {
      console.error("Error adding doc:", e.message);
    }
  }
  console.log("Done!");
  process.exit(0);
}

seed();
