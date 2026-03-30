# ROAD·AI — India Pothole Detection System v4.0
### AI-Powered · YOLO + Gemini · GPS Auto-Tag · All India Map · Shareable Reports

---

## ✅ STEP 1 — Get Your 3 Free API Keys

### 1A. Gemini API Key (AI Vision Analysis)
1. Go to → https://aistudio.google.com
2. Click **"Get API Key"** (top right)
3. Click **"Create API Key"**
4. Copy the key — looks like: `AIzaSy...`

### 1B. Roboflow API Key (YOLO Pothole Detection)
1. Go to → https://app.roboflow.com
2. Sign up with Google
3. Go to **Settings → Roboflow API**
4. Copy your **Private API Key** — looks like: `rf_abc123...`

### 1C. Firebase Keys (Database + Image Storage)
1. Go to → https://console.firebase.google.com
2. Click **"Add Project"** → Name it `road-ai-india` → Create
3. Click **"</> Web"** icon → Register App → copy the firebaseConfig
4. Enable Firestore: Build → Firestore → Create → Test mode → Enable
5. Enable Storage: Build → Storage → Get started → Test mode → Done

---

## ✅ STEP 2 — Setup Project

```bash
npm create vite@latest road-ai -- --template react
cd road-ai
npm install
npm install firebase
```

Copy `src/App.jsx` and `src/firebase.js` into the src/ folder.

---

## ✅ STEP 3 — Create .env File

Create a file named `.env` in the root folder:

```
VITE_GEMINI_API_KEY=your_gemini_key
VITE_ROBOFLOW_API_KEY=your_roboflow_key
VITE_FIREBASE_API_KEY=from_firebase_config
VITE_FIREBASE_AUTH_DOMAIN=project.firebaseapp.com
VITE_FIREBASE_PROJECT_ID=your-project-id
VITE_FIREBASE_STORAGE_BUCKET=project.appspot.com
VITE_FIREBASE_MESSAGING_SENDER_ID=123456789
VITE_FIREBASE_APP_ID=1:123:web:abc
```

---

## ✅ STEP 4 — Run

```bash
npm run dev
```
Open http://localhost:5173

---

## ✅ STEP 5 — Deploy on Vercel (Free)

1. Push to GitHub (`.env` is blocked by `.gitignore`)
2. Go to vercel.com → Add New Project → select repo
3. Add all 8 env variables in Vercel dashboard
4. Deploy → live!

---

## Free Limits

| Service | Free limit |
|---------|-----------|
| Gemini API | 1,500 req/day |
| Roboflow YOLO | 1,000 req/month |
| Firebase Firestore | 50,000 reads/day |
| Firebase Storage | 5 GB |
| Vercel hosting | Unlimited |
| OpenStreetMap | Unlimited |
