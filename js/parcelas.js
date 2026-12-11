/**
 * js/parcelas.js
 * =============================================================================
 * CONTROLE DE GASTOS — Agenda de parcelas (Fase 5-D).
 *
 * FONTES REAIS
 *   • Modo geral: view pública.v_agenda (kind = 'expense_installment') com os
 *     filtros efetivamente suportados: status ('pending'|'paid'),
 *     due_date (gte/lte), ordenação por due_date — via api.parcelas.listar.
 *   • Competências de dívida: também v_agenda (kind = 'debt_occurrence'),
 *     SEMPRE limitadas ao mês atual. Só aparecem dívidas com valor real ou
 *     gasto vinculado (api.dividas.idsComValor). Pagamento/reversão usam
 *     set_occurrence_paid; edição usa update_occurrence.
 *   • Modo ?compra=<expense_id>: api.parcelas.listarPorCompra (tabela
 *     expense_installments) + api.gastos.obter para o banner (dados reais).
 *   • Pagamento/reversão: RPC set_installment_paid(p_id uuid, p_paid boolean)
 *     — afeta UMA parcela; retorno confirmado antes de tocar na interface.
 *
 * SEGURANÇA E CONSISTÊNCIA
 *   • requireAuth() protege a página; a RLS é o bloqueio definitivo.
 *   • Nada de atualização otimista: a linha só muda depois do retorno da RPC.
 *   • Uma operação por parcela por clique: conjunto "emAndamento" + botão
 *     desabilitado durante a chamada.
 *   • Interface montada com createElement/textContent — nunca innerHTML com
 *     dados do usuário/banco.
 * =============================================================================
 */

import {
  requireAuth,
  logout,
  normalizarErro
} from './supabase.js';

import {
  parcelas,
  gastos,
  dividas,
  paraCentavos,
  centavosParaNumero,
  ultimoDiaDoMes
} from './api.js';

import { formatarMoeda } from './charts.js';

/* -----------------------------------------------------------------------------
 * Referências (IDs conferidos em parcelas.html)
 * --------------------------------------------------------------------------- */
const $ = (id) => document.getElementById(id);

const el = {
  chip: $('usuario-chip'),
  inicial: $('usuario-inicial'),
  nome: $('usuario-nome'),
  papel: $('usuario-papel'),
  btnTema: $('btn-tema'),
  btnSair: $('btn-sair'),
  erroGlobal: $('estado-erro-global'),
  erroMensagem: $('erro-mensagem'),
  btnTentar: $('btn-tentar-novamente'),
  banner: $('banner-compra'),
  compraTitulo: $('compra-titulo'),
  compraInfo: $('compra-info'),
  compraSituacao: $('compra-situacao'),
  formFiltros: $('form-filtros'),
  filtroPeriodo: $('filtro-periodo'),
  filtroStatus: $('filtro-status'),
  filtroDe: $('filtro-de'),
  filtroAte: $('filtro-ate'),
  filtroOrdem: $('filtro-ordem'),
  btnLimpar: $('btn-limpar-filtros'),
  subtituloPagina: $('subtitulo-pagina'),
  resumo: $('resumo-lista'),
  corpo: $('corpo-parcelas'),
  estadoVazio: $('estado-vazio-parcelas'),
  estadoVazioDica: $('estado-vazio-dica'),
  secaoCompetencias: $('secao-competencias'),
  resumoCompetencias: $('resumo-competencias'),
  periodoCompetencias: $('periodo-competencias'),
<<<<<<< HEAD
  corpoCompetencias: $('corpo-competencias'),
=======
<<<<<<< HEAD
  corpoCompetencias: $('corpo-competencias'),
=======
  listaCompetencias: $('lista-competencias'),
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
  estadoVazioCompetencias: $('estado-vazio-competencias'),
  dicaVazioCompetencias: $('dica-vazio-competencias'),
  modalReverter: $('modal-reverter'),
  reverterResumo: $('reverter-resumo'),
  mensagemReverter: $('mensagem-reverter'),
  btnCancelarReverter: $('btn-cancelar-reverter'),
  btnConfirmarReverter: $('btn-confirmar-reverter'),
  toasts: $('area-toasts')
};

/* -----------------------------------------------------------------------------
 * Estado
 * --------------------------------------------------------------------------- */
let numeroRequisicao = 0;
let modoCompraId = null;          // ?compra=<expense_id>
let linhasAtuais = [];            // dados reais exibidos (para atualização local)
let parcelaEmReversao = null;     // parcela aguardando confirmação de reversão
let emAndamento = new Set();      // ids com operação em curso (anti clique duplo)
let competenciasAtuais = [];      // competências de dívida do mês atual (dados reais)
let ocorrenciasEmAndamento = new Set(); // ids de competência em operação
let acaoRecuperacao = 'repetir';
let ultimoFoco = null;
const CHAVE_TEMA = 'theme';

/* -----------------------------------------------------------------------------
 * Utilidades
 * --------------------------------------------------------------------------- */
function dataBR(iso) {
  if (!iso || typeof iso !== 'string') return '—';
  const p = iso.split('-');
  return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : iso;
}

function dataHoraBR(iso) {
  if (!iso) return '—';
  const data = new Date(iso);
  if (Number.isNaN(data.getTime())) return '—';
  return data.toLocaleString('pt-BR', { dateStyle: 'short', timeStyle: 'short' });
}

function criarElemento(tag, classe, texto) {
  const nodo = document.createElement(tag);
  if (classe) nodo.className = classe;
  if (texto !== undefined && texto !== null) nodo.textContent = texto;
  return nodo;
}

function criarToast(tipo, texto) {
  const toast = criarElemento('div', `toast toast-${tipo}`);
  toast.setAttribute('role', tipo === 'erro' ? 'alert' : 'status');
  toast.textContent = texto;
  toast.addEventListener('click', () => toast.remove());
  el.toasts.appendChild(toast);
  setTimeout(() => toast.remove(), 6000);
}

function etiquetaSituacao(status) {
  const mapa = {
    paid:    { classe: 'etiqueta-pago',     texto: 'Paga' },
    pending: { classe: 'etiqueta-pendente', texto: 'Pendente' }
  };
  const info = mapa[status] || { classe: 'etiqueta-pendente', texto: status || '—' };
  return criarElemento('span', `etiqueta ${info.classe}`, info.texto);
}

/* -----------------------------------------------------------------------------
 * Tema (mesmo contrato das outras páginas)
 * --------------------------------------------------------------------------- */
function temaEfetivo() {
  const explicito = document.documentElement.dataset.theme;
  if (explicito === 'claro' || explicito === 'escuro') return explicito;
  return window.matchMedia('(prefers-color-scheme: dark)').matches ? 'escuro' : 'claro';
}

function aplicarTema(tema) {
  if (tema === 'claro' || tema === 'escuro') {
    document.documentElement.dataset.theme = tema;
    try { localStorage.setItem(CHAVE_TEMA, tema); } catch (_e) { /* sem storage */ }
  } else {
    delete document.documentElement.dataset.theme;
    try { localStorage.removeItem(CHAVE_TEMA); } catch (_e) { /* sem storage */ }
  }
  atualizarBotaoTema();
}

function atualizarBotaoTema() {
  const escuro = temaEfetivo() === 'escuro';
  // O ícone é trocado por CSS (data-theme); aqui só o rótulo acessível.
  el.btnTema.setAttribute('aria-label', escuro ? 'Mudar para tema claro' : 'Mudar para tema escuro');
  el.btnTema.setAttribute('title', escuro ? 'Mudar para tema claro' : 'Mudar para tema escuro');
  el.btnTema.dataset.temaAtual = escuro ? 'escuro' : 'claro';
}

/* -----------------------------------------------------------------------------
 * Carga da agenda
 * --------------------------------------------------------------------------- */
/* -----------------------------------------------------------------------------
 * Período da agenda (filtro por mês)
 * -----------------------------------------------------------------------------
 * A agenda abre mostrando apenas o que vence NO MÊS ATUAL. Os atalhos
 * "Próximo mês", "3/6/12 meses" e "Tudo" ampliam a janela; as datas manuais
 * continuam disponíveis (viram "Personalizado" automaticamente).
 * --------------------------------------------------------------------------- */
function mesDeslocado(ano, mes, delta) {
  const total = (mes - 1) + delta;
  return { ano: ano + Math.floor(total / 12), mes: (total % 12) + 1 };
}

function inicioDoMes(ano, mes) {
  return `${ano}-${String(mes).padStart(2, '0')}-01`;
}

function fimDoMes(ano, mes) {
  return `${ano}-${String(mes).padStart(2, '0')}-${String(ultimoDiaDoMes(ano, mes)).padStart(2, '0')}`;
}

/** Janela (de, até) de um atalho de período. */
function janelaDoPeriodo(valor) {
  const hoje = new Date();
  const ano = hoje.getFullYear();
  const mes = hoje.getMonth() + 1;

  switch (valor) {
    case 'mes-atual':
      return { de: inicioDoMes(ano, mes), ate: fimDoMes(ano, mes) };
    case 'proximo-mes': {
      const m = mesDeslocado(ano, mes, 1);
      return { de: inicioDoMes(m.ano, m.mes), ate: fimDoMes(m.ano, m.mes) };
    }
    case '3-meses': {
      const m = mesDeslocado(ano, mes, 2);
      return { de: inicioDoMes(ano, mes), ate: fimDoMes(m.ano, m.mes) };
    }
    case '6-meses': {
      const m = mesDeslocado(ano, mes, 5);
      return { de: inicioDoMes(ano, mes), ate: fimDoMes(m.ano, m.mes) };
    }
    case '12-meses': {
      const m = mesDeslocado(ano, mes, 11);
      return { de: inicioDoMes(ano, mes), ate: fimDoMes(m.ano, m.mes) };
    }
    case 'tudo':
      return { de: '', ate: '' };
    default:
      return null; // 'personalizado': mantém o que o usuário digitou
  }
}

/** Aplica o atalho de período nos campos de data. */
function aplicarPeriodo(valor) {
  const janela = janelaDoPeriodo(valor);
  if (!janela) return;
  el.filtroDe.value = janela.de;
  el.filtroAte.value = janela.ate;
}

/** O período atual corresponde a algum atalho? (senão é personalizado) */
function atalhoDoPeriodoAtual() {
  const de = el.filtroDe.value;
  const ate = el.filtroAte.value;
  const atalhos = ['mes-atual', 'proximo-mes', '3-meses', '6-meses', '12-meses', 'tudo'];
  for (const atalho of atalhos) {
    const janela = janelaDoPeriodo(atalho);
    if (janela && janela.de === de && janela.ate === ate) return atalho;
  }
  return 'personalizado';
}

/** Texto do período exibido no subtítulo da página. */
function rotuloPeriodo() {
  if (modoCompraId) return 'Parcelas de uma compra específica.';
  const de = el.filtroDe.value;
  const ate = el.filtroAte.value;
  if (!de && !ate) return 'Todas as parcelas, sem filtro de vencimento.';
  if (de && ate) return `Parcelas que vencem entre ${dataBR(de)} e ${dataBR(ate)}.`;
  if (de) return `Parcelas que vencem a partir de ${dataBR(de)}.`;
  return `Parcelas que vencem até ${dataBR(ate)}.`;
}

function mostrarCarregando() {
  el.erroGlobal.hidden = true;
  el.corpo.innerHTML = '';
  const tr = criarElemento('tr');
  const td = criarElemento('td');
  td.colSpan = 6;
  const interno = criarElemento('div', 'carregando-painel');
  interno.setAttribute('role', 'status');
  interno.setAttribute('aria-label', 'Carregando parcelas');
  interno.appendChild(criarElemento('span', 'esqueleto-linha'));
  interno.appendChild(criarElemento('span', 'esqueleto-linha'));
  td.appendChild(interno);
  tr.appendChild(td);
  el.corpo.appendChild(tr);
  el.estadoVazio.hidden = true;
  el.resumo.textContent = '';
}

function tratarFalha(erro) {
  const traduzido = normalizarErro(erro);
  el.corpo.innerHTML = '';
  el.estadoVazio.hidden = true;
  if (traduzido.codigo === 'auth' || traduzido.codigo === 'permissao') {
    acaoRecuperacao = 'login';
    el.erroMensagem.textContent = traduzido.message + ' Faça login novamente para continuar.';
  } else {
    acaoRecuperacao = 'repetir';
    el.erroMensagem.textContent = traduzido.message;
  }
  el.erroGlobal.hidden = false;
}

async function carregarParcelas() {
  const token = ++numeroRequisicao;
  mostrarCarregando();

  try {
    let linhas;

    if (modoCompraId) {
      linhas = await parcelas.listarPorCompra(modoCompraId);
    } else {
      linhas = await parcelas.listar({
        status: el.filtroStatus.value || null,
        de: el.filtroDe.value || null,
        ate: el.filtroAte.value || null,
        ordem: el.filtroOrdem.value === 'desc' ? 'desc' : 'asc',
        limite: 300
      });
    }

    if (token !== numeroRequisicao) return; // filtro mais recente venceu

    linhasAtuais = linhas || [];
    renderizarLista();
    el.subtituloPagina.textContent = rotuloPeriodo();
    el.erroGlobal.hidden = true;
  } catch (erro) {
    if (token !== numeroRequisicao) return;
    tratarFalha(erro);
  }
}

/* -----------------------------------------------------------------------------
 * Competências de dívidas (mês atual)
 * -----------------------------------------------------------------------------
 * • Fonte: v_agenda kind='debt_occurrence' (dados reais do banco).
 * • Recorte fixo: 1º ao último dia do mês atual.
 * • Só entram competências de dívidas com valor real (> 0) ou com gasto
 *   vinculado — dívidas "vazias" não poluem a agenda.
 * • Pagamento/reversão usam a RPC set_occurrence_paid (mesma do banco);
 *   edição de valor/vencimento usa update_occurrence.
 * --------------------------------------------------------------------------- */
function rotuloMesAtual() {
  const hoje = new Date();
  const mes = String(hoje.getMonth() + 1).padStart(2, '0');
  return `${mes}/${hoje.getFullYear()}`;
}

function mostrarCarregandoCompetencias() {
<<<<<<< HEAD
=======
<<<<<<< HEAD
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
  el.corpoCompetencias.innerHTML = '';
  const tr = criarElemento('tr');
  const td = criarElemento('td');
  td.colSpan = 6;
  const interno = criarElemento('div', 'carregando-painel');
  interno.setAttribute('role', 'status');
  interno.setAttribute('aria-label', 'Carregando competências de dívidas');
  interno.appendChild(criarElemento('span', 'esqueleto-linha'));
  interno.appendChild(criarElemento('span', 'esqueleto-linha'));
  td.appendChild(interno);
  tr.appendChild(td);
  el.corpoCompetencias.appendChild(tr);
<<<<<<< HEAD
=======
=======
  el.listaCompetencias.innerHTML = '';
  const li = criarElemento('li', 'carregando-painel');
  li.setAttribute('role', 'status');
  li.setAttribute('aria-label', 'Carregando competências de dívidas');
  li.appendChild(criarElemento('span', 'esqueleto-linha'));
  li.appendChild(criarElemento('span', 'esqueleto-linha'));
  el.listaCompetencias.appendChild(li);
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
  el.estadoVazioCompetencias.hidden = true;
  el.resumoCompetencias.textContent = '';
}

async function carregarCompetenciasMes() {
  if (modoCompraId) {
    el.secaoCompetencias.hidden = true;
    return;
  }
  el.secaoCompetencias.hidden = false;
  mostrarCarregandoCompetencias();

  const hoje = new Date();
  const de = inicioDoMes(hoje.getFullYear(), hoje.getMonth() + 1);
  const ate = fimDoMes(hoje.getFullYear(), hoje.getMonth() + 1);
  el.periodoCompetencias.textContent = `Somente o mês atual (${rotuloMesAtual()}).`;

  try {
    const [idsComValor, ocorrencias] = await Promise.all([
      dividas.idsComValor(),
      parcelas.listarCompetencias({ de, ate })
    ]);

    // Regra de exibição: a competência tem valor próprio OU a dívida tem
    // valor/gasto vinculado. Sem isso, não aparece.
    competenciasAtuais = (ocorrencias || []).filter((ocorrencia) =>
      (Number(ocorrencia.amount) || 0) > 0 || idsComValor.has(ocorrencia.debt_id)
    );
    renderizarCompetencias();
  } catch (erro) {
    competenciasAtuais = [];
<<<<<<< HEAD
    el.corpoCompetencias.innerHTML = '';
=======
<<<<<<< HEAD
    el.corpoCompetencias.innerHTML = '';
=======
    el.listaCompetencias.innerHTML = '';
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
    el.estadoVazioCompetencias.hidden = false;
    el.dicaVazioCompetencias.textContent = normalizarErro(erro).message;
    el.resumoCompetencias.textContent = '';
  }
}

function renderizarCompetencias() {
<<<<<<< HEAD
  el.corpoCompetencias.innerHTML = '';
=======
<<<<<<< HEAD
  el.corpoCompetencias.innerHTML = '';
=======
  el.listaCompetencias.innerHTML = '';
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385

  if (!competenciasAtuais.length) {
    el.estadoVazioCompetencias.hidden = false;
    el.dicaVazioCompetencias.textContent =
      'Dívidas sem valor e sem gasto vinculado não aparecem aqui.';
    el.resumoCompetencias.textContent = '';
    return;
  }
  el.estadoVazioCompetencias.hidden = true;

  const pagas = competenciasAtuais.filter((o) => o.status === 'paid');
  const pendentes = competenciasAtuais.filter((o) => o.status === 'pending');
  const somaPagas = pagas.reduce((total, o) => total + (Number(o.amount) || 0), 0);
  const somaPendentes = pendentes.reduce((total, o) => total + (Number(o.amount) || 0), 0);

  el.resumoCompetencias.textContent = [
    `${competenciasAtuais.length} competência(s)`,
    `${pendentes.length} pendente(s) · ${formatarMoeda(somaPendentes)}`,
    `${pagas.length} paga(s) · ${formatarMoeda(somaPagas)}`
  ].join(' · ');

  const fragmento = document.createDocumentFragment();
  competenciasAtuais.forEach((ocorrencia) => {
    fragmento.appendChild(renderizarCompetencia(ocorrencia));
  });
<<<<<<< HEAD
=======
<<<<<<< HEAD
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
  el.corpoCompetencias.appendChild(fragmento);
}

/** Período de referência ("2026-12-01" / "2026-12") em "12/2026". */
function periodoBR(periodo) {
  if (!periodo) return '—';
  const texto = String(periodo);
  if (/^\d{4}-\d{2}-\d{2}$/.test(texto)) return `${texto.slice(5, 7)}/${texto.slice(0, 4)}`;
  if (/^\d{4}-\d{2}$/.test(texto)) return `${texto.slice(5)}/${texto.slice(0, 4)}`;
  return texto;
<<<<<<< HEAD
=======
=======
  el.listaCompetencias.appendChild(fragmento);
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
}

function renderizarCompetencia(ocorrencia) {
  const pago = ocorrencia.status === 'paid';
<<<<<<< HEAD
=======
<<<<<<< HEAD
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
  const tr = criarElemento('tr');
  tr.dataset.ocorrenciaId = ocorrencia.id;

  // 1) Dívida
  const tdDivida = criarElemento('td');
  tdDivida.setAttribute('data-label', 'Dívida');
  const celulaDivida = criarElemento('div', 'item-textos');
  celulaDivida.appendChild(criarElemento('span', 'item-principal',
    ocorrencia.title || 'Competência de dívida'));
  const detalhes = [];
  if (ocorrencia.subtitle) detalhes.push(ocorrencia.subtitle);
  if (ocorrencia.category_name) detalhes.push(ocorrencia.category_name);
  if (detalhes.length) {
    celulaDivida.appendChild(criarElemento('span', 'item-secundario', detalhes.join(' · ')));
  }
  tdDivida.appendChild(celulaDivida);
  tr.appendChild(tdDivida);

  // 2) Competência (mês de referência)
  const tdCompetencia = criarElemento('td');
  tdCompetencia.setAttribute('data-label', 'Competência');
  tdCompetencia.appendChild(criarElemento('span', null, periodoBR(ocorrencia.reference_period)));
  tr.appendChild(tdCompetencia);

  // 3) Vencimento
  const tdVencimento = criarElemento('td');
  tdVencimento.setAttribute('data-label', 'Vencimento');
  tdVencimento.appendChild(criarElemento('span', null, dataBR(ocorrencia.due_date)));
  tr.appendChild(tdVencimento);

  // 4) Valor (recebe o formulário inline de edição)
  const tdValor = criarElemento('td');
  tdValor.setAttribute('data-label', 'Valor');
  const celulaValor = criarElemento('div', 'item-textos celula-valor-competencia');
  celulaValor.appendChild(criarElemento('span', 'item-valor',
    (Number(ocorrencia.amount) || 0) > 0 ? formatarMoeda(ocorrencia.amount) : 'Sem valor'));
  tdValor.appendChild(celulaValor);
  tr.appendChild(tdValor);

  // 5) Situação
  const tdSituacao = criarElemento('td');
  tdSituacao.setAttribute('data-label', 'Situação');
  const celulaSituacao = criarElemento('div', 'item-textos');
  celulaSituacao.appendChild(etiquetaSituacao(ocorrencia.status));
  if (pago && ocorrencia.paid_at) {
    celulaSituacao.appendChild(criarElemento('span', 'item-secundario',
      `Pago em ${dataHoraBR(ocorrencia.paid_at)}`));
  }
  tdSituacao.appendChild(celulaSituacao);
  tr.appendChild(tdSituacao);

  // 6) Ações
  const tdAcao = criarElemento('td');
  tdAcao.setAttribute('data-label', 'Ações');
<<<<<<< HEAD
=======
=======
  const li = criarElemento('li', 'item-lancamento');
  li.dataset.ocorrenciaId = ocorrencia.id;

  const textos = criarElemento('div', 'item-textos');
  textos.appendChild(criarElemento('span', 'item-principal',
    ocorrencia.title || 'Competência de dívida'));

  const secundarios = [];
  if (ocorrencia.subtitle) secundarios.push(ocorrencia.subtitle);
  if (ocorrencia.reference_period) {
    secundarios.push(`Competência ${dataBR(ocorrencia.reference_period)}`);
  }
  if (ocorrencia.category_name) secundarios.push(ocorrencia.category_name);
  secundarios.push(`Vence ${dataBR(ocorrencia.due_date)}`);
  textos.appendChild(criarElemento('span', 'item-secundario', secundarios.join(' · ')));
  li.appendChild(textos);

  const direita = criarElemento('div', 'item-textos');
  direita.style.textAlign = 'right';
  direita.appendChild(criarElemento('span', 'item-valor',
    (Number(ocorrencia.amount) || 0) > 0 ? formatarMoeda(ocorrencia.amount) : 'Sem valor'));

  const linhaSituacao = criarElemento('div', 'item-textos');
  linhaSituacao.style.alignItems = 'flex-end';
  linhaSituacao.appendChild(etiquetaSituacao(ocorrencia.status));
  if (pago && ocorrencia.paid_at) {
    linhaSituacao.appendChild(criarElemento('span', 'item-secundario',
      `Pago em ${dataHoraBR(ocorrencia.paid_at)}`));
  }
  direita.appendChild(linhaSituacao);

  const acoes = criarElemento('div', 'painel-acoes');
  acoes.style.marginTop = '6px';
  acoes.style.justifyContent = 'flex-end';
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385

  const emCurso = ocorrenciasEmAndamento.has(ocorrencia.id);
  const btnPagar = criarElemento('button',
    pago ? 'botao-fantasma botao-pequeno' : 'botao botao-pequeno',
    pago ? 'Reverter' : 'Marcar paga');
  btnPagar.type = 'button';
  btnPagar.setAttribute('aria-label',
<<<<<<< HEAD
    (pago ? 'Reverter pagamento da competência de ' : 'Marcar paga — competência de ') +
=======
<<<<<<< HEAD
    (pago ? 'Reverter pagamento da competência de ' : 'Marcar paga — competência de ') +
=======
    (pago ? 'Reverter pagamento da competência de ' : 'Marcar como paga a competência de ') +
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
    dataBR(ocorrencia.due_date));
  if (emCurso) {
    btnPagar.disabled = true;
    btnPagar.setAttribute('aria-busy', 'true');
  }
  btnPagar.addEventListener('click', () => {
    if (ocorrenciasEmAndamento.has(ocorrencia.id)) return;
    alternarPagamentoOcorrencia(ocorrencia, !pago);
  });
<<<<<<< HEAD
  tdAcao.appendChild(btnPagar);
=======
<<<<<<< HEAD
  tdAcao.appendChild(btnPagar);
=======
  acoes.appendChild(btnPagar);
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385

  if (!pago) {
    const btnEditar = criarElemento('button', 'botao-fantasma botao-pequeno', 'Editar');
    btnEditar.type = 'button';
    btnEditar.setAttribute('aria-label', 'Editar competência de ' + dataBR(ocorrencia.due_date));
<<<<<<< HEAD
=======
<<<<<<< HEAD
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
    btnEditar.addEventListener('click', () => alternarEdicaoCompetencia(tr, ocorrencia));
    tdAcao.appendChild(btnEditar);
  }

  tr.appendChild(tdAcao);
  return tr;
<<<<<<< HEAD
=======
=======
    btnEditar.addEventListener('click', () => alternarEdicaoCompetencia(li, ocorrencia));
    acoes.appendChild(btnEditar);
  }

  direita.appendChild(acoes);
  li.appendChild(direita);
  return li;
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
}

async function alternarPagamentoOcorrencia(ocorrencia, pago) {
  if (ocorrenciasEmAndamento.has(ocorrencia.id)) return;
  ocorrenciasEmAndamento.add(ocorrencia.id);
  renderizarCompetencias(); // desabilita o botão durante a chamada

  try {
    const retorno = await parcelas.definirPagamentoOcorrencia(ocorrencia.id, pago);
    if (retorno && retorno.changed === false) {
      criarToast('aviso', 'Essa competência já estava nessa situação.');
    } else if (pago) {
      criarToast('sucesso', 'Competência marcada como paga.');
    } else {
      criarToast('sucesso', 'Pagamento revertido. A competência voltou a ficar pendente.');
    }
    await carregarCompetenciasMes();
  } catch (erro) {
    criarToast('erro', normalizarErro(erro).message);
  } finally {
    ocorrenciasEmAndamento.delete(ocorrencia.id);
    renderizarCompetencias();
  }
}

/** Formulário inline de edição (apenas competências pendentes). */
<<<<<<< HEAD
function alternarEdicaoCompetencia(tr, ocorrencia) {
  const existente = tr.querySelector('.form-edicao-ocorrencia');
=======
<<<<<<< HEAD
function alternarEdicaoCompetencia(tr, ocorrencia) {
  const existente = tr.querySelector('.form-edicao-ocorrencia');
=======
function alternarEdicaoCompetencia(li, ocorrencia) {
  const existente = li.querySelector('.form-edicao-ocorrencia');
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
  if (existente) {
    existente.remove();
    return;
  }
<<<<<<< HEAD
=======
<<<<<<< HEAD
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
  // O formulário vive dentro da célula de Valor: assim ele acompanha o
  // mesmo cartão/linha nos dois formatos (desktop e celular).
  const celulaValor = tr.querySelector('.celula-valor-competencia');
  if (!celulaValor) return;

  const formulario = criarElemento('form', 'form-edicao-ocorrencia');
<<<<<<< HEAD
=======
=======

  const formulario = criarElemento('form', 'form-edicao-ocorrencia');
  formulario.style.cssText = 'display:flex;gap:8px;flex-wrap:wrap;align-items:flex-end;margin-top:10px;width:100%';
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385

  const grupoValor = criarElemento('div', 'campo-filtro');
  grupoValor.appendChild(criarElemento('label', null, 'Valor (R$)'));
  const inputValor = document.createElement('input');
  inputValor.type = 'text';
  inputValor.inputMode = 'decimal';
  inputValor.value = (Number(ocorrencia.amount) || 0) > 0 ? formatarMoeda(ocorrencia.amount) : '';
  inputValor.setAttribute('aria-label', 'Novo valor da competência');
  grupoValor.appendChild(inputValor);

  const grupoData = criarElemento('div', 'campo-filtro');
  grupoData.appendChild(criarElemento('label', null, 'Vencimento'));
  const inputData = document.createElement('input');
  inputData.type = 'date';
  inputData.value = ocorrencia.due_date;
  inputData.setAttribute('aria-label', 'Novo vencimento da competência');
  grupoData.appendChild(inputData);

  const botaoSalvar = criarElemento('button', 'botao botao-pequeno', 'Salvar');
  botaoSalvar.type = 'submit';
  const botaoCancelar = criarElemento('button', 'botao-fantasma botao-pequeno', 'Cancelar');
  botaoCancelar.type = 'button';
  botaoCancelar.addEventListener('click', () => formulario.remove());

  formulario.appendChild(grupoValor);
  formulario.appendChild(grupoData);
  formulario.appendChild(botaoSalvar);
  formulario.appendChild(botaoCancelar);

  formulario.addEventListener('submit', async (evento) => {
    evento.preventDefault();
    const centavos = inputValor.value.trim() ? paraCentavos(inputValor.value) : null;
    if (inputValor.value.trim() && (centavos === null || centavos <= 0)) {
      criarToast('erro', 'Informe um valor válido maior que zero (ou deixe vazio para sem valor).');
      return;
    }
    if (!inputData.value) {
      criarToast('erro', 'Informe o vencimento.');
      return;
    }

    botaoSalvar.disabled = true;
    botaoSalvar.setAttribute('aria-busy', 'true');
    try {
      await parcelas.atualizarOcorrencia(ocorrencia.id, {
        amount: centavos !== null ? centavosParaNumero(centavos) : null,
        due_date: inputData.value
      });
      criarToast('sucesso', 'Competência atualizada.');
      await carregarCompetenciasMes();
    } catch (erro) {
      criarToast('erro', normalizarErro(erro).message); // motivo real do banco
      botaoSalvar.disabled = false;
      botaoSalvar.removeAttribute('aria-busy');
    }
  });

<<<<<<< HEAD
  celulaValor.appendChild(formulario);
=======
<<<<<<< HEAD
  celulaValor.appendChild(formulario);
=======
  li.appendChild(formulario);
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
  inputValor.focus();
}

/* -----------------------------------------------------------------------------
 * Renderização
 * --------------------------------------------------------------------------- */
function renderizarLista() {
  el.corpo.innerHTML = '';
  contadorResumo();

  if (!linhasAtuais.length) {
    el.estadoVazio.hidden = false;
    el.estadoVazioDica.textContent = modoCompraId
      ? 'Esta compra não tem parcelas (ou já foram excluídas).'
      : 'Nenhuma parcela vence neste período. Ajuste o filtro de período ou cadastre um gasto em Gastos.';
    return;
  }
  el.estadoVazio.hidden = true;

  const fragmento = document.createDocumentFragment();
  linhasAtuais.forEach((linha) => fragmento.appendChild(renderizarLinha(linha)));
  el.corpo.appendChild(fragmento);
}

/** Resumo com números reais das parcelas listadas (nunca inventado). */
function contadorResumo() {
  if (!linhasAtuais.length) {
    el.resumo.textContent = '';
    return;
  }
  const pagas = linhasAtuais.filter((l) => l.status === 'paid');
  const pendentes = linhasAtuais.filter((l) => l.status === 'pending');
  const somaPagas = pagas.reduce((t, l) => t + (Number(l.amount) || 0), 0);
  const somaPendentes = pendentes.reduce((t, l) => t + (Number(l.amount) || 0), 0);

  const partes = [
    `${linhasAtuais.length} parcela(s) listada(s)`,
    `${pagas.length} paga(s) · ${formatarMoeda(somaPagas)}`,
    `${pendentes.length} pendente(s) · ${formatarMoeda(somaPendentes)}`
  ];
  el.resumo.textContent = partes.join(' · ');
}

function renderizarLinha(linha) {
  const tr = criarElemento('tr');
  tr.dataset.parcelaId = linha.id;

  const tdCompra = criarElemento('td');
  tdCompra.setAttribute('data-label', 'Compra');
  const celulaCompra = criarElemento('div', 'item-textos');
  celulaCompra.appendChild(criarElemento('span', 'item-principal', linha.title || 'Lançamento'));
  const detalhes = [];
  if (linha.subtitle) detalhes.push(linha.subtitle);
  if (linha.category_name) detalhes.push(linha.category_name);
  if (detalhes.length) {
    celulaCompra.appendChild(criarElemento('span', 'item-secundario', detalhes.join(' · ')));
  }
  tdCompra.appendChild(celulaCompra);
  tr.appendChild(tdCompra);

  const tdNumero = criarElemento('td');
  tdNumero.setAttribute('data-label', 'Parcela');
  tdNumero.appendChild(criarElemento('span', null,
    linha.installment_number && linha.installments_total
      ? `${linha.installment_number}/${linha.installments_total}`
      : '—'));
  tr.appendChild(tdNumero);

  const tdVencimento = criarElemento('td');
  tdVencimento.setAttribute('data-label', 'Vencimento');
  tdVencimento.appendChild(criarElemento('span', null, dataBR(linha.due_date)));
  tr.appendChild(tdVencimento);

  const tdValor = criarElemento('td');
  tdValor.setAttribute('data-label', 'Valor');
  tdValor.appendChild(criarElemento('span', 'item-valor', formatarMoeda(linha.amount)));
  tr.appendChild(tdValor);

  const tdSituacao = criarElemento('td');
  tdSituacao.setAttribute('data-label', 'Situação');
  const celulaSituacao = criarElemento('div', 'item-textos');
  celulaSituacao.appendChild(etiquetaSituacao(linha.status));
  if (linha.status === 'paid' && linha.paid_at) {
    celulaSituacao.appendChild(criarElemento('span', 'item-secundario',
      `Pago em ${dataHoraBR(linha.paid_at)}`));
  }
  tdSituacao.appendChild(celulaSituacao);
  tr.appendChild(tdSituacao);

  const tdAcao = criarElemento('td');
  tdAcao.setAttribute('data-label', 'Ação');
  tdAcao.appendChild(criarBotaoAcao(linha));
  tr.appendChild(tdAcao);

  return tr;
}

/** Botão da ação individual (Pagar / Reverter), estado conforme a linha. */
function criarBotaoAcao(linha) {
  const pago = linha.status === 'paid';
  const botao = criarElemento('button', pago ? 'botao-fantasma botao-pequeno' : 'botao botao-pequeno');
  botao.type = 'button';
  botao.textContent = pago ? 'Reverter' : 'Marcar paga';
  botao.setAttribute('aria-label',
    (pago ? 'Reverter pagamento da parcela ' : 'Marcar paga — parcela ') +
    (linha.installment_number ? `${linha.installment_number}/${linha.installments_total}` : linha.title));

  if (emAndamento.has(linha.id)) {
    botao.disabled = true;
    botao.setAttribute('aria-busy', 'true');
  }

  botao.addEventListener('click', () => {
    if (emAndamento.has(linha.id)) return; // anti clique duplo
    if (pago) {
      abrirModalReversao(linha);            // reversão pede confirmação
    } else {
      aplicarPagamento(linha, true);        // pagar: ação direta, confirmada pelo banco
    }
  });

  return botao;
}

/** Substitui o botão da linha mantendo o estado de carregamento. */
function atualizarBotaoLinha(parcelaId) {
  const linha = linhasAtuais.find((l) => l.id === parcelaId);
  const tr = el.corpo.querySelector(`tr[data-parcela-id="${parcelaId}"]`);
  if (!linha || !tr) return;
  const celulaAcao = tr.querySelector('td[data-label="Ação"]');
  if (!celulaAcao) return;
  celulaAcao.innerHTML = '';
  celulaAcao.appendChild(criarBotaoAcao(linha));
}

/* -----------------------------------------------------------------------------
 * Pagamento / reversão (uma parcela por vez, confirmado pela RPC)
 * --------------------------------------------------------------------------- */
async function aplicarPagamento(linha, pago) {
  if (emAndamento.has(linha.id)) return;
  emAndamento.add(linha.id);
  atualizarBotaoLinha(linha.id);

  try {
    const retorno = await parcelas.definirPagamento(linha.id, pago);

    // Atualiza SOMENTE esta linha com os dados retornados pelo banco.
    linha.status = retorno.status;
    linha.paid_at = retorno.paid_at;
    atualizarBotaoLinha(linha.id);

    const tr = el.corpo.querySelector(`tr[data-parcela-id="${linha.id}"]`);
    if (tr) {
      const celulaSituacao = tr.querySelector('td[data-label="Situação"] > div');
      if (celulaSituacao) {
        celulaSituacao.innerHTML = '';
        celulaSituacao.appendChild(etiquetaSituacao(retorno.status));
        if (retorno.status === 'paid' && retorno.paid_at) {
          celulaSituacao.appendChild(criarElemento('span', 'item-secundario',
            `Pago em ${dataHoraBR(retorno.paid_at)}`));
        }
      }
    }

    contadorResumo(); // indicadores recalculados dos dados reais

    if (retorno.changed === false) {
      criarToast('aviso', 'Essa parcela já estava nessa situação.');
    } else if (pago) {
      criarToast('sucesso',
        `Parcela marcada como paga. ${retorno.installments_pending} restante(s) nesta compra.`);
    } else {
      criarToast('sucesso', 'Pagamento revertido. A parcela voltou a ficar pendente.');
    }
  } catch (erro) {
    const traduzido = normalizarErro(erro);
    criarToast('erro', traduzido.message); // motivo real do banco, sem ocultar
  } finally {
    emAndamento.delete(linha.id);
    atualizarBotaoLinha(linha.id);
  }
}

/* -----------------------------------------------------------------------------
 * Modal de confirmação de reversão
 * --------------------------------------------------------------------------- */
function abrirModalReversao(linha) {
  parcelaEmReversao = linha;
  el.reverterResumo.textContent =
    `Reverter o pagamento da parcela ${linha.installment_number || ''}` +
    `${linha.installments_total ? '/' + linha.installments_total : ''} de ` +
    `“${linha.title}” (${formatarMoeda(linha.amount)}, paga em ${dataHoraBR(linha.paid_at)})?`;
  definirMensagemReverter('', '');
  ultimoFoco = document.activeElement;
  el.modalReverter.hidden = false;
  document.addEventListener('keydown', teclaEsc);
  el.btnCancelarReverter.focus();
}

function fecharModalReversao() {
  el.modalReverter.hidden = true;
  document.removeEventListener('keydown', teclaEsc);
  parcelaEmReversao = null;
  if (ultimoFoco && typeof ultimoFoco.focus === 'function') ultimoFoco.focus();
}

function teclaEsc(evento) {
  if (evento.key === 'Escape' && !el.modalReverter.hidden) fecharModalReversao();
}

function definirMensagemReverter(tipo, texto) {
  el.mensagemReverter.className = `mensagem mensagem-${tipo}`;
  el.mensagemReverter.textContent = texto || '';
  el.mensagemReverter.hidden = !texto;
}

async function confirmarReversao() {
  if (!parcelaEmReversao) return;
  const linha = parcelaEmReversao;
  el.btnConfirmarReverter.disabled = true;
  el.btnConfirmarReverter.setAttribute('aria-busy', 'true');
  try {
    await aplicarPagamento(linha, false);
    fecharModalReversao();
  } finally {
    el.btnConfirmarReverter.disabled = false;
    el.btnConfirmarReverter.removeAttribute('aria-busy');
  }
}

/* -----------------------------------------------------------------------------
 * Banner ?compra=<expense_id>
 * --------------------------------------------------------------------------- */
async function carregarBannerCompra(expenseId) {
  const { compra, parcelas: lista, divida } = await gastos.obter(expenseId);
  el.compraTitulo.textContent = compra.description;
  const partes = [dataBR(compra.purchase_date), formatarMoeda(compra.total_amount)];
  if (divida && divida.company) partes.push(divida.company);
  partes.push(`${compra.installments_count} parcela(s)`);
  el.compraInfo.textContent = partes.join(' · ');
  el.compraSituacao.innerHTML = '';
  const pagas = lista.filter((p) => p.status === 'paid').length;
  const situacao = pagas === 0 ? 'pending' : pagas === lista.length ? 'paid' : 'partial';
  const rotulos = { pending: 'Pendente', partial: 'Parcialmente paga', paid: 'Quitada' };
  const classes = { pending: 'etiqueta-pendente', partial: 'etiqueta-parcial', paid: 'etiqueta-pago' };
  el.compraSituacao.appendChild(
    criarElemento('span', `etiqueta ${classes[situacao]}`,
      `${rotulos[situacao]} · ${pagas}/${lista.length} parcela(s) paga(s)`));
  el.banner.hidden = false;
  el.formFiltros.hidden = true; // modo compra: filtros gerais fora de cena
}

/* -----------------------------------------------------------------------------
 * Eventos e inicialização
 * --------------------------------------------------------------------------- */
/* -----------------------------------------------------------------------------
 * Link Admin — exibido SOMENTE quando perfil.role === 'admin' (dado real do
 * banco via requireAuth). A exibição é apenas UX: a autorização real está nas
 * RPCs admin_* e nas policies is_admin() — página admin.html na Fase 7-H.
 * --------------------------------------------------------------------------- */
function adicionarLinkAdmin(perfil) {
  // A marcação e a injeção ficam em js/navegacao.js (comportamento compartilhado).
  if (typeof window !== 'undefined' && typeof window.cgAdicionarLinkAdmin === 'function') {
    window.cgAdicionarLinkAdmin(perfil);
  }
}

function habilitarControles() {
  document.querySelectorAll('[data-aguardando="js/parcelas.js"]').forEach((botao) => {
    botao.disabled = false;
    botao.removeAttribute('data-aguardando');
  });
}

function registrarEventos() {
  el.filtroPeriodo.addEventListener('change', () => {
    aplicarPeriodo(el.filtroPeriodo.value);
    carregarParcelas();
  });

  el.filtroStatus.addEventListener('change', carregarParcelas);

  // Datas manuais: se não batem com nenhum atalho, vira "Personalizado".
  el.filtroDe.addEventListener('change', () => {
    el.filtroPeriodo.value = atalhoDoPeriodoAtual();
    carregarParcelas();
  });

  el.filtroAte.addEventListener('change', () => {
    el.filtroPeriodo.value = atalhoDoPeriodoAtual();
    carregarParcelas();
  });

  el.filtroOrdem.addEventListener('change', carregarParcelas);

  el.btnLimpar.addEventListener('click', () => {
    el.filtroStatus.value = '';
    el.filtroPeriodo.value = 'mes-atual';
    aplicarPeriodo('mes-atual');
    el.filtroOrdem.value = 'asc';
    carregarParcelas();
  });

  el.btnConfirmarReverter.addEventListener('click', confirmarReversao);
  el.btnCancelarReverter.addEventListener('click', fecharModalReversao);
  el.modalReverter.addEventListener('click', (evento) => {
    if (evento.target === el.modalReverter) fecharModalReversao();
  });

  el.btnTema.addEventListener('click', () => {
    aplicarTema(temaEfetivo() === 'escuro' ? 'claro' : 'escuro');
  });
  el.btnSair.addEventListener('click', () => logout('login.html'));

  el.btnTentar.addEventListener('click', () => {
    if (acaoRecuperacao === 'login') {
      logout('login.html');
    } else {
      acaoRecuperacao = 'repetir';
      carregarParcelas();
    }
  });
}

(async function iniciarParcelas() {
  try {
    const conta = await requireAuth();
    if (!conta) return; // redirecionado ao login ou conta inativa

    el.nome.textContent = conta.perfil.full_name || conta.perfil.email || 'Usuário';
    el.papel.textContent = conta.perfil.role === 'admin' ? 'Administrador' : 'Conta pessoal';
    el.inicial.textContent = (el.nome.textContent.trim()[0] || '?').toUpperCase();
    el.chip.hidden = false;
    adicionarLinkAdmin(conta.perfil);

    habilitarControles();
    atualizarBotaoTema();
    registrarEventos();

    // Padrão: a agenda abre no mês atual.
    el.filtroPeriodo.value = 'mes-atual';
    aplicarPeriodo('mes-atual');

    // Modo ?compra=<expense_id>: valida uuid e filtra para a compra.
    const params = new URLSearchParams(window.location.search);
    const compra = params.get('compra');
    if (compra && /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(compra)) {
      modoCompraId = compra;
      el.subtituloPagina.textContent = 'Parcelas de uma compra específica.';
      try {
        await carregarBannerCompra(compra);
      } catch (erro) {
        // Compra inexistente/de outro usuário: banner não abre, agenda fica vazia.
        modoCompraId = null;
        el.formFiltros.hidden = false;
        criarToast('erro', normalizarErro(erro).message);
      }
    } else {
      // Modo geral: os filtros da agenda ficam visíveis (a agenda abre no mês
      // atual e o usuário pode ampliar a janela ou filtrar por situação).
      el.formFiltros.hidden = false;
      if (compra) {
        el.subtituloPagina.textContent = 'Identificador de compra inválido — exibindo todas as parcelas.';
      }
    }

<<<<<<< HEAD
=======
<<<<<<< HEAD
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
    // Agenda e competências vêm de consultas independentes: buscar em paralelo
    // encurta a espera até a tela ficar completa.
    await Promise.all([
      carregarParcelas(),
      carregarCompetenciasMes()
    ]);
<<<<<<< HEAD
=======
=======
    await carregarParcelas();
    await carregarCompetenciasMes();
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
  } catch (erro) {
    const traduzido = normalizarErro(erro);
    acaoRecuperacao = 'repetir';
    el.erroMensagem.textContent = traduzido.message;
    el.erroGlobal.hidden = false;
  }
})();
