
const input = document.querySelector('#imageInput');
const dropzone = document.querySelector('#dropzone');
const previewWrap = document.querySelector('#previewWrap');
const preview = document.querySelector('#preview');
const generate = document.querySelector('#generate');
const viewerEmpty = document.querySelector('#viewerEmpty');
const modelViewer = document.querySelector('#modelViewer');
const progressCard = document.querySelector('#progressCard');
const notice = document.querySelector('#notice');

const accessPanel = document.querySelector('#accessPanel');
const accessCodeInput = document.querySelector('#accessCode');
const accessButton = document.querySelector('#accessButton');
const accessMessage = document.querySelector('#accessMessage');
const accessStatus = document.querySelector('#accessStatus');
const workspace = document.querySelector('#workspace');

let selectedFile = null;
let previewUrl = null;
let pollTimer = null;
let clientCode = null;
let remaining = 0;

function showNotice(message) {
  notice.textContent = message;
}

function formatBytes(bytes) {
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(0)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function updateRemaining(value) {
  remaining = value;

  accessStatus.textContent =
    `Gerações disponíveis: ${remaining} de 2`;

  accessStatus.classList.remove('hidden');

  if (remaining <= 0) {
    generate.disabled = true;
    showNotice(
      'Atingiste o limite de 2 gerações. Contacta a 3D.Design para solicitar mais gerações.'
    );
  }
}

// Entrar com código de cliente
async function checkAccess() {
  const code = accessCodeInput.value.trim();

  if (!code) {
    accessMessage.textContent = 'Introduz o teu código de acesso.';
    return;
  }

  accessButton.disabled = true;
  accessMessage.textContent = 'A verificar código...';

  try {
    const response = await fetch('/api/access/check', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json'
      },
      body: JSON.stringify({ code })
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || 'Código inválido.');
    }

    clientCode = code;
    accessPanel.classList.add('hidden');
    workspace.classList.remove('hidden');

    updateRemaining(data.remaining);

    if (data.remaining > 0) {
      showNotice('Código validado. Podes começar a criar o teu modelo 3D.');
    }

  } catch (error) {
    accessMessage.textContent = error.message;
  } finally {
    accessButton.disabled = false;
  }
}

accessButton.addEventListener('click', checkAccess);

accessCodeInput.addEventListener('keydown', event => {
  if (event.key === 'Enter') checkAccess();
});

// Selecionar imagem
function setFile(file) {
  if (!file) return;

  if (remaining <= 0 || !clientCode) {
    showNotice('Não tens gerações disponíveis.');
    return;
  }

  if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type)) {
    showNotice('Formato não suportado. Escolhe JPG, PNG ou WEBP.');
    return;
  }

  if (file.size > 20 * 1024 * 1024) {
    showNotice('A imagem ultrapassa o limite de 20 MB.');
    return;
  }

  selectedFile = file;

  if (previewUrl) URL.revokeObjectURL(previewUrl);

  previewUrl = URL.createObjectURL(file);
  preview.src = previewUrl;

  document.querySelector('#fileName').textContent = file.name;
  document.querySelector('#fileSize').textContent = formatBytes(file.size);

  dropzone.classList.add('hidden');
  previewWrap.classList.remove('hidden');

  generate.disabled = false;

  showNotice('Imagem carregada. Podes iniciar a geração.');
}

input.addEventListener('change', event => {
  setFile(event.target.files[0]);
});

document.querySelector('#removeImage').addEventListener('click', () => {
  selectedFile = null;
  input.value = '';

  previewWrap.classList.add('hidden');
  dropzone.classList.remove('hidden');

  generate.disabled = true;

  if (previewUrl) {
    URL.revokeObjectURL(previewUrl);
    previewUrl = null;
  }
});

for (const event of ['dragenter', 'dragover']) {
  dropzone.addEventListener(event, eventObject => {
    eventObject.preventDefault();
    dropzone.classList.add('drag');
  });
}

for (const event of ['dragleave', 'drop']) {
  dropzone.addEventListener(event, eventObject => {
    eventObject.preventDefault();
    dropzone.classList.remove('drag');
  });
}

dropzone.addEventListener('drop', event => {
  setFile(event.dataTransfer.files[0]);
});

// Barra de progresso
function setProgress(title, message, value) {
  viewerEmpty.classList.add('hidden');
  modelViewer.classList.add('hidden');
  progressCard.classList.remove('hidden');

  document.querySelector('#progressTitle').textContent = title;
  document.querySelector('#progressText').textContent = message;
  document.querySelector('#progressBar').style.width = `${value}%`;
}

// Consultar geração
async function pollTask(taskId) {
  const started = Date.now();
  let finished = false;

  async function poll() {
    if (finished) return;

    try {
      const response = await fetch(
        `/api/task/${encodeURIComponent(taskId)}`
      );

      const task = await response.json();

      if (!response.ok) {
        throw new Error(task.error || 'Erro ao consultar a geração.');
      }

      const elapsed = Math.floor((Date.now() - started) / 1000);

      const progress = task.progress ??
        Math.min(92, 12 + elapsed * 1.2);

      if (task.status === 'SUCCEEDED') {
        finished = true;
        clearInterval(pollTimer);

        progressCard.classList.add('hidden');

        if (task.output?.models?.glb) {
          modelViewer.src =
            `/api/task/${encodeURIComponent(taskId)}/model/glb`;

          modelViewer.classList.remove('hidden');
          viewerEmpty.classList.add('hidden');
        } else {
          viewerEmpty.classList.remove('hidden');
        }

        document.querySelector('#resultName').textContent =
          'Modelo concluído';

        document.querySelector('#resultMeta').textContent =
          task.output?.faceCount
            ? `${task.output.faceCount.toLocaleString('pt-PT')} faces`
            : 'Pré-visualização 3D';

        showNotice(
          'Modelo gerado com sucesso! Podes rodar e observar o teu modelo em 3D.'
        );

        generate.disabled = remaining <= 0 || !selectedFile;
        generate.innerHTML =
          '<span>✦</span> Gerar novo modelo <span class="arrow">→</span>';

      } else if (
        task.status === 'FAILED' ||
        task.status === 'CANCELED'
      ) {
        finished = true;
        clearInterval(pollTimer);

        progressCard.classList.add('hidden');
        viewerEmpty.classList.remove('hidden');

        showNotice(
          task.error || 'A geração falhou. Contacta a 3D.Design.'
        );

        generate.disabled = remaining <= 0 || !selectedFile;
        generate.innerHTML =
          '<span>✦</span> Tentar novamente <span class="arrow">→</span>';

      } else {
        setProgress(
          'A criar o teu modelo 3D...',
          `Estado: ${task.status || 'em processamento'} · ${elapsed}s decorridos`,
          progress
        );
      }

    } catch (error) {
      finished = true;
      clearInterval(pollTimer);

      progressCard.classList.add('hidden');
      viewerEmpty.classList.remove('hidden');

      showNotice(error.message);

      generate.disabled = remaining <= 0 || !selectedFile;
      generate.innerHTML =
        '<span>✦</span> Tentar novamente <span class="arrow">→</span>';
    }
  }

  await poll();

  if (!finished) {
    pollTimer = setInterval(poll, 5000);
  }
}

// Iniciar geração
generate.addEventListener('click', async () => {
  if (!selectedFile || !clientCode || remaining <= 0) return;

  clearInterval(pollTimer);

  generate.disabled = true;
  generate.textContent = 'A enviar imagem...';

  document.querySelector('#resultName').textContent =
    'Geração em curso';

  document.querySelector('#resultMeta').textContent =
    'A IA está a processar a imagem';

  setProgress(
    'A iniciar a inteligência artificial...',
    'A enviar a imagem em segurança.',
    5
  );

  const form = new FormData();

  form.append('image', selectedFile);
  form.append('code', clientCode);
  form.append('quality', document.querySelector('#quality').value);
  form.append(
    'texture',
    document.querySelector('#texture').checked ? 'true' : 'false'
  );

  try {
    const response = await fetch('/api/generate', {
      method: 'POST',
      body: form
    });

    const data = await response.json();

    if (!response.ok) {
      throw new Error(data.error || 'Não foi possível iniciar a geração.');
    }

    updateRemaining(Math.max(0, remaining - 1));

    showNotice('Pedido enviado. A geração pode demorar alguns minutos.');

    generate.textContent = 'A gerar modelo...';

    await pollTask(data.taskId);

  } catch (error) {
    progressCard.classList.add('hidden');
    viewerEmpty.classList.remove('hidden');

    showNotice(error.message);

    generate.disabled = remaining <= 0 || !selectedFile;
    generate.innerHTML =
      '<span>✦</span> Tentar novamente <span class="arrow">→</span>';
  }
});

// Verificar ligação ao servidor
fetch('/api/health')
  .then(response => response.json())
  .then(data => {
    if (!data.configured) {
      showNotice('O servidor ainda não está configurado.');
    }
  })
  .catch(() => {
    showNotice('Não foi possível verificar a ligação ao servidor.');
  });
