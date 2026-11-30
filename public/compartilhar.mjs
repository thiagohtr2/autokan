/* Autokan: compartilhar um carro (botão no cartão da roleta) ou uma comparação (página /comparar).
   No celular abre a folha de compartilhar do próprio aparelho, onde estão WhatsApp, Instagram, Mensagens etc.
   No computador (ou num celular sem essa folha) abre um menu pequeno: WhatsApp, Copiar link e, quando o
   navegador tiver, Mais opções. Usado pela roleta (public/index.html) e pelas páginas do servidor.
   Nada aqui mexe na página antes do clique: o módulo também é importado no servidor só pelo ícone. */

export const ICONE_COMPARTILHAR = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 14.5V3.6M7.9 7.5 12 3.4l4.1 4.1" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/><path d="M8.6 10.4H7.2a2.2 2.2 0 0 0-2.2 2.2v6.2a2.2 2.2 0 0 0 2.2 2.2h9.6a2.2 2.2 0 0 0 2.2-2.2v-6.2a2.2 2.2 0 0 0-2.2-2.2h-1.4" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const ZAP = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 3.6a8.3 8.3 0 0 0-7.2 12.5L3.7 20.4l4.4-1.1A8.3 8.3 0 1 0 12 3.6Z" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linejoin="round"/><path d="M9.2 8.4c.3-.3.8-.3 1 .1l.7 1.5c.1.3 0 .6-.2.8l-.5.5c.6 1.2 1.6 2.2 2.8 2.8l.5-.5c.2-.2.5-.3.8-.2l1.5.7c.4.2.4.7.1 1-.6.7-1.5 1-2.4.7a7.6 7.6 0 0 1-5-5c-.3-.9 0-1.8.7-2.4Z" fill="currentColor"/></svg>';
const ELO = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M10 14a4.5 4.5 0 0 0 6.4 0l3-3a4.5 4.5 0 0 0-6.4-6.4l-1.2 1.2M14 10a4.5 4.5 0 0 0-6.4 0l-3 3a4.5 4.5 0 0 0 6.4 6.4l1.2-1.2" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"/></svg>';
const MAIS = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="6" cy="12" r="1.7" fill="currentColor"/><circle cx="12" cy="12" r="1.7" fill="currentColor"/><circle cx="18" cy="12" r="1.7" fill="currentColor"/></svg>';

const CSS = `
.cpt-menu{position:fixed;z-index:2147483000;width:220px;max-width:calc(100vw - 32px);box-sizing:border-box;padding:6px;border-radius:16px;background:#fff;box-shadow:0 0 0 1px rgba(15,23,42,.09),0 20px 44px -16px rgba(12,17,28,.42);font:600 14.5px/1.2 var(--body,system-ui,sans-serif);color:#0b0f1a;animation:cptin .14s ease-out}
.cpt-menu[hidden]{display:none}
.cpt-t{margin:6px 10px 6px;font-size:10.5px;font-weight:800;letter-spacing:.1em;text-transform:uppercase;color:#6b7385}
.cpt-i{display:flex;align-items:center;gap:11px;width:100%;min-height:46px;padding:0 10px;border:0;border-radius:11px;background:none;color:inherit;font:inherit;text-align:left;text-decoration:none;cursor:pointer;-webkit-tap-highlight-color:transparent}
@media (hover:hover){.cpt-i:hover{background:#f2f6fd}}
.cpt-i:active{background:#e8effc}
.cpt-i:focus-visible{outline:2px solid #1d6bff;outline-offset:-2px}
.cpt-ic{flex:none;display:grid;place-items:center;width:30px;height:30px;border-radius:50%;background:#eef2f8;color:#3b4352}
.cpt-ic svg{width:16px;height:16px}
.cpt-ic.zap{background:#1fa855;color:#fff}
.cpt-aviso{position:fixed;left:50%;bottom:24px;z-index:2147483001;transform:translateX(-50%);width:max-content;max-width:calc(100vw - 32px);box-sizing:border-box;padding:12px 16px;border-radius:12px;background:#0b0f1a;color:#fff;font:600 14px/1.3 var(--body,system-ui,sans-serif);box-shadow:0 14px 30px -14px rgba(0,0,0,.5)}
.cpt-aviso[hidden]{display:none}
@keyframes cptin{from{opacity:0;transform:translateY(-4px)}}
@media (prefers-reduced-motion:reduce){.cpt-menu{animation:none}}
`.replace(/\n/g, "");

let menu = null, origem = null, avisoEl = null, avisoT = 0;

function estilo() {
  if (document.getElementById("cpt-css")) return;
  const s = document.createElement("style"); s.id = "cpt-css"; s.textContent = CSS; document.head.appendChild(s);
}
/* celular de verdade (dedo): a folha do aparelho é melhor que o menu; no computador o menu dá o WhatsApp direto */
const celular = () => matchMedia("(pointer:coarse)").matches && !matchMedia("(hover:hover)").matches;

function aviso(msg, proprio) {
  if (typeof proprio === "function") return proprio(msg);
  estilo();
  if (!avisoEl) { avisoEl = document.createElement("div"); avisoEl.className = "cpt-aviso"; avisoEl.setAttribute("role", "status"); avisoEl.hidden = true; document.body.appendChild(avisoEl); }
  avisoEl.textContent = msg; avisoEl.hidden = false; clearTimeout(avisoT); avisoT = setTimeout(() => { avisoEl.hidden = true; }, 2600);
}

function copiar(texto) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(texto);
  return new Promise((ok, erro) => {
    const t = document.createElement("textarea"); t.value = texto; t.setAttribute("readonly", ""); t.style.cssText = "position:fixed;top:0;left:0;opacity:0";
    document.body.appendChild(t); t.select();
    try { document.execCommand("copy") ? ok() : erro(new Error("copy")); } catch (e) { erro(e); } finally { t.remove(); }
  });
}

export function fecharCompartilhar(devolveFoco) {
  if (!menu) return;
  menu.remove(); menu = null;
  document.removeEventListener("pointerdown", foraDoMenu, true);
  document.removeEventListener("keydown", teclas, true);
  removeEventListener("scroll", fecha, true); removeEventListener("resize", fecha);
  if (origem) { origem.setAttribute("aria-expanded", "false"); if (devolveFoco) origem.focus({ preventScroll: true }); }
  origem = null;
}
const fecha = () => fecharCompartilhar(false);
function foraDoMenu(e) { if (menu && !menu.contains(e.target) && !(origem && origem.contains(e.target))) fecharCompartilhar(false); }
function teclas(e) {
  if (!menu) return;
  if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); fecharCompartilhar(true); return; }
  if (e.key === "ArrowDown" || e.key === "ArrowUp") {
    const itens = [...menu.querySelectorAll(".cpt-i")], i = itens.indexOf(document.activeElement);
    itens[(i + (e.key === "ArrowDown" ? 1 : itens.length - 1)) % itens.length].focus(); e.preventDefault();
  }
}

function posiciona(botao) {
  const r = botao.getBoundingClientRect(), w = menu.offsetWidth, h = menu.offsetHeight, m = 16;
  const x = Math.max(m, Math.min(innerWidth - w - m, r.right - w));
  let y = r.bottom + 8;
  if (y + h > innerHeight - m) y = Math.max(m, r.top - h - 8);
  menu.style.left = `${Math.round(x)}px`; menu.style.top = `${Math.round(y)}px`;
}

function abreMenu(dados, botao, avisoProprio) {
  if (menu && origem === botao) { fecharCompartilhar(true); return; }
  fecharCompartilhar(false);
  estilo();
  const zap = `https://wa.me/?text=${encodeURIComponent(`${dados.text}\n${dados.url}`)}`;
  menu = document.createElement("div");
  menu.className = "cpt-menu"; menu.setAttribute("role", "menu"); menu.setAttribute("aria-label", "Compartilhar");
  menu.innerHTML = `<p class="cpt-t" aria-hidden="true">Compartilhar</p>`
    + `<a class="cpt-i" role="menuitem" href="${zap}" target="_blank" rel="noopener" data-ev="compartilhar-whatsapp"><span class="cpt-ic zap">${ZAP}</span><span>WhatsApp</span></a>`
    + `<button type="button" class="cpt-i" role="menuitem" data-cpt="copiar" data-ev="compartilhar-copiar"><span class="cpt-ic">${ELO}</span><span>Copiar link</span></button>`
    + (navigator.share ? `<button type="button" class="cpt-i" role="menuitem" data-cpt="mais"><span class="cpt-ic">${MAIS}</span><span>Mais opções</span></button>` : "");
  document.body.appendChild(menu);
  origem = botao; botao.setAttribute("aria-expanded", "true");
  posiciona(botao);
  menu.addEventListener("click", (e) => {
    const it = e.target.closest(".cpt-i"); if (!it) return;
    if (it.dataset.cpt === "copiar") {
      copiar(dados.url).then(() => aviso("Link copiado. É só colar na conversa.", avisoProprio), () => aviso("Não deu para copiar. Segure o dedo no endereço do navegador para copiar.", avisoProprio));
    } else if (it.dataset.cpt === "mais") {
      navigator.share(dados).catch(() => {});
    }
    setTimeout(() => fecharCompartilhar(it.dataset.cpt === "copiar"), 0); // depois do clique: o link do WhatsApp abre antes
  });
  document.addEventListener("pointerdown", foraDoMenu, true);
  document.addEventListener("keydown", teclas, true);
  addEventListener("scroll", fecha, true); addEventListener("resize", fecha);
  const primeiro = menu.querySelector(".cpt-i"); if (primeiro) primeiro.focus({ preventScroll: true });
}

/* dados: { url, titulo, texto }. botao: o elemento que abriu (o menu aparece junto dele).
   opcoes.aviso: função de aviso da própria página (a roleta usa o toast dela). */
export function compartilhar({ url, titulo, texto }, botao, opcoes = {}) {
  const dados = { title: titulo, text: texto, url };
  if (navigator.share && celular()) {
    // a folha do aparelho; se o navegador recusar (não é cancelamento), cai no menu
    navigator.share(dados).catch((e) => { if (!e || e.name !== "AbortError") abreMenu(dados, botao, opcoes.aviso); });
    return;
  }
  abreMenu(dados, botao, opcoes.aviso);
}
