// Carrega as bibliotecas 3D apenas quando um cliente abre um modelo.
 // Assim, uma falha temporária do CDN não bloqueia o carregamento do login.
let THREE, STLLoader, ThreeMFLoader, OrbitControls;
let threeModulesPromise;
async function loadThreeModules() {
  if (!threeModulesPromise) {
    threeModulesPromise = Promise.all([
      import('https://unpkg.com/three@0.170.0/build/three.module.js'),
      import('https://unpkg.com/three@0.170.0/examples/jsm/loaders/STLLoader.js'),
      import('https://unpkg.com/three@0.170.0/examples/jsm/loaders/3MFLoader.js'),
      import('https://unpkg.com/three@0.170.0/examples/jsm/controls/OrbitControls.js')
    ]).then(([three, stl, threeMF, controls]) => {
      THREE = three;
      STLLoader = stl.STLLoader;
      ThreeMFLoader = threeMF.ThreeMFLoader;
      OrbitControls = controls.OrbitControls;
    }).catch(error => {
      threeModulesPromise = null;
      throw error;
    });
  }
  return threeModulesPromise;
}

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

function showClientView(viewId) {
  document.querySelectorAll(".client-view").forEach(view => {
    view.classList.toggle("active", view.id === viewId);
  });
  document.querySelectorAll("[data-client-target]").forEach(button => {
    const active = button.dataset.clientTarget === viewId;
    button.classList.toggle("active", active);
    button.setAttribute("aria-current", active ? "page" : "false");
  });
  if (viewId === "clientOrdersView") loadClientOrders();
}
document.querySelectorAll("[data-client-target]").forEach(button => {
  button.addEventListener("click", () => showClientView(button.dataset.clientTarget));
});

const imageInput = $("imageInput");
const preview = $("preview");
const previewWrap = $("previewWrap");
const fileName = $("fileName");
const fileSize = $("fileSize");
const removeImage = $("removeImage");
const generateButton = $("generate");
const submitApprovalButton = $("submitApproval");

const newRequestColors = $("newRequestColors");
const requestColorSelections = [];
async function loadNewRequestColors() {
  if (!newRequestColors) return;
  try {
    const response = await fetch("/api/client/colors", { headers: authHeaders() });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || "Não foi possível carregar as cores.");
    newRequestColors.innerHTML = "";
    requestColorSelections.length = 0;
    for (const color of data.colors || []) {
      const row = document.createElement("label");
      row.style.cssText = "display:flex;align-items:center;gap:10px;padding:10px;margin:7px 0;border:1px solid #444;border-radius:9px;background:#17191f";
      const check = document.createElement("input");
      check.type = "checkbox"; check.style.width = "auto";
      const name = document.createElement("strong"); name.textContent = color.name;
      const qty = document.createElement("input");
      qty.type = "number"; qty.min = "1"; qty.max = "10000"; qty.step = "1"; qty.value = "1"; qty.disabled = true;
      qty.setAttribute("aria-label", "Quantidade de " + color.name);
      qty.style.cssText = "width:82px;margin-left:auto;padding:8px";
      const updateTotal = () => {
        const total = requestColorSelections.filter(x => x.check.checked).reduce((sum, x) => sum + Math.max(0, Number(x.qty.value) || 0), 0);
        const totalInput = $("quantity"); if (totalInput) totalInput.value = String(total || 1);
      };
      check.addEventListener("change", () => { qty.disabled = !check.checked; updateTotal(); });
      qty.addEventListener("input", updateTotal);
      row.append(check, name, qty);
      newRequestColors.appendChild(row);
      requestColorSelections.push({id:Number(color.id),name:color.name,check,qty});
    }
    if (!requestColorSelections.length) newRequestColors.textContent = "Não existem cores disponíveis de momento.";
  } catch (error) {
    newRequestColors.textContent = "Não foi possível carregar as cores. Atualiza a página e tenta novamente.";
  }
}
document.querySelectorAll('[data-client-target="newRequestView"]').forEach(button => {
  button.addEventListener("click", () => loadNewRequestColors());
});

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

    await loadClientProfile();

    $("accessPanel")?.classList.add("hidden");
    workspace?.classList.remove("hidden");
    showClientView("clientOrdersView");

    showMessage(
      accessMessage,
      "Acesso autorizado."
    );

    if (submitApprovalButton) submitApprovalButton.disabled = !imageInput?.files?.length;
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
      const photoFolder = document.createElement("details");
      photoFolder.style.cssText = "margin:12px 0;border:1px solid rgba(255,255,255,.12);border-radius:12px;overflow:hidden";
      const folderTitle = document.createElement("summary");
      folderTitle.textContent = "📁 Fotografias do projeto";
      folderTitle.style.cssText = "cursor:pointer;padding:14px 16px;font-weight:600";
      photoFolder.appendChild(folderTitle);
      const photoContent = document.createElement("div");
      photoContent.style.cssText = "padding:0 12px 12px";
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
        if (order.has_model_3d) {
          const section = document.createElement('section');
          section.style.cssText = 'margin-top:14px;padding-top:12px;border-top:1px solid rgba(255,255,255,.12)';
          const title = document.createElement('h4'); title.textContent = 'Explora o modelo em 3D'; title.style.margin = '0 0 8px';
          const viewer = document.createElement('div'); viewer.style.cssText = 'width:100%;height:360px;max-width:720px;border-radius:12px;overflow:hidden;background:#101318;position:relative';
          const loading = document.createElement('p'); loading.textContent = 'A carregar modelo 3D...'; loading.style.cssText = 'position:absolute;z-index:2;top:8px;left:12px;color:#ddd;font-size:12px';
          viewer.appendChild(loading); section.append(title, viewer);
          const response3d = await fetch('/api/client/orders/' + encodeURIComponent(order.id) + '/model-3d', { headers: authHeaders(), cache: 'no-store' });
          if (response3d.ok) {
            const blob = await response3d.blob(); const url = URL.createObjectURL(blob);
            if (blob.type !== 'model/gltf-binary') await loadThreeModules();
            if (blob.type.includes('gltf')) {
              const model = document.createElement('model-viewer');
              model.setAttribute('src', url); model.setAttribute('camera-controls', ''); model.setAttribute('auto-rotate', '');
              model.setAttribute('shadow-intensity', '1'); model.style.cssText = 'width:100%;height:100%;background:#101318';
              viewer.appendChild(model); loading.remove();
            } else {
              try {
                const renderer = new THREE.WebGLRenderer({ antialias: true });
                renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2)); renderer.setSize(viewer.clientWidth, viewer.clientHeight);
                renderer.setClearColor(0x101318); viewer.appendChild(renderer.domElement);
                const scene = new THREE.Scene(); scene.background = new THREE.Color(0x101318);
                const camera = new THREE.PerspectiveCamera(45, viewer.clientWidth / viewer.clientHeight, 0.1, 100000);
                scene.add(new THREE.HemisphereLight(0xffffff, 0x444444, 2));
                const light = new THREE.DirectionalLight(0xffffff, 2); light.position.set(1, 2, 3); scene.add(light);
                const controls = new OrbitControls(camera, renderer.domElement); controls.enableDamping = true;
                let modelObject;
                let disposeGeometries = [];
                if (blob.type === 'model/3mf' || /\\.3mf$/i.test(order.model_3d_name || '')) {
                  modelObject = new ThreeMFLoader().parse(await blob.arrayBuffer());
                  modelObject.traverse(child => { if (child.isMesh) { child.geometry.computeBoundingBox(); disposeGeometries.push(child.geometry); } });
                } else {
                  const geometry = new STLLoader().parse(await blob.arrayBuffer()); geometry.computeVertexNormals(); geometry.computeBoundingBox();
                  const center = geometry.boundingBox.getCenter(new THREE.Vector3()); geometry.translate(-center.x, -center.y, -center.z);
                  const material = new THREE.MeshStandardMaterial({ color: 0xbfc7d5, metalness: 0.1, roughness: 0.7 });
                  modelObject = new THREE.Mesh(geometry, material); disposeGeometries.push(geometry);
                }
                const boundsBox = new THREE.Box3().setFromObject(modelObject);
                const center = boundsBox.getCenter(new THREE.Vector3());
                modelObject.position.sub(center);
                scene.add(modelObject);
                const bounds = boundsBox.getSize(new THREE.Vector3()); const distance = Math.max(bounds.x, bounds.y, bounds.z, 1) * 2.2;
                camera.position.set(distance, distance * 0.8, distance); controls.update();
                const resize = () => { const w = viewer.clientWidth, h = viewer.clientHeight; camera.aspect = w / h; camera.updateProjectionMatrix(); renderer.setSize(w, h); };
                const observer = new ResizeObserver(resize); observer.observe(viewer);
                const animate = () => { if (!viewer.isConnected) { observer.disconnect(); renderer.dispose(); geometry.dispose(); material.dispose(); return; } controls.update(); renderer.render(scene, camera); requestAnimationFrame(animate); };
                loading.remove(); animate();
              } catch (error) { loading.textContent = 'Não foi possível abrir este ficheiro 3D. Confirma o ficheiro e tenta novamente.'; console.error(error); }
            }
          } else loading.textContent = 'O modelo 3D não está disponível.';
          photoContent.appendChild(section);
        }
        photoContent.appendChild(images);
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
        photoContent.appendChild(productionSection);
      }
      photoFolder.appendChild(photoContent);
      if (photoContent.childNodes.length) card.appendChild(photoFolder);
      const status = document.createElement("span");
      status.className = "client-order-status";
      status.textContent = order.status || "Pendente";
      card.appendChild(status);

      // Indicador visual do progresso atual da encomenda.
      const progressSteps = [
        { key: "pedido", label: "Pedido recebido" },
        { key: "analise", label: "Em análise" },
        { key: "orcamento", label: "Orçamento" },
        { key: "aceite", label: "Aceite" },
        { key: "producao", label: "Em produção" },
        { key: "enviado", label: "Enviado" },
        { key: "concluido", label: "Concluído" }
      ];
      const progressIndexByStatus = {
        "Pendente": 0, "Dados por completar": 0, "Em análise": 1,
        "Orçamento enviado": 2, "Novo orçamento enviado": 2,
        "Orçamento aceite": 3, "Em produção": 4, "Enviado": 5, "Concluído": 6
      };
      const progressIndex = progressIndexByStatus[order.status] ?? 0;
      const progress = document.createElement("section");
      progress.style.cssText = "margin:16px 0;padding:14px;background:rgba(255,255,255,.035);border:1px solid rgba(255,255,255,.1);border-radius:12px";
      const progressTitle = document.createElement("strong");
      progressTitle.textContent = "Progresso da encomenda";
      progressTitle.style.cssText = "display:block;margin-bottom:12px;font-size:14px";
      progress.appendChild(progressTitle);
      const progressTrack = document.createElement("div");
      progressTrack.style.cssText = "display:grid;grid-template-columns:repeat(7,minmax(0,1fr));gap:4px;align-items:start";
      progressSteps.forEach((step, index) => {
        const stepWrap = document.createElement("div");
        stepWrap.style.cssText = "min-width:0;text-align:center";
        const marker = document.createElement("div");
        marker.textContent = index < progressIndex ? "✓" : String(index + 1);
        marker.style.cssText = "width:24px;height:24px;margin:0 auto 6px;border-radius:50%;display:flex;align-items:center;justify-content:center;font-size:11px;font-weight:700;background:" + (index <= progressIndex ? "#79c99e" : "rgba(255,255,255,.12)") + ";color:" + (index <= progressIndex ? "#101114" : "#aaa");
        const label = document.createElement("small");
        label.textContent = step.label;
        label.style.cssText = "display:block;font-size:10px;line-height:1.25;color:" + (index <= progressIndex ? "#e8fff0" : "#888") + ";overflow-wrap:anywhere";
        stepWrap.append(marker, label);
        progressTrack.appendChild(stepWrap);
      });
      progress.appendChild(progressTrack);
      if (order.status === "Orçamento recusado") {
        const rejected = document.createElement("p");
        rejected.textContent = "O orçamento foi recusado. Contacta a 3D.Design se quiseres esclarecer alguma questão.";
        rejected.style.cssText = "margin:10px 0 0;color:#f0b2a8;font-size:12px";
        progress.appendChild(rejected);
      }
      card.appendChild(progress);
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
      // Linha cronológica completa da encomenda: pedido, estados, orçamento, produção e entrega.
      const history = Array.isArray(order.status_history) ? order.status_history : [];
      const latestQuoteHistoryIndex = history.reduce((latest, entry, index) =>
        ["Orçamento enviado", "Novo orçamento enviado"].includes(entry.status) ? index : latest, -1);
      const timeline = [];
      if (order.created_at) timeline.push({
        date: new Date(order.created_at), title: "Pedido recebido pela 3D.Design",
        detail: "O teu pedido foi registado com sucesso."
      });
      for (const entry of history) {
        const statusDate = entry.changed_at ? new Date(entry.changed_at) : null;
        let detail = "";
        if ((entry.status === "Orçamento enviado" || entry.status === "Novo orçamento enviado") && history.indexOf(entry) === latestQuoteHistoryIndex) {
          const options = Array.isArray(order.quote_options) ? order.quote_options : [];
          if (options.length) detail = options.map(option =>
            (option.title || "Opção") + ": " + Number(option.price || 0).toLocaleString("pt-PT", { style: "currency", currency: "EUR" })
          ).join(" · ");
        } else if (entry.status === "Orçamento aceite" && order.quote_options && order.quote_options[order.quote_selected_option]) {
          const selected = order.quote_options[order.quote_selected_option];
          detail = "Opção escolhida: " + selected.title + " — " + Number(selected.price).toLocaleString("pt-PT", { style: "currency", currency: "EUR" });
        } else if (entry.status === "Orçamento recusado") {
          detail = "A decisão sobre o orçamento foi registada.";
        } else if (entry.status === "Em produção") {
          detail = "A tua peça está a ser preparada.";
        } else if (entry.status === "Enviado") {
          detail = "A encomenda foi marcada como enviada.";
        }
        timeline.push({ date: statusDate, title: entry.status, detail });
      }
      for (const photo of productionPhotos) {
        timeline.push({
          date: photo.created_at ? new Date(photo.created_at) : null,
          title: "Nova fotografia da produção",
          detail: photo.caption || "Foi adicionada uma atualização visual da tua peça."
        });
      }
      if (order.delivery_updated_at || order.delivery_date) {
        const deliveryDate = order.delivery_date ? String(order.delivery_date).slice(0, 10).split("-").reverse().join("/") : "";
        timeline.push({
          date: order.delivery_updated_at ? new Date(order.delivery_updated_at) : null,
          title: "Entrega combinada",
          detail: [order.delivery_location, deliveryDate, order.delivery_time].filter(Boolean).join(" · ") +
            (order.delivery_message ? " — " + order.delivery_message : "")
        });
      }
      timeline.sort((a, b) => (a.date ? a.date.getTime() : 0) - (b.date ? b.date.getTime() : 0));
      if (timeline.length) {
        const historyDetails = document.createElement("details");
        historyDetails.style.cssText = "margin-top:14px;padding-top:10px;border-top:1px solid rgba(255,255,255,.12)";
        const historySummary = document.createElement("summary");
        historySummary.textContent = "Histórico completo da encomenda (" + timeline.length + ")";
        historyDetails.appendChild(historySummary);
        const timelineList = document.createElement("div");
        timelineList.style.cssText = "margin:12px 0 0 6px;padding-left:16px;border-left:2px solid rgba(255,255,255,.18)";
        for (const event of timeline) {
          const item = document.createElement("div");
          item.style.cssText = "position:relative;padding:0 0 14px 10px";
          const dot = document.createElement("span");
          dot.style.cssText = "position:absolute;left:-23px;top:5px;width:9px;height:9px;border-radius:50%;background:#79c99e";
          const heading = document.createElement("strong");
          heading.textContent = event.title;
          heading.style.cssText = "display:block;color:#f4f4f4;font-size:14px";
          const date = document.createElement("small");
          date.textContent = event.date && !Number.isNaN(event.date.getTime()) ? event.date.toLocaleString("pt-PT") : "Data indisponível";
          date.style.cssText = "display:block;color:#999;font-size:11px;margin-top:3px";
          item.append(dot, heading, date);
          if (event.detail) {
            const description = document.createElement("p");
            description.textContent = event.detail;
            description.style.cssText = "margin:5px 0 0;color:#ccc;font-size:12px;white-space:pre-wrap";
            item.appendChild(description);
          }
          timelineList.appendChild(item);
        }
        historyDetails.appendChild(timelineList);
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

      const feedbackSection = document.createElement("section");
      feedbackSection.style.cssText = "margin:16px 0;padding:16px;border:1px solid rgba(121,201,158,.35);border-radius:12px;background:rgba(121,201,158,.045)";
      const feedbackHeading = document.createElement("h4"); feedbackHeading.textContent = "A tua resposta ao projeto"; feedbackHeading.style.margin = "0 0 8px";
      const feedbackIntro = document.createElement("p"); feedbackIntro.textContent = "Diz-nos se queres avançar, pedir alterações ou não avançar. Se pedires alterações, podes anexar uma fotografia."; feedbackIntro.style.cssText = "font-size:13px;color:#bbb;margin:0 0 12px";
      const feedbackList = Array.isArray(order.project_feedback) ? order.project_feedback : [];
      feedbackSection.append(feedbackHeading, feedbackIntro);
      if (feedbackList.length) {
        const latest = feedbackList[0];
        const labels = { advance: "Quer avançar", changes: "Solicitou alterações", decline: "Não pretende avançar" };
        const lastReply = document.createElement("p"); lastReply.textContent = "Última resposta: " + (labels[latest.decision] || latest.decision) + " — " + new Date(latest.created_at).toLocaleString("pt-PT"); lastReply.style.cssText = "font-size:13px;color:#a7e8b0;font-weight:600"; feedbackSection.appendChild(lastReply);
        if (latest.message) { const note = document.createElement("p"); note.textContent = latest.message; note.style.cssText = "white-space:pre-wrap;color:#ddd;font-size:13px"; feedbackSection.appendChild(note); }
        if (latest.has_image) { const photo = document.createElement("img"); photo.alt = "Fotografia enviada com o pedido de alteração"; photo.style.cssText = "display:block;max-width:100%;max-height:260px;object-fit:contain;border-radius:8px;margin:8px 0"; const photoResponse = await fetch("/api/client/project-feedback/" + encodeURIComponent(latest.id) + "/image", { headers: authHeaders(), cache: "no-store" }); if (photoResponse.ok) photo.src = URL.createObjectURL(await photoResponse.blob()); feedbackSection.appendChild(photo); }
      }
      const colorsHeading=document.createElement("strong");colorsHeading.textContent="🎨 Cores, quantidades e tamanhos (opcional)";colorsHeading.style.cssText="display:block;margin:14px 0 6px";
      const colorsIntro=document.createElement("p");colorsIntro.textContent="Para cada cor, escolhe a quantidade. Se forem várias peças, podes indicar o mesmo tamanho para todas ou definir dimensões diferentes para cada uma. Medidas em centímetros.";colorsIntro.style.cssText="font-size:12px;color:#bbb;margin:0 0 8px";
      const colorsBox=document.createElement("div");colorsBox.style.cssText="display:grid;grid-template-columns:1fr;gap:10px;margin-bottom:12px";
      const selectedColorInputs=[];
      const makeDimensionField=(label,placeholder)=>{const wrap=document.createElement("label");wrap.style.cssText="display:flex;flex-direction:column;gap:4px;font-size:12px;color:#bbb";wrap.append(document.createTextNode(label));const input=document.createElement("input");input.type="number";input.min="0.1";input.max="500";input.step="0.1";input.placeholder=placeholder;input.style.cssText="width:100%;box-sizing:border-box;padding:8px";wrap.appendChild(input);return {wrap,input};};
      const makePieceFields=()=>{const piece=document.createElement("div");piece.style.cssText="display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:6px;padding:8px;border:1px solid #383838;border-radius:8px;margin-top:6px";const l=makeDimensionField("Comprimento (cm)","Ex.: 10");const w=makeDimensionField("Largura (cm)","Ex.: 5");const h=makeDimensionField("Altura (cm)","Ex.: 3");piece.append(l.wrap,w.wrap,h.wrap);const desc=document.createElement("textarea");desc.placeholder="Descrição desta peça (opcional)";desc.maxLength=500;desc.rows=2;desc.style.cssText="grid-column:1/-1;width:100%;box-sizing:border-box;padding:8px";piece.appendChild(desc);return {piece,length:l.input,width:w.input,height:h.input,description:desc};};
      try{const colorsResponse=await fetch("/api/client/colors",{headers:authHeaders()});const colorsData=await colorsResponse.json();if(colorsResponse.ok){for(const color of colorsData.colors||[]){const item=document.createElement("section");item.style.cssText="padding:12px;border:1px solid #444;border-radius:10px;background:#17191f";const top=document.createElement("div");top.style.cssText="display:flex;align-items:center;gap:10px;flex-wrap:wrap";const check=document.createElement("input");check.type="checkbox";check.value=color.id;check.style.width="auto";const name=document.createElement("strong");name.textContent=color.name;const quantity=document.createElement("input");quantity.type="number";quantity.min="1";quantity.max="10000";quantity.value="1";quantity.disabled=true;quantity.style.cssText="width:76px;margin-left:auto;padding:7px";const cancel=document.createElement("span");cancel.textContent="Desmarca para cancelar esta cor";cancel.style.cssText="font-size:11px;color:#aaa";top.append(check,name,quantity,cancel);const options=document.createElement("div");options.hidden=true;options.style.marginTop="10px";const mode=document.createElement("select");mode.style.cssText="width:100%;padding:8px;margin-bottom:8px";mode.innerHTML='<option value="same">Todas as peças com o mesmo tamanho</option><option value="different">Tamanhos diferentes por peça</option>';const piecesBox=document.createElement("div");const pieceFields=[];const renderPieces=()=>{piecesBox.innerHTML="";pieceFields.length=0;const count=Math.min(100,Math.max(1,Number(quantity.value)||1));if(mode.value==="same"){const p=makePieceFields();piecesBox.appendChild(p.piece);pieceFields.push(p);const hint=document.createElement("p");hint.textContent="Estas dimensões serão aplicadas a todas as "+count+" peças.";hint.style.cssText="font-size:11px;color:#aaa";piecesBox.appendChild(hint);}else{for(let i=0;i<count;i++){const p=makePieceFields();const heading=document.createElement("strong");heading.textContent="Peça "+(i+1);heading.style.cssText="grid-column:1/-1;font-size:12px";p.piece.prepend(heading);piecesBox.appendChild(p.piece);pieceFields.push(p);}}};mode.addEventListener("change",renderPieces);quantity.addEventListener("change",renderPieces);check.addEventListener("change",()=>{quantity.disabled=!check.checked;options.hidden=!check.checked;if(check.checked)renderPieces();});options.append(mode,piecesBox);item.append(top,options);colorsBox.appendChild(item);selectedColorInputs.push({check,quantity,id:color.id,mode,pieceFields,renderPieces});}}}catch(error){colorsIntro.textContent="Não foi possível carregar as cores. Atualiza a página e tenta novamente.";}
      if(!selectedColorInputs.length)colorsIntro.textContent="De momento não existem cores disponíveis para escolha.";
      const decisionLabel = document.createElement("label"); decisionLabel.textContent = "A tua decisão"; decisionLabel.style.cssText = "display:block;font-size:13px;margin:8px 0 5px;font-weight:600";
      const decisionSelect = document.createElement("select"); decisionSelect.style.cssText = "width:100%;padding:11px;border-radius:8px;background:#17191f;color:#fff;border:1px solid #555";
      decisionSelect.innerHTML = '<option value="advance">Quero avançar com este projeto</option><option value="changes">Quero alterar alguma coisa</option><option value="decline">Não pretendo avançar</option>';
      const messageInput = document.createElement("textarea"); messageInput.placeholder = "Mensagem adicional (opcional)..."; messageInput.maxLength = 1500; messageInput.rows = 3; messageInput.style.cssText = "display:block;box-sizing:border-box;width:100%;margin:8px 0;padding:11px;border-radius:8px;background:#17191f;color:#fff;border:1px solid #555";
      const imageLabel = document.createElement("label"); imageLabel.textContent = "Fotografia de referência (opcional)"; imageLabel.style.cssText = "display:block;font-size:13px;margin:8px 0 5px";
      const imageInput = document.createElement("input"); imageInput.type = "file"; imageInput.accept = "image/jpeg,image/png,image/webp"; imageInput.style.cssText = "display:block;width:100%;margin:6px 0 8px;color:#ddd";
      const imagePreviewWrap = document.createElement("div"); imagePreviewWrap.hidden = true; imagePreviewWrap.style.cssText = "margin:8px 0 12px;padding:10px;border:1px solid #444;border-radius:10px;background:#111318";
      const imagePreview = document.createElement("img"); imagePreview.alt = "Pré-visualização da fotografia escolhida"; imagePreview.style.cssText = "display:block;width:100%;max-height:280px;object-fit:contain;border-radius:7px";
      const imagePreviewName = document.createElement("p"); imagePreviewName.style.cssText = "font-size:12px;color:#bbb;margin:8px 0";
      const removeFeedbackImage = document.createElement("button"); removeFeedbackImage.type = "button"; removeFeedbackImage.textContent = "Remover fotografia"; removeFeedbackImage.style.cssText = "padding:7px 10px;border:1px solid #666;border-radius:7px;background:transparent;color:#eee;cursor:pointer";
      imagePreviewWrap.append(imagePreview, imagePreviewName, removeFeedbackImage);
      imagePreview.title = "Clica para ampliar a fotografia";
      imagePreview.style.cursor = "zoom-in";
      imagePreview.addEventListener("click", () => {
        if (!feedbackImagePreviewUrl) return;
        const overlay = document.createElement("div");
        overlay.style.cssText = "position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:20px;background:rgba(0,0,0,.92);cursor:zoom-out";
        const enlarged = document.createElement("img");
        enlarged.src = feedbackImagePreviewUrl;
        enlarged.alt = "Fotografia de referência ampliada";
        enlarged.style.cssText = "display:block;max-width:100%;max-height:100%;object-fit:contain;border-radius:8px";
        const close = () => overlay.remove();
        overlay.addEventListener("click", close);
        overlay.appendChild(enlarged);
        document.body.appendChild(overlay);
        const onKey = event => { if (event.key === "Escape") { close(); document.removeEventListener("keydown", onKey); } };
        document.addEventListener("keydown", onKey);
      });
      let feedbackImagePreviewUrl = null;
      const clearFeedbackImagePreview = () => { if (feedbackImagePreviewUrl) URL.revokeObjectURL(feedbackImagePreviewUrl); feedbackImagePreviewUrl = null; imagePreview.removeAttribute("src"); imagePreviewName.textContent = ""; imagePreviewWrap.hidden = true; };
      imageInput.addEventListener("change", () => {
        const file = imageInput.files?.[0];
        clearFeedbackImagePreview();
        if (!file) return;
        if (!["image/jpeg", "image/png", "image/webp"].includes(file.type)) { imageInput.value = ""; feedbackStatus.textContent = "Escolhe uma imagem JPG, PNG ou WEBP."; return; }
        if (file.size > 20 * 1024 * 1024) { imageInput.value = ""; feedbackStatus.textContent = "A fotografia não pode ultrapassar 20 MB."; return; }
        feedbackImagePreviewUrl = URL.createObjectURL(file);
        imagePreview.src = feedbackImagePreviewUrl;
        imagePreviewName.textContent = file.name;
        imagePreviewWrap.hidden = false;
        feedbackStatus.textContent = "Confirma se esta é a fotografia que queres enviar.";
      });
      removeFeedbackImage.addEventListener("click", () => { imageInput.value = ""; clearFeedbackImagePreview(); feedbackStatus.textContent = "Fotografia removida. Podes escolher outra."; });
      const updateFields = () => { const changes = decisionSelect.value === "changes"; messageInput.required = changes; messageInput.placeholder = changes ? "Explica o que pretendes alterar (obrigatório)..." : "Mensagem adicional (opcional)..."; imageLabel.hidden = !changes; imageInput.hidden = !changes; imagePreviewWrap.hidden = !changes || !imageInput.files?.length; if (!changes) { imageInput.value = ""; clearFeedbackImagePreview(); } };
      decisionSelect.addEventListener("change", updateFields); updateFields();
      const sendFeedback = document.createElement("button"); sendFeedback.type = "button"; sendFeedback.textContent = "Enviar resposta à 3D.Design"; sendFeedback.style.cssText = "padding:11px 16px;border:0;border-radius:8px;background:#79c99e;color:#101114;font-weight:700;cursor:pointer";
      const feedbackStatus = document.createElement("p"); feedbackStatus.style.cssText = "font-size:13px;margin:9px 0 0;color:#a7e8b0";
      sendFeedback.addEventListener("click", async () => {
        if (decisionSelect.value === "changes" && messageInput.value.trim().length < 3) { feedbackStatus.textContent = "Explica brevemente o que pretendes alterar."; return; }
        const form = new FormData(); form.append("decision", decisionSelect.value); form.append("message", messageInput.value.trim()); form.append("selectedColors", JSON.stringify(selectedColorInputs.filter(x=>x.check.checked).map(x=>{const fields=x.pieceFields;const first=fields[0];const pieces=x.mode.value==="same"?[{length:first.length.value,width:first.width.value,height:first.height.value,description:first.description.value}]:fields.map(p=>({length:p.length.value,width:p.width.value,height:p.height.value,description:p.description.value}));return {id:Number(x.id),quantity:Number(x.quantity.value),sizeMode:x.mode.value,pieces};}))); if (imageInput.files && imageInput.files[0]) form.append("feedbackImage", imageInput.files[0]);
        sendFeedback.disabled = true; feedbackStatus.textContent = "A enviar a tua resposta...";
        try { const response = await fetch("/api/client/orders/" + encodeURIComponent(order.id) + "/feedback", { method:"POST", headers:authHeaders(), body:form }); const result = await response.json(); if (!response.ok) throw new Error(result.error || "Não foi possível enviar a resposta."); feedbackStatus.textContent = "Resposta enviada com sucesso. A 3D.Design já pode consultar a tua decisão."; await loadClientOrders(); }
        catch (error) { feedbackStatus.textContent = error.message; sendFeedback.disabled = false; }
      });
      feedbackSection.append(colorsHeading, colorsIntro, colorsBox, decisionLabel, decisionSelect, messageInput, imageLabel, imageInput, imagePreviewWrap, sendFeedback, feedbackStatus);
      card.appendChild(feedbackSection);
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
    if (submitApprovalButton) submitApprovalButton.disabled = true;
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
  if (submitApprovalButton) submitApprovalButton.disabled = !clientToken;
}

imageInput?.addEventListener("change", () => {
  showSelectedImage(imageInput.files[0]);
});

preview?.addEventListener("click", () => {
  if (!preview.src || !preview.src.startsWith("blob:")) return;
  const overlay = document.createElement("div");
  overlay.className = "client-photo-lightbox";
  overlay.style.cssText = "position:fixed;inset:0;z-index:10000;display:flex;align-items:center;justify-content:center;padding:24px;background:rgba(0,0,0,.94);cursor:zoom-out";
  const enlarged = document.createElement("img");
  enlarged.src = preview.src;
  enlarged.alt = "Pré-visualização ampliada da fotografia que será enviada";
  enlarged.style.cssText = "display:block;max-width:100%;max-height:100%;object-fit:contain;border-radius:10px;box-shadow:0 12px 50px rgba(0,0,0,.5)";
  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = event => { if (event.key === "Escape") close(); };
  overlay.addEventListener("click", close);
  enlarged.addEventListener("click", event => event.stopPropagation());
  overlay.appendChild(enlarged);
  document.body.appendChild(overlay);
  document.addEventListener("keydown", onKey);
});
preview && (preview.style.cursor = "zoom-in");

removeImage?.addEventListener("click", () => {
  imageInput.value = "";
  preview.src = "";
  previewWrap?.classList.add("hidden");
  currentTaskId = null;
  if (submitApprovalButton) submitApprovalButton.disabled = true;
});

async function submitForApproval() {
  const file = imageInput?.files?.[0];
  if (!clientToken) {
    showMessage(notice, "Tens de entrar com o teu código de acesso.", true);
    return;
  }
  if (!file) {
    showMessage(notice, "Seleciona primeiro a fotografia do projeto.", true);
    return;
  }
  const customerName = $("customerName")?.value.trim();
  const customerPhone = $("customerPhone")?.value.trim();
  const customerEmail = $("customerEmail")?.value.trim();
  const projectName = $("projectName")?.value.trim();
  const deadline = $("deadline")?.value;
  const quantity = $("quantity")?.value || "1";
  if (!customerName || !customerPhone || !customerEmail || !projectName || !deadline) {
    showMessage(notice, "Preenche nome, contacto, email, nome do projeto e prazo pretendido.", true);
    return;
  }
  if (deadline < todayLocalISO()) {
    showMessage(notice, "O prazo não pode ser anterior à data de hoje.", true);
    deadlineInput?.focus();
    return;
  }

  submitApprovalButton.disabled = true;
  uploadStatus?.classList.remove("hidden");
  uploadTitle.textContent = "A enviar o teu pedido...";
  uploadText.textContent = "Estamos a enviar a fotografia e os teus dados à 3D.Design.";
  uploadBar.style.width = "15%";
  let visualProgress = 15;
  const progressTimer = setInterval(() => {
    visualProgress = Math.min(90, visualProgress + 3);
    if (uploadBar) uploadBar.style.width = visualProgress + "%";
  }, 900);

  try {
    const profileResponse = await fetch('/api/client/profile', {
      method: 'PUT',
      headers: { ...authHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ name: customerName, phone: customerPhone, email: customerEmail })
    });
    const profileData = await profileResponse.json().catch(() => ({}));
    if (!profileResponse.ok) throw new Error(profileData.error || 'Não foi possível guardar os teus dados.');

    const formData = new FormData();
    formData.append("referenceImage", file);
    formData.append("customerName", customerName);
    formData.append("customerPhone", customerPhone);
    formData.append("customerEmail", customerEmail);
    formData.append("projectName", projectName);
    formData.append("notes", $("customerNotes")?.value.trim() || "");
    formData.append("deadline", deadline);
    formData.append("quantity", quantity);
    const selectedRequestColors = requestColorSelections.filter(x => x.check.checked).map(x => ({ id:x.id, quantity:Number(x.qty.value) }));
    if (!selectedRequestColors.length) throw new Error("Seleciona pelo menos uma cor e indica a quantidade.");
    if (selectedRequestColors.some(x => !Number.isInteger(x.quantity) || x.quantity < 1 || x.quantity > 10000)) throw new Error("Confirma a quantidade de cada cor.");
    formData.append("selectedColors", JSON.stringify(selectedRequestColors));

    const response = await fetch("/api/client/orders", {
      method: "POST",
      headers: authHeaders(),
      body: formData
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok || !data.success) throw new Error(data.error || "Não foi possível enviar o pedido.");

    clearInterval(progressTimer);
    if (uploadBar) uploadBar.style.width = "100%";
    uploadTitle.textContent = "Pedido recebido com sucesso!";
    uploadText.textContent = "A 3D.Design recebeu a tua fotografia e os teus dados. Entraremos em contacto após analisar o pedido.";
    submitApprovalButton.textContent = "Pedido enviado";
    showMessage(notice, "O teu pedido foi enviado à 3D.Design.");
    imageInput.value = "";
    preview.src = "";
    previewWrap?.classList.add("hidden");
    await loadClientOrders();
  } catch (error) {
    clearInterval(progressTimer);
    uploadTitle.textContent = "Não foi possível enviar";
    uploadText.textContent = error.message;
    showMessage(notice, error.message, true);
    submitApprovalButton.disabled = false;
    submitApprovalButton.textContent = "Enviar pedido à 3D.Design";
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
