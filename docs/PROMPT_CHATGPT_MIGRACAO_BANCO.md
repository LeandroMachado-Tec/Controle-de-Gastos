# Prompt pronto — Migração 001 do banco (Controle de Gastos 3.2)

> **Status:** ✅ **MIGRACAO APLICADA no Supabase em 04/12/2026** (projeto
> `pxsbyfpjetcwidxcoxze`). As colunas, as 10 funcoes e as 3 constraints existem;
> as 16 RPCs originais continuam intactas. Este prompt continua valido caso voce
> precise reaplicar a migracao em outro ambiente — ela e **idempotente**.

> **Como usar:** abra o ChatGPT (que tenha acesso ao Supabase — via MCP do
> Supabase, integração do editor, ou_exec SQL no Dashboard), cole o bloco
> **PROMPT** abaixo e envie. O SQL também está em
> `database/migrations/001_pagamento_faturas_termo.sql` (fonte oficial).
>
> Este arquivo é **gerado** a partir do `.sql`: o bloco de SQL entre os
> marcadores `<!-- SQL-APLICAR:INICIO -->

```sql
-- =============================================================================
-- database/migrations/001_pagamento_faturas_termo.sql
-- Controle de Gastos 3.2 — Forma de pagamento, fatura de cartão e prazo da dívida
-- =============================================================================
--
-- OBJETIVO
--   1. expenses.payment_method  → forma de pagamento do gasto
--        ('pix' | 'debito' | 'credito' | 'dinheiro' | NULL).
--        Pix, débito e dinheiro são à vista: o gasto entra JÁ PAGO.
--   2. debts.closing_day        → dia de fechamento da fatura (cartões, 1..31).
--        Permite saber em qual fatura/parcela cada compra cai.
--   3. debts.term_count +
--      debts.term_unit          → duração da dívida (N meses | N anos).
--        Limita quantas competências são geradas.
--
-- COMO ESTE SQL FOI ESCRITO (importante)
--   As RPCs novas são WRAPPERS ADITIVOS: elas CHAMAM as RPCs que já existem
--   (create_expense_with_installments, update_expense, create_debt, update_debt,
--   ensure_occurrences, set_installment_paid) e complementam o resultado.
--   O CORPO das RPCs originais NÃO é alterado — por isso este arquivo roda sem
--   depender do código-fonte delas e não quebra nada que já funciona.
--
--   Como o app (js/api.js) detecta PGRST202 (função inexistente), ele cai
--   automaticamente na RPC antiga: o front-end funciona ANTES e DEPOIS desta
--   migração. Depois de aplicada, os recursos novos passam a ser gravados.
--
-- ROBUSTEZ (auditoria de 04/12/2026 contra o banco real pxsbyfpjetcwidxcoxze)
--   • Assinaturas confirmadas ao vivo (erro 42501 = a função existe e os
--     nomes/aridade conferem; assinatura errada daria PGRST202/404):
--       create_expense_with_installments(p_payload jsonb)
--       update_expense(p_id uuid, p_payload jsonb)
--       create_debt(p_payload jsonb) · update_debt(p_id uuid, p_payload jsonb)
--       ensure_occurrences(p_debt_id uuid, p_until date)
--       set_installment_paid(p_id uuid, p_paid boolean)
--       add_months_clamped(p_date date, p_months int) → devolve date
--       split_amount(p_total_cents bigint, p_parts int) → devolve array
--   • O TIPO DE RETORNO dessas RPCs não pôde ser lido de fora (sem sessão) e
--     não pode ser assumido: por isso os wrappers capturam o resultado como
--     TEXTO (execute ... into record) e o interpretam com tolerância.
--     Assim o wrapper funciona com jsonb, uuid, integer, numeric ou void —
--     e, se não conseguir id de jeito nenhum, ainda usa a idempotency_key
--     (gastos) ou empresa+âncora (dívidas) para achar o registro criado.
--   • Nenhum helper depende de colunas que não existam: todas as colunas
--     usadas (user_id, created_at, idempotency_key, anchor_date, company,
--     status, due_date, reference_period) foram verificadas no banco real.
--
-- COMO APLICAR
--   Supabase Dashboard → SQL Editor → Novo SQL → cole este arquivo → Run.
--   (Ou: psql "$SUPABASE_DB_URL" -f database/migrations/001_pagamento_faturas_termo.sql)
--
-- O script é IDEMPOTENTE: pode ser executado mais de uma vez sem erro.
-- =============================================================================

begin;

-- =============================================================================
-- 1) COLUNAS NOVAS
-- =============================================================================

-- 1.1) Forma de pagamento do gasto -----------------------------------------
alter table public.expenses
  add column if not exists payment_method text;

alter table public.expenses
  drop constraint if exists expenses_payment_method_check;

alter table public.expenses
  add constraint expenses_payment_method_check
  check (payment_method is null or payment_method in ('pix', 'debito', 'credito', 'dinheiro'));

comment on column public.expenses.payment_method is
  'Forma de pagamento: pix, debito, credito ou dinheiro. NULL = não informado.';

-- 1.2) Dívida: dia de fechamento da fatura ----------------------------------
alter table public.debts
  add column if not exists closing_day integer;

alter table public.debts
  drop constraint if exists debts_closing_day_check;

alter table public.debts
  add constraint debts_closing_day_check
  check (closing_day is null or (closing_day >= 1 and closing_day <= 31));

comment on column public.debts.closing_day is
  'Dia (1..31) em que o cartão fecha a fatura. NULL = dívida sem fechamento definido.';

-- 1.3) Dívida: prazo / duração ----------------------------------------------
alter table public.debts
  add column if not exists term_count integer;

alter table public.debts
  add column if not exists term_unit text;

alter table public.debts
  drop constraint if exists debts_term_check;

alter table public.debts
  add constraint debts_term_check
  check (
    (term_count is null and term_unit is null)
    or
    (term_count is not null and term_count >= 1 and term_unit in ('months', 'years'))
  );

comment on column public.debts.term_count is
  'Quantidade de competências do prazo (unidade em term_unit). NULL = usa o padrão do sistema.';
comment on column public.debts.term_unit is
  'Unidade do prazo: months (meses) ou years (anos). NULL = usa o padrão do sistema.';


-- =============================================================================
-- 2) HELPERS DE CONVERSÃO (internos — toleram qualquer retorno das RPCs)
-- =============================================================================
-- _cg_try_jsonb('{"a":1}') → jsonb   |  _cg_try_jsonb('uuid-texto') → null
-- _cg_try_uuid('...')       → uuid   |  _cg_try_uuid('12')         → null
-- _cg_try_int('12')         → 12     |  _cg_try_int('{"a":1}')     → null
-- Nenhum deles levanta exceção: devolve NULL quando não dá para converter.

create or replace function public._cg_try_jsonb(p_texto text)
returns jsonb
language plpgsql
immutable
as $$
begin
  if p_texto is null or btrim(p_texto) = '' then
    return null;
  end if;
  begin
    return p_texto::jsonb;
  exception when others then
    return null;
  end;
end;
$$;

create or replace function public._cg_try_uuid(p_texto text)
returns uuid
language plpgsql
immutable
as $$
begin
  if p_texto is null or btrim(p_texto) = '' then
    return null;
  end if;
  begin
    return btrim(p_texto)::uuid;
  exception when others then
    return null;
  end;
end;
$$;

create or replace function public._cg_try_int(p_texto text)
returns integer
language plpgsql
immutable
as $$
begin
  if p_texto is null or btrim(p_texto) = '' then
    return null;
  end if;
  begin
    return round(btrim(p_texto)::numeric)::integer;
  exception when others then
    return null;
  end;
end;
$$;


-- =============================================================================
-- 3) FUNÇÃO PURA — vencimento da fatura de cartão
-- =============================================================================
-- Espelho exato de js/api.js → vencimentoFaturaCartao().
--   • o cartão fecha no dia p_closing_day (ajustado ao último dia do mês);
--   • compra ATÉ o fechamento entra na fatura que vence no mês SEGUINTE;
--   • compra DEPOIS do fechamento entra na fatura seguinte (vence 2 meses depois).
-- Não acessa tabela nenhuma: é pura, determinística e sem risco de segurança.
create or replace function public.card_invoice_due_date(
  p_purchase_date date,
  p_closing_day integer,
  p_due_day integer
)
returns date
language plpgsql
as $$
declare
  v_fechamento date;
  v_vencimento  date;
begin
  if p_purchase_date is null or p_closing_day is null or p_due_day is null then
    return null;
  end if;
  if p_closing_day < 1 or p_closing_day > 31 then return null; end if;
  if p_due_day < 1 or p_due_day > 31 then return null; end if;

  -- Fechamento no mês da compra (dia C, limitado ao último dia do mês).
  v_fechamento := make_date(
    extract(year from p_purchase_date)::int,
    extract(month from p_purchase_date)::int,
    least(p_closing_day,
      extract(day from (date_trunc('month', p_purchase_date::timestamp)
                        + interval '1 month - 1 day'))::int)
  );

  -- Compra depois do fechamento entra na fatura seguinte.
  if p_purchase_date > v_fechamento then
    v_fechamento := public.add_months_clamped(v_fechamento, 1);
  end if;

  -- Vencimento: dia D no mês seguinte ao fechamento.
  v_vencimento := make_date(
    extract(year from v_fechamento)::int,
    extract(month from v_fechamento)::int,
    least(p_due_day,
      extract(day from (date_trunc('month', v_fechamento::timestamp)
                        + interval '1 month - 1 day'))::int)
  );

  return public.add_months_clamped(v_vencimento, 1);
end;
$$;


-- =============================================================================
-- 4) AUXILIAR — aplica o prazo da dívida
-- =============================================================================
-- Remove as competências que ultrapassam o prazo (N meses / N anos a partir
-- da âncora). NUNCA remove as já pagas (histórico preservado).
create or replace function public.aplicar_prazo_divida(p_debt_id uuid)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_termo integer;
  v_unidade text;
  v_ancora date;
  v_limite date;
  v_removidos integer := 0;
begin
  select d.term_count, d.term_unit, d.anchor_date
    into v_termo, v_unidade, v_ancora
    from public.debts d
   where d.id = p_debt_id
     and d.user_id = auth.uid();

  if v_termo is null or v_ancora is null then
    return 0;
  end if;

  -- O limite é o ÚLTIMO vencimento dentro do prazo:
  --   mensal com N meses → âncora + (N-1) meses  (N competências: âncora + 0..N-1)
  --   anual  com N anos  → âncora + (N*12-1) meses (N competências: âncora + 0, 12, ...)
  if v_unidade = 'years' then
    v_limite := public.add_months_clamped(v_ancora::date, (v_termo * 12) - 1);
  else
    v_limite := public.add_months_clamped(v_ancora::date, v_termo - 1);
  end if;

  delete from public.debt_occurrences o
   where o.debt_id = p_debt_id
     and o.due_date > v_limite
     and o.status is distinct from 'paid';

  get diagnostics v_removidos = row_count;
  return v_removidos;
end;
$$;


-- =============================================================================
-- 5) WRAPPER — criar gasto com forma de pagamento
-- =============================================================================
-- Regra: Pix/débito/dinheiro → à vista → as parcelas nascem PAGAS.
create or replace function public.create_expense_with_payment(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_base    jsonb;
  v_reg     record;
  v_texto   text;
  v_obj     jsonb;
  v_id      uuid;
  v_forma   text;
  v_a_vista boolean := false;
  v_parcela record;
begin
  if auth.uid() is null then
    raise exception 'Sessão ausente.' using errcode = '42501';
  end if;

  v_forma := lower(coalesce(p_payload->>'payment_method', ''));
  if v_forma not in ('pix', 'debito', 'credito', 'dinheiro') then
    v_forma := null;
  end if;
  v_a_vista := (v_forma in ('pix', 'debito', 'dinheiro'));

  v_base := coalesce(p_payload, '{}'::jsonb) - 'payment_method';

  -- Chamada tolerante ao tipo de retorno da RPC original: o resultado é
  -- capturado como TEXTO (record -> text), sem exigir jsonb/uuid/integer.
  execute 'select public.create_expense_with_installments($1::jsonb)'
     into v_reg using v_base;
  if v_reg is not null then
    v_texto := v_reg::text;
  end if;
  v_obj := public._cg_try_jsonb(v_texto);

  -- 1) id veio no retorno da RPC original (jsonb com expense_id ou id)
  v_id := public._cg_try_uuid(coalesce(v_obj->>'expense_id', v_obj->>'id', ''));
  -- 2) retorno direto em uuid
  if v_id is null then
    v_id := public._cg_try_uuid(v_texto);
  end if;
  -- 3) idempotency_key (o app envia sempre) — não depende do retorno.
  --    A coluna é comparada como texto para funcionar com uuid OU text.
  if v_id is null and nullif(p_payload->>'idempotency_key', '') is not null then
    select e.id into v_id
      from public.expenses e
     where e.user_id = auth.uid()
       and e.idempotency_key::text = p_payload->>'idempotency_key'
     order by e.created_at desc
     limit 1;
  end if;

  if v_id is null then
    -- Sem id: devolve o resultado original (o app avisa que falta a migração).
    return coalesce(v_obj, jsonb_build_object('created', true));
  end if;

  update public.expenses
     set payment_method = v_forma
   where id = v_id
     and user_id = auth.uid();

  -- À vista: marca as parcelas como pagas (preserva o histórico).
  if v_a_vista then
    for v_parcela in
      select ei.id
        from public.expense_installments ei
       where ei.expense_id = v_id
         and ei.status is distinct from 'paid'
    loop
      perform public.set_installment_paid(v_parcela.id, true);
    end loop;
  end if;

  if v_obj is null then
    v_obj := jsonb_build_object('expense_id', v_id::text);
  elsif not (v_obj ? 'expense_id') then
    v_obj := v_obj || jsonb_build_object('expense_id', v_id::text);
  end if;
  return v_obj;
end;
$$;


-- =============================================================================
-- 6) WRAPPER — editar gasto com forma de pagamento
-- =============================================================================
create or replace function public.update_expense_with_payment(p_id uuid, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_base    jsonb;
  v_reg     record;
  v_texto   text;
  v_obj     jsonb;
  v_forma   text;
  v_antiga  text;
  v_parcela record;
begin
  if auth.uid() is null then
    raise exception 'Sessão ausente.' using errcode = '42501';
  end if;

  v_forma := lower(coalesce(p_payload->>'payment_method', ''));
  if v_forma not in ('pix', 'debito', 'credito', 'dinheiro') then
    v_forma := null;
  end if;

  v_base := coalesce(p_payload, '{}'::jsonb) - 'payment_method';

  execute 'select public.update_expense($1::uuid, $2::jsonb)'
     into v_reg using p_id, v_base;
  if v_reg is not null then
    v_texto := v_reg::text;
  end if;
  v_obj := public._cg_try_jsonb(v_texto);

  if p_payload ? 'payment_method' then
    -- Forma anterior (para saber se é preciso pagar ou estornar as parcelas).
    select e.payment_method into v_antiga
      from public.expenses e
     where e.id = p_id and e.user_id = auth.uid();

    update public.expenses
       set payment_method = v_forma
     where id = p_id
       and user_id = auth.uid();

    -- Passou a ser à vista → paga as parcelas que ainda estavam pendentes.
    if v_forma in ('pix', 'debito', 'dinheiro') then
      for v_parcela in
        select ei.id
          from public.expense_installments ei
         where ei.expense_id = p_id
           and ei.status is distinct from 'paid'
      loop
        perform public.set_installment_paid(v_parcela.id, true);
      end loop;
    -- Saiu de à vista → devolve as parcelas para pendente.
    elsif v_antiga in ('pix', 'debito', 'dinheiro') then
      for v_parcela in
        select ei.id
          from public.expense_installments ei
         where ei.expense_id = p_id
           and ei.status is distinct from 'pending'
      loop
        perform public.set_installment_paid(v_parcela.id, false);
      end loop;
    end if;
  end if;

  return coalesce(v_obj, jsonb_build_object('updated', true));
end;
$$;


-- =============================================================================
-- 7) WRAPPER — criar dívida com prazo e dia de fechamento
-- =============================================================================
-- A unidade do prazo é SEMPRE derivada da periodicidade:
--   mensal → months · anual → years · eventual → sem prazo.
create or replace function public.create_debt_full(p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_base          jsonb;
  v_reg           record;
  v_texto         text;
  v_obj           jsonb;
  v_id            uuid;
  v_termo         integer;
  v_unidade       text;
  v_periodicidade text;
  v_fechamento    integer;
begin
  if auth.uid() is null then
    raise exception 'Sessão ausente.' using errcode = '42501';
  end if;

  v_termo      := public._cg_try_int(p_payload->>'term_count');
  v_fechamento := public._cg_try_int(p_payload->>'closing_day');

  if v_termo is not null and (v_termo < 1 or v_termo > 600) then
    raise exception 'Prazo inválido (mínimo 1).' using errcode = '22023';
  end if;

  if v_fechamento is not null and (v_fechamento < 1 or v_fechamento > 31) then
    raise exception 'Dia de fechamento inválido (1 a 31).' using errcode = '22023';
  end if;

  v_base := coalesce(p_payload, '{}'::jsonb) - 'term_count' - 'term_unit' - 'closing_day';

  v_periodicidade := lower(coalesce(v_base->>'periodicity', ''));
  if v_termo is not null then
    if v_periodicidade = 'annual' then
      v_unidade := 'years';
    elsif v_periodicidade = 'monthly' then
      v_unidade := 'months';
    else
      v_termo   := null;
      v_unidade := null;
    end if;
  else
    v_unidade := null;
  end if;

  execute 'select public.create_debt($1::jsonb)'
     into v_reg using v_base;
  if v_reg is not null then
    v_texto := v_reg::text;
  end if;
  v_obj := public._cg_try_jsonb(v_texto);

  -- 1) id no retorno da RPC original (jsonb com debt_id ou id)
  v_id := public._cg_try_uuid(coalesce(v_obj->>'debt_id', v_obj->>'id', ''));
  -- 2) retorno direto em uuid
  if v_id is null then
    v_id := public._cg_try_uuid(v_texto);
  end if;
  -- 3) segurança: acha a dívida recém-criada (mesma empresa + âncora)
  if v_id is null then
    select d.id into v_id
      from public.debts d
     where d.user_id = auth.uid()
       and d.company::text is not distinct from v_base->>'company'
       and (nullif(v_base->>'anchor_date', '') is null
            or d.anchor_date = case
                 when v_base->>'anchor_date' ~ '^\d{4}-\d{2}-\d{2}$'
                 then (v_base->>'anchor_date')::date
                 else null
               end)
       and d.created_at >= now() - interval '10 minutes'
     order by d.created_at desc
     limit 1;
  end if;

  if v_id is null then
    return coalesce(v_obj, jsonb_build_object('created', true));
  end if;

  update public.debts
     set term_count = v_termo,
         term_unit = v_unidade,
         closing_day = v_fechamento
   where id = v_id
     and user_id = auth.uid();

  perform public.aplicar_prazo_divida(v_id);

  if v_obj is null then
    v_obj := jsonb_build_object('debt_id', v_id::text);
  elsif not (v_obj ? 'debt_id') then
    v_obj := v_obj || jsonb_build_object('debt_id', v_id::text);
  end if;
  return v_obj;
end;
$$;


-- =============================================================================
-- 8) WRAPPER — editar dívida com prazo e dia de fechamento
-- =============================================================================
create or replace function public.update_debt_full(p_id uuid, p_payload jsonb)
returns jsonb
language plpgsql
security definer
set search_path = public
as $$
declare
  v_base          jsonb;
  v_reg           record;
  v_texto         text;
  v_obj           jsonb;
  v_termo         integer;
  v_unidade       text;
  v_periodicidade text;
  v_fechamento    integer;
  v_termo_atual   integer;
  v_unidade_atual text;
  v_fech_atual    integer;
begin
  if auth.uid() is null then
    raise exception 'Sessão ausente.' using errcode = '42501';
  end if;

  v_termo      := public._cg_try_int(p_payload->>'term_count');
  v_fechamento := public._cg_try_int(p_payload->>'closing_day');

  if v_termo is not null and (v_termo < 1 or v_termo > 600) then
    raise exception 'Prazo inválido (mínimo 1).' using errcode = '22023';
  end if;

  if v_fechamento is not null and (v_fechamento < 1 or v_fechamento > 31) then
    raise exception 'Dia de fechamento inválido (1 a 31).' using errcode = '22023';
  end if;

  v_base := coalesce(p_payload, '{}'::jsonb) - 'term_count' - 'term_unit' - 'closing_day';

  execute 'select public.update_debt($1::uuid, $2::jsonb)'
     into v_reg using p_id, v_base;
  if v_reg is not null then
    v_texto := v_reg::text;
  end if;
  v_obj := public._cg_try_jsonb(v_texto);

  select d.term_count, d.term_unit, d.closing_day, d.periodicity
    into v_termo_atual, v_unidade_atual, v_fech_atual, v_periodicidade
    from public.debts d
   where d.id = p_id
     and d.user_id = auth.uid();

  -- A unidade do prazo é derivada da periodicidade (que é imutável).
  if v_termo is not null then
    if v_periodicidade = 'annual' then
      v_unidade := 'years';
    elsif v_periodicidade = 'monthly' then
      v_unidade := 'months';
    else
      v_termo   := null;
      v_unidade := null;
    end if;
  else
    v_unidade := null;
  end if;

  if p_payload ? 'term_count' then
    update public.debts
       set term_count = v_termo,
           term_unit = v_unidade
     where id = p_id
       and user_id = auth.uid();
  else
    v_termo   := v_termo_atual;
    v_unidade := v_unidade_atual;
  end if;

  if p_payload ? 'closing_day' then
    update public.debts
       set closing_day = v_fechamento
     where id = p_id
       and user_id = auth.uid();
  else
    v_fechamento := v_fech_atual;
  end if;

  perform public.aplicar_prazo_divida(p_id);

  return coalesce(v_obj, jsonb_build_object('updated', true));
end;
$$;


-- =============================================================================
-- 9) WRAPPER — gerar competências respeitando o prazo
-- =============================================================================
-- Devolve o número de competências CRIADAS agora (independe do tipo de
-- retorno da RPC original: usa o valor dela quando existe e, senão, a
-- diferença de ocorrências antes/depois).
create or replace function public.ensure_occurrences_bounded(p_debt_id uuid, p_until date)
returns integer
language plpgsql
security definer
set search_path = public
as $$
declare
  v_antes   integer;
  v_depois  integer;
  v_criadas integer;
  v_reg     record;
  v_texto   text;
  v_obj     jsonb;
begin
  if auth.uid() is null then
    raise exception 'Sessão ausente.' using errcode = '42501';
  end if;

  select count(*)::int into v_antes
    from public.debt_occurrences o
   where o.debt_id = p_debt_id;

  execute 'select public.ensure_occurrences($1::uuid, $2::date)'
     into v_reg using p_debt_id, p_until;

  select count(*)::int into v_depois
    from public.debt_occurrences o
   where o.debt_id = p_debt_id;

  v_criadas := v_depois - v_antes;

  if v_reg is not null then
    v_texto := v_reg::text;
  end if;
  v_obj := public._cg_try_jsonb(v_texto);

  if v_obj is not null then
    v_criadas := coalesce(
      public._cg_try_int(v_obj->>'occurrences_created'),
      public._cg_try_int(v_obj->>'created'),
      public._cg_try_int(v_obj->>'count'),
      v_criadas
    );
  else
    v_criadas := coalesce(public._cg_try_int(v_texto), v_criadas);
  end if;

  perform public.aplicar_prazo_divida(p_debt_id);

  return coalesce(v_criadas, 0);
end;
$$;


-- =============================================================================
-- 10) PERMISSÕES
-- =============================================================================
-- Helpers internos: só o dono (postgres) executa — ficam fora do alcance do app.
revoke all on function public._cg_try_jsonb(text) from public;
revoke all on function public._cg_try_uuid(text) from public;
revoke all on function public._cg_try_int(text) from public;

-- Wrappers: somente usuários autenticados.
revoke all on function public.create_expense_with_payment(jsonb) from public;
revoke all on function public.update_expense_with_payment(uuid, jsonb) from public;
revoke all on function public.create_debt_full(jsonb) from public;
revoke all on function public.update_debt_full(uuid, jsonb) from public;
revoke all on function public.ensure_occurrences_bounded(uuid, date) from public;
revoke all on function public.aplicar_prazo_divida(uuid) from public;

grant execute on function public.create_expense_with_payment(jsonb) to authenticated;
grant execute on function public.update_expense_with_payment(uuid, jsonb) to authenticated;
grant execute on function public.create_debt_full(jsonb) to authenticated;
grant execute on function public.update_debt_full(uuid, jsonb) to authenticated;
grant execute on function public.ensure_occurrences_bounded(uuid, date) to authenticated;
grant execute on function public.aplicar_prazo_divida(uuid) to authenticated;

-- Função pura (sem acesso a dados): pode ser usada pelo app e pelo diagnóstico.
revoke all on function public.card_invoice_due_date(date, integer, integer) from public;
grant execute on function public.card_invoice_due_date(date, integer, integer) to anon, authenticated;

commit;
```

<!-- SQL-APLICAR:FIM -->` é
> idêntico ao arquivo de migração. Se você editar o `.sql`, regere o bloco.

---

## PROMPT (copie daqui para baixo)

````text
Você vai aplicar UMA migração SQL no projeto Supabase abaixo. Não invente
funcionalidade extra, não refatore o banco e não altere funções que já
existem. O objetivo é executar o SQL fornecido, corrigir apenas o que estiver
errado na execução e verificar o resultado.

## 1. Contexto do projeto

Projeto: "Controle de Gastos 3.2" — PWA multi-página (HTML + JS puro, sem
build) para controle financeiro pessoal.

- Supabase project ref: pxsbyfpjetcwidxcoxze
- URL: https://pxsbyfpjetcwidxcoxze.supabase.co
- Stack de dados: Supabase Auth + PostgREST + RPCs SECURITY DEFINER.
- O front-end NUNCA escreve direto em tabela: toda escrita passa por RPC.
- A RLS (user_id = auth.uid()) é o bloqueio definitivo de segurança.

Objetos que JÁ EXISTEM no banco (não recriar, não alterar, não remover):

Tabelas:
  public.profiles              (id, email, full_name, status, role, timezone, created_at, updated_at, last_login_at)
  public.expenses              (id, debt_id, description, place, purchase_date, total_amount, installments_count, first_due_date, created_at, updated_at, user_id, idempotency_key)
  public.expense_installments  (id, installment_number, installments_total, amount, due_date, status, paid_at, expense_id, user_id, created_at)
  public.debts                 (id, company, category_id, status, periodicity, amount, due_day, anchor_date, description, user_id, created_at, updated_at)
  public.debt_occurrences      (id, debt_id, due_date, status, amount, paid_at, reference_period, user_id, created_at)
  public.categories            (id, name, is_system)
  public.payment_history       (somente leitura)
  public.admin_audit_log

Views:
  public.v_expense_summary, public.v_agenda, public.v_debt_summary

RPCs já existentes (NÃO ALTERAR O CORPO DE NENHUMA):
  create_expense_with_installments(p_payload jsonb)
  update_expense(p_id uuid, p_payload jsonb)
  delete_expense(p_id uuid)
  set_installment_paid(p_id uuid, p_paid boolean)
  create_debt(p_payload jsonb)
  update_debt(p_id uuid, p_payload jsonb)
  delete_debt(p_id uuid)
  ensure_occurrences(p_debt_id uuid, p_until date)
  update_occurrence(p_id uuid, p_amount numeric, p_due_date date)
  set_occurrence_paid(p_id uuid, p_paid boolean)
  register_login()
  dashboard_totals(...)
  admin_list_users(...)
  admin_set_account_status(...)
  split_amount(p_total_cents bigint, p_parts int)
  add_months_clamped(p_date date, p_months int)

Enums importantes (valores JÁ VALIDADOS no banco):
  public.debt_periodicity = ('monthly','annual','once')
  public.payment_status    = ('paid','pending', ...)

## 2. O que a migração faz (resumo)

1. public.expenses + payment_method text
   valores permitidos: 'pix' | 'debito' | 'credito' | 'dinheiro' | NULL.
   Pix, débito e dinheiro são à vista → o gasto nasce JÁ PAGO.

2. public.debts + closing_day integer (1..31, opcional)
   Dia em que o cartão fecha a fatura. Com ele o sistema descobre em qual
   fatura (parcela) cada compra no crédito cai.

3. public.debts + term_count integer + term_unit text ('months'|'years')
   Prazo/duração da dívida: limita quantas competências são geradas.
   NULL = usa o padrão do sistema (12 meses para mensal, 2 anos para anual).
   A UNIDADE é sempre derivada da periodicidade (mensal→months, anual→years).

4. Funções novas — WRAPPERS ADITIVOS. Elas CHAMAM as RPCs acima e
   complementam o resultado. O corpo das RPCs originais NÃO muda.
   - create_expense_with_payment(p_payload jsonb)  → grava payment_method e
     marca as parcelas como pagas quando é à vista
   - update_expense_with_payment(p_id uuid, p_payload jsonb)
   - create_debt_full(p_payload jsonb)              → grava prazo + fechamento
   - update_debt_full(p_id uuid, p_payload jsonb)
   - ensure_occurrences_bounded(p_debt_id uuid, p_until date)
   - aplicar_prazo_divida(p_debt_id uuid)           → remove competências
     que ultrapassam o prazo (nunca remove as pagas)
   - card_invoice_due_date(p_purchase_date date, p_closing_day int, p_due_day int)
     → função PURA (não acessa tabela): devolve o vencimento da fatura.
     Regra: compra até o dia de fechamento entra na fatura que vence no mês
     seguinte; compra depois do fechamento entra na fatura seguinte.

## 3. Regras inegociáveis

- NÃO altere, renomeie ou remova nenhuma tabela, view, função, trigger ou
  policy já existentes. Esta migração é ADITIVA.
- NÃO modifique o corpo das RPCs já existentes — os wrappers dependem delas.
- NÃO mexa nas policies de RLS.
- NÃO crie dados de teste em tabelas de usuários.
- O script deve ser idempotente (pode rodar duas vezes sem erro).
- Se algum comando falhar, PARE, mostre o erro original e explique a correção
  MÍNIMA necessária — não reescreva a migração inteira por conta própria.
- Ao final, execute as consultas de verificação da seção 5 e mostre o resultado.

## 4. SQL A APLICAR (executar inteiro, em uma transação)

Execute o conteúdo do bloco SQL abaixo (ele é o arquivo
`database/migrations/001_pagamento_faturas_termo.sql`, na íntegra):

<!-- SQL-APLICAR:INICIO -->
```sql
(placeholder — gerado a partir do arquivo de migração)
```
<!-- SQL-APLICAR:FIM -->

## 5. Verificação obrigatória (executar e me mostrar o resultado)

5.1) Colunas novas existem?
```sql
SELECT table_name, column_name, data_type
  FROM information_schema.columns
 WHERE table_schema = 'public'
   AND ((table_name = 'expenses' AND column_name = 'payment_method')
     OR (table_name = 'debts' AND column_name IN ('closing_day','term_count','term_unit')))
 ORDER BY table_name, column_name;
```
Esperado: 4 linhas (1 de expenses, 3 de debts).

5.2) Funções novas existem?
```sql
SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS argumentos
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public'
   AND p.proname IN ('create_expense_with_payment','update_expense_with_payment',
                     'create_debt_full','update_debt_full','ensure_occurrences_bounded',
                     'aplicar_prazo_divida','card_invoice_due_date',
                     '_cg_try_jsonb','_cg_try_uuid','_cg_try_int')
 ORDER BY p.proname;
```
Esperado: 10 linhas.

5.3) Função pura (teste da regra da fatura):
```sql
SELECT
  public.card_invoice_due_date(DATE '2026-12-04', 28, 8) AS compra_antes_do_fechamento,
  public.card_invoice_due_date(DATE '2026-12-29', 28, 8) AS compra_depois_do_fechamento;
```
Esperado: `2027-01-08` e `2027-02-08`.

5.4) Permissões (os wrappers não podem estar abertos para PUBLIC):
```sql
SELECT p.proname, has_function_privilege('public', p.oid, 'EXECUTE') AS public_executa,
       has_function_privilege('authenticated', p.oid, 'EXECUTE') AS autenticado_executa
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public'
   AND p.proname IN ('create_expense_with_payment','update_expense_with_payment',
                     'create_debt_full','update_debt_full','ensure_occurrences_bounded',
                     'aplicar_prazo_divida','card_invoice_due_date',
                     '_cg_try_jsonb','_cg_try_uuid','_cg_try_int')
 ORDER BY p.proname;
```
Esperado:
- `public_executa = false` para os 6 wrappers e para os 3 helpers `_cg_*`;
- `card_invoice_due_date` pode ser `true` (é função pura, sem acesso a dados);
- `autenticado_executa = true` para os 6 wrappers e para `card_invoice_due_date`.

5.5) Confirme que as RPCs ORIGINAIS continuam intactas (não podem ter sumido
nem mudado de assinatura):
```sql
SELECT p.proname, pg_get_function_identity_arguments(p.oid) AS argumentos
  FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace
 WHERE n.nspname = 'public'
   AND p.proname IN ('create_expense_with_installments','update_expense','delete_expense',
                     'set_installment_paid','create_debt','update_debt','delete_debt',
                     'ensure_occurrences','update_occurrence','set_occurrence_paid',
                     'register_login','dashboard_totals','admin_list_users',
                     'admin_set_account_status','split_amount','add_months_clamped')
 ORDER BY p.proname;
```

5.6) Constraints novas (as regras do banco):
```sql
SELECT conrelid::regclass AS tabela, conname, pg_get_constraintdef(oid) AS definicao
  FROM pg_constraint
 WHERE conname IN ('expenses_payment_method_check','debts_closing_day_check','debts_term_check')
 ORDER BY conname;
```

## 6. O que me responder ao final

1. "Migração aplicada" ou o erro exato (com o SQLSTATE e a mensagem original).
2. O resultado das consultas 5.1 a 5.6.
3. Se algo foi ajustado, o SQL exato do ajuste e o motivo.
4. Confirmação de que nenhuma tabela/view/função/policy existente foi alterada
   ou removida.
````

---

## O que acontece depois

1. **Rode o SQL** (ChatGPT com acesso ao Supabase, ou o Dashboard → SQL Editor).
2. **Recarregue o app** — o `sw.js` já está na versão `cg-estaticos-v9`, então o
   service worker descarta o cache antigo. Se o navegador ainda servir a versão
   velha, use `Ctrl+F5` ou abra as DevTools → Application → Service Workers →
   "Unregister" e recarregue.
3. **Confira** em `http://localhost:5500/diagnostico.html` — os itens 9 e 10
   devem virar "disponível".
4. **Teste manual**:
   - Gastos → Novo gasto → forma de pagamento **Pix** → salvar: o gasto entra
     como **Quitado** e a coluna "Pagamento" mostra "Pix".
   - Dívidas → Nova dívida → periodicidade **Mensal** → aparece a caixa
     **Duração** (opcional, unidade travada em "meses") e a caixa
     **Dia de fechamento da fatura**.
   - Dívidas → uma dívida de cartão com fechamento dia 28 → Gastos → Novo gasto
     → crédito + essa dívida: o vencimento já vem preenchido e a dica explica
     se a compra caiu na fatura atual ou na seguinte.
   - Parcelas: abre no mês atual; use o filtro **Período** para ver os
     próximos meses.
