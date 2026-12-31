
import 'dotenv/config';
import express from 'express';
import multer from 'multer';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import pg from 'pg';

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));

const app = express();
const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 }
});

// Os modelos 3D podem ser maiores do que as fotografias.
const model3dUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 100 * 1024 * 1024 }
});

const API = 'https://api.meshy.ai/openapi/v2';
const MAX_USES = 2;

function verifiedImageMime(file) {
  if (!file?.buffer || !Buffer.isBuffer(file.buffer)) return null;
  const b = file.buffer;
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) return 'image/png';
  if (b.length >= 12 && b.toString('ascii', 0, 4) === 'RIFF' && b.toString('ascii', 8, 12) === 'WEBP') return 'image/webp';
  return null;
}

function isAllowedImage(file) {
  const detected = verifiedImageMime(file);
  return Boolean(detected && detected === file.mimetype);
}

// Limita tentativas repetidas de códigos de acesso por origem.
const accessAttempts = new Map();
const ACCESS_WINDOW_MS = 15 * 60 * 1000;
const ACCESS_MAX_ATTEMPTS = 10;

function limitAccessAttempts(req, res, next) {
  const key = req.ip || req.socket.remoteAddress || "unknown";
  const now = Date.now();
  let record = accessAttempts.get(key);
  if (!record || now - record.startedAt >= ACCESS_WINDOW_MS) {
    record = { startedAt: now, count: 0 };
  }
  if (record.count >= ACCESS_MAX_ATTEMPTS) {
    const retryAfter = Math.max(1, Math.ceil((ACCESS_WINDOW_MS - (now - record.startedAt)) / 1000));
    res.setHeader("Retry-After", String(retryAfter));
    return res.status(429).json({ error: "Demasiadas tentativas. Aguarda alguns minutos e tenta novamente." });
  }
  record.count += 1;
  accessAttempts.set(key, record);
  next();
}

if (!process.env.DATABASE_URL || !process.env.MESHY_API_KEY || !process.env.ADMIN_SECRET) {
  throw new Error('Configuração incompleta no Render.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  ssl: { rejectUnauthorized: false },
  connectionTimeoutMillis: 15000,
  idleTimeoutMillis: 30000
});

// Evita que uma quebra de ligação de um cliente PostgreSQL inativo encerre o processo.
pool.on('error', (error) => {
  console.error('Erro inesperado numa ligação PostgreSQL inativa:', error);
});

app.use(express.json({ limit: '2mb' }));
app.set('trust proxy', 1);

app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  if (req.path.startsWith('/api/')) {
    res.setHeader('Cache-Control', 'private, no-store, max-age=0');
    res.setHeader('Pragma', 'no-cache');
  }
  next();
});

async function callApprovalScript(data) {
  if (!process.env.GOOGLE_APPS_SCRIPT_URL || !process.env.GOOGLE_APPS_SCRIPT_SECRET) throw new Error('O serviço de email não está configurado.');
  const response = await fetch(process.env.GOOGLE_APPS_SCRIPT_URL, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ ...data, secret: process.env.GOOGLE_APPS_SCRIPT_SECRET }),
    redirect: 'follow'
  });
  const raw = await response.text();
  let result;
  try {
    result = JSON.parse(raw);
  } catch {
    console.error('Resposta não JSON do Apps Script:', {
      status: response.status,
      contentType: response.headers.get('content-type'),
      finalUrl: response.url,
      bodyStart: raw.slice(0, 1200)
    });
    throw new Error('O Google Apps Script devolveu uma resposta que não é JSON. Verifica os registos do Render.');
  }
  if (!response.ok || !result.success) {
    console.error('Apps Script recusou o pedido:', { status: response.status, result });
    throw new Error(result.error || 'O serviço de email não confirmou o envio.');
  }
  return result;
}
app.use(express.static(path.join(__dirname, 'public')));

function hashCode(code) {
  return crypto.createHash('sha256')
    .update(code.trim())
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
  await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS customer_name TEXT`);
  await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS customer_phone TEXT`);
  await pool.query(`ALTER TABLE clients ADD COLUMN IF NOT EXISTS customer_email TEXT`);

  await pool.query(`
    CREATE TABLE IF NOT EXISTS client_tasks (
      id SERIAL PRIMARY KEY,
      client_id INTEGER NOT NULL REFERENCES clients(id),
      task_id TEXT UNIQUE NOT NULL,
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);

  await pool.query(`ALTER TABLE client_tasks ADD COLUMN IF NOT EXISTS image_data BYTEA`);
  await pool.query(`ALTER TABLE client_tasks ADD COLUMN IF NOT EXISTS image_mime_type TEXT`);
  await pool.query(`ALTER TABLE client_tasks ADD COLUMN IF NOT EXISTS image_name TEXT`);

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
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS quantity INTEGER NOT NULL DEFAULT 1`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_location TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_date DATE`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_time TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_message TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_updated_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS reference_image_data BYTEA`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS reference_image_mime TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS reference_image_name TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS model_preview_image_data BYTEA`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS model_preview_image_mime TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS model_preview_image_name TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS model_3d_data BYTEA`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS model_3d_format TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS model_3d_name TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS quote_options JSONB`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS quote_token_hash TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS quote_decision TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS quote_selected_option INTEGER`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS quote_decided_at TIMESTAMPTZ`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS quote_rejection_reason TEXT`);
  await pool.query(`ALTER TABLE orders ADD COLUMN IF NOT EXISTS quote_message TEXT`);
  await pool.query(`ALTER TABLE orders DROP CONSTRAINT IF EXISTS orders_status_check`);
  await pool.query(`UPDATE orders SET status = 'Orçamento enviado' WHERE status = 'Aprovado'`);
  await pool.query(`ALTER TABLE orders ADD CONSTRAINT orders_status_check CHECK (status IN ('Pendente', 'Em análise', 'Orçamento enviado', 'Novo orçamento enviado', 'Em produção', 'Enviado', 'Concluído', 'Dados por completar', 'Orçamento aceite', 'Orçamento recusado'))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS order_status_history (id SERIAL PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE, status TEXT NOT NULL, changed_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS order_production_photos (id SERIAL PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE, image_data BYTEA NOT NULL, image_mime TEXT NOT NULL, image_name TEXT, caption TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS order_project_feedback (id SERIAL PRIMARY KEY, order_id INTEGER NOT NULL REFERENCES orders(id) ON DELETE CASCADE, decision TEXT NOT NULL CHECK (decision IN ('advance','changes','decline')), message TEXT NOT NULL DEFAULT '', image_data BYTEA, image_mime TEXT, image_name TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`ALTER TABLE order_project_feedback ADD COLUMN IF NOT EXISTS selected_colors JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await pool.query(`CREATE TABLE IF NOT EXISTS available_colors (id SERIAL PRIMARY KEY, name TEXT NOT NULL UNIQUE, active BOOLEAN NOT NULL DEFAULT TRUE, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW())`);
  await pool.query(`INSERT INTO order_status_history (order_id, status, changed_at) SELECT o.id, o.status, o.created_at FROM orders o WHERE NOT EXISTS (SELECT 1 FROM order_status_history h WHERE h.order_id = o.id)`);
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
  await pool.query(`INSERT INTO order_status_history (order_id, status, changed_at) SELECT o.id, o.status, o.created_at FROM orders o WHERE NOT EXISTS (SELECT 1 FROM order_status_history h WHERE h.order_id = o.id)`);
  console.log('Base de dados preparada.');
}

app.get('/api/health', (_req, res) => {
  res.json({ ok: true, configured: true });
});

// CLIENTE: validar código e criar sessão
app.post('/api/access/check', limitAccessAttempts, async (req, res) => {
  try {
    const code = String(req.body.code || '').trim();

    if (!code) {
      return res.status(400).json({ error: 'Introduz o código de acesso.' });
    }

    const result = await pool.query(
      `SELECT id, generations_used, max_generations
       FROM clients
       WHERE active = TRUE
         AND (code_hash = $1 OR LOWER(code_label) = LOWER($2))
       ORDER BY CASE WHEN code_hash = $1 THEN 0 ELSE 1 END
       LIMIT 1`,
      [hashCode(code), code]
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

// CLIENTE: consultar os dados pessoais guardados no seu código
app.get('/api/client/profile', requireClient, async (req, res) => {
  try {
    const result = await pool.query('SELECT customer_name, customer_phone, customer_email FROM clients WHERE id = $1 AND active = TRUE', [req.clientId]);
    if (!result.rowCount) return res.status(404).json({ error: 'Cliente não encontrado.' });
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ profile: result.rows[0] });
  } catch (error) {
    console.error('Erro ao consultar dados do cliente:', error);
    res.status(500).json({ error: 'Não foi possível carregar os teus dados.' });
  }
});

// CLIENTE: guardar/atualizar os dados pessoais associados ao código
app.put('/api/client/profile', requireClient, async (req, res) => {
  try {
    const name = String(req.body.name || '').trim().slice(0, 120);
    const phone = String(req.body.phone || '').trim().slice(0, 40);
    const email = String(req.body.email || '').trim().toLowerCase().slice(0, 254);
    if (!name || !phone || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return res.status(400).json({ error: 'Preenche um nome, contacto e email válidos.' });
    const result = await pool.query('UPDATE clients SET customer_name = $1, customer_phone = $2, customer_email = $3 WHERE id = $4 AND active = TRUE RETURNING id', [name, phone, email, req.clientId]);
    if (!result.rowCount) return res.status(404).json({ error: 'Cliente não encontrado ou código desativado.' });
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ success: true, message: 'Dados guardados para os próximos envios.' });
  } catch (error) {
    console.error('Erro ao guardar dados do cliente:', error);
    res.status(500).json({ error: 'Não foi possível guardar os teus dados.' });
  }
});
// CLIENTE: consultar apenas as suas próprias encomendas (somente leitura)
app.get('/api/client/orders', requireClient, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, project_name, customer_name, customer_phone, customer_email,
             customer_notes, deadline, status, quantity, quote_options, quote_decision, quote_selected_option, quote_rejection_reason,
             delivery_location, delivery_date, delivery_time, delivery_message, delivery_updated_at,
             created_at, updated_at, legacy,
             (reference_image_data IS NOT NULL) AS has_reference_image,
             (model_preview_image_data IS NOT NULL) AS has_model_preview_image,
             (model_3d_data IS NOT NULL) AS has_model_3d,
             COALESCE((SELECT json_agg(json_build_object('id', p.id, 'caption', p.caption, 'created_at', p.created_at) ORDER BY p.created_at DESC) FROM order_production_photos p WHERE p.order_id = orders.id), '[]'::json) AS production_photos,
             COALESCE((SELECT json_agg(json_build_object('id', f.id, 'decision', f.decision, 'message', f.message, 'selected_colors', f.selected_colors, 'has_image', f.image_data IS NOT NULL, 'created_at', f.created_at) ORDER BY f.created_at DESC) FROM order_project_feedback f WHERE f.order_id = orders.id), '[]'::json) AS project_feedback,
             COALESCE((SELECT json_agg(json_build_object('status', h.status, 'changed_at', h.changed_at) ORDER BY h.changed_at ASC) FROM order_status_history h WHERE h.order_id = orders.id), '[]'::json) AS status_history
      FROM orders WHERE client_id = $1 AND legacy = FALSE ORDER BY created_at DESC
    `, [req.clientId]);
    res.json({ orders: result.rows });
  } catch (error) {
    console.error('Erro ao consultar encomendas do cliente:', error);
    res.status(500).json({ error: 'Não foi possível consultar as tuas encomendas.' });
  }
});


app.post('/api/client/orders/:id/feedback', requireClient, upload.single('feedbackImage'), async (req, res) => {
  try {
    const decision = String(req.body.decision || '').trim();
    const message = String(req.body.message || '').trim().slice(0, 1500);
    let selectedColors=[];
    try{selectedColors=JSON.parse(String(req.body.selectedColors||'[]'));}catch{return res.status(400).json({error:'A seleção de cores é inválida.'});}
    if(!Array.isArray(selectedColors)||selectedColors.length>30)return res.status(400).json({error:'Seleciona no máximo 30 cores.'});
    const validDimension = value => value === '' || (Number.isFinite(Number(value)) && Number(value) > 0 && Number(value) <= 500);
    if(selectedColors.some(x=>!Number.isInteger(Number(x.id))||!Number.isInteger(Number(x.quantity))||Number(x.quantity)<1||Number(x.quantity)>10000||!['same','different'].includes(x.sizeMode)||!Array.isArray(x.pieces)||x.pieces.length!==(x.sizeMode==='same'?1:Number(x.quantity))||(x.sizeMode==='different'&&Number(x.quantity)>100)||x.pieces.some(p=>!validDimension(p.length)||!validDimension(p.width)||!validDimension(p.height)||String(p.description||'').length>500)))return res.status(400).json({error:'Confirma a quantidade e as dimensões de cada peça (em centímetros).'});
    const colorIds=[...new Set(selectedColors.map(x=>Number(x.id)))];
    if(colorIds.length){const valid=await pool.query('SELECT id,name FROM available_colors WHERE active=TRUE AND id=ANY($1::int[])',[colorIds]);if(valid.rowCount!==colorIds.length)return res.status(400).json({error:'Uma das cores selecionadas já não está disponível. Atualiza a página.'});selectedColors=selectedColors.map(x=>({id:Number(x.id),name:valid.rows.find(c=>c.id===Number(x.id)).name,quantity:Number(x.quantity),sizeMode:x.sizeMode,pieces:x.pieces.map(p=>({length:String(p.length||''),width:String(p.width||''),height:String(p.height||''),description:String(p.description||'').trim()}))}));}
    if (!['advance', 'changes', 'decline'].includes(decision)) return res.status(400).json({ error: 'Seleciona uma das opções de resposta.' });
    if (decision === 'changes' && message.length < 3) return res.status(400).json({ error: 'Explica brevemente o que pretendes alterar.' });
    if (req.file && (!isAllowedImage(req.file) || decision !== 'changes')) return res.status(400).json({ error: 'A fotografia só pode ser enviada com um pedido de alteração. Usa JPG, PNG ou WEBP.' });
    const order = await pool.query('SELECT id FROM orders WHERE id = $1 AND client_id = $2 AND legacy = FALSE', [req.params.id, req.clientId]);
    if (!order.rowCount) return res.status(404).json({ error: 'Projeto não encontrado.' });
    const result = await pool.query(`INSERT INTO order_project_feedback (order_id,decision,message,selected_colors,image_data,image_mime,image_name) VALUES ($1,$2,$3,$4::jsonb,$5,$6,$7) RETURNING id,decision,message,selected_colors,created_at,(image_data IS NOT NULL) AS has_image`, [req.params.id, decision, message, JSON.stringify(selectedColors), req.file?.buffer || null, req.file?.mimetype || null, req.file?.originalname || null]);
    res.status(201).json({ success: true, feedback: result.rows[0], message: 'Resposta enviada à 3D.Design com sucesso.' });
  } catch (error) {
    console.error('Erro ao guardar resposta do cliente ao projeto:', error);
    res.status(500).json({ error: 'Não foi possível enviar a resposta. Tenta novamente.' });
  }
});

app.get('/api/client/project-feedback/:feedbackId/image', requireClient, async (req, res) => {
  try {
    const result = await pool.query(`SELECT f.image_data, f.image_mime FROM order_project_feedback f JOIN orders o ON o.id = f.order_id WHERE f.id = $1 AND o.client_id = $2 AND o.legacy = FALSE AND f.image_data IS NOT NULL`, [req.params.feedbackId, req.clientId]);
    if (!result.rowCount) return res.status(404).json({ error: 'Fotografia não encontrada.' });
    res.setHeader('Content-Type', result.rows[0].image_mime); res.setHeader('Cache-Control', 'private, no-store'); res.send(result.rows[0].image_data);
  } catch (error) { console.error(error); res.status(500).json({ error: 'Não foi possível carregar a fotografia.' }); }
});

app.get('/api/admin/project-feedback/:feedbackId/image', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query('SELECT image_data, image_mime FROM order_project_feedback WHERE id = $1 AND image_data IS NOT NULL', [req.params.feedbackId]);
    if (!result.rowCount) return res.status(404).json({ error: 'Fotografia não encontrada.' });
    res.setHeader('Content-Type', result.rows[0].image_mime); res.setHeader('Cache-Control', 'private, no-store'); res.send(result.rows[0].image_data);
  } catch (error) { console.error(error); res.status(500).json({ error: 'Não foi possível carregar a fotografia.' }); }
});

app.get('/api/client/orders/:id/image', requireClient, async (req, res) => {
  try {
    const result = await pool.query('SELECT reference_image_data, reference_image_mime FROM orders WHERE id = $1 AND client_id = $2 AND legacy = FALSE', [req.params.id, req.clientId]);
    if (!result.rowCount || !result.rows[0].reference_image_data) return res.status(404).json({ error: 'Imagem não encontrada.' });
    res.setHeader('Content-Type', result.rows[0].reference_image_mime || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(result.rows[0].reference_image_data);
  } catch (error) { console.error(error); res.status(500).json({ error: 'Não foi possível carregar a imagem.' }); }
});

app.get('/api/client/orders/:id/model-preview', requireClient, async (req, res) => {
  try {
    const result = await pool.query('SELECT model_preview_image_data, model_preview_image_mime FROM orders WHERE id = $1 AND client_id = $2 AND legacy = FALSE', [req.params.id, req.clientId]);
    if (!result.rowCount || !result.rows[0].model_preview_image_data) return res.status(404).json({ error: 'Pré-visualização do modelo não encontrada.' });
    res.setHeader('Content-Type', result.rows[0].model_preview_image_mime || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(result.rows[0].model_preview_image_data);
  } catch (error) { console.error('Erro ao carregar pré-visualização do modelo:', error); res.status(500).json({ error: 'Não foi possível carregar a pré-visualização.' }); }
});

// ADMIN: adicionar ou substituir a pré-visualização numa encomenda já criada
app.post('/api/admin/orders/:id/model-preview', requireAdmin, upload.single('modelPreviewImage'), async (req, res) => {
  try {
    const file = req.file;
    if (!isAllowedImage(file)) {
      return res.status(400).json({ error: 'Seleciona uma imagem JPG, PNG ou WEBP.' });
    }
    const result = await pool.query(
      `UPDATE orders
       SET model_preview_image_data = $1, model_preview_image_mime = $2,
           model_preview_image_name = $3, updated_at = NOW()
       WHERE id = $4 AND legacy = FALSE
       RETURNING id`,
      [file.buffer, file.mimetype, file.originalname, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Encomenda não encontrada.' });
    res.json({ success: true, message: 'Pré-visualização guardada. O cliente já a pode consultar.' });
  } catch (error) {
    console.error('Erro ao guardar pré-visualização do modelo:', error);
    res.status(500).json({ error: 'Não foi possível guardar a pré-visualização.' });
  }
});

// CLIENTE: ficheiro 3D protegido pela sessão e propriedade da encomenda
app.get('/api/client/orders/:id/model-3d', requireClient, async (req, res) => {
  try {
    const result = await pool.query('SELECT model_3d_data, model_3d_format, model_3d_name FROM orders WHERE id = $1 AND client_id = $2 AND legacy = FALSE', [req.params.id, req.clientId]);
    if (!result.rowCount || !result.rows[0].model_3d_data) return res.status(404).json({ error: 'Modelo 3D não encontrado.' });
    const row = result.rows[0];
    res.setHeader('Content-Type', row.model_3d_format === 'glb' ? 'model/gltf-binary' : row.model_3d_format === '3mf' ? 'model/3mf' : 'model/stl');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(row.model_3d_data);
  } catch (error) { console.error('Erro ao carregar modelo 3D:', error); res.status(500).json({ error: 'Não foi possível carregar o modelo 3D.' }); }
});

// ADMIN: carregar ou substituir ficheiro GLB/STL para o cliente
app.post('/api/admin/orders/:id/model-3d', requireAdmin, model3dUpload.single('model3d'), async (req, res) => {
  try {
    const file = req.file;
    const extension = String(file?.originalname || '').toLowerCase().split('.').pop();
    if (!file || !['glb', 'stl', '3mf'].includes(extension)) return res.status(400).json({ error: 'Seleciona um ficheiro GLB, STL ou 3MF.' });
    if (extension === 'glb' && (file.buffer.length < 12 || file.buffer.toString('ascii', 0, 4) !== 'glTF')) return res.status(400).json({ error: 'O ficheiro GLB não parece ser válido.' });
    if (extension === 'stl' && file.buffer.length < 84) return res.status(400).json({ error: 'O ficheiro STL parece estar incompleto ou inválido.' });
    if (extension === '3mf' && (file.buffer.length < 4 || file.buffer[0] !== 0x50 || file.buffer[1] !== 0x4b)) return res.status(400).json({ error: 'O ficheiro 3MF não parece ser um pacote válido.' });
    const result = await pool.query(`UPDATE orders SET model_3d_data = $1, model_3d_format = $2, model_3d_name = $3, updated_at = NOW() WHERE id = $4 AND legacy = FALSE RETURNING id`, [file.buffer, extension, file.originalname, req.params.id]);
    if (!result.rowCount) return res.status(404).json({ error: 'Encomenda não encontrada.' });
    res.json({ success: true, format: extension, message: 'Modelo 3D guardado. O cliente já o pode explorar.' });
  } catch (error) { console.error('Erro ao guardar modelo 3D:', error); res.status(500).json({ error: 'Não foi possível guardar o modelo 3D.' }); }
});

// ADMIN: criar encomenda manual com fotografia original e pré-visualização do modelo preparado pela 3D.Design
app.get('/api/admin/colors',requireAdmin,async(req,res)=>{try{const r=await pool.query('SELECT id,name,active FROM available_colors ORDER BY name');res.json({colors:r.rows});}catch(e){console.error(e);res.status(500).json({error:'Não foi possível carregar as cores.'});}});
app.post('/api/admin/colors',requireAdmin,async(req,res)=>{try{const name=String(req.body.name||'').trim().slice(0,50);if(!name)return res.status(400).json({error:'Indica o nome da cor.'});const r=await pool.query('INSERT INTO available_colors(name) VALUES($1) ON CONFLICT(name) DO UPDATE SET active=TRUE RETURNING id,name,active',[name]);res.status(201).json({color:r.rows[0]});}catch(e){console.error(e);res.status(500).json({error:'Não foi possível adicionar a cor.'});}});
app.delete('/api/admin/colors/:id',requireAdmin,async(req,res)=>{try{const r=await pool.query('DELETE FROM available_colors WHERE id=$1 RETURNING id',[req.params.id]);if(!r.rowCount)return res.status(404).json({error:'Cor não encontrada.'});res.json({success:true});}catch(e){console.error(e);res.status(500).json({error:'Não foi possível remover a cor.'});}});
app.get('/api/client/colors',requireClient,async(req,res)=>{try{const r=await pool.query('SELECT id,name FROM available_colors WHERE active=TRUE ORDER BY name');res.json({colors:r.rows});}catch(e){console.error(e);res.status(500).json({error:'Não foi possível carregar as cores.'});}});
app.post('/api/admin/manual-orders', requireAdmin, model3dUpload.single('referenceImage'), async (req, res) => {
  let db;
  try {
    db = await pool.connect();
    const name = String(req.body.customerName || '').trim().slice(0, 120);
    const phone = String(req.body.customerPhone || '').trim().slice(0, 40);
    const email = String(req.body.customerEmail || '').trim().toLowerCase().slice(0, 254);
    const project = String(req.body.projectName || '').trim().slice(0, 160);
    const notes = String(req.body.notes || '').trim().slice(0, 2000);
    const quantity = Number(req.body.quantity || 1);
    const deadline = String(req.body.deadline || '').trim();
    const code = String(req.body.clientCode || '').trim().toUpperCase();
    const referenceFile = req.file;
    if (!isAllowedImage(referenceFile)) return res.status(400).json({ error: 'A fotografia original não é uma imagem JPG, PNG ou WEBP válida.' });
    if (!name || !phone || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !project || !code) return res.status(400).json({ error: 'Preenche nome, contacto, email, nome do projeto e código do cliente.' });
    if (!/^3D-[A-Z0-9]+(?:-[A-Z0-9]+)*$/.test(code)) return res.status(400).json({ error: 'O código deve começar por 3D- e conter apenas letras e números separados por hífen. Exemplo: 3D-CARLOS.' });
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > 10000) return res.status(400).json({ error: 'Quantidade inválida.' });
    if (deadline && !/^\d{4}-\d{2}-\d{2}$/.test(deadline)) return res.status(400).json({ error: 'Data limite inválida.' });
    await db.query('BEGIN');

    // O código é sempre escolhido pelo administrador; nunca é gerado automaticamente.
    const codeInUse = await db.query('SELECT id FROM clients WHERE code_hash = $1 LIMIT 1 FOR UPDATE', [hashCode(code)]);
    if (codeInUse.rowCount) {
      await db.query('ROLLBACK');
      return res.status(409).json({ error: 'Esse código já existe. Escolhe outro código para o cliente.' });
    }

    // Se o email já pertencer a um cliente ativo, mantém o histórico e substitui o acesso pelo código escolhido.
    let client = await db.query(
      'SELECT id FROM clients WHERE LOWER(customer_email) = LOWER($1) AND active = TRUE ORDER BY created_at ASC LIMIT 1 FOR UPDATE',
      [email]
    );
    if (client.rowCount) {
      await db.query(
        'UPDATE clients SET code_hash = $1, code_label = $2, customer_name = $3, customer_phone = $4, customer_email = $5 WHERE id = $6',
        [hashCode(code), code, name, phone, email, client.rows[0].id]
      );
    } else {
      client = await db.query(
        'INSERT INTO clients (code_hash, code_label, customer_name, customer_phone, customer_email, max_generations) VALUES ($1,$2,$3,$4,$5,0) RETURNING id',
        [hashCode(code), code, name, phone, email]
      );
    }

    const clientId = client.rows[0].id;
    const taskId = 'MANUAL-' + crypto.randomUUID();
    const order = await db.query(`INSERT INTO orders (client_id, code_label, task_id, project_name, customer_name, customer_phone, customer_email, customer_notes, deadline, status, quantity, reference_image_data, reference_image_mime, reference_image_name, model_preview_image_data, model_preview_image_mime, model_preview_image_name, model_3d_data, model_3d_format, model_3d_name, legacy)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'Pendente',$10,$11,$12,$13,NULL,NULL,NULL,NULL,NULL,NULL,FALSE) RETURNING id`,
      [clientId, code, taskId, project, name, phone, email, notes || null, deadline || null, quantity, referenceFile.buffer, referenceFile.mimetype, referenceFile.originalname]);
    await db.query('INSERT INTO order_status_history (order_id, status) VALUES ($1,$2)', [order.rows[0].id, 'Pendente']);
    await db.query('COMMIT');
    res.json({ success: true, code, orderId: order.rows[0].id });
  } catch (error) {
    if (db) await db.query('ROLLBACK').catch(() => {});
    console.error('Erro ao criar encomenda manual:', {
      message: error.message,
      code: error.code,
      detail: error.detail,
      stack: error.stack
    });
    const isDbUnavailable = ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', '57P01'].includes(error.code);
    res.status(isDbUnavailable ? 503 : 500).json({
      error: isDbUnavailable
        ? 'A ligação à base de dados foi interrompida. Aguarda alguns segundos e tenta novamente.'
        : (error.code === 'LIMIT_FILE_SIZE'
          ? 'Um dos ficheiros ultrapassa o limite de 100 MB.'
          : 'Não foi possível criar a encomenda manual. Verifica os ficheiros e tenta novamente.')
    });
  } finally { if (db) db.release(); }
});

// CLIENTE: consultar tentativas e projetos 3D do próprio cliente
app.get('/api/client/generations', requireClient, async (req, res) => {
  try {
    const saved = await pool.query(
      `SELECT task_id, created_at, image_mime_type, image_name
       FROM client_tasks WHERE client_id = $1 ORDER BY created_at DESC`,
      [req.clientId]
    );
    const generations = await Promise.all(saved.rows.map(async row => {
      let status = 'Indisponível';
      let progress = null;
      let modelReady = false;
      let thumbnail = null;
      try {
        const response = await fetch(`${API}/tasks/${encodeURIComponent(row.task_id)}`, { headers: apiHeaders() });
        const task = await response.json().catch(() => ({}));
        if (response.ok) {
          status = task.status || status;
          progress = task.progress ?? null;
          modelReady = Boolean(task.output?.model_urls?.glb);
          thumbnail = task.output?.thumbnail_url || null;
        }
      } catch (error) {
        console.error('Erro ao consultar tarefa da galeria:', row.task_id, error.message);
      }
      return {
        taskId: row.task_id,
        createdAt: row.created_at,
        imageName: row.image_name || 'Imagem de referência',
        status,
        progress,
        modelReady,
        thumbnail,
        imageAvailable: Boolean(row.image_mime_type)
      };
    }));
    res.json({ generations });
  } catch (error) {
    console.error('Erro ao consultar galeria do cliente:', error);
    res.status(500).json({ error: 'Não foi possível carregar a tua galeria.' });
  }
});

// CLIENTE: imagem original de uma tentativa, protegida por sessão e propriedade
app.get('/api/client/generations/:id/image', requireClient, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT image_data, image_mime_type FROM client_tasks
       WHERE client_id = $1 AND task_id = $2`,
      [req.clientId, req.params.id]
    );
    if (!result.rowCount || !result.rows[0].image_data) {
      return res.status(404).json({ error: 'Imagem desta tentativa não encontrada.' });
    }
    res.setHeader('Content-Type', result.rows[0].image_mime_type || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(result.rows[0].image_data);
  } catch (error) {
    console.error('Erro ao carregar imagem da galeria:', error);
    res.status(500).json({ error: 'Não foi possível carregar a imagem.' });
  }
});

// ADMIN: reiniciar os dados operacionais da aplicação (mantém a estrutura das tabelas)
app.post('/api/admin/reset-data', requireAdmin, async (_req, res) => {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
      TRUNCATE TABLE
        order_project_feedback,
        order_production_photos,
        order_status_history,
        orders,
        client_tasks,
        clients,
        available_colors
      RESTART IDENTITY CASCADE
    `);
    await client.query('COMMIT');
    res.json({ success: true, message: 'Dados da aplicação apagados com sucesso.' });
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    console.error('Erro ao reiniciar dados da aplicação:', error);
    res.status(500).json({ error: 'Não foi possível apagar os dados. Nenhuma alteração foi confirmada.' });
  } finally {
    client.release();
  }
});

// ADMIN: consultar histórico de encomendas
app.get('/api/admin/orders', requireAdmin, async (_req, res) => {
  try {
    const result = await pool.query(`
      SELECT id, client_id, code_label, task_id, project_name,
             customer_name, customer_phone, customer_email, customer_notes,
             deadline, status, quantity, drive_url, created_at, legacy, quote_options, quote_decision, quote_selected_option, quote_decided_at, quote_rejection_reason,
             (model_preview_image_data IS NOT NULL) AS has_model_preview_image,
             COALESCE((SELECT json_agg(json_build_object('id', p.id, 'caption', p.caption, 'created_at', p.created_at) ORDER BY p.created_at DESC) FROM order_production_photos p WHERE p.order_id = orders.id), '[]'::json) AS production_photos,
             COALESCE((SELECT json_agg(json_build_object('id', f.id, 'decision', f.decision, 'message', f.message, 'has_image', f.image_data IS NOT NULL, 'created_at', f.created_at) ORDER BY f.created_at DESC) FROM order_project_feedback f WHERE f.order_id = orders.id), '[]'::json) AS project_feedback,
             COALESCE((SELECT json_agg(json_build_object('status', h.status, 'changed_at', h.changed_at) ORDER BY h.changed_at ASC) FROM order_status_history h WHERE h.order_id = orders.id), '[]'::json) AS status_history
      FROM orders
      WHERE legacy = FALSE
      ORDER BY created_at DESC
    `);
    res.json({ orders: result.rows });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Não foi possível consultar as encomendas.' });
  }
});

// CLIENTE: enviar pedido com fotografia, sem geração automática
app.post('/api/client/orders', requireClient, upload.single('referenceImage'), async (req, res) => {
  try {
    const file = req.file;
    if (!isAllowedImage(file)) {
      return res.status(400).json({ error: 'Seleciona uma fotografia JPG, PNG ou WEBP.' });
    }
    const customer = {
      name: String(req.body.customerName || '').trim().slice(0, 120),
      phone: String(req.body.customerPhone || '').trim().slice(0, 40),
      email: String(req.body.customerEmail || '').trim().slice(0, 254),
      projectName: String(req.body.projectName || '').trim().slice(0, 160),
      notes: String(req.body.notes || '').trim().slice(0, 2000),
      deadline: String(req.body.deadline || '').trim(),
      quantity: Number(req.body.quantity || 1)
    };
    let selectedColors = [];
    try { selectedColors = JSON.parse(String(req.body.selectedColors || "[]")); } catch { return res.status(400).json({ error: "A seleção de cores é inválida." }); }
    if (!Array.isArray(selectedColors) || selectedColors.length < 1 || selectedColors.length > 30 || selectedColors.some(x => !Number.isInteger(Number(x.id)) || !Number.isInteger(Number(x.quantity)) || Number(x.quantity) < 1 || Number(x.quantity) > 10000)) {
      return res.status(400).json({ error: "Seleciona pelo menos uma cor e indica uma quantidade válida para cada cor." });
    }
    const colorIds = [...new Set(selectedColors.map(x => Number(x.id)))];
    if (colorIds.length !== selectedColors.length) return res.status(400).json({ error: "Não repitas a mesma cor." });
    const validColors = await pool.query("SELECT id,name FROM available_colors WHERE active=TRUE AND id=ANY($1::int[])", [colorIds]);
    if (validColors.rowCount !== colorIds.length) return res.status(400).json({ error: "Uma das cores selecionadas já não está disponível. Atualiza a página." });
    selectedColors = selectedColors.map(x => ({ name: validColors.rows.find(c => c.id === Number(x.id)).name, quantity: Number(x.quantity) }));
    customer.quantity = selectedColors.reduce((sum, x) => sum + x.quantity, 0);
    if (customer.quantity > 10000) return res.status(400).json({ error: "A quantidade total não pode ultrapassar 10000 unidades." });
    customer.notes = [customer.notes, "Cores e quantidades: " + selectedColors.map(x => x.name + " — " + x.quantity).join("; ")].filter(Boolean).join("\\n\\n");
    if (!customer.name || !customer.phone || !customer.email || !customer.projectName || !customer.deadline) {
      return res.status(400).json({ error: 'Preenche nome, contacto, email, nome do projeto e prazo pretendido.' });
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) {
      return res.status(400).json({ error: 'Introduz um endereço de email válido.' });
    }
    if (!Number.isInteger(customer.quantity) || customer.quantity < 1 || customer.quantity > 10000) {
      return res.status(400).json({ error: 'Indica uma quantidade válida entre 1 e 10000.' });
    }
    const dateMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(customer.deadline);
    const date = dateMatch ? new Date(Date.UTC(+dateMatch[1], +dateMatch[2] - 1, +dateMatch[3])) : null;
    if (!date || date.getUTCFullYear() !== +dateMatch[1] || date.getUTCMonth() !== +dateMatch[2] - 1 || date.getUTCDate() !== +dateMatch[3]) {
      return res.status(400).json({ error: 'Indica uma data limite válida.' });
    }
    const parts = new Intl.DateTimeFormat('en-GB', { timeZone:'Europe/Lisbon', year:'numeric', month:'2-digit', day:'2-digit' }).formatToParts(new Date());
    const today = Object.fromEntries(parts.map(part => [part.type, part.value]));
    const todayISO = `${today.year}-${today.month}-${today.day}`;
    if (customer.deadline < todayISO) return res.status(400).json({ error: 'O prazo não pode ser anterior à data de hoje.' });

    const client = await pool.query('SELECT code_label FROM clients WHERE id = $1 AND active = TRUE', [req.clientId]);
    if (!client.rowCount) return res.status(403).json({ error: 'Código desativado.' });
    const codeLabel = client.rows[0].code_label || String(req.clientId);
    const taskId = 'manual-' + crypto.randomUUID();
    const saved = await pool.query(`
      INSERT INTO orders (
        client_id, code_label, task_id, project_name, customer_name,
        customer_phone, customer_email, customer_notes, deadline, quantity,
        reference_image_data, reference_image_mime, reference_image_name,
        status, legacy
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,'Pendente',FALSE)
      RETURNING id, status, created_at
    `, [
      req.clientId, codeLabel, taskId, customer.projectName, customer.name,
      customer.phone, customer.email, customer.notes, customer.deadline,
      customer.quantity, file.buffer, file.mimetype, file.originalname
    ]);
    await pool.query('INSERT INTO order_status_history (order_id, status) VALUES ($1, $2)', [saved.rows[0].id, saved.rows[0].status]);
    res.status(201).json({ success: true, orderId: saved.rows[0].id, message: 'Pedido enviado à 3D.Design com sucesso.' });
  } catch (error) {
    console.error('Erro ao receber pedido do cliente:', error);
    res.status(500).json({ error: 'Não foi possível enviar o pedido. Tenta novamente.' });
  }
});

// ADMIN: consultar fotografia original enviada pelo cliente
app.get('/api/admin/orders/:id/image', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query(
      'SELECT reference_image_data, reference_image_mime FROM orders WHERE id = $1 AND legacy = FALSE',
      [req.params.id]
    );
    if (!result.rowCount || !result.rows[0].reference_image_data) return res.status(404).json({ error: 'Fotografia não encontrada.' });
    res.setHeader('Content-Type', result.rows[0].reference_image_mime || 'application/octet-stream');
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(result.rows[0].reference_image_data);
  } catch (error) {
    console.error('Erro ao carregar fotografia original:', error);
    res.status(500).json({ error: 'Não foi possível carregar a fotografia.' });
  }
});

// ADMIN: adicionar fotografia de acompanhamento da produção
app.post('/api/admin/orders/:id/production-photos', requireAdmin, upload.single('productionPhoto'), async (req, res) => {
  try {
    const file = req.file;
    const caption = String(req.body.caption || '').trim().slice(0, 500);
    if (!isAllowedImage(file)) return res.status(400).json({ error: 'O ficheiro não é uma fotografia JPG, PNG ou WEBP válida.' });
    const order = await pool.query('SELECT id FROM orders WHERE id = $1 AND legacy = FALSE', [req.params.id]);
    if (!order.rowCount) return res.status(404).json({ error: 'Encomenda não encontrada.' });
    const saved = await pool.query('INSERT INTO order_production_photos (order_id, image_data, image_mime, image_name, caption) VALUES ($1,$2,$3,$4,$5) RETURNING id, caption, created_at', [req.params.id, file.buffer, file.mimetype, file.originalname, caption]);
    res.json({ success: true, photo: saved.rows[0] });
  } catch (error) {
    console.error('Erro ao guardar fotografia de produção:', error);
    res.status(500).json({ error: 'Não foi possível guardar a fotografia.' });
  }
});

// ADMIN: consultar fotografias de produção de uma encomenda
app.get('/api/admin/orders/:id/production-photos', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query('SELECT id, caption, image_name, created_at FROM order_production_photos WHERE order_id = $1 ORDER BY created_at DESC', [req.params.id]);
    res.json({ photos: result.rows });
  } catch (error) {
    console.error('Erro ao consultar fotografias:', error);
    res.status(500).json({ error: 'Não foi possível consultar as fotografias.' });
  }
});

// ADMIN: carregar fotografia com autenticação
app.get('/api/admin/production-photos/:photoId/image', requireAdmin, async (req, res) => {
  try {
    const result = await pool.query('SELECT image_data, image_mime FROM order_production_photos WHERE id = $1', [req.params.photoId]);
    if (!result.rowCount) return res.status(404).json({ error: 'Fotografia não encontrada.' });
    res.setHeader('Content-Type', result.rows[0].image_mime);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(result.rows[0].image_data);
  } catch (error) {
    console.error('Erro ao carregar fotografia:', error);
    res.status(500).json({ error: 'Não foi possível carregar a fotografia.' });
  }
});

// CLIENTE: consultar fotografias apenas das suas próprias encomendas
app.get('/api/client/orders/:id/production-photos', requireClient, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT p.id, p.caption, p.created_at FROM order_production_photos p
       JOIN orders o ON o.id = p.order_id
       WHERE p.order_id = $1 AND o.client_id = $2 AND o.legacy = FALSE
       ORDER BY p.created_at DESC`,
      [req.params.id, req.clientId]
    );
    res.setHeader('Cache-Control', 'private, no-store');
    res.json({ photos: result.rows });
  } catch (error) {
    console.error('Erro ao consultar fotografias do cliente:', error);
    res.status(500).json({ error: 'Não foi possível consultar as fotografias.' });
  }
});

app.get('/api/client/production-photos/:photoId/image', requireClient, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT p.image_data, p.image_mime FROM order_production_photos p
       JOIN orders o ON o.id = p.order_id
       WHERE p.id = $1 AND o.client_id = $2 AND o.legacy = FALSE`,
      [req.params.photoId, req.clientId]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Fotografia não encontrada.' });
    res.setHeader('Content-Type', result.rows[0].image_mime);
    res.setHeader('Cache-Control', 'private, no-store');
    res.send(result.rows[0].image_data);
  } catch (error) {
    console.error('Erro ao carregar fotografia do cliente:', error);
    res.status(500).json({ error: 'Não foi possível carregar a fotografia.' });
  }
});

// ADMIN: enviar três propostas de orçamento por email
app.post('/api/admin/orders/:id/quote', requireAdmin, async (req, res) => {
  try {
    if (!process.env.GOOGLE_APPS_SCRIPT_URL || !process.env.GOOGLE_APPS_SCRIPT_SECRET) {
      return res.status(503).json({ error: 'O serviço de email não está configurado.' });
    }
    const orderResult = await pool.query(
      'SELECT id, customer_name, customer_email, project_name, quote_decision FROM orders WHERE id = $1 AND legacy = FALSE',
      [req.params.id]
    );
    if (!orderResult.rowCount) return res.status(404).json({ error: 'Encomenda não encontrada.' });
    const order = orderResult.rows[0];
    if (!order.customer_email) return res.status(400).json({ error: 'A encomenda não tem email de cliente.' });
    const isRevision = Boolean(order.quote_decision);
    const quoteMessage = String(req.body.message || '').trim().slice(0, 1500);

    const options = Array.isArray(req.body.options) ? req.body.options : [];
    if (![1, 3].includes(options.length)) return res.status(400).json({ error: 'Envia um orçamento ou três opções.' });
    const cleanOptions = options.map((o, i) => ({
      title: String(o.title || '').trim().slice(0, 80),
      description: String(o.description || '').trim().slice(0, 500),
      price: Number(o.price)
    }));
    if (cleanOptions.some(o => !o.title || !Number.isFinite(o.price) || o.price < 0 || !/^\d+(\.\d{1,2})?$/.test(String(o.price)))) {
      return res.status(400).json({ error: 'Cada opção precisa de nome e preço válido em euros.' });
    }

    const token = crypto.randomBytes(32).toString('base64url');
    const tokenHash = crypto.createHash('sha256').update(token).digest('hex');
    const baseUrl = (process.env.PUBLIC_APP_URL || 'https://threed-design-9ymj.onrender.com').replace(/\/$/, '');
    const responseUrl = baseUrl + '/quote.html?token=' + encodeURIComponent(token);

    await callApprovalScript({
      action: 'send_quote',
      customer: { name: order.customer_name, email: order.customer_email },
      projectName: order.project_name,
      options: cleanOptions,
      message: quoteMessage,
      responseUrl
    });

    await pool.query(
      `UPDATE orders SET quote_options = $1::jsonb, quote_token_hash = $2,
       quote_decision = NULL, quote_selected_option = NULL, quote_decided_at = NULL,
       quote_rejection_reason = NULL, quote_message = $3,
       status = $4, updated_at = NOW() WHERE id = $5`,
      [JSON.stringify(cleanOptions), tokenHash, quoteMessage, isRevision ? 'Novo orçamento enviado' : 'Orçamento enviado', req.params.id]
    );
    const nextStatus = isRevision ? 'Novo orçamento enviado' : 'Orçamento enviado';
    await pool.query('INSERT INTO order_status_history (order_id, status) VALUES ($1, $2)', [req.params.id, nextStatus]);
    res.json({ success: true, message: isRevision ? 'Novo orçamento enviado ao cliente.' : 'Orçamento enviado ao cliente.' });
  } catch (error) {
    console.error('Erro ao enviar orçamento:', error);
    res.status(500).json({ error: error.message || 'Não foi possível enviar o orçamento.' });
  }
});

// CLIENTE: consultar orçamento através do link privado
app.get('/api/quote/:token', async (req, res) => {
  try {
    const hash = crypto.createHash('sha256').update(String(req.params.token || '')).digest('hex');
    const result = await pool.query(
      `SELECT project_name, customer_name, quote_options, quote_decision, quote_selected_option, quote_message
       FROM orders WHERE quote_token_hash = $1`,
      [hash]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Link de orçamento inválido ou expirado.' });
    res.json({ quote: result.rows[0] });
  } catch (error) {
    console.error(error);
    res.status(500).json({ error: 'Não foi possível consultar o orçamento.' });
  }
});

// CLIENTE: registar decisão, apenas uma vez
app.post('/api/quote/:token/respond', async (req, res) => {
  try {
    const choice = req.body.choice === 'reject' ? 'reject' : Number(req.body.choice);
    if (!(choice === 'reject' || (Number.isInteger(choice) && choice >= 0 && choice <= 2))) {
      return res.status(400).json({ error: 'Escolha inválida.' });
    }
    const rejectionReason = choice === 'reject' ? String(req.body.reason || '').trim().slice(0, 1500) : null;
    if (choice === 'reject' && rejectionReason.length < 5) return res.status(400).json({ error: 'Explica brevemente o motivo da recusa (mínimo 5 caracteres).' });
    const hash = crypto.createHash('sha256').update(String(req.params.token || '')).digest('hex');
    const db = await pool.connect();
    try {
      await db.query('BEGIN');
      const found = await db.query('SELECT id, quote_options, quote_decision FROM orders WHERE quote_token_hash = $1 FOR UPDATE', [hash]);
      if (!found.rowCount) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Link inválido.' }); }
      if (found.rows[0].quote_decision) { await db.query('ROLLBACK'); return res.status(409).json({ error: 'Já foi registada uma resposta a este orçamento.' }); }
      if (choice !== 'reject' && (!Array.isArray(found.rows[0].quote_options) || !found.rows[0].quote_options[choice])) {
        await db.query('ROLLBACK'); return res.status(400).json({ error: 'Opção indisponível.' });
      }
      const accepted = choice !== 'reject';
      await db.query(
        `UPDATE orders SET quote_decision = $1, quote_selected_option = $2, quote_rejection_reason = $3,
         status = $4, quote_decided_at = NOW(), updated_at = NOW() WHERE id = $5`,
        [accepted ? 'accepted' : 'rejected', accepted ? choice : null, rejectionReason, accepted ? 'Orçamento aceite' : 'Orçamento recusado', found.rows[0].id]
      );
      const orderRow = found.rows[0];
      const nextStatus = accepted ? 'Orçamento aceite' : 'Orçamento recusado';
      await db.query('INSERT INTO order_status_history (order_id, status) VALUES ($1, $2)', [orderRow.id, nextStatus]);
      const details = await db.query('SELECT customer_name, customer_email, project_name, quantity FROM orders WHERE id = $1', [orderRow.id]);
      await db.query('COMMIT');
      try { await callApprovalScript({ action: 'send_status', customer: { name: details.rows[0].customer_name, email: details.rows[0].customer_email }, projectName: details.rows[0].project_name, quantity: details.rows[0].quantity, status: accepted ? 'Orçamento aceite' : 'Orçamento recusado', selectedOption: accepted ? orderRow.quote_options[choice] : null, notifyAdmin: true, rejectionReason }); }
      catch (mailError) { console.error('Decisão registada, mas email de notificação falhou:', mailError); }
      res.json({ success: true, message: accepted ? 'Proposta aceite com sucesso.' : 'Recusa registada com sucesso.' });
    } catch (error) { await db.query('ROLLBACK').catch(() => {}); throw error; }
    finally { db.release(); }
  } catch (error) {
    console.error('Erro ao registar resposta ao orçamento:', error);
    res.status(500).json({ error: error.message || 'Não foi possível registar a resposta.' });
  }
});

// ADMIN: guardar dados de entrega e enviar email de marcação
app.post('/api/admin/orders/:id/delivery', requireAdmin, async (req, res) => {
  try {
    const location = String(req.body.location || '').trim().slice(0, 500);
    const date = String(req.body.date || '').trim();
    const time = String(req.body.time || '').trim();
    const message = String(req.body.message || '').trim().slice(0, 1000);
    if (!location || !/^\d{4}-\d{2}-\d{2}$/.test(date) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time)) {
      return res.status(400).json({ error: 'Preenche o local, uma data válida e a hora.' });
    }
    const result = await pool.query(
      `UPDATE orders SET delivery_location = $1, delivery_date = $2, delivery_time = $3,
       delivery_message = $4, delivery_updated_at = NOW(), updated_at = NOW()
       WHERE id = $5 AND legacy = FALSE
       RETURNING id, customer_name, customer_email, customer_phone, project_name, quantity`,
      [location, date, time, message, req.params.id]
    );
    if (!result.rowCount) return res.status(404).json({ error: 'Encomenda não encontrada.' });
    const order = result.rows[0];
    if (!order.customer_email) return res.status(400).json({ error: 'A encomenda não tem email do cliente. Os dados ficaram guardados.' });
    try {
      await callApprovalScript({
        action: 'send_delivery',
        customer: { name: order.customer_name, email: order.customer_email, phone: order.customer_phone },
        projectName: order.project_name,
        quantity: order.quantity,
        location, date, time, message
      });
      res.json({ success: true, emailSent: true, message: 'Email de marcação enviado ao cliente.' });
    } catch (mailError) {
      console.error('Dados de entrega guardados, mas email não enviado:', mailError);
      res.status(502).json({ success: false, emailSent: false, saved: true, error: 'Dados guardados, mas o Apps Script ainda não confirmou o envio de email. ' + mailError.message });
    }
  } catch (error) {
    console.error('Erro ao guardar dados de entrega:', error);
    res.status(500).json({ error: 'Não foi possível guardar os dados de entrega.' });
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
    const orders = await db.query('DELETE FROM orders WHERE client_id = $1 RETURNING id', [req.params.id]);
    await db.query('DELETE FROM client_tasks WHERE client_id = $1', [req.params.id]);
    await db.query('DELETE FROM clients WHERE id = $1', [req.params.id]);
    await db.query('COMMIT');
    res.json({ success: true, deletedOrders: orders.rowCount });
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
  const db = await pool.connect();
  try {
    const allowed = ['Pendente', 'Em análise', 'Orçamento enviado', 'Novo orçamento enviado', 'Em produção', 'Enviado', 'Concluído', 'Orçamento aceite', 'Orçamento recusado'];
    const status = String(req.body.status || '');
    if (!allowed.includes(status)) return res.status(400).json({ error: 'Estado inválido.' });
    await db.query('BEGIN');
    const result = await db.query(
      'UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING id, status, customer_name, customer_email, project_name, quantity',
      [status, req.params.id]
    );
    if (!result.rowCount) { await db.query('ROLLBACK'); return res.status(404).json({ error: 'Encomenda não encontrada.' }); }
    await db.query('INSERT INTO order_status_history (order_id, status) VALUES ($1, $2)', [req.params.id, status]);
    await db.query('COMMIT');
    let emailSent = false;
    try {
      await callApprovalScript({ action: 'send_status', customer: { name: result.rows[0].customer_name, email: result.rows[0].customer_email }, projectName: result.rows[0].project_name, quantity: result.rows[0].quantity, status, notifyAdmin: ['Orçamento enviado', 'Novo orçamento enviado', 'Orçamento aceite'].includes(status) });
      emailSent = true;
    } catch (mailError) { console.error('Estado atualizado, mas email não enviado:', mailError); }
    res.json({ success: true, emailSent, order: result.rows[0] });
  } catch (error) {
    await db.query('ROLLBACK').catch(() => {});
    console.error(error);
    res.status(500).json({ error: 'Não foi possível atualizar o estado.' });
  } finally { db.release(); }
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
  return res.status(403).json({ error: 'A geração automática está desativada. Envia a tua fotografia como pedido à 3D.Design.' });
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
      `INSERT INTO client_tasks (client_id, task_id, image_data, image_mime_type, image_name)
       VALUES ($1, $2, $3, $4, $5)`,
      [req.clientId, taskId, req.file.buffer, req.file.mimetype, req.file.originalname]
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


// CLIENTE: enviar projeto aprovado para o Google Drive através de blocos
app.post('/api/task/:id/submit-approval', requireClient, upload.single('image'), async (req, res) => {
  const tempFiles = [];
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
    if (!ownership.rowCount) return res.status(404).json({ error: 'Tarefa não encontrada.' });

    const customer = {
      name: String(req.body.customerName || '').trim(),
      phone: String(req.body.customerPhone || '').trim(),
      email: String(req.body.customerEmail || '').trim(),
      notes: String(req.body.customerNotes || '').trim(),
      deadline: String(req.body.deadline || '').trim(),
      quantity: Number(req.body.quantity || 1)
    };
    if (!customer.name || !customer.phone || !customer.email || !customer.deadline) {
      return res.status(400).json({ error: 'Preenche nome, contacto, email e data limite de entrega.' });
    }
    const deadlineMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(customer.deadline);
    const deadlineDate = deadlineMatch ? new Date(Date.UTC(Number(deadlineMatch[1]), Number(deadlineMatch[2]) - 1, Number(deadlineMatch[3]))) : null;
    const validDeadline = deadlineDate &&
      deadlineDate.getUTCFullYear() === Number(deadlineMatch[1]) &&
      deadlineDate.getUTCMonth() === Number(deadlineMatch[2]) - 1 &&
      deadlineDate.getUTCDate() === Number(deadlineMatch[3]);
    const todayParts = new Intl.DateTimeFormat('en-GB', {
      timeZone: 'Europe/Lisbon', year: 'numeric', month: '2-digit', day: '2-digit'
    }).formatToParts(new Date());
    const todayValues = Object.fromEntries(todayParts.map(part => [part.type, part.value]));
    const lisbonToday = `${todayValues.year}-${todayValues.month}-${todayValues.day}`;
    if (!validDeadline) return res.status(400).json({ error: 'Indica uma data limite de entrega válida.' });
    if (customer.deadline < lisbonToday) return res.status(400).json({ error: 'A data limite de entrega não pode ser anterior à data de hoje.' });
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(customer.email)) return res.status(400).json({ error: 'Introduz um endereço de email válido.' });
    if (!Number.isInteger(customer.quantity) || customer.quantity < 1 || customer.quantity > 10000) {
      return res.status(400).json({ error: 'Indica um número de unidades válido (1 a 10000).' });
    }
    if (!isAllowedImage(req.file)) {
      return res.status(400).json({ error: 'A imagem original deve estar em JPG, PNG ou WEBP.' });
    }

    const taskResponse = await fetch(
      `${API}/tasks/${encodeURIComponent(req.params.id)}`,
      { headers: apiHeaders() }
    );
    const task = await taskResponse.json().catch(() => ({}));
    if (!taskResponse.ok) return res.status(taskResponse.status).json({ error: task.message || 'Não foi possível consultar o modelo.' });
    if (!['SUCCEEDED', 'SUCCESS'].includes(String(task.status || '').toUpperCase())) {
      return res.status(409).json({ error: 'O modelo ainda não está concluído.' });
    }

    const urls = task.output?.model_urls || {};
    if (!urls.stl || !urls.glb) {
      return res.status(409).json({ error: 'Os ficheiros STL e GLB ainda não estão disponíveis. Tenta novamente mais tarde.' });
    }

    const safeName = (name) => String(name || 'imagem')
      .replace(/[\\/:*?"<>|]/g, '_')
      .slice(0, 100);

    // Descarrega cada modelo para armazenamento temporário, sem criar uma cópia Base64 gigante em memória.
    const downloadToTemp = async (url, label) => {
      const response = await fetch(url);
      if (!response.ok) throw new Error(`Não foi possível obter o ficheiro ${label}.`);
      if (!response.body) throw new Error(`Não foi possível ler o ficheiro ${label}.`);
      const tempPath = path.join(os.tmpdir(), `3ddesign-${crypto.randomUUID()}.tmp`);
      const handle = await fs.open(tempPath, 'w');
      tempFiles.push(tempPath);
      let size = 0;
      try {
        const reader = response.body.getReader();
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          const buffer = Buffer.from(value);
          await handle.write(buffer);
          size += buffer.length;
        }
      } finally {
        await handle.close();
      }
      if (!size) throw new Error(`O ficheiro ${label} está vazio.`);
      return { path: tempPath, size };
    };

    const stlFile = await downloadToTemp(urls.stl, 'STL');
    const glbFile = await downloadToTemp(urls.glb, 'GLB');
    const imageBuffer = req.file.buffer;
    const clientId = String(ownership.rows[0].code_label || req.clientId);
    const projectName = safeName(req.body.projectName || 'Modelo 3D');
    const files = [
      { name: 'modelo.stl', mimeType: 'model/stl', size: stlFile.size },
      { name: 'modelo.glb', mimeType: 'model/gltf-binary', size: glbFile.size },
      { name: safeName(req.file.originalname), mimeType: req.file.mimetype, size: imageBuffer.length }
    ];

    // Abre uma sessão de upload no Drive para cada ficheiro.
    const uploadSession = await callApprovalScript({
      action: 'start_upload',
      clientId,
      files
    });
    if (!uploadSession.uploadId || !Array.isArray(uploadSession.uploads) || uploadSession.uploads.length !== files.length) {
      throw new Error('O Google Drive não devolveu as sessões de envio necessárias.');
    }

    const CHUNK_BYTES = 256 * 1024; // múltiplo de 256 KiB exigido pelo upload resumível do Drive
    const completedFiles = [];

    const sendFileChunks = async (file, upload, source) => {
      let handle = null;
      if (source.path) handle = await fs.open(source.path, 'r');
      try {
        for (let offset = 0; offset < file.size; offset += CHUNK_BYTES) {
          const length = Math.min(CHUNK_BYTES, file.size - offset);
          let chunk;
          if (handle) {
            chunk = Buffer.allocUnsafe(length);
            const read = await handle.read(chunk, 0, length, offset);
            if (read.bytesRead !== length) throw new Error(`Falha ao ler o bloco do ficheiro ${file.name}.`);
          } else {
            chunk = source.buffer.subarray(offset, offset + length);
          }
          const result = await callApprovalScript({
            action: 'upload_chunk',
            uploadId: uploadSession.uploadId,
            uploadUrl: upload.uploadUrl,
            start: offset,
            end: offset + length - 1,
            total: file.size,
            base64: chunk.toString('base64')
          });
          if (result.complete) {
            if (!result.fileId) throw new Error(`O Drive não confirmou o ficheiro ${file.name}.`);
            completedFiles.push({ id: result.fileId, name: file.name, mimeType: file.mimeType, size: file.size });
          }
        }
      } finally {
        if (handle) await handle.close();
      }
    };

    await sendFileChunks(files[0], uploadSession.uploads[0], stlFile);
    await sendFileChunks(files[1], uploadSession.uploads[1], glbFile);
    await sendFileChunks(files[2], uploadSession.uploads[2], { buffer: imageBuffer });

    if (completedFiles.length !== files.length) throw new Error('O Google Drive não confirmou todos os ficheiros enviados.');

    const result = await callApprovalScript({
      action: 'finalize_upload',
      uploadId: uploadSession.uploadId,
      folderId: uploadSession.folderId,
      clientId,
      customer,
      quantity: customer.quantity,
      projectName,
      taskId: req.params.id,
      createdAt: new Date().toISOString(),
      files: completedFiles
    });

    const savedOrder = await pool.query(`
      INSERT INTO orders (
        client_id, code_label, task_id, project_name,
        customer_name, customer_phone, customer_email,
        customer_notes, deadline, quantity, drive_url
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      ON CONFLICT (task_id) DO UPDATE SET
        client_id = EXCLUDED.client_id,
        code_label = EXCLUDED.code_label,
        project_name = EXCLUDED.project_name,
        customer_name = EXCLUDED.customer_name,
        customer_phone = EXCLUDED.customer_phone,
        customer_email = EXCLUDED.customer_email,
        customer_notes = EXCLUDED.customer_notes,
        deadline = EXCLUDED.deadline,
        quantity = EXCLUDED.quantity,
        drive_url = EXCLUDED.drive_url,
        status = 'Pendente',
        legacy = FALSE,
        updated_at = NOW()
      RETURNING id, status
    `, [
      req.clientId, clientId, req.params.id, projectName,
      customer.name, customer.phone, customer.email,
      customer.notes, customer.deadline, customer.quantity,
      result.folderUrl || null
    ]);
    if (savedOrder.rowCount) {
      await pool.query('DELETE FROM order_status_history WHERE order_id = $1', [savedOrder.rows[0].id]);
      await pool.query('INSERT INTO order_status_history (order_id, status) VALUES ($1, $2)', [savedOrder.rows[0].id, savedOrder.rows[0].status]);
    }

    res.json({
      success: true,
      message: 'Projeto enviado para aprovação com sucesso. Foi enviada uma confirmação ao cliente.',
      driveUrl: result.folderUrl || null
    });
  } catch (error) {
    console.error('Erro no envio para aprovação:', error);
    res.status(500).json({ error: error.message || 'Não foi possível enviar o projeto para aprovação.' });
  } finally {
    await Promise.all(tempFiles.map(file => fs.unlink(file).catch(() => {})));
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
