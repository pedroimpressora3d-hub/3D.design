
const $ = (id) => document.getElementById(id);

let clientToken = null;
let remainingGenerations = 0;
let currentPreviewUrl = null;
let pollingTimer = null;
let currentTaskId = null;

const accessCode = $("accessCode");
const accessButton = $("accessButton");
const accessMessage = $("accessMessage");
const accessStatus = $("accessStatus");
const workspace = $("workspace");

const imageInput = $("imageInput");
const preview = $("preview");
const previewWrap = $("previewWrap");
const fileName = $("fileName");
const fileSize = $("fileSize");
const removeImage = $("removeImage");
const generateButton = $("generate");
const submitApprovalButton = $("submitApproval");
const deadlineInput = $("deadline");

function todayLocalISO() {
  const now = new Date();
  const year = now.getFullYear();
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${year}-${month}-${day}`;
}

if (deadlineInput) deadlineInput.min = todayLocalISO();
const approvalForm = $("approvalForm");
const uploadStatus = $("uploadStatus");
const uploadTitle = $("uploadTitle");
const uploadText = $("uploadText");
const uploadBar = $("uploadBar");

const viewerEmpty = $("viewerEmpty");
const modelViewer = $("modelViewer");
const progressCard = $("progressCard");
const progressTitle = $("progressTitle");
const progressText = $("progressText");
const progressBar = $("progressBar");
const resultName = $("resultName");
const resultMeta = $("resultMeta");
const notice = $("notice");

const colorEditor = $("colorEditor");
const materialColorList = $("materialColorList");
const MATERIAL_COLORS = [
  { name: "Branco", hex: "#FFFFFF", rgb: [1, 1, 1] },
  { name: "Preto", hex: "#171717", rgb: [0.09, 0.09, 0.09] },
  { name: "Bege", hex: "#D8C3A5", rgb: [0.847, 0.765, 0.647] },
  { name: "Azul escuro", hex: "#123B66", rgb: [0.071, 0.231, 0.4] },
  { name: "Azul claro", hex: "#8ECDF2", rgb: [0.557, 0.804, 0.949] },
  { name: "Rosa", hex: "#F2A7C6", rgb: [0.949, 0.655, 0.776] },
  { name: "Verde néon", hex: "#7CFC00", rgb: [0.486, 0.988, 0] },
  { name: "Castanho", hex: "#8B5A2B", rgb: [0.545, 0.353, 0.169] },
  { name: "Amarelo", hex: "#FFD928", rgb: [1, 0.851, 0.157] }
];
let selectedMaterialColors = [];

function renderMaterialColorControls() {
  if (!modelViewer?.model || !materialColorList || !colorEditor) return;
  const materials = modelViewer.model.materials || [];
  materialColorList.replaceChildren();
  selectedMaterialColors = [];

  if (!materials.length) {
    colorEditor.classList.add("hidden");
    return;
  }

  colorEditor.classList.remove("hidden");
  materials.forEach((material, index) => {
    const row = document.createElement("label");
    row.className = "material-color-row";
    const title = document.createElement("span");
    title.textContent = material.name?.trim() || `Parte ${index + 1}`;
    const select = document.createElement("select");
    select.setAttribute("aria-label", `Cor para ${title.textContent}`);
    const original = document.createElement("option");
    original.value = "";
    original.textContent = "Manter cor original";
    select.appendChild(original);
    MATERIAL_COLORS.forEach(color => {
      const option = document.createElement("option");
      option.value = color.name;
      option.textContent = color.name;
      select.appendChild(option);
    });
    select.addEventListener("change", () => {
      const chosen = MATERIAL_COLORS.find(color => color.name === select.value);
      if (chosen) {
        material.pbrMetallicRoughness.setBaseColorFactor([...chosen.rgb, 1]);
      } else {
        material.pbrMetallicRoughness.setBaseColorFactor([1, 1, 1, 1]);
      }
      selectedMaterialColors[index] = {
        part: title.textContent,
        color: chosen?.name || "Original"
      };
    });
    row.append(title, select);
    materialColorList.appendChild(row);
    selectedMaterialColors[index] = { part: title.textContent, color: "Original" };
  });
}
modelViewer?.addEventListener("load", renderMaterialColorControls);

function authHeaders() {
  return {
    Authorization: `Bearer ${clientToken}`
  };
}

function showMessage(element, message, isError = false) {
  if (!element) return;
  element.textContent = message;
  element.style.color = isError ? "#ff7777" : "#8ee0ad";
}

function setProgress(title, message, progress = 0) {
  if (progressCard) progressCard.classList.remove("hidden");
  if (progressTitle) progressTitle.textContent = title;
  if (progressText) progressText.textContent = message;

  if (progressBar) {
    progressBar.style.width = `${Math.max(0, Math.min(100, progress))}%`;
  }
}

function hideProgress() {
  if (progressCard) progressCard.classList.add("hidden");
}

function updateGenerationStatus(remaining, limit = 2) {
  remainingGenerations = Number(remaining) || 0;

  if (accessStatus) {
    accessStatus.classList.remove("hidden");
    accessStatus.textContent =
      `Gerações disponíveis: ${remainingGenerations} de ${limit}.`;
  }

  const exhaustedNotice = $("exhaustedNotice");
  if (exhaustedNotice) exhaustedNotice.classList.toggle("hidden", remainingGenerations > 0);

  updateGenerateButton();
}

function updateGenerateButton() {
  if (!generateButton) return;

  const hasImage = imageInput?.files?.length > 0;
  generateButton.disabled =
    !clientToken || !hasImage || remainingGenerations <= 0;
}

async function refreshStatus() {
  const response = await fetch("/api/access/status", {
    headers: authHeaders()
  });

  const data = await response.json();

  if (!response.ok) {
    throw new Error(data.error || "Não foi possível consultar o acesso.");
  }

  updateGenerationStatus(data.remaining, data.limit || 2);
}

async function login() {
  const code = accessCode?.value.trim();

  if (!code) {
    showMessage(accessMessage, "Introduz o teu código de acesso.", true);
    return;
  }

  accessButton.disabled = true;
  showMessage(accessMessage, "A validar o código...");

  try {
    const response = await fetch("/api/access/check", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ code })
    });

    const data = await response.json();

    if (!response.ok || !data.valid || !data.token) {
      throw new Error(data.error || "Código inválido ou desativado.");
    }

    clientToken = data.token;

    await refreshStatus();
    await loadClientProfile();

    $("accessPanel")?.classList.add("hidden");
    workspace?.classList.remove("hidden");

    showMessage(
      accessMessage,
      "Acesso autorizado."
    );

    await loadClientOrders();
    await loadClientGallery();
    updateGenerateButton();
  } catch (error) {
    clientToken = null;
    showMessage(accessMessage, error.message, true);
  } finally {
    accessButton.disabled = false;
  }
}

async function loadClientProfile() {
  const response = await fetch('/api/client/profile', { headers: authHeaders(), cache: 'no-store' });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error || 'Não foi possível carregar os teus dados.');
  const profile = data.profile || {};
  if ($('customerName')) $('customerName').value = profile.customer_name || '';
  if ($('customerPhone')) $('customerPhone').value = profile.customer_phone || '';
  if ($('customerEmail')) $('customerEmail').value = profile.customer_email || '';
}
async function loadClientOrders() {
  const container = $("clientOrders");
  if (!container) return;
  container.innerHTML = '<p class="client-orders-empty">A carregar as tuas encomendas...</p>';
  try {
    const response = await fetch("/api/client/orders", { headers: authHeaders() });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Não foi possível carregar as encomendas.");
    if (!Array.isArray(data.orders) || data.orders.length === 0) {
      container.innerHTML = '<p class="client-orders-empty">Ainda não tens encomendas registadas.</p>';
      return;
    }
    container.innerHTML = "";
    for (const order of data.orders) {
      const card = document.createElement("article");
      card.className = "client-order-card";
      const title = document.createElement("h3");
      title.textContent = order.project_name || "Encomenda";
      card.appendChild(title);
      if (order.has_reference_image || order.has_model_preview_image) {
        const images = document.createElement("div");
        images.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(180px,1fr));gap:10px;margin:12px 0";
        if (order.has_reference_image) {
        const reference = document.createElement("img");
        reference.alt = "Fotografia de referência do projeto";
        reference.loading = "lazy";
        reference.style.cssText = "display:block;width:100%;max-height:320px;object-fit:contain;border-radius:10px;margin:12px 0";
        const imageResponse = await fetch("/api/client/orders/" + encodeURIComponent(order.id) + "/image", { headers: authHeaders(), cache: "no-store" });
        if (imageResponse.ok) reference.src = URL.createObjectURL(await imageResponse.blob());
        else reference.alt = "A fotografia de referência não está disponível.";
        const referenceWrap = document.createElement("div");
        const referenceLabel = document.createElement("p"); referenceLabel.textContent = "Imagem enviada"; referenceLabel.style.cssText = "font-size:12px;color:#aaa;margin:0 0 6px";
        referenceWrap.append(referenceLabel, reference); images.appendChild(referenceWrap);
        }
        if (order.has_model_preview_image) {
          const modelWrap = document.createElement("div");
          const modelLabel = document.createElement("p"); modelLabel.textContent = "Pré-visualização do modelo 3D"; modelLabel.style.cssText = "font-size:12px;color:#aaa;margin:0 0 6px";
          const modelImage = document.createElement("img"); modelImage.alt = "Pré-visualização do modelo 3D preparado pela 3D.Design"; modelImage.loading = "lazy";
          modelImage.style.cssText = "display:block;width:100%;max-height:320px;object-fit:contain;border-radius:10px;background:#111318";
          const modelResponse = await fetch("/api/client/orders/" + encodeURIComponent(order.id) + "/model-preview", { headers: authHeaders(), cache: "no-store" });
          if (modelResponse.ok) modelImage.src = URL.createObjectURL(await modelResponse.blob());
          else modelImage.alt = "A pré-visualização do modelo não está disponível.";
          modelWrap.append(modelLabel, modelImage); images.appendChild(modelWrap);
        }
        card.appendChild(images);
      }
      const productionPhotos = Array.isArray(order.production_photos) ? order.production_photos : [];
      if (productionPhotos.length) {
        const productionSection = document.createElement("section");
        productionSection.style.cssText = "margin-top:14px;padding-top:12px;border-top:1px solid rgba(255,255,255,.12)";
        const productionHeading = document.createElement("h4");
        productionHeading.textContent = "Fotografias da produção";
        productionHeading.style.margin = "0 0 10px";
        productionSection.appendChild(productionHeading);
        const productionGrid = document.createElement("div");
        productionGrid.style.cssText = "display:grid;grid-template-columns:repeat(auto-fit,minmax(150px,1fr));gap:10px";
        for (const photo of productionPhotos) {
          const item = document.createElement("div");
          item.style.cssText = "background:rgba(255,255,255,.035);padding:8px;border-radius:9px";
          const image = document.createElement("img");
          image.alt = photo.caption || "Fotografia da produção";
          image.loading = "lazy";
          image.style.cssText = "width:100%;height:150px;object-fit:cover;border-radius:7px;background:#111318";
          try {
            const photoResponse = await fetch("/api/client/production-photos/" + encodeURIComponent(photo.id) + "/image", { headers: authHeaders(), cache: "no-store" });
            if (photoResponse.ok) image.src = URL.createObjectURL(await photoResponse.blob());
            else image.alt = "Fotografia indisponível";
          } catch { image.alt = "Não foi possível carregar a fotografia"; }
          const caption = document.createElement("p");
          caption.textContent = photo.caption || "Atualização da produção";
          caption.style.cssText = "font-size:12px;color:#ddd;margin:8px 0 4px;white-space:pre-wrap";
          const date = document.createElement("small");
          date.textContent = photo.created_at ? new Date(photo.created_at).toLocaleString("pt-PT") : "";
          date.style.color = "#999";
          item.append(image, caption, date);
          productionGrid.appendChild(item);
        }
        productionSection.appendChild(productionGrid);
        card.appendChild(productionSection);
      }
      const status = document.createElement("span");
      status.className = "client-order-status";
      status.textContent = order.status || "Pendente";
      card.appendChild(status);
      if (order.quote_decision === "accepted" && Array.isArray(order.quote_options) && order.quote_options[order.quote_selected_option]) {
        const chosen = order.quote_options[order.quote_selected_option];
        const chosenLine = document.createElement("p"); chosenLine.style.color = "#a7e8b0"; chosenLine.style.fontWeight = "700";
        chosenLine.textContent = "Proposta escolhida: " + chosen.title + " — " + Number(chosen.price).toFixed(2) + " €"; card.appendChild(chosenLine);
      } else if (order.quote_decision === "rejected") { const rejected = document.createElement("p"); rejected.textContent = "O orçamento foi recusado."; card.appendChild(rejected); }
      const meta = document.createElement("div");
      meta.className = "client-order-meta";
      const created = order.created_at ? new Date(order.created_at).toLocaleDateString("pt-PT") : "—";
      const deadline = order.deadline ? (() => { const parts = String(order.deadline).slice(0, 10).split("-"); return parts.length === 3 ? `${parts[2]}/${parts[1]}/${parts[0]}` : "Por definir"; })() : "Por definir";
      ["N.º da encomenda: " + order.id, "Data do pedido: " + created, "Prazo pretendido: " + deadline, "Número de unidades: " + (order.quantity || 1)].forEach(value => {
        const line = document.createElement("span");
        line.textContent = value;
        meta.appendChild(line);
      });
      card.appendChild(meta);
      const history = Array.isArray(order.status_history) ? order.status_history : [];
      if (history.length) {
        const historyDetails = document.createElement("details");
        historyDetails.style.marginTop = "10px";
        const historySummary = document.createElement("summary");
        historySummary.textContent = "Histórico de estados";
        historyDetails.appendChild(historySummary);
        for (const entry of history) {
          const line = document.createElement("p");
          const when = entry.changed_at ? new Date(entry.changed_at).toLocaleString("pt-PT") : "Data indisponível";
          line.textContent = when + " — " + entry.status;
          historyDetails.appendChild(line);
        }
        card.appendChild(historyDetails);
      }
      const details = document.createElement("details");
      const summary = document.createElement("summary");
      summary.textContent = "Ver detalhes";
      details.appendChild(summary);
      [["Nome", order.customer_name], ["Contacto", order.customer_phone], ["Email", order.customer_email], ["Observações", order.customer_notes]].forEach(([label, value]) => {
        if (!value) return;
        const line = document.createElement("p");
        line.textContent = label + ": " + value;
        details.appendChild(line);
      });
      card.appendChild(details);
      container.appendChild(card);
    }
  } catch (error) {
    container.innerHTML = "";
    const message = document.createElement("p");
    message.className = "client-orders-empty";
    message.textContent = error.message;
    container.appendChild(message);
  }
}

async function loadClientGallery() {
  const container = $("clientGallery");
  if (!container) return;
  container.innerHTML = '<p class="client-orders-empty">A carregar a tua galeria...</p>';
  try {
    const response = await fetch("/api/client/generations", { headers: authHeaders() });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Não foi possível carregar a galeria.");
    const generations = Array.isArray(data.generations) ? data.generations : [];
    if (!generations.length) {
      container.innerHTML = '<p class="client-orders-empty">Ainda não fizeste nenhuma tentativa. As tuas imagens e projetos 3D aparecerão aqui.</p>';
      return;
    }
    container.innerHTML = "";
    for (const generation of generations) {
      const card = document.createElement("article");
      card.className = "client-generation-card";
      const image = document.createElement("img");
      image.className = "client-generation-image";
      image.alt = "Imagem original da tentativa";
      image.loading = "lazy";
      if (generation.imageAvailable) {
        try {
          const imageResponse = await fetch(`/api/client/generations/${encodeURIComponent(generation.taskId)}/image`, { headers: authHeaders() });
          if (imageResponse.ok) image.src = URL.createObjectURL(await imageResponse.blob());
          else image.alt = "Imagem original indisponível";
        } catch { image.alt = "Não foi possível carregar a imagem"; }
      } else {
        image.alt = "Imagem original não guardada nesta tentativa antiga";
      }
      card.appendChild(image);
      const body = document.createElement("div");
      body.className = "client-generation-body";
      const title = document.createElement("h3");
      title.textContent = generation.imageName || "Projeto 3D";
      body.appendChild(title);
      const meta = document.createElement("div");
      meta.className = "client-generation-meta";
      meta.textContent = "Data: " + (generation.createdAt ? new Date(generation.createdAt).toLocaleString("pt-PT") : "—");
      body.appendChild(meta);
      const state = document.createElement("span");
      state.className = "client-generation-state";
      state.textContent = generation.status + (generation.progress != null && !["SUCCEEDED","SUCCESS","FAILED","EXPIRED","CANCELED"].includes(String(generation.status).toUpperCase()) ? " · " + generation.progress + "%" : "");
      body.appendChild(state);
      const actions = document.createElement("div");
      actions.className = "client-generation-actions";
      const modelButton = document.createElement("button");
      modelButton.type = "button";
      modelButton.textContent = "Ver projeto 3D";
      modelButton.disabled = !generation.modelReady;
      modelButton.addEventListener("click", async () => {
        modelButton.disabled = true;
        modelButton.textContent = "A carregar...";
        try {
          if (generation.imageAvailable) {
            const imageResponse = await fetch(`/api/client/generations/${encodeURIComponent(generation.taskId)}/image`, { headers: authHeaders(), cache: "no-store" });
            if (!imageResponse.ok) throw new Error("Não foi possível recuperar a imagem original deste projeto.");
            const imageBlob = await imageResponse.blob();
            const restoredFile = new File([imageBlob], generation.imageName || "imagem-original.png", { type: imageBlob.type || "image/png" });
            const transfer = new DataTransfer();
            transfer.items.add(restoredFile);
            imageInput.files = transfer.files;
            showSelectedImage(restoredFile);
          } else {
            imageInput.value = "";
            currentTaskId = null;
            if (submitApprovalButton) submitApprovalButton.disabled = true;
          }
          await loadPreview(generation.taskId);
          if (!generation.imageAvailable) showMessage(notice, "Este projeto antigo não tem a imagem original guardada. Podes visualizar o modelo, mas para enviar a aprovação precisas de selecionar a imagem original.", true);
          $("viewer")?.scrollIntoView({ behavior: "smooth", block: "center" });
        } catch (error) {
          showMessage(notice, error.message, true);
        } finally {
          modelButton.disabled = !generation.modelReady;
          modelButton.textContent = "Ver projeto 3D";
        }
      });
      actions.appendChild(modelButton);
      body.appendChild(actions);
      card.appendChild(body);
      container.appendChild(card);
    }
  } catch (error) {
    container.innerHTML = "";
    const message = document.createElement("p");
    message.className = "client-orders-empty";
    message.textContent = error.message;
    container.appendChild(message);
  }
}

accessButton?.addEventListener("click", login);

accessCode?.addEventListener("keydown", (event) => {
  if (event.key === "Enter") login();
});

function formatFileSize(bytes) {
  if (bytes < 1024 * 1024) {
    return `${(bytes / 1024).toFixed(0)} KB`;
  }
  return `${(bytes / (1024 * 1024)).toFixed(2)} MB`;
}

function showSelectedImage(file) {
  if (!file) return;

  if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) {
    showMessage(notice, "Escolhe uma imagem JPG, PNG ou WEBP.", true);
    imageInput.value = "";
    updateGenerateButton();
    return;
  }

  if (file.size > 20 * 1024 * 1024) {
    showMessage(notice, "A imagem não pode ultrapassar 20 MB.", true);
    imageInput.value = "";
    updateGenerateButton();
    return;
  }

  currentTaskId = null;
  selectedMaterialColors = [];
  colorEditor?.classList.add("hidden");
  if (submitApprovalButton) submitApprovalButton.disabled = true;
  preview.src = URL.createObjectURL(file);
  previewWrap?.classList.remove("hidden");

  if (fileName) fileName.textContent = file.name;
  if (fileSize) fileSize.textContent = formatFileSize(file.size);

  viewerEmpty?.classList.remove("hidden");
  modelViewer?.classList.add("hidden");

  if (currentPreviewUrl) {
    URL.revokeObjectURL(currentPreviewUrl);
    currentPreviewUrl = null;
  }

  hideProgress();
  updateGenerateButton();
}

imageInput?.addEventListener("change", () => {
  showSelectedImage(imageInput.files[0]);
});

removeImage?.addEventListener("click", () => {
  imageInput.value = "";
  preview.src = "";
  previewWrap?.classList.add("hidden");
  currentTaskId = null;
  if (submitApprovalButton) submitApprovalButton.disabled = true;
  updateGenerateButton();
});

async function generateModel() {
  if (!clientToken) {
    showMessage(notice, "Tens de introduzir primeiro o código de acesso.", true);
    return;
  }

  const file = imageInput?.files?.[0];

  if (!file) {
    showMessage(notice, "Seleciona primeiro uma imagem.", true);
    return;
  }

  if (remainingGenerations <= 0) {
    showMessage(notice, "Já utilizaste as duas gerações disponíveis.", true);
    return;
  }

  generateButton.disabled = true;
  viewerEmpty?.classList.add("hidden");
  modelViewer?.classList.add("hidden");

  if (currentPreviewUrl) {
    URL.revokeObjectURL(currentPreviewUrl);
    currentPreviewUrl = null;
  }

  setProgress("A enviar imagem...", "A preparar o pedido de geração.", 5);

  const formData = new FormData();
  formData.append("image", file);
  formData.append("quality", $("quality")?.value || "detail");
  formData.append("texture", $("texture")?.checked ? "true" : "false");

  try {
    const response = await fetch("/api/generate", {
      method: "POST",
      headers: authHeaders(),
      body: formData
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Não foi possível iniciar a geração.");
    }

    const taskId = data.taskId || data.task_id || data.id;

    if (!taskId) {
      throw new Error("O servidor não devolveu o identificador da tarefa.");
    }

    await refreshStatus();

    resultName.textContent = "Modelo em preparação";
    resultMeta.textContent = "A inteligência artificial está a trabalhar.";

    await pollTask(taskId);
  } catch (error) {
    hideProgress();
    viewerEmpty?.classList.remove("hidden");
    showMessage(notice, error.message, true);
    await refreshStatus().catch(() => {});
  } finally {
    updateGenerateButton();
  }
}

generateButton?.addEventListener("click", generateModel);

async function pollTask(taskId) {
  const startedAt = Date.now();
  const timeoutMs = 30 * 60 * 1000;

  while (Date.now() - startedAt < timeoutMs) {
    const response = await fetch(
      `/api/task/${encodeURIComponent(taskId)}`,
      { headers: authHeaders() }
    );

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || "Não foi possível consultar a geração.");
    }

    const task = data.result || data.task || data;
    const status = String(task.status || "").toUpperCase();
    const progress = Number(task.progress || 0);

    setProgress(
      "A gerar modelo 3D...",
      `Estado: ${status || "A processar"}. Aguarda, por favor.`,
      progress
    );

    if (status === "SUCCEEDED" || status === "SUCCESS") {
      await loadPreview(taskId);
      return;
    }

    if (status === "FAILED" || status === "EXPIRED" || status === "CANCELED") {
      throw new Error(
        task.error || task.message || "A geração não foi concluída."
      );
    }

    await new Promise((resolve) => setTimeout(resolve, 5000));
  }

  throw new Error("A geração está a demorar mais do que o esperado. Tenta consultar novamente mais tarde.");
}

async function loadPreview(taskId) {
  selectedMaterialColors = [];
  colorEditor?.classList.add("hidden");
  setProgress("A preparar a pré-visualização...", "A carregar o modelo 3D.", 100);

  const response = await fetch(
    `/api/task/${encodeURIComponent(taskId)}/model/glb`,
    { headers: authHeaders() }
  );

  if (!response.ok) {
    const data = await response.json().catch(() => ({}));
    throw new Error(data.error || "Não foi possível carregar a pré-visualização.");
  }

  const modelBlob = await response.blob();

  if (currentPreviewUrl) {
    URL.revokeObjectURL(currentPreviewUrl);
  }

  currentPreviewUrl = URL.createObjectURL(modelBlob);

  currentTaskId = taskId;
  if (submitApprovalButton) submitApprovalButton.disabled = false;
  modelViewer.src = currentPreviewUrl;
  modelViewer.classList.remove("hidden");
  viewerEmpty?.classList.add("hidden");

  hideProgress();

  resultName.textContent = "Modelo 3D concluído";
  resultMeta.textContent = "Pré-visualização disponível";

  showMessage(notice, "Modelo gerado com sucesso.");
  await refreshStatus();
}


async function submitForApproval() {
  const file = imageInput?.files?.[0];
  if (!clientToken || !currentTaskId || !file) {
    showMessage(notice, "Não foi possível preparar o envio. Seleciona novamente a imagem e gera o modelo.", true);
    return;
  }
  const customerName = $("customerName")?.value.trim();
  const customerPhone = $("customerPhone")?.value.trim();
  const customerEmail = $("customerEmail")?.value.trim();
  const deadline = $("deadline")?.value;
  if (!customerName || !customerPhone || !customerEmail || !deadline) {
    showMessage(notice, "Preenche nome, contacto, email e data limite de entrega.", true);
    return;
  }
  try {
    const profileResponse = await fetch('/api/client/profile', { method: 'PUT', headers: { ...authHeaders(), 'Content-Type': 'application/json' }, body: JSON.stringify({ name: customerName, phone: customerPhone, email: customerEmail }) });
    const profileData = await profileResponse.json();
    if (!profileResponse.ok) throw new Error(profileData.error || 'Não foi possível guardar os teus dados.');
  } catch (error) {
    showMessage(notice, error.message, true);
    return;
  }
  if (deadline < todayLocalISO()) {
    showMessage(notice, "A data limite de entrega não pode ser anterior à data de hoje.", true);
    deadlineInput?.focus();
    return;
  }
  submitApprovalButton.disabled = true;
  uploadStatus?.classList.remove("hidden");
  uploadTitle.textContent = "A enviar os ficheiros para a 3D.Design...";
  uploadText.textContent = "Estamos a guardar o STL, o modelo 3D e a imagem original no Google Drive. Não feches esta página.";
  uploadBar.style.width = "12%";
  let visualProgress = 12;
  const progressTimer = setInterval(() => {
    visualProgress = Math.min(92, visualProgress + 2);
    uploadBar.style.width = visualProgress + "%";
    if (visualProgress > 55) uploadText.textContent = "O envio está a demorar um pouco. Continua nesta página; os ficheiros estão a ser processados.";
  }, 2000);
  const formData = new FormData();
  formData.append("image", file);
  formData.append("projectName", file.name);
  formData.append("customerName", customerName);
  formData.append("customerPhone", customerPhone);
  formData.append("customerEmail", customerEmail);
  const customerNotes = $("customerNotes")?.value.trim() || "";
  const chosenColors = selectedMaterialColors.filter(item => item && item.color !== "Original");
  const colorSummary = chosenColors.length
    ? "\nCores escolhidas no modelo 3D: " + chosenColors.map(item => item.part + " — " + item.color).join("; ")
    : "";
  formData.append("customerNotes", customerNotes + colorSummary);
  formData.append("deadline", deadline);
  formData.append("quantity", $("quantity")?.value || "1");
  try {
    const response = await fetch(`/api/task/${encodeURIComponent(currentTaskId)}/submit-approval`, {
      method: "POST", headers: authHeaders(), body: formData
    });
    const responseText = await response.text();
    let data = {};
    if (responseText.trim()) {
      try {
        data = JSON.parse(responseText);
      } catch {
        throw new Error(response.ok
          ? "O servidor devolveu uma resposta inválida. Tenta novamente dentro de instantes."
          : `O servidor não conseguiu concluir o envio (erro HTTP ${response.status}). Tenta novamente.`);
      }
    } else {
      throw new Error(`O servidor interrompeu o envio sem devolver uma resposta (HTTP ${response.status}). Os ficheiros podem ser demasiado grandes; tenta reduzir o tamanho e repetir.`);
    }
    if (!response.ok || !data.success) throw new Error(data.error || "Não foi possível enviar o projeto.");
    clearInterval(progressTimer);
    uploadBar.style.width = "100%";
    uploadTitle.textContent = "Encomenda recebida com sucesso!";
    uploadText.textContent = "A 3D.Design recebeu os ficheiros. Foi enviada uma confirmação para o teu email. Aguarda a nossa resposta.";
    showMessage(notice, "Projeto enviado para aprovação!");
    submitApprovalButton.textContent = "Enviado para aprovação";
    submitApprovalButton.disabled = true;
  } catch (error) {
    clearInterval(progressTimer);
    uploadTitle.textContent = "Não foi possível concluir o envio";
    uploadText.textContent = error.message + " Podes tentar novamente; mantém esta página aberta.";
    showMessage(notice, error.message, true);
    submitApprovalButton.disabled = false;
    submitApprovalButton.textContent = "Tentar enviar novamente";
  }
}
submitApprovalButton?.addEventListener("click", submitForApproval);

window.addEventListener("beforeunload", () => {
  if (currentPreviewUrl) {
    URL.revokeObjectURL(currentPreviewUrl);
  }
  if (preview?.src?.startsWith("blob:")) {
    URL.revokeObjectURL(preview.src);
  }
  if (pollingTimer) clearTimeout(pollingTimer);
});

updateGenerateButton();
