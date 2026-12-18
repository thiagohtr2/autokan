/* =====================================================================
   API do Autokan (/api/*), no lugar do acesso direto ao Supabase.
     ler/<nome>          leituras públicas (cópias no Blobs, guardadas pelo cache da Netlify)
     doc/<coleção>/<id>  um documento (versão, fonte, modelo, marca, configuração, catálogo de uma marca)
     eu                  quem está logado (só quem tem o cookie ak_logado pergunta)
     conta/*             entrar, cadastrar, Google, links do e-mail, senha, Termos, sair, salvos, avisos de preço
     gravar              curtidas e comentários (conta); catálogo, radar, imagens, configurações (admin)
     imagem              envio de foto ou logo (admin)
     rpc/<função>        funções do painel (admin)
     admin/*             listas e mensagens do painel (admin)
     visita              sinal do contador de visitas (vai para a fila no Blobs)
     contato             formulário de contato
     importar            cópia do Supabase (temporária)
   ===================================================================== */
import { randomUUID } from 'node:crypto';
import { HttpError, fail, UUID } from './ops.mjs';
import { contaDe, esquecerConta } from './contas.mjs';
import { PUBLICAS, DO_ADMIN, linhas } from './leituras.mjs';
import { criarInstantaneos } from './instantaneos.mjs';
import { ESCRITAS } from './gravacoes.mjs';
import { guardarSinal, descarregar } from './visitas.mjs';
import { salvarImagem, apagarImagem } from './imagens.mjs';
import { receberContato } from './contato.mjs';
import { enviarExemplo } from './avisos.mjs';
import { doToken } from './identidade.mjs';

const JSON_MAX = 5 * 1024 * 1024;
const semCache = { 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' };
const responder = (dados, status = 200, headers = semCache) => Response.json(dados, { status, headers });
// leitura pública: o navegador sempre confere; o cache da Netlify guarda até a etiqueta ser limpa
const publico = tag => ({ 'Cache-Control': 'public, max-age=0, must-revalidate', 'Netlify-CDN-Cache-Control': 'public, durable, s-maxage=86400, stale-while-revalidate=604800',
  'Netlify-Cache-Tag': tag, 'X-Content-Type-Options': 'nosniff' });
const esperar = ms => new Promise(r => setTimeout(r, ms));

async function corpoJSON(req) {
  if (!String(req.headers.get('content-type') || '').startsWith('application/json')) fail(415, 'Envie JSON.');
  const bruto = await req.text();
  if (Buffer.byteLength(bruto) > JSON_MAX) fail(413, 'Dados grandes demais.');
  try { const v = JSON.parse(bruto || '{}'); if (!v || typeof v !== 'object' || Array.isArray(v)) throw 0; return v; } catch { fail(400, 'JSON inválido.'); }
}
const texto = (v, max) => (typeof v === 'string' && v.length <= max ? v : fail(400, 'Dados inválidos.'));
const emailValido = v => /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(v);

export function erroResposta(e) {
  if (e instanceof HttpError) return responder({ message: e.message, code: e.codigo }, e.status);
  if (e.code === 'P0001' && /acesso negado/.test(e.message)) return responder({ message: 'Sem permissão.', code: 'permission_denied' }, 403);
  // P0001 = raise exception das funções do banco (mensagem já em português)
  if (e.code === 'P0001') return responder({ message: e.message }, 400);
  if (e.code === '23505') return responder({ message: 'Este registro já existe.', code: e.code }, 409);
  if (e.code === '23503') return responder({ message: 'Há registros ligados a este item.', code: e.code }, 409);
  if (['22P02', '22007', '22008', '22003', '23502', '23514', '42703'].includes(e.code)) {
    console.error('api dados', { code: e.code, table: e.table, column: e.column, constraint: e.constraint });
    return responder({ message: 'Dados inválidos.', code: e.code }, 400);
  }
  if (e.code === 'DB_NOT_CONFIGURED') return responder({ message: 'O banco do Netlify ainda não foi ativado para este site.' }, 503);
  console.error('api', { code: typeof e.code === 'string' ? e.code : 'INESPERADO', type: e.name || 'Error', msg: e.message });
  return responder({ message: 'O serviço está indisponível. Tente novamente em alguns instantes.' }, 503);
}

/* o que o site recebe sobre a conta (o mesmo que o supabase-adapter.js montava) */
function paraSite(u, conta) {
  const m = u.userMetadata || {};
  return { id: conta.uid, email: u.email, isAdmin: conta.admin, name: m.full_name || m.name || conta.nome || '',
    avatar: typeof m.avatar_url === 'string' && /^https:\/\//.test(m.avatar_url) ? m.avatar_url : '',
    createdAt: conta.criadoEm, termos: m.termos_versao || null };
}

/* funções do painel: forma da resposta, nível e se a fila de visitas entra antes (para os números estarem em dia) */
const RPC = {
  is_admin: { forma: 'valor', nivel: 'conta' },
  admin_overview: { forma: 'valor', visitas: true },
  admin_online: { forma: 'linhas', visitas: true },
  admin_online_history: { forma: 'linhas', visitas: true },
  admin_events: { forma: 'linhas', visitas: true },
  admin_recent_events: { forma: 'linhas', visitas: true },
  admin_users: { forma: 'linhas', visitas: true },
  admin_historico: { forma: 'linhas' },
  admin_historico_resumo: { forma: 'linhas' },
  admin_ofertas_andamento: { forma: 'linhas' },
  resolve_catalog_issue: { forma: 'linha', grava: true }
};

/* deps (injetáveis para os testes):
     identidade(req, context) → login (server/identidade.mjs)     pool() → pg.Pool
     lojas(context) → { dados, visitas, imagens } (Netlify Blobs)  purgar(tags) → limpa o cache da Netlify
     importar → { tabelas, arquivos } (server/importar.mjs)        esperarMs: pausa antes de refazer as cópias */
export function criarAPI({ identidade, pool, lojas, purgar = async () => {}, fetch: buscar = fetch, esperarMs = 2500 }) {
  async function tx(uid, fn) {
    const c = await pool().connect();
    try {
      await c.query('begin');
      if (uid) await c.query(`select set_config('app.user_id', $1, true)`, [uid]);
      const r = await fn(c);
      await c.query('commit');
      return r;
    } catch (e) { await c.query('rollback').catch(() => {}); throw e; }
    finally { c.release(); }
  }
  const comBanco = fn => tx(null, fn);

  const instantaneos = new Map();   // um gerenciador de cópias por loja (produção ou cada prévia)
  const copias = (context, L) => {
    const k = context?.deploy?.id || 'local';
    if (!instantaneos.has(k)) instantaneos.set(k, criarInstantaneos({ store: L.dados, comBanco, purgar }));
    return instantaneos.get(k);
  };

  let ultimaDescarga = null;          // a fila de visitas entra no banco no máximo a cada 10 s
  function descarregarVisitas(L) {
    if (ultimaDescarga && Date.now() - ultimaDescarga.em < 10_000) return ultimaDescarga.p;
    const p = descarregar({ store: L.visitas, comBanco }).catch(e => { console.error('visitas', String(e)); });
    ultimaDescarga = { em: Date.now(), p };
    return p;
  }

  /* depois de uma gravação do admin: as cópias públicas são refeitas uma vez só, quando as gravações param
     (o radar grava várias coisas seguidas), e a próxima rodada de avisos de preço olha a fila */
  function depoisDoAdmin(context, L) {
    const id = randomUUID();
    const p = (async () => {
      await L.dados.set('sujo', id);
      await L.dados.set('avisos-pendentes', new Date().toISOString());
      await esperar(esperarMs);
      if ((await L.dados.get('sujo')) !== id) return;
      await copias(context, L).refazer();
    })().catch(e => console.error('copias', String(e)));
    if (context.waitUntil) context.waitUntil(p); else return p;
  }
  function depoisDaConta(context, L, nomes) {
    const p = copias(context, L).refazer(nomes).catch(e => console.error('copias', String(e)));
    if (context.waitUntil) context.waitUntil(p); else return p;
  }

  return async function handler(req, context = {}) {
    try {
      const url = new URL(req.url), caminho = url.pathname.replace(/^\/api\/?/, '');
      if (!['GET', 'POST'].includes(req.method)) fail(405, 'Método indisponível.');
      // só aceita escrita vinda das páginas do próprio site
      if (req.method === 'POST' && req.headers.get('origin') !== url.origin) fail(403, 'Sessão expirada. Recarregue a página e tente de novo.');
      const L = lojas(context);
      const identity = identidade(req, context);
      const temSessao = () => !!(context.cookies?.get('nf_jwt') || context.cookies?.get('nf_refresh'));

      let sessaoP = null;   // { u, conta } ou null
      const sessao = () => sessaoP || (sessaoP = (async () => {
        if (!temSessao()) return null;
        const u = await identity.sessao();
        if (!u) return null;
        const conta = await comBanco(c => contaDe(c, u));
        return conta ? { u, conta } : null;
      })());
      const exigirConta = async () => (await sessao()) || fail(401, 'Entre na sua conta.', 'not_signed_in');
      const exigirAdmin = async () => { const s = await exigirConta(); if (!s.conta.admin) fail(403, 'Sem permissão.', 'permission_denied'); return s; };
      const entrou = async u => { esquecerConta(u.id); const conta = await comBanco(c => contaDe(c, u, { entrou: true })); if (!conta) fail(403, 'Confirme seu e-mail antes de entrar.', 'email_not_confirmed'); return responder({ user: paraSite(u, conta) }); };

      // ---------- leituras públicas
      if (req.method === 'GET' && caminho.startsWith('ler/')) {
        const nome = caminho.slice(4);
        if (!PUBLICAS[nome] || nome === 'paginas') fail(404, 'Leitura indisponível.');
        if (url.searchParams.has('fresco')) {
          // o admin vê na hora o que acabou de gravar (direto do banco, sem cache)
          const s = await sessao();
          if (s && s.conta.admin) return responder(await comBanco(c => PUBLICAS[nome].ler(c)));
          return responder(await copias(context, L).obter(nome));
        }
        return responder(await copias(context, L).obter(nome), 200, publico(PUBLICAS[nome].tag));
      }
      if (req.method === 'GET' && caminho.startsWith('doc/')) {
        const [, col, ...resto] = caminho.split('/');
        const id = decodeURIComponent(resto.join('/'));
        texto(id, 300);
        const fresco = url.searchParams.has('fresco') && (await sessao())?.conta.admin;
        const r = await lerDoc(col, id, fresco ? null : copias(context, L), (sql, params, varias) => comBanco(async c => { const x = await linhas(c, sql, params); return varias ? x : x[0] || null; }));
        return responder(r.dados, 200, fresco ? semCache : publico(r.tag));
      }

      // ---------- conta
      if (req.method === 'GET' && caminho === 'eu') {
        const s = await sessao();
        return responder({ user: s ? paraSite(s.u, s.conta) : null });
      }
      if (caminho.startsWith('conta/')) {
        const acao = caminho.slice(6);
        if (req.method === 'GET') {
          const { conta } = await exigirConta();
          if (acao === 'votos') return responder((await comBanco(c => c.query(`select version_id from public.votes where user_id = $1`, [conta.uid]))).rows.map(r => r.version_id));
          if (acao === 'garagem') return responder((await comBanco(c => c.query(`select version_id as id, created_at as at from public.garage where user_id = $1 order by created_at desc`, [conta.uid]))).rows);
          if (acao === 'avisos') {
            const r = (await comBanco(c => c.query(`select enabled from public.price_alert_prefs where user_id = $1`, [conta.uid]))).rows[0];
            return responder({ enabled: r ? !!r.enabled : true });
          }
          fail(404, 'Operação indisponível.');
        }
        const b = await corpoJSON(req);
        if (acao === 'entrar') {
          const email = texto(b.email, 200).trim().toLowerCase();
          if (!emailValido(email)) fail(400, 'Confira o e-mail digitado.', 'email_address_invalid');
          return entrou(await identity.login(email, texto(b.senha, 200)));
        }
        if (acao === 'cadastrar') {
          const email = texto(b.email, 200).trim().toLowerCase(), senha = texto(b.senha, 200);
          if (!emailValido(email)) fail(400, 'Confira o e-mail digitado.', 'email_address_invalid');
          if (senha.length < 8) fail(400, 'A senha precisa ter pelo menos 8 caracteres.', 'weak_password');
          const nome = typeof b.nome === 'string' ? b.nome.trim().slice(0, 60) : '';
          const termos = typeof b.termos === 'string' && b.termos.length <= 40 ? { termos_versao: b.termos, termos_aceitos_em: new Date().toISOString() } : {};
          const r = await identity.cadastro(email, senha, { full_name: nome || email.split('@')[0].slice(0, 60), ...termos });
          if (!r.logado) return responder({ needsConfirmation: true });
          const resp = await entrou(r.user);
          return responder({ needsConfirmation: false, ...(await resp.json()) });
        }
        if (acao === 'google') return entrou(await identity.entrarComTokens(texto(b.access_token, 4000), typeof b.refresh_token === 'string' ? b.refresh_token.slice(0, 400) : ''));
        if (acao === 'token') {
          const tipo = b.tipo === 'recuperacao' ? 'recuperacao' : 'confirmacao';
          const senha = tipo === 'recuperacao' ? texto(b.senha, 200) : undefined;
          if (tipo === 'recuperacao' && senha.length < 8) fail(400, 'A senha precisa ter pelo menos 8 caracteres.', 'weak_password');
          return entrou(await identity.token(tipo, texto(b.token, 400), senha));
        }
        if (acao === 'recuperar') {
          const email = texto(b.email, 200).trim().toLowerCase();
          if (!emailValido(email)) fail(400, 'Confira o e-mail digitado.', 'email_address_invalid');
          await identity.recuperar(email);
          return responder({ ok: true });
        }
        if (acao === 'sair') { await identity.sair(); return responder({ ok: true }); }
        if (acao === 'termos') {
          await exigirConta();
          const versao = texto(b.versao, 40);
          const u = await identity.atualizarDados({ termos_versao: versao, termos_aceitos_em: new Date().toISOString() });
          esquecerConta(u.id);
          await comBanco(c => contaDe(c, u));
          return responder({ ok: true });
        }
        const { conta } = await exigirConta();
        if (acao === 'garagem') {
          const v = texto(b.versao, 200);
          if (b.acao === 'add') await comBanco(c => c.query(`insert into public.garage (user_id, version_id) values ($1, $2) on conflict do nothing`, [conta.uid, v]));
          else if (b.acao === 'remove') await comBanco(c => c.query(`delete from public.garage where user_id = $1 and version_id = $2`, [conta.uid, v]));
          else fail(400, 'Dados inválidos.');
          return responder({ ok: true });
        }
        if (acao === 'avisos') {
          await comBanco(c => c.query(`insert into public.price_alert_prefs (user_id, enabled, updated_at) values ($1, $2, now())
            on conflict (user_id) do update set enabled = excluded.enabled, updated_at = excluded.updated_at`, [conta.uid, !!b.enabled]));
          return responder({ ok: true });
        }
        fail(404, 'Operação indisponível.');
      }

      // ---------- contador de visitas e contato (sem login)
      if (req.method === 'POST' && caminho === 'visita') {
        // a conta (se houver) vai junto, para o banco ligar a visita a ela; o token é conferido só pela validade
        const t = doToken(context.cookies?.get('nf_jwt') || '');
        const conta = t && t.sub && t.exp * 1000 > Date.now() ? String(t.sub) : null;
        await guardarSinal(L.visitas, await corpoJSON(req), conta);
        return new Response(null, { status: 204, headers: semCache });
      }
      if (req.method === 'POST' && caminho === 'contato') {
        const b = await corpoJSON(req);
        const s = temSessao() ? await sessao().catch(() => null) : null;
        const [status, dados] = await receberContato({ comBanco, corpo: b, ip: context.ip || '', uid: s?.conta.uid, buscar });
        return responder(dados, status);
      }

      // ---------- gravações
      if (req.method === 'POST' && caminho === 'gravar') {
        const b = await corpoJSON(req);
        const col = texto(b.colecao, 40), acao = ['set', 'update', 'apagar'].includes(b.acao) ? b.acao : fail(400, 'Dados inválidos.');
        if (col === 'assets' && acao === 'apagar') {
          await exigirAdmin();
          await apagarImagem({ store: L.imagens, comBanco, asset: b.id, manterArquivo: L.producao === false });
          await depoisDoAdmin(context, L);
          return responder({ ok: true });
        }
        const w = Object.hasOwn(ESCRITAS, col) ? ESCRITAS[col] : null;
        if (!w || !w[acao]) fail(400, `Coleção sem gravação: ${col}`);
        const s = w.nivel === 'admin' ? await exigirAdmin() : await exigirConta();
        const r = await tx(s.conta.uid, c => w[acao](c, { uid: s.conta.uid, admin: s.conta.admin, id: b.id, dados: b.dados }));
        if (w.nivel === 'admin') await depoisDoAdmin(context, L);
        else await depoisDaConta(context, L, w.refazer);
        return responder(r || { ok: true });
      }
      if (req.method === 'POST' && caminho === 'imagem') {
        await exigirAdmin();
        const tipo = String(req.headers.get('content-type') || '').split(';')[0].trim();
        const bytes = new Uint8Array(await req.arrayBuffer());
        const p = url.searchParams;
        const r = await salvarImagem({ store: L.imagens, comBanco, colecao: p.get('colecao'), docId: p.get('id'), asset: p.get('asset'), ai: p.get('ai') === '1', em: p.get('at'), tipo, bytes });
        await depoisDoAdmin(context, L);
        return responder({ ok: true, ...r });
      }

      // ---------- painel (admin)
      if (req.method === 'POST' && caminho.startsWith('rpc/')) {
        const fn = caminho.slice(4), cfg = Object.hasOwn(RPC, fn) ? RPC[fn] : null;
        if (!cfg) fail(404, 'Função indisponível.');
        const b = await corpoJSON(req);
        if (fn === 'is_admin') { const s = await sessao(); return responder(!!(s && s.conta.admin)); }
        const s = await exigirAdmin();
        if (cfg.visitas) await descarregarVisitas(L);
        const nomes = Object.keys(b).filter(k => /^p_[a-z_]{1,30}$/.test(k));
        const args = nomes.map((k, i) => `${k} => $${i + 1}`).join(', ');
        const params = nomes.map(k => (b[k] !== null && typeof b[k] === 'object' ? JSON.stringify(b[k]) : b[k]));
        const r = await tx(s.conta.uid, async c => {
          if (cfg.forma === 'valor') return (await c.query(`select to_json(public.${fn}(${args})) as j`, params)).rows[0].j;
          if (cfg.forma === 'linha') return (await c.query(`select to_json(t) as j from public.${fn}(${args}) t`, params)).rows[0]?.j ?? null;
          return linhas(c, `select * from public.${fn}(${args})`, params);
        });
        if (cfg.grava) await depoisDoAdmin(context, L);
        return responder(r);
      }
      if (caminho.startsWith('admin/')) {
        const s = await exigirAdmin();
        const nome = caminho.slice(6);
        if (req.method === 'GET' && Object.hasOwn(DO_ADMIN, nome)) return responder(await comBanco(c => DO_ADMIN[nome](c)));
        if (req.method === 'GET' && nome === 'pendencias') {
          return responder(await comBanco(c => linhas(c, `select i.id, i.kind, i.field, i.version_id, i.current_value, i.proposed_value, i.detail, i.source_url, i.status, i.applied_value, i.resolved_at,
            case when v.id is null then null else json_build_object('brand', v.brand, 'model', v.model, 'version', v.version, 'brand_id', v.brand_id, 'model_id', v.model_id, 'catalog_row', v.catalog_row) end as versions
            from public.catalog_issues i left join public.versions v on v.id = i.version_id order by i.id`)));
        }
        if (req.method === 'POST' && nome === 'mensagens') {
          const b = await corpoJSON(req);
          return responder(await tx(s.conta.uid, c => mensagens(c, b)));
        }
        if (req.method === 'POST' && nome === 'avisos-exemplo') {
          const [status, dados] = await comBanco(c => enviarExemplo({ c, uid: s.conta.uid, email: s.u.email, nome: (s.u.userMetadata || {}).full_name, buscar }));
          return responder(dados, status);
        }
        fail(404, 'Operação indisponível.');
      }

      // ---------- cópia do Supabase (temporária): o andamento fica no Blobs, só com contagens
      if (req.method === 'GET' && caminho === 'importar') {
        if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SECRET_KEY) fail(404, 'Operação indisponível.');
        const st = (await L.dados.get('importacao', { type: 'json' }).catch(() => null)) || {};
        if (url.searchParams.has('json')) return responder(st);
        return new Response(PAGINA_IMPORTAR, { headers: { 'Content-Type': 'text/html; charset=utf-8', 'X-Robots-Tag': 'noindex', ...semCache } });
      }

      fail(404, 'Operação indisponível.');
    } catch (e) { return erroResposta(e); }
  };
}

/* ---------- documentos: da cópia pública (visitante) ou do banco (admin logo depois de gravar).
   consulta(sql, params) devolve a primeira linha (ou todas, com varias = true). */
async function lerDoc(col, id, copias, consulta) {
  const um = (nome, sql) => (copias ? copias.obter(nome).then(m => m[id]) : consulta(sql, [id]));
  if (col === 'versions') {
    const x = await um('versoes', `select raw, specs from public.versions where id = $1`);
    return { tag: 'catalogo', dados: x ? { ...(x.raw || {}), specs: x.specs || {} } : null };
  }
  if (col === 'sources') {
    const x = await um('fontes', `select raw, name, url, consulted_at from public.sources where id = $1`);
    return { tag: 'catalogo', dados: x ? { ...(x.raw || {}), name: x.name ?? x.raw?.name, url: x.url ?? x.raw?.url, consulted_at: x.consulted_at ?? x.raw?.consulted_at } : null };
  }
  if (col === 'models') {
    const x = await um('modelos', `select raw from public.models where id = $1`);
    return { tag: 'catalogo', dados: x ? x.raw : null };
  }
  if (col === 'brands') {
    const x = copias ? (await copias.obter('marcas')).find(b => b.id === id) : await consulta(`select raw from public.brands where id = $1`, [id]);
    return { tag: 'catalogo', dados: x ? x.raw : null };
  }
  if (col === 'meta') {
    const v = copias ? (await copias.obter('meta'))[id] : (await consulta(`select value from public.site_meta where key = $1`, [id]))?.value;
    return { tag: 'meta', dados: v == null ? null : id === 'brand_sites' ? { sites: v } : v };
  }
  if (col === 'catalog') {
    const todas = copias ? await copias.obter('catalogo') : await consulta(`select brand_id, brand, catalog_row from public.versions where catalog_row is not null and brand_id = $1 order by id`, [id], true);
    const rs = todas.filter(r => r.brand_id === id);
    return { tag: 'catalogo', dados: rs.length ? { brand: rs[0].brand, brand_id: id, rows: rs.map(r => r.catalog_row) } : null };
  }
  fail(400, `Coleção sem leitura de documento: ${col}`);
}

/* ---------- mensagens do contato (painel) */
async function mensagens(c, b) {
  const ST = ['nova', 'lida', 'respondida', 'arquivada'];
  if (b.acao === 'contar') return { count: Number((await c.query(`select count(*) n from public.contact_messages where status = 'nova'`)).rows[0].n) };
  if (b.acao === 'listar') {
    const max = Math.min(Math.max(Number(b.max) || 30, 1), 1000);
    const filtro = b.filtro === 'abertas' ? `where status in ('nova', 'lida')` : ST.includes(b.filtro) ? `where status = $2` : '';
    const params = ST.includes(b.filtro) ? [max, b.filtro] : [max];
    const data = await linhas(c, `select id, created_at, name, email, subject, message, page, user_id, status, emailed_at from public.contact_messages ${filtro} order by created_at desc limit $1`, params);
    const count = Number((await c.query(`select count(*) n from public.contact_messages ${filtro.replace('$2', '$1')}`, params.slice(1))).rows[0].n);
    return { data, count };
  }
  const id = Number(b.id);
  if (!Number.isInteger(id)) fail(400, 'Dados inválidos.');
  if (b.acao === 'mudar') { if (!ST.includes(b.status)) fail(400, 'Dados inválidos.'); await c.query(`update public.contact_messages set status = $2 where id = $1`, [id, b.status]); return { ok: true }; }
  if (b.acao === 'apagar') { await c.query(`delete from public.contact_messages where id = $1`, [id]); return { ok: true }; }
  fail(400, 'Dados inválidos.');
}

/* ---------- página temporária da cópia do Supabase (sai com a rota): botões e contagens, nunca dados */
const PAGINA_IMPORTAR = `<!doctype html><html lang="pt-BR"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Cópia do Supabase</title>
<style>body{font:15px/1.5 system-ui,sans-serif;margin:0;padding:16px;color:#0c111c;max-width:760px}h1{font-size:20px}button{font:600 15px system-ui;padding:10px 16px;border-radius:10px;border:0;background:#1d6bff;color:#fff;margin:0 8px 8px 0}button:disabled{opacity:.5}
table{border-collapse:collapse;width:100%;margin-top:12px}td,th{padding:4px 8px;border-bottom:1px solid #e7eaf0;text-align:right}td:first-child,th:first-child{text-align:left}.ok{color:#127a3a}.x{color:#c0262d;font-weight:700}#st{white-space:pre-wrap}</style></head>
<body><h1>Cópia do Supabase para o Netlify</h1>
<p>1. Copiar tabelas (uma vez só: recusa se o banco já tiver catálogo). 2. Copiar fotos (pode repetir: pula o que já foi). Aqui aparecem só contagens.</p>
<button id="bt" type="button">Copiar tabelas</button><button id="bf" type="button">Copiar fotos</button>
<p id="st">Lendo…</p><table id="tb" hidden><thead><tr><th>Tabela</th><th>Supabase</th><th>Netlify</th><th></th></tr></thead><tbody></tbody></table>
<script>
const $=id=>document.getElementById(id);let tempo=null;
async function ver(){
  const s=await fetch("/api/importar?json",{cache:"no-store"}).then(r=>r.json()).catch(()=>({}));
  const t=s.tabelas||{},f=s.arquivos||{},rodando=t.andamento==="rodando"||f.andamento==="rodando";
  $("bt").disabled=$("bf").disabled=rodando;
  const linha=(n,x)=>n+": "+(!x.andamento?"ainda não":x.andamento==="erro"?"erro ("+x.erro+")":x.andamento);
  let txt=linha("Tabelas",t)+"\\n"+linha("Fotos",f);
  if(f.resultado)txt+="\\nFotos: "+JSON.stringify(f.resultado);
  if(t.resultado&&t.resultado.apagados_antes&&Object.keys(t.resultado.apagados_antes).length)txt+="\\nApagadas antes (entraram antes da cópia): "+JSON.stringify(t.resultado.apagados_antes);
  if(s.em)txt+="\\nAtualizado: "+new Date(s.em).toLocaleString("pt-BR");
  $("st").textContent=txt;
  const r=t.resultado||{},nomes=Object.keys(r).filter(k=>Array.isArray(r[k]));
  $("tb").hidden=!nomes.length;
  let dif=0;
  $("tb").tBodies[0].innerHTML=nomes.map(k=>{const ok=r[k][0]===r[k][1];if(!ok)dif++;return "<tr><td>"+k+"</td><td>"+r[k][0]+"</td><td>"+r[k][1]+"</td><td class="+(ok?"ok>igual":"x>diferente")+"</td></tr>"}).join("");
  if(nomes.length)$("st").textContent+="\\n"+(dif?dif+" tabela(s) com contagem diferente":"Todas as "+nomes.length+" contagens iguais");
  clearTimeout(tempo);if(rodando)tempo=setTimeout(ver,4000);
}
async function rodar(etapa){
  $("bt").disabled=$("bf").disabled=true;$("st").textContent="Começando…";
  await fetch("/.netlify/functions/importar-background?etapa="+etapa,{method:"POST"}).catch(()=>{});
  setTimeout(ver,3000);
}
// confirmação no próprio botão (o segundo clique copia), sem janela do navegador
$("bt").onclick=()=>{if($("bt").dataset.ok){rodar("tabelas");return}$("bt").dataset.ok="1";$("bt").textContent="Confirmar: copiar tabelas"};
$("bf").onclick=()=>rodar("arquivos");
ver();
</script></body></html>`;
