const { randomBytes } = require("node:crypto");

const PAYMENT_PREFIX = "bunny-payment:";
const ORDER_TRACKING_PREFIX = "bunny-tracking-order:";
const CODE_TRACKING_PREFIX = "bunny-tracking-code:";
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const CODE_PATTERN = /^[A-HJ-NP-Z2-9]{12}$/;
const ORDER_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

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

function parseBody(event) {
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body || "", "base64").toString("utf8")
    : event.body || "{}";
  return JSON.parse(raw);
}

function createTrackingCode() {
  return Array.from(randomBytes(12), (byte) => CODE_ALPHABET[byte & 31]).join("");
}

function normalizeCep(value) {
  if (value === undefined || value === null || value === "") {
    return { valid: true, value: null };
  }
  if (typeof value !== "string") return { valid: false, value: null };

  const digits = value.replace(/\D/g, "");
  return digits.length === 8
    ? { valid: true, value: digits }
    : { valid: true, value: null }; // CEP opcional: incompleto conta como não informado
}

async function readEntry(store, key) {
  return store.getWithMetadata(key, {
    consistency: "strong",
    type: "json",
  });
}

function publicTrackingRecord(record) {
  return {
    tracking_code: record.tracking_code,
    cep: record.cep,
    status: "preparing",
  };
}

async function readPaidPayment(store, transactionId) {
  const payment = await readEntry(store, `${PAYMENT_PREFIX}${transactionId}`);
  return payment && payment.data ? payment.data : null;
}

async function ensureCodeIndex(store, record) {
  const key = `${CODE_TRACKING_PREFIX}${record.tracking_code}`;
  const result = await store.setJSON(key, {
    transaction_id: record.transaction_id,
  }, { onlyIfNew: true });

  if (result.modified) return;

  const existing = await readEntry(store, key);
  if (!existing || !existing.data || existing.data.transaction_id !== record.transaction_id) {
    throw new Error("Tracking code index conflict.");
  }
}

async function getOrCreateTrackingRecord(store, transactionId, orderId, cep) {
  const orderKey = `${ORDER_TRACKING_PREFIX}${transactionId}`;
  const existing = await readEntry(store, orderKey);
  if (existing && existing.data) {
    if (existing.data.order_id !== orderId) {
      throw new Error("Tracking record order mismatch.");
    }
    await ensureCodeIndex(store, existing.data);
    return existing.data;
  }

  for (let attempt = 0; attempt < 5; attempt += 1) {
    const record = {
      transaction_id: transactionId,
      order_id: orderId,
      tracking_code: createTrackingCode(),
      cep,
      status: "preparing",
      created_at: new Date().toISOString(),
    };
    const codeKey = `${CODE_TRACKING_PREFIX}${record.tracking_code}`;
    const index = await store.setJSON(codeKey, {
      transaction_id: transactionId,
    }, { onlyIfNew: true });
    if (!index.modified) continue;

    let saved;
    try {
      saved = await store.setJSON(orderKey, record, { onlyIfNew: true });
    } catch (error) {
      await store.delete(codeKey);
      throw error;
    }

    if (saved.modified) return record;

    await store.delete(codeKey);
    const winner = await readEntry(store, orderKey);
    if (winner && winner.data) {
      if (winner.data.order_id !== orderId) {
        throw new Error("Tracking record order mismatch.");
      }
      await ensureCodeIndex(store, winner.data);
      return winner.data;
    }
  }

  throw new Error("Could not allocate a unique tracking code.");
}

function createTrackingHandlers({ getStore }) {
  async function register(event) {
    if (event.httpMethod !== "POST") {
      return jsonResponse(405, { error: "Método não permitido." });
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

    const transactionId = typeof payload.transaction_id === "string"
      ? payload.transaction_id.trim()
      : "";
    const orderId = typeof payload.order_id === "string" ? payload.order_id.trim() : "";
    const cep = normalizeCep(payload.cep);

    if (!transactionId || transactionId.length > 200) {
      return jsonResponse(400, { error: "Identificador do pagamento inválido." });
    }
    if (!ORDER_ID_PATTERN.test(orderId)) {
      return jsonResponse(400, { error: "Identificador do pedido inválido." });
    }
    if (!cep.valid) {
      return jsonResponse(400, { error: "CEP inválido." });
    }

    try {
      const store = await getStore(event);
      const payment = await readPaidPayment(store, transactionId);
      if (!payment) return jsonResponse(404, { error: "Pedido não encontrado." });
      if (payment.order_id !== orderId) {
        return jsonResponse(403, { error: "O pedido não corresponde ao pagamento." });
      }
      if (payment.status !== "PAID" || payment.order_status !== "paid") {
        return jsonResponse(409, { error: "O pagamento ainda não foi confirmado." });
      }

      const record = await getOrCreateTrackingRecord(store, transactionId, orderId, cep.value);
      return jsonResponse(200, publicTrackingRecord(record));
    } catch (error) {
      console.error("[Tracking] Falha ao registrar acompanhamento.", error.name || "Error");
      return jsonResponse(503, { error: "Não foi possível preparar a consulta do pedido." });
    }
  }

  async function lookup(event) {
    if (event.httpMethod !== "GET") {
      return jsonResponse(405, { error: "Método não permitido." });
    }

    const code = event.queryStringParameters && event.queryStringParameters.code;
    if (typeof code !== "string" || !CODE_PATTERN.test(code.trim().toUpperCase())) {
      return jsonResponse(400, { error: "Código de acompanhamento inválido." });
    }

    try {
      const store = await getStore(event);
      const normalizedCode = code.trim().toUpperCase();
      const index = await readEntry(store, `${CODE_TRACKING_PREFIX}${normalizedCode}`);
      if (!index || !index.data || typeof index.data.transaction_id !== "string") {
        return jsonResponse(404, { error: "Pedido não encontrado para este código." });
      }

      const transactionId = index.data.transaction_id;
      const payment = await readPaidPayment(store, transactionId);
      if (!payment || payment.status !== "PAID" || payment.order_status !== "paid") {
        return jsonResponse(404, { error: "Pedido não encontrado para este código." });
      }

      const entry = await readEntry(store, `${ORDER_TRACKING_PREFIX}${transactionId}`);
      if (!entry || !entry.data || entry.data.tracking_code !== normalizedCode) {
        console.error("[Tracking] Índice de código sem registro correspondente.");
        return jsonResponse(503, { error: "Não foi possível consultar este pedido." });
      }

      return jsonResponse(200, publicTrackingRecord(entry.data));
    } catch (error) {
      console.error("[Tracking] Falha ao consultar acompanhamento.", error.name || "Error");
      return jsonResponse(503, { error: "Não foi possível consultar o pedido." });
    }
  }

  return { register, lookup };
}

module.exports = {
  CODE_PATTERN,
  createTrackingCode,
  createTrackingHandlers,
  normalizeCep,
};
