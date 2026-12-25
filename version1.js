// ============================================================
// DOKII WHATSAPP ORDER BOT — Cloudflare Worker (ES Module)
// Stack: WhatsApp Cloud API (v27.0) + D1 + Telegram Topics + Google Sheets
// Supports: Text Address Mode (FLOW_MODE=text) + Auto Fallback for #139000
// ============================================================

const GRAPH_VERSION = "v27.0";

const PRODUCT = {
    key: "study_table_set",
    name: "Cute Study Table Set",
    qty: 1,
    mrp: 1200,
    prepaidPrice: 799,
    codCharge: 60,
    codPrice: 859,
};

const INDIAN_STATES = [
    "Andhra Pradesh", "Arunachal Pradesh", "Assam", "Bihar", "Chhattisgarh",
    "Goa", "Gujarat", "Haryana", "Himachal Pradesh", "Jharkhand", "Karnataka",
    "Kerala", "Madhya Pradesh", "Maharashtra", "Manipur", "Meghalaya", "Mizoram",
    "Nagaland", "Odisha", "Punjab", "Rajasthan", "Sikkim", "Tamil Nadu",
    "Telangana", "Tripura", "Uttar Pradesh", "Uttarakhand", "West Bengal",
    "Delhi", "Jammu and Kashmir", "Ladakh", "Puducherry", "Chandigarh",
    "Lakshadweep", "Andaman and Nicobar",
];

let schemaReady = false;

export default {
    async fetch(request, env, ctx) {
        const url = new URL(request.url);

        // Health check
        if (request.method === "GET" && url.pathname === "/") {
            return new Response("Dokii WhatsApp Bot is running", { status: 200 });
        }

        // Audio proxy: forces WhatsApp-accepted Content-Type (fixes error 131053)
        if ((request.method === "GET" || request.method === "HEAD") && url.pathname === "/audio") {
            if (!env.VOICE_NOTE_URL) return new Response("No audio configured", { status: 404 });
            const upstream = await fetch(env.VOICE_NOTE_URL);
            if (!upstream.ok) return new Response("Audio fetch failed", { status: 502 });
            const headers = new Headers();
            headers.set(
                "Content-Type",
                env.VOICE_NOTE_URL.toLowerCase().endsWith(".ogg")
                    ? "audio/ogg; codecs=opus"
                    : "audio/mpeg"
            );
            const len = upstream.headers.get("Content-Length");
            if (len) headers.set("Content-Length", len);
            headers.set("Cache-Control", "public, max-age=86400");
            return new Response(request.method === "HEAD" ? null : upstream.body, {
                status: 200,
                headers,
            });
        }

        // 1. Meta Webhook Verification (GET /webhook)
        if (request.method === "GET" && url.pathname === "/webhook") {
            const mode = url.searchParams.get("hub.mode");
            const token = url.searchParams.get("hub.verify_token");
            const challenge = url.searchParams.get("hub.challenge");
            if (mode === "subscribe" && token && token === env.WEBHOOK_VERIFY_TOKEN) {
                return new Response(challenge, { status: 200 });
            }
            return new Response("Forbidden", { status: 403 });
        }

        // 2. Meta Incoming Messages (POST /webhook)
        if (request.method === "POST" && url.pathname === "/webhook") {
            const rawBytes = new Uint8Array(await request.arrayBuffer());

            if (env.META_APP_SECRET) {
                const sigHeader = request.headers.get("X-Hub-Signature-256") || "";
                const valid = await verifyMetaSignature(rawBytes, sigHeader, env.META_APP_SECRET);
                if (!valid) return new Response("Invalid signature", { status: 403 });
            }

            let payload;
            try {
                payload = JSON.parse(new TextDecoder().decode(rawBytes));
            } catch {
                return new Response("Bad JSON", { status: 400 });
            }

            ctx.waitUntil(
                handleWhatsAppWebhook(payload, env).catch((err) =>
                    console.error("WA webhook error:", err)
                )
            );
            return new Response("OK", { status: 200 });
        }

        // 3. Telegram Staff Replies (POST /telegram)
        if (request.method === "POST" && url.pathname === "/telegram") {
            if (env.TELEGRAM_WEBHOOK_SECRET) {
                const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
                if (secret !== env.TELEGRAM_WEBHOOK_SECRET) {
                    return new Response("Unauthorized", { status: 403 });
                }
            }

            let update;
            try {
                update = await request.json();
            } catch {
                return new Response("Bad JSON", { status: 400 });
            }

            ctx.waitUntil(
                handleTelegramWebhook(update, env).catch((err) =>
                    console.error("Telegram webhook error:", err)
                )
            );
            return new Response("OK", { status: 200 });
        }

        return new Response("Not Found", { status: 404 });
    },

    // 4. 15-Minute Abandoned Cart Reminder Cron (* * * * *)
    async scheduled(event, env, ctx) {
        ctx.waitUntil(
            sendAbandonedReminders(env).catch((err) =>
                console.error("Cron reminder error:", err)
            )
        );
    },
};

// ============================================================
// DATABASE HELPERS (Cloudflare D1)
// ============================================================
async function ensureSchema(env) {
    if (schemaReady) return;
    await env.DB.prepare(
        `CREATE TABLE IF NOT EXISTS processed_messages (
       msg_id TEXT PRIMARY KEY,
       created_at INTEGER
     )`
    ).run();
    schemaReady = true;
}

async function isDuplicateMessage(env, msgId) {
    if (!msgId) return false;
    await ensureSchema(env);
    const res = await env.DB.prepare(
        `INSERT OR IGNORE INTO processed_messages (msg_id, created_at) VALUES (?, ?)`
    )
        .bind(msgId, Date.now())
        .run();
    return (res?.meta?.changes || 0) === 0;
}

async function getOrCreateSession(env, phone, customerName = "") {
    let row = await env.DB.prepare(`SELECT * FROM sessions WHERE phone = ?`)
        .bind(phone)
        .first();

    if (!row) {
        const now = Date.now();
        await env.DB.prepare(
            `INSERT INTO sessions (phone, customer_name, step, product_key, qty, last_activity, reminder_sent)
       VALUES (?, ?, 'IDLE', ?, ?, ?, 0)`
        )
            .bind(phone, customerName, PRODUCT.key, PRODUCT.qty, now)
            .run();
        row = await env.DB.prepare(`SELECT * FROM sessions WHERE phone = ?`)
            .bind(phone)
            .first();
    } else if (customerName && !row.customer_name) {
        await env.DB.prepare(`UPDATE sessions SET customer_name = ? WHERE phone = ?`)
            .bind(customerName, phone)
            .run();
        row.customer_name = customerName;
    }
    return row;
}

async function updateSession(env, phone, fields) {
    const keys = Object.keys(fields);
    if (!keys.length) return;
    const setSql = keys.map((k) => `${k} = ?`).join(", ");
    const vals = keys.map((k) => fields[k]);
    await env.DB.prepare(`UPDATE sessions SET ${setSql} WHERE phone = ?`)
        .bind(...vals, phone)
        .run();
}

// ============================================================
// WHATSAPP INCOMING WEBHOOK HANDLER
// ============================================================
async function handleWhatsAppWebhook(payload, env) {
    const entries = payload?.entry || [];
    for (const entry of entries) {
        for (const change of entry?.changes || []) {
            const value = change?.value;
            const messages = value?.messages || [];
            const contacts = value?.contacts || [];
            // Log delayed delivery failures (e.g. broken image/audio URLs)
            for (const st of value?.statuses || []) {
                if (st.status === "failed") {
                    console.error("WA delivery failed:", JSON.stringify(st.errors || st));
                }
            }
            const profileName = contacts[0]?.profile?.name || "";

            for (const msg of messages) {
                if (await isDuplicateMessage(env, msg.id)) continue;

                const phone = msg.from;
                if (!phone) continue;

                const session = await getOrCreateSession(env, phone, profileName);
                const now = Date.now();
                const topicId = await ensureTelegramTopic(env, session, profileName);

                // --- A. Interactive Button Clicks ---
                if (msg.type === "interactive" && msg.interactive?.type === "button_reply") {
                    const btnId = msg.interactive.button_reply.id;

                    if (btnId === "ORDER_NOW") {
                        const modeUsed = await sendDeliveryAddressStep(env, phone);
                        await updateSession(env, phone, {
                            step: modeUsed === "TEXT" ? "AWAITING_TEXT_ADDRESS" : "AWAITING_ADDRESS",
                            last_activity: now,
                            reminder_sent: 0,
                        });
                        await sendTelegramText(
                            env,
                            topicId,
                            modeUsed === "TEXT"
                                ? `📝 Customer tapped Order Now (asked for address via text).`
                                : `📝 Customer opened Delivery Details Flow form.`
                        );
                        continue;
                    }

                    if (btnId === "RESUME_ORDER") {
                        if (session.step === "AWAITING_CONFIRM" && session.address_json) {
                            await sendOrderReview(env, phone, session);
                        } else if (session.step === "ADDRESS_SAVED" && session.address_json) {
                            await sendPaymentPicker(env, phone);
                        } else if (session.step === "AWAITING_UPI_SS") {
                            await sendPrepaidInstructions(env, phone, null);
                        } else {
                            const modeUsed = await sendDeliveryAddressStep(env, phone);
                            await updateSession(env, phone, {
                                step: modeUsed === "TEXT" ? "AWAITING_TEXT_ADDRESS" : "AWAITING_ADDRESS",
                            });
                        }
                        await updateSession(env, phone, { last_activity: now, reminder_sent: 0 });
                        continue;
                    }

                    if (btnId === "ASK_SUPPORT") {
                        await sendWAText(
                            env,
                            phone,
                            "തീർച്ചയായും! നിങ്ങളുടെ ചോദ്യം ഇവിടെ ടൈപ്പ് ചെയ്യൂ — ഞങ്ങളുടെ ടീം ഉടൻ മറുപടി നൽകും. 😊"
                        );
                        await updateSession(env, phone, {
                            step: "SUPPORT",
                            last_activity: now,
                            reminder_sent: 1,
                        });
                        await sendTelegramText(env, topicId, `🙋 Customer tapped "Ask a Question".`);
                        continue;
                    }

                    if (btnId === "PAY_PREPAID" || btnId === "PAY_COD") {
                        const isPrepaid = btnId === "PAY_PREPAID";
                        const paymentMode = isPrepaid ? "PREPAID" : "COD";
                        const totalPrice = isPrepaid ? PRODUCT.prepaidPrice : PRODUCT.codPrice;

                        const updated = {
                            ...session,
                            payment_mode: paymentMode,
                            total_price: totalPrice,
                        };
                        await updateSession(env, phone, {
                            payment_mode: paymentMode,
                            total_price: totalPrice,
                            step: "AWAITING_CONFIRM",
                            last_activity: now,
                            reminder_sent: 0,
                        });
                        await sendOrderReview(env, phone, updated);
                        continue;
                    }

                    if (btnId === "CHANGE_PAYMENT") {
                        await sendPaymentPicker(env, phone);
                        await updateSession(env, phone, {
                            step: "ADDRESS_SAVED",
                            last_activity: now,
                            reminder_sent: 0,
                        });
                        continue;
                    }

                    if (btnId === "CONFIRM_ORDER") {
                        await confirmOrder(env, phone, session, topicId);
                        continue;
                    }
                }

                // --- B. WhatsApp Flow Form Submission (for future when Flows unlock) ---
                if (msg.type === "interactive" && msg.interactive?.type === "nfm_reply") {
                    let addr = {};
                    try {
                        addr = JSON.parse(msg.interactive.nfm_reply.response_json || "{}");
                    } catch {
                        addr = {};
                    }
                    delete addr.flow_token;

                    const cleanName = addr.name || profileName || session.customer_name || "";
                    await updateSession(env, phone, {
                        customer_name: cleanName,
                        address_json: JSON.stringify(addr),
                        step: "ADDRESS_SAVED",
                        last_activity: now,
                        reminder_sent: 0,
                    });

                    await sendTelegramText(
                        env,
                        topicId,
                        `📍 Address submitted (Flow):\n${formatAddress(addr)}`
                    );
                    await sendPaymentPicker(env, phone);
                    continue;
                }

                // --- C. Image Uploads (UPI Payment Screenshots / Support Images) ---
                if (msg.type === "image") {
                    const mediaId = msg.image?.id;
                    const caption = msg.image?.caption || "";
                    const label =
                        session.step === "AWAITING_UPI_SS"
                            ? `💳 UPI Payment Screenshot (${PRODUCT.name} - ₹${PRODUCT.prepaidPrice})`
                            : `📷 Image from customer`;
                    await forwardWAImageToTelegram(env, topicId, mediaId, `${label}\n${caption}`.trim());

                    if (session.step === "AWAITING_UPI_SS") {
                        await sendWAText(
                            env,
                            phone,
                            "നന്ദി! നിങ്ങളുടെ പേയ്‌മെന്റ് സ്ക്രീൻഷോട്ട് ലഭിച്ചു. ✅\nഞങ്ങളുടെ ടീം ഇത് പരിശോധിച്ച ഉടൻ ഓർഡർ കൺഫേം ചെയ്ത് അറിയിക്കാം."
                        );
                        await updateSession(env, phone, {
                            step: "PAYMENT_UNDER_REVIEW",
                            last_activity: now,
                            reminder_sent: 1,
                        });
                    } else {
                        await updateSession(env, phone, { last_activity: now });
                    }
                    continue;
                }

                // --- D. Text Messages ---
                if (msg.type === "text") {
                    const text = (msg.text?.body || "").trim();
                    const lower = text.toLowerCase();

                    await sendTelegramText(env, topicId, `💬 Customer:\n${text}`);

                    // Handle address reply FIRST so words like "near order shop" don't restart the bot
                    if (session.step === "AWAITING_TEXT_ADDRESS") {
                        const isRestartWord = /^(hi|hello|hey|start|menu|cancel|restart)$/.test(lower);
                        if (isRestartWord) {
                            await sendProductOffer(env, phone);
                            await updateSession(env, phone, {
                                step: "OFFER_SENT",
                                last_activity: now,
                                reminder_sent: 0,
                            });
                            continue;
                        }

                        const hasPincode = /\b[1-9]\d{5}\b/.test(text);
                        const nonEmptyLines = text.split(/\r?\n/).filter((l) => l.trim()).length;

                        if (!hasPincode && nonEmptyLines < 3 && text.length < 25) {
                            await sendWAButtons(
                                env,
                                phone,
                                "ദയവായി നിങ്ങളുടെ മുഴുവൻ ഡെലിവറി അഡ്രസ്സും (Name, Phone, Address, Post Office, District, State) **6-digit Pincode** ഉൾപ്പെടെ ഒറ്റ മെസ്സേജായി അയയ്ക്കൂ. 😊",
                                [{ id: "ASK_SUPPORT", title: "Ask a Question" }]
                            );
                            await updateSession(env, phone, { last_activity: now, reminder_sent: 0 });
                            continue;
                        }

                        const addr = parseTextAddress(text, phone, profileName || session.customer_name || "");
                        const cleanName = addr.name || profileName || session.customer_name || "";

                        await updateSession(env, phone, {
                            customer_name: cleanName,
                            address_json: JSON.stringify(addr),
                            step: "ADDRESS_SAVED",
                            last_activity: now,
                            reminder_sent: 0,
                        });

                        await sendTelegramText(
                            env,
                            topicId,
                            `📍 Address parsed & saved:\n${formatAddress(addr)}`
                        );
                        await sendPaymentPicker(env, phone);
                        continue;
                    }

                    const isTriggerKeyword =
                        /cute|study|table|price|order|buy|details|hi|hello|hey|start|menu|offer|rate/.test(
                            lower
                        );



                    const supportExpired =
                        session.step === "SUPPORT" &&
                        now - (session.last_activity || 0) > 30 * 60 * 1000;

                    if (
                        session.step === "IDLE" ||
                        session.step === "PAYMENT_UNDER_REVIEW" ||
                        (isTriggerKeyword && (session.step !== "SUPPORT" || supportExpired) && lower.length <= 45)
                    ) {
                        await sendProductOffer(env, phone);
                        await updateSession(env, phone, {
                            step: "OFFER_SENT",
                            last_activity: now,
                            reminder_sent: 0,
                        });
                    } else {
                        await updateSession(env, phone, { last_activity: now });
                    }
                    continue;
                }

                // --- E. Other Media Types (voice/document/video) ---
                await sendTelegramText(
                    env,
                    topicId,
                    `📎 Customer sent a ${msg.type} message (check media in WhatsApp/Meta if needed).`
                );
                await updateSession(env, phone, { last_activity: now });
            }
        }
    }
}

// ============================================================
// FUNNEL MESSAGE BUILDERS
// ============================================================
async function sendProductOffer(env, phone) {
    const offerCaption = [
        `✨ *${PRODUCT.name} – Special Launch Offer* 🔥`,
        ``,
        `🏷️ MRP: ~₹${PRODUCT.mrp}~ *(Save ₹${PRODUCT.mrp - PRODUCT.prepaidPrice}!)*`,
        ``,
        `💳 *PREPAID OFFER (UPI / QR):*`,
        `📦 1 Set – *₹${PRODUCT.prepaidPrice}*`,
        `🚚 *COMPLETELY FREE DELIVERY!* ❤️`,
        ``,
        `💵 *CASH ON DELIVERY (COD):*`,
        `📦 1 Set – ₹${PRODUCT.prepaidPrice} + ₹${PRODUCT.codCharge} Delivery = *₹${PRODUCT.codPrice}*`,
        ``,
        `👇 ഓർഡർ ചെയ്യാൻ താഴെയുള്ള ബട്ടണിൽ ക്ലിക്ക് ചെയ്യൂ!`,
    ].join("\n");

    if (env.PRODUCT_IMAGE_URL) {
        await sendWAImage(env, phone, env.PRODUCT_IMAGE_URL, offerCaption);
    } else {
        await sendWAText(env, phone, offerCaption);
    }

    if (env.VOICE_NOTE_URL) {
        // await sendWAAudio(env, phone, env.VOICE_NOTE_URL);
        await sendWAAudio(env, phone, "https://dokii-whatsapp-bot.dokiicare.workers.dev/audio");
    }

    await sendWAButtons(
        env,
        phone,
        "1 Set ഓർഡർ ചെയ്യണോ അതോ എന്തെങ്കിലും സംശയം ചോദിക്കണോ?",
        [
            { id: "ORDER_NOW", title: "Order Now (1 Set)" },
            { id: "ASK_SUPPORT", title: "Ask a Question" },
        ]
    );
}

async function sendDeliveryAddressStep(env, phone) {
    const flowMode = (env.FLOW_MODE || "text").trim().toLowerCase();

    if (flowMode === "text" || !env.FLOW_ID) {
        await sendTextAddressPrompt(env, phone);
        return "TEXT";
    }

    const res = await sendDeliveryFlow(env, phone, flowMode);
    if (res.ok) {
        return "FLOW";
    }

    // Automatic fallback if Meta blocks Flows (e.g. error #139000)
    console.warn(`Flow failed (code ${res.errorCode || res.status}); falling back to text address.`);
    await sendTextAddressPrompt(env, phone);
    return "TEXT";
}

async function sendDeliveryFlow(env, phone, flowMode) {
    return callWhatsAppAPI(env, {
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: phone,
        type: "interactive",
        interactive: {
            type: "flow",
            header: { type: "text", text: "Delivery Details" },
            body: {
                text: "ഡെലിവറി അഡ്രസ്സ് നൽകാൻ താഴെയുള്ള ബട്ടൺ അമർത്തൂ (Post Office ഉൾപ്പെടെ).",
            },
            footer: { text: "Dokii • Cute Study Table Set" },
            action: {
                name: "flow",
                parameters: {
                    flow_message_version: "3",
                    flow_token: `${phone}:${Date.now()}`,
                    flow_id: env.FLOW_ID,
                    flow_cta: "Enter Address",
                    mode: flowMode,
                    flow_action: "navigate",
                    flow_action_payload: {
                        screen: "DELIVERY_DETAILS",
                    },
                },
            },
        },
    });
}

async function sendTextAddressPrompt(env, phone) {
    const prompt = [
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
        `_(സാധാരണ മെസ്സേജായി അയച്ചാലും മതി — 6-digit Pincode ഉൾപ്പെടുത്താൻ മറക്കരുത്.)_`,
    ].join("\n");

    return sendWAText(env, phone, prompt);
}

async function sendPaymentPicker(env, phone) {
    const text = [
        `✅ അഡ്രസ്സ് സേവ് ചെയ്തു!`,
        ``,
        `ഇനി നിങ്ങൾക്ക് വേണ്ട പേയ്‌മെന്റ് രീതി തിരഞ്ഞെടുക്കൂ:`,
        `💳 *Prepaid (UPI):* *₹${PRODUCT.prepaidPrice}* *(Free Delivery)*`,
        `💵 *COD:* *₹${PRODUCT.codPrice}* *(₹${PRODUCT.prepaidPrice} + ₹${PRODUCT.codCharge} Delivery)*`,
    ].join("\n");

    await sendWAButtons(env, phone, text, [
        { id: "PAY_PREPAID", title: `Prepaid ₹${PRODUCT.prepaidPrice} (Free)` },
        { id: "PAY_COD", title: `COD ₹${PRODUCT.codPrice} (+₹${PRODUCT.codCharge})` },
    ]);
}

async function sendOrderReview(env, phone, session) {
    const addr = safeJsonParse(session.address_json);
    const modeLabel =
        session.payment_mode === "PREPAID"
            ? `Prepaid (UPI) — Free Delivery`
            : `Cash on Delivery (COD)`;

    const body = [
        `📋 *Order Summary — ദയവായി പരിശോധിക്കൂ*`,
        ``,
        `📦 Product: *${PRODUCT.name} (1 Set)*`,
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
    if (session.step !== "AWAITING_CONFIRM" || !session.address_json) {
        return;
    }

    const addr = safeJsonParse(session.address_json);
    const orderCode = `DK-${String(Date.now()).slice(-6)}`;
    const isPrepaid = session.payment_mode === "PREPAID";
    const status = isPrepaid ? "Pending UPI Payment" : "COD Confirmed";
    const now = Date.now();

    await env.DB.prepare(
        `INSERT INTO orders (order_code, phone, product, qty, payment_mode, total_price, status, address_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
        .bind(
            orderCode,
            phone,
            PRODUCT.name,
            PRODUCT.qty,
            session.payment_mode,
            session.total_price,
            status,
            session.address_json,
            now
        )
        .run();

    const istDate = new Date(now).toLocaleString("en-IN", {
        timeZone: "Asia/Kolkata",
        dateStyle: "medium",
        timeStyle: "short",
    });
    try {
        await appendOrderToSheet(env, [
            istDate,
            PRODUCT.name,
            PRODUCT.qty,
            session.payment_mode,
            session.total_price,
            addr.name || session.customer_name || "",
            `'${addr.phone || phone}`,
            addr.address || "",
            addr.post_office || "",
            `'${addr.pincode || ""}`,
            addr.district || "",
            addr.state || "",
            `${status} (${orderCode})`,
        ]);
    } catch (err) {
        console.error("Sheets append failed:", err);
        await sendTelegramText(
            env,
            topicId,
            `⚠️ Google Sheets write failed for ${orderCode}: ${err.message}`
        );
    }

    await sendTelegramText(
        env,
        topicId,
        [
            `🛒 *NEW ORDER: ${orderCode}*`,
            `📦 ${PRODUCT.name} × ${PRODUCT.qty}`,
            `💳 ${session.payment_mode} — ₹${session.total_price}`,
            `📌 Status: ${status}`,
            ``,
            formatAddress(addr),
        ].join("\n")
    );

    if (isPrepaid) {
        await sendPrepaidInstructions(env, phone, orderCode);
        await updateSession(env, phone, {
            step: "AWAITING_UPI_SS",
            last_activity: now,
            reminder_sent: 0,
        });
    } else {
        await sendWAText(
            env,
            phone,
            [
                `🎉 *ഓർഡർ കൺഫേം ചെയ്തു!*`,
                `🆔 Order ID: *${orderCode}*`,
                `📦 ${PRODUCT.name} (1 Set)`,
                `💵 Cash on Delivery: *₹${session.total_price}*`,
                ``,
                `ഞങ്ങളുടെ ടീം ഉടൻ പാക്ക് ചെയ്ത് ഡിസ്പാച്ച് വിവരങ്ങൾ അറിയിക്കും. Dokii തിരഞ്ഞെടുത്തതിന് നന്ദി! ❤️`,
            ].join("\n")
        );
        await updateSession(env, phone, {
            step: "IDLE",
            last_activity: now,
            reminder_sent: 1,
        });
    }
}

async function sendPrepaidInstructions(env, phone, orderCode) {
    const header = orderCode ? `🆔 Order ID: *${orderCode}*\n` : "";
    const upiLine = env.UPI_ID ? `UPI ID: \`${env.UPI_ID}\`\n` : "";
    const msg = [
        `${header}💳 *Prepaid പേയ്‌മെന്റ് — ₹${PRODUCT.prepaidPrice} (Free Delivery)*`,
        ``,
        upiLine +
        `താഴെ കാണുന്ന QR കോഡ്/UPI വഴി *₹${PRODUCT.prepaidPrice}* അയച്ച ശേഷം, *പേയ്‌മെന്റ് സ്ക്രീൻഷോട്ട് ഇവിടെ അയയ്ക്കൂ*.`,
        `വെരിഫിക്കേഷൻ കഴിഞ്ഞാൽ ഉടൻ ഓർഡർ കൺഫേം ചെയ്ത് അറിയിക്കാം! 🙏`,
    ].join("\n");

    if (env.UPI_QR_IMAGE_URL) {
        await sendWAImage(env, phone, env.UPI_QR_IMAGE_URL, msg);
    } else {
        await sendWAText(env, phone, msg);
    }
}

// ============================================================
// TEXT ADDRESS PARSER (Handles labelled, multi-line & free text)
// ============================================================
function parseTextAddress(rawText, waPhone, fallbackName = "") {
    const addr = {
        name: "",
        phone: "",
        address: "",
        post_office: "",
        pincode: "",
        district: "",
        state: "",
    };

    const lines = rawText
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);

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

    // Extract pincode & mobile from raw text whenever missing
    if (!addr.pincode) {
        const pinMatch = rawText.match(/\b([1-9]\d{5})\b/);
        if (pinMatch) addr.pincode = pinMatch[1];
    } else {
        const pinDigits = addr.pincode.match(/([1-9]\d{5})/);
        if (pinDigits) addr.pincode = pinDigits[1];
    }

    if (!addr.phone) {
        const phMatch = rawText.match(/(?<!\d)(?:\+?91[\s-]?)?([6-9]\d{4}[\s-]?\d{5})(?!\d)/);
        if (phMatch) addr.phone = phMatch[1].replace(/\D/g, "");
    } else {
        const digits = addr.phone.replace(/\D/g, "");
        addr.phone = digits.length > 10 ? digits.slice(-10) : digits;
    }

    // Fallback mapping for unlabeled multi-line or single-paragraph replies
    if (!foundLabel) {
        const otherLines = lines.filter((l) => {
            const compact = l.replace(/[\s\-+]/g, "");
            if (/^[1-9]\d{5}$/.test(compact)) return false;
            if (/^(?:91)?[6-9]\d{9}$/.test(compact)) return false;
            return true;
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
// 15-MINUTE ABANDONED CART REMINDER (CRON)
// ============================================================
async function sendAbandonedReminders(env) {
    const now = Date.now();
    const fifteenMinAgo = now - 15 * 60 * 1000;
    const twentyThreeHoursAgo = now - 23 * 60 * 60 * 1000;

    const { results } = await env.DB.prepare(
        `SELECT * FROM sessions
     WHERE step IN ('OFFER_SENT', 'AWAITING_ADDRESS', 'AWAITING_TEXT_ADDRESS', 'ADDRESS_SAVED', 'AWAITING_CONFIRM', 'AWAITING_UPI_SS')
       AND reminder_sent = 0
       AND last_activity <= ?
       AND last_activity >= ?
     LIMIT 25`
    )
        .bind(fifteenMinAgo, twentyThreeHoursAgo)
        .all();

    for (const s of results || []) {
        const reminderText =
            s.step === "AWAITING_UPI_SS"
                ? `ഹായ്! നിങ്ങളുടെ *${PRODUCT.name}* (₹${PRODUCT.prepaidPrice} Free Delivery) ഓർഡർ പൂർത്തിയാക്കാൻ പേയ്‌മെന്റ് സ്ക്രീൻഷോട്ട് ഇവിടെ അയയ്ക്കൂ. സംശയമുണ്ടെങ്കിൽ ചോദിക്കൂ! 😊`
                : `ഹായ്! നിങ്ങളുടെ *${PRODUCT.name}* (Prepaid ₹${PRODUCT.prepaidPrice} / COD ₹${PRODUCT.codPrice}) ഓർഡർ പാതിവഴിയിലാണ്. തുടരാൻ താഴെയുള്ള ബട്ടണിൽ ക്ലിക്ക് ചെയ്യൂ! 👇`;

        await sendWAButtons(env, s.phone, reminderText, [
            { id: "RESUME_ORDER", title: "തുടരുക (Continue)" },
            { id: "ASK_SUPPORT", title: "Ask a Question" },
        ]);

        await updateSession(env, s.phone, { reminder_sent: 1 });
    }
}

// ============================================================
// TELEGRAM TOPICS 2-WAY BRIDGE
// ============================================================
async function ensureTelegramTopic(env, session, profileName) {
    if (session.telegram_topic_id) return session.telegram_topic_id;

    const title = `${profileName || session.customer_name || "Customer"} • ${session.phone}`.slice(
        0,
        120
    );
    const res = await fetch(
        `https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/createForumTopic`,
        {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                chat_id: env.TELEGRAM_CHAT_ID,
                name: title,
            }),
        }
    );
    const data = await res.json();
    if (!data.ok) {
        console.error("createForumTopic failed:", data);
        return null;
    }

    const topicId = data.result.message_thread_id;
    await updateSession(env, session.phone, { telegram_topic_id: topicId });
    await sendTelegramText(
        env,
        topicId,
        `👤 New chat: ${profileName || "Unknown"}\n📞 +${session.phone}\nTip: Reply here to send WhatsApp message. Send /reset to restart bot flow.`
    );
    return topicId;
}

async function handleTelegramWebhook(update, env) {
    const msg = update?.message;
    if (!msg || !msg.chat || msg.from?.is_bot) return;
    if (String(msg.chat.id) !== String(env.TELEGRAM_CHAT_ID)) return;
    if (!msg.message_thread_id) return;

    const session = await env.DB.prepare(
        `SELECT * FROM sessions WHERE telegram_topic_id = ?`
    )
        .bind(msg.message_thread_id)
        .first();
    if (!session) return;

    const text = (msg.text || "").trim();
    if (!text) return;

    if (text === "/reset") {
        await updateSession(env, session.phone, {
            step: "IDLE",
            reminder_sent: 1,
            last_activity: Date.now(),
        });
        await sendTelegramText(env, msg.message_thread_id, `🔄 Bot state reset to IDLE.`);
        return;
    }

    if (text.startsWith("/")) return;

    await sendWAText(env, session.phone, text);
    await updateSession(env, session.phone, {
        step: session.step === "AWAITING_UPI_SS" ? session.step : "SUPPORT",
        last_activity: Date.now(),
    });
}

async function sendTelegramText(env, topicId, text) {
    if (!env.TELEGRAM_BOT_TOKEN || !env.TELEGRAM_CHAT_ID) return;
    const body = { chat_id: env.TELEGRAM_CHAT_ID, text };
    if (topicId) body.message_thread_id = topicId;
    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendMessage`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
    });
}

async function forwardWAImageToTelegram(env, topicId, mediaId, caption) {
    const metaRes = await fetch(`https://graph.facebook.com/${GRAPH_VERSION}/${mediaId}`, {
        headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}` },
    });
    const meta = await metaRes.json();
    if (!meta.url) {
        await sendTelegramText(env, topicId, `${caption}\n(Could not download image from Meta)`);
        return;
    }

    const imgRes = await fetch(meta.url, {
        headers: { Authorization: `Bearer ${env.WHATSAPP_TOKEN}` },
    });
    const imgBlob = await imgRes.blob();

    const form = new FormData();
    form.append("chat_id", env.TELEGRAM_CHAT_ID);
    if (topicId) form.append("message_thread_id", String(topicId));
    form.append("caption", caption);
    form.append("photo", imgBlob, "customer_image.jpg");

    await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/sendPhoto`, {
        method: "POST",
        body: form,
    });
}

// ============================================================
// WHATSAPP CLOUD API SEND HELPERS
// ============================================================
async function callWhatsAppAPI(env, body) {
    const res = await fetch(
        `https://graph.facebook.com/${GRAPH_VERSION}/${env.PHONE_NUMBER_ID}/messages`,
        {
            method: "POST",
            headers: {
                Authorization: `Bearer ${env.WHATSAPP_TOKEN}`,
                "Content-Type": "application/json",
            },
            body: JSON.stringify(body),
        }
    );
    const rawText = await res.text();
    let data = {};
    try {
        data = JSON.parse(rawText);
    } catch { }
    if (!res.ok) {
        console.error("WhatsApp API error:", res.status, rawText);
    }
    return {
        ok: res.ok,
        status: res.status,
        errorCode: data?.error?.code || null,
        errorSubcode: data?.error?.error_subcode || null,
        data,
    };
}

async function sendWAText(env, to, text) {
    return callWhatsAppAPI(env, {
        messaging_product: "whatsapp",
        to,
        type: "text",
        text: { body: text },
    });
}

async function sendWAImage(env, to, link, caption = "") {
    return callWhatsAppAPI(env, {
        messaging_product: "whatsapp",
        to,
        type: "image",
        image: { link, caption },
    });
}

async function sendWAAudio(env, to, link) {
    return callWhatsAppAPI(env, {
        messaging_product: "whatsapp",
        to,
        type: "audio",
        audio: { link },
    });
}

async function sendWAButtons(env, to, bodyText, buttons) {
    return callWhatsAppAPI(env, {
        messaging_product: "whatsapp",
        to,
        type: "interactive",
        interactive: {
            type: "button",
            body: { text: bodyText },
            action: {
                buttons: buttons.map((b) => ({
                    type: "reply",
                    reply: { id: b.id, title: b.title.slice(0, 20) },
                })),
            },
        },
    });
}

// ============================================================
// GOOGLE SHEETS API v4 (Service Account JWT via Web Crypto)
// ============================================================
async function getGoogleAccessToken(env) {
    const nowSec = Math.floor(Date.now() / 1000);
    const header = base64UrlEncode(JSON.stringify({ alg: "RS256", typ: "JWT" }));
    const claim = base64UrlEncode(
        JSON.stringify({
            iss: env.GOOGLE_CLIENT_EMAIL,
            scope: "https://www.googleapis.com/auth/spreadsheets",
            aud: "https://oauth2.googleapis.com/token",
            iat: nowSec,
            exp: nowSec + 3600,
        })
    );
    const unsigned = `${header}.${claim}`;

    const pem = env.GOOGLE_PRIVATE_KEY.replace(/\\n/g, "\n");
    const der = pemToArrayBuffer(pem);
    const cryptoKey = await crypto.subtle.importKey(
        "pkcs8",
        der,
        { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
        false,
        ["sign"]
    );

    const sigBuf = await crypto.subtle.sign(
        "RSASSA-PKCS1-v1_5",
        cryptoKey,
        new TextEncoder().encode(unsigned)
    );
    const jwt = `${unsigned}.${base64UrlEncodeBytes(new Uint8Array(sigBuf))}`;

    const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `grant_type=urn:ietf:params:oauth:grant-type:jwt-bearer&assertion=${encodeURIComponent(
            jwt
        )}`,
    });
    const tokenData = await tokenRes.json();
    if (!tokenData.access_token) {
        throw new Error(`Google OAuth failed: ${JSON.stringify(tokenData)}`);
    }
    return tokenData.access_token;
}

async function appendOrderToSheet(env, rowValues) {
    const accessToken = await getGoogleAccessToken(env);
    const tab = env.GOOGLE_SHEET_TAB || "Sheet1";
    const range = encodeURIComponent(`${tab}!A:M`);
    const url = `https://sheets.googleapis.com/v4/spreadsheets/${env.GOOGLE_SHEET_ID}/values/${range}:append?valueInputOption=USER_ENTERED&insertDataOption=INSERT_ROWS`;

    const res = await fetch(url, {
        method: "POST",
        headers: {
            Authorization: `Bearer ${accessToken}`,
            "Content-Type": "application/json",
        },
        body: JSON.stringify({
            majorDimension: "ROWS",
            values: [rowValues],
        }),
    });
    if (!res.ok) {
        throw new Error(`Sheets API ${res.status}: ${await res.text()}`);
    }
}

// ============================================================
// CRYPTO & FORMATTING UTILITIES
// ============================================================
async function verifyMetaSignature(rawBytes, sigHeader, appSecret) {
    if (!sigHeader.startsWith("sha256=")) return false;
    const expectedHex = sigHeader.slice(7).toLowerCase();
    const key = await crypto.subtle.importKey(
        "raw",
        new TextEncoder().encode(appSecret),
        { name: "HMAC", hash: "SHA-256" },
        false,
        ["sign"]
    );
    const sig = new Uint8Array(await crypto.subtle.sign("HMAC", key, rawBytes));
    const actualHex = Array.from(sig, (b) => b.toString(16).padStart(2, "0")).join("");
    if (actualHex.length !== expectedHex.length) return false;
    let diff = 0;
    for (let i = 0; i < actualHex.length; i++) {
        diff |= actualHex.charCodeAt(i) ^ expectedHex.charCodeAt(i);
    }
    return diff === 0;
}

function pemToArrayBuffer(pem) {
    const b64 = pem
        .replace(/-----BEGIN PRIVATE KEY-----/g, "")
        .replace(/-----END PRIVATE KEY-----/g, "")
        .replace(/\s+/g, "");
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
    try {
        return JSON.parse(str || "{}");
    } catch {
        return {};
    }
}

function formatAddress(a) {
    return [
        a.name,
        a.phone,
        a.address,
        a.post_office ? `PO: ${a.post_office}` : "",
        `${a.district || ""}${a.pincode ? " - " + a.pincode : ""}`,
        a.state,
    ]
        .filter(Boolean)
        .join("\n");
}