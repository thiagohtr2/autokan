/* =====================================================================
   Contador de visitas sem acordar o banco a cada clique.
   Cada sinal do public/tracker.js vira um item na fila do Netlify Blobs
   (fila/<hora>-<sorteio>). A fila entra no banco em lote, com a hora e a
   conta de quando aconteceu (public.grava_visitas): quando o painel de uso
   abre e uma vez por dia (netlify/functions/diaria.mjs). Depois o banco
   calcula quantas pessoas estavam online em cada minuto (registra_online).
   ===================================================================== */
import { randomUUID } from 'node:crypto';
import { fail, UUID } from './ops.mjs';

const TIPOS = new Set(['page_view', 'spin', 'view_car', 'compare', 'save', 'vote', 'share', 'search', 'signup', 'login', 'click']);
const MAX = 4000;   // bytes de um sinal

/** guarda um sinal na fila. corpo: { tipo: 'ping' | 'evento', sessao, visitante, info | evento }; conta = id do Identity (ou null) */
export async function guardarSinal(store, corpo, conta, agora = new Date()) {
  if (!corpo || typeof corpo !== 'object') fail(400, 'Dados inválidos.');
  const { tipo, sessao, visitante } = corpo;
  if (!['ping', 'evento'].includes(tipo) || !UUID.test(sessao || '') || !UUID.test(visitante || '')) fail(400, 'Dados inválidos.');
  const item = { em: agora.toISOString(), conta: conta || null, tipo, sessao, visitante };
  if (tipo === 'ping') item.info = corpo.info && typeof corpo.info === 'object' ? corpo.info : {};
  else {
    const e = corpo.evento && typeof corpo.evento === 'object' ? corpo.evento : {};
    if (!TIPOS.has(e.tipo)) fail(400, 'Dados inválidos.');
    item.evento = e;
  }
  const texto = JSON.stringify(item);
  if (Buffer.byteLength(texto) > MAX) fail(413, 'Dados grandes demais.');
  const chave = `fila/${item.em}-${randomUUID().slice(0, 8)}`;
  await store.set(chave, texto);
}

/** passa a fila para o banco. comBanco(fn) roda fn(cliente) numa transação. Devolve quantos sinais entraram. */
export async function descarregar({ store, comBanco, limite = 3000, agora = () => new Date() }) {
  const chaves = [];
  for await (const pagina of store.list({ prefix: 'fila/', paginate: true })) {
    for (const b of pagina.blobs) { chaves.push(b.key); if (chaves.length >= limite) break; }
    if (chaves.length >= limite) break;
  }
  chaves.sort();
  const lote = [];
  for (let i = 0; i < chaves.length; i += 20) {
    const parte = await Promise.all(chaves.slice(i, i + 20).map(async k => {
      const t = await store.get(k).catch(() => null);
      try { return t ? { ...JSON.parse(t), chave: k } : null; } catch { return null; }
    }));
    lote.push(...parte.filter(Boolean));
  }
  const n = await comBanco(async c => {
    const r = lote.length ? (await c.query(`select public.grava_visitas($1::jsonb) as n`, [JSON.stringify(lote)])).rows[0].n : 0;
    // os últimos 2 minutos esperam o próximo lote (pode haver sinal ainda chegando)
    await c.query(`select public.registra_online($1::timestamptz)`, [new Date(agora().getTime() - 120_000).toISOString()]);
    return r;
  });
  for (let i = 0; i < chaves.length; i += 20) await Promise.all(chaves.slice(i, i + 20).map(k => store.delete(k).catch(() => {})));
  return { lidos: lote.length, gravados: n };
}
