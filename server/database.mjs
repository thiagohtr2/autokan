// Conexão com o Netlify Database. As credenciais ficam só no servidor (variável criada pelo Netlify);
// getConnectionString aponta para o banco certo: produção ou o banco próprio de cada Deploy Preview.
import pg from 'pg';
import { getConnectionString } from '@netlify/database';
let pool;
function endereco() {
  try { return getConnectionString(); }
  catch { return process.env.NETLIFY_DB_URL || process.env.NETLIFY_DATABASE_URL; }
}
export function getPool() {
  const connectionString = endereco();
  if (!connectionString) { const e = new Error('Banco ainda não ativado'); e.code = 'DB_NOT_CONFIGURED'; throw e; }
  pool ||= new pg.Pool({ connectionString, max: 3, idleTimeoutMillis: 10000, connectionTimeoutMillis: 10000 });
  return pool;
}
