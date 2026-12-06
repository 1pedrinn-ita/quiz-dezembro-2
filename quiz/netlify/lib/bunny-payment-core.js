const { randomUUID, timingSafeEqual } = require("node:crypto");

const API_URL = "https://app.bunnypagamentos.com/api/v1/cashin";
const PAYMENT_PREFIX = "bunny-payment:";
const PAYMENT_ATTEMPT_PREFIX = "bunny-payment-attempt:";
const PAYMENT_STORE_NAME = "bunny-payment-orders";
const WEBHOOK_PREFIX = "bunny-webhook:";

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

function requestBody(event) {
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : event.body || "{}";
  return JSON.parse(raw);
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

function webhookConfig(env) {
  const secret = env.BUNNY_WEBHOOK_TOKEN || "";
  const postback = env.BUNNY_POSTBACK_URL || "";

  if (secret.length < 32 || !postback) return null;

  try {
    const url = new URL(postback);
    if (url.protocol !== "https:" || url.username || url.password) return null;
    if (!safeEqual(url.searchParams.get("token"), secret)) return null;
    return { postback: url.toString(), secret };
  } catch {
    return null;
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

async function markPaid(store, payload) {
  const transactionId = String(payload.transaction_id || "");
  const eventAmount = amountInCents(payload.amount);
  if (!transactionId || eventAmount === null) return { kind: "invalid" };

  const key = `${PAYMENT_PREFIX}${transactionId}`;
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const entry = await store.getWithMetadata(key, {
      consistency: "strong",
      type: "json",
    });
    if (!entry || !entry.data) return { kind: "missing" };

    const payment = entry.data;
    if (amountInCents(payment.value) !== eventAmount) return { kind: "amount_mismatch" };
    if (payment.status === "PAID") return { kind: "duplicate" };

    const updated = {
      ...payment,
      status: "PAID",
      order_status: "paid",
      paid_at: new Date().toISOString(),
      amount: Number(payload.amount),
      acquirer_used: typeof payload.acquirer === "string" ? payload.acquirer : payment.acquirer_used,
    };
    const result = await store.setJSON(key, updated, { onlyIfMatch: entry.etag });
    if (result.modified) return { kind: "updated" };
  }

  return { kind: "conflict" };
}

async function saveOrphan(store, payload) {
  const transactionId = String(payload.transaction_id || "");
  const amount = amountInCents(payload.amount);
  if (!transactionId || amount === null) return false;

  await store.setJSON(
    `${WEBHOOK_PREFIX}${transactionId}`,
    {
      transaction_id: transactionId,
      amount: Number(payload.amount),
      acquirer: typeof payload.acquirer === "string" ? payload.acquirer : null,
      received_at: new Date().toISOString(),
    },
    { onlyIfNew: true },
  );
  return true;
}

async function reconcileOrphan(store, transactionId, paymentValue) {
  const orphanKey = `${WEBHOOK_PREFIX}${transactionId}`;
  const orphan = await store.getWithMetadata(orphanKey, {
    consistency: "strong",
    type: "json",
  });
  if (!orphan || !orphan.data) return;

  if (amountInCents(orphan.data.amount) !== amountInCents(paymentValue)) {
    console.error("[Bunny Pay] Webhook recebido com valor divergente.");
    await store.delete(orphanKey);
    return;
  }

  const result = await markPaid(store, {
    transaction_id: transactionId,
    amount: orphan.data.amount,
    acquirer: orphan.data.acquirer,
  });
  if (result.kind === "updated" || result.kind === "duplicate") {
    await store.delete(orphanKey);
  }
}

async function updatePaymentAttempt(store, key, attempt, update) {
  try {
    await store.setJSON(key, {
      ...attempt,
      ...update,
      updated_at: new Date().toISOString(),
    });
  } catch (error) {
    console.error("[Bunny Pay] Não foi possível atualizar a tentativa de pagamento.", error.name || "Error");
  }
}

function redactStorageErrorText(value, env, additionalSecrets = []) {
  let text = String(value || "");
  const secrets = [
    env.NETLIFY_BLOBS_API_TOKEN,
    env.BUNNY_API_KEY,
    env.BUNNY_WEBHOOK_TOKEN,
    env.BUNNY_POSTBACK_URL,
    ...additionalSecrets,
  ].filter((secret) => typeof secret === "string" && secret.length > 0);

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

function siteIDHeaderDiagnostics(event) {
  const headers = event && event.headers;
  const siteID = headers && headers["x-nf-site-id"];
  const siteIDDefined = typeof siteID === "string" && Boolean(siteID.trim());

  return {
    siteIDHeaderPresent: Boolean(headers && Object.prototype.hasOwnProperty.call(headers, "x-nf-site-id")),
    siteIDLength: typeof siteID === "string" ? siteID.length : 0,
    siteIDState: siteIDDefined ? "defined" : "empty",
  };
}

function createPaymentStoreGetter({ getStore, env = process.env }) {
  return async function getPaymentStore(event, onGetStoreStart) {
    const headers = event && event.headers;
    const siteID = headers && headers["x-nf-site-id"];
    const token = env.NETLIFY_BLOBS_API_TOKEN;

    console.info("[Bunny Pay] Netlify site ID header status.", siteIDHeaderDiagnostics(event));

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
    }, onGetStoreStart);
  };
}

function createPaymentHandlers({ getStore, fetchImpl = fetch, env = process.env }) {
  async function createTransaction(event) {
    if (event.httpMethod !== "POST") {
      return jsonResponse(405, { error: "Método não permitido." });
    }

    const query = event.queryStringParameters || {};
    if (query["blobs-diagnostic"] === "2") {
      let getStoreStarted = false;
      try {
        const store = await getStore(event, () => {
          getStoreStarted = true;
        });
        return jsonResponse(200, {
          getStoreStarted,
          storeReturned: Boolean(store),
        });
      } catch (error) {
        const siteID = event.headers && event.headers["x-nf-site-id"];
        const details = safeStorageErrorDetails(error, env, [siteID]);
        return jsonResponse(200, {
          getStoreStarted,
          storeReturned: false,
          errorMessage: details.errorMessage,
          stack: details.errorStack,
        });
      }
    }

    if (query["blobs-diagnostic"] === "3") {
      let setJSONStarted = false;
      try {
        const store = await getStore(event);
        const timestamp = Date.now();
        const diagnosticKey = `diagnostic-test-${timestamp}-${randomUUID()}`;
        setJSONStarted = true;
        const result = await store.setJSON(
          diagnosticKey,
          { diagnostic: "blobs-write-test", timestamp },
          { onlyIfNew: true },
        );
        if (!result || !result.modified) {
          throw new Error("Diagnostic write was not created.");
        }
        return jsonResponse(200, {
          setJSONStarted,
          setJSONSuccess: true,
          error: null,
        });
      } catch (error) {
        const siteID = event.headers && event.headers["x-nf-site-id"];
        const details = safeStorageErrorDetails(error, env, [siteID]);
        return jsonResponse(200, {
          setJSONStarted,
          setJSONSuccess: false,
          error: {
            message: details.errorMessage,
            stack: details.errorStack,
          },
        });
      }
    }

    const apiKey = env.BUNNY_API_KEY;
    const hook = webhookConfig(env);
    if (!apiKey || !hook) {
      return jsonResponse(500, { error: "Integração PIX não configurada." });
    }

    let payload;
    try {
      payload = requestBody(event);
    } catch {
      return jsonResponse(400, { error: "Corpo da requisição inválido." });
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return jsonResponse(400, { error: "Corpo da requisição inválido." });
    }

    const nome = typeof payload.nome === "string" ? payload.nome.trim() : "";
    const cpf = typeof payload.cpf === "string" ? payload.cpf.replace(/\D/g, "") : "";
    const valor = amountInCents(payload.valor) === null ? null : Number(payload.valor);
    const device = ["android", "ios", "web"].includes(payload.device) ? payload.device : "web";
    const descricao = typeof payload.descricao === "string" && payload.descricao.trim()
      ? payload.descricao.trim().slice(0, 120)
      : "Pedido via PIX";

    if (nome.length < 3) return jsonResponse(400, { error: "Nome inválido." });
    if (!/^\d{11}$/.test(cpf)) return jsonResponse(400, { error: "CPF inválido." });
    if (valor === null) return jsonResponse(400, { error: "Valor inválido." });

    const requestId = randomUUID();
    const attemptKey = `${PAYMENT_ATTEMPT_PREFIX}${requestId}`;
    const attempt = {
      request_id: requestId,
      status: "CREATING",
      value: valor,
      created_at: new Date().toISOString(),
    };
    let store;
    let storageStage = "getStore";
    try {
      console.info("[Bunny Pay] Storage preflight started.", {
        stage: storageStage,
        connectLambdaExecuted: false,
        storeName: PAYMENT_STORE_NAME,
      });
      store = await getStore(event);
      storageStage = "setJSON CREATING";
      console.info("[Bunny Pay] Storage attempt write started.", {
        stage: storageStage,
        connectLambdaExecuted: false,
        storeName: PAYMENT_STORE_NAME,
      });
      const saved = await store.setJSON(attemptKey, attempt, { onlyIfNew: true });
      if (!saved.modified) throw new Error("Could not persist payment attempt.");
    } catch (error) {
      console.error("[Bunny Pay] Não foi possível preparar o armazenamento.", {
        stage: storageStage,
        connectLambdaExecuted: false,
        storeName: PAYMENT_STORE_NAME,
        ...safeStorageErrorDetails(error, env),
      });
      return jsonResponse(503, { error: "Não foi possível registrar o pagamento. Tente novamente." });
    }

    const bunnyBody = { nome, cpf, valor, descricao, postback: hook.postback, device };
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 15000);

    let upstream;
    let data;
    try {
      upstream = await fetchImpl(API_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Apikey: apiKey },
        body: JSON.stringify(bunnyBody),
        signal: controller.signal,
      });
      const text = await upstream.text();
      data = text ? JSON.parse(text) : {};
    } catch (error) {
      console.error("[Bunny Pay] Falha de comunicação.", error.name || "Error");
      await updatePaymentAttempt(store, attemptKey, attempt, { status: "UNKNOWN" });
      return jsonResponse(502, { error: "Não foi possível gerar o PIX." });
    } finally {
      clearTimeout(timeout);
    }

    if (!upstream.ok) {
      console.error("[Bunny Pay] API recusou a criação da transação.", upstream.status);
      await updatePaymentAttempt(store, attemptKey, attempt, {
        status: "REJECTED",
        upstream_status: upstream.status,
      });
      return jsonResponse(502, { error: "Não foi possível gerar o PIX." });
    }

    const transactionId = data && data.id != null ? String(data.id) : "";
    const pix = data && typeof data.pix === "string" ? data.pix.trim() : "";
    const valueInCents = amountInCents(data && data.value);
    if (!transactionId || !pix || valueInCents === null) {
      console.error("[Bunny Pay] Resposta incompleta ao criar transação.");
      await updatePaymentAttempt(store, attemptKey, attempt, {
        status: "INVALID_RESPONSE",
        transaction_id: transactionId || null,
      });
      return jsonResponse(502, { error: "Resposta incompleta ao gerar o PIX." });
    }

    try {
      const payment = {
        transaction_id: transactionId,
        status: "PENDING",
        order_status: "waiting_payment",
        value: valueInCents / 100,
        acquirer_used: typeof data.acquirer_used === "string" ? data.acquirer_used : null,
        created_at: new Date().toISOString(),
      };
      const saved = await store.setJSON(`${PAYMENT_PREFIX}${transactionId}`, payment, { onlyIfNew: true });
      if (!saved.modified) {
        const existing = await findPayment(store, transactionId);
        if (!existing) throw new Error("Could not persist payment state.");
      }
      await reconcileOrphan(store, transactionId, payment.value);
    } catch (error) {
      await updatePaymentAttempt(store, attemptKey, attempt, {
        status: "PERSISTENCE_ERROR",
        transaction_id: transactionId,
      });
      console.error("[Bunny Pay] Não foi possível registrar a transação.", error.name || "Error");
      return jsonResponse(503, { error: "Não foi possível registrar o pagamento. Tente novamente." });
    }

    try {
      await store.delete(attemptKey);
    } catch (error) {
      console.error("[Bunny Pay] Não foi possível limpar a tentativa de pagamento.", error.name || "Error");
    }

    return jsonResponse(200, {
      id: transactionId,
      pix,
      value: valueInCents / 100,
      status: "PENDING",
      acquirer_used: typeof data.acquirer_used === "string" ? data.acquirer_used : null,
    });
  }

  async function receiveWebhook(event) {
    if (event.httpMethod !== "POST") {
      return jsonResponse(405, { error: "Método não permitido." });
    }

    const hook = webhookConfig(env);
    if (!hook) return jsonResponse(503, { error: "Webhook não configurado." });

    const suppliedToken = event.queryStringParameters && event.queryStringParameters.token;
    if (!safeEqual(suppliedToken, hook.secret)) {
      return jsonResponse(401, { error: "Webhook não autorizado." });
    }

    let payload;
    try {
      payload = requestBody(event);
    } catch {
      return jsonResponse(400, { error: "Corpo da requisição inválido." });
    }
    if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
      return jsonResponse(400, { error: "Corpo da requisição inválido." });
    }

    if (payload.event !== "transaction.paid" || String(payload.status).toUpperCase() !== "PAID") {
      return jsonResponse(200, { received: true, ignored: true });
    }

    const transactionId = typeof payload.transaction_id === "string" || typeof payload.transaction_id === "number"
      ? String(payload.transaction_id)
      : "";
    if (!transactionId || transactionId.length > 200 || amountInCents(payload.amount) === null) {
      return jsonResponse(400, { error: "Evento de pagamento inválido." });
    }

    try {
      const store = await getStore(event);
      let result = await markPaid(store, payload);
      if (result.kind === "missing") {
        await saveOrphan(store, payload);
        result = await markPaid(store, payload);
      }
      if (result.kind === "updated" || result.kind === "duplicate") {
        await store.delete(`${WEBHOOK_PREFIX}${transactionId}`);
        return jsonResponse(200, { received: true, processed: result.kind === "updated" });
      }
      if (result.kind === "amount_mismatch") {
        console.error("[Bunny Pay] Valor do webhook não corresponde à transação.");
        return jsonResponse(200, { received: true, processed: false });
      }
      if (result.kind === "missing") {
        return jsonResponse(200, { received: true, queued: true });
      }
      return jsonResponse(503, { error: "Não foi possível atualizar o pedido." });
    } catch (error) {
      console.error("[Bunny Pay] Falha ao registrar o webhook.", error.name || "Error");
      return jsonResponse(503, { error: "Não foi possível atualizar o pedido." });
    }
  }

  return { createTransaction, receiveWebhook };
}

module.exports = {
  API_URL,
  createPaymentHandlers,
  createPaymentStoreGetter,
  amountInCents,
  safeStorageErrorDetails,
  siteIDHeaderDiagnostics,
  safeEqual,
};
