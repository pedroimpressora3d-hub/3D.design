
const input = document.querySelector('#imageInput');
const dropzone = document.querySelector('#dropzone');
const previewWrap = document.querySelector('#previewWrap');
const preview = document.querySelector('#preview');
const generate = document.querySelector('#generate');
const viewerEmpty = document.querySelector('#viewerEmpty');
const modelViewer = document.querySelector('#modelViewer');
const progressCard = document.querySelector('#progressCard');
const notice = document.querySelector('#notice');

let selectedFile = null;
let previewUrl = null;
let pollTimer = null;

function formatBytes(bytes) {
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(0)} KB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function showNotice(message) {
  notice.textContent = message;
}

function setFile(file) {
  if (!file) return;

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

  showNotice('Imagem carregada. Confirma as definições e inicia a geração.');
}

input.addEventListener('change', e => setFile(e.target.files[0]));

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
  dropzone.addEventListener(event, e => {
    e.preventDefault();
    dropzone.classList.add('drag');
  });
}

for (const event of ['dragleave', 'drop']) {
  dropzone.addEventListener(event, e => {
    e.preventDefault();
    dropzone.classList.remove('drag');
  });
}

dropzone.addEventListener('drop', e => {
  setFile(e.dataTransfer.files[0]);
});

function setProgress(title, message, value) {
  viewerEmpty.classList.add('hidden');
  modelViewer.classList.add('hidden');
  progressCard.classList.remove('hidden');

  document.querySelector('#progressTitle').textContent = title;
  document.querySelector('#progressText').textContent = message;
  document.querySelector('#progressBar').style.width = `${value}%`;
}

// Criar endereços de download através do nosso servidor
function showDownloads(taskId, models) {
  const formats = [
    ['stl', 'STL'],
    ['obj', 'OBJ'],
    ['glb', 'GLB']
  ];

  document.querySelector('#downloads').innerHTML = formats.map(([key, label]) => {
    if (!models?.[key]) {
      return `<span class="download-disabled">${label}</span>`;
    }

    const url = `/api/task/${encodeURIComponent(taskId)}/model/${key}`;

    return `
      <a href="${url}" download="modelo-3d.${key}">
        ${label} ↓
      </a>
    `;
  }).join('');
}

// Consultar geração
async function pollTask(taskId) {
  const started = Date.now();

  const poll = async () => {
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
        clearInterval(pollTimer);

        progressCard.classList.add('hidden');

        if (task.output?.models?.glb) {
          // IMPORTANTE: carregar o modelo através do nosso servidor
          modelViewer.src =
            `/api/task/${encodeURIComponent(taskId)}/model/glb`;

          modelViewer.classList.remove('hidden');
          viewerEmpty.classList.add('hidden');
        } else {
          viewerEmpty.classList.remove('hidden');
        }

        showDownloads(taskId, task.output?.models || {});

        document.querySelector('#resultName').textContent =
          'Modelo concluído';

        document.querySelector('#resultMeta').textContent =
          `${task.output?.faceCount
            ? task.output.faceCount.toLocaleString('pt-PT') + ' faces · '
            : ''}GLB · STL · OBJ`;

        showNotice(
          'Modelo gerado. Verifica escala, base, espessuras e malha no Bambu Studio antes de imprimir.'
        );

        generate.disabled = !selectedFile;
        generate.innerHTML =
          '<span>✦</span> Gerar novo modelo <span class="arrow">→</span>';

      } else if (
        task.status === 'FAILED' ||
        task.status === 'CANCELED'
      ) {
        clearInterval(pollTimer);

        progressCard.classList.add('hidden');
        viewerEmpty.classList.remove('hidden');

        showNotice(
          task.error || 'A geração falhou. Tenta novamente com outra imagem.'
        );

        generate.disabled = !selectedFile;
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
      clearInterval(pollTimer);

      progressCard.classList.add('hidden');
      viewerEmpty.classList.remove('hidden');

      showNotice(error.message);

      generate.disabled = !selectedFile;
      generate.innerHTML =
        '<span>✦</span> Tentar novamente <span class="arrow">→</span>';
    }
  };

  await poll();

  pollTimer = setInterval(poll, 5000);
}

// Iniciar geração
generate.addEventListener('click', async () => {
  if (!selectedFile) return;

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
      throw new Error(
        data.error || 'Não foi possível iniciar a geração.'
      );
    }

    showNotice('Pedido enviado. A geração pode demorar alguns minutos.');

    generate.textContent = 'A gerar modelo...';

    await pollTask(data.taskId);

  } catch (error) {
    progressCard.classList.add('hidden');
    viewerEmpty.classList.remove('hidden');

    showNotice(error.message);

    generate.disabled = !selectedFile;
    generate.innerHTML =
      '<span>✦</span> Tentar novamente <span class="arrow">→</span>';
  }
});

// Verificar configuração do servidor
fetch('/api/health')
  .then(r => r.json())
  .then(data => {
    if (!data.configured) {
      showNotice(
        'Configuração necessária: adiciona a tua chave Meshy ao servidor.'
      );
    }
  })
  .catch(() => {
    showNotice('Não foi possível verificar a ligação ao servidor.');
  });
