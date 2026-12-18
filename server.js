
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

if (!process.env.DATABASE_URL || !process.env.MESHY_API_KEY || !process.env.ADMIN_SECRET) {
  throw new Error('Configuração incompleta no Render.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false }
});

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function hashCode(code) {
  return crypto.createHash('sha256')
    .update(code.trim().toUpperCase())
    .digest('hex');
}

function signToken(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto.createHmac('sha256', process.env.ADMIN_SECRET)
    .update(data).digest('base64url');
  return `${data}.${signature}`;
}

function verifyToken(token) {
  if (!token || !token.includes('.')) return null;

  const [data, signature] = token.split('.');
  const expected = crypto.createHmac('sha256', process.env.ADMIN_SECRET)
    .update(data).digest();

  let received;
  try {
    received = Buffer.from(signature, 'base64url');
  } catch {
    return null;
  }

  if (received.length !== expected.length ||
      !crypto.timingSafeEqual(received, expected)) return null;

  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString());
    if (!payload.id || payload.exp < Date.now()) return null;
    return payload;
  } catch {
    return null;
  }
}

async function requireClient(req, res, next) {
  const header = req.headers.authorization || '';
  const token = header.startsWith('Bearer ') ? header.slice(7) : '';
  const payload = verifyToken(token);

  if (!payload) {
    return res.status(401).json({ error: 'Sessão inválida. Introduz novamente o código.' });
  }

  try {
    const client = await pool.query(
      'SELECT active FROM clients WHERE id = $1',
      [payload.id]
    );

    if (!client.rowCount || !client.rows[0].active) {
      return res.status(403).json({ error: 'Código desativado. Contacta a 3D.Design.' });
    }

    req.clientId = payload.id;
    next();
  } catch (error) {
    console.error('Erro ao validar cliente:', error);
    return res.status(500).json({ error: 'Não foi possível validar o acesso.' });
  }
}

function requireAdmin(req, res, next) {
  const supplied = req.headers['x-admin-secret'] || '';
  const expected = process.env.ADMIN_SECRET;

  const a = Buffer.from(String(supplied));
  const b = Buffer.from(String(expected));

  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
    return res.status(401).json({ error: 'Acesso administrativo não autorizado.' });
  }

  next();
}

function apiHeaders() {
  return { Authorization: `Bearer ${process.env.MESHY_API_KEY}` };
}

async function initializeDatabase() {
  await pool.query(`
    CREATE TABLE IF NOT EXISTS clients (
      id SERIAL PRIMARY KEY,
      code_hash TEXT UNIQUE NOT NULL,
      code_label TEXT,
      generations_used INTEGER NOT NULL DEFAULT 0,
      max_generations INTEGER NOT NULL DEFAULT 2,
      active BOOLEAN NOT NULL DEFAULT TRUE,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    ALTER TABLE clients
    ADD COLUMN IF NOT EXISTS active BOOLEAN NOT NULL DEFAULT TRUE
  `);
  await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS code_label TEXT`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS client_tasks (
      id SERIAL PRIMARY KEY,
      client_id INTEGER NOT NULL REFERENCES clients(id),
      task_id TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS orders (
      id SERIAL PRIMARY KEY,
      client_id INTEGER NOT NULL REFERENCES clients(id),
      code_label TEXT,
      task_id TEXT UNIQUE NOT NULL,
      project_name TEXT NOT NULL,
      customer_name TEXT NOT NULL,
      customer_phone TEXT NOT NULL,
      customer_email TEXT NOT NULL,
      customer_notes TEXT,
      deadline DATE NOT NULL,
      status TEXT NOT NULL DEFAULT 'Pendente'
        CHECK (status IN ('Pendente', 'Em análise', 'Aprovado', 'Concluído')),
      drive_url TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`ALTER TABLE orders ALTER COLUMN customer_name DROP NOT NULL`);
  await pool.query(`ALTER TABLE orders ALTER COLUMN customer_phone DROP NOT NULL`);
  await pool.query(`ALTER TABLE orders ALTER COLUMN customer_email DROP NOT NULL`);
  await pool.query(`ALTER TABLE orders ALTER COLUMN deadline DROP NOT NULL`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS legacy BOOLEAN NOT NULL DEFAULT FALSE`);
  await pool.query(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check`);
  await pool.query(`ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('Pendente', 'Em análise', 'Aprovado', 'Concluído', 'Dados por completar'))`);
  await pool.query(`
    INSERT INTO orders (client_id, code_label, task_id, project_name, customer_name,
      customer_phone, customer_email, customer_notes, deadline, status, legacy, created_at, updated_at)
    SELECT t.client_id, c.code_label, t.task_id, 'Dados por completar',
      NULL, NULL, NULL, 'Registo antigo recuperado automaticamente.',
      NULL, 'Dados por completar', TRUE, t.created_at, t.created_at
    FROM client_tasks t
    JOIN clients c ON c.id = t.client_id
    LEFT JOIN orders o ON o.task_id = t.task_id
    WHERE o.id IS NULL
    ON CONFLICT (task_id) DO NOTHING
  `);
  console.log('Base de dados preparada.');
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, configured: true });
});

// CLIENTE: validar código e criar sessão
app.post('/api/access/check', async (req, res) => {
  try {
    const code = String(req.body.code || '').trim();

    if (!code) {
      return res.status(400).json({ error: 'Introduz o código de acesso.' });
    }

    const result = await pool.query(
      `SELECT id, generations_used, max_generations
       FROM clients
       WHERE code_hash = $1 AND active = TRUE`,
      [hashCode(code)]
    );

    if (!result.rowCount) {
      return res.status(403).json({ error: 'Código inválido ou desativado.' });
    }

    const client = result.rows[0];
    const remaining = Math.max(0, client.max_generations - client.generations_used);

    const token = signToken({
      id: client.id,
      exp: Date.now() + 12 * 60 * 60 * 1000
    });

    res.json({
      valid: true,
      remaining,
      limit: client.max_generations,
      token
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Erro ao verificar o código.' });
  }
});

// CLIENTE: consultar utilizações
app.get('/api/access/status', requireClient, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT generations_used, max_generations
       FROM clients WHERE id = $1 AND active = TRUE`,
      [req.clientId]
    );

    if (!result.rowCount) {
      return res.status(403).json({ error: 'Código desativado.' });
    }

    const row = result.rows[0];
    res.json({
      remaining: Math.max(0, row.max_generations - row.generations_used),
      limit: row.max_generations
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Erro ao consultar utilizações.' });
  }
});

// CLIENTE: consultar apenas as suas próprias encomendas (somente leitura)
app.get('/api/client/orders', requireClient, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, project_name, customer_name, customer_phone, customer_email,
             customer_notes, deadline, status, created_at, updated_at, legacy
      FROM orders WHERE client_id = $1 ORDER BY created_at DESC
    `, [req.clientId]);
    res.json({ orders: result.rows });
  } catch (error) {
    console.error('Erro ao consultar encomendas do cliente:', error);
    res.status(500).json({ error: 'Não foi possível consultar as tuas encomendas.' });
  }
});

// ADMIN: consultar histórico de encomendas
app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, client_id, code_label, task_id, project_name,
             customer_name, customer_phone, customer_email, customer_notes,
             deadline, status, drive_url, created_at, legacy
      FROM orders
      ORDER BY created_at DESC
    `);
    res.json({ orders: result.rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Não foi possível consultar as encomendas.' });
  }
});

// ADMIN: apagar encomenda do histórico
app.delete('/api/admin/orders/:id', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query('DELETE FROM orders WHERE id = $1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Encomenda não encontrada.' });
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Não foi possível apagar a encomenda.' });
  }
});

// ADMIN: apagar código sem eliminar encomendas
app.delete('/api/admin/codes/:id', requireAdmin, async (req, res) => {
  const db = await pool.connect();
  try {
    await db.query('BEGIN');
    const client = await db.query('SELECT id FROM clients WHERE id = $1 FOR UPDATE', [req.params.id]);
    if (!client.rowCount) {
      await db.query('ROLLBACK');
      return res.status(404).json({ error: 'Código não encontrado.' });
    }
    const orders = await db.query('SELECT COUNT(*)::int AS total FROM orders WHERE client_id = $1', [req.params.id]);
    if (orders.rows[0].total > 0) {
      await db.query('ROLLBACK');
      return res.status(409).json({ error: 'Este código tem encomendas associadas. Apaga primeiro essas encomendas no histórico.' });
    }
    await db.query('DELETE FROM client_tasks WHERE client_id = $1', [req.params.id]);
    await db.query('DELETE FROM clients WHERE id = $1', [req.params.id]);
    await db.query('COMMIT');
    res.json({ success: true });
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    console.error(error);
    res.status(500).json({ error: 'Não foi possível apagar o código.' });
  } finally {
    db.release();
  }
});

// ADMIN: atualizar estado de uma encomenda
app.patch('/api/admin/orders/:id/status', requireAdmin, async (req, res) => {
  try {
    const allowed = ['Pendente', 'Em análise', 'Aprovado', 'Concluído'];
    const status = String(req.body.status || '');
    if (!allowed.includes(status)) return res.status(400).json({ error: 'Estado inválido.' });
    const result = await pool.query(
      'UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING id, status',
      [status, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Encomenda não encontrada.' });
    res.json({ success: true, order: result.rows[0] });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Não foi possível atualizar o estado.' });
  }
});

// ADMIN: criar código
app.post('/api/admin/codes', requireAdmin, async (req, res) => {
  try {
    const requested = String(req.body.code || '').trim();
    const code = requested || ('3D-' + crypto.randomBytes(4).toString('hex').toUpperCase());
    if (!/^[a-zA-Z0-9_-]{4,40}$/.test(code)) {
      return res.status(400).json({ error: 'O código deve ter 4 a 40 caracteres: letras, números, hífen ou underscore.' });
    }

    await pool.query(
      `INSERT INTO clients (code_hash, code_label, max_generations)
       VALUES ($1, $2, $3)`,
      [hashCode(code), code, MAX_USES]
    );

    res.json({ success: true, code, generations: MAX_USES });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Não foi possível criar o código.' });
  }
});

// ADMIN: listar clientes e utilizações
app.get('/api/admin/codes', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, code_label, generations_used, max_generations, active, created_at
      FROM clients ORDER BY created_at DESC
    `);

    res.json({ clients: result.rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Não foi possível consultar os clientes.' });
  }
});

// ADMIN: desativar código
app.post('/api/admin/codes/:id/deactivate', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      'UPDATE clients SET active = FALSE WHERE id = $1 RETURNING id',
      [req.params.id]
    );

    if (!result.rowCount) {
      return res.status(404).json({ error: 'Cliente não encontrado.' });
    }

    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Não foi possível desativar o código.' });
  }
});

// ADMIN: reativar código
app.post('/api/admin/codes/:id/activate', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query('UPDATE clients SET active = TRUE WHERE id = $1 RETURNING id', [req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Cliente não encontrado.' });
    res.json({ success: true });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Não foi possível ativar o código.' });
  }
});

// ADMIN: adicionar tentativas a um código
app.post('/api/admin/codes/:id/add-attempts', requireAdmin, async (req, res) => {
  try {
    const amount = Number(req.body.amount);
    if (!Number.isInteger(amount) || amount < 1 || amount > 100) return res.status(400).json({ error: 'Indica um número inteiro entre 1 e 100.' });
    const result = await pool.query('UPDATE clients SET max_generations = max_generations + $1 WHERE id = $2 RETURNING id, generations_used, max_generations', [amount, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Cliente não encontrado.' });
    res.json({ success: true, client: result.rows[0] });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Não foi possível adicionar tentativas.' });
  }
});
// CLIENTE: iniciar geração e reservar utilização
app.post('/api/generate', requireClient, upload.single('image'), async (req, res) => {
  const db = await pool.connect();
  let reserved = false;

  try {
    if (!req.file) {
      return res.status(400).json({ error: 'Seleciona uma imagem primeiro.' });
    }

    const allowed = ['image/jpeg', 'image/png', 'image/webp'];

    if (!allowed.includes(req.file.mimetype)) {
      return res.status(400).json({ error: 'Formato não suportado. Usa JPG, PNG ou WEBP.' });
    }

    await db.query('BEGIN');

    const result = await db.query(
      `SELECT generations_used, max_generations
       FROM clients
       WHERE id = $1 AND active = TRUE
       FOR UPDATE`,
      [req.clientId]
    );

    if (!result.rowCount) {
      await db.query('ROLLBACK');
      return res.status(403).json({ error: 'Código desativado.' });
    }

    const client = result.rows[0];

    if (client.generations_used >= client.max_generations) {
      await db.query('ROLLBACK');
      return res.status(403).json({
        error: 'Atingiste o limite de 2 gerações. Contacta a 3D.Design.'
      });
    }

    await db.query(
      `UPDATE clients SET generations_used = generations_used + 1
       WHERE id = $1`,
      [req.clientId]
    );

    await db.query('COMMIT');
    reserved = true;

    const dataUri =
      `data:${req.file.mimetype};base64,${req.file.buffer.toString('base64')}`;

    const body = {
      image_url: dataUri,
      ai_model: req.body.quality === 'clean' ? 'meshy-t2.5' : 'meshy-7.5',
      should_texture: req.body.texture !== 'false',
      target_formats: ['glb', 'stl'],
      image_enhancement: true,
      auto_size: true,
      origin_at: 'bottom'
    };

    if (body.should_texture) body.texture_model = 'meshy-7';

    const response = await fetch(`${API}/image-to-3d`, {
      method: 'POST',
      headers: { ...apiHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify(body)
    });

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      throw new Error(data.message || data.error || 'Erro na geração Meshy.');
    }

    const taskId = data.result || data.id;

    if (!taskId) throw new Error('A Meshy não devolveu um identificador de tarefa.');

    await pool.query(
      'INSERT INTO client_tasks (client_id, task_id) VALUES ($1, $2)',
      [req.clientId, taskId]
    );

    res.json({ taskId, message: 'Geração iniciada.' });

  } catch (error) {
    console.error(error);

    if (reserved) {
      try {
        await pool.query(
          `UPDATE clients SET generations_used = GREATEST(0, generations_used - 1)
           WHERE id = $1`,
          [req.clientId]
        );
      } catch (refundError) {
        console.error('Erro ao devolver utilização:', refundError);
      }
    }

    res.status(500).json({ error: error.message || 'Erro interno.' });
  } finally {
    db.release();
  }
});

// CLIENTE: consultar apenas as suas tarefas
app.get('/api/task/:id', requireClient, async (req, res) => {
  try {
    const ownership = await pool.query(
      'SELECT 1 FROM client_tasks WHERE client_id = $1 AND task_id = $2',
      [req.clientId, req.params.id]
    );

    if (!ownership.rowCount) {
      return res.status(404).json({ error: 'Tarefa não encontrada.' });
    }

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
        models: { glb: Boolean(data.output.model_urls?.glb) },
        faceCount: data.output.face_count || null
      } : null
    });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Erro ao consultar tarefa.' });
  }
});

// CLIENTE: pré-visualização protegida
app.get('/api/task/:id/model/glb', requireClient, async (req, res) => {
  try {
    const ownership = await pool.query(
      'SELECT 1 FROM client_tasks WHERE client_id = $1 AND task_id = $2',
      [req.clientId, req.params.id]
    );

    if (!ownership.rowCount) {
      return res.status(404).json({ error: 'Modelo não encontrado.' });
    }

    const response = await fetch(
      `${API}/tasks/${encodeURIComponent(req.params.id)}`,
      { headers: apiHeaders() }
    );

    const data = await response.json().catch(() => ({}));

    if (!response.ok) {
      return res.status(response.status).json({ error: 'Erro ao consultar modelo.' });
    }

    const modelUrl = data.output?.model_urls?.glb;

    if (!modelUrl) {
      return res.status(404).json({ error: 'Modelo ainda não disponível.' });
    }

    const modelResponse = await fetch(modelUrl);

    if (!modelResponse.ok) {
      return res.status(502).json({ error: 'Não foi possível carregar o modelo.' });
    }

    res.setHeader('Content-Type', 'model/gltf-binary');
    res.setHeader('Cache-Control', 'private, no-store');

    res.send(Buffer.from(await modelResponse.arrayBuffer()));
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Erro ao carregar modelo.' });
  }
});


// CLIENTE: enviar projeto aprovado para o Google Drive
app.post('/api/task/:id/submit-approval', requireClient, upload.single('image'), async (req, res) => {
  try {
    if (!process.env.GOOGLE_APPS_SCRIPT_URL || !process.env.GOOGLE_APPS_SCRIPT_SECRET) {
      return res.status(503).json({ error: 'O envio para aprovação ainda não está configurado.' });
    }

    if (!req.file) {
      return res.status(400).json({ error: 'A imagem original não foi enviada. Seleciona novamente a imagem.' });
    }

    const ownership = await pool.query(
      `SELECT c.code_label FROM client_tasks t JOIN clients c ON c.id = t.client_id
       WHERE t.client_id = $1 AND t.task_id = $2`,
      [req.clientId, req.params.id]
    );

    if (!ownership.rowCount) {
      return res.status(404).json({ error: 'Tarefa não encontrada.' });
    }

    const customer = {
      name: String(req.body.customerName || '').trim(),
      phone: String(req.body.customerPhone || '').trim(),
      email: String(req.body.customerEmail || '').trim(),
      notes: String(req.body.customerNotes || '').trim(),
      deadline: String(req.body.deadline || '').trim()
    };
    if (!customer.name || !customer.phone || !customer.email || !customer.deadline) {
      return res.status(400).json({ error: 'Preenche nome, contacto, email e data limite de entrega.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) {
      return res.status(400).json({ error: 'Introduz um endereço de email válido.' });
    }

    const taskResponse = await fetch(
      `${API}/tasks/${encodeURIComponent(req.params.id)}`,
      { headers: apiHeaders() }
    );
    const task = await taskResponse.json().catch(() => ({}));

    if (!taskResponse.ok) {
      return res.status(taskResponse.status).json({ error: task.message || 'Não foi possível consultar o modelo.' });
    }

    if (!['SUCCEEDED', 'SUCCESS'].includes(String(task.status || '').toUpperCase())) {
      return res.status(409).json({ error: 'O modelo ainda não está concluído.' });
    }

    const urls = task.output?.model_urls || {};
    if (!urls.stl || !urls.glb) {
      return res.status(409).json({ error: 'Os ficheiros STL e GLB ainda não estão disponíveis. Tenta novamente mais tarde.' });
    }

    const downloadFile = async (url, label) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Não foi possível obter o ficheiro ${label}.`);
      const buffer = Buffer.from(await response.arrayBuffer());
      return buffer;
    };

    const [stlBuffer, glbBuffer] = await Promise.all([
      downloadFile(urls.stl, 'STL'),
      downloadFile(urls.glb, 'GLB')
    ]);

    const imageBuffer = req.file.buffer;
    const totalBytes = stlBuffer.length + glbBuffer.length + imageBuffer.length;

    // Apps Script aceita pedidos URL Fetch até 50 MB; reservar margem para Base64 e JSON.
    if (totalBytes > 30 * 1024 * 1024) {
      return res.status(413).json({
        error: 'Os ficheiros deste modelo são demasiado grandes para o envio automático (limite conjunto de 30 MB). Contacta a 3D.Design.'
      });
    }

    const safeName = (name) => String(name || 'imagem')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 100);

    const payload = {
      secret: process.env.GOOGLE_APPS_SCRIPT_SECRET,
      clientId: String(ownership.rows[0].code_label || req.clientId),
      customer,
      projectName: safeName(req.body.projectName || 'Modelo 3D'),
      taskId: req.params.id,
      createdAt: new Date().toISOString(),
      files: [
        {
          name: 'modelo.stl',
          mimeType: 'model/stl',
          base64: stlBuffer.toString('base64')
        },
        {
          name: 'modelo.glb',
          mimeType: 'model/gltf-binary',
          base64: glbBuffer.toString('base64')
        },
        {
          name: safeName(req.file.originalname),
          mimeType: req.file.mimetype,
          base64: imageBuffer.toString('base64')
        }
      ]
    };

    const driveResponse = await fetch(process.env.GOOGLE_APPS_SCRIPT_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      redirect: 'follow'
    });

    const responseText = await driveResponse.text();
    let result;
    try {
      result = JSON.parse(responseText);
    } catch {
      throw new Error('O Google Drive devolveu uma resposta inesperada. Confirma a implementação do Apps Script.');
    }

    if (!driveResponse.ok || !result.success) {
      throw new Error(result.error || 'Não foi possível guardar o projeto no Google Drive.');
    }

    await pool.query(`
      INSERT INTO orders (
        client_id, code_label, task_id, project_name,
        customer_name, customer_phone, customer_email,
        customer_notes, deadline, drive_url
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
      ON CONFLICT (task_id) DO NOTHING
    `, [
      req.clientId,
      String(ownership.rows[0].code_label || req.clientId),
      req.params.id,
      safeName(req.body.projectName || 'Modelo 3D'),
      customer.name,
      customer.phone,
      customer.email,
      customer.notes,
      customer.deadline,
      result.folderUrl || result.driveUrl || null
    ]);

    res.json({
      success: true,
      message: 'Projeto enviado para aprovação com sucesso. Foi enviada uma confirmação ao cliente.'
    });
  } catch (error) {
    console.error('Erro no envio para aprovação:', error);
    res.status(500).json({ error: error.message || 'Não foi possível enviar o projeto para aprovação.' });
  }
});

app.get('*', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'index.html'));
});

initializeDatabase()
  .then(() => {
    const port = Number(process.env.PORT || 3000);
    app.listen(port, () => console.log(`3D.Design ativo na porta ${port}`));
  })
  .catch(error => {
    console.error('Erro ao iniciar base de dados:', error);
    process.exit(1);
  });
