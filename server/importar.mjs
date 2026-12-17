/* =====================================================================
   Cópia dos dados do Supabase para o Netlify (TEMPORÁRIA: sai depois da troca).
   Só funciona enquanto as variáveis SUPABASE_URL e SUPABASE_SECRET_KEY
   existirem no Netlify (escopo Functions). Os dados vão de servidor para
   servidor e o resultado guardado traz só contagens, nunca dados.
     tabelas   contas e todas as tabelas (só com o banco do Netlify ainda sem catálogo)
     arquivos  fotos e logos do Storage para o Netlify Blobs (pode repetir: pula o que já foi)
   Roda na função de fundo netlify/functions/importar-background.mjs (até 15 minutos).
   ===================================================================== */
import { fail } from './ops.mjs';

/* ordem que respeita as chaves estrangeiras (media antes de marcas e modelos, que apontam para a foto e o logo) */
export const TABELAS = [
  'admin_emails', 'import_jobs', 'import_tokens', 'legacy_records', 'site_meta', 'site_online_log', 'radar_runs', 'sources', 'media',
  'profiles', 'brands', 'models', 'versions',
  'alerts', 'news', 'auto_changes', 'change_log', 'radar_items', 'lancamentos', 'version_prices', 'version_sources', 'version_specs',
  'version_fipe', 'spec_change_log', 'price_changes', 'price_alert_queue', 'price_alert_prefs', 'price_alert_sent', 'catalog_issues',
  'comments', 'contact_messages', 'garage', 'votes', 'legacy_votes', 'site_sessions', 'site_events'
];
const PAGINA = 1000, LOTE = 2000;

function supabase(buscar) {
  const base = String(process.env.SUPABASE_URL || '').replace(/\/$/, ''), chave = process.env.SUPABASE_SECRET_KEY || '';
  if (!base || !chave) fail(404, 'Operação indisponível.');
  // chave nova (sb_secret_...) vai só no apikey; a antiga (service_role, JWT) também no Authorization
  const cab = { apikey: chave, ...(chave.startsWith('eyJ') ? { Authorization: `Bearer ${chave}` } : {}) };
  const json = async (caminho, extra = {}) => {
    const r = await buscar(base + caminho, { headers: { ...cab, ...extra } });
    if (!r.ok) throw new Error(`Supabase ${caminho.split('?')[0]}: ${r.status}`);
    return r.json();
  };
  return { base, cab, json };
}

async function lerTabela(sb, t, ordem) {
  const linhas = [];
  for (let de = 0; ; de += PAGINA) {
    // ordem estável entre as páginas (sem ela, uma linha pode vir duas vezes e outra nenhuma): pela chave primária
    const pagina = await sb.json(`/rest/v1/${t}?select=*&order=${ordem.map(k => `${k}.asc`).join(',')}`, { Range: `${de}-${de + PAGINA - 1}`, 'Range-Unit': 'items', Prefer: 'count=none' });
    linhas.push(...pagina);
    if (pagina.length < PAGINA) return linhas;
  }
}

/** tx(fn) roda fn(cliente) numa transação. Devolve { tabela: [linhas no Supabase, linhas no Netlify] }. */
export async function importarTabelas({ tx, buscar = fetch }) {
  const sb = supabase(buscar);
  const usuarios = [];
  for (let p = 1; ; p++) {
    const r = (await sb.json(`/auth/v1/admin/users?page=${p}&per_page=1000`)).users || [];
    usuarios.push(...r);
    if (r.length < 1000) break;
  }
  // chave primária de cada tabela (o esquema é o mesmo nos dois bancos)
  const chaves = Object.fromEntries((await tx(c => c.query(`select c.relname as t, array_agg(a.attname::text order by array_position(i.indkey::int[], a.attnum::int)) as cols
    from pg_index i join pg_class c on c.oid = i.indrelid join pg_namespace n on n.oid = c.relnamespace
    join pg_attribute a on a.attrelid = c.oid and a.attnum = any(i.indkey)
    where i.indisprimary and n.nspname = 'public' group by c.relname`))).rows.map(r => [r.t, r.cols]));
  const dados = {};
  for (const t of TABELAS) {
    if (!chaves[t]) throw new Error(`tabela sem chave primária: ${t}`);
    dados[t] = await lerTabela(sb, t, chaves[t]);
  }

  return tx(async c => {
    const n = Number((await c.query(`select (select count(*) from public.versions) + (select count(*) from public.brands) as n`)).rows[0].n);
    if (n > 0) fail(409, 'O banco do Netlify já tem catálogo; a importação só roda com ele vazio.');
    // o que entrou entre a publicação e a importação (visitas, uma mensagem de contato) sai, para não colidir
    // com os números que vêm do Supabase; o resultado diz quantas linhas eram
    const apagados = {};
    for (const t of [...TABELAS].reverse()) {
      const r = await c.query(`delete from public.${t}`);
      const n = r.rowCount ?? r.affectedRows ?? 0;
      if (n && t !== 'profiles') apagados[t] = n;
    }
    // contas criadas por um login antes da importação: dão lugar às do Supabase (a ligação com o Identity continua)
    const antes = new Map((await c.query(`select lower(email) email, identity_id from auth.users`)).rows.map(r => [r.email, r.identity_id]));
    await c.query(`delete from auth.users`);
    await c.query(`alter table auth.users disable trigger user`);
    for (const u of usuarios) {
      if (!u.email) continue;
      await c.query(`insert into auth.users (id, email, email_confirmed_at, raw_user_meta_data, raw_app_meta_data, identity_id, created_at, last_sign_in_at)
        values ($1, $2, $3, $4::jsonb, $5::jsonb, $6, $7, $8)`,
        [u.id, u.email, u.email_confirmed_at || u.confirmed_at || null, JSON.stringify(u.user_metadata || {}), JSON.stringify(u.app_metadata || {}),
          antes.get(String(u.email).toLowerCase()) || null, u.created_at, u.last_sign_in_at || null]);
    }
    await c.query(`alter table auth.users enable trigger user`);

    const resultado = { 'auth.users': [usuarios.filter(u => u.email).length, null] };
    for (const t of TABELAS) {
      const cols = (await c.query(`select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attnum > 0 and not a.attisdropped and a.attgenerated = '' order by a.attnum`, [`public.${t}`])).rows.map(r => r.attname);
      const vieram = new Set(dados[t].flatMap(r => Object.keys(r)));
      const usar = cols.filter(k => vieram.has(k));   // as que faltam ficam com o padrão do banco
      const lista = usar.map(k => `"${k}"`).join(', ');
      await c.query(`alter table public.${t} disable trigger user`);
      for (let i = 0; i < dados[t].length && usar.length; i += LOTE) {
        await c.query(`insert into public.${t} (${lista}) overriding system value select ${lista} from jsonb_populate_recordset(null::public.${t}, $1::jsonb)`,
          [JSON.stringify(dados[t].slice(i, i + LOTE))]);
      }
      await c.query(`alter table public.${t} enable trigger user`);
      // colunas "identity": o próximo número continua depois do maior que veio
      const ids = (await c.query(`select a.attname from pg_attribute a where a.attrelid = $1::regclass and a.attidentity <> ''`, [`public.${t}`])).rows;
      for (const { attname } of ids) {
        await c.query(`select setval(pg_get_serial_sequence($1, $2), coalesce((select max("${attname}") from public.${t}), 0) + 1, false)`, [`public.${t}`, attname]);
      }
      resultado[t] = [dados[t].length, Number((await c.query(`select count(*) n from public.${t}`)).rows[0].n)];
    }
    resultado['auth.users'][1] = Number((await c.query(`select count(*) n from auth.users`)).rows[0].n);
    resultado.apagados_antes = apagados;
    return resultado;
  });
}

/** fotos e logos: do Storage (pastas públicas) para o Blobs. Para antes do prazo e diz quantos faltam. */
export async function importarArquivos({ tx, store, buscar = fetch, prazoMs = 12 * 60_000 }) {
  const sb = supabase(buscar);
  const inicio = Date.now();
  const lista = (await tx(c => c.query(`select distinct bucket, storage_path, mime_type from public.media order by bucket, storage_path`))).rows;
  let copiados = 0, jaExistiam = 0, falhas = 0, faltam = 0;
  for (const m of lista) {
    if (Date.now() - inicio > prazoMs) { faltam++; continue; }
    const chave = `${m.bucket}/${m.storage_path}`;
    if (await store.getMetadata(chave).catch(() => null)) { jaExistiam++; continue; }
    const r = await buscar(`${sb.base}/storage/v1/object/public/${m.bucket}/${m.storage_path.split('/').map(encodeURIComponent).join('/')}`);
    if (!r.ok) { falhas++; continue; }
    const tipo = r.headers.get('content-type') || m.mime_type || 'application/octet-stream';
    await store.set(chave, new Uint8Array(await r.arrayBuffer()), { metadata: { tipo } });
    copiados++;
  }
  return { arquivos: lista.length, copiados, ja_existiam: jaExistiam, falhas, faltam };
}
