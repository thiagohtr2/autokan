/* =====================================================================
   Formulário de contato (/contato), antes a Edge Function contato do Supabase.
   Guarda a mensagem em public.contact_messages (só o admin lê, no painel) e
   avisa por e-mail o dono do site (o e-mail da conta admin, em public.admin_emails).
   O e-mail sai pelo Resend quando RESEND_API_KEY existe; sem ela, a mensagem
   fica guardada do mesmo jeito e aparece no painel.
   Contra spam: campo escondido (robôs preenchem), tempo mínimo na página e
   no máximo 5 mensagens por hora por conexão.
   ===================================================================== */
import { createHash } from 'node:crypto';

const PAINEL = 'https://autokan.com.br/admin.html#mensagens';
const esc = s => String(s).replace(/[&<>"]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);
const limpa = (v, max, linhas = false) => {
  let t = typeof v === 'string' ? v : '';
  t = t.replace(/\u0000/g, '').trim();
  if (!linhas) t = t.replace(/\s+/g, ' ');
  return t.slice(0, max);
};

/** devolve [status, corpo]. ip: endereço da conexão (só o resumo vai para o banco); uid: conta logada ou null */
export async function receberContato({ comBanco, corpo: b, ip, uid, buscar = fetch, chave = process.env.RESEND_API_KEY }) {
  // robôs: preencheram o campo escondido ou enviaram rápido demais. Responde como se tivesse dado certo.
  if (typeof b.site === 'string' && b.site.trim()) return [200, { ok: true }];
  if (typeof b.t === 'number' && b.t < 2500) return [200, { ok: true }];

  const nome = limpa(b.nome, 120), email = limpa(b.email, 200).toLowerCase(), assunto = limpa(b.assunto, 160);
  const mensagem = limpa(b.mensagem, 5000, true), pagina = limpa(b.pagina, 300);
  if (!nome) return [400, { erro: 'Escreva seu nome.' }];
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) return [400, { erro: 'Confira o seu e-mail: é por ele que vamos responder.' }];
  if (mensagem.length < 5) return [400, { erro: 'Escreva a mensagem.' }];
  const ipHash = ip ? createHash('sha256').update(`autokan-contato:${ip}`).digest('hex') : null;

  const r = await comBanco(async c => {
    if (ipHash) {
      const n = Number((await c.query(`select count(*) n from public.contact_messages where ip_hash = $1 and created_at >= now() - interval '1 hour'`, [ipHash])).rows[0].n);
      if (n >= 5) return { limite: true };
    }
    const id = (await c.query(`insert into public.contact_messages (name, email, subject, message, page, user_id, ip_hash) values ($1, $2, $3, $4, $5, $6, $7) returning id`,
      [nome, email, assunto || null, mensagem, pagina || null, uid || null, ipHash])).rows[0].id;
    const destino = (await c.query(`select email from public.admin_emails limit 1`)).rows[0]?.email || null;
    return { id, destino };
  });
  if (r.limite) return [429, { erro: 'Você mandou várias mensagens agora há pouco. Tente de novo daqui a uma hora.' }];

  if (chave && r.destino) {
    try {
      const e = await buscar('https://api.resend.com/emails', {
        method: 'POST',
        headers: { Authorization: `Bearer ${chave}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          from: process.env.CONTATO_REMETENTE || 'Autokan <onboarding@resend.dev>',
          to: [r.destino], reply_to: email,
          subject: `Contato no Autokan: ${assunto || 'mensagem'} (${nome})`,
          text: `${nome} <${email}> mandou uma mensagem pelo site.\n\nAssunto: ${assunto || '—'}\nPágina: ${pagina || '—'}\n\n${mensagem}\n\nResponda este e-mail para falar com a pessoa. Todas as mensagens: ${PAINEL}`,
          html: `<div style="font-family:Arial,sans-serif;font-size:15px;line-height:1.5;color:#0c111c"><p><b>${esc(nome)}</b> &lt;${esc(email)}&gt; mandou uma mensagem pelo site.</p><p><b>Assunto:</b> ${esc(assunto || '—')}<br><b>Página:</b> ${esc(pagina || '—')}</p><p style="white-space:pre-wrap;background:#f5f7fa;padding:12px 14px;border-radius:10px">${esc(mensagem)}</p><p style="color:#5d6577;font-size:13px">Responda este e-mail para falar com a pessoa. <a href="${PAINEL}">Ver todas as mensagens no painel</a>.</p></div>`
        })
      });
      if (e.ok) await comBanco(c => c.query(`update public.contact_messages set emailed_at = now() where id = $1`, [r.id]));
      else console.error('contato: o Resend recusou', e.status, (await e.text()).slice(0, 300));
    } catch (e) { console.error('contato: falha no e-mail', String(e)); }
  }
  return [200, { ok: true }];
}
