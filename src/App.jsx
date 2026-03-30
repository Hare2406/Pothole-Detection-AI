import { useState, useRef, useEffect, useCallback } from "react";
import { db, storage } from "./firebase";
import { collection, addDoc, onSnapshot, serverTimestamp, query, orderBy } from "firebase/firestore";
import { ref, uploadBytes, getDownloadURL } from "firebase/storage";

// ── Dynamically load Leaflet ──────────────────────────────────────────────
const loadLeaflet = () => new Promise(resolve => {
  if (window.L) { resolve(window.L); return; }
  const css = document.createElement("link");
  css.rel = "stylesheet";
  css.href = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.css";
  document.head.appendChild(css);
  const sc = document.createElement("script");
  sc.src = "https://cdnjs.cloudflare.com/ajax/libs/leaflet/1.9.4/leaflet.min.js";
  sc.onload = () => resolve(window.L);
  document.head.appendChild(sc);
});

// ── Severity config ───────────────────────────────────────────────────────
const SEV = {
  NONE:   { label:"NO POTHOLE",  color:"#60a5fa", bg:"rgba(96,165,250,0.1)",  border:"rgba(96,165,250,0.4)",  icon:"✓" },
  LOW:    { label:"LOW RISK",    color:"#22c55e", bg:"rgba(34,197,94,0.1)",   border:"rgba(34,197,94,0.4)",   icon:"⬟" },
  MEDIUM: { label:"MEDIUM RISK", color:"#f59e0b", bg:"rgba(245,158,11,0.1)",  border:"rgba(245,158,11,0.4)",  icon:"▲" },
  HIGH:   { label:"HIGH RISK",   color:"#ef4444", bg:"rgba(239,68,68,0.1)",   border:"rgba(239,68,68,0.4)",   icon:"⬡" },
};

// ── STEP 1: YOLO detection via Roboflow ──────────────────────────────────
const runYOLO = async (base64Image) => {
  try {
    const KEY = import.meta.env.VITE_ROBOFLOW_API_KEY;
    if (!KEY) return { detected: true, confidence: null, boxes: [] }; // skip if no key

    // Remove data URL prefix
    const imageData = base64Image.includes(",") ? base64Image.split(",")[1] : base64Image;

    const res = await fetch(
      `https://detect.roboflow.com/pothole-v8/1?api_key=${KEY}&confidence=40&overlap=30`,
      {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: imageData,
      }
    );
    const data = await res.json();
    const boxes = data.predictions || [];
    const detected = boxes.length > 0;
    const topConf = detected ? Math.round(Math.max(...boxes.map(b => b.confidence)) * 100) : 0;
    return { detected, confidence: topConf, boxes, count: boxes.length };
  } catch {
    return { detected: true, confidence: null, boxes: [] }; // on error, proceed to Groq
  }
};

// ── STEP 2: Groq LLaMA Vision analysis ──────────────────────────────────
const runGroq = async (base64Image) => {
  const KEY = import.meta.env.VITE_GROQ_API_KEY;
  const b64 = base64Image.includes(",") ? base64Image.split(",")[1] : base64Image;
  const res = await fetch(
    "https://api.groq.com/openai/v1/chat/completions",
    {
      method: "POST",
      headers: { "Content-Type": "application/json", "Authorization": `Bearer ${KEY}` },
      body: JSON.stringify({
        model: "meta-llama/llama-4-scout-17b-16e-instruct",
        messages: [{
          role: "user",
          content: [
            { type: "image_url", image_url: { url: `data:image/jpeg;base64,${b64}` } },
            { type: "text", text: `You are a road safety AI. Analyse this road image for potholes. Respond ONLY in valid JSON, no markdown, no extra text.
{
  "potholeDetected": true/false,
  "severity": "NONE" or "LOW" or "MEDIUM" or "HIGH",
  "confidenceScore": 0-100,
  "dimensions": { "estimatedWidth": "e.g. 30cm or N/A", "estimatedDepth": "e.g. 8cm or N/A" },
  "location": "where in frame, e.g. centre-left",
  "surfaceCondition": "brief description",
  "riskFactors": ["factor1", "factor2", "factor3"],
  "immediateAction": "one sentence action",
  "repairUrgency": "Immediate" or "Within 1 week" or "Within 1 month" or "Monitoring only" or "No action needed",
  "safetyTip": "one sentence tip for drivers"
}
Severity scale: NONE=no pothole, LOW=depth<5cm/width<20cm, MEDIUM=depth5-15cm/width20-50cm, HIGH=depth>15cm or width>50cm or multiple potholes` }
          ]
        }],
        temperature: 0.1,
        max_tokens: 1024,
      }),
    }
  );
  const data = await res.json();
  if (data.error) throw new Error(data.error.message);
  const text = data.choices?.[0]?.message?.content || "";
  return JSON.parse(text.replace(/```json|```/g, "").trim());
};

// ── Reverse Geocoding (free — OpenStreetMap Nominatim) ───────────────────
const reverseGeocode = async (lat, lng) => {
  try {
    const res = await fetch(
      `https://nominatim.openstreetmap.org/reverse?format=json&lat=${lat}&lon=${lng}&zoom=10`,
      { headers: { "Accept-Language": "en" } }
    );
    const data = await res.json();
    const a = data.address || {};
    return {
      city:     a.city || a.town || a.village || a.suburb || "Unknown",
      state:    a.state || "Unknown",
      district: a.county || a.state_district || a.district || "Unknown",
      road:     a.road || a.neighbourhood || "",
    };
  } catch {
    return { city: "Unknown", state: "Unknown", district: "Unknown", road: "" };
  }
};

// ── India Map Component ───────────────────────────────────────────────────
function IndiaMap({ reports, onClose }) {
  const divRef = useRef(null);
  const mapRef = useRef(null);
  const [filterState, setFilterState] = useState("ALL");

  // Get unique states from reports
  const states = ["ALL", ...new Set(reports.map(r => r.state).filter(Boolean).sort())];

  // State-level stats
  const stateCounts = {};
  reports.forEach(r => {
    if (!r.state) return;
    if (!stateCounts[r.state]) stateCounts[r.state] = { HIGH:0, MEDIUM:0, LOW:0, total:0 };
    stateCounts[r.state][r.severity] = (stateCounts[r.state][r.severity] || 0) + 1;
    stateCounts[r.state].total++;
  });

  useEffect(() => {
    // Always destroy the old map instance so we can rebuild with latest reports
    if (mapRef.current) { mapRef.current.remove(); mapRef.current = null; }

    loadLeaflet().then(L => {
      if (!divRef.current) return;

      // India-centred map
      mapRef.current = L.map(divRef.current).setView([20.5937, 78.9629], 5);

      L.tileLayer("https://{s}.basemaps.cartocdn.com/dark_all/{z}/{x}/{y}{r}.png", {
        attribution: "© OpenStreetMap © CARTO", subdomains: "abcd", maxZoom: 19,
      }).addTo(mapRef.current);

      const st = document.createElement("style");
      st.textContent = `.dp .leaflet-popup-content-wrapper{background:#111827;color:#e2e8f0;border:1px solid rgba(255,106,0,0.3);border-radius:8px;font-family:'Courier New',monospace}.dp .leaflet-popup-tip{background:#111827}.dp .leaflet-popup-content{margin:10px 14px}`;
      document.head.appendChild(st);

      // Filter and plot pins
      const filtered = filterState === "ALL" ? reports : reports.filter(r => r.state === filterState);
      filtered.forEach(r => {
        if (!r.lat || !r.lng) return;
        const s = SEV[r.severity] || SEV.NONE;
        const icon = L.divIcon({
          html: `<div style="width:14px;height:14px;border-radius:50%;background:${s.color};border:2px solid rgba(255,255,255,0.9);box-shadow:0 0 10px ${s.color}"></div>`,
          className: "", iconSize:[14,14], iconAnchor:[7,7],
        });
        L.marker([parseFloat(r.lat), parseFloat(r.lng)], { icon })
          .addTo(mapRef.current)
          .bindPopup(`<div style="min-width:200px">
            <div style="color:${s.color};font-weight:700;font-size:13px;margin-bottom:6px">${s.icon} ${s.label}</div>
            ${r.imageUrl ? `<img src="${r.imageUrl}" style="width:100%;border-radius:4px;margin-bottom:6px;max-height:100px;object-fit:cover"/>` : ""}
            <div style="font-size:10px;color:#34d399;margin-bottom:2px">📍 ${r.lat}, ${r.lng}</div>
            <div style="font-size:10px;color:#94a3b8">🏙 ${r.city || ""}, ${r.state || ""}</div>
            <div style="font-size:10px;color:#fbbf24">⏱ ${r.repairUrgency || ""}</div>
            <div style="font-size:10px;color:#64748b;margin-top:2px">${r.timestamp?.toDate?.()?.toLocaleDateString("en-IN") || ""}</div>
          </div>`, { className:"dp" });
      });
    });
    return () => { if (mapRef.current) { mapRef.current.remove(); mapRef.current=null; } };
  // Re-render map whenever reports list or filter changes
  }, [filterState, reports]);

  const totalHigh = reports.filter(r=>r.severity==="HIGH").length;
  const totalMed  = reports.filter(r=>r.severity==="MEDIUM").length;

  return (
    <div style={{position:"fixed",inset:0,zIndex:999,background:"#0a0c0f",display:"flex",flexDirection:"column"}}>
      {/* Header */}
      <div style={{padding:"10px 20px",borderBottom:"1px solid rgba(255,106,0,0.2)",background:"rgba(10,12,15,0.98)",display:"flex",justifyContent:"space-between",alignItems:"center",flexWrap:"wrap",gap:10}}>
        <div>
          <div style={{fontSize:14,fontWeight:700,color:"#ff6a00",letterSpacing:"0.2em"}}>🗺 INDIA POTHOLE BLUEPRINT</div>
          <div style={{fontSize:10,color:"#475569",marginTop:2}}>{reports.length} TOTAL · {totalHigh} HIGH RISK · {states.length-1} STATES REPORTING</div>
        </div>
        <div style={{display:"flex",gap:12,alignItems:"center",flexWrap:"wrap"}}>
          {/* State filter */}
          <select value={filterState} onChange={e=>setFilterState(e.target.value)}
            style={{background:"rgba(255,106,0,0.08)",border:"1px solid rgba(255,106,0,0.3)",borderRadius:6,color:"#ff6a00",padding:"6px 10px",fontSize:11,fontFamily:"'Courier New',monospace",cursor:"pointer"}}>
            {states.map(st=>(
              <option key={st} value={st} style={{background:"#111"}}>
                {st === "ALL" ? `ALL STATES (${reports.length})` : `${st} (${stateCounts[st]?.total||0})`}
              </option>
            ))}
          </select>
          {/* Legend */}
          {[["HIGH","#ef4444"],["MEDIUM","#f59e0b"],["LOW","#22c55e"]].map(([k,c])=>(
            <div key={k} style={{display:"flex",alignItems:"center",gap:5,fontSize:10}}>
              <div style={{width:9,height:9,borderRadius:"50%",background:c,boxShadow:`0 0 5px ${c}`}}/>
              <span style={{color:c}}>{k}</span>
            </div>
          ))}
          <button onClick={onClose} style={{background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",borderRadius:6,color:"#94a3b8",padding:"7px 14px",fontSize:11,fontWeight:700,cursor:"pointer",fontFamily:"inherit"}}>✕ CLOSE</button>
        </div>
      </div>

      {/* Stats bar */}
      {Object.keys(stateCounts).length > 0 && (
        <div style={{padding:"6px 20px",background:"rgba(0,0,0,0.5)",borderBottom:"1px solid rgba(255,255,255,0.04)",display:"flex",gap:16,overflowX:"auto"}}>
          {Object.entries(stateCounts).sort((a,b)=>b[1].HIGH-a[1].HIGH).slice(0,8).map(([state,cnt])=>(
            <div key={state} onClick={()=>setFilterState(state)} style={{flexShrink:0,cursor:"pointer",padding:"3px 10px",border:"1px solid rgba(255,106,0,0.2)",borderRadius:12,fontSize:9,color:"#94a3b8",whiteSpace:"nowrap"}}>
              <span style={{color:"#ff6a00"}}>{state}</span> · <span style={{color:"#ef4444"}}>{cnt.HIGH}H</span> {cnt.MEDIUM}M {cnt.LOW}L
            </div>
          ))}
        </div>
      )}

      <div ref={divRef} style={{flex:1}}/>
      <div style={{padding:"6px 20px",background:"rgba(0,0,0,0.8)",borderTop:"1px solid rgba(255,255,255,0.04)",fontSize:9,color:"#334155"}}>
        MAP © OPENSTREETMAP · © CARTO · ROAD·AI INDIA POTHOLE DETECTION SYSTEM
      </div>
    </div>
  );
}

// ── Share Modal ───────────────────────────────────────────────────────────
function ShareModal({ dataUrl, result, location, geoInfo, onClose }) {
  const [copied, setCopied] = useState(false);

  const openTab = () => {
    const w = window.open("", "_blank");
    if (!w) return;
    w.document.write(`<!DOCTYPE html><html><head><title>Pothole Report</title>
    <style>*{margin:0;padding:0}body{background:#0a0c0f;min-height:100vh;display:flex;flex-direction:column;align-items:center;padding:24px;font-family:'Courier New',monospace;color:#e2e8f0}
    p{color:#ff6a00;font-size:12px;letter-spacing:.12em;margin-bottom:14px;text-align:center}
    img{max-width:100%;max-height:88vh;border-radius:10px;box-shadow:0 0 40px rgba(255,106,0,0.2)}</style></head>
    <body><p>⬡ ROAD·AI REPORT — Right-click → Save image as</p><img src="${dataUrl}"/></body></html>`);
    w.document.close();
  };

  const tryShare = async () => {
    try {
      const res = await fetch(dataUrl);
      const blob = await res.blob();
      const file = new File([blob], "pothole-report.jpg", { type:"image/jpeg" });
      if (navigator.share && navigator.canShare?.({ files:[file] })) {
        await navigator.share({ title:"Pothole Report", text:`${result?.severity} severity | ${geoInfo?.city}, ${geoInfo?.state}`, files:[file] });
      } else { openTab(); }
    } catch { openTab(); }
  };

  const download = () => {
    const a = document.createElement("a"); a.href=dataUrl;
    a.download=`pothole-${geoInfo?.state||"india"}-${Date.now()}.jpg`;
    document.body.appendChild(a); a.click(); document.body.removeChild(a);
  };

  const copyImg = async () => {
    try {
      const res = await fetch(dataUrl); const blob = await res.blob();
      await navigator.clipboard.write([new ClipboardItem({"image/png":blob})]);
      setCopied(true); setTimeout(()=>setCopied(false),3000);
    } catch { openTab(); }
  };

  return (
    <div style={{position:"fixed",inset:0,zIndex:1000,background:"rgba(0,0,0,0.88)",display:"flex",alignItems:"center",justifyContent:"center",padding:16}} onClick={onClose}>
      <div onClick={e=>e.stopPropagation()} style={{background:"#111318",border:"1px solid rgba(255,106,0,0.3)",borderRadius:16,width:"100%",maxWidth:480,maxHeight:"90vh",overflow:"auto"}}>
        <div style={{padding:"13px 18px",borderBottom:"1px solid rgba(255,106,0,0.15)",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
          <div style={{fontSize:11,fontWeight:700,color:"#ff6a00",letterSpacing:"0.18em"}}>▶ SHARE / SAVE REPORT</div>
          <button onClick={onClose} style={{background:"none",border:"none",color:"#64748b",cursor:"pointer",fontSize:18}}>✕</button>
        </div>
        <div style={{padding:"12px 12px 6px"}}>
          <img src={dataUrl} alt="Report" style={{width:"100%",borderRadius:8,display:"block",border:"1px solid rgba(255,255,255,0.06)"}}/>
          <div style={{fontSize:10,color:"#475569",textAlign:"center",marginTop:7,letterSpacing:"0.07em"}}>📱 Mobile: Long-press image → Save to Photos</div>
        </div>
        <div style={{padding:"8px 12px 18px"}}>
          <button onClick={openTab} style={{width:"100%",padding:"14px",background:"linear-gradient(135deg,#ff6a00,#ee0979)",border:"none",borderRadius:10,color:"white",fontSize:12,fontWeight:700,letterSpacing:"0.14em",cursor:"pointer",fontFamily:"inherit",marginBottom:8}}>
            🌐 OPEN IN NEW TAB
          </button>
          <div style={{display:"grid",gridTemplateColumns:"1fr 1fr 1fr",gap:7,marginBottom:10}}>
            {[["💾 DOWNLOAD", download],["📤 SHARE", tryShare],[copied?"✓ COPIED":"📋 COPY", copyImg]].map(([lbl,fn])=>(
              <button key={lbl} onClick={fn} style={{padding:"11px 6px",background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:"#94a3b8",fontSize:9,fontWeight:700,letterSpacing:"0.07em",cursor:"pointer",fontFamily:"inherit",lineHeight:1.4}}>
                {lbl}
              </button>
            ))}
          </div>
          <div style={{padding:"9px 12px",background:"rgba(255,255,255,0.02)",border:"1px solid rgba(255,255,255,0.05)",borderRadius:7,fontSize:9,color:"#475569",lineHeight:1.8}}>
            💡 <span style={{color:"#94a3b8"}}>Desktop:</span> Open new tab → right-click → Save image as<br/>
            📱 <span style={{color:"#94a3b8"}}>Mobile:</span> Long-press image above → Save to Photos<br/>
            💬 <span style={{color:"#94a3b8"}}>WhatsApp:</span> Use SHARE button
          </div>
        </div>
      </div>
    </div>
  );
}

// ── Main App ──────────────────────────────────────────────────────────────
export default function App() {
  const [image,         setImage]        = useState(null);
  const [imgB64,        setImgB64]       = useState(null);
  const [location,      setLocation]     = useState(null);
  const [geoInfo,       setGeoInfo]      = useState(null);   // city, state, district
  const [result,        setResult]       = useState(null);
  const [yoloResult,    setYoloResult]   = useState(null);   // YOLO output
  const [loading,       setLoading]      = useState(false);
  const [loadingStep,   setLoadingStep]  = useState("");
  const [error,         setError]        = useState(null);
  const [dragOver,      setDragOver]     = useState(false);
  const [cameraOn,      setCameraOn]     = useState(false);
  const [stream,        setStream]       = useState(null);
  const [facing,        setFacing]       = useState("environment");
  const [locLoading,    setLocLoading]   = useState(false);
  const [reportDataUrl, setReportDataUrl]= useState(null);
  const [cardBuilding,  setCardBuilding] = useState(false);
  const [reports,       setReports]      = useState([]);
  const [mapOpen,       setMapOpen]      = useState(false);
  const [shareOpen,     setShareOpen]    = useState(false);
  const [saved,         setSaved]        = useState(false);
  const [stateInput,    setStateInput]   = useState("");

  const fileRef  = useRef(null);
  const videoRef = useRef(null);
  const snapRef  = useRef(null);
  const cardRef  = useRef(null);

  // Load reports from Firebase (only if Firebase is configured)
  useEffect(() => {
    if (!db) return; // skip if Firebase keys not set
    const q = query(collection(db, "reports"), orderBy("timestamp", "desc"));
    const unsub = onSnapshot(q, snap => {
      setReports(snap.docs.map(d => ({ id:d.id, ...d.data() })));
    });
    return unsub;
  }, []);

  // GPS + Reverse Geocode
  const getGPS = () => {
    setLocLoading(true); setLocation(null); setGeoInfo(null);
    if (!navigator.geolocation) { setLocLoading(false); return; }
    navigator.geolocation.getCurrentPosition(
      async p => {
        const lat = p.coords.latitude.toFixed(6);
        const lng = p.coords.longitude.toFixed(6);
        const acc = Math.round(p.coords.accuracy);
        setLocation({ lat, lng, acc });
        // Reverse geocode
        const geo = await reverseGeocode(lat, lng);
        setGeoInfo(geo);
        setLocLoading(false);
      },
      () => setLocLoading(false),
      { enableHighAccuracy:true, timeout:10000 }
    );
  };

  // Camera
  const startCam = async (f=facing) => {
    try {
      if (stream) stream.getTracks().forEach(t=>t.stop());
      const s = await navigator.mediaDevices.getUserMedia({ video:{ facingMode:f, width:{ideal:1280}, height:{ideal:720} } });
      setStream(s); setCameraOn(true);
      setResult(null); setYoloResult(null); setImage(null); setImgB64(null); setReportDataUrl(null); setSaved(false);
      getGPS();
      requestAnimationFrame(()=>{ if(videoRef.current) videoRef.current.srcObject=s; });
    } catch { setError("Camera access denied. Please allow camera permission."); }
  };

  const stopCam = useCallback(()=>{
    if(stream) stream.getTracks().forEach(t=>t.stop());
    setStream(null); setCameraOn(false);
  },[stream]);

  const capture = () => {
    const v=videoRef.current, c=snapRef.current; if(!v||!c) return;
    c.width=v.videoWidth; c.height=v.videoHeight;
    c.getContext("2d").drawImage(v,0,0);
    const url=c.toDataURL("image/jpeg",0.92);
    setImage(url); setImgB64(url.split(",")[1]);
    setResult(null); setYoloResult(null); setReportDataUrl(null); setSaved(false); stopCam();
  };

  const processFile = f => {
    if(!f?.type.startsWith("image/")) return;
    const r=new FileReader();
    r.onload=e=>{
      setImage(e.target.result); setImgB64(e.target.result.split(",")[1]);
      setResult(null); setYoloResult(null); setReportDataUrl(null); setError(null); setSaved(false);
      getGPS();
    };
    r.readAsDataURL(f);
  };

  // Two-stage detection: YOLO → Groq
  const analyse = async () => {
    if(!imgB64) return;
    setLoading(true); setError(null); setResult(null); setYoloResult(null); setReportDataUrl(null); setSaved(false);

    try {
      // Stage 1: YOLO
      setLoadingStep("RUNNING YOLO DETECTION...");
      const yolo = await runYOLO(imgB64);
      setYoloResult(yolo);

      // If YOLO says no pothole with high confidence — skip Groq
      if (yolo.detected === false && yolo.confidence !== null && yolo.confidence > 80) {
        setResult({ potholeDetected:false, severity:"NONE", confidenceScore: 100-yolo.confidence,
          dimensions:{ estimatedWidth:"N/A", estimatedDepth:"N/A" },
          location:"N/A", surfaceCondition:"No pothole detected by YOLO",
          riskFactors:["No significant road damage detected"],
          immediateAction:"No action required. Road surface appears intact.",
          repairUrgency:"No action needed",
          safetyTip:"Road appears safe. Continue driving normally."
        });
        setLoading(false); setLoadingStep("");
        return;
      }

      // Stage 2: Groq Vision (detailed analysis)
      setLoadingStep("RUNNING GROQ LLAMAVISION AI...");
      const groqResult = await runGroq(imgB64);
      setResult(groqResult);

      // Auto-build report card
      setTimeout(()=>buildCard(groqResult, yolo), 200);

    } catch(e) {
      const msg = e.message || "";
      if (msg.includes("API_KEY") || msg.includes("API key")) {
        setError("Invalid Groq API key. Check your .env file.");
      } else if (msg.includes("429") || msg.includes("quota") || msg.includes("Too Many")) {
        setError("Rate limit hit — wait 30 seconds then retry.");
      } else {
        setError("Analysis failed: " + (msg || "Unknown error"));
      }
    } finally {
      setLoading(false); setLoadingStep("");
    }
  };

  // Save to Firebase
  const saveToMap = async () => {
    if(!result||!image||saved) return;
    try {
      let finalLat = location?.lat || null;
      let finalLng = location?.lng || null;

      // If no GPS, try to get coordinates from the city/state typed by the user
      if (!finalLat && geoInfo?.city) {
        try {
          const res = await fetch(`https://nominatim.openstreetmap.org/search?format=json&q=${geoInfo.city},${geoInfo.state||""}&countrycodes=in&limit=1`);
          const data = await res.json();
          if (data && data.length > 0) {
            finalLat = parseFloat(data[0].lat).toFixed(6);
            finalLng = parseFloat(data[0].lon).toFixed(6);
          }
        } catch(e) {}
      }

      // Upload image to Firebase Storage
      const blob = await (await fetch(image)).blob();
      const storRef = ref(storage, `reports/${Date.now()}.jpg`);
      await uploadBytes(storRef, blob);
      const imageUrl = await getDownloadURL(storRef);

      // Save report to Firestore
      await addDoc(collection(db, "reports"), {
        imageUrl,
        severity:         result.severity,
        confidenceScore:  result.confidenceScore,
        repairUrgency:    result.repairUrgency,
        lat:              finalLat,
        lng:              finalLng,
        accuracy:         location?.acc || null,
        city:             geoInfo?.city || null,
        state:            geoInfo?.state || null,
        district:         geoInfo?.district || null,
        road:             geoInfo?.road || null,
        dimensions:       result.dimensions || {},
        riskFactors:      result.riskFactors || [],
        immediateAction:  result.immediateAction || "",
        yoloDetected:     yoloResult?.detected || null,
        yoloBoxes:        yoloResult?.count || 0,
        timestamp:        serverTimestamp(),
      });
      setSaved(true);
    } catch(e) {
      alert("Failed to save to map: " + e.message);
    }
  };

  // Build Report Card (HTML5 Canvas → dataURL)
  const buildCard = (r, yolo) => {
    setCardBuilding(true);
    const canvas = cardRef.current;
    if(!canvas||!image) { setCardBuilding(false); return; }
    const W=1080, H=1350;
    canvas.width=W; canvas.height=H;
    const ctx=canvas.getContext("2d");
    const s=SEV[r.severity]||SEV.NONE;

    const wrap=(text,x,y,maxW,lh)=>{
      const words=(text||"").split(" "); let line="";
      words.forEach(w=>{ if(ctx.measureText(line+w).width>maxW){ctx.fillText(line.trim(),x,y);line=w+" ";y+=lh;}else line+=w+" "; });
      ctx.fillText(line.trim(),x,y);
    };

    // Background + grid
    ctx.fillStyle="#0a0c0f"; ctx.fillRect(0,0,W,H);
    ctx.strokeStyle="rgba(255,106,0,0.04)"; ctx.lineWidth=1;
    for(let x=0;x<W;x+=40){ctx.beginPath();ctx.moveTo(x,0);ctx.lineTo(x,H);ctx.stroke();}
    for(let y=0;y<H;y+=40){ctx.beginPath();ctx.moveTo(0,y);ctx.lineTo(W,y);ctx.stroke();}

    // Header bar
    ctx.fillStyle="#111318"; ctx.fillRect(0,0,W,110);
    ctx.strokeStyle="rgba(255,106,0,0.35)"; ctx.lineWidth=2;
    ctx.beginPath(); ctx.moveTo(0,110); ctx.lineTo(W,110); ctx.stroke();
    const lg=ctx.createLinearGradient(46,18,114,86);
    lg.addColorStop(0,"#ff6a00"); lg.addColorStop(1,"#ee0979");
    ctx.fillStyle=lg; ctx.beginPath(); ctx.roundRect(46,18,70,70,6); ctx.fill();
    ctx.fillStyle="white"; ctx.font="bold 36px monospace"; ctx.fillText("⬡",62,66);
    ctx.fillStyle="#ff6a00"; ctx.font="bold 24px monospace";
    ctx.fillText("ROAD·AI  INDIA POTHOLE DETECTION REPORT",136,54);
    ctx.fillStyle="#475569"; ctx.font="16px monospace";
    ctx.fillText(new Date().toLocaleString("en-IN"),136,82);

    // Road photo
    const img=new Image();
    img.onload=()=>{
      ctx.save(); ctx.beginPath(); ctx.roundRect(40,130,W-80,490,10); ctx.clip();
      ctx.drawImage(img,40,130,W-80,490); ctx.restore();
      const grad=ctx.createLinearGradient(0,130,0,620);
      grad.addColorStop(0,"transparent"); grad.addColorStop(1,"rgba(10,12,15,0.92)");
      ctx.fillStyle=grad; ctx.beginPath(); ctx.roundRect(40,130,W-80,490,10); ctx.fill();

      // Severity badge — dark bg so colored text is readable
      ctx.fillStyle="rgba(0,0,0,0.78)"; ctx.strokeStyle=s.color; ctx.lineWidth=2;
      ctx.beginPath(); ctx.roundRect(62,152,310,62,8); ctx.fill(); ctx.stroke();
      ctx.fillStyle=s.color; ctx.font="bold 28px monospace";
      ctx.fillText(`${s.icon}  ${s.label}`,84,193);

      // Confidence % badge — top right, separate box
      ctx.fillStyle="rgba(0,0,0,0.78)"; ctx.strokeStyle=s.color; ctx.lineWidth=1.5;
      ctx.beginPath(); ctx.roundRect(W-160,152,130,62,8); ctx.fill(); ctx.stroke();
      ctx.fillStyle=s.color; ctx.font="bold 38px monospace";
      ctx.fillText(`${r.confidenceScore}%`,W-148,200);

      // YOLO badge — below confidence, same right side
      if(yolo?.detected!==undefined){
        ctx.fillStyle="rgba(0,0,0,0.75)"; ctx.beginPath(); ctx.roundRect(W-300,222,270,46,8); ctx.fill();
        ctx.fillStyle=yolo.detected?"#f59e0b":"#22c55e"; ctx.font="bold 16px monospace";
        ctx.fillText(`🤖 YOLO: ${yolo.detected?`${yolo.count} POTHOLE(S) ${yolo.confidence||""}%`:"CLEAR"}`,W-290,251);
      }

      // GPS + Location strip
      ctx.fillStyle="rgba(0,0,0,0.82)"; ctx.beginPath(); ctx.roundRect(62,558,W-124,80,8); ctx.fill();
      ctx.fillStyle="#34d399"; ctx.font="bold 19px monospace";
      ctx.fillText(location?`📍  ${location.lat},  ${location.lng}   (±${location.acc}m)`:"📍  GPS unavailable",86,588);
      if(geoInfo?.city&&geoInfo.state){
        ctx.fillStyle="#94a3b8"; ctx.font="17px monospace";
        ctx.fillText(`🏙  ${geoInfo.road?geoInfo.road+", ":""}${geoInfo.city}, ${geoInfo.district}, ${geoInfo.state}`,86,615);
      }

      // Stats grid
      const stats=[
        {l:"WIDTH",   v:r.dimensions?.estimatedWidth||"N/A"},
        {l:"DEPTH",   v:r.dimensions?.estimatedDepth||"N/A"},
        {l:"URGENCY", v:r.repairUrgency||"N/A"},
        {l:"STATE",   v:geoInfo?.state||"N/A"},
      ];
      const cw=(W-80)/4;
      stats.forEach((st,i)=>{
        const x=40+i*cw;
        ctx.fillStyle="rgba(255,255,255,0.03)"; ctx.strokeStyle="rgba(255,255,255,0.08)"; ctx.lineWidth=1;
        ctx.beginPath(); ctx.roundRect(x+4,656,cw-8,100,8); ctx.fill(); ctx.stroke();
        ctx.fillStyle="#475569"; ctx.font="14px monospace"; ctx.fillText(st.l,x+14,680);
        ctx.fillStyle="#e2e8f0"; ctx.font="bold 17px monospace"; wrap(st.v,x+14,704,cw-28,22);
      });

      // Risk factors
      ctx.fillStyle="#64748b"; ctx.font="bold 19px monospace"; ctx.fillText("▶  RISK FACTORS",62,812);
      ctx.strokeStyle="rgba(239,68,68,0.25)"; ctx.lineWidth=1;
      ctx.beginPath(); ctx.moveTo(62,824); ctx.lineTo(W-62,824); ctx.stroke();
      (r.riskFactors||[]).slice(0,3).forEach((f,i)=>{
        ctx.fillStyle="rgba(239,68,68,0.08)"; ctx.strokeStyle="rgba(239,68,68,0.25)";
        ctx.beginPath(); ctx.roundRect(62,832+i*56,W-124,46,6); ctx.fill(); ctx.stroke();
        ctx.fillStyle="#fca5a5"; ctx.font="17px monospace";
        ctx.fillText(`⚠  ${String(f).substring(0,68)}`,84,860+i*56);
      });

      // Action box
      ctx.fillStyle="rgba(255,106,0,0.08)"; ctx.strokeStyle="rgba(255,106,0,0.32)"; ctx.lineWidth=2;
      ctx.beginPath(); ctx.roundRect(40,1010,W-80,120,10); ctx.fill(); ctx.stroke();
      ctx.fillStyle="#ff6a00"; ctx.font="bold 18px monospace"; ctx.fillText("💡  RECOMMENDED ACTION",68,1040);
      ctx.fillStyle="#cbd5e1"; ctx.font="19px monospace"; wrap(r.immediateAction||"",68,1068,W-170,26);

      // Footer
      ctx.fillStyle="#0d1117"; ctx.fillRect(0,H-130,W,130);
      ctx.strokeStyle="rgba(255,106,0,0.2)"; ctx.lineWidth=1;
      ctx.beginPath(); ctx.moveTo(0,H-130); ctx.lineTo(W,H-130); ctx.stroke();
      ctx.fillStyle="#475569"; ctx.font="16px monospace"; ctx.fillText("🚗  DRIVER TIP:",62,H-100);
      ctx.fillStyle="#94a3b8"; ctx.font="15px monospace"; wrap(String(r.safetyTip||""),62,H-76,W-130,22);
      ctx.fillStyle="#1e293b"; ctx.font="14px monospace"; ctx.fillText("Shared via ROAD·AI · India Pothole Detection System",62,H-36);

      // Export
      try { setReportDataUrl(canvas.toDataURL("image/jpeg",0.92)); } catch{}
      setCardBuilding(false);
    };
    img.onerror=()=>setCardBuilding(false);
    img.src=image;
  };

  const reset = () => {
    stopCam();
    setImage(null); setImgB64(null); setResult(null); setYoloResult(null); setError(null);
    setLocation(null); setGeoInfo(null); setReportDataUrl(null); setSaved(false); setShareOpen(false);
  };

  const sev = result ? SEV[result.severity]||SEV.NONE : null;
  const highCount = reports.filter(r=>r.severity==="HIGH").length;
  const stateCount = new Set(reports.map(r=>r.state).filter(Boolean)).size;

  return (
    <div style={{minHeight:"100vh",background:"#0a0c0f",color:"#e2e8f0",fontFamily:"'Courier New',monospace",position:"relative",overflowX:"hidden"}}>
      {mapOpen  && <IndiaMap reports={reports} onClose={()=>setMapOpen(false)}/>}
      {shareOpen && reportDataUrl && <ShareModal dataUrl={reportDataUrl} result={result} location={location} geoInfo={geoInfo} onClose={()=>setShareOpen(false)}/>}

      <div style={{position:"fixed",inset:0,zIndex:0,backgroundImage:`linear-gradient(rgba(255,165,0,0.03) 1px,transparent 1px),linear-gradient(90deg,rgba(255,165,0,0.03) 1px,transparent 1px)`,backgroundSize:"40px 40px",pointerEvents:"none"}}/>

      {/* HEADER */}
      <header style={{position:"relative",zIndex:1,borderBottom:"1px solid rgba(255,165,0,0.2)",background:"rgba(10,12,15,0.95)",backdropFilter:"blur(10px)",padding:"14px 28px",display:"flex",alignItems:"center",justifyContent:"space-between",flexWrap:"wrap",gap:10}}>
        <div style={{display:"flex",alignItems:"center",gap:12}}>
          <div style={{width:36,height:36,borderRadius:4,background:"linear-gradient(135deg,#ff6a00,#ee0979)",display:"flex",alignItems:"center",justifyContent:"center",fontSize:18,fontWeight:900}}>⬡</div>
          <div>
            <div style={{fontSize:13,fontWeight:700,letterSpacing:"0.25em",color:"#ff6a00"}}>ROAD·AI</div>
            <div style={{fontSize:9,color:"#64748b",letterSpacing:"0.12em"}}>INDIA POTHOLE DETECTION SYSTEM v4.0 · YOLO + GROQ LLAMA</div>
          </div>
        </div>
        <div style={{display:"flex",gap:10,alignItems:"center",flexWrap:"wrap"}}>
          <button onClick={()=>setMapOpen(true)} style={{background:"rgba(255,106,0,0.08)",border:"1px solid rgba(255,106,0,0.3)",borderRadius:6,color:"#ff6a00",padding:"7px 14px",fontSize:11,fontWeight:700,letterSpacing:"0.1em",cursor:"pointer",fontFamily:"inherit",display:"flex",alignItems:"center",gap:6}}>
            🗺 INDIA MAP
            {reports.length>0&&<span style={{background:"rgba(239,68,68,0.2)",border:"1px solid rgba(239,68,68,0.4)",borderRadius:10,padding:"1px 6px",fontSize:9,color:"#ef4444"}}>{reports.length}</span>}
          </button>
          <div style={{display:"flex",gap:6,alignItems:"center",fontSize:9,color:"#64748b",letterSpacing:"0.1em"}}>
            <span style={{width:6,height:6,borderRadius:"50%",background:"#22c55e",boxShadow:"0 0 6px #22c55e",display:"inline-block",animation:"pulse 2s infinite"}}/>
            SYSTEM ONLINE
          </div>
        </div>
      </header>

      <main style={{position:"relative",zIndex:1,maxWidth:900,margin:"0 auto",padding:"36px 20px"}}>
        {/* Title */}
        <div style={{textAlign:"center",marginBottom:36}}>
          <h1 style={{fontSize:"clamp(20px,5vw,40px)",fontWeight:900,letterSpacing:"0.05em",margin:0,background:"linear-gradient(90deg,#ff6a00,#fbbf24,#ff6a00)",backgroundClip:"text",WebkitBackgroundClip:"text",color:"transparent",backgroundSize:"200% auto",animation:"shimmer 3s linear infinite"}}>
            INDIA POTHOLE RISK ANALYZER
          </h1>
          <p style={{color:"#64748b",marginTop:8,fontSize:12,letterSpacing:"0.1em"}}>YOLO DETECTION · GROQ LLAMA VISION · GPS AUTO-TAG · LIVE INDIA MAP · SHARE</p>
          <div style={{marginTop:8,display:"flex",gap:12,justifyContent:"center",flexWrap:"wrap"}}>
            {[["🤖","YOLO v8","Pre-screening"],["🧠","Groq LLaMA","Deep analysis"],["📍","GPS + Location","Auto city/state"],["🗺","India Map","All states"]].map(([ic,t,d])=>(
              <div key={t} style={{padding:"4px 12px",background:"rgba(255,106,0,0.06)",border:"1px solid rgba(255,106,0,0.2)",borderRadius:20,fontSize:9,color:"#94a3b8"}}>
                {ic} <span style={{color:"#ff6a00"}}>{t}</span> · {d}
              </div>
            ))}
          </div>
        </div>

        {/* HOME */}
        {!image&&!cameraOn&&(
          <div>
            <div onDragOver={e=>{e.preventDefault();setDragOver(true)}} onDragLeave={()=>setDragOver(false)} onDrop={e=>{e.preventDefault();setDragOver(false);processFile(e.dataTransfer.files[0])}} onClick={()=>fileRef.current?.click()}
              style={{border:`2px dashed ${dragOver?"#ff6a00":"rgba(255,106,0,0.3)"}`,borderRadius:12,padding:"56px 36px",textAlign:"center",cursor:"pointer",background:dragOver?"rgba(255,106,0,0.05)":"rgba(255,255,255,0.02)",transition:"all 0.2s",marginBottom:18}}>
              <div style={{fontSize:44,marginBottom:14,opacity:0.4}}>⬡</div>
              <div style={{fontSize:15,fontWeight:700,color:"#cbd5e1",marginBottom:6}}>DROP ROAD IMAGE HERE</div>
              <div style={{fontSize:11,color:"#64748b",marginBottom:20}}>or click to browse files</div>
              <div style={{display:"inline-block",padding:"8px 24px",border:"1px solid rgba(255,106,0,0.4)",borderRadius:4,fontSize:11,color:"#ff6a00",letterSpacing:"0.14em"}}>SELECT FILE</div>
            </div>
            <div style={{textAlign:"center",marginBottom:32}}>
              <div style={{color:"#334155",fontSize:10,marginBottom:10,letterSpacing:"0.1em"}}>─── OR USE MOBILE CAMERA ───</div>
              <button onClick={()=>startCam()} style={{background:"linear-gradient(135deg,rgba(255,106,0,0.15),rgba(238,9,121,0.15))",border:"1px solid rgba(255,106,0,0.5)",borderRadius:8,color:"#fbbf24",padding:"13px 32px",fontSize:12,fontWeight:700,letterSpacing:"0.14em",cursor:"pointer",fontFamily:"inherit"}}>📷 OPEN CAMERA</button>
            </div>
            <input ref={fileRef} type="file" accept="image/*" onChange={e=>processFile(e.target.files[0])} style={{display:"none"}}/>
            <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(180px,1fr))",gap:14}}>
              {[
                {icon:"🤖",title:"YOLO + GROQ",   desc:"Two-stage AI detection for maximum accuracy"},
                {icon:"📍",title:"CITY AUTO-DETECT", desc:"GPS reverse geocodes to city, district, state"},
                {icon:"🗺",title:"INDIA MAP",        desc:`${reports.length} reports · ${stateCount} states · ${highCount} HIGH risk`},
                {icon:"📤",title:"SHARE AS PROOF",   desc:"GPS-stamped card for GHMC / civic complaints"},
              ].map(c=>(
                <div key={c.title} style={{padding:18,border:"1px solid rgba(255,255,255,0.05)",borderRadius:8,background:"rgba(255,255,255,0.02)",textAlign:"center"}}>
                  <div style={{fontSize:22,marginBottom:6}}>{c.icon}</div>
                  <div style={{fontSize:10,fontWeight:700,color:"#94a3b8",letterSpacing:"0.1em",marginBottom:4}}>{c.title}</div>
                  <div style={{fontSize:10,color:"#475569"}}>{c.desc}</div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* CAMERA */}
        {cameraOn&&(
          <div>
            <div style={{position:"relative",borderRadius:14,overflow:"hidden",border:"2px solid rgba(255,106,0,0.4)",marginBottom:14}}>
              <video ref={videoRef} autoPlay playsInline muted style={{width:"100%",height:400,objectFit:"cover",display:"block",background:"#000"}}/>
              <div style={{position:"absolute",inset:0,pointerEvents:"none"}}>
                <div style={{position:"absolute",left:"8%",right:"8%",top:"8%",bottom:"8%",border:"2px solid rgba(255,106,0,0.45)",borderRadius:8}}/>
                <div style={{position:"absolute",left:"8%",right:"8%",height:2,background:"linear-gradient(90deg,transparent,#ff6a00,transparent)",animation:"scanline 2.5s linear infinite"}}/>
                <div style={{position:"absolute",top:10,left:10,fontSize:8,letterSpacing:"0.14em",color:"#ff6a00",background:"rgba(0,0,0,0.7)",padding:"3px 8px",borderRadius:4}}>● REC · AIM AT ROAD · YOLO+GROQ READY</div>
                <div style={{position:"absolute",bottom:10,left:10,background:"rgba(0,0,0,0.8)",padding:"4px 10px",borderRadius:16,fontSize:9,color:geoInfo?"#34d399":location?"#94a3b8":"#64748b"}}>
                  📍 {locLoading?"Getting GPS + location..."
                    :geoInfo?`${geoInfo.city}, ${geoInfo.state} · ${location?.lat}, ${location?.lng}`
                    :location?`${location.lat}, ${location.lng} · Geocoding...`
                    :"GPS unavailable"}
                </div>
              </div>
            </div>
            <div style={{display:"flex",gap:12,justifyContent:"center"}}>
              <button onClick={reset} style={{width:50,height:50,borderRadius:"50%",background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",fontSize:17,cursor:"pointer",color:"#94a3b8"}}>✕</button>
              <button onClick={capture} style={{width:70,height:70,borderRadius:"50%",background:"linear-gradient(135deg,#ff6a00,#ee0979)",border:"4px solid rgba(255,255,255,0.2)",fontSize:26,cursor:"pointer",boxShadow:"0 0 30px rgba(255,106,0,0.5)"}}>📸</button>
              <button onClick={()=>{const nf=facing==="environment"?"user":"environment";setFacing(nf);startCam(nf);}} style={{width:50,height:50,borderRadius:"50%",background:"rgba(255,255,255,0.06)",border:"1px solid rgba(255,255,255,0.12)",fontSize:17,cursor:"pointer",color:"#94a3b8"}}>🔄</button>
            </div>
          </div>
        )}

        {/* IMAGE LOADED */}
        {image&&!cameraOn&&(
          <div>
            <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:20,marginBottom:20}}>
              {/* Left: image */}
              <div style={{border:"1px solid rgba(255,106,0,0.2)",borderRadius:12,overflow:"hidden",position:"relative"}}>
                <div style={{background:"rgba(255,106,0,0.08)",padding:"7px 14px",fontSize:9,letterSpacing:"0.14em",color:"#ff6a00",borderBottom:"1px solid rgba(255,106,0,0.2)",display:"flex",justifyContent:"space-between",alignItems:"center"}}>
                  <span>▶ CAPTURE LOADED</span>
                  <button onClick={reset} style={{background:"none",border:"none",color:"#64748b",cursor:"pointer",fontSize:9,fontFamily:"inherit"}}>✕ RESET</button>
                </div>
                <img src={image} alt="Road" style={{width:"100%",height:240,objectFit:"cover",display:"block"}}/>
                <div style={{padding:"6px 10px",background:"rgba(0,0,0,0.7)",borderTop:"1px solid rgba(255,255,255,0.04)",fontSize:9,color:geoInfo?"#34d399":"#475569",letterSpacing:"0.05em"}}>
                  {locLoading?"📍 Getting GPS + location..."
                    :geoInfo?`📍 ${geoInfo.city}, ${geoInfo.state} · ${location?.lat}, ${location?.lng}`
                    :location?`📍 ${location.lat}, ${location.lng} · ±${location.acc}m`
                    :"📍 GPS unavailable — running on desktop"}
                </div>
                {/* Manual location input when GPS unavailable */}
                {!geoInfo&&!locLoading&&result&&(
                  <div style={{padding:"7px 10px",background:"rgba(255,106,0,0.06)",borderTop:"1px solid rgba(255,106,0,0.15)",display:"flex",gap:6,alignItems:"center"}}>
                    <span style={{fontSize:9,color:"#ff6a00",whiteSpace:"nowrap"}}>📍 City:</span>
                    <input placeholder="e.g. Hyderabad" onBlur={e=>{if(e.target.value.trim())setGeoInfo(g=>({...g||{},city:e.target.value.trim(),district:e.target.value.trim(),state:stateInput||"Unknown",road:""}))}} style={{flex:1,background:"transparent",border:"none",borderBottom:"1px solid rgba(255,106,0,0.3)",color:"#e2e8f0",fontSize:9,fontFamily:"inherit",outline:"none",padding:"2px 4px"}}/>
                    <span style={{fontSize:9,color:"#ff6a00",whiteSpace:"nowrap"}}>State:</span>
                    <input placeholder="e.g. Telangana" value={stateInput} onChange={e=>setStateInput(e.target.value)} onBlur={e=>{if(e.target.value.trim())setGeoInfo(g=>({...g||{},state:e.target.value.trim()}))}} style={{flex:1,background:"transparent",border:"none",borderBottom:"1px solid rgba(255,106,0,0.3)",color:"#e2e8f0",fontSize:9,fontFamily:"inherit",outline:"none",padding:"2px 4px"}}/>
                  </div>
                )}
                {yoloResult&&(
                  <div style={{padding:"5px 10px",background:"rgba(0,0,0,0.6)",borderTop:"1px solid rgba(255,255,255,0.04)",fontSize:9,color:yoloResult.detected?"#f59e0b":"#22c55e"}}>
                    🤖 YOLO: {yoloResult.detected?`${yoloResult.count} pothole(s) found · ${yoloResult.confidence}% conf`:"No pothole detected"}
                  </div>
                )}
                {/* YOLO vs Groq mismatch explanation */}
                {result&&yoloResult&&!yoloResult.detected&&result.potholeDetected&&(
                  <div style={{padding:"5px 10px",background:"rgba(245,158,11,0.08)",borderTop:"1px solid rgba(245,158,11,0.2)",fontSize:9,color:"#fbbf24",lineHeight:1.5}}>
                    ⚡ YOLO missed it, Groq AI caught it via visual reasoning — trust Groq result
                  </div>
                )}
                {result&&sev&&(
                  <div style={{position:"absolute",top:36,left:10,background:sev.bg,border:`1px solid ${sev.border}`,borderRadius:4,padding:"3px 8px",fontSize:10,color:sev.color,fontWeight:700}}>
                    {sev.icon} {sev.label}
                  </div>
                )}
              </div>

              {/* Right: result panel */}
              <div style={{border:"1px solid rgba(255,255,255,0.07)",borderRadius:12,padding:20,display:"flex",flexDirection:"column",justifyContent:"center",background:"rgba(255,255,255,0.02)"}}>
                {!result&&!loading&&!error&&(
                  <div style={{textAlign:"center"}}>
                    <div style={{fontSize:32,marginBottom:12,opacity:0.3}}>◎</div>
                    <div style={{fontSize:11,color:"#475569",marginBottom:10}}>Image ready. Running two-stage AI detection.</div>
                    <div style={{fontSize:9,color:"#334155",marginBottom:20,lineHeight:1.6}}>
                      Stage 1: YOLO v8 → detect potholes<br/>
                      Stage 2: Groq Vision → severity analysis
                    </div>
                    <button onClick={analyse} style={{background:"linear-gradient(135deg,#ff6a00,#ee0979)",border:"none",borderRadius:8,color:"white",padding:"13px 28px",fontSize:12,fontWeight:700,letterSpacing:"0.14em",cursor:"pointer",fontFamily:"inherit",width:"100%",boxShadow:"0 4px 24px rgba(255,106,0,0.3)"}}>
                      ▶ RUN YOLO + GROQ
                    </button>
                  </div>
                )}
                {loading&&(
                  <div style={{textAlign:"center"}}>
                    <div style={{fontSize:44,marginBottom:14,animation:"spin 1s linear infinite",display:"inline-block"}}>⬡</div>
                    <div style={{fontSize:11,color:"#ff6a00",letterSpacing:"0.1em",marginBottom:6}}>{loadingStep||"ANALYSING..."}</div>
                    {["YOLO v8 PRE-SCREENING","GROQ LLAMA VISION ANALYSIS","CALCULATING SEVERITY","BUILDING REPORT"].map((s,i)=>(
                      <div key={s} style={{marginTop:6,fontSize:9,color:"#334155",letterSpacing:"0.1em"}}>{loadingStep.includes("GROQ")&&i===0?"✓":""} {s}</div>
                    ))}
                  </div>
                )}
                {error&&(
                  <div style={{textAlign:"center"}}>
                    <div style={{fontSize:28,marginBottom:10}}>⚠</div>
                    <div style={{color:"#ef4444",fontSize:11,marginBottom:14}}>{error}</div>
                    <button onClick={analyse} style={{background:"rgba(239,68,68,0.1)",border:"1px solid rgba(239,68,68,0.4)",borderRadius:6,color:"#ef4444",padding:"9px 20px",fontSize:10,cursor:"pointer",fontFamily:"inherit"}}>↺ RETRY</button>
                  </div>
                )}
                {result&&sev&&(
                  <div>
                    <div style={{textAlign:"center",marginBottom:16}}>
                      <div style={{position:"relative",display:"inline-block"}}>
                        <svg width={110} height={110} style={{transform:"rotate(-90deg)"}}>
                          <circle cx={55} cy={55} r={46} fill="none" stroke="rgba(255,255,255,0.05)" strokeWidth={8}/>
                          <circle cx={55} cy={55} r={46} fill="none" stroke={sev.color} strokeWidth={8}
                            strokeDasharray={`${2*Math.PI*46}`}
                            strokeDashoffset={`${2*Math.PI*46*(1-result.confidenceScore/100)}`}
                            strokeLinecap="round" style={{filter:`drop-shadow(0 0 6px ${sev.color})`,transition:"stroke-dashoffset 1s ease"}}/>
                        </svg>
                        <div style={{position:"absolute",top:"50%",left:"50%",transform:"translate(-50%,-50%)",textAlign:"center"}}>
                          <div style={{fontSize:20,fontWeight:900,color:sev.color}}>{result.confidenceScore}%</div>
                          <div style={{fontSize:8,color:"#64748b"}}>AI CERTAINTY</div>
                        </div>
                      </div>
                    </div>
                    <div style={{background:sev.bg,border:`1px solid ${sev.border}`,borderRadius:8,padding:"10px 14px",textAlign:"center",marginBottom:10}}>
                      <div style={{fontSize:18,marginBottom:3}}>{sev.icon}</div>
                      <div style={{fontSize:14,fontWeight:900,color:sev.color,letterSpacing:"0.1em"}}>{sev.label}</div>
                    </div>
                    {geoInfo&&(
                      <div style={{background:"rgba(255,255,255,0.03)",borderRadius:6,padding:"8px 12px",fontSize:10,color:"#94a3b8",border:"1px solid rgba(255,255,255,0.05)",marginBottom:8,textAlign:"center"}}>
                        🏙 {geoInfo.city}, {geoInfo.district}<br/>
                        <span style={{color:"#ff6a00",fontWeight:700}}>{geoInfo.state}</span>
                      </div>
                    )}
                    <div style={{background:"rgba(255,255,255,0.03)",borderRadius:6,padding:"8px 12px",fontSize:10,color:"#fbbf24",border:"1px solid rgba(255,255,255,0.05)",textAlign:"center"}}>
                      ⏱ {result.repairUrgency?.toUpperCase()}
                    </div>
                  </div>
                )}
              </div>
            </div>

            {result&&(
              <div>
                {/* Full report */}
                <div style={{border:"1px solid rgba(255,106,0,0.14)",borderRadius:12,overflow:"hidden",background:"rgba(255,255,255,0.01)",marginBottom:18}}>
                  <div style={{background:"rgba(255,106,0,0.08)",padding:"10px 18px",fontSize:10,letterSpacing:"0.18em",color:"#ff6a00",borderBottom:"1px solid rgba(255,106,0,0.14)",fontWeight:700}}>▶ FULL ANALYSIS REPORT</div>
                  <div style={{padding:20}}>
                    <div style={{display:"grid",gridTemplateColumns:"repeat(auto-fit,minmax(160px,1fr))",gap:12,marginBottom:20}}>
                      {[
                        {label:"EST. WIDTH",  value:result.dimensions?.estimatedWidth||"N/A"},
                        {label:"EST. DEPTH",  value:result.dimensions?.estimatedDepth||"N/A"},
                        {label:"LOCATION",    value:result.location||"N/A"},
                        {label:"SURFACE",     value:result.surfaceCondition||"N/A"},
                      ].map(item=>(
                        <div key={item.label} style={{padding:"12px 14px",background:"rgba(255,255,255,0.03)",border:"1px solid rgba(255,255,255,0.05)",borderRadius:8}}>
                          <div style={{fontSize:8,color:"#64748b",letterSpacing:"0.14em",marginBottom:5}}>{item.label}</div>
                          <div style={{fontSize:12,color:"#e2e8f0",fontWeight:600}}>{item.value}</div>
                        </div>
                      ))}
                    </div>
                    {result.riskFactors?.length>0&&(
                      <div style={{marginBottom:18}}>
                        <div style={{fontSize:9,color:"#64748b",letterSpacing:"0.14em",marginBottom:10}}>▶ IDENTIFIED RISK FACTORS</div>
                        <div style={{display:"flex",flexWrap:"wrap",gap:7}}>
                          {result.riskFactors.map((f,i)=><span key={i} style={{padding:"4px 10px",background:"rgba(239,68,68,0.08)",border:"1px solid rgba(239,68,68,0.2)",borderRadius:20,fontSize:10,color:"#fca5a5"}}>⚠ {f}</span>)}
                        </div>
                      </div>
                    )}
                    <div style={{background:"rgba(255,106,0,0.06)",border:"1px solid rgba(255,106,0,0.2)",borderRadius:8,padding:"12px 16px",display:"flex",gap:10,alignItems:"flex-start"}}>
                      <span style={{fontSize:16,flexShrink:0}}>💡</span>
                      <div>
                        <div style={{fontSize:9,color:"#ff6a00",letterSpacing:"0.14em",marginBottom:3}}>RECOMMENDED ACTION</div>
                        <div style={{fontSize:12,color:"#cbd5e1",lineHeight:1.5}}>{result.immediateAction}</div>
                      </div>
                    </div>
                  </div>
                </div>

                {/* Map + share buttons */}
                <div style={{display:"grid",gridTemplateColumns:"1fr 1fr",gap:12,marginBottom:18}}>
                  <div style={{position:"relative"}}>
                    <button onClick={db?saveToMap:undefined} disabled={saved||!db} title={!db?"Add Firebase keys in .env to enable map pinning":""}
                      style={{width:"100%",padding:"13px",background:saved?"rgba(34,197,94,0.08)":!db?"rgba(255,255,255,0.02)":"rgba(255,255,255,0.04)",border:`1px solid ${saved?"rgba(34,197,94,0.4)":!db?"rgba(255,255,255,0.05)":"rgba(255,255,255,0.1)"}`,borderRadius:8,color:saved?"#22c55e":!db?"#334155":"#94a3b8",fontSize:11,fontWeight:700,letterSpacing:"0.11em",cursor:saved||!db?"not-allowed":"pointer",fontFamily:"inherit",transition:"all 0.2s"}}>
                      {saved?"✓ PINNED TO INDIA MAP":!db?"📍 PIN TO MAP (needs Firebase)":"📍 PIN TO INDIA MAP"}
                    </button>
                  </div>
                  <button onClick={()=>setMapOpen(true)} style={{padding:"13px",background:"rgba(255,106,0,0.08)",border:"1px solid rgba(255,106,0,0.3)",borderRadius:8,color:"#ff6a00",fontSize:11,fontWeight:700,letterSpacing:"0.11em",cursor:"pointer",fontFamily:"inherit"}}>
                    🗺 VIEW INDIA MAP ({reports.length})
                  </button>
                </div>

                {/* Report card */}
                <div style={{border:"1px solid rgba(255,255,255,0.07)",borderRadius:12,overflow:"hidden",marginBottom:22}}>
                  <div style={{background:"rgba(255,255,255,0.03)",padding:"9px 18px",borderBottom:"1px solid rgba(255,255,255,0.05)",fontSize:9,letterSpacing:"0.18em",color:"#64748b",fontWeight:700}}>▶ SHAREABLE REPORT CARD</div>
                  <div style={{padding:14}}>
                    {cardBuilding&&(
                      <div style={{textAlign:"center",padding:24,color:"#475569"}}>
                        <div style={{animation:"spin 1s linear infinite",display:"inline-block",fontSize:22,marginBottom:8}}>⬡</div>
                        <div style={{fontSize:11}}>BUILDING REPORT CARD...</div>
                      </div>
                    )}
                    {reportDataUrl&&!cardBuilding&&(
                      <div>
                        <img src={reportDataUrl} alt="Report card" style={{width:"100%",borderRadius:8,display:"block",border:"1px solid rgba(255,255,255,0.05)",cursor:"pointer",marginBottom:10}} onClick={()=>setShareOpen(true)}/>
                        <div style={{padding:"7px 10px",background:"rgba(255,255,255,0.02)",border:"1px solid rgba(255,255,255,0.04)",borderRadius:5,fontSize:9,color:"#64748b",marginBottom:10}}>
                          💾 Desktop: Right-click → Save As &nbsp;|&nbsp; 📱 Mobile: Long-press → Save to Photos
                        </div>
                        <button onClick={()=>setShareOpen(true)} style={{background:"linear-gradient(135deg,#ff6a00,#ee0979)",border:"none",borderRadius:8,color:"white",padding:"13px",width:"100%",fontSize:12,fontWeight:700,letterSpacing:"0.14em",cursor:"pointer",fontFamily:"inherit",boxShadow:"0 4px 20px rgba(255,106,0,0.3)"}}>
                          📤 SHARE / SAVE REPORT CARD
                        </button>
                      </div>
                    )}
                  </div>
                </div>

                <div style={{textAlign:"center"}}>
                  <button onClick={reset} style={{background:"rgba(255,255,255,0.04)",border:"1px solid rgba(255,255,255,0.1)",borderRadius:8,color:"#94a3b8",padding:"11px 28px",fontSize:11,fontWeight:700,letterSpacing:"0.14em",cursor:"pointer",fontFamily:"inherit"}}>↺ SCAN NEW IMAGE</button>
                </div>
              </div>
            )}
          </div>
        )}
      </main>

      <canvas ref={snapRef} style={{display:"none"}}/>
      <canvas ref={cardRef}  style={{display:"none"}}/>

      <style>{`
        @keyframes shimmer  { 0%{background-position:0%} 100%{background-position:200%} }
        @keyframes spin     { from{transform:rotate(0deg)} to{transform:rotate(360deg)} }
        @keyframes pulse    { 0%,100%{opacity:1} 50%{opacity:0.4} }
        @keyframes scanline { 0%{top:-4px} 100%{top:100%} }
      `}</style>
    </div>
  );
}
