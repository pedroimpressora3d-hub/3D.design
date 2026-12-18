
import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import pg from 'pg';

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }
});

const API = 'https://api.meshy.ai/openapi/v2';
const MAX_USES = 2;

if (!process.env.DATABASE_URL) {
  throw new Error('Falta configurar DATABASE_URL.');
}

if (!process.env.MESHY_API_KEY) {
  throw new Error('Falta configurar MESHY_API_KEY.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function apiHeaders() {
  return {
    Authorization: `Bearer ${process.env.MESHY_API_KEY}`
  };
}

function hashCode(code) {
  return crypto
    .createHash('sha256')
    .update(code.trim().toUpperCase())
    .digest('hex');
}

// Criar tabela automaticamente
async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS clients (
      id SERIAL PRIMARY KEY,
      code_hash TEXT UNIQUE NOT NULL,
      generations_used INTEGER NOT NULL DEFAULT 0,
      max_generations INTEGER NOT NULL DEFAULT 2,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  console.log('Base de dados preparada.');
}

// Verificar servidor
app.get('/api/health', (_req, res) => {
  res.json({ ok: true, configured: true });
});

// Consultar utilizações de um código
app.post('/api/access/check', async (req, res) => {
  try {
    const code = String(req.body.code || '').trim();

    if (!code) {
      return res.status(400).json({ error: 'Introduz o código de acesso.' });
    }

    const result = await pool.query(
      `SELECT generations_used, max_generations
       FROM clients WHERE code_hash = $1`,
      [hashCode(code)]
    );

    if (!result.rowCount) {
      return res.status(403).json({ error: 'Código de acesso inválido.' });
    }

    const client = result.rows[0];
    const remaining = client.max_generations - client.generations_used;

    res.json({
      valid: remaining > 0,
      remaining: Math.max(0, remaining),
      limit: client.max_generations
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Erro ao verificar o código.' });
  }
});

// Criar código de cliente — protegido por ADMIN_SECRET
app.post('/api/admin/codes', async (req, res) => {
  try {
    const secret = req.headers['x-admin-secret'];

    if (!process.env.ADMIN_SECRET ||
        secret !== process.env.ADMIN_SECRET) {
      return res.status(401).json({ error: 'Não autorizado.' });
    }

    const code = '3D-' +
      crypto.randomBytes(4).toString('hex').toUpperCase();

    await pool.query(
      `INSERT INTO clients (code_hash, max_generations)
       VALUES ($1, $2)`,
      [hashCode(code), MAX_USES]
    );

    res.json({
      success: true,
      code,
      generations: MAX_USES
    });

  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Não foi possível criar o código.' });
  }
});

// Iniciar geração
app.post('/api/generate', upload.single('image'), async (req, res) => {
  const db = await pool.connect();
  let reserved = false;
  let clientId = null;

  try {
    const code = String(req.body.code || '').trim();

    if (!code) {
      return res.status(403).json({ error: 'Introduz o código de acesso.' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'Seleciona uma imagem primeiro.' });
    }

    const allowed = ['image/jpeg', 'image/png', 'image/webp'];

    if (!allowed.includes(req.file.mimetype)) {
      return res.status(400).json({
        error: 'Formato não suportado. Usa JPG, PNG ou WEBP.'
      });
    }

    // Reservar uma utilização de forma segura
    await db.query('BEGIN');

    const result = await db.query(
      `SELECT id, generations_used, max_generations
       FROM clients
       WHERE code_hash = $1
       FOR UPDATE`,
      [hashCode(code)]
    );

    if (!result.rowCount) {
      await db.query('ROLLBACK');
      return res.status(403).json({ error: 'Código inválido.' });
    }

    const client = result.rows[0];

    if (client.generations_used >= client.max_generations) {
      await db.query('ROLLBACK');
      return res.status(403).json({
        error: 'Atingiste o limite de 2 gerações. Contacta a 3D.Design.'
      });
    }

    clientId = client.id;

    await db.query(
      `UPDATE clients
       SET generations_used = generations_used + 1
       WHERE id = $1`,
      [clientId]
    );

    await db.query('COMMIT');
    reserved = true;

    const dataUri =
      `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;

    const body = {
      image_url: dataUri,
      ai_model: req.body.quality === 'clean'
        ? 'meshy-t2.5'
        : 'meshy-7.5',
      should_texture: req.body.texture !== 'false',
      target_formats: ['glb'],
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
        ...apiHeaders(),
        'Content-Type': 'application/json'
      },
      body: JSON.stringify(body)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(
        data.message || data.error || 'Erro na geração Meshy.'
      );
    }

    res.json({
      taskId: data.result || data.id,
      message: 'Geração iniciada.'
    });

  } catch (error) {
    console.error(error);

    // Devolver a utilização se a geração não tiver sido iniciada
    if (reserved && clientId !== null) {
      try {
        await pool.query(
          `UPDATE clients
           SET generations_used = GREATEST(0, generations_used - 1)
           WHERE id = $1`,
          [clientId]
        );
      } catch (refundError) {
        console.error('Erro ao devolver utilização:', refundError);
      }
    }

    res.status(500).json({
      error: error.message || 'Erro interno.'
    });

  } finally {
    db.release();
  }
});

// Consultar tarefa
app.get('/api/task/:id', async (req, res) => {
  try {
    const response = await fetch(
      `${API}/tasks/${encodeURIComponent(req.params.id)}`,
      { headers: apiHeaders() }
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      return res.status(response.status).json({
        error: data.message || 'Erro ao consultar tarefa.'
      });
    }

    res.json({
      id: data.id,
      status: data.status,
      progress: data.progress ?? null,
      error: data.task_error?.message || null,
      output: data.output ? {
        thumbnail: data.output.thumbnail_url || null,
        models: {
          glb: data.output.model_urls?.glb || null
        },
        faceCount: data.output.face_count || null
      } : null
    });

  } catch (error) {
    res.status(500).json({
      error: error.message || 'Erro ao consultar tarefa.'
    });
  }
});

// Entregar modelo GLB através do nosso servidor
app.get('/api/task/:id/model/glb', async (req, res) => {
  try {
    const response = await fetch(
      `${API}/tasks/${encodeURIComponent(req.params.id)}`,
      { headers: apiHeaders() }
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      return res.status(response.status).json({
        error: 'Não foi possível consultar o modelo.'
      });
    }

    const modelUrl = data.output?.model_urls?.glb;

    if (!modelUrl) {
      return res.status(404).json({
        error: 'Modelo ainda não disponível.'
      });
    }

    const modelResponse = await fetch(modelUrl);

    if (!modelResponse.ok) {
      return res.status(502).json({
        error: 'Não foi possível carregar o modelo.'
      });
    }

    res.setHeader('Content-Type', 'model/gltf-binary');
    res.setHeader('Cache-Control', 'private, max-age=3600');

    res.send(Buffer.from(await modelResponse.arrayBuffer()));

  } catch (error) {
    res.status(500).json({
      error: error.message || 'Erro ao carregar modelo.'
    });
  }
});

// Página principal
app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

// Iniciar servidor
initializeDatabase()
  .then(() => {
    const port = Number(process.env.PORT || 3000);

    app.listen(port, () => {
      console.log(`3D.Design ativo na porta ${port}`);
    });
  })
  .catch(error => {
    console.error('Erro ao iniciar a base de dados:', error);
    process.exit(1);
  });
