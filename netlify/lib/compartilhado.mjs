/* Link de compartilhar um cartão da roleta: /v/<id da versão>.
   A página existe só para a prévia do link: WhatsApp, Telegram e Facebook leem daqui o nome, o preço e a foto do
   carro (eles não rodam JavaScript). Quem abre o link vai na hora para a roleta, parada no cartão: /?cartao=<id>.
   Fica fora do Google (noindex): a página de verdade do carro é /carros/<marca>/<modelo>. */
import { SITE, imagem } from "./base.mjs";
import { esc, reais } from "./paginas.mjs";

const IMG_OG = `${SITE}/marca/autokan-compartilhar.jpg`;

/* a versão no site; se ela saiu, o modelo dela (o id da versão começa pelo id do modelo) */
function acharVersao(base, id) {
  let modelo = null;
  for (const m of base.modelos.values()) {
    if (!m.aVenda || !m.marcaInfo) continue;
    const v = m.versoes.find((x) => x.id === id);
    if (v) return { m, v };
    if (id.startsWith(`${m.id}-`) && (!modelo || m.id.length > modelo.id.length)) modelo = m;
  }
  return modelo ? { m: modelo, v: null } : null;
}

export function paginaCompartilhada(base, id) {
  const achado = acharVersao(base, id);
  const destino = achado ? `/?cartao=${encodeURIComponent(id)}` : "/";
  let titulo = "Autokan: todos os carros 0 km do Brasil por faixa de preço";
  let descricao = "Gire a roleta e veja os carros 0 km que cabem no seu bolso, com o preço de cada versão.";
  let foto = IMG_OG, w = 1200, h = 630;
  if (achado) {
    const { m, v } = achado;
    if (v) {
      const nome = `${m.titulo} ${v.nome}${v.ano ? ` ${v.ano}` : ""}`.replace(/\s+/g, " ").trim();
      titulo = v.preco ? `${nome} por ${reais(v.preco)}` : nome;
      const ficha = [v.cv ? `${v.cv} cv` : "", v.comb, v.cambio].filter(Boolean).join(" · "); // o motor já repete potência e combustível
      descricao = `${v.status === "pre_order" ? "Em pré-venda. " : ""}${ficha ? `${ficha}. ` : ""}Veja na roleta do Autokan, ao lado dos carros da mesma faixa de preço.`;
    } else {
      titulo = `${m.titulo}${m.precoMin ? ` a partir de ${reais(m.precoMin)}` : ""}`;
      descricao = "Veja as versões e os preços na roleta do Autokan, ao lado dos carros da mesma faixa de preço.";
    }
    if (m.foto) { foto = SITE + imagem(m.foto, 800, "&fm=png"); w = 800; h = 450; }
  }
  const url = `${SITE}/v/${encodeURIComponent(id)}`;
  return `<!doctype html>
<html lang="pt-BR"><head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>${esc(achado ? `${titulo} | Autokan` : titulo)}</title>
<meta name="description" content="${esc(descricao)}">
<meta name="robots" content="noindex, follow">
<meta property="og:type" content="website">
<meta property="og:site_name" content="Autokan">
<meta property="og:locale" content="pt_BR">
<meta property="og:title" content="${esc(titulo)}">
<meta property="og:description" content="${esc(descricao)}">
<meta property="og:url" content="${esc(url)}">
<meta property="og:image" content="${esc(foto)}">
<meta property="og:image:width" content="${w}">
<meta property="og:image:height" content="${h}">
<meta property="og:image:alt" content="${esc(titulo)}">
<meta name="twitter:card" content="summary_large_image">
<meta name="theme-color" content="#0b0f1a">
<link rel="icon" href="/favicon.ico">
<script>location.replace(${JSON.stringify(destino)})</script>
<style>body{margin:0;min-height:100vh;display:grid;place-items:center;background:#0b0f1a;color:#fff;font:600 16px system-ui,sans-serif}a{color:#a9c6ff}</style>
</head><body><p><a href="${esc(destino)}">Abrir no Autokan</a></p></body></html>`;
}
