const NOTIFY_EMAIL = "pedro.impressora3d@gmail.com";
const MAIN_FOLDER_NAME = "3D.Design - Aprovações";
const DRIVE_UPLOAD_URL = "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id,name,webViewLink";
const CHUNK_BYTES = 256 * 1024;

function doGet() {
  return jsonResponse({ success: true, message: "Servidor de aprovações 3D.Design ativo." });
}

function doPost(e) {
  try {
    const secret = PropertiesService.getScriptProperties().getProperty("UPLOAD_SECRET");
    if (!secret) throw new Error("Falta configurar a chave de segurança.");
    const data = JSON.parse((e && e.postData && e.postData.contents) || "{}");
    if (data.secret !== secret) throw new Error("Pedido não autorizado.");

    if (data.action === "new_order") return sendNewOrder(data);
    if (data.action === "send_quote") return sendQuoteEmail(data);
    if (data.action === "send_status") return sendStatusEmail(data);
    if (data.action === "start_upload") return startChunkedUpload(data);
    if (data.action === "upload_chunk") return receiveUploadChunk(data);
    if (data.action === "finalize_upload") return finalizeChunkedUpload(data);

    // Compatibilidade temporária com versões antigas do servidor.
    return saveOrder(data);
  } catch (error) {
    console.error(error);
    return jsonResponse({ success: false, error: error.message || "Erro ao processar o pedido." });
  }
}

// CRIAR PASTA E SESSÕES DE UPLOAD RESUMÍVEL NO GOOGLE DRIVE
function startChunkedUpload(data) {
  if (!Array.isArray(data.files) || !data.files.length || data.files.length > 10) {
    throw new Error("Lista de ficheiros inválida.");
  }

  const mainFolder = getOrCreateFolder(MAIN_FOLDER_NAME);
  const stamp = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd_HH-mm-ss");
  const clientId = String(data.clientId || "cliente").replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 60) || "cliente";
  const folder = mainFolder.createFolder(stamp + "_Cliente_" + clientId);
  const uploads = [];

  try {
    data.files.forEach(function(file, index) {
      const name = safeFileName(file.name || ("ficheiro-" + (index + 1)));
      const mimeType = String(file.mimeType || "application/octet-stream");
      const size = Number(file.size);
      if (!Number.isSafeInteger(size) || size < 1) throw new Error("Tamanho inválido para " + name + ".");
      const uploadUrl = createDriveResumableSession(folder.getId(), name, mimeType, size);
      uploads.push({ index: index, name: name, uploadUrl: uploadUrl });
    });
  } catch (error) {
    folder.setTrashed(true);
    throw error;
  }

  return jsonResponse({
    success: true,
    uploadId: Utilities.getUuid(),
    folderId: folder.getId(),
    folderUrl: folder.getUrl(),
    uploads: uploads
  });
}

function createDriveResumableSession(folderId, name, mimeType, size) {
  const metadata = { name: name, mimeType: mimeType, parents: [folderId] };
  const response = UrlFetchApp.fetch(DRIVE_UPLOAD_URL, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify(metadata),
    headers: {
      Authorization: "Bearer " + ScriptApp.getOAuthToken(),
      "X-Upload-Content-Type": mimeType,
      "X-Upload-Content-Length": String(size)
    },
    muteHttpExceptions: true
  });

  const status = response.getResponseCode();
  const headers = response.getAllHeaders();
  const uploadUrl = headers.Location || headers.location;
  if (status < 200 || status >= 300 || !uploadUrl) {
    console.error("Falha ao iniciar sessão resumível do Drive:", status, response.getContentText());
    throw new Error("O Google Drive não conseguiu iniciar o envio de " + name + ".");
  }
  return String(uploadUrl);
}

// RECEBER UM BLOCO E ENCAMINHÁ-LO DIRETAMENTE PARA A SESSÃO RESUMÍVEL DO DRIVE
function receiveUploadChunk(data) {
  const uploadUrl = String(data.uploadUrl || "");
  if (!/^https:\/\/www\.googleapis\.com\/upload\/drive\/v3\/files\?/.test(uploadUrl)) {
    throw new Error("Sessão de envio inválida.");
  }

  const start = Number(data.start);
  const end = Number(data.end);
  const total = Number(data.total);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) ||
      !Number.isSafeInteger(total) || start < 0 || end < start || end >= total) {
    throw new Error("Intervalo do bloco inválido.");
  }

  const bytes = Utilities.base64Decode(String(data.base64 || ""));
  if (bytes.length !== end - start + 1) throw new Error("O tamanho do bloco recebido não corresponde ao intervalo.");
  if (start % CHUNK_BYTES !== 0) throw new Error("O bloco não está alinhado com o tamanho exigido pelo Google Drive.");
  if (end + 1 < total && bytes.length % CHUNK_BYTES !== 0) {
    throw new Error("Os blocos intermédios têm de ter 256 KiB.");
  }

  const response = UrlFetchApp.fetch(uploadUrl, {
    method: "put",
    contentType: "application/octet-stream",
    payload: bytes,
    headers: {
      Authorization: "Bearer " + ScriptApp.getOAuthToken(),
      "Content-Range": "bytes " + start + "-" + end + "/" + total
    },
    muteHttpExceptions: true
  });

  const status = response.getResponseCode();
  if (status === 308) return jsonResponse({ success: true, complete: false });
  if (status === 200 || status === 201) {
    const result = JSON.parse(response.getContentText() || "{}");
    if (!result.id) throw new Error("O Drive terminou o envio sem devolver o identificador do ficheiro.");
    return jsonResponse({ success: true, complete: true, fileId: result.id, name: result.name || "" });
  }

  console.error("Falha ao enviar bloco para o Drive:", status, response.getContentText());
  throw new Error("O Google Drive recusou um bloco do ficheiro (HTTP " + status + ").");
}

// FINALIZAR A ENCOMENDA: VALIDAR FICHEIROS, CRIAR PDF E ENVIAR EMAILS
function finalizeChunkedUpload(data) {
  const customer = data.customer || {};
  const quantity = Number(data.quantity || customer.quantity || 1);
  const folderId = String(data.folderId || "");
  const files = data.files || [];

  if (!folderId || !Array.isArray(files) || !files.length) throw new Error("Faltam dados para finalizar o envio.");
  if (!customer.name || !customer.email || !customer.phone || !customer.deadline) {
    throw new Error("Faltam dados obrigatórios do cliente.");
  }
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error("Número de unidades inválido.");

  const folder = DriveApp.getFolderById(folderId);
  const savedFiles = [];

  files.forEach(function(item) {
    if (!item.id) throw new Error("Um dos ficheiros não foi confirmado pelo Google Drive.");
    const file = DriveApp.getFileById(String(item.id));
    let belongsToFolder = false;
    const parents = file.getParents();
    while (parents.hasNext()) {
      if (parents.next().getId() === folderId) {
        belongsToFolder = true;
        break;
      }
    }
    if (!belongsToFolder) throw new Error("Foi recebido um ficheiro fora da pasta da encomenda.");
    savedFiles.push(file.getName());
  });

  const clientId = String(data.clientId || "cliente").replace(/[^a-zA-Z0-9_-]/g, "");
  const date = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd_HH-mm-ss");
  const projectName = String(data.projectName || "Modelo 3D");
  const taskId = String(data.taskId || "N/D");

  const orderInfo =
    "ENCOMENDA 3D.DESIGN\n\n" +
    "Cliente: " + customer.name + "\n" +
    "Contacto: " + customer.phone + "\n" +
    "Email: " + customer.email + "\n" +
    "Código: " + clientId + "\n" +
    "Número de unidades: " + quantity + "\n" +
    "Data limite pretendida: " + customer.deadline + "\n" +
    "Observações: " + (customer.notes || "Sem observações") + "\n" +
    "Projeto: " + projectName + "\n" +
    "ID Meshy: " + taskId + "\n" +
    "Data de receção: " + date + "\n\n" +
    "Ficheiros:\n" + savedFiles.join("\n");

  folder.createFile("Dados_da_encomenda.txt", orderInfo);

  const pdfHtml =
    '<html><head><meta charset="UTF-8"></head>' +
    '<body style="font-family:Arial,sans-serif;padding:30px;color:#222;">' +
    '<h1>3D.Design</h1><h2>Ficha de encomenda</h2><hr>' +
    '<p><b>Cliente:</b> ' + escapeHtml(customer.name) + '</p>' +
    '<p><b>Contacto:</b> ' + escapeHtml(customer.phone) + '</p>' +
    '<p><b>Email:</b> ' + escapeHtml(customer.email) + '</p>' +
    '<p><b>Código:</b> ' + escapeHtml(clientId) + '</p>' +
    '<p><b>Projeto:</b> ' + escapeHtml(projectName) + '</p>' +
    '<p><b>Número de unidades:</b> ' + quantity + '</p>' +
    '<p><b>Prazo pretendido:</b> ' + escapeHtml(customer.deadline) + '</p>' +
    '<p><b>Observações:</b> ' + escapeHtml(customer.notes || "Sem observações") + '</p>' +
    '<p><b>ID do modelo:</b> ' + escapeHtml(taskId) + '</p>' +
    '<hr><h3>Ficheiros recebidos</h3><ul>' +
    savedFiles.map(function(name) { return '<li>' + escapeHtml(name) + '</li>'; }).join("") +
    '</ul><p>Data de receção: ' + escapeHtml(date) + '</p></body></html>';

  const pdf = Utilities.newBlob(pdfHtml, "text/html", "Ficha.html")
    .getAs(MimeType.PDF)
    .setName("Ficha_Encomenda_" + clientId + ".pdf");
  folder.createFile(pdf);

  const folderUrl = folder.getUrl();
  MailApp.sendEmail({
    to: NOTIFY_EMAIL,
    subject: "Nova encomenda - " + customer.name,
    body: orderInfo + "\n\nPasta Google Drive:\n" + folderUrl,
    attachments: [pdf].concat(attachmentBlobs)
  });

  MailApp.sendEmail({
    to: customer.email,
    subject: "Recebemos a tua encomenda - 3D.Design",
    body:
      "Olá " + customer.name + ",\n\n" +
      "Recebemos a tua encomenda com sucesso.\n\n" +
      "Projeto: " + projectName + "\n" +
      "Número de unidades: " + quantity + "\n" +
      "Prazo pretendido: " + customer.deadline + "\n\n" +
      "A nossa equipa irá analisar o projeto e entraremos em contacto contigo para informar sobre o estado da encomenda.\n\n" +
      "Obrigado pela confiança!\n3D.Design"
  });

  return jsonResponse({
    success: true,
    message: "Encomenda guardada e emails enviados.",
    folderUrl: folderUrl
  });
}

// COMPATIBILIDADE COM O ENVIO ANTIGO NUM ÚNICO PEDIDO JSON
function saveOrder(data) {
  if (!Array.isArray(data.files) || !data.files.length) throw new Error("Não foram recebidos ficheiros.");
  const customer = data.customer || {};
  const quantity = Number(data.quantity || customer.quantity || 1);
  if (!customer.name || !customer.email || !customer.phone || !customer.deadline) throw new Error("Faltam dados obrigatórios do cliente.");
  if (!Number.isInteger(quantity) || quantity < 1) throw new Error("Número de unidades inválido.");

  const totalSize = data.files.reduce(function(sum, file) {
    return sum + (file.base64 ? file.base64.length * 0.75 : 0);
  }, 0);
  if (totalSize > 40 * 1024 * 1024) throw new Error("Os ficheiros ultrapassam o limite permitido no modo antigo.");

  const mainFolder = getOrCreateFolder(MAIN_FOLDER_NAME);
  const date = Utilities.formatDate(new Date(), Session.getScriptTimeZone(), "yyyy-MM-dd_HH-mm-ss");
  const clientId = String(data.clientId || "cliente").replace(/[^a-zA-Z0-9_-]/g, "");
  const folder = mainFolder.createFolder(date + "_Cliente_" + clientId);
  const savedFiles = [];
  const attachmentBlobs = [];

  data.files.forEach(function(file) {
    if (!file.name || !file.base64) return;
    const safeName = safeFileName(file.name);
    const bytes = Utilities.base64Decode(file.base64);
    const blob = Utilities.newBlob(bytes, file.mimeType || "application/octet-stream", safeName);
    savedFiles.push(folder.createFile(blob).getName());
    attachmentBlobs.push(blob);
  });
  if (!savedFiles.length) throw new Error("Não foi possível guardar os ficheiros.");

  const orderInfo =
    "ENCOMENDA 3D.DESIGN\n\n" +
    "Cliente: " + customer.name + "\n" +
    "Contacto: " + customer.phone + "\n" +
    "Email: " + customer.email + "\n" +
    "Código: " + clientId + "\n" +
    "Número de unidades: " + quantity + "\n" +
    "Data limite pretendida: " + customer.deadline + "\n" +
    "Observações: " + (customer.notes || "Sem observações") + "\n" +
    "Projeto: " + (data.projectName || "Modelo 3D") + "\n" +
    "ID Meshy: " + (data.taskId || "N/D") + "\n" +
    "Data de receção: " + date + "\n\n" +
    "Ficheiros:\n" + savedFiles.join("\n");
  folder.createFile("Dados_da_encomenda.txt", orderInfo);

  const pdfHtml =
    '<html><head><meta charset="UTF-8"></head><body style="font-family:Arial,sans-serif;padding:30px;color:#222;">' +
    '<h1>3D.Design</h1><h2>Ficha de encomenda</h2><hr>' +
    '<p><b>Cliente:</b> ' + escapeHtml(customer.name) + '</p>' +
    '<p><b>Contacto:</b> ' + escapeHtml(customer.phone) + '</p>' +
    '<p><b>Email:</b> ' + escapeHtml(customer.email) + '</p>' +
    '<p><b>Código:</b> ' + escapeHtml(clientId) + '</p>' +
    '<p><b>Projeto:</b> ' + escapeHtml(data.projectName || "Modelo 3D") + '</p>' +
    '<p><b>Número de unidades:</b> ' + quantity + '</p>' +
    '<p><b>Prazo pretendido:</b> ' + escapeHtml(customer.deadline) + '</p>' +
    '<p><b>Observações:</b> ' + escapeHtml(customer.notes || "Sem observações") + '</p>' +
    '<p><b>ID do modelo:</b> ' + escapeHtml(data.taskId || "N/D") + '</p>' +
    '<hr><h3>Ficheiros recebidos</h3><ul>' +
    savedFiles.map(function(name) { return '<li>' + escapeHtml(name) + '</li>'; }).join("") +
    '</ul><p>Data de receção: ' + escapeHtml(date) + '</p></body></html>';
  const pdf = Utilities.newBlob(pdfHtml, "text/html", "Ficha.html").getAs(MimeType.PDF).setName("Ficha_Encomenda_" + clientId + ".pdf");
  folder.createFile(pdf);
  const folderUrl = folder.getUrl();

  MailApp.sendEmail({
    to: NOTIFY_EMAIL,
    subject: "Nova encomenda - " + customer.name,
    body: orderInfo + "\n\nPasta Google Drive:\n" + folderUrl,
    attachments: [pdf]
  });
  MailApp.sendEmail({
    to: customer.email,
    subject: "Recebemos a tua encomenda - 3D.Design",
    body:
      "Olá " + customer.name + ",\n\nRecebemos a tua encomenda com sucesso.\n\n" +
      "Projeto: " + (data.projectName || "Modelo 3D") + "\n" +
      "Número de unidades: " + quantity + "\n" +
      "Prazo pretendido: " + customer.deadline + "\n\n" +
      "A nossa equipa irá analisar o projeto e entraremos em contacto contigo para informar sobre o estado da encomenda.\n\n" +
      "Obrigado pela confiança!\n3D.Design"
  });
  return jsonResponse({ success: true, message: "Encomenda guardada e emails enviados.", folderUrl: folderUrl });
}

// NOVO PEDIDO INICIAL: validar os dados e reutilizar o envio com anexo
function sendNewOrder(data) {
  if (!Array.isArray(data.files) || data.files.length !== 1) throw new Error("É necessária uma fotografia do projeto.");
  const file = data.files[0];
  if (!file.name || !file.base64 || !/^image\/(jpeg|png|webp)$/.test(file.mimeType || "")) {
    throw new Error("A fotografia recebida não é válida.");
  }
  return saveOrder(data);
}

// ENVIAR AS TRÊS PROPOSTAS DE ORÇAMENTO
function sendQuoteEmail(data) {
  const customer = data.customer || {};
  const options = data.options || [];
  if (!customer.name || !customer.email || !data.responseUrl) throw new Error("Faltam dados para enviar o orçamento.");
  if (!Array.isArray(options) || ![1, 3].includes(options.length)) throw new Error("O orçamento tem de conter uma proposta ou três opções.");

  let optionsHtml = "";
  let optionsText = "";
  options.forEach(function(option, index) {
    const title = escapeHtml(option.title || "");
    const description = escapeHtml(option.description || "");
    const price = Number(option.price);
    if (!title || !Number.isFinite(price) || price < 0) throw new Error("Uma das propostas tem dados inválidos.");
    optionsHtml += '<div style="border:1px solid #ddd;border-radius:10px;padding:18px;margin:15px 0;">' +
      '<h2>' + title + '</h2><p>' + description + '</p><p style="font-size:24px;font-weight:bold;">' +
      price.toFixed(2).replace(".", ",") + ' €</p></div>';
    optionsText += (index + 1) + ". " + option.title + "\n" + (option.description || "") + "\n" + price.toFixed(2) + " €\n\n";
  });

  const message = String(data.message || '').trim();
  const messageHtml = message ? '<div style="background:#f4f4f4;padding:14px;border-radius:8px;margin:18px 0;"><b>Mensagem da 3D.Design</b><p>' + escapeHtml(message).replace(/\\n/g, '<br>') + '</p></div>' : '';
  const htmlBody = '<div style="font-family:Arial,sans-serif;max-width:650px;margin:auto;color:#222;">' +
    '<h1>3D.Design</h1><p>Olá ' + escapeHtml(customer.name) + ',</p>' +
    '<p>Preparámos ' + (options.length === 1 ? 'o orçamento para o projeto <b>' : 'três propostas para o projeto <b>') + escapeHtml(data.projectName || "Projeto 3D") + '</b>.</p>' +
    optionsHtml + messageHtml + '<p>' + (options.length === 1 ? 'Para aceitar ou recusar o orçamento, utiliza o botão:' : 'Para escolher uma proposta ou recusar todas, utiliza o botão:') + '</p>' +
    '<p style="text-align:center;margin:30px;"><a href="' + escapeHtml(data.responseUrl) + '" ' +
    'style="background:#111;color:#fff;padding:15px 25px;text-decoration:none;border-radius:7px;">' +
    'Consultar e responder ao orçamento</a></p><p>Obrigado pela confiança!<br><b>3D.Design</b></p></div>';
  const textBody = "Olá " + customer.name + ",\n\nPreparámos " + (options.length === 1 ? "o orçamento para o projeto " : "três propostas para o projeto ") +
    (data.projectName || "Projeto 3D") + ".\n\n" + optionsText + (message ? "Mensagem da 3D.Design:\n" + message + "\n\n" : "") + "Consulta e responde aqui:\n" + data.responseUrl + "\n\n3D.Design";
  MailApp.sendEmail({ to: customer.email, subject: "Propostas de orçamento - 3D.Design", body: textBody, htmlBody: htmlBody });
  return jsonResponse({ success: true, message: "Orçamento enviado ao cliente." });
}

// NOTIFICAÇÕES DE ALTERAÇÃO DE ESTADO
function sendStatusEmail(data) {
  const customer = data.customer || {};
  if (!customer.email || !data.status) throw new Error("Faltam dados para a notificação.");
  const project = data.projectName || "Projeto 3D";
  const quantity = Number(data.quantity || 1);
  const status = String(data.status);
  let selectedText = "";
  if (data.selectedOption) {
    selectedText = "\nProposta escolhida: " + data.selectedOption.title +
      "\nValor: " + Number(data.selectedOption.price).toFixed(2) + " €\n";
  }
  MailApp.sendEmail({
    to: customer.email,
    subject: "Atualização da tua encomenda - 3D.Design",
    body: "Olá " + (customer.name || "") + ",\n\nO estado da tua encomenda foi atualizado.\n\n" +
      "Projeto: " + project + "\nNúmero de unidades: " + quantity + "\nNovo estado: " + status + "\n" +
      selectedText + "\nObrigado pela confiança!\n3D.Design"
  });
  if (data.notifyAdmin === true) {
    MailApp.sendEmail({
      to: NOTIFY_EMAIL,
      subject: "Encomenda aprovada - " + project,
      body: "Uma encomenda foi aprovada.\n\nCliente: " + (customer.name || "") + "\nEmail: " +
        customer.email + "\nProjeto: " + project + "\nNúmero de unidades: " + quantity +
        "\nEstado: " + status + "\n" + selectedText
    });
  }
  return jsonResponse({ success: true, message: "Notificações enviadas." });
}

function safeFileName(name) {
  return String(name || "ficheiro").replace(/[\\/:*?"<>|]/g, "_").slice(0, 100);
}

function escapeHtml(value) {
  return String(value)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getOrCreateFolder(name) {
  const folders = DriveApp.getFoldersByName(name);
  return folders.hasNext() ? folders.next() : DriveApp.createFolder(name);
}

function jsonResponse(data) {
  return ContentService.createTextOutput(JSON.stringify(data))
    .setMimeType(ContentService.MimeType.JSON);
}
function testarPermissoes() {
  const resposta = UrlFetchApp.fetch("https://www.google.com");
  Logger.log("HTTP: " + resposta.getResponseCode());
  Logger.log("Autorização externa OK");
}
