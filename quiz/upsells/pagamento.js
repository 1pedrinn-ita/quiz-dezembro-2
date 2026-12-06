(() => {
  const offers = {
    nf: {
      upsell: "nf",
      title: "Pagamento",
      amount: 24.15,
      stylesheet: "/upsells/nf/assets/index-Lwujan9p.css",
    },
    delivery: {
      upsell: "delivery",
      title: "Pagamento",
      amount: 13.05,
      stylesheet: "/upsells/entrega-prioritaria/assets/index-BEtAdghL.css",
    },
  };

  const params = new URLSearchParams(window.location.search);
  const offerKey = params.get("offer");
  const offer = offers[offerKey];
  const form = document.querySelector("#payment-form");
  const feedback = document.querySelector("#payment-feedback");
  const status = document.querySelector("#payment-status");
  const pixPanel = document.querySelector("#pix-panel");
  const pixCode = document.querySelector("#pix-code");
  const submitButton = document.querySelector("#generate-pix");
  const paymentBack = document.querySelector("#payment-back");
  let mainOrder = null;

  try {
    mainOrder = JSON.parse(sessionStorage.getItem("olympikus-pedido") || "null");
  } catch {
    mainOrder = null;
  }

  if (!offer) {
    form.hidden = true;
    feedback.textContent = "Tipo de pagamento inválido. Retorne à página anterior.";
    return;
  }

  if (!mainOrder || mainOrder.status !== "paid" || !mainOrder.orderId || !mainOrder.transactionId) {
    form.hidden = true;
    feedback.textContent = "Não foi possível confirmar o pedido principal. Retorne à página de conclusão.";
    return;
  }

  const storageKey = `upsell-pix:${mainOrder.orderId}:${offerKey}`;

  document.documentElement.dataset.offer = offerKey;
  document.querySelector("#upsell-theme").href = offer.stylesheet;
  document.querySelector("#payment-title").textContent = offer.title;
  document.querySelector("#payment-amount").textContent = new Intl.NumberFormat("pt-BR", {
    style: "currency",
    currency: "BRL",
  }).format(offer.amount);

  const trackingPath = `/rastreio.html?order=${encodeURIComponent(mainOrder.transactionId)}`;
  const nextPath = offerKey === "nf"
    ? `/upsells/entrega-prioritaria/?order=${encodeURIComponent(mainOrder.transactionId)}`
    : trackingPath;
  paymentBack.href = nextPath;
  paymentBack.textContent = "Não, obrigado. Continuar sem este adicional";
  document.querySelector("#customer-name").value = typeof mainOrder.nome === "string" ? mainOrder.nome : "";
  document.querySelector("#customer-cpf").value = typeof mainOrder.cpf === "string" ? mainOrder.cpf : "";

  function readSavedState() {
    try {
      const saved = sessionStorage.getItem(storageKey);
      return saved ? JSON.parse(saved) : null;
    } catch {
      feedback.textContent = "O navegador não permite guardar o estado do pagamento nesta sessão.";
      form.hidden = true;
      return null;
    }
  }

  function saveState(state) {
    try {
      sessionStorage.setItem(storageKey, JSON.stringify(state));
      return true;
    } catch {
      feedback.textContent = "Não foi possível guardar o estado do pagamento. Nenhuma nova tentativa foi iniciada.";
      form.hidden = true;
      return false;
    }
  }

  function showPix(transaction) {
    form.hidden = true;
    pixPanel.hidden = false;
    pixCode.value = transaction.pix;
    feedback.textContent = "";
    status.textContent = "Aguardando confirmação do pagamento pelo servidor...";
  }

  function advanceAfterPayment() {
    status.textContent = "Pagamento confirmado. Avançando para a próxima etapa...";
    window.setTimeout(() => window.location.assign(nextPath), 1200);
  }

  async function pollStatus(transactionId) {
    try {
      const query = new URLSearchParams({ transaction_id: transactionId });
      const response = await fetch(`/.netlify/functions/bunny-cashin?${query}`, {
        method: "GET",
        cache: "no-store",
        credentials: "same-origin",
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || "Falha ao consultar o pagamento.");

      if (result.status === "PAID" && result.order_status === "paid") {
        saveState({ state: "paid", transactionId, pix: pixCode.value });
        advanceAfterPayment();
        return;
      }
      status.textContent = "Aguardando confirmação do pagamento pelo servidor...";
    } catch {
      status.textContent = "Não foi possível consultar agora. A consulta será repetida automaticamente.";
    }

    window.setTimeout(() => pollStatus(transactionId), 5000);
  }

  const savedState = readSavedState();
  if (savedState && savedState.state === "pending" && savedState.transactionId && savedState.pix) {
    showPix(savedState);
    pollStatus(savedState.transactionId);
  } else if (savedState && savedState.state === "paid" && savedState.transactionId && savedState.pix) {
    showPix(savedState);
    advanceAfterPayment();
  } else if (savedState && savedState.state === "creating") {
    form.hidden = true;
    feedback.textContent = "Uma solicitação anterior pode ter sido enviada. Não gere outro PIX nesta sessão.";
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (submitButton.disabled) return;

    const nome = document.querySelector("#customer-name").value.trim();
    const cpf = document.querySelector("#customer-cpf").value.replace(/\D/g, "");
    if (nome.length < 3 || cpf.length !== 11) {
      feedback.textContent = "Informe um nome válido e um CPF com 11 dígitos.";
      return;
    }

    if (!saveState({ state: "creating" })) return;
    submitButton.disabled = true;
    feedback.textContent = "Gerando o PIX...";

    try {
      const response = await fetch("/.netlify/functions/bunny-cashin", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "same-origin",
        body: JSON.stringify({
          nome,
          cpf,
          device: /android/i.test(navigator.userAgent)
            ? "android"
            : /iphone|ipad|ipod/i.test(navigator.userAgent)
              ? "ios"
              : "web",
          upsell: offer.upsell,
          orderId: mainOrder.orderId,
          parentTransactionId: mainOrder.transactionId,
        }),
      });
      const result = await response.json();
      if (!response.ok) {
        if ((response.status < 500 && response.status !== 409) || response.status === 503) {
          sessionStorage.removeItem(storageKey);
          submitButton.disabled = false;
        }
        feedback.textContent = result.error || "Não foi possível gerar o PIX.";
        return;
      }
      if (typeof result.id !== "string" || !result.id || typeof result.pix !== "string" || !result.pix) {
        feedback.textContent = "A resposta do pagamento está incompleta. Não tente gerar outro PIX nesta sessão.";
        return;
      }

      const transaction = { state: "pending", transactionId: result.id, pix: result.pix };
      saveState(transaction);
      showPix(transaction);
      pollStatus(transaction.transactionId);
    } catch {
      sessionStorage.removeItem(storageKey);
      submitButton.disabled = false;
      feedback.textContent = "Não foi possível confirmar a resposta. Tente novamente; a mesma tentativa não criará outro PIX.";
    }
  });

  document.querySelector("#copy-pix").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(pixCode.value);
      status.textContent = "Código PIX copiado.";
    } catch {
      pixCode.focus();
      pixCode.select();
      status.textContent = "Selecione e copie o código PIX manualmente.";
    }
  });
})();
