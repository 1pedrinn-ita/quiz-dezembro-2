(() => {
  const transactionId = new URLSearchParams(window.location.search).get("order");
  if (!transactionId) return;

  const card = document.querySelector("#tracking-code-card");
  const codeNode = document.querySelector("#tracking-code-value");
  const messageNode = document.querySelector("#tracking-code-message");
  const copyButton = document.querySelector("#tracking-code-copy");
  if (!card || !codeNode || !messageNode || !copyButton) return;

  card.hidden = false;
  messageNode.textContent = "Confirmando o pedido e preparando seu código...";

  const root = document.querySelector("#root");

  function placeCardAfterPriorityLabel() {
    const label = [...document.querySelectorAll("#root span")]
      .find((element) => element.textContent.trim() === "Priorização de Envio");
    const row = label && label.parentElement && label.parentElement.parentElement;
    if (!row || !row.parentElement) {
      if (!card.isConnected && root && root.parentElement) {
        root.insertAdjacentElement("afterend", card);
      }
      return false;
    }

    if (card.parentElement !== row.parentElement || card.previousElementSibling !== row) {
      row.parentElement.insertBefore(card, row.nextSibling);
    }
    return true;
  }

  if (root) {
    const placementObserver = new MutationObserver(() => placeCardAfterPriorityLabel());
    placementObserver.observe(root, { childList: true, subtree: true });
    placeCardAfterPriorityLabel();
  }

  function readOrder() {
    for (const storageName of ["localStorage", "sessionStorage"]) {
      try {
        const order = JSON.parse(window[storageName].getItem("olympikus-pedido") || "null");
        if (order && order.transactionId === transactionId && order.orderId) return order;
      } catch {
        // Continue to the other storage if this one is unavailable or invalid.
      }
    }
    return null;
  }

  async function registerOrder() {
    const order = readOrder();
    if (!order) {
      throw new Error("Não foi possível recuperar os dados deste pedido.");
    }

    const response = await fetch("/.netlify/functions/bunny-tracking", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      credentials: "same-origin",
      cache: "no-store",
      body: JSON.stringify({
        transaction_id: transactionId,
        order_id: order.orderId,
        cep: order.cep || (order.endereco && order.endereco.cep) || null,
      }),
    });
    const result = await response.json();
    if (!response.ok) {
      throw new Error(result.error || "Não foi possível gerar o código agora.");
    }
    if (typeof result.tracking_code !== "string" || !/^[A-HJ-NP-Z2-9]{12}$/.test(result.tracking_code)) {
      throw new Error("A resposta do acompanhamento está inválida.");
    }
    return result.tracking_code;
  }

  registerOrder()
    .then((code) => {
      codeNode.textContent = code;
      copyButton.hidden = false;
      messageNode.textContent = "";
    })
    .catch((error) => {
      messageNode.textContent = error.message || "Não foi possível carregar o código do pedido.";
    });

  copyButton.addEventListener("click", async () => {
    if (!codeNode.textContent) return;
    try {
      await navigator.clipboard.writeText(codeNode.textContent);
      messageNode.textContent = "Código copiado.";
    } catch {
      messageNode.textContent = "Selecione o código para copiá-lo.";
    }
  });
})();
