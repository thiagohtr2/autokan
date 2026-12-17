/* Testes do servidor (/api, imagens, cópias públicas, páginas e importação) com banco Postgres em memória
   (a mesma migração do Netlify), login e Blobs falsos. Rode com:  npm test */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { criarAPI } from '../server/api.mjs';
import { criarIdentidade } from '../server/identidade.mjs';
import { criarInstantaneos } from '../server/instantaneos.mjs';
import { servirImagem } from '../server/imagens.mjs';
import { importarTabelas, importarArquivos, TABELAS } from '../server/importar.mjs';
import { descarregar } from '../server/visitas.mjs';
import { carregar } from '../netlify/lib/base.mjs';
import { identityFalso, navegador, blobsFalso, bancoFalso } from './simulados.mjs';

const ORIGEM = 'https://autokan.test';
const DONO = 'dono@autokan.test';
const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
const asset = () => randomUUID().replace(/-/g, '');

async function montar({ banco, dono = true } = {}) {
  banco ||= await bancoFalso();
  if (dono) await banco.db.query(`insert into public.admin_emails (email) values ($1) on conflict do nothing`, [DONO]);
  const idp = identityFalso();
  const L = { dados: blobsFalso(), visitas: blobsFalso(), imagens: blobsFalso(), producao: true };
  const purgas = [], externos = [];
  const fetchExterno = async (url, init) => { externos.push({ url, init }); return Response.json({ id: 'email-1' }); };
  const api = criarAPI({ identidade: (req, ctx) => criarIdentidade({ req, cookies: ctx.cookies, buscar: idp.fetch }), pool: banco.pool, lojas: () => L,
    purgar: async t => { purgas.push(...t); }, fetch: fetchExterno, esperarMs: 5 });
  const comBanco = async fn => { const c = await banco.pool().connect(); try { return await fn(c); } finally { c.release(); } };
  const um = async (sql, p) => (await banco.db.query(sql, p)).rows[0];
  return { api, idp, L, banco, purgas, externos, comBanco, um };
}

function cliente(app) {
  const nav = navegador();
  async function req(caminho, { corpo, cru, tipo, origem = ORIGEM, metodo } = {}) {
    const headers = {};
    if (origem) headers.origin = origem;
    const init = { method: metodo || (corpo !== undefined || cru ? 'POST' : 'GET'), headers };
    if (corpo !== undefined) { init.body = JSON.stringify(corpo); headers['content-type'] = 'application/json'; }
    if (cru) { init.body = cru; headers['content-type'] = tipo || 'image/png'; }
    return app.api(new Request(ORIGEM + caminho, init), { cookies: nav.cookies, ip: '203.0.113.7', deploy: { id: 'teste', context: 'production' } });
  }
  async function json(caminho, corpo, opcoes) {
    const r = await req(caminho, { corpo, ...opcoes });
    return { status: r.status, headers: r.headers, body: r.status === 204 ? null : await r.json() };
  }
  const eu = async () => (await json('/api/eu')).body.user;
  return { nav, req, json, eu };
}

/** cadastro com confirmação pelo link do e-mail (como no site) */
async function conta(app, email, nome = email.split('@')[0]) {
  const c = cliente(app);
  const r = await c.json('/api/conta/cadastrar', { nome, email, senha: 'senha-boa-123', termos: '2026-11-07' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.needsConfirmation, true);
  const link = app.idp.emails.findLast(e => e.tipo === 'signup' && e.email === email);
  const ok = await c.json('/api/conta/token', { tipo: 'confirmacao', token: link.token });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  return c;
}

const versao = (id, extra = {}) => ({ id, brand_id: 'fiat', model_id: 'fiat-mobi', brand: 'Fiat', model: 'Mobi', version: 'Like', model_year: 2026,
  status: 'on_sale', price: { value: 79990, kind: 'publico', ref_month: '2026-11' }, powertrain: { fuel: 'flex', power_cv: 75 }, ...extra });
const linhaCatalogo = (i, v, p) => ({ i, m: 'fiat-mobi', mn: 'Mobi', v, p, a: 2026, t: 'Hatch', c: 'flex', nv: '2026-11-01' });

async function catalogo(admin) {
  for (const [col, id, dados] of [
    ['brands', 'fiat', { name: 'Fiat', country: 'Itália', group: 'Stellantis' }],
    ['models', 'fiat-mobi', { brand_id: 'fiat', name: 'Mobi', body: 'Hatch' }],
    ['versions', 'fiat-mobi-like-2026', versao('fiat-mobi-like-2026')],
    ['versions', 'fiat-mobi-trekking-2026', versao('fiat-mobi-trekking-2026', { version: 'Trekking', price: { value: 86990 } })],
    ['catalog', 'fiat', { brand: 'Fiat', brand_id: 'fiat', rows: [linhaCatalogo('fiat-mobi-like-2026', 'Like', 79990), linhaCatalogo('fiat-mobi-trekking-2026', 'Trekking', 86990)] }],
    ['meta', 'brand_sites', { fiat: 'https://fiat.com.br' }]
  ]) {
    const r = await admin.json('/api/gravar', { colecao: col, acao: 'set', id, dados });
    assert.equal(r.status, 200, `${col}: ${JSON.stringify(r.body)}`);
  }
}

test('conta: cadastro com confirmação, entrar, sair, senha nova, renovação, Google e conta trazida do Supabase', async () => {
  const app = await montar();
  const c = cliente(app);
  assert.equal((await c.json('/api/conta/cadastrar', { nome: 'Bia', email: 'bia@autokan.test', senha: 'curta' })).body.code, 'weak_password');
  assert.equal((await c.json('/api/conta/cadastrar', { nome: 'Bia', email: 'bia@autokan.test', senha: 'senha-boa-123', termos: '2026-11-07' })).body.needsConfirmation, true);
  assert.equal((await c.json('/api/conta/entrar', { email: 'bia@autokan.test', senha: 'senha-boa-123' })).body.code, 'email_not_confirmed');
  assert.equal(await c.eu(), null);
  assert.equal((await c.json('/api/conta/cadastrar', { nome: 'Bia', email: 'BIA@autokan.test', senha: 'senha-boa-123' })).body.code, 'user_already_exists');

  const link = app.idp.emails.find(e => e.tipo === 'signup');
  const ok = await c.json('/api/conta/token', { tipo: 'confirmacao', token: link.token });
  assert.equal(ok.status, 200);
  assert.equal(c.nav.jar.get('ak_logado'), '1');
  const eu = await c.eu();
  assert.equal(eu.email, 'bia@autokan.test');
  assert.equal(eu.name, 'Bia');
  assert.equal(eu.isAdmin, false);
  assert.equal(eu.termos, '2026-11-07');
  assert.equal((await app.um(`select display_name from public.profiles where id = $1`, [eu.id])).display_name, 'Bia');
  assert.equal((await c.json('/api/conta/token', { tipo: 'confirmacao', token: link.token })).body.code, 'link_expirado');

  // outro site não escreve com o cookie da pessoa
  assert.equal((await c.req('/api/conta/sair', { corpo: {}, origem: 'https://golpe.test' })).status, 403);
  assert.equal((await c.req('/api/conta/sair', { corpo: {}, origem: null })).status, 403);

  // token vencido: renova pelo cookie nf_refresh sem pedir login
  const vencido = `h.${Buffer.from(JSON.stringify({ sub: 'x', exp: Math.floor(Date.now() / 1000) - 5 })).toString('base64url')}.x`;
  c.nav.jar.set('nf_jwt', vencido);
  assert.equal((await c.eu()).id, eu.id);
  assert.notEqual(c.nav.jar.get('nf_jwt'), vencido);

  assert.equal((await c.json('/api/conta/sair', {})).status, 200);
  assert.equal(c.nav.jar.get('ak_logado'), undefined);
  assert.equal(await c.eu(), null);
  assert.equal((await c.json('/api/conta/votos')).status, 401);
  assert.equal((await c.json('/api/conta/entrar', { email: 'bia@autokan.test', senha: 'errada-123' })).body.code, 'invalid_credentials');

  // esqueci a senha: o mesmo "ok" para quem não tem conta
  assert.equal((await c.json('/api/conta/recuperar', { email: 'ninguem@autokan.test' })).status, 200);
  assert.equal((await c.json('/api/conta/recuperar', { email: 'bia@autokan.test' })).status, 200);
  const rec = app.idp.emails.find(e => e.tipo === 'recovery');
  assert.equal((await c.json('/api/conta/token', { tipo: 'recuperacao', token: rec.token, senha: 'curta' })).body.code, 'weak_password');
  assert.equal((await c.json('/api/conta/token', { tipo: 'recuperacao', token: rec.token, senha: 'senha-nova-456' })).status, 200);
  assert.equal((await c.eu()).id, eu.id, 'a mesma conta');
  const outro = cliente(app);
  assert.equal((await outro.json('/api/conta/entrar', { email: 'Bia@autokan.test', senha: 'senha-nova-456' })).status, 200);

  // conta que veio do Supabase (sem senha no Netlify): entra pelo Google com o mesmo e-mail e continua sendo ela
  const antiga = (await app.um(`insert into auth.users (email, email_confirmed_at, raw_user_meta_data) values ('antiga@autokan.test', now(), '{"full_name":"Antiga"}') returning id`)).id;
  const g = cliente(app);
  const t = app.idp.google('antiga@autokan.test', 'Antiga Google');
  const r = await g.json('/api/conta/google', { access_token: t.access_token, refresh_token: t.refresh_token });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.user.id, antiga);
  assert.match(r.body.user.avatar, /^https:/);
  assert.equal(Number((await app.um(`select count(*) n from auth.users where lower(email) = 'antiga@autokan.test'`)).n), 1);

  // Termos de uso aceitos depois (cadastro pelo Google)
  assert.equal((await g.json('/api/conta/termos', { versao: '2026-11-07' })).status, 200);
  assert.equal((await g.eu()).termos, '2026-11-07');

  // o dono vira admin pelo e-mail em admin_emails; ninguém mais
  const dono = await conta(app, DONO, 'Dono');
  assert.equal((await dono.eu()).isAdmin, true);
  assert.equal((await dono.json('/api/rpc/is_admin', {})).body, true);
  assert.equal((await outro.json('/api/rpc/is_admin', {})).body, false);
  await assert.rejects(app.banco.db.query(`update public.profiles set role = 'admin' where id = $1`, [eu.id]), /Só a conta do dono/);
});

test('catálogo: só o admin grava; visitante lê a cópia guardada; páginas do servidor montam a partir dela', async () => {
  const app = await montar();
  const visitante = cliente(app);
  const bia = await conta(app, 'bia@autokan.test');
  const admin = await conta(app, DONO);

  const vazio = await visitante.json('/api/ler/catalogo');
  assert.deepEqual(vazio.body, []);
  assert.equal(vazio.headers.get('netlify-cache-tag'), 'catalogo');
  assert.match(vazio.headers.get('netlify-cdn-cache-control'), /durable/);

  assert.equal((await visitante.json('/api/gravar', { colecao: 'brands', acao: 'set', id: 'fiat', dados: { name: 'Fiat' } })).status, 401);
  assert.equal((await bia.json('/api/gravar', { colecao: 'brands', acao: 'set', id: 'fiat', dados: { name: 'Fiat' } })).body.code, 'permission_denied');
  assert.equal((await admin.json('/api/gravar', { colecao: 'inventada', acao: 'set', id: 'x', dados: {} })).status, 400);

  app.purgas.length = 0;
  await catalogo(admin);
  assert.ok(app.purgas.includes('catalogo') && app.purgas.includes('paginas'), 'limpa o cache das leituras e das páginas');
  assert.ok(await app.L.dados.get('avisos-pendentes'), 'marca a rodada de avisos de preço');

  // a cópia é lida sem abrir o banco
  const rows = (await visitante.json('/api/ler/catalogo')).body;
  assert.deepEqual(rows.map(r => r.catalog_row.i).sort(), ['fiat-mobi-like-2026', 'fiat-mobi-trekking-2026']);
  const antes = app.banco.contador.conexoes;
  for (const nome of ['catalogo', 'marcas', 'modelos', 'versoes', 'fontes', 'imagens', 'noticias', 'alertas', 'precos', 'lancamentos', 'meta', 'comentarios', 'perfis', 'votos']) {
    assert.equal((await visitante.json('/api/ler/' + nome)).status, 200, nome);
  }
  assert.equal(app.banco.contador.conexoes, antes, 'visitante não abre o banco');
  assert.equal((await visitante.json('/api/ler/paginas')).status, 404, 'a cópia das páginas não sai pela API');

  const doc = (await visitante.json('/api/doc/versions/fiat-mobi-like-2026')).body;
  assert.equal(doc.version, 'Like');
  assert.deepEqual(doc.specs, {});
  assert.equal((await visitante.json('/api/doc/brands/fiat')).body.name, 'Fiat');
  assert.deepEqual((await visitante.json('/api/doc/meta/brand_sites')).body, { sites: { fiat: 'https://fiat.com.br' } });
  assert.equal((await visitante.json('/api/doc/catalog/fiat')).body.rows.length, 2);
  assert.equal((await visitante.json('/api/doc/versions/nao-existe')).body, null);

  // o admin lê direto do banco, sem cache
  const fresco = await admin.json('/api/ler/marcas?fresco=1');
  assert.equal(fresco.headers.get('cache-control'), 'no-store');
  assert.equal(fresco.body[0].raw.name, 'Fiat');

  // páginas do servidor: mesma montagem de antes, a partir da cópia "paginas"
  const copias = criarInstantaneos({ store: app.L.dados, comBanco: app.comBanco });
  const base = await carregar(() => copias.obter('paginas'));
  const mobi = base.modelos.get('fiat-mobi');
  assert.equal(mobi.versoes.length, 2);
  assert.equal(base.marcas.get('fiat').nome, 'Fiat');
  assert.equal(base.totalVersoes, 2);
});

test('curtidas e comentários: cada pessoa grava os seus; o admin apaga comentário de qualquer um', async () => {
  const app = await montar();
  const admin = await conta(app, DONO);
  await catalogo(admin);
  const bia = await conta(app, 'bia@autokan.test', 'Bia');
  const caio = await conta(app, 'caio@autokan.test', 'Caio');
  const idBia = (await bia.eu()).id, idCaio = (await caio.eu()).id;

  assert.equal((await bia.json('/api/gravar', { colecao: 'votes', acao: 'set', id: idBia, dados: { cars: ['fiat-mobi-like-2026', 'nao-existe'] } })).status, 200);
  assert.equal((await caio.json('/api/gravar', { colecao: 'votes', acao: 'set', id: idCaio, dados: { cars: ['fiat-mobi-like-2026', 'fiat-mobi-trekking-2026'] } })).status, 200);
  assert.equal((await caio.json('/api/gravar', { colecao: 'votes', acao: 'set', id: idBia, dados: { cars: [] } })).body.code, 'permission_denied');
  const votos = (await cliente(app).json('/api/ler/votos')).body;
  assert.deepEqual(votos.counts, { 'fiat-mobi-like-2026': 2, 'fiat-mobi-trekking-2026': 1 });
  assert.equal(Number(votos.people), 2);
  assert.deepEqual((await bia.json('/api/conta/votos')).body, ['fiat-mobi-like-2026']);

  const r = await bia.json('/api/gravar', { colecao: 'comments', acao: 'set', id: idBia, dados: { items: [{ id: 'nav-1', mid: 'fiat-mobi', vid: 'fiat-mobi-like-2026', text: 'Econômico!', ts: Date.now() }] } });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const linha = r.body.ids['nav-1'];
  assert.ok(linha);
  const publicos = (await cliente(app).json('/api/ler/comentarios')).body;
  assert.equal(publicos.length, 1);
  assert.equal(publicos[0].body, 'Econômico!');
  assert.equal((await cliente(app).json('/api/ler/perfis')).body[idBia], 'Bia');
  // regravar com o id da linha não duplica
  await bia.json('/api/gravar', { colecao: 'comments', acao: 'set', id: idBia, dados: { items: [{ id: linha, mid: 'fiat-mobi', text: 'Econômico!' }] } });
  assert.equal((await cliente(app).json('/api/ler/comentarios')).body.length, 1);
  // outra pessoa não apaga; o admin apaga
  assert.equal((await caio.json('/api/gravar', { colecao: 'comments', acao: 'set', id: idBia, dados: { items: [] } })).body.code, 'permission_denied');
  assert.equal((await admin.json('/api/gravar', { colecao: 'comments', acao: 'set', id: idBia, dados: { items: [{ id: 'x', mid: 'fiat-mobi', text: 'em nome dela' }] } })).body.code, 'permission_denied');
  assert.equal((await admin.json('/api/gravar', { colecao: 'comments', acao: 'set', id: idBia, dados: { items: [] } })).status, 200);
  assert.equal((await cliente(app).json('/api/ler/comentarios')).body.length, 0);

  // Salvos e avisos de preço
  assert.equal((await bia.json('/api/conta/garagem', { acao: 'add', versao: 'fiat-mobi-like-2026' })).status, 200);
  assert.deepEqual((await bia.json('/api/conta/garagem')).body.map(x => x.id), ['fiat-mobi-like-2026']);
  assert.deepEqual((await caio.json('/api/conta/garagem')).body, []);
  assert.equal((await bia.json('/api/conta/avisos')).body.enabled, true);
  await bia.json('/api/conta/avisos', { enabled: false });
  assert.equal((await bia.json('/api/conta/avisos')).body.enabled, false);
  assert.equal((await bia.json('/api/conta/garagem', { acao: 'remove', versao: 'fiat-mobi-like-2026' })).status, 200);
  assert.deepEqual((await bia.json('/api/conta/garagem')).body, []);
});

test('visitas: cada sinal vai para a fila no Blobs e entra no banco quando o painel abre', async () => {
  const app = await montar();
  const admin = await conta(app, DONO);
  const bia = await conta(app, 'bia@autokan.test');
  const v = cliente(app), sessao = randomUUID(), visitante = randomUUID();
  assert.equal((await v.req('/api/visita', { corpo: { tipo: 'ping', sessao, visitante, info: { path: '/', referrer: 'https://instagram.com/' } } })).status, 204);
  assert.equal((await v.req('/api/visita', { corpo: { tipo: 'evento', sessao, visitante, evento: { tipo: 'spin', caminho: '/', faixa: 150 } } })).status, 204);
  assert.equal((await v.req('/api/visita', { corpo: { tipo: 'evento', sessao, visitante, evento: { tipo: 'inventado' } } })).status, 400);
  assert.equal((await v.req('/api/visita', { corpo: { tipo: 'ping', sessao: 'x', visitante } })).status, 400);
  // logada: a visita fica ligada à conta
  const s2 = randomUUID();
  assert.equal((await bia.req('/api/visita', { corpo: { tipo: 'ping', sessao: s2, visitante: randomUUID(), info: { path: '/carros' } } })).status, 204);
  assert.equal([...app.L.visitas.m.keys()].filter(k => k.startsWith('fila/')).length, 3);
  assert.equal(Number((await app.um(`select count(*) n from public.site_sessions`)).n), 0, 'o banco ainda não foi aberto');

  assert.equal((await bia.json('/api/rpc/admin_overview', {})).body.code, 'permission_denied');
  const r = await admin.json('/api/rpc/admin_overview', {});
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(app.L.visitas.m.size, 0, 'fila vazia');
  assert.equal(Number((await app.um(`select count(*) n from public.site_sessions`)).n), 2);
  assert.equal((await app.um(`select user_id from public.site_sessions where id = $1`, [s2])).user_id, (await bia.eu()).id);
  assert.ok(Number((await app.um(`select count(*) n from public.site_events where type = 'spin'`)).n) === 1);
  for (const fn of ['admin_online', 'admin_online_history', 'admin_recent_events', 'admin_users', 'admin_historico_resumo', 'admin_ofertas_andamento']) {
    const x = await admin.json('/api/rpc/' + fn, {});
    assert.equal(x.status, 200, `${fn}: ${JSON.stringify(x.body)}`);
    assert.ok(Array.isArray(x.body), fn);
  }
  assert.equal((await admin.json('/api/rpc/inventada', {})).status, 404);

  // o mesmo lote de novo (ex.: a função caiu antes de apagar a fila) não conta duas vezes
  const store = blobsFalso();
  await store.set(`fila/2026-12-17T10:00:00.000Z-aaaaaaaa`, JSON.stringify({ em: '2026-12-17T10:00:00.000Z', conta: null, tipo: 'ping', sessao: randomUUID(), visitante: randomUUID(), info: {} }));
  const copia = new Map(store.m);
  await descarregar({ store, comBanco: app.comBanco });
  for (const [k, x] of copia) store.m.set(k, x);
  const d = await descarregar({ store, comBanco: app.comBanco });
  assert.equal(d.gravados, 0);
  assert.equal(Number((await app.um(`select count(*) n from public.site_sessions`)).n), 3);
});

test('imagens: envio pelo admin, endereço público e exclusão (a prévia não apaga o arquivo da produção)', async () => {
  const app = await montar();
  const admin = await conta(app, DONO);
  await catalogo(admin);
  const bia = await conta(app, 'bia@autokan.test');
  const a1 = asset();
  const q = (col, id, a) => `/api/imagem?colecao=${col}&id=${id}&asset=${a}&ai=0&at=${Date.now()}`;
  assert.equal((await bia.req(q('photos', 'fiat-mobi', a1), { cru: PNG })).status, 403);
  assert.equal((await admin.req(q('photos', 'fiat-mobi', a1), { cru: PNG, tipo: 'text/html' })).status, 415);
  const r = await admin.json(q('photos', 'fiat-mobi', a1), undefined, { cru: PNG });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const chave = `car-photos/${r.body.path}`;
  assert.ok(app.L.imagens.m.has(chave));
  assert.equal((await app.um(`select m.legacy_asset_id from public.models mo join public.media m on m.id = mo.photo_media_id where mo.id = 'fiat-mobi'`)).legacy_asset_id, a1);
  assert.equal((await cliente(app).json('/api/ler/imagens')).body[0].legacy_asset_id, a1);

  const img = await servirImagem(app.L.imagens, `/imagens/${chave}`);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  assert.match(img.headers.get('cache-control'), /immutable/);
  assert.deepEqual(Buffer.from(await img.arrayBuffer()), PNG);
  assert.equal((await servirImagem(app.L.imagens, '/imagens/car-photos/../segredo')).status, 404);
  assert.equal((await servirImagem(app.L.imagens, '/imagens/outra-pasta/x.png')).status, 404);

  // logo: a marca é achada pelo nome simplificado, como o site faz
  const a2 = asset();
  assert.equal((await admin.json(q('logos', 'fiat', a2), undefined, { cru: PNG })).status, 200);
  assert.ok((await app.um(`select logo_media_id from public.brands where id = 'fiat'`)).logo_media_id);

  // na prévia: some do banco da prévia, o arquivo continua (a produção usa)
  app.L.producao = false;
  assert.equal((await admin.json('/api/gravar', { colecao: 'assets', acao: 'apagar', id: a1 })).status, 200);
  assert.equal(Number((await app.um(`select count(*) n from public.media where legacy_asset_id = $1`, [a1])).n), 0);
  assert.ok(app.L.imagens.m.has(chave));
  // na produção: o arquivo sai também
  app.L.producao = true;
  const a3 = asset();
  const r3 = await admin.json(q('photos', 'fiat-mobi', a3), undefined, { cru: PNG });
  assert.equal((await admin.json('/api/gravar', { colecao: 'assets', acao: 'apagar', id: a3 })).status, 200);
  assert.ok(!app.L.imagens.m.has(`car-photos/${r3.body.path}`));
  assert.equal((await admin.json('/api/gravar', { colecao: 'photos', acao: 'apagar', id: 'fiat-mobi' })).status, 200);
});

test('contato e mensagens no painel', async () => {
  const app = await montar();
  const admin = await conta(app, DONO);
  const v = cliente(app);
  const msg = { nome: 'Rui', email: 'rui@autokan.test', assunto: 'Preço', mensagem: 'O preço do Mobi mudou.', pagina: '/fiat/mobi', t: 9000 };
  assert.equal((await v.json('/api/contato', msg)).status, 200);
  assert.equal((await v.json('/api/contato', { ...msg, site: 'robô' })).status, 200);
  assert.equal((await v.json('/api/contato', { ...msg, t: 300 })).status, 200);
  assert.equal(Number((await app.um(`select count(*) n from public.contact_messages`)).n), 1, 'robôs não gravam');

  assert.equal((await v.json('/api/admin/mensagens', { acao: 'contar' })).status, 401);
  assert.equal((await admin.json('/api/admin/mensagens', { acao: 'contar' })).body.count, 1);
  const lista = (await admin.json('/api/admin/mensagens', { acao: 'listar', filtro: 'abertas', max: 30 })).body;
  assert.equal(lista.count, 1);
  assert.equal(lista.data[0].name, 'Rui');
  assert.equal((await admin.json('/api/admin/mensagens', { acao: 'mudar', id: lista.data[0].id, status: 'respondida' })).status, 200);
  assert.equal((await admin.json('/api/admin/mensagens', { acao: 'listar', filtro: 'abertas' })).body.count, 0);
  assert.equal((await admin.json('/api/admin/mensagens', { acao: 'listar', filtro: 'respondida' })).body.count, 1);
  assert.equal((await admin.json('/api/admin/mensagens', { acao: 'apagar', id: lista.data[0].id })).status, 200);
  assert.equal((await admin.json('/api/admin/mensagens', { acao: 'contar' })).body.count, 0);
  assert.equal((await admin.json('/api/admin/pendencias')).status, 200);
  assert.deepEqual((await admin.json('/api/admin/radar')).body, []);
});

test('importação do Supabase: todas as tabelas com a mesma contagem, páginas em ordem, e a pessoa continua dona dos dados', async () => {
  const banco = await bancoFalso();
  const idAntiga = randomUUID();
  const versoes = Array.from({ length: 2345 }, (_, i) => ({ id: `fiat-mobi-v${String(i).padStart(4, '0')}`, brand_id: 'fiat', model_id: 'fiat-mobi', brand: 'Fiat', model: 'Mobi', version: `V${i}`, raw: {} }));
  const fixo = {
    admin_emails: [{ email: DONO, created_at: '2026-01-01T00:00:00Z' }],
    profiles: [{ id: idAntiga, display_name: 'Antiga', role: 'user' }],
    brands: [{ id: 'fiat', name: 'Fiat', raw: {} }],
    models: [{ id: 'fiat-mobi', brand_id: 'fiat', name: 'Mobi', raw: {} }],
    versions: versoes.slice().reverse(),
    votes: [{ user_id: idAntiga, version_id: 'fiat-mobi-v0007' }],
    contact_messages: [{ id: 7, name: 'Rui', email: 'rui@autokan.test', message: 'Quero saber do preço do Mobi.', status: 'nova', created_at: '2026-10-01T00:00:00Z' }]
  };
  const pedidos = [];
  const buscar = async (url, init = {}) => {
    const u = new URL(url);
    assert.equal(init.headers.apikey, 'sb_secret_teste');
    if (u.pathname === '/auth/v1/admin/users') return Response.json({ users: u.searchParams.get('page') === '1' ? [{ id: idAntiga, email: 'antiga@autokan.test', email_confirmed_at: '2026-01-01T00:00:00Z', user_metadata: { full_name: 'Antiga' }, app_metadata: { provider: 'email' }, created_at: '2026-01-01T00:00:00Z' }] : [] });
    const t = u.pathname.replace('/rest/v1/', '');
    const ordem = u.searchParams.get('order');
    assert.ok(ordem, `${t} sem ordem`);
    pedidos.push(t);
    const [de, ate] = init.headers.Range.split('-').map(Number);
    const col = ordem.split(',')[0].replace('.asc', '');
    const linhas = (fixo[t] || []).slice().sort((a, b) => String(a[col]).localeCompare(String(b[col])));
    return Response.json(linhas.slice(de, ate + 1));
  };
  process.env.SUPABASE_URL = 'https://sb.test';
  process.env.SUPABASE_SECRET_KEY = 'sb_secret_teste';
  try {
    const app = await montar({ banco, dono: false });
    // alguém mandou uma mensagem entre a publicação e a importação
    await app.um(`insert into public.contact_messages (name, email, message) values ('Eva', 'eva@autokan.test', 'Mensagem antes da importação.')`);
    const r = await importarTabelas({ tx: app.comBanco, buscar });
    assert.deepEqual(r.apagados_antes, { contact_messages: 1 });
    for (const t of TABELAS) assert.equal(r[t][0], r[t][1], `${t}: ${r[t]}`);
    assert.deepEqual(r.versions, [2345, 2345]);
    assert.deepEqual(r['auth.users'], [1, 1]);
    assert.equal(pedidos.filter(t => t === 'versions').length, 3, 'leu em páginas de 1000');
    assert.equal(Number((await app.um(`select count(distinct id) n from public.versions`)).n), 2345);
    await assert.rejects(importarTabelas({ tx: app.comBanco, buscar }), /já tem catálogo/);

    // o número das mensagens continua depois do maior que veio
    assert.equal(Number((await app.um(`insert into public.contact_messages (name, email, message) values ('Ana', 'ana@autokan.test', 'Quero saber do preço do Mobi.') returning id`)).id), 8);

    // a pessoa entra pelo Google com o e-mail de sempre e encontra a curtida dela
    const c = cliente(app);
    const t = app.idp.google('antiga@autokan.test', 'Antiga');
    assert.equal((await c.json('/api/conta/google', { access_token: t.access_token, refresh_token: t.refresh_token })).body.user.id, idAntiga);
    assert.deepEqual((await c.json('/api/conta/votos')).body, ['fiat-mobi-v0007']);
    // o dono entra com conta nova (cadastro no Netlify) e continua admin
    const dono = await conta(app, DONO);
    assert.equal((await dono.eu()).isAdmin, true);

    // fotos: copia o que falta e pula o que já está no Blobs
    await app.um(`insert into public.media (kind, owner_id, bucket, storage_path, mime_type, is_current) values ('model_photo', 'fiat-mobi', 'car-photos', 'fiat-mobi-1.png', 'image/png', true), ('brand_logo', 'fiat', 'brand-logos', 'fiat.svg', 'image/svg+xml', true)`);
    const store = blobsFalso();
    await store.set('brand-logos/fiat.svg', '<svg/>', { metadata: { tipo: 'image/svg+xml' } });
    const arquivos = await importarArquivos({ tx: app.comBanco, store, buscar: async url => (url.includes('/storage/v1/object/public/car-photos/fiat-mobi-1.png') ? new Response(PNG, { headers: { 'content-type': 'image/png' } }) : new Response('', { status: 404 })) });
    assert.deepEqual(arquivos, { arquivos: 2, copiados: 1, ja_existiam: 1, falhas: 0, faltam: 0 });
    assert.equal((await store.getMetadata('car-photos/fiat-mobi-1.png')).metadata.tipo, 'image/png');
  } finally {
    delete process.env.SUPABASE_URL;
    delete process.env.SUPABASE_SECRET_KEY;
  }
});
