(() => {
  const endpoint = "/.netlify/functions/horizon-cashin";
  const offers = new Set(["nf", "delivery"]);
  const storagePrefix = "upsell-pix:";
  const orderStorageKey = "olympikus-pedido";
  const currentOfferKey = "olympikus-upsell-current";
  const maxOrderAgeMs = 30 * 24 * 60 * 60 * 1000;
  let activeOffer = null;
  let activeOrder = null;
  let polling = false;
  let openingSequence = 0;

  const styles = document.createElement("style");
  styles.id = "upsell-checkout-modal-styles";
  styles.textContent = `
    #upsell-pix-dialog { width:min(92vw,460px); max-width:460px; max-height:90vh; padding:0; border:0; border-radius:20px; color:#182230; background:#fff; box-shadow:0 24px 80px #0007; }
    #upsell-pix-dialog::backdrop { background:#101820b8; backdrop-filter:blur(3px); }
    #upsell-pix-dialog .pix-shell { padding:24px; font:15px/1.45 system-ui,sans-serif; }
    #upsell-pix-dialog .pix-head { display:flex; align-items:center; justify-content:space-between; gap:16px; }
    #upsell-pix-dialog h2 { margin:0; color:#182230; font:800 22px/1.25 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; letter-spacing:0; text-transform:none; }
    #upsell-pix-dialog button { font:inherit; cursor:pointer; }
    #upsell-pix-dialog .pix-close { border:0; background:transparent; color:#455366; font-size:26px; line-height:1; }
    #upsell-pix-dialog .pix-amount { margin:18px 0; color:#142a42; font-size:24px; font-weight:800; text-align:center; }
    #upsell-pix-dialog .pix-qr { display:grid; min-height:220px; place-items:center; }
    #upsell-pix-dialog canvas { max-width:100%; height:auto; }
    #upsell-pix-dialog .pix-code { width:100%; min-height:88px; margin-top:14px; padding:12px; resize:vertical; border:1px solid #cbd5df; border-radius:10px; font:12px/1.4 ui-monospace,monospace; }
    #upsell-pix-dialog .pix-copy { width:100%; min-height:48px; margin-top:10px; border:0; border-radius:10px; background:#155b98; color:#fff; font-weight:800; }
    #upsell-pix-dialog .pix-receipt { width:100%; min-height:44px; margin-top:10px; border:2px solid #155b98; border-radius:10px; background:#fff; color:#155b98; font-weight:800; }
    #upsell-pix-dialog .pix-state { margin:16px 0; padding:12px; border-radius:10px; background:#fff4d8; color:#503b0b; }
    #upsell-pix-dialog .pix-state[data-paid=true] { background:#e5f6eb; color:#185c31; }
    #upsell-pix-dialog .pix-pending { margin-bottom:6px; font-weight:800; }
    #upsell-pix-dialog .pix-return { width:100%; min-height:48px; border:0; border-radius:10px; background:#c62828; color:#fff; font-weight:800; }
    #upsell-pix-dialog [hidden] { display:none !important; }
    #upsell-pix-dialog[data-view=checking] [data-pix-payment], #upsell-pix-dialog[data-view=blocked] [data-pix-payment], #upsell-pix-dialog[data-view=blocked] .pix-state { display:none; }
    #upsell-pix-dialog .pix-blocked { display:none; margin:22px 0 20px; text-align:center; }
    #upsell-pix-dialog[data-view=blocked] .pix-blocked { display:block; }
    #upsell-pix-dialog .pix-blocked-icon { display:grid; width:64px; height:64px; margin:0 auto 14px; place-items:center; border-radius:50%; background:#fff4d8; color:#9a5b00; }
    #upsell-pix-dialog .pix-blocked-title { margin:0 0 8px; color:#182230; font-size:18px; font-weight:800; }
    #upsell-pix-dialog .pix-blocked-text { margin:0; color:#455366; }
    #upsell-pix-dialog { transition:opacity 400ms ease, transform 400ms ease; }
    #upsell-pix-dialog.pix-leaving { opacity:0; transform:translateY(-8px) scale(.99); }
    #upsell-pix-dialog[data-view=confirmed] .pix-head, #upsell-pix-dialog[data-view=confirmed] [data-pix-payment], #upsell-pix-dialog[data-view=confirmed] .pix-state, #upsell-pix-dialog[data-view=confirmed] .pix-return { display:none; }
    #upsell-pix-dialog .pix-confirmed { display:none; padding:12px 0 6px; text-align:center; }
    #upsell-pix-dialog[data-view=confirmed] .pix-confirmed { display:block; animation:pix-confirm-enter 420ms ease both; }
    #upsell-pix-dialog .pix-confirmed-icon { display:grid; width:68px; height:68px; margin:0 auto 16px; place-items:center; border-radius:50%; background:#e5f6eb; color:#185c31; animation:pix-confirm-pop 520ms cubic-bezier(.2,.8,.2,1) both; }
    #upsell-pix-dialog .pix-confirmed-title { margin:0 0 10px; color:#182230; font:800 22px/1.25 system-ui,-apple-system,"Segoe UI",Roboto,sans-serif; }
    #upsell-pix-dialog .pix-confirmed-text { margin:0 0 8px; color:#455366; }
    #upsell-pix-dialog .pix-confirmed-track { height:6px; margin-top:20px; overflow:hidden; border-radius:999px; background:#dce8f3; }
    #upsell-pix-dialog .pix-confirmed-fill { display:block; width:0; height:100%; border-radius:inherit; background:linear-gradient(90deg,#1f8a4c,#4cc27d); animation:pix-confirm-progress 2500ms linear forwards; }
    @keyframes pix-confirm-enter { from { opacity:0; transform:translateY(8px); } to { opacity:1; transform:translateY(0); } }
    @keyframes pix-confirm-pop { 0% { opacity:0; transform:scale(.75); } 100% { opacity:1; transform:scale(1); } }
    @keyframes pix-confirm-progress { to { width:100%; } }
    @media (prefers-reduced-motion:reduce) { #upsell-pix-dialog, #upsell-pix-dialog .pix-confirmed, #upsell-pix-dialog .pix-confirmed-icon { animation:none; transition:none; } #upsell-pix-dialog .pix-confirmed-fill { animation:none; width:100%; } }
  `;
  document.head.appendChild(styles);

  const dialog = document.createElement("dialog");
  dialog.id = "upsell-pix-dialog";
  dialog.setAttribute("aria-labelledby", "upsell-pix-title");
  const shell = document.createElement("div");
  shell.className = "pix-shell";
  shell.innerHTML = `
    <div class="pix-head"><h2 id="upsell-pix-title">Pagamento PIX</h2><button class="pix-close" type="button" aria-label="Fechar">×</button></div>
    <div class="pix-blocked" data-pix-blocked role="alert">
      <div class="pix-blocked-icon" aria-hidden="true"><svg width="30" height="30" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg></div>
      <p class="pix-blocked-title">Compra principal não concluída</p>
      <p class="pix-blocked-text">Esta etapa só é liberada depois que o pagamento do seu pedido principal for confirmado. Finalize a compra principal para continuar.</p>
    </div>
    <div class="pix-amount" data-pix-amount data-pix-payment></div>
    <div class="pix-qr" data-pix-qr data-pix-payment aria-label="QR Code PIX"></div>
    <textarea class="pix-code" data-pix-code data-pix-payment readonly aria-label="Código PIX copia e cola"></textarea>
    <button class="pix-copy" type="button" data-pix-copy data-pix-payment>Copiar código</button>
    <button class="pix-receipt" type="button" data-pix-receipt data-pix-payment>Já paguei — enviar comprovante</button>
    <div class="pix-state" data-pix-state role="status" aria-live="polite"><div class="pix-pending" data-pix-pending>Compra ainda não concluída</div><span data-pix-status>Gerando PIX...</span></div>
    <button class="pix-return" type="button" data-pix-return>Voltar para finalizar compra</button>
    <div class="pix-confirmed" data-pix-confirmed role="status" aria-live="assertive">
      <div class="pix-confirmed-icon" aria-hidden="true"><svg width="34" height="34" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></div>
      <p class="pix-confirmed-title">Pagamento confirmado!</p>
      <p class="pix-confirmed-text">Seu pagamento foi aprovado com sucesso.</p>
      <p class="pix-confirmed-text">Agora estamos preparando seu pedido.</p>
      <p class="pix-confirmed-text">Em instantes você será redirecionado para acompanhar seu pedido.</p>
      <div class="pix-confirmed-track" aria-hidden="true"><span class="pix-confirmed-fill"></span></div>
    </div>
  `;
  dialog.appendChild(shell);
  dialog.dataset.view = "checking";
  document.body.appendChild(dialog);

  const amountNode = dialog.querySelector("[data-pix-amount]");
  const qrNode = dialog.querySelector("[data-pix-qr]");
  const codeNode = dialog.querySelector("[data-pix-code]");
  const stateNode = dialog.querySelector("[data-pix-state]");
  const pendingNode = dialog.querySelector("[data-pix-pending]");
  const statusNode = dialog.querySelector("[data-pix-status]");
  const closeButton = dialog.querySelector(".pix-close");
  const returnButton = dialog.querySelector("[data-pix-return]");
  const copyButton = dialog.querySelector("[data-pix-copy]");
  const receiptButton = dialog.querySelector("[data-pix-receipt]");
  let currentTransactionId = "";

  function getStorage(name) {
    try { return window[name]; } catch { return null; }
  }

  function readJson(storage, key) {
    try {
      if (!storage) return null;
      const value = storage.getItem(key);
      return value ? JSON.parse(value) : null;
    } catch {
      return null;
    }
  }

  function readOrderCandidates() {
    const localStorageRef = getStorage("localStorage");
    const localOrder = readJson(localStorageRef, orderStorageKey);
    const sessionOrder = readJson(getStorage("sessionStorage"), orderStorageKey);
    const now = Date.now();
    const localValid = localOrder && Number.isFinite(localOrder.persistedAt) && now - localOrder.persistedAt >= 0 && now - localOrder.persistedAt <= maxOrderAgeMs;
    if (localOrder && !localValid) {
      try { localStorageRef.removeItem(orderStorageKey); } catch {}
    }
    return [localValid ? localOrder : null, sessionOrder].filter((order) => order && typeof order === "object");
  }

  async function getOrder() {
    const candidates = readOrderCandidates();
    const params = new URLSearchParams(window.location.search);
    const urlTransactionId = params.get("order");
    const transactionIds = [...new Set([urlTransactionId, ...candidates.map((order) => order.transactionId)])]
      .filter((id) => typeof id === "string" && id.length > 0 && id.length <= 200);

    for (const transactionId of transactionIds) {
      try {
        const query = new URLSearchParams({ transaction_id: transactionId });
        const response = await fetch(`${endpoint}?${query}`, { cache: "no-store", credentials: "same-origin" });
        const result = await response.json();
        if (!response.ok || result.order_status !== "paid" || result.status !== "PAID") continue;

        const orderId = typeof result.order_id === "string" ? result.order_id : "";
        const order = candidates.find((candidate) =>
          candidate.transactionId === transactionId && (!orderId || candidate.orderId === orderId),
        );
        if (!order || !order.orderId || !order.nome || !order.cpf) continue;
        return { ...order, orderId: orderId || order.orderId, transactionId, status: "paid" };
      } catch {
        // Status lookup failed; no payment request is sent by this recovery step.
      }
    }
    return null;
  }

  function stateKey(offer) {
    return `${storagePrefix}${activeOrder.orderId}:${offer}`;
  }

  function readState(offer) {
    return readJson(getStorage("localStorage"), stateKey(offer)) || readJson(getStorage("sessionStorage"), stateKey(offer));
  }

  function saveState(state) {
    const persisted = { ...state, persistedAt: Date.now() };
    let saved = false;
    try { getStorage("localStorage").setItem(stateKey(activeOffer), JSON.stringify(persisted)); saved = true; } catch {}
    try { getStorage("sessionStorage").setItem(stateKey(activeOffer), JSON.stringify(persisted)); saved = true; } catch {}
    if (!saved) statusNode.textContent = "Não foi possível salvar o estado do PIX.";
    return saved;
  }

  function saveCurrentOffer(offer) {
    const value = JSON.stringify({ offer, orderId: activeOrder.orderId, transactionId: activeOrder.transactionId, savedAt: Date.now() });
    try { getStorage("localStorage").setItem(currentOfferKey, value); } catch {}
    try { getStorage("sessionStorage").setItem(currentOfferKey, value); } catch {}
  }

  function readCurrentOffer() {
    for (const storage of [getStorage("localStorage"), getStorage("sessionStorage")]) {
      const saved = readJson(storage, currentOfferKey);
      if (saved && offers.has(saved.offer) && saved.orderId && saved.transactionId && Date.now() - saved.savedAt <= maxOrderAgeMs) return saved;
    }
    return null;
  }

  function showTransaction(transaction) {
    dialog.dataset.view = "payment";
    currentTransactionId = typeof transaction.transactionId === "string" ? transaction.transactionId : "";
    receiptButton.hidden = !currentTransactionId;
    codeNode.value = transaction.pix;
    amountNode.textContent = new Intl.NumberFormat("pt-BR", { style: "currency", currency: "BRL" }).format(transaction.value);
    qrNode.replaceChildren();
    if (window.QRCode && typeof window.QRCode.toCanvas === "function") {
      window.QRCode.toCanvas(transaction.pix, { width: 220, margin: 2 }, (error, canvas) => {
        if (!error && canvas) qrNode.replaceChildren(canvas);
        else statusNode.textContent = "O QR Code não pôde ser exibido. Use o código PIX copia e cola.";
      });
    } else {
      statusNode.textContent = "O gerador local do QR Code não foi carregado. Use o código PIX copia e cola.";
    }
  }

  function nextPath() {
    return activeOffer === "nf"
      ? `/upsells/entrega-prioritaria/?order=${encodeURIComponent(activeOrder.transactionId)}`
      : `/rastreio.html?order=${encodeURIComponent(activeOrder.transactionId)}`;
  }

  function continueAfterPaid() {
    stateNode.dataset.paid = "true";
    pendingNode.textContent = "Pagamento confirmado";
    statusNode.textContent = "A próxima etapa será aberta automaticamente.";
    if (activeOffer === "delivery") {
      dialog.dataset.view = "confirmed";
      if (!dialog.open) return;
      window.setTimeout(() => dialog.classList.add("pix-leaving"), 2100);
      window.setTimeout(() => window.location.assign(nextPath()), 2500);
      return;
    }
    if (dialog.open) window.setTimeout(() => window.location.assign(nextPath()), 1200);
  }

  async function pollStatus(transactionId) {
    if (polling) return;
    polling = true;
    try {
      const query = new URLSearchParams({ transaction_id: transactionId });
      const response = await fetch(`${endpoint}?${query}`, { cache: "no-store", credentials: "same-origin" });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Falha ao consultar o pagamento.");
      if (result.status === "PAID" && result.order_status === "paid") {
        const saved = readState(activeOffer);
        saveState({ ...saved, state: "paid", transactionId, pix: codeNode.value, value: saved && saved.value });
        continueAfterPaid();
        return;
      }
      statusNode.textContent = "PIX ainda não pago. O pedido não foi confirmado.";
    } catch {
      statusNode.textContent = "Não foi possível consultar agora. A consulta será repetida.";
    } finally {
      polling = false;
    }
    window.setTimeout(() => pollStatus(transactionId), 5000);
  }

  async function createPix() {
    const saved = readState(activeOffer);
    if (saved && saved.transactionId && saved.pix) {
      showTransaction(saved);
      if (saved.state === "paid") continueAfterPaid();
      else pollStatus(saved.transactionId);
      return;
    }

    if (!saveState({ state: "creating" })) return;
    statusNode.textContent = "Gerando PIX...";
    try {
      const response = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          nome: activeOrder.nome,
          cpf: String(activeOrder.cpf || "").replace(/\D/g, ""),
          email: String(activeOrder.email || "").trim(),
          telefone: String(activeOrder.telefone || "").replace(/\D/g, ""),
          device: /android/i.test(navigator.userAgent) ? "android" : /iphone|ipad|ipod/i.test(navigator.userAgent) ? "ios" : "web",
          upsell: activeOffer,
          orderId: activeOrder.orderId,
          parentTransactionId: activeOrder.transactionId,
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        statusNode.textContent = result.error || "Não foi possível gerar o PIX.";
        return;
      }
      if (typeof result.id !== "string" || !result.id || typeof result.pix !== "string" || !result.pix || !Number.isFinite(result.value)) {
        statusNode.textContent = "Resposta de pagamento incompleta. Tente novamente.";
        return;
      }
      const transaction = { state: "pending", transactionId: result.id, pix: result.pix, value: result.value };
      if (saveState(transaction)) {
        showTransaction(transaction);
        pollStatus(transaction.transactionId);
      }
    } catch {
      statusNode.textContent = "Não foi possível confirmar a resposta. Uma nova tentativa usará a mesma chave de pedido.";
    }
  }

  async function openCheckout(offer) {
    if (!offers.has(offer)) return;
    activeOffer = offer;
    const sequence = ++openingSequence;
    dialog.dataset.view = "checking";
    stateNode.dataset.paid = "false";
    pendingNode.textContent = "Compra ainda não concluída";
    statusNode.textContent = "Verificando o pedido...";
    codeNode.value = "";
    amountNode.textContent = "";
    qrNode.replaceChildren();
    if (!dialog.open) dialog.showModal();
    const order = await getOrder();
    if (sequence !== openingSequence || !dialog.open) return;
    if (!order) {
      dialog.dataset.view = "blocked";
      statusNode.textContent = "Não foi possível recuperar um pedido pago.";
      return;
    }
    activeOrder = order;
    saveCurrentOffer(offer);
    statusNode.textContent = "Gerando PIX...";
    createPix();
  }

  closeButton.addEventListener("click", () => { openingSequence += 1; dialog.close(); });
  returnButton.addEventListener("click", () => { openingSequence += 1; dialog.close(); });
  receiptButton.addEventListener("click", () => {
    if (currentTransactionId && window.openReceiptUpload) window.openReceiptUpload(currentTransactionId);
  });
  copyButton.addEventListener("click", async () => {
    if (!codeNode.value) return;
    try {
      await navigator.clipboard.writeText(codeNode.value);
      statusNode.textContent = "Código PIX copiado.";
    } catch {
      codeNode.focus();
      codeNode.select();
      statusNode.textContent = "Selecione e copie o código PIX.";
    }
  });

  window.addEventListener("upsell:checkout", (event) => openCheckout(event.detail && event.detail.offer));
  window.addEventListener("pageshow", (event) => { if (event.persisted) dialog.classList.remove("pix-leaving"); });

  const params = new URLSearchParams(window.location.search);
  if (params.get("open_pix") === "1") {
    const saved = readCurrentOffer();
    window.setTimeout(() => openCheckout(params.get("offer") || (saved && saved.offer)), 0);
  } else {
    const saved = readCurrentOffer();
    const routeOffer = window.location.pathname.includes("/upsells/nf/") ? "nf" : window.location.pathname.includes("/upsells/entrega-prioritaria/") ? "delivery" : null;
    if (saved && saved.offer === routeOffer) {
      const key = storagePrefix + saved.orderId + ":" + saved.offer;
      const payment = readJson(getStorage("localStorage"), key) || readJson(getStorage("sessionStorage"), key);
      if (payment && (payment.transactionId || payment.state === "creating")) {
        window.setTimeout(() => openCheckout(saved.offer), 0);
      }
    }
  }
})();
