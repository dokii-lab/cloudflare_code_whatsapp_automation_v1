// ============================================================
// DOKII WHATSAPP ORDER BOT — Cloudflare Worker (ES Module)
// Phase 1.3: Multi-Intent Router (2 Products) + Loud Urgent Alerts +
//            10-Min SLA + Voice/Media Forwarding + 1-Tap UPI Buttons +
//            3-Layer AI (Gemini 3.5 Flash-Lite) & India Post Pincode Engine
// ============================================================

const GRAPH_VERSION = "v27.0";
const WORKER_BASE_URL = "https://dokii-whatsapp-bot.dokiicare.workers.dev";
const WEBSITE_URL = "https://dokii.in";
const DEFAULT_PRODUCT_KEY = "study_table_set";
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";

// 1. PRODUCT CATALOG
const PRODUCTS = {
  study_table_set: {
    key: "study_table_set",
    name: "Cute Study Table Set",
    unitLabel: "Set",
    listDescription: "Prepaid ₹799 (Free Delivery) | COD ₹859",
    qty: 1,
    mrp: 1200,
    prepaidPrice: 799,
    codCharge: 60,
    codPrice: 859,
    imageUrl: "",
    audioUrl: "",
    keywords: ["study table set", "cute study table", "study table", "cute", "study", "table", "desk", "799", "859"],
  },
  desk_lamp: {
    key: "desk_lamp",
    name: "LED Study Desk Lamp",
    unitLabel: "Piece",
    listDescription: "Prepaid ₹499 (Free Delivery) | COD ₹559",
    qty: 1,
    mrp: 899,
    prepaidPrice: 499,
    codCharge: 60,
    codPrice: 559,
    imageUrl: "https://dokii.in/assets/images/Cute%20Kawaii%20Pastel%20Bedside%20Table%20Lamps%20with%20Pleated%20%26%20Scalloped%20Shades.jpeg",
    audioUrl: "https://dokii.in/assets/images/dokii_whatsapp_order_guide_mp3.mp3",
    keywords: ["led study desk lamp", "study desk lamp", "desk lamp", "table lamp", "bedside lamp", "lamp", "light", "led", "499", "559"],
  },
};

// 2. META AD ID -> PRODUCT MAPPING
const AD_ROUTING = {};

const INDIAN_STATES = [
  "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh", "Goa", "Gujarat",
  "Haryana", "Himachal Pradesh", "Jharkhand", "Karnataka", "Kerala", "Madhya Pradesh",
  "Maharashtra", "Manipur", "Meghalaya", "Mizoram", "Nagaland", "Odisha", "Punjab",
  "Rajasthan", "Sikkim", "Tamil Nadu", "Telangana", "Tripura", "Uttar Pradesh", "Uttarakhand",
  "West Bengal", "Delhi", "Jammu and Kashmir", "Ladakh", "Puducherry", "Chandigarh",
  "Lakshadweep", "Andaman and Nicobar",
];

let schemaReady = false;

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/") {
      return new Response("Dokii WhatsApp Bot is running", { status: 200 });
    }

    // Audio proxy (fixes Meta error 131053 on audio/mp3)
    if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/audio") {
      const targetUrl = url.searchParams.get("src") || env.VOICE_NOTE_URL;
      if (!targetUrl) return new Response("No audio configured", { status: 404 });
      const upstream = await fetch(targetUrl);
      if (!upstream.ok) return new Response("Audio fetch failed", { status: 502 });
      const headers = new Headers();
      headers.set("Content-Type", targetUrl.toLowerCase().endsWith(".ogg") ? "audio/ogg; codecs=opus" : "audio/mpeg");
      const len = upstream.headers.get("Content-Length");
      if (len) headers.set("Content-Length", len);
      headers.set("Cache-Control", "public, max-age=86400");
      return new Response(request.method === "HEAD" ? null : upstream.body, { status: 200, headers });
    }

    // Meta Webhook Verification
    if (request.method === "GET" && url.pathname === "/webhook") {
      const mode = url.searchParams.get("hub.mode");
      const token = url.searchParams.get("hub.verify_token");
      const challenge = url.searchParams.get("hub.challenge");
      if (mode === "subscribe" && token && token === env.WEBHOOK_VERIFY_TOKEN) {
        return new Response(challenge, { status: 200 });
      }
      return new Response("Forbidden", { status: 403 });
    }

    // Meta Incoming Messages
    if (request.method === "POST" && url.pathname === "/webhook") {
      const rawBytes = new Uint8Array(await request.arrayBuffer());
      if (env.META_APP_SECRET) {
        const sigHeader = request.headers.get("X-Hub-Signature-256") || "";
        if (!(await verifyMetaSignature(rawBytes, sigHeader, env.META_APP_SECRET))) {
          return new Response("Invalid signature", { status: 403 });
        }
      }
      let payload;
      try {
        payload = JSON.parse(new TextDecoder().decode(rawBytes));
      } catch {
        return new Response("Bad JSON", { status: 400 });
      }
      // ctx.waitUntil(handleWhatsAppWebhook(payload, env).catch((err) => console.error("WA webhook error:", err)));
      ctx.waitUntil(handleWhatsAppWebhook(payload, env).catch((err) => console.error("WA webhook error:", err?.name, err?.message)));
      return new Response("OK", { status: 200 });
    }

    // Telegram Staff Replies & Buttons
    if (request.method === "POST" && url.pathname === "/telegram") {
      if (env.TELEGRAM_WEBHOOK_SECRET) {
        const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
        if (secret !== env.TELEGRAM_WEBHOOK_SECRET) return new Response("Unauthorized", { status: 403 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("Bad JSON", { status: 400 });
      }
      ctx.waitUntil(handleTelegramWebhook(update, env).catch((err) => console.error("Telegram webhook error:", err)));
      return new Response("OK", { status: 200 });
    }

    // 4. Automated Dispatch Notification from Google Sheets (POST /dispatch-notify)
    if (request.method === "POST" && url.pathname === "/dispatch-notify") {
      const secret = request.headers.get("x-internal-secret") || "";
      if (!env.INTERNAL_API_SECRET || secret !== env.INTERNAL_API_SECRET) {
        return new Response(JSON.stringify({ ok: false, error: "Unauthorized" }), {
          status: 403,
          headers: { "Content-Type": "application/json" },
        });
      }
      let body;
      try {
        body = await request.json();
      } catch {
        return new Response(JSON.stringify({ ok: false, error: "Bad JSON" }), {
          status: 400,
          headers: { "Content-Type": "application/json" },
        });
      }
      const result = await handleDispatchNotify(body, env);
      return new Response(JSON.stringify(result), {
        status: result.ok ? 200 : 500,
        headers: { "Content-Type": "application/json" },
      });
    }

    return new Response("Not Found", { status: 404 });
  },

  async scheduled(event, env, ctx) {
    ctx.waitUntil(
      Promise.allSettled([
        sendAbandonedReminders(env).catch((err) => console.error("Abandoned reminder error:", err)),
        sendStaffSlaReminders(env).catch((err) => console.error("Staff SLA reminder error:", err)),
        sendDailySummaryIfDue(env).catch((err) => console.error("Daily summary error:", err)),
      ])
    );
  },
};

// ============================================================
// PRODUCT & INTENT ROUTING
// ============================================================
function getProduct(productKey) {
  return PRODUCTS[productKey] || PRODUCTS[DEFAULT_PRODUCT_KEY];
}

function escapeRegex(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function matchProductByText(text) {
  const lower = (text || "").toLowerCase();
  if (!lower) return null;
  let bestKey = null;
  let bestScore = 0;
  for (const prod of Object.values(PRODUCTS)) {
    let score = 0;
    for (const kw of prod.keywords || []) {
      const cleanKw = kw.trim().toLowerCase();
      if (!cleanKw) continue;
      if (new RegExp(`\\b${escapeRegex(cleanKw)}\\b`, "i").test(lower)) {
        const wordCount = cleanKw.split(/\s+/).length;
        score += cleanKw.length * (wordCount > 1 ? 3 : 1);
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestKey = prod.key;
    }
  }
  return bestKey;
}

function detectIntent(msg, text) {
  const lower = (text || "").trim().toLowerCase();
  const ref = msg.referral || null;

  if (ref?.source_id && AD_ROUTING[String(ref.source_id)]) {
    return { type: "PRODUCT", productKey: AD_ROUTING[String(ref.source_id)] };
  }
  const matchedFromAd = matchProductByText(`${ref?.headline || ""} ${ref?.body || ""}`);
  if (matchedFromAd) return { type: "PRODUCT", productKey: matchedFromAd };

  const matchedFromMsg = matchProductByText(lower);
  if (matchedFromMsg && lower.length <= 80) return { type: "PRODUCT", productKey: matchedFromMsg };

  if (/\bdk-\d{4,8}\b/i.test(lower) || /track|tracking|parcel|courier|dispatch|order status|where is my|my order|status|എവിടെ|ട്രാക്ക്|പാർസൽ|സ്റ്റാറ്റസ്|ഓർഡർ എവിടെ/.test(lower)) {
    return { type: "TRACK" };
  }
  if (/products|product list|catalog|catalogue|items|collection|shop|പ്രോഡക്റ്റ്|ലിസ്റ്റ്/.test(lower)) {
    return { type: "LIST_PRODUCTS" };
  }
  if (ref || /^(hi+|hello+|hey+|hai+|hlo|start|menu|home|info|details|offer|price|rate|namaskaram|ഹായ്|ഹലോ)\b/i.test(lower)) {
    return { type: "MAIN_MENU" };
  }
  return { type: "UNKNOWN" };
}

// ============================================================
// DATABASE HELPERS (Cloudflare D1)
// ============================================================
async function ensureSchema(env) {
  if (schemaReady) return;
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS processed_messages (msg_id TEXT PRIMARY KEY, created_at INTEGER)`).run();
  await env.DB.prepare(`CREATE TABLE IF NOT EXISTS bot_meta (k TEXT PRIMARY KEY, v TEXT)`).run();
  const migrations = [
    `ALTER TABLE orders ADD COLUMN courier TEXT`,
    `ALTER TABLE orders ADD COLUMN tracking_id TEXT`,
    `ALTER TABLE orders ADD COLUMN tracking_url TEXT`,
    `ALTER TABLE sessions ADD COLUMN needs_staff INTEGER DEFAULT 0`,
    `ALTER TABLE sessions ADD COLUMN waiting_since INTEGER DEFAULT 0`,
    `ALTER TABLE sessions ADD COLUMN sla_reminded INTEGER DEFAULT 0`,
    `ALTER TABLE sessions ADD COLUMN last_urgent_at INTEGER DEFAULT 0`,
  ];
  for (const sql of migrations) {
    try { await env.DB.prepare(sql).run(); } catch { }
  }
  schemaReady = true;
}

async function isDuplicateMessage(env, msgId) {
  if (!msgId) return false;
  await ensureSchema(env);
  const res = await env.DB.prepare(`INSERT OR IGNORE INTO processed_messages (msg_id, created_at) VALUES (?, ?)`).bind(msgId, Date.now()).run();
  return (res?.meta?.changes || 0) === 0;
}

async function getOrCreateSession(env, phone, customerName = "") {
  await ensureSchema(env);
  let row = await env.DB.prepare(`SELECT * FROM sessions WHERE phone = ?`).bind(phone).first();
  if (!row) {
    const now = Date.now();
    await env.DB.prepare(
      `INSERT INTO sessions (phone, customer_name, step, product_key, qty, last_activity, reminder_sent, needs_staff, waiting_since, sla_reminded, last_urgent_at)
       VALUES (?, ?, 'IDLE', ?, ?, ?, 0, 0, 0, 0, 0)`
    ).bind(phone, customerName, DEFAULT_PRODUCT_KEY, 1, now).run();
    row = await env.DB.prepare(`SELECT * FROM sessions WHERE phone = ?`).bind(phone).first();
  } else if (customerName && !row.customer_name) {
    await env.DB.prepare(`UPDATE sessions SET customer_name = ? WHERE phone = ?`).bind(customerName, phone).run();
    row.customer_name = customerName;
  }
  return row;
}

async function updateSession(env, phone, fields) {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const setSql = keys.map((k) => `${k} = ?`).join(", ");
  await env.DB.prepare(`UPDATE sessions SET ${setSql} WHERE phone = ?`).bind(...keys.map((k) => fields[k]), phone).run();
}

// ============================================================
// WHATSAPP INCOMING WEBHOOK HANDLER
// ============================================================
async function handleWhatsAppWebhook(payload, env) {
  for (const entry of payload?.entry || []) {
    for (const change of entry?.changes || []) {
      const value = change?.value;
      const messages = value?.messages || [];
      const contacts = value?.contacts || [];
      const profileName = contacts[0]?.profile?.name || "";

      for (const st of value?.statuses || []) {
        if (st.status === "failed") console.error("WA delivery failed:", JSON.stringify(st.errors || st));
      }

      for (const msg of messages) {
        if (await isDuplicateMessage(env, msg.id)) continue;
        const phone = msg.from;
        if (!phone) continue;

        const session = await getOrCreateSession(env, phone, profileName);
        const now = Date.now();
        const displayName = profileName || session.customer_name || "Customer";
        const topicId = await ensureTelegramTopic(env, session, profileName);

        if (msg.referral) {
          const r = msg.referral;
          await sendTelegramText(env, topicId, `📣 Came from Meta Ad\nHeadline: ${r.headline || "N/A"}\nAd ID: ${r.source_id || "N/A"}`, { silent: true });
        }

        // --- A. Interactive Buttons ---
        if (msg.type === "interactive" && msg.interactive?.type === "button_reply") {
          const btnId = msg.interactive.button_reply.id;

          if (btnId === "MAIN_MENU") {
            await sendMainMenu(env, phone);
            await updateSession(env, phone, { step: "IDLE", last_activity: now, reminder_sent: 1 });
            continue;
          }
          if (btnId === "MENU_PRODUCTS") {
            await sendProductList(env, phone);
            await updateSession(env, phone, { step: "BROWSING_PRODUCTS", last_activity: now, reminder_sent: 1 });
            await sendTelegramText(env, topicId, `🛍️ Customer opened Product List.`, { silent: true });
            continue;
          }
          if (btnId === "MENU_TRACK") {
            await handleTrackOrder(env, phone, "", topicId);
            await updateSession(env, phone, { step: "IDLE", last_activity: now, reminder_sent: 1 });
            continue;
          }
          if (btnId === "ORDER_NOW") {
            const product = getProduct(session.product_key);
            const modeUsed = await sendDeliveryAddressStep(env, phone, product);
            await updateSession(env, phone, {
              step: modeUsed === "TEXT" ? "AWAITING_TEXT_ADDRESS" : "AWAITING_ADDRESS",
              last_activity: now,
              reminder_sent: 0,
            });
            await sendTelegramText(env, topicId, `📝 Customer tapped Order Now for ${product.name} (${modeUsed}).`, { silent: true });
            continue;
          }
          if (btnId === "RESUME_ORDER") {
            const product = getProduct(session.product_key);
            if (session.step === "AWAITING_CONFIRM" && session.address_json) {
              await sendOrderReview(env, phone, session);
            } else if (session.step === "ADDRESS_SAVED" && session.address_json) {
              await sendPaymentPicker(env, phone, product);
            } else if (session.step === "AWAITING_PINCODE" && session.address_json) {
              await sendWAButtons(env, phone, "നിങ്ങളുടെ ഡെലിവറി അഡ്രസ്സ് സേവ് ചെയ്തിട്ടുണ്ട്. തുടരാൻ ശരിയായ *6-digit Pincode* മാത്രം അയയ്ക്കൂ (ഉദാ: 676306). 😊", [
                { id: "ORDER_NOW", title: "Re-enter Address" },
                { id: "ASK_SUPPORT", title: "Talk to Team" },
              ]);
            } else if (session.step === "AWAITING_UPI_SS") {
              await sendPrepaidInstructions(env, phone, null, product);
            } else {
              const modeUsed = await sendDeliveryAddressStep(env, phone, product);
              await updateSession(env, phone, { step: modeUsed === "TEXT" ? "AWAITING_TEXT_ADDRESS" : "AWAITING_ADDRESS" });
            }
            await updateSession(env, phone, { last_activity: now, reminder_sent: 0 });
            continue;
          }
          if (btnId === "ASK_SUPPORT") {
            await sendWAText(env, phone, "തീർച്ചയായും! നിങ്ങളുടെ ചോദ്യം ഇവിടെ ടൈപ്പ് ചെയ്യൂ — ഞങ്ങളുടെ ടീം ഉടൻ മറുപടി നൽകും. 😊");
            await updateSession(env, phone, {
              step: "SUPPORT", last_activity: now, reminder_sent: 1,
              needs_staff: 1, waiting_since: now, sla_reminded: 0, last_urgent_at: 0,
            });
            await sendTelegramText(env, topicId, `🙋 PRIORITY: Customer requested Team Support.`, {
              silent: false,
              replyMarkup: { inline_keyboard: [[{ text: "🔄 Hand Back to Bot", callback_data: `RESET:${phone}` }]] },
            });
            await sendUrgentAlert(env, topicId, `🙋 *SUPPORT REQUESTED*\n👤 ${displayName} (+${phone})\nCustomer tapped "Talk to Team". Waiting for their question/reply.`);
            continue;
          }
          if (btnId === "PAY_PREPAID" || btnId === "PAY_COD") {
            const product = getProduct(session.product_key);
            const isPrepaid = btnId === "PAY_PREPAID";
            const paymentMode = isPrepaid ? "PREPAID" : "COD";
            const totalPrice = isPrepaid ? product.prepaidPrice : product.codPrice;
            const updated = { ...session, payment_mode: paymentMode, total_price: totalPrice };
            await updateSession(env, phone, { payment_mode: paymentMode, total_price: totalPrice, step: "AWAITING_CONFIRM", last_activity: now, reminder_sent: 0 });
            await sendOrderReview(env, phone, updated);
            continue;
          }
          if (btnId === "CHANGE_PAYMENT") {
            await sendPaymentPicker(env, phone, getProduct(session.product_key));
            await updateSession(env, phone, { step: "ADDRESS_SAVED", last_activity: now, reminder_sent: 0 });
            continue;
          }
          if (btnId === "CONFIRM_ORDER") {
            await confirmOrder(env, phone, session, topicId);
            continue;
          }
        }

        // --- B. Interactive List Selection ---
        if (msg.type === "interactive" && msg.interactive?.type === "list_reply") {
          const listId = msg.interactive.list_reply.id;
          if (listId.startsWith("PROD_")) {
            const product = getProduct(listId.slice(5));
            await sendProductOffer(env, phone, product);
            await updateSession(env, phone, { product_key: product.key, qty: product.qty, step: "OFFER_SENT", last_activity: now, reminder_sent: 0 });
            await sendTelegramText(env, topicId, `🛍️ Customer selected: ${product.name}`, { silent: true });
            continue;
          }
          if (listId === "MORE_PRODUCTS") {
            await sendWAButtons(env, phone, `🌐 ഞങ്ങളുടെ എല്ലാ പുതിയ പ്രോഡക്റ്റുകളും അപ്‌ഡേറ്റുകളും കാണാൻ വെബ്‌സൈറ്റ് സന്ദർശിക്കൂ:\n${WEBSITE_URL}\n\nമറ്റേതെങ്കിലും പ്രത്യേക പ്രോഡക്റ്റിനെക്കുറിച്ച് അറിയണമെങ്കിൽ ടീമിനോട് ചോദിക്കാം! 😊`, [
              { id: "MENU_PRODUCTS", title: "View Products" },
              { id: "ASK_SUPPORT", title: "Talk to Team" },
              { id: "MAIN_MENU", title: "Main Menu" },
            ]);
            await updateSession(env, phone, { step: "IDLE", last_activity: now, reminder_sent: 1 });
            continue;
          }
        }

        // --- C. WhatsApp Flow Form Submission ---
        if (msg.type === "interactive" && msg.interactive?.type === "nfm_reply") {
          let addr = {};
          try { addr = JSON.parse(msg.interactive.nfm_reply.response_json || "{}"); } catch { }
          delete addr.flow_token;
          addr.raw_address = "(WhatsApp Flow Form)";
          addr.parse_source = "Flow";
          if (addr.pincode && /^[1-9]\d{5}$/.test(String(addr.pincode).trim())) {
            const pinResult = await lookupIndianPincode(String(addr.pincode).trim());
            if (pinResult.status === "VALID") {
              enrichAddressWithPincode(addr, pinResult);
              addr.pincode_verified = true;
            }
          }
          const product = getProduct(session.product_key);
          await updateSession(env, phone, {
            customer_name: addr.name || profileName || session.customer_name || "",
            address_json: JSON.stringify(addr),
            step: "ADDRESS_SAVED",
            last_activity: now,
            reminder_sent: 0,
          });
          await sendTelegramText(env, topicId, `📍 Address submitted (Flow${addr.pincode_verified ? " + India Post ✅" : ""}):\n${formatAddress(addr)}`, { silent: true });
          await sendPaymentPicker(env, phone, product);
          continue;
        }

        // --- D. Image Uploads ---
        if (msg.type === "image") {
          const product = getProduct(session.product_key);
          const mediaId = msg.image?.id;
          const caption = msg.image?.caption || "";
          const isUpi = session.step === "AWAITING_UPI_SS";
          const label = isUpi ? `💳 UPI Payment Screenshot (${product.name} - ₹${product.prepaidPrice})` : `📷 Photo from customer`;
          const replyMarkup = isUpi
            ? { inline_keyboard: [[{ text: "✅ Confirm UPI Paid", callback_data: `UPI_OK:${phone}` }, { text: "❌ Not Received", callback_data: `UPI_FAIL:${phone}` }]] }
            : null;

          await forwardWAMediaToTelegram(env, topicId, "image", mediaId, `${label}\n${caption}`.trim(), { silent: false, replyMarkup });

          if (isUpi) {
            await sendWAText(env, phone, "നന്ദി! നിങ്ങളുടെ പേയ്‌മെന്റ് സ്ക്രീൻഷോട്ട് ലഭിച്ചു. ✅\nഞങ്ങളുടെ ടീം ഇത് പരിശോധിച്ച ഉടൻ ഓർഡർ കൺഫേം ചെയ്ത് അറിയിക്കാം.");
            await updateSession(env, phone, { step: "PAYMENT_UNDER_REVIEW", last_activity: now, reminder_sent: 1, needs_staff: 1, waiting_since: now, sla_reminded: 0, last_urgent_at: now });
            await sendUrgentAlert(env, topicId, `💳 *UPI PAYMENT CHECK NEEDED*\n👤 ${displayName} (+${phone})\nAmount: ₹${product.prepaidPrice} (${product.name})\nOpen chat to check screenshot & tap Confirm.`);
          } else {
            await updateSession(env, phone, { last_activity: now, needs_staff: 1, waiting_since: session.needs_staff ? session.waiting_since : now, sla_reminded: session.needs_staff ? session.sla_reminded : 0, last_urgent_at: now });
            await sendUrgentAlert(env, topicId, `📷 *PHOTO FROM CUSTOMER*\n👤 ${displayName} (+${phone})\n${caption ? `Caption: "${caption.slice(0, 120)}"` : "Open chat to view photo."}`);
          }
          continue;
        }

        // --- E. Voice Notes, Audio, Video & Documents ---
        if (msg.type === "audio" || msg.type === "video" || msg.type === "document") {
          const mediaObj = msg[msg.type] || {};
          const isVoice = msg.type === "audio" && (mediaObj.voice === true || (mediaObj.mime_type || "").includes("ogg"));
          const caption =
            msg.type === "audio" ? (isVoice ? `🎙️ Voice note from ${displayName}` : `🎵 Audio file from ${displayName}`)
              : msg.type === "video" ? `🎬 Video from ${displayName}\n${mediaObj.caption || ""}`.trim()
                : `📄 Document (${mediaObj.filename || "file"}) from ${displayName}\n${mediaObj.caption || ""}`.trim();

          await forwardWAMediaToTelegram(env, topicId, isVoice ? "voice" : msg.type, mediaObj.id, caption, {
            silent: false,
            filename: mediaObj.filename,
            replyMarkup: { inline_keyboard: [[{ text: "🔄 Hand Back to Bot", callback_data: `RESET:${phone}` }]] },
          });

          await updateSession(env, phone, {
            step: session.step === "AWAITING_UPI_SS" ? session.step : "SUPPORT",
            last_activity: now, reminder_sent: 1, needs_staff: 1,
            waiting_since: session.needs_staff ? session.waiting_since : now,
            sla_reminded: session.needs_staff ? session.sla_reminded : 0,
            last_urgent_at: now,
          });
          await sendUrgentAlert(env, topicId, `${isVoice ? "🎙️ *VOICE NOTE RECEIVED*" : `📎 *${msg.type.toUpperCase()} RECEIVED*`}\n👤 ${displayName} (+${phone})\nOpen chat to listen & reply.`);
          continue;
        }

        // --- F. Text Messages (3-Layer Address Engine + Smart Router) ---
        if (msg.type === "text") {
          const text = (msg.text?.body || "").trim();
          const lower = text.toLowerCase();

          // 1) Address & Pincode Handling
          if (session.step === "AWAITING_TEXT_ADDRESS" || session.step === "AWAITING_PINCODE") {
            await sendTelegramText(env, topicId, `💬 Customer:\n${text}`, { silent: true });

            if (/^(hi|hello|hey|start|menu|cancel|restart)$/.test(lower)) {
              await sendMainMenu(env, phone);
              await updateSession(env, phone, { step: "IDLE", last_activity: now, reminder_sent: 1 });
              continue;
            }

            const product = getProduct(session.product_key);
            const fallbackName = profileName || session.customer_name || "";
            let addr = null;

            if (session.step === "AWAITING_PINCODE" && session.address_json && text.length <= 35) {
              const pinMatch = text.match(/\b([1-9]\d{5})\b/);
              if (!pinMatch) {
                await sendWAButtons(env, phone, "ദയവായി ശരിയായ *6-digit Pincode* മാത്രം അയയ്ക്കൂ (ഉദാ: 676306). 😊", [
                  { id: "ORDER_NOW", title: "Re-enter Address" },
                  { id: "ASK_SUPPORT", title: "Talk to Team" },
                ]);
                await updateSession(env, phone, { last_activity: now, reminder_sent: 0 });
                continue;
              }
              addr = safeJsonParse(session.address_json);
              addr.pincode = pinMatch[1];
              addr.raw_address = `${addr.raw_address || ""} | Pin: ${pinMatch[1]}`.trim();
            } else {
              const hasPincode = /\b[1-9]\d{5}\b/.test(text);
              const nonEmptyLines = text.split(/\r?\n/).filter((l) => l.trim()).length;
              if (text.length < 12 && !hasPincode && nonEmptyLines < 2) {
                await sendWAButtons(env, phone, "ദയവായി നിങ്ങളുടെ മുഴുവൻ ഡെലിവറി അഡ്രസ്സും (Name, Phone, House/Street, Post Office, District, State) *6-digit Pincode* ഉൾപ്പെടെ ഒറ്റ മെസ്സേജായി അയയ്ക്കൂ. 😊", [
                  { id: "ASK_SUPPORT", title: "Talk to Team" },
                  { id: "MAIN_MENU", title: "Main Menu" },
                ]);
                await updateSession(env, phone, { last_activity: now, reminder_sent: 0 });
                continue;
              }
              addr = await resolveCustomerAddress(env, text, phone, fallbackName);
            }

            const cleanAddrBody = (addr.address || "").replace(/[^a-zA-Z0-9\u0D00-\u0D7F]/g, "");
            if (cleanAddrBody.length < 4) {
              await sendWAButtons(env, phone, "ദയവായി വീട്ടുപേര് / സ്ട്രീറ്റ് ഉൾപ്പെടെയുള്ള മുഴുവൻ ഡെലിവറി അഡ്രസ്സും *6-digit Pincode*-ഉം ഒറ്റ മെസ്സേജായി അയയ്ക്കൂ. 😊", [
                { id: "ASK_SUPPORT", title: "Talk to Team" },
                { id: "MAIN_MENU", title: "Main Menu" },
              ]);
              await updateSession(env, phone, { step: "AWAITING_TEXT_ADDRESS", last_activity: now, reminder_sent: 0 });
              continue;
            }

            if (!addr.pincode || !/^[1-9]\d{5}$/.test(addr.pincode)) {
              await updateSession(env, phone, { customer_name: addr.name || fallbackName, address_json: JSON.stringify(addr), step: "AWAITING_PINCODE", last_activity: now, reminder_sent: 0 });
              await sendWAButtons(env, phone, "അഡ്രസ്സ് ലഭിച്ചു! 👍 പക്ഷേ *6-digit Pincode* കാണുന്നില്ല.\nദയവായി നിങ്ങളുടെ *6-digit Pincode* മാത്രം ഇവിടെ അയയ്ക്കൂ (ഉദാ: 676306).", [
                { id: "ORDER_NOW", title: "Re-enter Address" },
                { id: "ASK_SUPPORT", title: "Talk to Team" },
              ]);
              continue;
            }

            const pinResult = await lookupIndianPincode(addr.pincode);
            if (pinResult.status === "INVALID") {
              const badPin = addr.pincode;
              addr.pincode = "";
              await updateSession(env, phone, { customer_name: addr.name || fallbackName, address_json: JSON.stringify(addr), step: "AWAITING_PINCODE", last_activity: now, reminder_sent: 0 });
              await sendWAButtons(env, phone, `⚠️ നിങ്ങൾ നൽകിയ Pincode (*${badPin}*) ശരിയായ ഇന്ത്യൻ പിൻകോഡ് അല്ലെന്ന് കാണുന്നു.\nദയവായി ശരിയായ *6-digit Pincode* മാത്രം ഒരിക്കൽ കൂടി അയയ്ക്കൂ. 😊`, [
                { id: "ORDER_NOW", title: "Re-enter Address" },
                { id: "ASK_SUPPORT", title: "Talk to Team" },
              ]);
              continue;
            }

            if (pinResult.status === "VALID") {
              enrichAddressWithPincode(addr, pinResult);
              addr.pincode_verified = true;
            } else {
              addr.pincode_verified = false;
            }

            await updateSession(env, phone, {
              customer_name: addr.name || fallbackName,
              address_json: JSON.stringify(addr),
              step: "ADDRESS_SAVED",
              last_activity: now,
              reminder_sent: 0,
            });
            const badge = `${addr.parse_source || "Regex"} + ${addr.pincode_verified ? "India Post ✅" : "Pincode API timeout ⚠️"}`;
            await sendTelegramText(env, topicId, `📍 Address verified (${badge}):\n${formatAddress(addr)}`, { silent: true });
            await sendPaymentPicker(env, phone, product);
            continue;
          }

          // 2) Active SUPPORT Mode (30-min auto-expiry)
          const supportExpired = session.step === "SUPPORT" && now - (session.last_activity || 0) > 30 * 60 * 1000;
          if (session.step === "SUPPORT" && !supportExpired && lower !== "menu") {
            await sendTelegramText(env, topicId, `💬 Customer:\n${text}`, { silent: false });
            const shouldPingUrgent = !session.last_urgent_at || now - session.last_urgent_at > 2 * 60 * 1000;
            await updateSession(env, phone, {
              last_activity: now, needs_staff: 1,
              waiting_since: session.needs_staff ? session.waiting_since : now,
              sla_reminded: session.needs_staff ? session.sla_reminded : 0,
              last_urgent_at: shouldPingUrgent ? now : session.last_urgent_at,
            });
            if (shouldPingUrgent) {
              await sendUrgentAlert(env, topicId, `💬 *CUSTOMER QUESTION*\n👤 ${displayName} (+${phone})\n"${text.slice(0, 220)}"`);
            }
            continue;
          }

          // 3) Multi-Intent Routing
          const intent = detectIntent(msg, text);
          await sendTelegramText(env, topicId, `💬 Customer:\n${text}`, { silent: intent.type !== "UNKNOWN" });

          if (intent.type === "PRODUCT") {
            const product = getProduct(intent.productKey);
            await sendProductOffer(env, phone, product);
            await updateSession(env, phone, { product_key: product.key, qty: product.qty, step: "OFFER_SENT", last_activity: now, reminder_sent: 0 });
            continue;
          }
          if (intent.type === "TRACK") {
            await handleTrackOrder(env, phone, text, topicId);
            await updateSession(env, phone, { step: "IDLE", last_activity: now, reminder_sent: 1 });
            continue;
          }
          if (intent.type === "LIST_PRODUCTS") {
            await sendProductList(env, phone);
            await updateSession(env, phone, { step: "BROWSING_PRODUCTS", last_activity: now, reminder_sent: 1 });
            continue;
          }
          if (intent.type === "MAIN_MENU" || session.step === "IDLE" || session.step === "PAYMENT_UNDER_REVIEW" || supportExpired) {
            await sendMainMenu(env, phone);
            await updateSession(env, phone, { step: "IDLE", last_activity: now, reminder_sent: 1 });
            continue;
          }

          // 4) Unrecognised question mid-funnel -> Alert team
          if (intent.type === "UNKNOWN" && text.length >= 3) {
            const shouldPingUrgent = !session.last_urgent_at || now - session.last_urgent_at > 2 * 60 * 1000;
            await updateSession(env, phone, {
              last_activity: now, needs_staff: 1,
              waiting_since: session.needs_staff ? session.waiting_since : now,
              sla_reminded: session.needs_staff ? session.sla_reminded : 0,
              last_urgent_at: shouldPingUrgent ? now : session.last_urgent_at,
            });
            if (shouldPingUrgent) {
              await sendUrgentAlert(env, topicId, `❓ *CUSTOMER MESSAGE (NEEDS REPLY)*\n👤 ${displayName} (+${phone})\n"${text.slice(0, 220)}"`);
            }
            continue;
          }
          await updateSession(env, phone, { last_activity: now });
          continue;
        }

        await sendTelegramText(env, topicId, `📎 Customer sent a ${msg.type} message.`, { silent: true });
        await updateSession(env, phone, { last_activity: now });
      }
    }
  }
}

// ============================================================
// 3-LAYER ADDRESS ENGINE: GEMINI AI + REGEX + INDIA POST
// ============================================================
async function resolveCustomerAddress(env, rawText, waPhone, fallbackName = "") {
  const regexAddr = parseTextAddress(rawText, waPhone, fallbackName);
  let finalAddr = { ...regexAddr, parse_source: "Regex" };

  if (env.GEMINI_API_KEY) {
    const aiAddr = await parseAddressWithAI(env, rawText);
    if (aiAddr) {
      finalAddr = {
        name: cleanField(aiAddr.name) || regexAddr.name || fallbackName || "",
        phone: normalizeIndianPhone(aiAddr.phone) || regexAddr.phone || "",
        address: cleanField(aiAddr.address) || regexAddr.address || "",
        post_office: cleanField(aiAddr.post_office) || regexAddr.post_office || "",
        pincode: extractPincode(aiAddr.pincode) || regexAddr.pincode || "",
        district: cleanField(aiAddr.district) || regexAddr.district || "",
        state: cleanField(aiAddr.state) || regexAddr.state || "",
        parse_source: "Gemini AI",
      };
    }
  }
  finalAddr.name = finalAddr.name || fallbackName || "";
  finalAddr.phone = normalizeIndianPhone(finalAddr.phone) || String(waPhone).replace(/^91(?=\d{10}$)/, "");
  finalAddr.raw_address = rawText;
  return finalAddr;
}

async function parseAddressWithAI(env, rawText) {
  const model = (env.GEMINI_MODEL || DEFAULT_GEMINI_MODEL).trim();
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);

  try {
    const res = await fetch(endpoint, {
      method: "POST",
      signal: controller.signal,
      headers: { "Content-Type": "application/json", "x-goog-api-key": env.GEMINI_API_KEY },
      body: JSON.stringify({
        system_instruction: {
          parts: [{
            text: [
              "Extract Indian courier shipping addresses from WhatsApp messages into strict JSON.",
              "1. Transliterate Malayalam/Manglish cleanly into English Title Case.",
              "2. Fix spelling mistakes in Indian cities, districts, post offices, and states.",
              "3. 'address' must contain ONLY house name/number, street, locality, landmark (do not repeat name/phone/pincode/district/state).",
              "4. 'phone' must be a 10-digit Indian mobile number (digits only, no +91) or empty string.",
              "5. 'pincode' must be a 6-digit Indian PIN code or empty string. Never invent missing data.",
            ].join("\n"),
          }],
        },
        contents: [{ role: "user", parts: [{ text: `Customer address message:\n${rawText}` }] }],
        generationConfig: {
          responseMimeType: "application/json",
          responseSchema: {
            type: "OBJECT",
            properties: {
              name: { type: "STRING" },
              phone: { type: "STRING" },
              address: { type: "STRING" },
              post_office: { type: "STRING" },
              pincode: { type: "STRING" },
              district: { type: "STRING" },
              state: { type: "STRING" },
            },
            required: ["name", "phone", "address", "post_office", "pincode", "district", "state"],
          },
        },
      }),
    });
    if (!res.ok) {
      console.error("Gemini address parse error:", res.status, await res.text());
      return null;
    }
    const data = await res.json();
    const rawJson = (data?.candidates?.[0]?.content?.parts?.[0]?.text || "")
      .trim().replace(/^```json\s*/i, "").replace(/^```\s*/i, "").replace(/```\s*$/, "");
    const parsed = JSON.parse(rawJson);
    return parsed && typeof parsed === "object" ? parsed : null;
  } catch (err) {
    console.error("Gemini address parse failed:", err?.message || err);
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function lookupIndianPincode(pincode) {
  if (!/^[1-9]\d{5}$/.test(pincode)) return { status: "INVALID" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 2500);
  try {
    const res = await fetch(`https://api.postalpincode.in/pincode/${pincode}`, {
      signal: controller.signal,
      headers: { Accept: "application/json" },
    });
    if (!res.ok) return { status: "UNAVAILABLE" };
    const data = await res.json();
    const entry = Array.isArray(data) ? data[0] : null;
    if (!entry) return { status: "UNAVAILABLE" };
    if (entry.Status === "Success" && Array.isArray(entry.PostOffice) && entry.PostOffice.length) {
      const first = entry.PostOffice[0];
      return {
        status: "VALID",
        district: first.District || "",
        state: first.State || "",
        postOffices: entry.PostOffice.map((o) => o.Name).filter(Boolean),
      };
    }
    if (entry.Status === "Error" || entry.Status === "404") return { status: "INVALID" };
    return { status: "UNAVAILABLE" };
  } catch (err) {
    console.warn("India Post Pincode API unavailable:", err?.message || err);
    return { status: "UNAVAILABLE" };
  } finally {
    clearTimeout(timer);
  }
}

function enrichAddressWithPincode(addr, pinResult) {
  if (!pinResult || pinResult.status !== "VALID") return addr;
  if (pinResult.district) addr.district = pinResult.district;
  if (pinResult.state) addr.state = pinResult.state;
  const offices = pinResult.postOffices || [];
  if (!offices.length) return addr;

  const rawPo = (addr.post_office || "").replace(/\b(?:post\s*office|p\.?\s*o\.?|post)\b/gi, "").trim().toLowerCase();
  if (rawPo) {
    const matched = offices.find((o) => {
      const ol = o.toLowerCase();
      return ol === rawPo || ol.includes(rawPo) || rawPo.includes(ol);
    });
    if (matched) addr.post_office = matched;
  } else if (offices.length === 1) {
    addr.post_office = offices[0];
  } else {
    const haystack = `${addr.address || ""} ${addr.raw_address || ""}`.toLowerCase();
    const matched = offices.find((o) => o.length >= 4 && haystack.includes(o.toLowerCase()));
    if (matched) addr.post_office = matched;
  }
  return addr;
}

function cleanField(val) {
  return typeof val === "string" ? val.replace(/\s+/g, " ").trim() : "";
}

function extractPincode(val) {
  const m = String(val || "").match(/\b([1-9]\d{5})\b/);
  return m ? m[1] : "";
}

function normalizeIndianPhone(val) {
  const digits = String(val || "").replace(/\D/g, "");
  if (digits.length === 10 && /^[6-9]/.test(digits)) return digits;
  if (digits.length === 12 && digits.startsWith("91") && /^[6-9]/.test(digits.slice(2))) return digits.slice(2);
  if (digits.length === 11 && digits.startsWith("0") && /^[6-9]/.test(digits.slice(1))) return digits.slice(1);
  return "";
}

// ============================================================
// MENU, PRODUCT LIST & ORDER TRACKING
// ============================================================
async function sendMainMenu(env, phone) {
  const body = [
    `ഹായ്! *Dokii*-ലേക്ക് സ്വാഗതം ✨`,
    ``,
    `താഴെ കാണുന്നതിൽ നിങ്ങൾക്ക് വേണ്ടത് തിരഞ്ഞെടുക്കൂ:`,
    `🛍️ *View Products* — പ്രോഡക്റ്റുകൾ കാണാനും ഓർഡർ ചെയ്യാനും`,
    `📦 *Track My Order* — നിങ്ങളുടെ ഓർഡർ / പാർസൽ സ്റ്റാറ്റസ് അറിയാൻ`,
    `💬 *Talk to Team* — ഞങ്ങളുടെ ടീമിനോട് നേരിട്ട് സംസാരിക്കാൻ`,
  ].join("\n");
  await sendWAButtons(env, phone, body, [
    { id: "MENU_PRODUCTS", title: "View Products" },
    { id: "MENU_TRACK", title: "Track My Order" },
    { id: "ASK_SUPPORT", title: "Talk to Team" },
  ]);
}

async function sendProductList(env, phone) {
  const productRows = Object.values(PRODUCTS).map((p) => ({
    id: `PROD_${p.key}`,
    title: p.name.slice(0, 24),
    description: p.listDescription.slice(0, 72),
  }));
  await callWhatsAppAPI(env, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "interactive",
    interactive: {
      type: "list",
      header: { type: "text", text: "Dokii Products" },
      body: { text: "താഴെ കാണുന്ന ബട്ടൺ അമർത്തി നിങ്ങൾക്ക് വേണ്ട പ്രോഡക്റ്റ് തിരഞ്ഞെടുക്കൂ 👇" },
      footer: { text: "dokii.in • Honestly Picky" },
      action: {
        button: "Choose Product",
        sections: [
          { title: "Available Products", rows: productRows },
          { title: "Explore More", rows: [{ id: "MORE_PRODUCTS", title: "Visit dokii.in", description: "Explore upcoming items & website updates" }] },
        ],
      },
    },
  });
}

async function handleTrackOrder(env, phone, rawText, topicId) {
  await ensureSchema(env);
  const codeMatch = (rawText || "").match(/\b(DK-\d{4,8})\b/i);
  let orders = [];
  if (codeMatch) {
    const row = await env.DB.prepare(`SELECT * FROM orders WHERE UPPER(order_code) = ? AND phone = ? LIMIT 1`).bind(codeMatch[1].toUpperCase(), phone).first();
    if (row) orders = [row];
  } else {
    const res = await env.DB.prepare(`SELECT * FROM orders WHERE phone = ? ORDER BY created_at DESC LIMIT 3`).bind(phone).all();
    orders = res?.results || [];
  }

  if (!orders.length) {
    await sendTelegramText(env, topicId, `📦 Customer checked order tracking (no orders found).`, { silent: true });
    await sendWAButtons(env, phone, `📦 ഈ വാട്‌സ്ആപ്പ് നമ്പറിൽ നിലവിൽ ഓർഡറുകളൊന്നും കാണുന്നില്ല.\n\nമറ്റൊരു ഫോൺ നമ്പറിലാണ് നിങ്ങൾ ഓർഡർ ചെയ്തതെങ്കിൽ, *Talk to Team* അമർത്തി ആ നമ്പറോ Order ID-യോ അയയ്ക്കൂ. 😊`, [
      { id: "MENU_PRODUCTS", title: "View Products" },
      { id: "ASK_SUPPORT", title: "Talk to Team" },
      { id: "MAIN_MENU", title: "Main Menu" },
    ]);
    return;
  }

  const lines = [`📦 *നിങ്ങളുടെ ഓർഡർ വിവരങ്ങൾ:*`, ``];
  for (const o of orders) {
    const dateStr = new Date(o.created_at).toLocaleDateString("en-IN", { timeZone: "Asia/Kolkata", day: "2-digit", month: "short" });
    lines.push(`🆔 *${o.order_code}* (${dateStr})`);
    lines.push(`• Product: ${o.product} × ${o.qty}`);
    lines.push(`• Payment: ${o.payment_mode} — ₹${o.total_price}`);
    lines.push(`• Status: *${formatStatusLabel(o.status)}*`);
    if (o.courier || o.tracking_id) lines.push(`• Courier: ${o.courier || "-"} | Tracking: \`${o.tracking_id || "-"}\``);
    if (o.tracking_url) lines.push(`• Track Link: ${o.tracking_url}`);
    lines.push(``);
  }
  lines.push(`കൂടുതൽ വിവരങ്ങൾക്കോ അഡ്രസ്സ് മാറ്റാനോ *Talk to Team* അമർത്തൂ.`);
  await sendTelegramText(env, topicId, `📦 Customer viewed tracking for: ${orders.map((o) => o.order_code).join(", ")}`, { silent: true });
  await sendWAButtons(env, phone, lines.join("\n").trim(), [
    { id: "ASK_SUPPORT", title: "Talk to Team" },
    { id: "MENU_PRODUCTS", title: "View Products" },
    { id: "MAIN_MENU", title: "Main Menu" },
  ]);
}

function formatStatusLabel(status) {
  const s = (status || "").toLowerCase();
  if (s.includes("pending upi")) return "UPI വെരിഫിക്കേഷൻ നടക്കുന്നു ⏳";
  if (s.includes("prepaid confirmed") || s.includes("cod confirmed") || s === "confirmed") return "ഓർഡർ കൺഫേം ആയി — പാക്ക് ചെയ്യുന്നു ✅";
  if (s.includes("packed")) return "പാക്ക് ചെയ്തു — ഉടൻ ഡിസ്പാച്ച് ചെയ്യും 📦";
  if (s.includes("dispatch") || s.includes("shipped")) return "ഡിസ്പാച്ച് ചെയ്തു 🚚";
  if (s.includes("deliver")) return "ഡെലിവറി പൂർത്തിയായി 🎉";
  if (s.includes("cancel")) return "ക്യാൻസൽ ചെയ്തു ❌";
  return status || "Processing";
}

// ============================================================
// FUNNEL MESSAGE BUILDERS
// ============================================================
async function sendProductOffer(env, phone, product) {
  const unit = product.unitLabel || "Set";
  const offerCaption = [
    `✨ *${product.name} – Special Launch Offer* 🔥`,
    ``,
    `🏷️ MRP: ~₹${product.mrp}~ *(Save ₹${product.mrp - product.prepaidPrice}!)*`,
    ``,
    `💳 *PREPAID OFFER (UPI / QR):*`,
    `📦 ${product.qty} ${unit} – *₹${product.prepaidPrice}*`,
    `🚚 *COMPLETELY FREE DELIVERY!* ❤️`,
    ``,
    `💵 *CASH ON DELIVERY (COD):*`,
    `📦 ${product.qty} ${unit} – ₹${product.prepaidPrice} + ₹${product.codCharge} Delivery = *₹${product.codPrice}*`,
    ``,
    `👇 ഓർഡർ ചെയ്യാൻ താഴെയുള്ള ബട്ടണിൽ ക്ലിക്ക് ചെയ്യൂ!`,
  ].join("\n");

  const imgUrl = product.imageUrl || env.PRODUCT_IMAGE_URL;
  if (imgUrl) await sendWAImage(env, phone, imgUrl, offerCaption);
  else await sendWAText(env, phone, offerCaption);

  if (product.audioUrl) {
    await sendWAAudio(env, phone, `${WORKER_BASE_URL}/audio?src=${encodeURIComponent(product.audioUrl)}`);
  } else if (product.key === DEFAULT_PRODUCT_KEY && env.VOICE_NOTE_URL) {
    await sendWAAudio(env, phone, `${WORKER_BASE_URL}/audio`);
  }

  await sendWAButtons(env, phone, `${product.qty} ${unit} ഓർഡർ ചെയ്യണോ അതോ എന്തെങ്കിലും സംശയം ചോദിക്കണോ?`, [
    { id: "ORDER_NOW", title: `Order Now (${product.qty} ${unit})` },
    { id: "ASK_SUPPORT", title: "Ask a Question" },
    { id: "MAIN_MENU", title: "Main Menu" },
  ]);
}

async function sendDeliveryAddressStep(env, phone, product) {
  const flowMode = (env.FLOW_MODE || "text").trim().toLowerCase();
  if (flowMode === "text" || !env.FLOW_ID) {
    await sendTextAddressPrompt(env, phone);
    return "TEXT";
  }
  const res = await callWhatsAppAPI(env, {
    messaging_product: "whatsapp",
    recipient_type: "individual",
    to: phone,
    type: "interactive",
    interactive: {
      type: "flow",
      header: { type: "text", text: "Delivery Details" },
      body: { text: "ഡെലിവറി അഡ്രസ്സ് നൽകാൻ താഴെയുള്ള ബട്ടൺ അമർത്തൂ (Post Office ഉൾപ്പെടെ)." },
      footer: { text: `Dokii • ${product.name}` },
      action: {
        name: "flow",
        parameters: {
          flow_message_version: "3",
          flow_token: `${phone}:${Date.now()}`,
          flow_id: env.FLOW_ID,
          flow_cta: "Enter Address",
          mode: flowMode,
          flow_action: "navigate",
          flow_action_payload: { screen: "DELIVERY_DETAILS" },
        },
      },
    },
  });
  if (res.ok) return "FLOW";
  await sendTextAddressPrompt(env, phone);
  return "TEXT";
}

async function sendTextAddressPrompt(env, phone) {
  return sendWAText(env, phone, [
    `📝 *Delivery Details അയയ്ക്കൂ*`,
    ``,
    `ഓർഡർ പൂർത്തിയാക്കാൻ താഴെയുള്ള വിവരങ്ങൾ *ഒറ്റ മെസ്സേജായി* അയയ്ക്കൂ:`,
    ``,
    `Name:`,
    `Phone:`,
    `Address:`,
    `Post Office:`,
    `Pincode:`,
    `District:`,
    `State:`,
    ``,
    `_(മലയാളത്തിലോ ഇംഗ്ലീഷിലോ സാധാരണ മെസ്സേജായി അയച്ചാലും മതി — 6-digit Pincode ഉൾപ്പെടുത്താൻ മറക്കരുത്.)_`,
  ].join("\n"));
}

async function sendPaymentPicker(env, phone, product) {
  const text = [
    `✅ അഡ്രസ്സ് വെരിഫൈ ചെയ്തു!`,
    ``,
    `ഇനി നിങ്ങൾക്ക് വേണ്ട പേയ്‌മെന്റ് രീതി തിരഞ്ഞെടുക്കൂ:`,
    `💳 *Prepaid (UPI):* *₹${product.prepaidPrice}* *(Free Delivery)*`,
    `💵 *COD:* *₹${product.codPrice}* *(₹${product.prepaidPrice} + ₹${product.codCharge} Delivery)*`,
  ].join("\n");
  await sendWAButtons(env, phone, text, [
    { id: "PAY_PREPAID", title: `Prepaid ₹${product.prepaidPrice} (Free)` },
    { id: "PAY_COD", title: `COD ₹${product.codPrice} (+₹${product.codCharge})` },
  ]);
}

async function sendOrderReview(env, phone, session) {
  const product = getProduct(session.product_key);
  const unit = product.unitLabel || "Set";
  const addr = safeJsonParse(session.address_json);
  const modeLabel = session.payment_mode === "PREPAID" ? `Prepaid (UPI) — Free Delivery` : `Cash on Delivery (COD)`;
  const body = [
    `📋 *Order Summary — ദയവായി പരിശോധിക്കൂ*`,
    ``,
    `📦 Product: *${product.name} (${product.qty} ${unit})*`,
    `💳 Payment: *${modeLabel}*`,
    `💰 Total: *₹${session.total_price}*`,
    ``,
    `📍 *Delivery Address:*`,
    formatAddress(addr),
  ].join("\n");
  await sendWAButtons(env, phone, body, [
    { id: "CONFIRM_ORDER", title: "Confirm Order" },
    { id: "CHANGE_PAYMENT", title: "Change Payment" },
    { id: "ORDER_NOW", title: "Change Address" },
  ]);
}

async function confirmOrder(env, phone, session, topicId) {
  if (!session.address_json) return;
  const lock = await env.DB.prepare(`UPDATE sessions SET step = 'CONFIRMING' WHERE phone = ? AND step = 'AWAITING_CONFIRM'`).bind(phone).run();
  if ((lock?.meta?.changes || 0) === 0) return;

  const product = getProduct(session.product_key);
  const unit = product.unitLabel || "Set";
  const addr = safeJsonParse(session.address_json);
  const orderCode = `DK-${String(Date.now()).slice(-6)}`;
  const isPrepaid = session.payment_mode === "PREPAID";
  const status = isPrepaid ? "Pending UPI Payment" : "COD Confirmed";
  const now = Date.now();

  await env.DB.prepare(
    `INSERT INTO orders (order_code, phone, product, qty, payment_mode, total_price, status, address_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).bind(orderCode, phone, product.name, product.qty, session.payment_mode, session.total_price, status, session.address_json, now).run();

  const istDate = new Date(now).toLocaleString("en-IN", { timeZone: "Asia/Kolkata", dateStyle: "medium", timeStyle: "short" });
  const paymentStatus = isPrepaid ? "Pending UPI" : "COD";
  const orderStatus = isPrepaid ? "New" : "Confirmed";
  try {
    await appendOrderToSheet(env, [
      orderCode,
      istDate,
      product.name,
      product.qty,
      session.payment_mode,
      session.total_price,
      paymentStatus,
      orderStatus,
      addr.name || session.customer_name || "",
      `'${addr.phone || phone}`,
      addr.address || "",
      addr.post_office || "",
      `'${addr.pincode || ""}`,
      addr.district || "",
      addr.state || "",
      addr.raw_address || "",
    ]);
  } catch (err) {
    console.error("Sheets append failed:", err);
    await sendTelegramText(env, topicId, `⚠️ Google Sheets write failed for ${orderCode}: ${err.message}`, { silent: false });
    await sendUrgentAlert(env, topicId, `⚠️ *GOOGLE SHEETS WRITE ERROR*\nOrder ${orderCode} saved in D1 but failed to write to Sheets.`);
  }

  const pinNote = addr.pincode_verified ? "✅ Pincode Verified" : "⚠️ Verify Pincode";
  await sendTelegramText(env, topicId, [
    `🛒 *NEW ORDER: ${orderCode}*`,
    `📦 ${product.name} × ${product.qty}`,
    `💳 ${session.payment_mode} — ₹${session.total_price}`,
    `📌 Status: ${status} (${pinNote})`,
    ``,
    formatAddress(addr),
  ].join("\n"), { silent: true });

  if (isPrepaid) {
    await sendPrepaidInstructions(env, phone, orderCode, product);
    await updateSession(env, phone, { step: "AWAITING_UPI_SS", last_activity: now, reminder_sent: 0 });
  } else {
    await sendWAText(env, phone, [
      `🎉 *ഓർഡർ കൺഫേം ചെയ്തു!*`,
      `🆔 Order ID: *${orderCode}*`,
      `📦 ${product.name} (${product.qty} ${unit})`,
      `💵 Cash on Delivery: *₹${session.total_price}*`,
      ``,
      `ഞങ്ങളുടെ ടീം ഉടൻ പാക്ക് ചെയ്ത് ഡിസ്പാച്ച് വിവരങ്ങൾ അറിയിക്കും. Dokii തിരഞ്ഞെടുത്തതിന് നന്ദി! ❤️`,
    ].join("\n"));
    await updateSession(env, phone, { step: "IDLE", last_activity: now, reminder_sent: 1 });
  }
}

async function sendPrepaidInstructions(env, phone, orderCode, product) {
  const header = orderCode ? `🆔 Order ID: *${orderCode}*\n` : "";
  const upiLine = env.UPI_ID ? `UPI ID: \`${env.UPI_ID}\`\n` : "";
  const msg = `${header}💳 *Prepaid പേയ്‌മെന്റ് — ₹${product.prepaidPrice} (Free Delivery)*\n\n${upiLine}താഴെ കാണുന്ന QR കോഡ്/UPI വഴി *₹${product.prepaidPrice}* അയച്ച ശേഷം, *പേയ്‌മെന്റ് സ്ക്രീൻഷോട്ട് ഇവിടെ അയയ്ക്കൂ*.\nവെരിഫിക്കേഷൻ കഴിഞ്ഞാൽ ഉടൻ ഓർഡർ കൺഫേം ചെയ്ത് അറിയിക്കാം! 🙏`;
  if (env.UPI_QR_IMAGE_URL) await sendWAImage(env, phone, env.UPI_QR_IMAGE_URL, msg);
  else await sendWAText(env, phone, msg);
}

// ============================================================
// REGEX FALLBACK PARSER
// ============================================================
function parseTextAddress(rawText, waPhone, fallbackName = "") {
  const addr = { name: "", phone: "", address: "", post_office: "", pincode: "", district: "", state: "" };
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  let foundLabel = false;
  let lastKey = "";
  const rules = [
    { key: "name", re: /^(?:full\s*name|name|പേര്)\s*[:\-]\s*(.+)$/i },
    { key: "phone", re: /^(?:phone|mobile|ph|contact|number|ഫോൺ|മൊബൈൽ)\s*[:\-]\s*(.+)$/i },
    { key: "address", re: /^(?:address|house|street|addr|വിലാസം)\s*[:\-]\s*(.+)$/i },
    { key: "post_office", re: /^(?:post\s*office|post|p\.?\s*o\.?|പോസ്റ്റ്\s*ഓഫീസ്)\s*[:\-]\s*(.+)$/i },
    { key: "pincode", re: /^(?:pin\s*code|pin|postal|പിൻ\s*കോഡ്)\s*[:\-]\s*(.+)$/i },
    { key: "district", re: /^(?:district|dist|city|ജില്ല)\s*[:\-]\s*(.+)$/i },
    { key: "state", re: /^(?:state|സംസ്ഥാനം)\s*[:\-]\s*(.+)$/i },
  ];

  for (const line of lines) {
    let matched = false;
    for (const rule of rules) {
      const m = line.match(rule.re);
      if (m) {
        foundLabel = true;
        lastKey = rule.key;
        addr[rule.key] = addr[rule.key] ? `${addr[rule.key]}, ${m[1].trim()}` : m[1].trim();
        matched = true;
        break;
      }
    }
    if (!matched && foundLabel && lastKey === "address") {
      addr.address = addr.address ? `${addr.address}, ${line}` : line;
    }
  }

  addr.pincode = extractPincode(addr.pincode || rawText);
  if (!addr.phone) {
    const phMatch = rawText.match(/(?<!\d)(?:\+?91[\s-]?)?([6-9]\d{4}[\s-]?\d{5})(?!\d)/);
    if (phMatch) addr.phone = phMatch[1].replace(/\D/g, "");
  } else {
    addr.phone = normalizeIndianPhone(addr.phone) || addr.phone.replace(/\D/g, "");
  }

  if (!foundLabel) {
    const otherLines = lines.filter((l) => {
      const c = l.replace(/[\s\-+]/g, "");
      return !/^[1-9]\d{5}$/.test(c) && !/^(?:91)?[6-9]\d{9}$/.test(c);
    });
    if (otherLines.length >= 4) {
      addr.name = otherLines[0];
      addr.state = otherLines[otherLines.length - 1];
      addr.district = otherLines[otherLines.length - 2];
      addr.post_office = otherLines[otherLines.length - 3];
      addr.address = otherLines.slice(1, otherLines.length - 3).join(", ");
    } else if (otherLines.length === 3) {
      addr.name = otherLines[0];
      addr.address = otherLines[1];
      addr.district = otherLines[2];
    } else if (otherLines.length === 2) {
      addr.name = otherLines[0];
      addr.address = otherLines[1];
    } else {
      addr.address = lines.join(", ");
    }
  }

  if (!addr.state) {
    const lowerRaw = rawText.toLowerCase();
    const matchedState = INDIAN_STATES.find((s) => lowerRaw.includes(s.toLowerCase()));
    if (matchedState) addr.state = matchedState;
  }
  addr.name = addr.name || fallbackName || "";
  addr.phone = addr.phone || String(waPhone).replace(/^91(?=\d{10}$)/, "");
  return addr;
}

// ============================================================
// CRON JOBS: 15-MIN ABANDONED CART + 10-MIN STAFF SLA
// ============================================================
async function sendAbandonedReminders(env) {
  await ensureSchema(env);
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `SELECT * FROM sessions
     WHERE step IN ('OFFER_SENT', 'AWAITING_ADDRESS', 'AWAITING_TEXT_ADDRESS', 'AWAITING_PINCODE', 'ADDRESS_SAVED', 'AWAITING_CONFIRM', 'AWAITING_UPI_SS')
       AND reminder_sent = 0 AND last_activity <= ? AND last_activity >= ? LIMIT 25`
  ).bind(now - 15 * 60 * 1000, now - 23 * 60 * 60 * 1000).all();

  for (const s of results || []) {
    const product = getProduct(s.product_key);
    const reminderText =
      s.step === "AWAITING_UPI_SS"
        ? `ഹായ്! നിങ്ങളുടെ *${product.name}* (₹${product.prepaidPrice} Free Delivery) ഓർഡർ പൂർത്തിയാക്കാൻ പേയ്‌മെന്റ് സ്ക്രീൻഷോട്ട് ഇവിടെ അയയ്ക്കൂ. സംശയമുണ്ടെങ്കിൽ ചോദിക്കൂ! 😊`
        : `ഹായ്! നിങ്ങളുടെ *${product.name}* (Prepaid ₹${product.prepaidPrice} / COD ₹${product.codPrice}) ഓർഡർ പാതിവഴിയിലാണ്. തുടരാൻ താഴെയുള്ള ബട്ടണിൽ ക്ലിക്ക് ചെയ്യൂ! 👇`;
    await sendWAButtons(env, s.phone, reminderText, [
      { id: "RESUME_ORDER", title: "തുടരുക (Continue)" },
      { id: "ASK_SUPPORT", title: "Talk to Team" },
    ]);
    await updateSession(env, s.phone, { reminder_sent: 1 });
  }
}

async function sendStaffSlaReminders(env) {
  await ensureSchema(env);
  const now = Date.now();
  const { results } = await env.DB.prepare(
    `SELECT * FROM sessions WHERE needs_staff = 1 AND sla_reminded = 0 AND waiting_since > 0 AND waiting_since <= ? LIMIT 25`
  ).bind(now - 10 * 60 * 1000).all();

  for (const s of results || []) {
    const mins = Math.max(10, Math.round((now - s.waiting_since) / 60000));
    const reason = s.step === "PAYMENT_UNDER_REVIEW" ? "waiting for UPI verification" : "waiting for team reply";
    await sendUrgentAlert(env, s.telegram_topic_id, `⏰ *UNANSWERED ALERT (${mins} mins)*\n👤 ${s.customer_name || "Customer"} (+${s.phone}) is still ${reason}!`);
    if (!env.TELEGRAM_URGENT_CHAT_ID && s.telegram_topic_id) {
      await sendTelegramText(env, s.telegram_topic_id, `⏰ Reminder: Customer has been ${reason} for ${mins} mins!`, { silent: false });
    }
    await updateSession(env, s.phone, { sla_reminded: 1 });
  }
}

// ============================================================
// TELEGRAM BRIDGE, URGENT ALERTS & INLINE BUTTONS
// ============================================================
function getTopicDeepLink(env, topicId) {
  if (!env.TELEGRAM_CHAT_ID || !topicId) return null;
  const rawId = String(env.TELEGRAM_CHAT_ID);
  return rawId.startsWith("-100") ? `https://t.me/c/${rawId.slice(4)}/${topicId}` : null;
}

async function sendUrgentAlert(env, topicId, text) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_URGENT_CHAT_ID) return;
  const link = getTopicDeepLink(env, topicId);
  const body = { chat_id: env.TELEGRAM_URGENT_CHAT_ID, text, parse_mode: "Markdown", disable_notification: false };
  if (link) body.reply_markup = { inline_keyboard: [[{ text: "👉 Open Customer Chat", url: link }]] };
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function ensureTelegramTopic(env, session, profileName) {
  if (session.telegram_topic_id) return session.telegram_topic_id;
  const title = `${profileName || session.customer_name || "Customer"} • ${session.phone}`.slice(0, 120);
  const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/createForumTopic`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ chat_id: env.TELEGRAM_CHAT_ID, name: title }),
  });
  const data = await res.json();
  if (!data.ok) return null;
  const topicId = data.result.message_thread_id;
  await updateSession(env, session.phone, { telegram_topic_id: topicId });
  await sendTelegramText(env, topicId, `👤 New chat: ${profileName || "Unknown"}\n📞 +${session.phone}\nTip: Reply here to message the customer on WhatsApp. Send /reset anytime to hand back to bot.`, { silent: true });
  return topicId;
}

async function handleTelegramWebhook(update, env) {
  await ensureSchema(env);

  if (update?.callback_query) {
    const cb = update.callback_query;
    const chatId = cb.message?.chat?.id;
    const topicId = cb.message?.message_thread_id;
    if (String(chatId) !== String(env.TELEGRAM_CHAT_ID)) return answerTelegramCallback(env, cb.id, "Ignored");

    const [action, phone] = (cb.data || "").split(":");
    if (!phone) return answerTelegramCallback(env, cb.id, "Invalid button");
    const now = Date.now();

    if (action === "RESET") {
      await updateSession(env, phone, { step: "IDLE", needs_staff: 0, waiting_since: 0, sla_reminded: 1, reminder_sent: 1, last_activity: now });
      await answerTelegramCallback(env, cb.id, "Bot resumed!");
      await sendTelegramText(env, topicId, `🔄 Handed back to bot (IDLE).`, { silent: true });
      return;
    }

    if (action === "UPI_OK") {
      const pendingOrder = await env.DB.prepare(`SELECT * FROM orders WHERE phone = ? AND status = 'Pending UPI Payment' ORDER BY created_at DESC LIMIT 1`).bind(phone).first();
      if (!pendingOrder) return answerTelegramCallback(env, cb.id, "Already confirmed or no pending UPI order.");

      await env.DB.prepare(`UPDATE orders SET status = 'Prepaid Confirmed' WHERE order_code = ?`).bind(pendingOrder.order_code).run();
      await updateSession(env, phone, { step: "IDLE", needs_staff: 0, waiting_since: 0, sla_reminded: 1, reminder_sent: 1, last_activity: now });
      await sendWAText(env, phone, [
        `✅ *പേയ്‌മെന്റ് കൺഫേം ചെയ്തു! നന്ദി ❤️*`,
        `🆔 Order ID: *${pendingOrder.order_code}*`,
        `📦 ${pendingOrder.product} × ${pendingOrder.qty}`,
        `💳 Prepaid Paid: *₹${pendingOrder.total_price}* (Free Delivery)`,
        ``,
        `ഞങ്ങളുടെ ടീം ഉടൻ പാക്ക് ചെയ്ത് ഡിസ്പാച്ച് & ട്രാക്കിംഗ് വിവരങ്ങൾ ഇവിടെ അറിയിക്കും! 🚚`,
      ].join("\n"));
      await answerTelegramCallback(env, cb.id, `Order ${pendingOrder.order_code} confirmed!`);
      await sendTelegramText(env, topicId, `✅ UPI Verified & WhatsApp confirmation sent for ${pendingOrder.order_code}.`, { silent: true });
      return;
    }

    if (action === "UPI_FAIL") {
      await updateSession(env, phone, { step: "AWAITING_UPI_SS", needs_staff: 0, waiting_since: 0, sla_reminded: 1, reminder_sent: 0, last_activity: now });
      await sendWAText(env, phone, `ഹായ്! നിങ്ങളുടെ പേയ്‌മെന്റ് ഇതുവരെ ഞങ്ങളുടെ അക്കൗണ്ടിൽ ക്രെഡിറ്റ് ആയതായി കാണുന്നില്ല. ദയവായി ഒരിക്കൽ കൂടി ചെക്ക് ചെയ്ത് ശരിയായ UPI പേയ്‌മെന്റ് സ്ക്രീൻഷോട്ട് ഇവിടെ അയയ്ക്കാമോ? 🙏`);
      await answerTelegramCallback(env, cb.id, "Asked customer to recheck UPI");
      await sendTelegramText(env, topicId, `❌ Informed customer that UPI payment was not received yet.`, { silent: true });
      return;
    }
    return answerTelegramCallback(env, cb.id, "Done");
  }

  const msg = update?.message;
  if (!msg || !msg.chat || msg.from?.is_bot) return;
  const text = (msg.text || "").trim();

  if (/^\/summary(?:@\w+)?$/i.test(text)) {
    const allowedChats = [String(env.TELEGRAM_CHAT_ID || ""), String(env.TELEGRAM_URGENT_CHAT_ID || "")];
    if (!allowedChats.includes(String(msg.chat.id))) return;
    const report = await buildDailySummaryMessage(env);
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: msg.chat.id,
        ...(msg.message_thread_id ? { message_thread_id: msg.message_thread_id } : {}),
        text: report,
        parse_mode: "Markdown",
      }),
    });
    return;
  }

  if (String(msg.chat.id) !== String(env.TELEGRAM_CHAT_ID) || !msg.message_thread_id || !text) return;
  const session = await env.DB.prepare(`SELECT * FROM sessions WHERE telegram_topic_id = ?`).bind(msg.message_thread_id).first();
  if (!session) return;

  if (text === "/reset") {
    await updateSession(env, session.phone, { step: "IDLE", needs_staff: 0, waiting_since: 0, sla_reminded: 1, reminder_sent: 1, last_activity: Date.now() });
    await sendTelegramText(env, msg.message_thread_id, `🔄 Bot state reset to IDLE.`, { silent: true });
    return;
  }
  if (text.startsWith("/")) return;

  await sendWAText(env, session.phone, text);
  await updateSession(env, session.phone, {
    step: session.step === "AWAITING_UPI_SS" ? session.step : "SUPPORT",
    needs_staff: 0, waiting_since: 0, sla_reminded: 1, last_activity: Date.now(),
  });
}

async function answerTelegramCallback(env, callbackQueryId, text = "") {
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/answerCallbackQuery`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ callback_query_id: callbackQueryId, text, show_alert: false }),
  });
}

async function sendTelegramText(env, topicId, text, options = {}) {
  if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
  const { silent = true, replyMarkup = null } = options;
  const body = { chat_id: env.TELEGRAM_CHAT_ID, text, disable_notification: silent };
  if (topicId) body.message_thread_id = topicId;
  if (replyMarkup) body.reply_markup = replyMarkup;
  await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

async function forwardWAMediaToTelegram(env, topicId, kind, mediaId, caption, options = {}) {
  const { silent = false, replyMarkup = null, filename = "" } = options;
  try {
    const metaRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${mediaId}`, {
      headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}` },
    });
    const meta = await metaRes.json();
    if (!meta.url) return sendTelegramText(env, topicId, `${caption}\n(Could not download media from Meta)`, { silent, replyMarkup });

    const blob = await (await fetch(meta.url, { headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}` } })).blob();
    const map = {
      image: ["sendPhoto", "photo", "customer_image.jpg"],
      voice: ["sendVoice", "voice", "voice_note.ogg"],
      audio: ["sendAudio", "audio", "audio.mp3"],
      video: ["sendVideo", "video", "video.mp4"],
    };
    const [endpoint, field, defaultName] = map[kind] || ["sendDocument", "document", filename || "customer_file"];

    const form = new FormData();
    form.append("chat_id", env.TELEGRAM_CHAT_ID);
    if (topicId) form.append("message_thread_id", String(topicId));
    if (caption) form.append("caption", caption.slice(0, 1000));
    form.append("disable_notification", silent ? "true" : "false");
    if (replyMarkup) form.append("reply_markup", JSON.stringify(replyMarkup));
    form.append(field, blob, defaultName);

    const tgRes = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${endpoint}`, { method: "POST", body: form });
    if (!tgRes.ok) await sendTelegramText(env, topicId, `${caption}\n(Telegram upload failed)`, { silent, replyMarkup });
  } catch (err) {
    console.error("forwardWAMediaToTelegram error:", err);
    await sendTelegramText(env, topicId, `${caption}\n(Media forwarding error)`, { silent, replyMarkup });
  }
}

// ============================================================
// WHATSAPP CLOUD API & GOOGLE SHEETS HELPERS
// ============================================================
async function callWhatsAppAPI(env, body) {
  const res = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${env.PHONE_NUMBER_ID}/messages`, {
    method: "POST",
    headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}`, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
  const rawText = await res.text();
  let data = {};
  try { data = JSON.parse(rawText); } catch { }
  if (!res.ok) console.error("WhatsApp API error:", res.status, rawText);
  return { ok: res.ok, status: res.status, errorCode: data?.error?.code || null, data };
}

function sendWAText(env, to, text) {
  return callWhatsAppAPI(env, { messaging_product: "whatsapp", to, type: "text", text: { body: text } });
}
function sendWAImage(env, to, link, caption = "") {
  return callWhatsAppAPI(env, { messaging_product: "whatsapp", to, type: "image", image: { link, caption } });
}
function sendWAAudio(env, to, link) {
  return callWhatsAppAPI(env, { messaging_product: "whatsapp", to, type: "audio", audio: { link } });
}
function sendWAButtons(env, to, bodyText, buttons) {
  return callWhatsAppAPI(env, {
    messaging_product: "whatsapp",
    to,
    type: "interactive",
    interactive: {
      type: "button",
      body: { text: bodyText },
      action: { buttons: buttons.map((b) => ({ type: "reply", reply: { id: b.id, title: b.title.slice(0, 20) } })) },
    },
  });
}

async function getGoogleAccessToken(env) {
  const nowSec = Math.floor(Date.now() / 1000);
  const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const claim = base64UrlEncode(JSON.stringify({
    iss: env.GOOGLE_CLIENT_EMAIL,
    scope: "https://www.googleapis.com/auth/spreadsheets",
    aud: "https://oauth2.googleapis.com/token",
    iat: nowSec,
    exp: nowSec + 3600,
  }));
  const unsigned = `${header}.${claim}`;
  const der = pemToArrayBuffer(env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n"));
  const cryptoKey = await crypto.subtle.importKey("pkcs8", der, { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]);
  const sigBuf = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", cryptoKey, new TextEncoder().encode(unsigned));
  const jwt = `${unsigned}.${base64UrlEncodeBytes(new Uint8Array(sigBuf))}`;

  const tokenData = await (await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(jwt)}`,
  })).json();
  if (!tokenData.access_token) throw new Error(`Google OAuth failed: ${JSON.stringify(tokenData)}`);
  return tokenData.access_token;
}

async function appendOrderToSheet(env, rowValues) {
  const accessToken = await getGoogleAccessToken(env);
  const tab = env.GOOGLE_SHEET_TAB || "Sheet1";
  const range = encodeURIComponent(`${tab}!A:P`);
  const res = await fetch(
    `https://sheets.googleapis.com/v4/spreadsheets/${env.GOOGLE_SHEET_ID}/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=OVERWRITE`,
    {
      method: "POST",
      headers: { Authorization: `Bearer ${accessToken}`, "Content-Type": "application/json" },
      body: JSON.stringify({ majorDimension: "ROWS", values: [rowValues] }),
    }
  );
  if (!res.ok) throw new Error(`Sheets API ${res.status}: ${await res.text()}`);
}

// ============================================================
// CRYPTO & FORMATTING UTILITIES
// ============================================================
async function verifyMetaSignature(rawBytes, sigHeader, appSecret) {
  if (!sigHeader.startsWith("sha256=")) return false;
  const expectedHex = sigHeader.slice(7).toLowerCase();
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(appSecret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, rawBytes));
  const actualHex = Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
  if (actualHex.length !== expectedHex.length) return false;
  let diff = 0;
  for (let i = 0; i < actualHex.length; i++) diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
  return diff === 0;
}

function pemToArrayBuffer(pem) {
  const b64 = pem.replace(/-----BEGIN PRIVATE KEY-----/g, "").replace(/-----END PRIVATE KEY-----/g, "").replace(/\s+/g, "");
  const bin = atob(b64);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}

function base64UrlEncode(str) {
  return base64UrlEncodeBytes(new TextEncoder().encode(str));
}

function base64UrlEncodeBytes(bytes) {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function safeJsonParse(str) {
  try { return JSON.parse(str || "{}"); } catch { return {}; }
}

function formatAddress(a) {
  return [
    a.name,
    a.phone,
    a.address,
    a.post_office ? `PO: ${a.post_office}` : "",
    `${a.district || ""}${a.pincode ? " - " + a.pincode : ""}`,
    a.state,
  ].filter(Boolean).join("\n");
}


// ============================================================
// PHASE 2: AUTOMATED DISPATCH & TRACKING NOTIFICATION
// ============================================================
async function handleDispatchNotify(body, env) {
  await ensureSchema(env);
  const orderCode = String(body.order_id || "").trim().toUpperCase();
  const courier = String(body.courier || "").trim();
  const trackingId = String(body.tracking_id || "").trim();
  const trackingUrl = String(body.tracking_url || WEBSITE_URL).trim();
  const customerName = String(body.customer_name || "Customer").trim();

  if (!orderCode || !courier || !trackingId) {
    return { ok: false, error: "Missing order_id, courier, or tracking_id" };
  }

  // 1. Find exact WhatsApp phone from D1 order record (fallback to sheet phone)
  const orderRow = await env.DB.prepare(
    `SELECT * FROM orders WHERE UPPER(order_code) = ? LIMIT 1`
  ).bind(orderCode).first();

  let waPhone = orderRow?.phone || "";
  if (!waPhone && body.phone) {
    const digits = String(body.phone).replace(/\D/g, "");
    waPhone = digits.length === 10 ? `91${digits}` : digits;
  }
  if (!waPhone) {
    return { ok: false, error: "Customer WhatsApp phone not found" };
  }

  // 2. Update D1 orders table so "Track My Order" shows live tracking immediately
  await env.DB.prepare(
    `UPDATE orders SET status = 'Dispatched', courier = ?, tracking_id = ?, tracking_url = ? WHERE UPPER(order_code) = ?`
  ).bind(courier, trackingId, trackingUrl, orderCode).run();

  // 3. Check if customer messaged within the last 23.5 hours (free text window)
  const session = await env.DB.prepare(`SELECT * FROM sessions WHERE phone = ?`).bind(waPhone).first();
  const within24h = session?.last_activity && Date.now() - session.last_activity < 23.5 * 60 * 60 * 1000;

  let waRes;
  if (within24h) {
    const msg = [
      `🚚 *നിങ്ങളുടെ Dokii ഓർഡർ ഡിസ്പാച്ച് ചെയ്തു!*`,
      ``,
      `🆔 Order ID: *${orderCode}*`,
      `📦 Courier: *${courier}*`,
      `🔎 Tracking ID: \`${trackingId}\``,
      `🔗 Track here: ${trackingUrl}`,
      ``,
      `Dokii തിരഞ്ഞെടുത്തതിന് നന്ദി! ❤️`,
    ].join("\n");
    waRes = await sendWAText(env, waPhone, msg);
  } else {
    waRes = await callWhatsAppAPI(env, {
      messaging_product: "whatsapp",
      to: waPhone,
      type: "template",
      template: {
        name: "dokii_order_dispatched",
        language: { code: "en" },
        components: [
          {
            type: "body",
            parameters: [
              { type: "text", text: customerName },
              { type: "text", text: orderCode },
              { type: "text", text: courier },
              { type: "text", text: trackingId },
              { type: "text", text: trackingUrl },
            ],
          },
        ],
      },
    });
  }

  if (!waRes.ok) {
    return { ok: false, error: `WhatsApp API failed (${waRes.errorCode || waRes.status})` };
  }

  // 4. Silent log inside customer's Telegram topic
  if (session?.telegram_topic_id) {
    await sendTelegramText(
      env,
      session.telegram_topic_id,
      `🚚 Dispatched (${orderCode})\nCourier: ${courier}\nTracking: ${trackingId}\nWhatsApp tracking notification sent ✅`,
      { silent: true }
    );
  }

  return { ok: true, mode: within24h ? "text" : "template" };



}


  // ============================================================
  // PHASE 2.2: 9:00 PM IST DAILY BUSINESS SUMMARY (TELEGRAM)
  // ============================================================
  async function sendDailySummaryIfDue(env) {
    await ensureSchema(env);
    const istOffsetMs = 5.5 * 60 * 60 * 1000;
    const istNow = new Date(Date.now() + istOffsetMs);
    const istHour = istNow.getUTCHours();

    // Fire once per day during the 9:00 PM IST hour (21:00 - 21:59)
    if (istHour !== 21) return;

    const todayKey = istNow.toISOString().slice(0, 10); // YYYY-MM-DD in IST
    const lastRow = await env.DB.prepare(`SELECT v FROM bot_meta WHERE k = 'last_daily_summary_date'`).first();
    if (lastRow?.v === todayKey) return;

    const targetChat = env.TELEGRAM_URGENT_CHAT_ID || env.TELEGRAM_CHAT_ID;
    if (!env.TELEGRAM_BOT_TOKEN || !targetChat) return;

    const report = await buildDailySummaryMessage(env);
    const res = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        chat_id: targetChat,
        text: report,
        parse_mode: "Markdown",
        disable_notification: false,
      }),
    });

    if (res.ok) {
      await env.DB.prepare(`INSERT OR REPLACE INTO bot_meta (k, v) VALUES ('last_daily_summary_date', ?)`)
        .bind(todayKey)
        .run();
    }
  }

  async function buildDailySummaryMessage(env) {
    await ensureSchema(env);
    const istOffsetMs = 5.5 * 60 * 60 * 1000;
    const nowMs = Date.now();
    const istNow = new Date(nowMs + istOffsetMs);
    const startOfDayIstMs =
      Date.UTC(istNow.getUTCFullYear(), istNow.getUTCMonth(), istNow.getUTCDate()) - istOffsetMs;

    const dateLabel = new Date(nowMs).toLocaleDateString("en-IN", {
      timeZone: "Asia/Kolkata",
      day: "2-digit",
      month: "short",
      year: "numeric",
    });

    const { results: todayOrders } = await env.DB.prepare(
      `SELECT payment_mode, total_price, status FROM orders WHERE created_at >= ?`
    ).bind(startOfDayIstMs).all();

    const chatRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM sessions WHERE last_activity >= ?`
    ).bind(startOfDayIstMs).first();

    const pendingUpiRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM orders WHERE status = 'Pending UPI Payment'`
    ).first();

    const readyToPackRow = await env.DB.prepare(
      `SELECT COUNT(*) AS cnt FROM orders WHERE status IN ('COD Confirmed', 'Prepaid Confirmed', 'Confirmed')`
    ).first();

    let totalOrders = 0;
    let totalRev = 0;
    let prepaidCnt = 0;
    let prepaidRev = 0;
    let codCnt = 0;
    let codRev = 0;

    for (const o of todayOrders || []) {
      const st = String(o.status || "").toLowerCase();
      if (st.includes("cancel") || st.includes("rto")) continue;
      totalOrders++;
      const price = Number(o.total_price || 0);
      totalRev += price;
      if (String(o.payment_mode || "").toUpperCase() === "PREPAID") {
        prepaidCnt++;
        prepaidRev += price;
      } else {
        codCnt++;
        codRev += price;
      }
    }

    return [
      `📊 *DOKII DAILY SUMMARY — ${dateLabel}*`,
      ``,
      `💬 Active Customer Chats Today: *${chatRow?.cnt || 0}*`,
      `🛒 Valid Orders Today: *${totalOrders}*`,
      `💰 Revenue Today: *₹${totalRev.toLocaleString("en-IN")}*`,
      `   • Prepaid (UPI): ${prepaidCnt} (₹${prepaidRev.toLocaleString("en-IN")})`,
      `   • COD: ${codCnt} (₹${codRev.toLocaleString("en-IN")})`,
      ``,
      `📌 *Current Action Queue:*`,
      `⏳ Pending UPI Checks: *${pendingUpiRow?.cnt || 0}*`,
      `📦 Ready to Pack: *${readyToPackRow?.cnt || 0}*`,
    ].join("\n");
  }
