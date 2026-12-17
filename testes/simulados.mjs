/* Peças falsas para testar o servidor sem a internet: Netlify Identity (API GoTrue),
   Netlify Blobs, cookies do navegador e banco Postgres em memória (PGlite) com a migração do Netlify. */
import { randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import { PGlite } from '@electric-sql/pglite';

const resposta = (status, corpo) => new Response(corpo === undefined ? null : JSON.stringify(corpo), { status, headers: { 'Content-Type': 'application/json' } });

/** Netlify Identity falso. autoconfirm = cadastro sem confirmar o e-mail */
export function identityFalso({ autoconfirm = false } = {}) {
  const usuarios = new Map();   // e-mail → { id, email, senha, confirmed_at, user_metadata, app_metadata }
  const tokens = new Map();     // access_token → { id, exp }
  const refreshs = new Map();   // refresh_token → id
  const links = new Map();      // token do e-mail → { tipo: 'signup' | 'recovery', email }
  const emails = [];            // { tipo, email, token }
  const pub = u => ({ id: u.id, email: u.email, confirmed_at: u.confirmed_at, user_metadata: u.user_metadata, app_metadata: u.app_metadata, created_at: u.created_at });
  function sessao(u, segundos = 3600) {
    const exp = Math.floor(Date.now() / 1000) + segundos;
    const access = `h.${Buffer.from(JSON.stringify({ sub: u.id, exp })).toString('base64url')}.${randomUUID()}`;
    tokens.set(access, { id: u.id, exp });
    const refresh = randomUUID(); refreshs.set(refresh, u.id);
    return { access_token: access, refresh_token: refresh, token_type: 'bearer', expires_in: segundos };
  }
  const porId = id => [...usuarios.values()].find(u => u.id === id);
  function link(tipo, email) { const t = randomUUID(); links.set(t, { tipo, email }); emails.push({ tipo, email, token: t }); return t; }
  function criar(email, senha, data = {}, provider = 'email', confirmado = autoconfirm) {
    const u = { id: randomUUID(), email, senha, confirmed_at: confirmado ? new Date().toISOString() : null, user_metadata: data, app_metadata: { provider }, created_at: new Date().toISOString() };
    usuarios.set(email, u);
    return u;
  }

  async function fetch(url, init = {}) {
    const caminho = new URL(url).pathname.replace(/^\/\.netlify\/identity/, '');
    const h = init.headers || {};
    const corpo = !init.body ? {} : String(h['Content-Type']).includes('json') ? JSON.parse(init.body) : Object.fromEntries(new URLSearchParams(init.body));
    const t = tokens.get(String(h.Authorization || '').replace('Bearer ', ''));
    const logado = t && t.exp > Date.now() / 1000 ? porId(t.id) : null;
    const m = init.method || 'GET';
    if (caminho === '/token' && corpo.grant_type === 'password') {
      const u = usuarios.get(String(corpo.username).toLowerCase());
      if (u && u.senha === corpo.password && !u.confirmed_at) return resposta(400, { error: 'invalid_grant', error_description: 'Email not confirmed' });
      if (!u || u.senha !== corpo.password) return resposta(400, { error: 'invalid_grant', error_description: 'Invalid email or password' });
      return resposta(200, sessao(u));
    }
    if (caminho === '/token' && corpo.grant_type === 'refresh_token') {
      const id = refreshs.get(corpo.refresh_token);
      if (!id) return resposta(400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' });
      refreshs.delete(corpo.refresh_token);
      return resposta(200, sessao(porId(id)));
    }
    if (caminho === '/user' && m === 'GET') return logado ? resposta(200, pub(logado)) : resposta(401, { code: 401, msg: 'Invalid token' });
    if (caminho === '/user' && m === 'PUT') {
      if (!logado) return resposta(401, { code: 401, msg: 'Invalid token' });
      if (corpo.password) logado.senha = corpo.password;
      if (corpo.data) logado.user_metadata = { ...logado.user_metadata, ...corpo.data };
      return resposta(200, pub(logado));
    }
    if (caminho === '/signup') {
      const email = String(corpo.email).toLowerCase();
      if (usuarios.has(email)) return resposta(400, { code: 400, msg: 'A user with this email address has already been registered' });
      const u = criar(email, corpo.password, corpo.data || {});
      if (!autoconfirm) link('signup', email);
      return resposta(200, pub(u));
    }
    if (caminho === '/verify') {
      const l = links.get(corpo.token);
      if (!l || (corpo.type === 'recovery') !== (l.tipo === 'recovery')) return resposta(404, { code: 404, msg: 'User not found' });
      links.delete(corpo.token);
      const u = usuarios.get(l.email);
      u.confirmed_at ||= new Date().toISOString();
      return resposta(200, sessao(u));
    }
    if (caminho === '/recover') { if (usuarios.has(String(corpo.email).toLowerCase())) link('recovery', String(corpo.email).toLowerCase()); return resposta(200, {}); }
    if (caminho === '/logout') { tokens.delete(String(h.Authorization || '').replace('Bearer ', '')); return resposta(204); }
    return resposta(404, { code: 404, msg: 'Not found' });
  }

  return {
    fetch, usuarios, emails,
    /** volta do Google: conta confirmada e os tokens que viriam no endereço */
    google(email, nome) {
      const u = usuarios.get(email) || criar(email, null, { full_name: nome, avatar_url: 'https://lh3.googleusercontent.com/a/x' }, 'google', true);
      return sessao(u);
    },
    vencerTokens() { for (const t of tokens.values()) t.exp = Math.floor(Date.now() / 1000) - 10; }
  };
}

/** Cookies de um navegador: guarda o que o servidor define, como context.cookies do Netlify */
export function navegador() {
  const jar = new Map();
  return {
    jar,
    cookies: {
      get: n => jar.get(n),
      set: o => { if (o.expires && new Date(o.expires) <= new Date()) jar.delete(o.name); else jar.set(o.name, o.value); }
    }
  };
}

/** Netlify Blobs em memória (o que server/ usa: get, set, setJSON, getMetadata, getWithMetadata, delete, list) */
export function blobsFalso() {
  const m = new Map();   // chave → { data: Uint8Array, metadata, etag }
  let n = 0;
  const como = (v, type) => {
    if (type === 'arrayBuffer') return v.data.buffer.slice(v.data.byteOffset, v.data.byteOffset + v.data.byteLength);
    const t = new TextDecoder().decode(v.data);
    return type === 'json' ? JSON.parse(t) : t;
  };
  const loja = {
    m,
    async get(k, o = {}) { const v = m.get(k); return v ? como(v, o.type) : null; },
    async set(k, data, o = {}) {
      if (o.onlyIfNew && m.has(k)) return { modified: false };
      const bytes = typeof data === 'string' ? new TextEncoder().encode(data) : new Uint8Array(data);
      const etag = `"${++n}"`;
      m.set(k, { data: bytes, metadata: o.metadata || {}, etag });
      return { modified: true, etag };
    },
    async setJSON(k, v, o) { return loja.set(k, JSON.stringify(v), o); },
    async getMetadata(k) { const v = m.get(k); return v ? { etag: v.etag, metadata: v.metadata } : null; },
    async getWithMetadata(k, o = {}) { const v = m.get(k); return v ? { data: como(v, o.type), etag: v.etag, metadata: v.metadata } : null; },
    async delete(k) { m.delete(k); },
    list({ prefix = '', paginate } = {}) {
      const blobs = [...m.keys()].filter(k => k.startsWith(prefix)).sort().map(key => ({ key, etag: m.get(key).etag }));
      if (!paginate) return Promise.resolve({ blobs, directories: [] });
      return (async function* () { for (let i = 0; i < blobs.length; i += 2) yield { blobs: blobs.slice(i, i + 2), directories: [] }; })();
    }
  };
  return loja;
}

/** Banco Postgres em memória com as migrações do Netlify; pool no formato do pg. consultas conta os comandos */
export async function bancoFalso() {
  const db = await PGlite.create();
  const pasta = new URL('../netlify/database/migrations/', import.meta.url);
  for (const f of (await readdir(pasta)).filter(f => f.endsWith('.sql')).sort()) await db.exec(await readFile(new URL(f, pasta), 'utf8'));
  let fila = Promise.resolve();   // PGlite tem uma conexão só: uma transação por vez
  const contador = { conexoes: 0 };
  const cliente = { query: (sql, params) => db.query(sql, params) };
  const pool = {
    async connect() {
      contador.conexoes++;
      let liberar; const antes = fila; fila = new Promise(r => { liberar = r; });
      await antes;
      return { ...cliente, release: liberar };
    }
  };
  return { db, pool: () => pool, contador };
}
