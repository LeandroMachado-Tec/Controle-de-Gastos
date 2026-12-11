# Prompt — Criar conta de teste (ChatGPT com acesso ao Supabase)

> Use este prompt quando for necessário validar o app autenticado e não houver
> conta de teste disponível. **Nenhuma migração de banco é necessária** para as
> melhorias em validação (filtro mensal em Gastos, seletor Mês/Total no Painel
> e competências de dívidas em Parcelas): todas são somente front-end.

---

Copie e cole o bloco abaixo no ChatGPT que tenha acesso ao projeto Supabase.

```text
Você vai preparar UMA conta de teste no projeto Supabase do app Controle de
Gastos. Não altere schema, tabelas, views, funções/RPCs, políticas RLS nem
dados de outros usuários. A única mudança permitida é criar um usuário de
teste e garantir que o perfil dele esteja ATIVO.

CONTEXTO DO PROJETO
- App: Controle de Gastos 3.2 (PWA estático, pt-BR)
- Supabase URL: https://pxsbyfpjetcwidxcoxze.supabase.co
- Project ref: pxsbyfpjetcwidxcoxze
- Tabela de perfis: public.profiles
  Colunas: id (uuid = auth.users.id), email, full_name, status
  status: 'active' | 'inactive' (demais valores podem existir; o app só aceita
  'active')
- O cadastro dispara um trigger que cria a linha em public.profiles.
- O app chama a RPC public.register_login() após o login e BLOQUEIA a conta se
  profiles.status <> 'active'.
- Validações do app: senha com no mínimo 8 caracteres, contendo ao menos
  1 letra e 1 número; nome completo com 2 a 120 caracteres.

O QUE FAZER
1. Crie um usuário de teste em Authentication > Users > "Add user".
   - E-mail sugerido: teste.cg@<dominio-do-dono-do-projeto>
     (use um endereço que o dono do projeto controle; NÃO use um e-mail de
     terceiros).
   - Marque "Auto Confirm User" para não depender do e-mail de confirmação.
   - Senha temporária forte (ex.: TesteCg2026#01), respeitando as validações.
   - Em "User Metadata", informe: { "full_name": "Conta de Teste" }
   - NÃO altere configurações globais de autenticação (ex.: desligar
     confirmação de e-mail para o projeto inteiro).

2. Garanta o perfil ATIVO no SQL Editor (idempotente). Substitua o e-mail:

   -- 2.1 Se o trigger criou o perfil, apenas ative
   update public.profiles p
      set status = 'active'
     from auth.users u
    where u.id = p.id
      and lower(p.email) = lower('teste.cg@SEU_DOMINIO');

   -- 2.2 Se o perfil não existir, crie já ativo
   insert into public.profiles (id, email, full_name, status)
   select u.id,
          u.email,
          coalesce(u.raw_user_meta_data->>'full_name', 'Conta de Teste'),
          'active'
     from auth.users u
    where lower(u.email) = lower('teste.cg@SEU_DOMINIO')
   on conflict (id) do update
      set status = 'active';

   Observação: se o trigger de proteção de colunas bloquear o UPDATE de status,
   altere o status diretamente em Table Editor > public.profiles (linha do
   usuário de teste). Não desative nem remova o trigger.

3. Valide e me devolva o resultado desta consulta:

   select u.id, u.email, p.full_name, p.status
     from auth.users u
     left join public.profiles p on p.id = u.id
    where lower(u.email) = lower('teste.cg@SEU_DOMINIO');

   Critérios de sucesso:
   - exatamente 1 linha;
   - p.status = 'active';
   - p.full_name preenchido.

4. Entregue no final, em texto simples:
   - e-mail de teste;
   - senha temporária;
   - confirmação de que o perfil está com status 'active';
   - se o login exigiu confirmação de e-mail e como ela foi resolvida.

REGRAS
- Não imprima, cole ou envie a service_role key. Use o Dashboard/SQL Editor.
- Não altere RPCs, views, tabelas, colunas, enums, RLS ou dados financeiros.
- Não crie dados financeiros de exemplo: os gastos/dívidas de teste serão
  cadastrados pelo próprio app, para validar também os fluxos de criação.
- Se algo falhar, mostre o erro exato e o passo em que ocorreu; não tente
  "consertar" o schema.
```

---

## Depois que a conta existir

1. Abra o app em `http://localhost:5500`.
2. Entre com o e-mail e a senha de teste (digitando direto na aba do navegador).
3. Roteiro de validação:
   - **Painel**: o gráfico “Pago × pendente” abre em **Mês**; clique em
     **Total** e confirme que o donut muda para o agregado de todos os períodos.
   - **Gastos**: a tela abre no mês atual; use o campo “Mês da compra” para
     trocar de mês e “Todos os meses” para remover o recorte.
   - **Parcelas**: a seção “Competências de dívidas” lista apenas o mês atual;
     crie uma dívida com valor (ou vincule um gasto) em Dívidas e volte para
     ver a competência aparecer; marque como paga e reverta.
