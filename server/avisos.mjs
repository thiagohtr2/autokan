/* =====================================================================
   Aviso por e-mail quando baixa o preço de um carro salvo (antes, a Edge
   Function avisos-preco do Supabase, chamada de hora em hora pelo pg_cron).
   Lê o que há para mandar (public.price_alert_batch), junta por pessoa
   (um e-mail só, com todos os carros dela que baixaram), envia pelo Resend
   e registra (public.price_alert_done), para nunca mandar o mesmo aviso duas vezes.
   Sem RESEND_API_KEY nada é enviado e a fila fica esperando.
   ===================================================================== */
const SITE = 'https://autokan.com.br';
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const reais = n => 'R$ ' + Math.round(n).toLocaleString('pt-BR');
const tipoPreco = k => (k === 'fipe' ? 'Tabela FIPE 0 km' : 'preço sugerido de fábrica');
const remetente = () => process.env.AVISOS_REMETENTE || process.env.CONTATO_REMETENTE || 'Autokan <onboarding@resend.dev>';

export function mensagem(nome, itens, token, exemplo = false) {
  const desligar = `${SITE}/avisos/desligar?t=${encodeURIComponent(token)}`;
  const um = itens.length === 1;
  const assunto = (exemplo ? '[Exemplo] ' : '') + (um ? `Baixou o preço: ${itens[0].carro}` : `Baixou o preço de ${itens.length} carros que você salvou`);
  const primeiro = (nome || '').trim().split(/\s+/)[0] || '';
  const abre = `${primeiro ? `Oi, ${primeiro}. ` : ''}${um ? 'O preço de um carro que você salvou no Autokan baixou:' : 'O preço de carros que você salvou no Autokan baixou:'}`;
  const linhasTxt = itens.map(i => `- ${i.carro}: de ${reais(i.antes)} por ${reais(i.agora)} (${reais(i.antes - i.agora)} a menos, ${tipoPreco(i.kind)})\n  ${i.url}`).join('\n');
  const rodapeTxt = `Você recebe este aviso porque salvou ${um ? 'esse carro' : 'esses carros'} no Autokan. Os preços são de referência; confirme o valor com a concessionária. O Autokan mostra dados para comparar e não indica qual carro comprar.\nPara não receber mais avisos de preço: ${desligar}`;
  const text = `${exemplo ? 'ESTE É UM E-MAIL DE EXEMPLO, com valores fictícios.\n\n' : ''}${abre}\n\n${linhasTxt}\n\n${rodapeTxt}`;
  const cards = itens.map(i => `<tr><td style="padding:14px 16px;border:1px solid #e7eaf0;border-radius:12px;background:#ffffff">
<a href="${esc(i.url)}" style="font-size:16px;font-weight:700;color:#0c111c;text-decoration:none">${esc(i.carro)}</a>
<div style="margin-top:6px;font-size:15px;color:#0c111c">De <span style="text-decoration:line-through;color:#5d6577">${reais(i.antes)}</span> por <b>${reais(i.agora)}</b></div>
<div style="margin-top:4px;font-size:13px;color:#11864c;font-weight:700">${reais(i.antes - i.agora)} a menos</div>
<div style="margin-top:2px;font-size:12px;color:#5d6577">${tipoPreco(i.kind)}</div>
</td></tr><tr><td style="height:10px"></td></tr>`).join('');
  const html = `<div style="background:#f5f7fa;padding:24px 12px;font-family:Arial,Helvetica,sans-serif">
<table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="max-width:520px;margin:0 auto">
<tr><td style="padding:0 4px 16px;font-size:20px;font-weight:800;letter-spacing:.04em;color:#060b1c">AUTOKAN</td></tr>
${exemplo ? `<tr><td style="padding:10px 14px;margin-bottom:10px;background:#fff4e5;border-radius:10px;font-size:13px;color:#7a4b00">E-mail de exemplo, com valores fictícios, para conferir o visual.</td></tr><tr><td style="height:10px"></td></tr>` : ''}
<tr><td style="padding:0 4px 14px;font-size:15px;line-height:1.5;color:#0c111c">${esc(abre)}</td></tr>
${cards}
<tr><td style="padding:6px 0 18px"><a href="${esc(itens[0].url)}" style="display:inline-block;padding:12px 20px;border-radius:999px;background:#1d6bff;color:#ffffff;font-weight:700;font-size:14px;text-decoration:none">${um ? 'Ver o carro no Autokan' : 'Ver no Autokan'}</a></td></tr>
<tr><td style="padding:0 4px;font-size:12px;line-height:1.5;color:#5d6577">Você recebe este aviso porque salvou ${um ? 'esse carro' : 'esses carros'} no Autokan. Os preços são de referência; confirme o valor com a concessionária. O Autokan mostra dados para comparar e não indica qual carro comprar.<br><a href="${esc(desligar)}" style="color:#5d6577">Não quero mais receber avisos de preço</a></td></tr>
</table></div>`;
  return { assunto, text, html, desligar };
}

async function enviar(buscar, chave, para, m) {
  const r = await buscar('https://api.resend.com/emails', {
    method: 'POST',
    headers: { Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ from: remetente(), to: [para], subject: m.assunto, text: m.text, html: m.html,
      headers: { 'List-Unsubscribe': `<${m.desligar}>`, 'List-Unsubscribe-Post': 'List-Unsubscribe=One-Click' } })
  });
  if (!r.ok) throw new Error(`Resend ${r.status}: ${(await r.text()).slice(0, 300)}`);
  return (await r.json().catch(() => ({}))).id || null;
}

/** rodada normal (agendada). comBanco(fn) roda fn(cliente) numa transação. */
export async function enviarAvisos({ comBanco, buscar = fetch, chave = process.env.RESEND_API_KEY }) {
  const lista = await comBanco(async c => (await c.query(`select * from public.price_alert_batch()`)).rows);
  if (!lista.length) { await comBanco(c => c.query(`select public.price_alert_done('[]'::jsonb)`)); return { ok: true, pessoas: 0, enviados: 0 }; }
  if (!chave) return { ok: false, sem_chave: true, pendentes: lista.length };
  const porPessoa = new Map();
  for (const l of lista) (porPessoa.get(l.user_id) || porPessoa.set(l.user_id, []).get(l.user_id)).push(l);
  const enviados = [];
  let falhas = 0;
  for (const [uid, ls] of porPessoa) {
    const itens = ls.map(l => ({ carro: l.carro, url: l.url, antes: l.preco_antes, agora: l.preco_agora, kind: l.price_kind }));
    try {
      const id = await enviar(buscar, chave, ls[0].email, mensagem(ls[0].nome, itens, ls[0].token));
      for (const l of ls) for (const q of l.queue_ids) enviados.push({ queue_id: Number(q), user_id: uid, provider_id: id });
    } catch (e) { falhas++; console.error('avisos-preco: envio', String(e)); }
  }
  await comBanco(c => c.query(`select public.price_alert_done($1::jsonb)`, [JSON.stringify(enviados)]));
  return { ok: true, pessoas: porPessoa.size, enviados: porPessoa.size - falhas, falhas };
}

/** e-mail de exemplo para o próprio admin, com os carros que ele salvou e valores fictícios */
export async function enviarExemplo({ c, uid, email, nome, buscar = fetch, chave = process.env.RESEND_API_KEY }) {
  if (!chave) return [412, { erro: 'A variável RESEND_API_KEY não está configurada no Netlify.' }];
  const g = (await c.query(`select v.brand, v.model, v.version, v.brand_id, v.model_id, v.price, v.price_kind, v.catalog_row
    from public.garage g join public.versions v on v.id = g.version_id where g.user_id = $1 and v.price > 0 limit 3`, [uid])).rows;
  const itens = g.map(v => ({ carro: [v.brand, v.model, v.version].filter(Boolean).join(' '),
    url: `${SITE}/carros/${v.brand_id}/${String((v.catalog_row && v.catalog_row.m) || v.model_id).slice(String(v.brand_id).length + 1)}`,
    antes: v.price + 5000, agora: v.price, kind: v.price_kind }));
  if (!itens.length) itens.push({ carro: 'Chevrolet Onix 1.0 Turbo AT', url: `${SITE}/carros/chevrolet/onix`, antes: 115990, agora: 110990, kind: 'sugerido' });
  await c.query(`insert into public.price_alert_prefs (user_id) values ($1) on conflict (user_id) do nothing`, [uid]);
  const token = (await c.query(`select token from public.price_alert_prefs where user_id = $1`, [uid])).rows[0].token;
  try {
    const id = await enviar(buscar, chave, email, mensagem(nome || '', itens, token, true));
    return [200, { ok: true, enviado_para: email, id }];
  } catch (e) { return [502, { erro: String(e) }]; }
}
