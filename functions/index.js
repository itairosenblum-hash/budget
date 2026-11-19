// תקציב אחזקה צהר"מ — Cloud Functions.
// scanInvoice: קורא חשבונית (תמונה או PDF) עם Gemini ומחזיר שדות לטופס החשבונית באתר.
// הפונקציה לא שומרת כלום. מפתח ה-Gemini מגיע מ-Secret בריפו (GEMINI_API_KEY) ומסונכרן בפריסה.
import { initializeApp } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore, FieldValue, Timestamp } from "firebase-admin/firestore";
import { getStorage } from "firebase-admin/storage";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { setGlobalOptions, logger } from "firebase-functions/v2";
import { defineSecret, defineString } from "firebase-functions/params";
import { GoogleGenAI, Type, ThinkingLevel } from "@google/genai";

initializeApp();
const db = getFirestore();
setGlobalOptions({ region: "europe-west1", maxInstances: 5 });

const GEMINI_API_KEY = defineSecret("GEMINI_API_KEY");
const GEMINI_MODEL = defineString("GEMINI_MODEL", { default: "gemini-3.8-flash" });
// מודל גיבוי כשהמודל הראשי עמוס (שגיאת 503)
const GEMINI_FALLBACK_MODEL = defineString("GEMINI_FALLBACK_MODEL", { default: "gemini-flash-latest" });

const ADMIN_EMAIL = "itai.rosenblum@gmail.com";
const MAX_BYTES = 7 * 1024 * 1024;
const isAllowedType = (t) => /^image\//.test(t) || t === "application/pdf";

/* ---------- הרשאות ---------- */
// מורשים: המנהל, וכל מי שהמנהל שיתף איתו את הנתונים (members במסמך הנתונים שלו)
let adminUid = null;
async function requireAllowed(request) {
  const t = request.auth?.token;
  if (!t?.email || !t.email_verified) throw new HttpsError("unauthenticated", "נדרשת התחברות");
  const email = t.email.toLowerCase();
  if (email === ADMIN_EMAIL) return email;
  try {
    if (!adminUid) adminUid = (await getAuth().getUserByEmail(ADMIN_EMAIL)).uid;
    const snap = await db.doc(`users/${adminUid}/data/state`).get();
    const members = (snap.data()?.members || []).map((e) => String(e).toLowerCase());
    if (members.includes(email)) return email;
  } catch (e) {
    logger.warn("members lookup failed", e?.message || e);
  }
  throw new HttpsError("permission-denied", "אין הרשאה לסריקת חשבוניות");
}

/* ---------- קבצים (Firebase Storage) ----------
   קבצי החשבוניות (המקור והחתום) נשמרים ב-Storage דרך הפונקציות, כך שהבדיקה מי מורשה
   היא אותה בדיקה כמו בסריקה, וה-Storage עצמו סגור ללקוחות. */
const BUCKET = process.env.STORAGE_BUCKET || "budget-73660.firebasestorage.app";
const bucket = () => getStorage().bucket(BUCKET);
const fileKey = (k) => {
  const key = String(k || "");
  if (!/^[A-Za-z0-9_-]{4,80}$/.test(key)) throw new HttpsError("invalid-argument", "מזהה קובץ לא תקין");
  return `invoices/${key}`;
};

export const uploadFile = onCall({ timeoutSeconds: 120, memory: "512MiB" }, async (request) => {
  const email = await requireAllowed(request);
  const { key, data, mimeType, name } = request.data || {};
  const type = String(mimeType || "");
  if (!isAllowedType(type)) throw new HttpsError("invalid-argument", `סוג קובץ לא נתמך: ${type}`);
  const buffer = Buffer.from(String(data || ""), "base64");
  if (!buffer.length) throw new HttpsError("invalid-argument", "הקובץ ריק");
  if (buffer.length > MAX_BYTES) throw new HttpsError("invalid-argument", "הקובץ גדול מדי (עד 7MB)");
  await bucket().file(fileKey(key)).save(buffer, {
    resumable: false,
    contentType: type,
    metadata: { metadata: { name: String(name || "").slice(0, 120), uploadedBy: email } }
  });
  await auditServer(request, email, "קובץ הועלה לענן", `${String(name || "").slice(0, 120)} (${key})`);
  return { ok: true, size: buffer.length };
});

export const getFile = onCall({ timeoutSeconds: 60, memory: "512MiB" }, async (request) => {
  await requireAllowed(request);
  const f = bucket().file(fileKey(request.data?.key));
  const [exists] = await f.exists();
  if (!exists) throw new HttpsError("not-found", "הקובץ לא נמצא בענן");
  const [[meta], [buf]] = await Promise.all([f.getMetadata(), f.download()]);
  return { data: buf.toString("base64"), mimeType: meta.contentType || "application/octet-stream", name: meta.metadata?.name || "" };
});

export const deleteFile = onCall({ timeoutSeconds: 60 }, async (request) => {
  const email = await requireAllowed(request);
  await bucket().file(fileKey(request.data?.key)).delete({ ignoreNotFound: true });
  await auditServer(request, email, "קובץ נמחק מהענן", String(request.data?.key || ""));
  return { ok: true };
});

/* ---------- יומן פעולות (LOG) ----------
   כל פעולה באתר נשלחת לכאן ונרשמת בשני מקומות:
   1. Firestore ← אוסף auditLog (מסמך לכל פעולה).
   2. Storage ← audit-log/YYYY-MM.csv — קובץ חודשי שנפתח באקסל.
   אין לקוחות שיכולים לקרוא, לערוך או למחוק את היומן (אין חוק Firestore ל-auditLog, ו-Storage סגור),
   ולכן הוא לא מופיע באתר. רואים אותו רק ב-Firebase Console. */
const LOG_TZ = "Asia/Jerusalem";
const LOG_HEADER = "תאריך ושעה,משתמש,שם,פעולה,על מה,פרטים,מכשיר\r\n";
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ilParts = (d) => Object.fromEntries(new Intl.DateTimeFormat("en-GB", {
  timeZone: LOG_TZ, year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit", hourCycle: "h23"
}).formatToParts(d).map((p) => [p.type, p.value]));
const ilStamp = (d) => { const p = ilParts(d); return `${p.day}/${p.month}/${p.year} ${p.hour}:${p.minute}:${p.second}`; };
const ilMonth = (d) => { const p = ilParts(d); return `${p.year}-${p.month}`; };
const csvCell = (v) => {
  let s = String(v ?? "").replace(/\r?\n/g, " ");
  if (/^[=+\-@]/.test(s)) s = "'" + s;   // שלא ייפתח כנוסחה באקסל
  return /[",]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
};
const logStr = (v, max) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

// מוסיף שורות לקובץ ה-CSV של החודש. הכתיבה מותנית בגרסת הקובץ, כך ששתי כתיבות בו-זמנית לא דורסות זו את זו.
async function appendCsv(month, text) {
  const f = bucket().file(`audit-log/${month}.csv`);
  for (let i = 0; i < 8; i++) {
    let gen = 0, prev = "﻿" + LOG_HEADER;
    try {
      const [meta] = await f.getMetadata();
      gen = Number(meta.generation);
      const [buf] = await f.download();   // אם בינתיים נכתבה גרסה חדשה — השמירה תיכשל בתנאי הגרסה וננסה שוב
      prev = buf.toString("utf8");
    } catch (e) {
      if (e?.code !== 404) throw e;
    }
    try {
      await f.save(prev + text, { resumable: false, contentType: "text/csv; charset=utf-8", preconditionOpts: { ifGenerationMatch: gen } });
      return;
    } catch (e) {
      if (e?.code !== 412) throw e;
      await sleep(150 * (i + 1) + Math.random() * 200);
    }
  }
  throw new Error("audit csv: too many concurrent writes");
}

async function writeAudit(rows) {
  if (!rows.length) return;
  const at = new Date();
  const batch = db.batch();
  for (const r of rows) batch.set(db.collection("auditLog").doc(), Object.assign({}, r, {
    at: FieldValue.serverTimestamp(),
    clientAt: r.clientAt ? Timestamp.fromMillis(r.clientAt) : null,
  }));
  await batch.commit();
  try {
    const byMonth = new Map();
    for (const r of rows) {
      const d = new Date(r.clientAt || at.getTime());
      const line = [ilStamp(d), r.user, r.name, r.action, r.target, r.details, r.device].map(csvCell).join(",") + "\r\n";
      const m = ilMonth(d);
      byMonth.set(m, (byMonth.get(m) || "") + line);
    }
    for (const [m, text] of byMonth) await appendCsv(m, text);
  } catch (e) {
    logger.error("audit csv append failed", e?.message || e);   // הרשומה כבר נשמרה ב-Firestore
  }
}
const auditFrom = (request, email, source) => ({
  user: email, name: logStr(request.auth?.token?.name, 80), source,
});
// רישום מהשרת עצמו (העלאה/מחיקה של קבצים) — לא מפיל את הפעולה אם הרישום נכשל
async function auditServer(request, email, action, target) {
  try {
    await writeAudit([Object.assign(auditFrom(request, email, "server"), { action, target: logStr(target, 200), details: "", device: "", clientAt: Date.now() })]);
  } catch (e) { logger.warn("audit failed", e?.message || e); }
}

export const logActions = onCall({ timeoutSeconds: 60 }, async (request) => {
  const email = await requireAllowed(request);
  const list = Array.isArray(request.data?.entries) ? request.data.entries.slice(0, 200) : [];
  const device = logStr(request.data?.device, 120);
  const nowMs = Date.now();
  const rows = list.filter((e) => e && e.action).map((e) => {
    const t = Number(e.at);
    return Object.assign(auditFrom(request, email, "site"), {
      action: logStr(e.action, 80),
      target: logStr(e.target, 300),
      details: logStr(e.details, 3000),
      device,
      // זמן הפעולה במכשיר (פעולות שנעשו בלי רשת נשלחות מאוחר יותר); זמן לא סביר → זמן השרת
      clientAt: Number.isFinite(t) && t > nowMs - 90 * 864e5 && t < nowMs + 5 * 60e3 ? t : nowMs,
    });
  });
  await writeAudit(rows);
  return { ok: true, n: rows.length };
});

// עמוד היומן (log.html) — קריאה בלבד, רק למנהל. מחזיר את הפעולות בטווח תאריכים, מהחדשה לישנה.
export const readLog = onCall({ timeoutSeconds: 60, memory: "512MiB" }, async (request) => {
  const t = request.auth?.token;
  if (!t?.email || !t.email_verified) throw new HttpsError("unauthenticated", "נדרשת התחברות");
  if (t.email.toLowerCase() !== ADMIN_EMAIL) throw new HttpsError("permission-denied", "היומן פתוח רק למנהל");
  const nowMs = Date.now();
  const to = Number.isFinite(Number(request.data?.to)) ? Number(request.data.to) : nowMs + 864e5;
  const from = Number.isFinite(Number(request.data?.from)) ? Number(request.data.from) : to - 31 * 864e5;
  const limit = Math.min(Math.max(Number(request.data?.limit) || 3000, 1), 5000);
  const snap = await db.collection("auditLog")
    .where("clientAt", ">=", Timestamp.fromMillis(from))
    .where("clientAt", "<", Timestamp.fromMillis(to))
    .orderBy("clientAt", "desc").limit(limit).get();
  const rows = snap.docs.map((d) => {
    const x = d.data();
    return {
      id: d.id, at: x.clientAt?.toMillis?.() || x.at?.toMillis?.() || 0,
      user: x.user || "", name: x.name || "", action: x.action || "", target: x.target || "",
      details: x.details || "", device: x.device || "", source: x.source || "",
    };
  });
  return { rows, truncated: rows.length === limit };
});

/* ---------- קריאת חשבונית ---------- */

const SCAN_INSTRUCTIONS = `You extract structured data from a supplier invoice (חשבונית מס / חשבונית מס קבלה / חשבון עסקה / קבלה) issued to an Israeli military vehicle-maintenance unit (forklifts, cranes and other engineering equipment).
Most documents are in Hebrew. Write Hebrew output text; keep names exactly as printed.
Rules:
- supplierName: the issuing business (the seller), NOT the customer. The customer is usually צה"ל / משרד הביטחון / חיל הים / a military unit — never return that as the supplier. Drop legal suffixes like בע"מ unless part of the brand.
- supplierTaxId: the seller's ח.פ / ע.מ / עוסק מורשה / ת.ז number, digits only (usually 9 digits). null if absent.
- documentType: the document title as printed, e.g. "חשבונית מס", "חשבונית מס קבלה", "חשבון עסקה", "קבלה", "הצעת מחיר", "תעודת משלוח", "דוח שירות".
- invoiceNumber: the document's own number (מס' חשבונית / מספר מסמך), as printed.
- date: the document's issue date, YYYY-MM-DD. Israeli documents print day first (DD/MM/YY or DD.MM.YYYY).
- amountBeforeVat: total before VAT (סה"כ לפני מע"מ), a number, or null.
- vat: the VAT amount (מע"מ), a number, or null.
- total: the final total to pay including VAT (סה"כ לתשלום / סה"כ כולל מע"מ), a number. Ignore line subtotals.
- orderNumber: a customer purchase / work order number the invoice refers to (מס' הזמנה / הזמנת עבודה / הזמנת רכש / 1007 / PO), only if printed, else null.
- tzadi: the vehicle's number, digits only. On military paperwork it is "מס' צ'" / "צ."; on a civilian garage invoice for a military customer the same number is usually printed as "מספר רישוי" / "מס' רישוי" / "רישוי" — use that. Not the chassis / VIN (מס' מכשיר / שלדה), not a customer number. null if absent.
- vehicle: a short description of the vehicle as printed (for example "טרקטור Landini 7-175"), or null.
- engineHours: engine hours (שעות מנוע) as printed, digits only, or null. Ignore 0.
- allocationNumber: the Israel Tax Authority allocation number (מספר הקצאה / מס' הקצאה), digits only, or null.
- Ignore handwritten marks, "נאמן למקור" / "העתק" stamps, bank details, and any existing approval stamp or signature.
- description: one short Hebrew line describing the work or parts (for example "החלפת צמיג ותיקון נזילה במלגזה"), or null.
- Use null for anything not on the document. Never invent numbers.
- confidence: 0 to 1 per field, honest. Use below 0.7 when the text is blurry, cut off, handwritten or ambiguous.`;

const SCAN_FIELDS = ["supplierName", "supplierTaxId", "documentType", "invoiceNumber", "date",
  "amountBeforeVat", "vat", "total", "orderNumber", "tzadi", "vehicle", "engineHours", "allocationNumber", "description"];
const CONF_FIELDS = ["supplierName", "supplierTaxId", "invoiceNumber", "date", "total", "orderNumber"];

const SCAN_SCHEMA = {
  type: Type.OBJECT,
  properties: {
    supplierName: { type: Type.STRING, nullable: true },
    supplierTaxId: { type: Type.STRING, nullable: true },
    documentType: { type: Type.STRING, nullable: true },
    invoiceNumber: { type: Type.STRING, nullable: true },
    date: { type: Type.STRING, nullable: true, description: "YYYY-MM-DD" },
    amountBeforeVat: { type: Type.NUMBER, nullable: true },
    vat: { type: Type.NUMBER, nullable: true },
    total: { type: Type.NUMBER, nullable: true },
    orderNumber: { type: Type.STRING, nullable: true },
    tzadi: { type: Type.STRING, nullable: true },
    vehicle: { type: Type.STRING, nullable: true },
    engineHours: { type: Type.STRING, nullable: true },
    allocationNumber: { type: Type.STRING, nullable: true },
    description: { type: Type.STRING, nullable: true },
    confidence: {
      type: Type.OBJECT,
      properties: Object.fromEntries(CONF_FIELDS.map((f) => [f, { type: Type.NUMBER }]))
    }
  },
  required: [...SCAN_FIELDS, "confidence"],
  propertyOrdering: [...SCAN_FIELDS, "confidence"]
};

const validDate = (v) => {
  const s = typeof v === "string" ? v.trim() : "";
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return null;
  return Number.isFinite(Date.parse(s + "T00:00:00Z")) ? s : null;
};
const posNum = (v, max = 1e9) => (typeof v === "number" && Number.isFinite(v) && v > 0 && v < max ? Math.round(v * 100) / 100 : null);
const cleanStr = (v, max = 120) => {
  if (v == null) return null;
  const s = String(v).replace(/\s+/g, " ").trim();
  return s && s !== "null" ? s.slice(0, max) : null;
};
const digits = (v, max = 20) => {
  const s = String(v ?? "").replace(/\D/g, "");
  return s ? s.slice(0, max) : null;
};

export const scanInvoice = onCall({ secrets: [GEMINI_API_KEY], timeoutSeconds: 300, memory: "512MiB" }, async (request) => {
  await requireAllowed(request);
  const { data, mimeType } = request.data || {};
  const type = String(mimeType || "");
  if (!isAllowedType(type)) throw new HttpsError("invalid-argument", `סוג קובץ לא נתמך: ${type}`);
  const buffer = Buffer.from(String(data || ""), "base64");
  if (buffer.length < 100) throw new HttpsError("invalid-argument", "הקובץ ריק");
  if (buffer.length > MAX_BYTES) throw new HttpsError("invalid-argument", "הקובץ גדול מדי (עד 7MB)");

  const context = `Today is ${new Date().toLocaleDateString("en-CA", { timeZone: "Asia/Jerusalem" })}. Use it to resolve two-digit years.`;
  const ai = new GoogleGenAI({ apiKey: GEMINI_API_KEY.value(), httpOptions: { timeout: 120000 } });
  const ask = (model) => ai.models.generateContent({
    model,
    contents: [{ role: "user", parts: [
      { inlineData: { mimeType: type, data: buffer.toString("base64") } },
      { text: context }
    ] }],
    config: {
      systemInstruction: SCAN_INSTRUCTIONS,
      responseMimeType: "application/json",
      responseSchema: SCAN_SCHEMA,
      temperature: 0,
      thinkingConfig: { thinkingLevel: ThinkingLevel.LOW }
    }
  });

  // עומס זמני (503/429) — מנסים שוב, ואז מודל הגיבוי. מכסה שנגמרה — אין טעם לנסות שוב
  const quota = (e) => /exceeded your current quota|billing/i.test(String(e?.message || ""));
  const busy = (e) => !quota(e) && /\b(503|429)\b|UNAVAILABLE|RESOURCE_EXHAUSTED|overloaded|high demand/i.test(String(e?.status || "") + " " + String(e?.message || ""));
  const sleep = (ms) => new Promise((res) => setTimeout(res, ms));
  const primary = GEMINI_MODEL.value();
  const fallback = GEMINI_FALLBACK_MODEL.value();
  const plan = [[primary, 0], [primary, 2000], [primary, 5000], [fallback, 0], [fallback, 4000]];
  let r, usedModel, lastErr;
  for (let i = 0; i < plan.length; i++) {
    const [model, wait] = plan[i];
    if (wait) await sleep(wait);
    try {
      r = JSON.parse((await ask(model)).text);
      usedModel = model;
      break;
    } catch (e) {
      lastErr = e;
      logger.warn("gemini attempt failed", { model, message: String(e?.message || e).slice(0, 300) });
      if (quota(e)) break;
      if (!busy(e) && model === primary) i = plan.findIndex(([m]) => m === fallback) - 1;
    }
  }
  if (!r) {
    logger.error("gemini invoice scan failed", lastErr?.message || lastErr);
    const msg = String(lastErr?.message || lastErr?.cause?.message || "");
    if (quota(lastErr)) throw new HttpsError("resource-exhausted", "מכסת השימוש ב-AI נגמרה. בינתיים אפשר למלא ידנית.");
    if (/API key not valid|API_KEY_INVALID/i.test(msg)) throw new HttpsError("failed-precondition", "מפתח ה-Gemini לא תקין. יש לבדוק את ה-Secret בריפו.");
    throw new HttpsError("unavailable", busy(lastErr)
      ? "שירות ה-AI עמוס כרגע. נסו שוב בעוד דקה או מלאו ידנית."
      : /timeout|aborted/i.test(msg) ? "הסריקה לקחה יותר מדי זמן. נסו שוב או מלאו ידנית." : "הסריקה נכשלה. אפשר למלא את הפרטים ידנית.");
  }

  let total = posNum(r.total);
  const amountBeforeVat = posNum(r.amountBeforeVat);
  const vat = posNum(r.vat);
  if (!total && amountBeforeVat && vat) total = Math.round((amountBeforeVat + vat) * 100) / 100;

  return {
    model: usedModel,
    supplierName: cleanStr(r.supplierName, 80),
    supplierTaxId: digits(r.supplierTaxId, 12),
    documentType: cleanStr(r.documentType, 40),
    invoiceNumber: cleanStr(r.invoiceNumber, 30),
    date: validDate(r.date),
    amountBeforeVat,
    vat,
    total,
    orderNumber: cleanStr(r.orderNumber, 30),
    tzadi: digits(r.tzadi, 12),
    vehicle: cleanStr(r.vehicle, 60),
    engineHours: digits(r.engineHours, 8) === "0" ? null : digits(r.engineHours, 8),
    allocationNumber: digits(r.allocationNumber, 20),
    description: cleanStr(r.description, 160),
    confidence: r.confidence && typeof r.confidence === "object" ? r.confidence : {}
  };
});
