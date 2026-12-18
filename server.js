
import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const app = express();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }
});

const API = 'https://api.meshy.ai/openapi/v2';

app.use(express.static(path.join(__dirname, 'public')));

// Chave API da Meshy
function apiHeaders() {
  if (!process.env.MESHY_API_KEY) {
    const err = new Error(
      'Falta configurar a chave MESHY_API_KEY.'
    );
    err.status = 503;
    throw err;
  }

  return {
    Authorization: `Bearer ${process.env.MESHY_API_KEY}`
  };
}

// Verificar servidor
app.get('/api/health', (_req, res) => {
  res.json({
    ok: true,
    configured: Boolean(process.env.MESHY_API_KEY)
  });
});

// Iniciar geração 3D
app.post('/api/generate', upload.single('image'), async (req, res) => {
  try {
    const headers = apiHeaders();

    if (!req.file) {
      return res.status(400).json({
        error: 'Seleciona uma imagem primeiro.'
      });
    }

    const allowed = [
      'image/jpeg',
      'image/png',
      'image/webp'
    ];

    if (!allowed.includes(req.file.mimetype)) {
      return res.status(400).json({
        error: 'Formato não suportado. Usa JPG, PNG ou WEBP.'
      });
    }

    const dataUri =
      `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;

    const body = {
      image_url: dataUri,
      ai_model: req.body.quality === 'clean'
        ? 'meshy-t2.5'
        : 'meshy-7.5',
      should_texture: req.body.texture !== 'false',
      target_formats: ['glb', 'stl', 'obj'],
      image_enhancement: true,
      auto_size: true,
      origin_at: 'bottom'
    };

    if (body.should_texture) {
      body.texture_model = 'meshy-7';
    }

    const response = await fetch(`${API}/image-to-3d`, {
      method: 'POST',
      headers: {
        ...headers,
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      return res.status(response.status).json({
        error: data.message || data.error ||
          'Não foi possível iniciar a geração.',
        details: data
      });
    }

    res.json({
      taskId: data.result || data.id,
      message: 'Geração iniciada.'
    });

  } catch (error) {
    res.status(error.status || 500).json({
      error: error.message || 'Erro interno.'
    });
  }
});

// Consultar estado da geração
app.get('/api/task/:id', async (req, res) => {
  try {
    const response = await fetch(
      `${API}/tasks/${encodeURIComponent(req.params.id)}`,
      { headers: apiHeaders() }
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      return res.status(response.status).json({
        error: data.message || 'Não foi possível consultar a tarefa.'
      });
    }

    res.json({
      id: data.id,
      status: data.status,
      progress: data.progress ?? null,
      error: data.task_error?.message || null,
      output: data.output ? {
        thumbnail: data.output.thumbnail_url || null,
        models: data.output.model_urls || {},
        faceCount: data.output.face_count || null
      } : null
    });

  } catch (error) {
    res.status(error.status || 500).json({
      error: error.message || 'Erro ao consultar tarefa.'
    });
  }
});

// Descarregar modelos através do nosso servidor
app.get('/api/task/:id/model/:format', async (req, res) => {
  try {
    const { id, format } = req.params;

    if (!['glb', 'stl', 'obj'].includes(format)) {
      return res.status(400).json({
        error: 'Formato não suportado.'
      });
    }

    const response = await fetch(
      `${API}/tasks/${encodeURIComponent(id)}`,
      { headers: apiHeaders() }
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      return res.status(response.status).json({
        error: 'Não foi possível consultar o modelo na Meshy.'
      });
    }

    const modelUrl = data.output?.model_urls?.[format];

    if (!modelUrl) {
      return res.status(404).json({
        error: `Modelo ${format.toUpperCase()} ainda não disponível.`
      });
    }

    const modelResponse = await fetch(modelUrl);

    if (!modelResponse.ok) {
      return res.status(502).json({
        error: 'Não foi possível descarregar o modelo da Meshy.'
      });
    }

    const contentTypes = {
      glb: 'model/gltf-binary',
      stl: 'model/stl',
      obj: 'text/plain'
    };

    res.setHeader('Content-Type', contentTypes[format]);
    res.setHeader(
      'Content-Disposition',
      `inline; filename="modelo.${format}"`
    );
    res.setHeader('Cache-Control', 'private, max-age=3600');

    const buffer = Buffer.from(
      await modelResponse.arrayBuffer()
    );

    res.send(buffer);

  } catch (error) {
    res.status(500).json({
      error: error.message || 'Erro ao carregar o modelo.'
    });
  }
});

// Página principal
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Iniciar servidor
const port = Number(process.env.PORT || 3000);

app.listen(port, () => {
  console.log(
    `3D.Design Image to 3D disponível na porta ${port}`
  );
});
