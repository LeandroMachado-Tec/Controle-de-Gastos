/**
 * js/api.js
 * =============================================================================
 * CONTROLE DE GASTOS — Camada de acesso a dados (Fase 5-B).
 *
 * PRINCÍPIO
 *   Camada FINA sobre os contratos REAIS do banco (database/functions.sql e
 *   database/schema.sql). Nenhuma regra financeira é reimplementada como
 *   autoridade: a divisão de parcelas, a âncora de vencimento e as validações
 *   pertencem às RPCs/constraints. A prévia em JavaScript (preverParcelas)
 *   existe apenas para UX e replica EXATAMENTE public.split_amount e
 *   public.add_months_clamped — o banco continua validando no COMMIT.
 *
 * CONTRATOS UTILIZADOS (conferidos em disco)
 *   RPC create_expense_with_installments(p_payload jsonb)
 *      payload: description, place, purchase_date, total_amount,
 *               installments_count (1..12), first_due_date, debt_id?, idempotency_key
 *      retorno: { expense_id, duplicated, installments:[{number,amount,due_date}],
 *                 installments_total, total_amount, first_due_date, last_due_date }
 *   RPC update_expense(p_id uuid, p_payload jsonb) — bloqueia alteração de
 *      valor/parcelamento/vencimento com parcelas pagas
 *   RPC delete_expense(p_id uuid) — snapshot no histórico + cascade
 *   RPC set_installment_paid(p_id uuid, p_paid boolean) — UMA parcela por vez;
 *      retorno { id, expense_id, status, paid_at, changed, installments_paid,
 *                installments_pending, pending_amount, overall_status }
 *   View v_expense_summary — por compra: installments_paid/pending, paid_amount,
 *      pending_amount, next_due_date, overall_status ('paid'|'partial'|'pending')
 *   View v_agenda — colunas: kind, id, due_date, status, amount, title,
 *      subtitle, category_name, installment_number, installments_total,
 *      expense_id, debt_id (kind = 'expense_installment' nas parcelas)
 *   Tabelas: expenses, expense_installments, debts, categories
 *
 * RECURSOS NOVOS (database/migrations/001_pagamento_faturas_termo.sql)
 *   ✅ Migração APLICADA no Supabase em 04/12/2026.
 *   • Forma de pagamento do gasto — expenses.payment_method
 *     ('pix'|'debito'|'credito'|'dinheiro'|NULL). Pix, débito e dinheiro são
 *     à vista: o gasto entra JÁ PAGO (as parcelas são marcadas como pagas
 *     pelo banco). Crédito entra pendente.
 *   • Dia de fechamento da fatura — debts.closing_day (1..31, opcional).
 *     Permite saber em qual fatura (parcela) do cartão a compra cai:
 *     compra até o dia de fechamento entra na fatura que vence no mês
 *     seguinte; compra depois do fechamento entra na fatura seguinte.
 *   • Prazo da dívida — debts.term_count + debts.term_unit
 *     ('months'|'years'). Limita quantas competências são geradas.
 *   • RPCs novas (wrappers ADITIVOS sobre as RPCs já existentes):
 *       create_expense_with_payment(p_payload jsonb)
 *       update_expense_with_payment(p_id uuid, p_payload jsonb)
 *       create_debt_full(p_payload jsonb)
 *       update_debt_full(p_id uuid, p_payload jsonb)
 *       ensure_occurrences_bounded(p_debt_id uuid, p_until date)
 *       card_invoice_due_date(p_purchase_date date, p_closing_day int,
 *                             p_due_day int) returns date
 *     Os wrappers NÃO alteram o corpo das RPCs originais: eles as chamam e
 *     complementam o resultado. Por isso este módulo cai automaticamente
 *     para a RPC antiga quando a migração ainda não foi aplicada no banco
 *     (o app funciona antes e depois da migração).
 *
 * SEGURANÇA
 *   Toda leitura/escrita passa pela RLS (user_id = auth.uid()) e pelas RPCs
 *   SECURITY DEFINER — este módulo nunca usa chaves privilegiadas.
 * =============================================================================
 */

import { callRpc, normalizarErro, obterCliente } from './supabase.js';

/* -----------------------------------------------------------------------------
 * Utilidades internas (inteiros de centavos — sem ponto flutuante)
 * --------------------------------------------------------------------------- */

/** Converte texto "R$ 1.234,56" / "1234.56" em centavos inteiros (ou null). */
export function paraCentavos(texto) {
  const limpo = String(texto ?? '')
    .replace(/\s/g, '')
    .replace(/r\$/gi, '')
    .replace(/\./g, (m, offset, s) => (s.indexOf(',') > -1 ? '' : m)) // 1.234,56 → 1234,56
    .replace(',', '.');
  if (!/^\d+(\.\d{1,2})?$/.test(limpo)) return null;
  const [reais, decimos = ''] = limpo.split('.');
  return Number(reais) * 100 + Number((decimos + '00').slice(0, 2));
}

/** Centavos → número em reais para envio à RPC (que normaliza com money()). */
export function centavosParaNumero(centavos) {
  return (Number(centavos) || 0) / 100;
}

/** UUID v4 para idempotência (regra 17: envio repetido não duplica). */
export function gerarChaveIdempotencia() {
  if (window.crypto && typeof window.crypto.randomUUID === 'function') {
    return window.crypto.randomUUID();
  }
  // Fallback (navegadores antigos): UUID v4 via getRandomValues
  const bytes = window.crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 0x0f) | 0x40;
  bytes[8] = (bytes[8] & 0x3f) | 0x80;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

const ehUuid = (valor) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(String(valor || ''));

/* -----------------------------------------------------------------------------
 * PRÉVIA DE PARCELAS (espelho exato de split_amount + add_months_clamped)
 * Autoridade final: constraint trigger no banco (soma = total, qtde = N).
 * --------------------------------------------------------------------------- */

/** Último dia do mês (1-based), trata anos bissextos. */
export function ultimoDiaDoMes(ano, mes) {
  return new Date(Date.UTC(ano, mes, 0)).getUTCDate();
}

/**
 * Soma meses preservando o DIA ÂNCORA (ex.: 31/01 → 28/02 → 31/03).
 * Idêntico a public.add_months_clamped (functions.sql).
 */
export function somarMesesComAncora(primeiroVencimentoISO, meses) {
  const [ano0, mes0, dia0] = String(primeiroVencimentoISO).split('-').map(Number);
  if (!ano0 || !mes0 || !dia0) return null;
  const totalMeses = (mes0 - 1) + meses;
  const ano = ano0 + Math.floor(totalMeses / 12);
  const mes = (totalMeses % 12) + 1;
  const dia = Math.min(dia0, ultimoDiaDoMes(ano, mes));
  return `${ano}-${String(mes).padStart(2, '0')}-${String(dia).padStart(2, '0')}`;
}

/**
 * Divide um total (em centavos) em N parcelas inteiras de centavos.
 * Idêntico a public.split_amount: o resto vai 1 centavo por parcela,
 * começando da primeira — a soma é EXATAMENTE o total.
 */
export function dividirEmCentavos(centavos, quantidade) {
  const total = Number(centavos) || 0;
  const n = Number(quantidade) || 1;
  if (total <= 0 || n < 1) return [];
  const base = Math.floor(total / n);
  const resto = total % n;
  const partes = [];
  for (let i = 1; i <= n; i++) {
    partes.push(base + (i <= resto ? 1 : 0));
  }
  return partes;
}

/**
 * Prévia para o formulário: [{numero, valor, vencimento}] + somaCentavos.
 * @param {number} centavosTotal      total em centavos (inteiro)
 * @param {number} quantidade         1..12
 * @param {string} primeiroVencimento 'YYYY-MM-DD'
 */
export function preverParcelas(centavosTotal, quantidade, primeiroVencimento) {
  const partes = dividirEmCentavos(centavosTotal, quantidade);
  if (!partes.length) return { parcelas: [], somaCentavos: 0 };
  const parcelas = partes.map((centavos, indice) => ({
    numero: indice + 1,
    centavos,
    valor: centavosParaNumero(centavos),
    vencimento: indice === 0
      ? primeiroVencimento
      : somarMesesComAncora(primeiroVencimento, indice)
  }));
  const somaCentavos = parcelas.reduce((total, p) => total + p.centavos, 0);
  return { parcelas, somaCentavos };
}

/* -----------------------------------------------------------------------------
 * FORMAS DE PAGAMENTO (novo contrato — database/migrations/001_*.sql)
 * 'avista' = dinheiro sai da conta na hora (gasto entra como já pago).
 * ----------------------------------------------------------------------------- */
export const FORMAS_PAGAMENTO = {
  pix:      { rotulo: 'Pix',      avista: true },
  debito:   { rotulo: 'Débito',   avista: true },
  dinheiro: { rotulo: 'Dinheiro', avista: true },
  credito:  { rotulo: 'Crédito',  avista: false }
};

export const FORMAS_PAGAMENTO_AVISTA = Object.keys(FORMAS_PAGAMENTO)
  .filter((chave) => FORMAS_PAGAMENTO[chave].avista);

/* -----------------------------------------------------------------------------
 * FALLBACK DE RPC (migração 001 ainda não aplicada no banco)
 * -----------------------------------------------------------------------------
 * As RPCs novas (wrappers) só existem depois que o SQL da migração for
 * executado no Supabase. Quando a função não existe, o PostgREST devolve
 * PGRST202 — nesse caso repetimos a chamada na RPC original, sem os campos
 * novos. Assim o app funciona nos dois estados do banco.
 * ----------------------------------------------------------------------------- */
export function rpcNaoEncontrada(erro) {
  const original = (erro && erro.erroOriginal) ? erro.erroOriginal : erro;
  const codigo = String((original && original.code) || '');
  const mensagem = String((original && original.message) || (erro && erro.message) || '');
  return codigo === 'PGRST202' ||
         /could not find the function/i.test(mensagem) ||
         /PGRST202/.test(mensagem);
}

/**
 * Chama a RPC nova; se ela ainda não existir no banco, repete na RPC antiga.
 * @returns {Promise<{dados: any, recursoNovo: boolean}>}
 */
async function rpcComFallback(nomeNovo, nomeAntigo, parametros, parametrosAntigos = parametros) {
  try {
    const dados = await callRpc(nomeNovo, parametros);
    recursos.marcar(true);
    return { dados, recursoNovo: true };
  } catch (erro) {
    if (!rpcNaoEncontrada(erro)) throw erro;
    recursos.marcar(false);
    return { dados: await callRpc(nomeAntigo, parametrosAntigos), recursoNovo: false };
  }
}

/* -----------------------------------------------------------------------------
 * RECURSOS EXTRAS DISPONÍVEIS NO BANCO
 * 'extras' = colunas/RPCs da migração 001 já aplicadas no banco.
 * ----------------------------------------------------------------------------- */
export const recursos = {
  _extras: null, // null = ainda não verificado
  marcar(valor) { this._extras = Boolean(valor); },
  /** true quando a migração 001 já está aplicada (campos novos graváveis). */
  async extrasDisponiveis() {
    if (this._extras !== null) return this._extras;
    try {
      const client = await obterCliente();
      const { error } = await client.from('expenses').select('id, payment_method').limit(1);
      this._extras = !error;
    } catch (_erro) {
      this._extras = false;
    }
    return this._extras;
  }
};

/* -----------------------------------------------------------------------------
 * VENCIMENTO DA FATURA DE CARTÃO
 * Espelho exato de public.card_invoice_due_date(...) (database/migrations/001).
 *   • fecha no dia C (ajustado ao último dia do mês);
 *   • compra até o fechamento entra na fatura que vence no mês SEGUINTE;
 *   • compra depois do fechamento entra na fatura seguinte (vence 2 meses depois).
 * A palavra final continua sendo do banco: este cálculo é PRÉVIA/UX.
 * --------------------------------------------------------------------------- */
export function vencimentoFaturaCartao(dataCompraISO, diaFechamento, diaVencimento) {
  const compra = String(dataCompraISO || '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(compra)) return null;
  const fechamento = Number(diaFechamento);
  const vencimento = Number(diaVencimento);
  if (!Number.isInteger(fechamento) || fechamento < 1 || fechamento > 31) return null;
  if (!Number.isInteger(vencimento) || vencimento < 1 || vencimento > 31) return null;

  const ano = Number(compra.slice(0, 4));
  const mes = Number(compra.slice(5, 7));

  // Fechamento no mês da compra (dia C, limitado ao último dia do mês).
  const diaFechamentoReal = Math.min(fechamento, ultimoDiaDoMes(ano, mes));
  let dataFechamento = `${ano}-${String(mes).padStart(2, '0')}-${String(diaFechamentoReal).padStart(2, '0')}`;

  // Compra posterior ao fechamento entra na fatura seguinte.
  if (compra > dataFechamento) {
    dataFechamento = somarMesesComAncora(dataFechamento, 1);
  }

  // Vencimento: dia D no mês seguinte ao fechamento.
  const anoFech = Number(dataFechamento.slice(0, 4));
  const mesFech = Number(dataFechamento.slice(5, 7));
  const diaVencimentoReal = Math.min(vencimento, ultimoDiaDoMes(anoFech, mesFech));
  const ancoraVencimento =
    `${anoFech}-${String(mesFech).padStart(2, '0')}-${String(diaVencimentoReal).padStart(2, '0')}`;

  return somarMesesComAncora(ancoraVencimento, 1);
}

/* -----------------------------------------------------------------------------
 * GASTOS
 * --------------------------------------------------------------------------- */
const COLUNAS_RESUMO = [
  'expense_id', 'debt_id', 'description', 'place', 'purchase_date',
  'total_amount', 'installments_count', 'installments_created',
  'installments_paid', 'installments_pending', 'paid_amount',
  'pending_amount', 'next_due_date', 'overall_status', 'created_at'
].join(', ');

const CAMPOS_ORDENACAO = new Set([
  'purchase_date', 'total_amount', 'next_due_date', 'overall_status', 'created_at'
]);

/**
 * Acrescenta a forma de pagamento (expenses.payment_method) às linhas do
 * resumo. A coluna pode ainda não existir (antes da migração 001) — nesse
 * caso a lista segue sem essa informação, sem quebrar a tela.
 */
async function anexarFormasPagamento(linhas) {
  if (!Array.isArray(linhas) || !linhas.length) return;
  const ids = linhas.map((l) => l.expense_id).filter(Boolean);
  if (!ids.length) return;

  const client = await obterCliente();
  const mapa = new Map();
  // Lotes de 50: o filtro .in() vira query string e não pode ficar enorme.
  for (let i = 0; i < ids.length; i += 50) {
    const lote = ids.slice(i, i + 50);
    const { data, error } = await client
      .from('expenses')
      .select('id, payment_method')
      .in('id', lote);
    if (error) return; // coluna ainda inexistente — segue sem a informação
    (data || []).forEach((linha) => mapa.set(linha.id, linha.payment_method));
  }
  linhas.forEach((linha) => {
    linha.payment_method = mapa.get(linha.expense_id) || null;
  });
}

export const gastos = {
  /**
   * Lista compras do usuário com resumo financeiro.
   * @param {object} opcoes { busca, status ('paid'|'partial'|'pending'),
   *                          ordem ('purchase_date'|'total_amount'|'next_due_date'|
   *                          'overall_status'|'created_at'), direcao ('asc'|'desc'),
   *                          limite }
   */
  async listar(opcoes = {}) {
    try {
      const client = await obterCliente();
      let consulta = client
        .from('v_expense_summary')
        .select(COLUNAS_RESUMO);

      if (opcoes.busca && String(opcoes.busca).trim()) {
        const termo = String(opcoes.busca).trim().slice(0, 60).replace(/["\\]/g, '');
        consulta = consulta.or(`description.ilike."*${termo}*",place.ilike."*${termo}*"`);
      }
      if (opcoes.status && ['paid', 'partial', 'pending'].includes(opcoes.status)) {
        consulta = consulta.eq('overall_status', opcoes.status);
      }
      // Filtro por mês da compra (v_expense_summary.purchase_date).
      if (opcoes.de) consulta = consulta.gte('purchase_date', opcoes.de);
      if (opcoes.ate) consulta = consulta.lte('purchase_date', opcoes.ate);

      const campo = CAMPOS_ORDENACAO.has(opcoes.ordem) ? opcoes.ordem : 'purchase_date';
      const direcao = opcoes.direcao === 'asc' ? 'asc' : 'desc';
      consulta = consulta.order(campo, { ascending: direcao === 'asc', nullsFirst: false });

      const limite = Math.min(Math.max(Number(opcoes.limite) || 100, 1), 200);
      consulta = consulta.limit(limite);

      const { data, error } = await consulta;
      if (error) throw normalizarErro(error);
      const linhas = data || [];
      await anexarFormasPagamento(linhas);
      return linhas;
    } catch (erro) {
      throw erro instanceof Error && erro.name === 'ErroApp' ? erro : normalizarErro(erro);
    }
  },

  /** Uma compra + suas parcelas (todas com RLS do próprio usuário). */
  async obter(id) {
    if (!ehUuid(id)) throw normalizarErro(new Error('Compra inválida.'));
    try {
      const client = await obterCliente();

      // payment_method só existe depois da migração 001 — se a coluna ainda
      // não existir no banco, repetimos a consulta sem ela.
      let compra = null;
      let erroCompra = null;
      ({ data: compra, error: erroCompra } = await client
        .from('expenses')
        .select('id, debt_id, description, place, purchase_date, total_amount, installments_count, first_due_date, created_at, payment_method')
        .eq('id', id)
        .maybeSingle());
      if (erroCompra) {
        ({ data: compra, error: erroCompra } = await client
          .from('expenses')
          .select('id, debt_id, description, place, purchase_date, total_amount, installments_count, first_due_date, created_at')
          .eq('id', id)
          .maybeSingle());
      }
      if (erroCompra) throw normalizarErro(erroCompra);
      if (!compra) throw normalizarErro(new Error('Compra não encontrada.'));

      const { data: parcelas, error: erroParcelas } = await client
        .from('expense_installments')
        .select('id, installment_number, installments_total, amount, due_date, status, paid_at')
        .eq('expense_id', id)
        .order('installment_number', { ascending: true });
      if (erroParcelas) throw normalizarErro(erroParcelas);

      let divida = null;
      if (compra.debt_id) {
        const { data: dadosDivida, error: erroDivida } = await client
          .from('debts')
          .select('id, company, category_id, status')
          .eq('id', compra.debt_id)
          .maybeSingle();
        if (erroDivida) throw normalizarErro(erroDivida);
        divida = dadosDivida || null;
      }

      return { compra, parcelas: parcelas || [], divida };
    } catch (erro) {
      throw erro instanceof Error && erro.name === 'ErroApp' ? erro : normalizarErro(erro);
    }
  },

  /**
   * Cria a compra + parcelas via RPC transacional (regra 17: idempotência).
   * @param {object} dados { description, place, purchase_date, total_amount,
   *                         installments_count, first_due_date, debt_id,
   *                         payment_method }
   * @param {string} chaveIdempotencia uuid gerado no cliente
   */
  async criar(dados, chaveIdempotencia) {
    const base = {
      description: String(dados.description || '').trim(),
      place: dados.place ? String(dados.place).trim() : null,
      purchase_date: dados.purchase_date,
      total_amount: centavosParaNumero(dados.total_amount_centavos),
      installments_count: Number(dados.installments_count) || 1,
      first_due_date: dados.first_due_date,
      debt_id: dados.debt_id || null,
      idempotency_key: chaveIdempotencia || gerarChaveIdempotencia()
    };
    const forma = FORMAS_PAGAMENTO[dados.payment_method] ? dados.payment_method : null;
    const completo = { ...base, payment_method: forma };

    // RPC nova: grava a forma de pagamento e marca a compra como PAGA quando
    // ela é à vista (Pix/débito/dinheiro). Sem a migração 001 aplicada, o
    // app cai na RPC original — o gasto é criado, mas a forma de pagamento
    // ainda não é gravada.
    const { dados: retorno } = await rpcComFallback(
      'create_expense_with_payment',
      'create_expense_with_installments',
      { p_payload: completo },
      { p_payload: base }
    );
    return retorno;
  },

  /**
   * Edita a compra. payload: description, place, purchase_date, debt_id,
   * payment_method e, quando não houver parcela paga: total_amount,
   * installments_count, first_due_date (a RPC regera as parcelas).
   */
  async atualizar(id, payload) {
    if (!ehUuid(id)) throw normalizarErro(new Error('Compra inválida.'));
    const base = { ...payload };
    delete base.payment_method;
    const { dados } = await rpcComFallback(
      'update_expense_with_payment',
      'update_expense',
      { p_id: id, p_payload: payload },
      { p_id: id, p_payload: base }
    );
    return dados;
  },

  async excluir(id) {
    if (!ehUuid(id)) throw normalizarErro(new Error('Compra inválida.'));
    return callRpc('delete_expense', { p_id: id });
  }
};

/* -----------------------------------------------------------------------------
 * PARCELAS
 * --------------------------------------------------------------------------- */
export const parcelas = {
  /**
   * Agenda de parcelas (v_agenda) com filtros reais suportados pelo banco.
   * @param {object} opcoes { status ('pending'|'paid'), de ('YYYY-MM-DD'),
   *                          ate ('YYYY-MM-DD'), limite, ordem ('asc'|'desc') }
   */
  async listar(opcoes = {}) {
    try {
      const client = await obterCliente();
      let consulta = client
        .from('v_agenda')
        .select('id, kind, due_date, status, amount, paid_at, title, subtitle, category_name, installment_number, installments_total, expense_id, debt_id')
        .eq('kind', 'expense_installment');

      if (opcoes.status === 'pending' || opcoes.status === 'paid') {
        consulta = consulta.eq('status', opcoes.status);
      }
      if (opcoes.de) consulta = consulta.gte('due_date', opcoes.de);
      if (opcoes.ate) consulta = consulta.lte('due_date', opcoes.ate);

      const direcao = opcoes.ordem === 'desc' ? 'desc' : 'asc';
      consulta = consulta.order('due_date', { ascending: direcao === 'asc' });

      const limite = Math.min(Math.max(Number(opcoes.limite) || 100, 1), 300);
      consulta = consulta.limit(limite);

      const { data, error } = await consulta;
      if (error) throw normalizarErro(error);
      return data || [];
    } catch (erro) {
      throw erro instanceof Error && erro.name === 'ErroApp' ? erro : normalizarErro(erro);
    }
  },

  /** Parcelas de UMA compra (tela de detalhe/edição). */
  async listarPorCompra(expenseId) {
    if (!ehUuid(expenseId)) throw normalizarErro(new Error('Compra inválida.'));
    const client = await obterCliente();
    const { data, error } = await client
      .from('expense_installments')
      .select('id, installment_number, installments_total, amount, due_date, status, paid_at')
      .eq('expense_id', expenseId)
      .order('installment_number', { ascending: true });
    if (error) throw normalizarErro(error);
    return data || [];
  },

  /**
   * Competências de dívida (v_agenda kind='debt_occurrence') numa janela de
   * vencimento. Usado pela tela de Parcelas — sempre limitado a um período.
   * @param {object} opcoes { de, ate, limite }
   */
  async listarCompetencias(opcoes = {}) {
    try {
      const client = await obterCliente();
      let consulta = client
        .from('v_agenda')
        .select('id, kind, due_date, status, amount, paid_at, title, subtitle, category_name, debt_id, reference_period, occurrence_id')
        .eq('kind', 'debt_occurrence');

      if (opcoes.de) consulta = consulta.gte('due_date', opcoes.de);
      if (opcoes.ate) consulta = consulta.lte('due_date', opcoes.ate);

      consulta = consulta.order('due_date', { ascending: true });
      const limite = Math.min(Math.max(Number(opcoes.limite) || 300, 1), 300);
      consulta = consulta.limit(limite);

      const { data, error } = await consulta;
      if (error) throw normalizarErro(error);
      return data || [];
    } catch (erro) {
      throw erro instanceof Error && erro.name === 'ErroApp' ? erro : normalizarErro(erro);
    }
  },

  /**
   * Marca UMA parcela como paga/pendente — RPC afeta somente essa linha
   * (nenhuma outra parcela é alterada).
   * @returns jsonb com totais atualizados da compra (para feedback imediato)
   */
  async definirPagamento(parcelaId, pago) {
    if (!ehUuid(parcelaId)) throw normalizarErro(new Error('Parcela inválida.'));
    if (typeof pago !== 'boolean') throw normalizarErro(new Error('Situação inválida.'));
    return callRpc('set_installment_paid', { p_id: parcelaId, p_paid: pago });
  },

  /**
   * Marca UMA competência de dívida como paga/pendente (RPC do banco).
   * Mesma RPC usada anteriormente na tela de Dívidas.
   */
  async definirPagamentoOcorrencia(ocorrenciaId, pago) {
    if (!ehUuid(ocorrenciaId)) throw normalizarErro(new Error('Competência inválida.'));
    if (typeof pago !== 'boolean') throw normalizarErro(new Error('Situação inválida.'));
    return callRpc('set_occurrence_paid', { p_id: ocorrenciaId, p_paid: pago });
  },

  /**
   * Atualiza valor e/ou vencimento de uma competência pendente
   * (RPC update_occurrence: p_id, p_amount, p_due_date).
   */
  async atualizarOcorrencia(ocorrenciaId, dados = {}) {
    if (!ehUuid(ocorrenciaId)) throw normalizarErro(new Error('Competência inválida.'));
    return callRpc('update_occurrence', {
      p_id: ocorrenciaId,
      p_amount: dados.amount ?? null,
      p_due_date: dados.due_date ?? null
    });
  }
};

/* -----------------------------------------------------------------------------
 * DÍVIDAS (seletor "Dívida relacionada" + tela de Dívidas)
 * --------------------------------------------------------------------------- */
export const dividas = {
  /**
   * Lista as dívidas do usuário com tudo que o app precisa:
   *   • dados do resumo (v_debt_summary): próximo vencimento, competências,
   *     gastos vinculados, atraso;
   *   • dados novos (debts): dia de fechamento da fatura e prazo (termo).
   * Os dados novos só existem depois da migração 001 — se a coluna ainda não
   * existir no banco, a lista segue sem eles (sem quebrar a tela).
   */
  async listar() {
    const client = await obterCliente();
    const { data, error } = await client
      .from('v_debt_summary')
      .select('debt_id, company, category_name, category_id, periodicity, amount, ' +
              'due_day, anchor_date, status, description, expenses_count, expenses_total, ' +
              'installments_paid, installments_pending, occurrences_count, occurrences_paid, ' +
              'occurrences_pending, next_due_date, overdue_count, overdue_amount')
      .order('company', { ascending: true });
    if (error) throw normalizarErro(error);

    const extras = await this.extras();
    return (data || []).map((linha) => {
      const extra = extras.get(linha.debt_id) || {};
      return {
        ...linha,
        id: linha.debt_id,
        closing_day: extra.closing_day === undefined ? null : extra.closing_day,
        term_count: extra.term_count === undefined ? null : extra.term_count,
        term_unit: extra.term_unit === undefined ? null : extra.term_unit
      };
    });
  },

  /** Colunas novas de public.debts (migração 001) — Map por id. */
  async extras() {
    const client = await obterCliente();
    let resposta = await client
      .from('debts')
      .select('id, closing_day, term_count, term_unit');
    if (resposta.error) {
      // Banco ainda sem a migração 001: lê apenas o id.
      resposta = await client.from('debts').select('id');
    }
    const mapa = new Map();
    if (!resposta.error && Array.isArray(resposta.data)) {
      resposta.data.forEach((linha) => mapa.set(linha.id, linha));
    }
    return mapa;
  },

  /**
   * Cria a dívida (RPC nova grava o prazo e o dia de fechamento; a RPC
   * original cria a dívida e gera as competências).
   */
  async criar(payload) {
    const base = { ...payload };
    delete base.term_count;
    delete base.term_unit;
    delete base.closing_day;
    const completo = { ...payload };
    const { dados } = await rpcComFallback(
      'create_debt_full',
      'create_debt',
      { p_payload: completo },
      { p_payload: base }
    );
    return dados;
  },

  /** Atualiza a dívida (inclui prazo e dia de fechamento quando vierem). */
  async atualizar(id, payload) {
    if (!ehUuid(id)) throw normalizarErro(new Error('Dívida inválida.'));
    const base = { ...payload };
    delete base.term_count;
    delete base.term_unit;
    delete base.closing_day;
    const { dados } = await rpcComFallback(
      'update_debt_full',
      'update_debt',
      { p_id: id, p_payload: payload },
      { p_id: id, p_payload: base }
    );
    return dados;
  },

  /** Gera competências futuras — respeitando o prazo definido na dívida. */
  async gerarCompetencias(id, ate = null) {
    if (!ehUuid(id)) throw normalizarErro(new Error('Dívida inválida.'));
    const { dados } = await rpcComFallback(
      'ensure_occurrences_bounded',
      'ensure_occurrences',
      { p_debt_id: id, p_until: ate },
      { p_debt_id: id, p_until: ate }
    );
    return dados;
  },

  /**
   * IDs das dívidas que têm valor real OU gasto vinculado.
   * Regra da tela de Parcelas: competências de dívida sem valor e sem gasto
   * não aparecem. Ao cadastrar valor (amount) ou vincular um gasto, a dívida
   * entra no conjunto e as competências passam a ser exibidas; ao remover o
   * valor e excluir os gastos, ela sai e as competências somem.
   * @returns {Promise<Set<string>>}
   */
  async idsComValor() {
    const client = await obterCliente();
    const { data, error } = await client
      .from('v_debt_summary')
      .select('debt_id, amount, expenses_count, expenses_total');
    if (error) throw normalizarErro(error);
    return new Set(
      (data || [])
        .filter((linha) =>
          (Number(linha.amount) || 0) > 0 ||
          (Number(linha.expenses_count) || 0) > 0 ||
          (Number(linha.expenses_total) || 0) > 0)
        .map((linha) => linha.debt_id)
    );
  }
};

/* -----------------------------------------------------------------------------
 * PAINEL — agregados globais (independentes do período/filtros)
 * --------------------------------------------------------------------------- */
export const dashboard = {
  /**
   * Total pago × pendente considerando TODAS as parcelas e competências do
<<<<<<< HEAD
=======
<<<<<<< HEAD
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
   * usuário (sem recorte de período e sem os filtros da tela).
   *
   * A RPC dashboard_totals devolve esse agregado em `paid_vs_pending`
   * (soma de parcelas + competências, ignorando o período). Uma única
   * chamada substitui a leitura paginada de v_agenda — que baixava até
   * 1000 linhas por página só para somar no cliente.
<<<<<<< HEAD
=======
=======
   * usuário (sem recorte de período). Fonte: v_agenda (mesma base usada pelo
   * gráfico do painel), com paginação para não depender do limite do PostgREST.
   *
   * A soma é feita no cliente apenas para montar o gráfico; nenhuma regra
   * financeira é reinterpretada — cada linha traz amount/status já calculados
   * pelo banco.
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
   * @returns {Promise<{paid: number, pending: number}>}
   */
  async pagoPendenteTotal() {
    try {
<<<<<<< HEAD
=======
<<<<<<< HEAD
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
      const totais = await callRpc('dashboard_totals', {
        p_from: null,
        p_to: null,
        p_category_id: null,
        p_debt_id: null,
        p_status: null,
        p_company: null
      });
      const agregado = (totais && totais.paid_vs_pending) || {};
      return {
        paid: Number(agregado.paid) || 0,
        pending: Number(agregado.pending) || 0
      };
<<<<<<< HEAD
=======
=======
      const client = await obterCliente();
      const TAMANHO_PAGINA = 1000;
      let paid = 0;
      let pending = 0;

      for (let inicio = 0; ; inicio += TAMANHO_PAGINA) {
        const { data, error } = await client
          .from('v_agenda')
          .select('id, amount, status')
          .order('id', { ascending: true })
          .range(inicio, inicio + TAMANHO_PAGINA - 1);
        if (error) throw normalizarErro(error);

        const linhas = data || [];
        linhas.forEach((linha) => {
          const valor = Number(linha.amount) || 0;
          if (linha.status === 'paid') paid += valor;
          else if (linha.status === 'pending') pending += valor;
        });

        if (linhas.length < TAMANHO_PAGINA) break;
      }

      return { paid, pending };
>>>>>>> e6fa0e4e86dbf642fabb1a2ac7c00d54b55d0f1f
>>>>>>> e74ba0ecb190cc9b63de62a4e9170add20ddc385
    } catch (erro) {
      throw erro instanceof Error && erro.name === 'ErroApp' ? erro : normalizarErro(erro);
    }
  }
};

/* -----------------------------------------------------------------------------
 * CATEGORIAS (sistema + pessoais, com cache por sessão da página)
 * --------------------------------------------------------------------------- */
export const categorias = {
  _cache: null,
  async listar(forcar = false) {
    if (this._cache && !forcar) return this._cache;
    const client = await obterCliente();
    const { data, error } = await client
      .from('categories')
      .select('id, name, is_system')
      .order('is_system', { ascending: false })
      .order('name', { ascending: true });
    if (error) throw normalizarErro(error);
    this._cache = data || [];
    return this._cache;
  }
};

export default {
  gastos, parcelas, dividas, dashboard, categorias, recursos,
  FORMAS_PAGAMENTO, FORMAS_PAGAMENTO_AVISTA,
  paraCentavos, centavosParaNumero, preverParcelas, gerarChaveIdempotencia,
  dividirEmCentavos, somarMesesComAncora, ultimoDiaDoMes,
  vencimentoFaturaCartao, rpcNaoEncontrada
};
