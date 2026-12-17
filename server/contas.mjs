/* =====================================================================
   Conta do site (auth.users + public.profiles) para quem entrou pelo
   Netlify Identity. Liga pela ligação já feita (identity_id), ou pelo
   e-mail confirmado (contas trazidas do Supabase), ou cria uma conta nova
   (o gatilho on_auth_user_created cria o perfil, como no Supabase).
   ===================================================================== */
const memoria = new Map();   // identity_id → { conta, ate }: a página não pergunta ao banco a cada clique

/** u = usuário do Identity (server/identidade.mjs). entrou = acabou de entrar (grava a hora do login).
    Devolve { uid, admin, nome, criadoEm } ou null (e-mail ainda não confirmado). */
export async function contaDe(c, u, { entrou = false } = {}) {
  const m = memoria.get(u.id);
  if (!entrou && m && m.ate > Date.now()) return m.conta;
  if (!u.confirmado) return null;
  const meta = JSON.stringify(u.userMetadata || {});
  let r = (await c.query(`update auth.users set raw_user_meta_data = raw_user_meta_data || $2::jsonb,
      last_sign_in_at = case when $3::boolean then now() else last_sign_in_at end
    where identity_id = $1 returning id, created_at`, [u.id, meta, entrou])).rows[0];
  // conta trazida do Supabase (ou criada de novo no Identity com o mesmo e-mail): o e-mail confirmado liga as duas
  if (!r && u.email) r = (await c.query(`update auth.users set identity_id = $1, raw_user_meta_data = raw_user_meta_data || $3::jsonb,
      email_confirmed_at = coalesce(email_confirmed_at, now()), last_sign_in_at = now()
    where lower(email) = $2 returning id, created_at`, [u.id, u.email, meta])).rows[0];
  if (!r) r = (await c.query(`insert into auth.users (email, email_confirmed_at, raw_user_meta_data, raw_app_meta_data, identity_id, created_at, last_sign_in_at)
    values ($1, now(), $2::jsonb, $3::jsonb, $4, coalesce($5::timestamptz, now()), now()) returning id, created_at`,
    [u.email, meta, JSON.stringify({ provider: u.provider || 'email' }), u.id, u.criadoEm])).rows[0];
  const p = (await c.query(`select role, display_name from public.profiles where id = $1`, [r.id])).rows[0] || {};
  const conta = { uid: r.id, admin: p.role === 'admin', nome: p.display_name || '', criadoEm: r.created_at };
  if (memoria.size > 200) memoria.clear();
  memoria.set(u.id, { conta, ate: Date.now() + 60_000 });
  return conta;
}
export const esquecerConta = identityId => memoria.delete(identityId);
