const { createHash, createHmac, timingSafeEqual } = require("node:crypto");

const API_BASE = "https://app.horizonpags.com/api/v1";
const DESVIA_API_BASE = "https://desviaai.com";
const RECEIPT_PREFIX = "desvia-receipt:";
const RECEIPT_MAX_BYTES = 3 * 1024 * 1024;
const RECEIPT_MAX_ATTEMPTS = 5;
// A Netlify encerra funções após ~10 s, então a auditoria precisa responder antes disso.
const RECEIPT_TIMEOUT_MS = 8000;
// Mesmo armazenamento/prefixo usado pelo rastreio (tracking-core.js) para ler pedidos pagos.
const PAYMENT_PREFIX = "bunny-payment:";
const PAYMENT_ATTEMPT_PREFIX = "horizon-payment-attempt:";
const PAYMENT_STORE_NAME = "bunny-payment-orders";
const WEBHOOK_PREFIX = "horizon-webhook:";
const MAIN_OFFERS = Object.freeze({
  "main-gratis-none": 9790,
  "main-gratis-bump1": 11780,
  "main-gratis-bump2": 12780,
  "main-gratis-bump3": 12780,
  "main-gratis-bump1-bump2": 14770,
  "main-gratis-bump1-bump3": 14770,
  "main-gratis-bump2-bump3": 15770,
  "main-gratis-bump1-bump2-bump3": 17760,
  "main-expresso-none": 10635,
  "main-expresso-bump1": 12625,
  "main-expresso-bump2": 13625,
  "main-expresso-bump3": 13625,
  "main-expresso-bump1-bump2": 15615,
  "main-expresso-bump1-bump3": 15615,
  "main-expresso-bump2-bump3": 16615,
  "main-expresso-bump1-bump2-bump3": 18605,
});
const UPSELLS = Object.freeze({
  nf: { amountCents: 2415, description: "Upsell NF" },
  delivery: { amountCents: 1805, description: "Upsell entrega prioritária" },
});

function jsonResponse(statusCode, value) {
  return {
    statusCode,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
    body: JSON.stringify(value),
  };
}

function safeEqual(left, right) {
  const a = Buffer.from(String(left || ""));
  const b = Buffer.from(String(right || ""));
  return a.length > 0 && a.length === b.length && timingSafeEqual(a, b);
}

function amountInCents(value) {
  const amount = typeof value === "number" ? value : Number(value);
  return Number.isFinite(amount) && amount > 0 ? Math.round(amount * 100) : null;
}

function redactStorageErrorText(value, env, additionalSecrets = []) {
  let text = String(value || "");
  const secrets = [env.NETLIFY_BLOBS_API_TOKEN, ...additionalSecrets]
    .filter((secret) => typeof secret === "string" && secret.length > 0);

  for (const secret of secrets) {
    text = text.split(secret).join("[REDACTED]");
  }

  return text.replace(/(Bearer\s+)[^\s,;]+/gi, "$1[REDACTED]");
}

function safeStorageErrorDetails(error, env, additionalSecrets = []) {
  const stack = error && typeof error.stack === "string"
    ? error.stack.split(/\r?\n/).slice(0, 4).join("\n")
    : "";
  return {
    errorName: error && typeof error.name === "string" ? error.name : "Error",
    errorMessage: redactStorageErrorText(error && error.message, env, additionalSecrets),
    errorStack: redactStorageErrorText(stack, env, additionalSecrets),
  };
}

function createPaymentStoreGetter({ getStore, env = process.env }) {
  return async function getPaymentStore(event) {
    const headers = event && event.headers;
    const siteID = headers && headers["x-nf-site-id"];
    const token = env.NETLIFY_BLOBS_API_TOKEN;

    if (typeof siteID !== "string" || !siteID.trim()) {
      const error = new Error("Netlify did not provide the site ID.");
      error.name = "MissingNetlifySiteIdError";
      throw error;
    }
    if (typeof token !== "string" || !token.trim()) {
      const error = new Error("NETLIFY_BLOBS_API_TOKEN is not configured.");
      error.name = "MissingNetlifyBlobsApiTokenError";
      throw error;
    }

    return getStore({
      name: PAYMENT_STORE_NAME,
      siteID,
      token,
      consistency: "strong",
    });
  };
}

function rawBody(event) {
  return event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64")
    : Buffer.from(event.body || "", "utf8");
}

function parseBody(event) {
  const text = rawBody(event).toString("utf8") || "{}";
  return JSON.parse(text);
}

function header(event, name) {
  const headers = (event && event.headers) || {};
  const wanted = name.toLowerCase();
  for (const key of Object.keys(headers)) {
    if (key.toLowerCase() === wanted) return headers[key];
  }
  return undefined;
}

function clientIp(event) {
  const direct = header(event, "x-nf-client-connection-ip");
  if (typeof direct === "string" && direct.trim()) return direct.trim();
  const forwarded = header(event, "x-forwarded-for");
  if (typeof forwarded === "string" && forwarded.trim()) return forwarded.split(",")[0].trim();
  return undefined;
}

function secretsOf(env) {
  return [env.HORIZON_API_KEY, env.HORIZON_WEBHOOK_SECRET, env.DESVIA_API_KEY];
}

// desvia.ai: registra um monitor para a cobrança gerada na Horizon (checkout externo).
// A desvia.ai consulta o status_url (este próprio site) por até 15 minutos.
// Falhas aqui nunca impedem o cliente de receber o PIX.
async function registerDesviaMonitor(fetchImpl, env, transactionId, amountCents) {
  const apiKey = env.DESVIA_API_KEY;
  const siteUrl = env.URL;
  if (!apiKey || !siteUrl || !transactionId || !Number.isInteger(amountCents)) return;

  let statusUrl;
  try {
    const url = new URL("/.netlify/functions/horizon-cashin", siteUrl);
    if (url.protocol !== "https:") return;
    url.searchParams.set("transaction_id", transactionId);
    statusUrl = url.toString();
  } catch {
    return;
  }

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await fetchImpl(`${DESVIA_API_BASE}/v1/payment-monitors`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "X-Workspace-Key": apiKey,
      },
      body: JSON.stringify({
        reference: transactionId,
        amount_cents: amountCents,
        status_url: statusUrl,
        status_field: "order_status",
      }),
      signal: controller.signal,
    });
    if (response.status === 429) {
      console.warn("[desvia.ai] Limite de monitores ativos atingido; cobrança não monitorada.");
    } else if (response.status !== 200 && response.status !== 201) {
      console.error("[desvia.ai] Não foi possível registrar o monitor.", response.status);
    }
  } catch (error) {
    console.error("[desvia.ai] Falha de comunicação ao registrar o monitor.", error.name || "Error");
  } finally {
    clearTimeout(timeout);
  }
}

async function findPayment(store, transactionId) {
  const entry = await store.getWithMetadata(`${PAYMENT_PREFIX}${transactionId}`, {
    consistency: "strong",
    type: "json",
  });
  if (!entry || !entry.data) return null;
  return entry;
}

async function markPaid(store, { transactionId, amountCents, paidAt }) {
  if (!transactionId || !Number.isInteger(amountCents)) return { kind: "invalid" };

  const key = `${PAYMENT_PREFIX}${transactionId}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const entry = await store.getWithMetadata(key, { consistency: "strong", type: "json" });
    if (!entry || !entry.data) return { kind: "missing" };

    const payment = entry.data;
    if (amountInCents(payment.value) !== amountCents) return { kind: "amount_mismatch" };
    if (payment.status === "PAID") return { kind: "duplicate" };

    const updated = {
      ...payment,
      status: "PAID",
      order_status: "paid",
      paid_at: typeof paidAt === "string" && paidAt ? paidAt : new Date().toISOString(),
      amount: amountCents / 100,
    };
    const result = await store.setJSON(key, updated, { onlyIfMatch: entry.etag });
    if (result.modified) return { kind: "updated" };
  }

  return { kind: "conflict" };
}

async function saveOrphan(store, { transactionId, amountCents, paidAt }) {
  await store.setJSON(
    `${WEBHOOK_PREFIX}${transactionId}`,
    {
      transaction_id: transactionId,
      amount_cents: amountCents,
      paid_at: paidAt || null,
      received_at: new Date().toISOString(),
    },
    { onlyIfNew: true },
  );
}

async function reconcileOrphan(store, transactionId, paymentValue) {
  const orphanKey = `${WEBHOOK_PREFIX}${transactionId}`;
  const orphan = await store.getWithMetadata(orphanKey, { consistency: "strong", type: "json" });
  if (!orphan || !orphan.data) return;

  if (orphan.data.amount_cents !== amountInCents(paymentValue)) {
    console.error("[Horizon] Webhook recebido com valor divergente.");
    await store.delete(orphanKey);
    return;
  }

  const result = await markPaid(store, {
    transactionId,
    amountCents: orphan.data.amount_cents,
    paidAt: orphan.data.paid_at,
  });
  if (result.kind === "updated" || result.kind === "duplicate") {
    await store.delete(orphanKey);
  }
}

async function updatePaymentAttempt(store, key, attempt, update) {
  try {
    await store.setJSON(key, { ...attempt, ...update, updated_at: new Date().toISOString() });
  } catch (error) {
    console.error("[Horizon] Não foi possível atualizar a tentativa de pagamento.", error.name || "Error");
  }
}

async function horizonRequest(fetchImpl, apiKey, path, { method = "GET", body, timeoutMs = 15000 } = {}) {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(`${API_BASE}${path}`, {
      method,
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json",
        "x-api-key": apiKey,
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: controller.signal,
    });
    const text = await response.text();
    let data = {};
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      data = {};
    }
    return { ok: response.ok, status: response.status, data };
  } finally {
    clearTimeout(timeout);
  }
}

function verifySignature(secret, body, signature) {
  if (typeof signature !== "string" || !signature.trim()) return false;
  const supplied = signature.trim().replace(/^sha256=/i, "").toLowerCase();
  const expected = createHmac("sha256", secret).update(body).digest("hex");
  return safeEqual(expected, supplied);
}

function createPaymentHandlers({ getStore, fetchImpl = fetch, env = process.env }) {
  async function syncWithHorizon(store, transactionId, entry) {
    const apiKey = env.HORIZON_API_KEY;
    if (!apiKey || entry.data.status === "PAID") return entry;
    try {
      const upstream = await horizonRequest(
        fetchImpl,
        apiKey,
        `/transactions/${encodeURIComponent(transactionId)}`,
        { timeoutMs: 8000 },
      );
      const data = upstream.data || {};
      if (!upstream.ok || String(data.status || "").toUpperCase() !== "PAID") return entry;
      const result = await markPaid(store, {
        transactionId,
        amountCents: Number(data.amountCents),
        paidAt: data.paidAt,
      });
      if (result.kind === "amount_mismatch") {
        console.error("[Horizon] Valor pago não corresponde à transação.");
        return entry;
      }
      return (await findPayment(store, transactionId)) || entry;
    } catch (error) {
      console.error("[Horizon] Falha ao consultar a transação na Horizon.", error.name || "Error");
      return entry;
    }
  }

  async function getTransactionStatus(event) {
    if (event.httpMethod !== "GET") {
      return jsonResponse(405, { error: "Método não permitido." });
    }

    const transactionId = event.queryStringParameters && event.queryStringParameters.transaction_id;
    if (typeof transactionId !== "string" || !transactionId.trim() || transactionId.length > 200) {
      return jsonResponse(400, { error: "Identificador do pagamento inválido." });
    }

    try {
      const store = await getStore(event);
      let entry = await findPayment(store, transactionId);
      if (!entry) return jsonResponse(404, { error: "Pagamento não encontrado." });
      entry = await syncWithHorizon(store, transactionId, entry);
      return jsonResponse(200, {
        id: transactionId,
        order_id: entry.data.order_id,
        status: entry.data.status,
        order_status: entry.data.order_status,
      });
    } catch (error) {
      console.error("[Horizon] Falha ao consultar o pagamento.", error.name || "Error");
      return jsonResponse(503, { error: "Não foi possível consultar o pagamento." });
    }
  }

  async function createTransaction(event) {
    if (event.httpMethod !== "POST") {
      return jsonResponse(405, { error: "Método não permitido." });
    }

    const apiKey = env.HORIZON_API_KEY;
    if (!apiKey) {
      return jsonResponse(500, { error: "Integração PIX não configurada." });
    }

    let payload;
    try {
      payload = parseBody(event);
    } catch {
      return jsonResponse(400, { error: "Corpo da requisição inválido." });
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return jsonResponse(400, { error: "Corpo da requisição inválido." });
    }

    const nome = typeof payload.nome === "string" ? payload.nome.trim() : "";
    const cpf = typeof payload.cpf === "string" ? payload.cpf.replace(/\D/g, "") : "";
    const email = typeof payload.email === "string" ? payload.email.trim() : "";
    const telefone = typeof payload.telefone === "string" ? payload.telefone.replace(/\D/g, "") : "";
    const orderId = typeof payload.orderId === "string" ? payload.orderId.trim() : "";
    const parentTransactionId = typeof payload.parentTransactionId === "string"
      ? payload.parentTransactionId.trim()
      : "";
    if (Object.prototype.hasOwnProperty.call(payload, "valor")) {
      return jsonResponse(400, { error: "Envie o identificador da oferta, não o valor." });
    }

    const hasUpsell = Object.prototype.hasOwnProperty.call(payload, "upsell");
    const hasMainOffer = Object.prototype.hasOwnProperty.call(payload, "offerId");
    if (hasUpsell === hasMainOffer) {
      return jsonResponse(400, { error: "Informe um único identificador de oferta." });
    }

    const upsellKey = payload.upsell;
    const upsell = typeof upsellKey === "string" && Object.prototype.hasOwnProperty.call(UPSELLS, upsellKey)
      ? UPSELLS[upsellKey]
      : null;
    const offerId = payload.offerId;
    const mainOfferCents = typeof offerId === "string" && Object.prototype.hasOwnProperty.call(MAIN_OFFERS, offerId)
      ? MAIN_OFFERS[offerId]
      : null;

    if (hasUpsell && !upsell) return jsonResponse(400, { error: "Tipo de upsell inválido." });
    if (hasMainOffer && mainOfferCents === null) {
      return jsonResponse(400, { error: "Identificador de oferta inválido." });
    }

    const amountCents = upsell ? upsell.amountCents : mainOfferCents;
    const descricao = upsell ? upsell.description : "Pedido principal";

    if (nome.length < 3) return jsonResponse(400, { error: "Nome inválido." });
    if (!/^\d{11}$/.test(cpf)) return jsonResponse(400, { error: "CPF inválido." });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || email.length > 255) {
      return jsonResponse(400, { error: "E-mail inválido." });
    }
    if (!/^\d{10,11}$/.test(telefone)) return jsonResponse(400, { error: "Telefone inválido." });
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(orderId)) {
      return jsonResponse(400, { error: "Identificador do pedido inválido." });
    }
    if (upsell && (!parentTransactionId || parentTransactionId.length > 200)) {
      return jsonResponse(400, { error: "Pedido principal inválido para este adicional." });
    }
    if (!upsell && Object.prototype.hasOwnProperty.call(payload, "parentTransactionId")) {
      return jsonResponse(400, { error: "Pedido principal inesperado." });
    }
    if (!Number.isInteger(amountCents) || amountCents < 100) {
      return jsonResponse(400, { error: "Valor inválido." });
    }

    const offerKey = upsell ? `upsell:${upsellKey}` : `main:${offerId}`;
    const idempotencyId = createHash("sha256").update(`${orderId}:${offerKey}`).digest("hex");
    const attemptKey = `${PAYMENT_ATTEMPT_PREFIX}${idempotencyId}`;
    const attempt = {
      order_id: orderId,
      offer_key: offerKey,
      idempotency_id: idempotencyId,
      status: "CREATING",
      value: amountCents / 100,
      created_at: new Date().toISOString(),
    };

    let store;
    try {
      store = await getStore(event);
      if (upsell) {
        const parent = await findPayment(store, parentTransactionId);
        if (!parent || parent.data.status !== "PAID" || parent.data.order_id !== orderId) {
          return jsonResponse(403, { error: "O pagamento principal não foi confirmado para este pedido." });
        }
      }
      const saved = await store.setJSON(attemptKey, attempt, { onlyIfNew: true });
      if (!saved.modified) {
        const previous = await store.getWithMetadata(attemptKey, { consistency: "strong", type: "json" });
        if (previous && previous.data && previous.data.status === "COMPLETED" && previous.data.response) {
          return jsonResponse(200, previous.data.response);
        }
        if (previous && previous.data && previous.data.status === "TRANSACTION_CREATED" && previous.data.response) {
          const responseData = previous.data.response;
          const payment = {
            transaction_id: responseData.id,
            order_id: orderId,
            status: "PENDING",
            order_status: "waiting_payment",
            value: responseData.value,
            acquirer_used: null,
            gateway: "horizon",
            created_at: previous.data.created_at,
          };
          try {
            const savedPayment = await store.setJSON(`${PAYMENT_PREFIX}${responseData.id}`, payment, { onlyIfNew: true });
            if (!savedPayment.modified && !(await findPayment(store, responseData.id))) {
              throw new Error("Could not persist recovered payment state.");
            }
            await reconcileOrphan(store, responseData.id, responseData.value);
            await store.setJSON(attemptKey, {
              ...previous.data,
              status: "COMPLETED",
              updated_at: new Date().toISOString(),
            });
            await registerDesviaMonitor(fetchImpl, env, responseData.id, amountInCents(responseData.value));
            return jsonResponse(200, responseData);
          } catch (error) {
            console.error("[Horizon] Não foi possível recuperar uma transação criada.", error.name || "Error");
            return jsonResponse(503, { error: "O PIX foi criado, mas não foi possível concluir o registro. Contate o suporte antes de tentar novamente." });
          }
        }
        return jsonResponse(409, {
          error: "Este pedido já tem uma solicitação de pagamento em andamento. Aguarde a confirmação antes de tentar novamente.",
        });
      }
    } catch (error) {
      console.error("[Horizon] Não foi possível preparar o armazenamento.", safeStorageErrorDetails(error, env, secretsOf(env)));
      return jsonResponse(503, { error: "Não foi possível registrar o pagamento. Tente novamente." });
    }

    const customer = { name: nome, email, document: cpf, phone: telefone };
    const ip = clientIp(event);
    if (ip) customer.ip = ip;
    const horizonBody = {
      amountCents,
      description: descricao,
      externalRef: `${orderId}:${offerKey}`,
      customer,
    };

    let upstream;
    try {
      upstream = await horizonRequest(fetchImpl, apiKey, "/transactions", { method: "POST", body: horizonBody });
    } catch (error) {
      console.error("[Horizon] Falha de comunicação.", error.name || "Error");
      await updatePaymentAttempt(store, attemptKey, attempt, { status: "UNKNOWN" });
      return jsonResponse(502, { error: "Não foi possível gerar o PIX." });
    }

    if (!upstream.ok) {
      const upstreamError = upstream.data && upstream.data.error ? upstream.data.error : {};
      const code = typeof upstreamError.code === "string" ? upstreamError.code : "";
      const message = typeof upstreamError.message === "string" ? upstreamError.message.slice(0, 300) : "";
      console.error("[Horizon] API recusou a criação da transação.", upstream.status, code, message);
      // A Horizon respondeu com erro: a cobrança não foi criada, então libera uma nova tentativa.
      let released = false;
      try {
        await store.delete(attemptKey);
        released = true;
      } catch {}
      if (!released) {
        await updatePaymentAttempt(store, attemptKey, attempt, { status: "REJECTED", upstream_status: upstream.status });
      }
      return jsonResponse(502, { error: "Não foi possível gerar o PIX." });
    }

    const data = upstream.data || {};
    const transactionId = data.id != null ? String(data.id) : "";
    const pixCode = data.pix && typeof data.pix.code === "string" ? data.pix.code.trim() : "";
    const qrCode = data.pix && typeof data.pix.qrCodeDataUrl === "string" && data.pix.qrCodeDataUrl.startsWith("data:image/")
      ? data.pix.qrCodeDataUrl
      : null;
    if (!transactionId || !pixCode || Number(data.amountCents) !== amountCents) {
      console.error("[Horizon] Resposta incompleta ou valor divergente ao criar transação.");
      await updatePaymentAttempt(store, attemptKey, attempt, {
        status: "INVALID_RESPONSE",
        transaction_id: transactionId || null,
      });
      return jsonResponse(502, { error: "Resposta inválida ao gerar o PIX." });
    }

    const responseData = {
      id: transactionId,
      pix: pixCode,
      qr_code: qrCode,
      value: amountCents / 100,
      status: "PENDING",
      acquirer_used: null,
    };
    await updatePaymentAttempt(store, attemptKey, attempt, {
      status: "TRANSACTION_CREATED",
      transaction_id: transactionId,
      response: responseData,
    });

    try {
      const payment = {
        transaction_id: transactionId,
        order_id: orderId,
        status: "PENDING",
        order_status: "waiting_payment",
        value: amountCents / 100,
        acquirer_used: null,
        gateway: "horizon",
        created_at: new Date().toISOString(),
      };
      const saved = await store.setJSON(`${PAYMENT_PREFIX}${transactionId}`, payment, { onlyIfNew: true });
      if (!saved.modified && !(await findPayment(store, transactionId))) {
        throw new Error("Could not persist payment state.");
      }
      await reconcileOrphan(store, transactionId, payment.value);
      await updatePaymentAttempt(store, attemptKey, attempt, {
        status: "COMPLETED",
        transaction_id: transactionId,
        response: responseData,
      });
    } catch (error) {
      await updatePaymentAttempt(store, attemptKey, attempt, {
        status: "TRANSACTION_CREATED",
        transaction_id: transactionId,
        response: responseData,
        persistence_error: error.name || "Error",
      });
      console.error("[Horizon] Não foi possível registrar a transação.", error.name || "Error");
      return jsonResponse(503, { error: "Não foi possível registrar o pagamento. Tente novamente." });
    }

    await registerDesviaMonitor(fetchImpl, env, transactionId, amountCents);
    return jsonResponse(200, responseData);
  }

  async function receiveWebhook(event) {
    if (event.httpMethod !== "POST") {
      return jsonResponse(405, { error: "Método não permitido." });
    }

    const secret = env.HORIZON_WEBHOOK_SECRET;
    if (!secret) return jsonResponse(503, { error: "Webhook não configurado." });

    const body = rawBody(event);
    if (!verifySignature(secret, body, header(event, "x-webhook-signature"))) {
      return jsonResponse(401, { error: "Assinatura do webhook inválida." });
    }

    let payload;
    try {
      payload = JSON.parse(body.toString("utf8"));
    } catch {
      return jsonResponse(400, { error: "Corpo da requisição inválido." });
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return jsonResponse(400, { error: "Corpo da requisição inválido." });
    }

    const eventName = payload.event || header(event, "x-webhook-event");
    const data = payload.data && typeof payload.data === "object" ? payload.data : {};
    if (eventName !== "transaction.paid" || String(data.status || "").toUpperCase() !== "PAID") {
      return jsonResponse(200, { received: true, ignored: true });
    }

    const transactionId = typeof data.id === "string" || typeof data.id === "number" ? String(data.id) : "";
    const amountCents = Number(data.amountCents);
    if (!transactionId || transactionId.length > 200 || !Number.isInteger(amountCents) || amountCents <= 0) {
      return jsonResponse(400, { error: "Evento de pagamento inválido." });
    }
    const paid = { transactionId, amountCents, paidAt: typeof data.paidAt === "string" ? data.paidAt : null };

    try {
      const store = await getStore(event);
      let result = await markPaid(store, paid);
      if (result.kind === "missing") {
        await saveOrphan(store, paid);
        result = await markPaid(store, paid);
      }
      if (result.kind === "updated" || result.kind === "duplicate") {
        await store.delete(`${WEBHOOK_PREFIX}${transactionId}`);
        return jsonResponse(200, { received: true, processed: result.kind === "updated" });
      }
      if (result.kind === "amount_mismatch") {
        console.error("[Horizon] Valor do webhook não corresponde à transação.");
        return jsonResponse(200, { received: true, processed: false });
      }
      if (result.kind === "missing") {
        return jsonResponse(200, { received: true, queued: true });
      }
      return jsonResponse(503, { error: "Não foi possível atualizar o pedido." });
    } catch (error) {
      console.error("[Horizon] Falha ao registrar o webhook.", error.name || "Error");
      return jsonResponse(503, { error: "Não foi possível atualizar o pedido." });
    }
  }

  // desvia.ai: auditoria Anti-Desvio do comprovante enviado pelo cliente.
  // O comprovante nunca marca o pedido como pago: a confirmação continua vindo da Horizon.
  async function verifyReceipt(event) {
    if (event.httpMethod !== "POST") {
      return jsonResponse(405, { error: "Método não permitido." });
    }

    const apiKey = env.DESVIA_API_KEY;
    if (!apiKey) return jsonResponse(503, { error: "O envio de comprovante está indisponível no momento." });

    let payload;
    try {
      payload = parseBody(event);
    } catch {
      return jsonResponse(400, { error: "Não foi possível ler o arquivo enviado." });
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return jsonResponse(400, { error: "Não foi possível ler o arquivo enviado." });
    }

    const transactionId = typeof payload.transaction_id === "string" ? payload.transaction_id.trim() : "";
    if (!transactionId || transactionId.length > 200) {
      return jsonResponse(400, { error: "Pagamento não identificado." });
    }
    const file = typeof payload.file_base64 === "string" ? payload.file_base64 : "";
    const match = /^data:(image\/png|image\/jpeg|image\/webp|application\/pdf);base64,([A-Za-z0-9+/]+={0,2})$/.exec(file);
    if (!match) {
      return jsonResponse(400, { error: "Envie o comprovante em imagem (PNG, JPG ou WEBP) ou PDF." });
    }
    if (Math.floor((match[2].length * 3) / 4) > RECEIPT_MAX_BYTES) {
      return jsonResponse(400, { error: "O arquivo é muito grande. Envie um arquivo de até 3 MB." });
    }
    const fileName = typeof payload.file_name === "string"
      ? payload.file_name.replace(/[^\w.\- ]/g, "").trim().slice(0, 100)
      : "";

    let store;
    let entry;
    try {
      store = await getStore(event);
      entry = await findPayment(store, transactionId);
      if (!entry) return jsonResponse(404, { error: "Pagamento não encontrado." });
      if (entry.data.status === "PAID") return jsonResponse(200, { accepted: true, paid: true });

      const receiptKey = `${RECEIPT_PREFIX}${transactionId}`;
      const previous = await store.getWithMetadata(receiptKey, { consistency: "strong", type: "json" });
      const count = previous && previous.data && Number.isInteger(previous.data.count) ? previous.data.count : 0;
      if (count >= RECEIPT_MAX_ATTEMPTS) {
        return jsonResponse(429, { error: "Limite de envios atingido para este pagamento. Fale com o suporte." });
      }
      await store.setJSON(receiptKey, {
        ...(previous && previous.data ? previous.data : {}),
        transaction_id: transactionId,
        count: count + 1,
        updated_at: new Date().toISOString(),
      });
    } catch (error) {
      console.error("[desvia.ai] Falha ao preparar o envio do comprovante.", error.name || "Error");
      return jsonResponse(503, { error: "Não foi possível enviar o comprovante agora. Tente novamente." });
    }

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), RECEIPT_TIMEOUT_MS);
    let result;
    try {
      const response = await fetchImpl(`${DESVIA_API_BASE}/v1/receipts/verify`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Accept: "application/json",
          "X-Workspace-Key": apiKey,
        },
        body: JSON.stringify({
          tx_id: transactionId,
          expected_amount_cents: amountInCents(entry.data.value),
          file_base64: file,
          file_name: fileName || "comprovante",
          check_gateway: true,
        }),
        signal: controller.signal,
      });
      const text = await response.text();
      try {
        result = text ? JSON.parse(text) : {};
      } catch {
        result = {};
      }
      if (!response.ok || !result || result.success !== true) {
        console.error("[desvia.ai] Auditoria do comprovante recusada.", response.status);
        return jsonResponse(502, { error: "Não foi possível conferir o comprovante agora. Tente novamente." });
      }
    } catch (error) {
      console.error("[desvia.ai] Falha de comunicação na auditoria do comprovante.", error.name || "Error");
      return jsonResponse(502, { error: "Não foi possível conferir o comprovante agora. Tente novamente." });
    } finally {
      clearTimeout(timeout);
    }

    const accepted = result.redirect_allowed === true;
    try {
      const receiptKey = `${RECEIPT_PREFIX}${transactionId}`;
      const current = await store.getWithMetadata(receiptKey, { consistency: "strong", type: "json" });
      await store.setJSON(receiptKey, {
        ...(current && current.data ? current.data : {}),
        last: {
          receipt_id: result.receipt_id != null ? result.receipt_id : null,
          validation_status: typeof result.validation_status === "string" ? result.validation_status : null,
          redirect_allowed: accepted,
          fraud_score: typeof result.fraud_score === "number" ? result.fraud_score : null,
          gateway_status: typeof result.gateway_status === "string" ? result.gateway_status : null,
          checked_at: new Date().toISOString(),
        },
      });
    } catch (error) {
      console.error("[desvia.ai] Não foi possível salvar o resultado do comprovante.", error.name || "Error");
    }

    // Confirma o pagamento direto na Horizon (fonte oficial do status).
    const synced = await syncWithHorizon(store, transactionId, entry);
    const paid = synced.data.status === "PAID";

    if (!accepted && !paid) {
      return jsonResponse(200, {
        accepted: false,
        paid: false,
        error: "Não conseguimos validar este comprovante. Confira se é o comprovante deste PIX e envie novamente.",
      });
    }
    return jsonResponse(200, { accepted: true, paid });
  }

  return { createTransaction, getTransactionStatus, receiveWebhook, verifyReceipt };
}

module.exports = {
  API_BASE,
  createPaymentHandlers,
  createPaymentStoreGetter,
  verifySignature,
};
