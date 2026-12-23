(function (App) {
  const { supabaseClient, utils } = App;

  function fetchProjects() {
    return supabaseClient
      .from('projects')
      .select('*')
      .order('position', { ascending: true })
      .order('created_at', { ascending: true });
  }

  // Não traz tarefas concluídas há mais de 60 dias (reduz o payload pra
  // contas antigas com muito histórico), exceto quando isso quebraria
  // lógica local que depende de enxergar a linha inteira:
  // - status.neq.done            → toda tarefa em aberto, sempre.
  // - and(status.eq.done,...)    → concluídas, só dos últimos 60 dias.
  // - recurrence.not.is.null     → tarefa com regra de recorrência: no
  //   modelo novo ela quase nunca fica 'done' de verdade (concluir só
  //   avança due_date, ver setTaskStatus em store.js) — essa condição é
  //   principalmente uma rede de segurança pro caso de a regra já ter
  //   esgotado (`until` alcançado) há mais de 60 dias.
  // - parent_task_id.not.is.null → subtarefas sempre vêm, mesmo concluídas
  //   há muito tempo, senão o contador "concluídas/total" da tarefa-mãe
  //   (render.js) fica errado quando a mãe continua em aberto.
  function fetchTasks() {
    const cutoffDate = utils.addDaysISO(utils.todayISO(), -60);
    return supabaseClient
      .from('tasks')
      .select('*')
      .or(`status.neq.done,and(status.eq.done,completed_date.gte.${cutoffDate}),recurrence.not.is.null,parent_task_id.not.is.null`)
      .order('created_at', { ascending: true });
  }

  function insertProject(userId, { name, color, position, boardPosition }) {
    return supabaseClient
      .from('projects')
      .insert({ user_id: userId, name, color, position, board_position: boardPosition })
      .select()
      .single();
  }

  function updateProjectRow(id, { name, color }) {
    return supabaseClient.from('projects').update({ name, color }).eq('id', id).select().single();
  }

  function updateProjectFavorite(id, isFavorite) {
    return supabaseClient.from('projects').update({ is_favorite: isFavorite }).eq('id', id).select().single();
  }

  function updateProjectPosition(id, position) {
    return supabaseClient.from('projects').update({ position }).eq('id', id).select().single();
  }

  function updateProjectBoardPosition(id, boardPosition) {
    return supabaseClient.from('projects').update({ board_position: boardPosition }).eq('id', id).select().single();
  }

  function deleteProjectRow(id) {
    return supabaseClient.from('projects').delete().eq('id', id);
  }

  // Apaga as tarefas do projeto e o projeto numa única transação no banco
  // (RPC security definer, 0010_delete_project_rpc.sql) — substitui o par
  // deleteTasksByProject + deleteProjectRow, que não era atômico.
  function deleteProjectCascade(id) {
    return supabaseClient.rpc('delete_project_cascade', { p_project_id: id });
  }

  function fetchTags() {
    return supabaseClient.from('tags').select('*').order('created_at', { ascending: true });
  }

  function fetchTaskTags() {
    return supabaseClient.from('task_tags').select('task_id, tag_id');
  }

  function insertTagRow(userId, { name, color }) {
    return supabaseClient
      .from('tags')
      .insert({ user_id: userId, name, color })
      .select()
      .single();
  }

  function updateTagRow(id, { name, color }) {
    return supabaseClient.from('tags').update({ name, color }).eq('id', id).select().single();
  }

  function updateTagFavorite(id, isFavorite) {
    return supabaseClient.from('tags').update({ is_favorite: isFavorite }).eq('id', id).select().single();
  }

  function deleteTagRow(id) {
    return supabaseClient.from('tags').delete().eq('id', id);
  }

  function insertTaskTag(taskId, tagId) {
    return supabaseClient.from('task_tags').insert({ task_id: taskId, tag_id: tagId });
  }

  function deleteTaskTag(taskId, tagId) {
    return supabaseClient.from('task_tags').delete().eq('task_id', taskId).eq('tag_id', tagId);
  }

  // Usados pelo import do Todoist (etiquetas extraídas de @token no
  // título) — mesmo molde de insertSessionsBatch/insertTasksBatch/
  // insertCommentsBatch.
  function insertTagsBatch(rows) {
    return supabaseClient.from('tags').insert(rows).select();
  }

  function insertTaskTagsBatch(rows) {
    return supabaseClient.from('task_tags').insert(rows).select();
  }

  function deleteTasksByProject(projectId) {
    return supabaseClient.from('tasks').delete().eq('project_id', projectId);
  }

  function fetchSessions() {
    return supabaseClient
      .from('sessions')
      .select('*')
      .order('position', { ascending: true })
      .order('created_at', { ascending: true });
  }

  function insertSessionRow(userId, { projectId, name, position }) {
    return supabaseClient
      .from('sessions')
      .insert({ user_id: userId, project_id: projectId, name, position })
      .select()
      .single();
  }

  function updateSessionRow(id, { name }) {
    return supabaseClient.from('sessions').update({ name }).eq('id', id).select().single();
  }

  function updateSessionPosition(id, position) {
    return supabaseClient.from('sessions').update({ position }).eq('id', id).select().single();
  }

  function deleteSessionRow(id) {
    return supabaseClient.from('sessions').delete().eq('id', id);
  }

  // Insere várias sessões de uma vez (usado pelo import do Todoist) — o
  // chamador monta as linhas prontas (snake_case), mesmo padrão de
  // insertProjectsBatch/insertTasksBatch.
  function insertSessionsBatch(rows) {
    return supabaseClient.from('sessions').insert(rows).select();
  }

  function insertTask(userId, { title, projectId, sessionId, dueDate, dueTime, recurrence, description, parentTaskId, position }) {
    return supabaseClient
      .from('tasks')
      .insert({
        user_id: userId,
        project_id: projectId || null,
        session_id: sessionId || null,
        title,
        due_date: dueDate || null,
        due_time: dueTime || null,
        recurrence: recurrence || null,
        description: description || null,
        // Coluna antiga (boolean), ainda existe (0011 não a removeu de
        // propósito) — mantida derivada, coerente com quem ainda ler ela
        // direto até a migration que a remove de vez.
        recurring: !!recurrence,
        status: 'todo',
        completed_date: null,
        parent_task_id: parentTaskId || null,
        ...(position != null ? { position } : {})
      })
      .select()
      .single();
  }

  function updateTaskRow(id, { title, projectId, sessionId, dueDate, dueTime, recurrence, description }) {
    return supabaseClient
      .from('tasks')
      .update({
        title,
        project_id: projectId || null,
        session_id: sessionId || null,
        due_date: dueDate || null,
        due_time: dueTime || null,
        recurrence: recurrence || null,
        recurring: !!recurrence,
        description: description || null
      })
      .eq('id', id)
      .select()
      .single();
  }

  function deleteTaskRow(id) {
    return supabaseClient.from('tasks').delete().eq('id', id);
  }

  function updateTaskStatusRow(id, status, completedDate) {
    return supabaseClient
      .from('tasks')
      .update({ status, completed_date: completedDate })
      .eq('id', id)
      .select()
      .single();
  }

  // Registra uma conclusão de tarefa recorrente no histórico (tabela nova,
  // 0011_recurrence_todoist.sql) — cada vez que uma recorrente é concluída
  // vira uma linha aqui, além de tasks.completed_date guardar só a última.
  function insertTaskCompletion(userId, taskId, dateISO) {
    return supabaseClient.from('task_completions').insert({ user_id: userId, task_id: taskId, completed_on: dateISO });
  }

  // Fetches dedicados da tela "Minhas estatísticas" (js/stats.js) — nunca
  // tocam state.tasks nem passam pelo corte de 60 dias de fetchTasks:
  // aqui o objetivo é histórico completo, não a lista de trabalho do dia a dia.
  // done + completed_date/project_id é tudo que a agregação por semana/mês/
  // projeto precisa; sem título/descrição etc. (payload mínimo).
  function fetchAllDoneTasks() {
    return supabaseClient
      .from('tasks')
      .select('id,project_id,completed_date')
      .eq('status', 'done')
      .order('completed_date', { ascending: true });
  }

  // Histórico de conclusões de recorrentes (ver insertTaskCompletion acima).
  // Cada linha soma no total de conclusões, independente do status atual da
  // tarefa (que pode já ter rolado pra uma due_date futura).
  function fetchTaskCompletions() {
    return supabaseClient
      .from('task_completions')
      .select('id,task_id,completed_on')
      .order('completed_on', { ascending: true });
  }

  // Mapa task_id -> project_id de TODAS as tarefas do usuário, sem filtro de
  // status: uma linha de task_completions pode apontar pra uma recorrente
  // que já rolou pra 'todo'/'doing' (não está mais em fetchAllDoneTasks), e
  // sem esse mapa a conclusão dela ficaria sem projeto no agrupamento
  // "por projeto". Query mínima (2 colunas, sem filtro) — custo desprezível.
  function fetchTaskProjectMap() {
    return supabaseClient.from('tasks').select('id,project_id');
  }

  // Update mínimo só de due_date — usado quando setTaskStatus avança uma
  // tarefa recorrente pra próxima ocorrência (sem mexer em status/completed_date).
  function updateTaskDueDate(id, dueDateISO) {
    return supabaseClient.from('tasks').update({ due_date: dueDateISO }).eq('id', id).select().single();
  }

  // Lote da seleção múltipla (store.completeTasksBatch / scheduleTasksBatch).
  // .select('id') devolve as linhas realmente atualizadas: RLS filtra em
  // silêncio, então o chamador compara a contagem para detectar escrita parcial.
  function updateTasksStatusBatch(ids, status, completedDate) {
    return supabaseClient
      .from('tasks')
      .update({ status, completed_date: completedDate })
      .in('id', ids)
      .select('id');
  }

  // due_time só entra no payload quando informado: hora vazia no agendamento
  // em lote preserva a hora que cada tarefa já tinha.
  function updateTasksDueDateBatch(ids, dueDateISO, dueTime) {
    const payload = { due_date: dueDateISO };
    if (dueTime) payload.due_time = dueTime;
    return supabaseClient.from('tasks').update(payload).in('id', ids).select('id');
  }

  // Histórico de conclusões em lote: 1 insert com array (mesma tabela e
  // colunas de insertTaskCompletion).
  function insertTaskCompletionsBatch(rows) {
    return supabaseClient.from('task_completions').insert(rows);
  }

  function updateTaskPosition(id, position) {
    return supabaseClient.from('tasks').update({ position }).eq('id', id).select().single();
  }

  // Reabre em lote (1 chamada só) — usado por normalizeRecurringTasksOnce
  // pra reabrir várias recorrentes de uma vez. Só muda status; completed_date
  // de cada linha fica intocado (continua guardando a última conclusão real).
  function reopenTasksBatch(ids) {
    return supabaseClient.from('tasks').update({ status: 'todo' }).in('id', ids);
  }

  // Comentários de uma tarefa (0012_description_comments.sql) — carregados
  // sob demanda (ver store.loadComments), não fazem parte de fetchTasks.
  function fetchComments(taskId) {
    return supabaseClient
      .from('task_comments')
      .select('id,task_id,user_id,content,created_at')
      .eq('task_id', taskId)
      .order('created_at', { ascending: true });
  }

  // O chamador monta a linha pronta (mesmo padrão de insertSessionsBatch/
  // insertTasksBatch, só que sem lote e com .single() no retorno).
  function insertComment(row) {
    return supabaseClient.from('task_comments').insert(row).select().single();
  }

  function deleteCommentRow(id) {
    return supabaseClient.from('task_comments').delete().eq('id', id);
  }

  // Insere vários comentários de uma vez (usado pelo import do Todoist) —
  // mesmo padrão de insertSessionsBatch/insertTasksBatch.
  function insertCommentsBatch(rows) {
    return supabaseClient.from('task_comments').insert(rows).select();
  }

  function insertProjectsBatch(rows) {
    return supabaseClient.from('projects').insert(rows).select();
  }

  function insertTasksBatch(rows) {
    return supabaseClient.from('tasks').insert(rows).select();
  }

  function fetchCampaigns() {
    return supabaseClient.from('campaigns').select('*').order('created_at', { ascending: false });
  }

  // Sem filtro por campaign_id aqui — RLS já restringe ao dono; a
  // filtragem por campanha acontece em memória no store (mesmo padrão de
  // getSessionsForProject).
  function fetchCampaignClients() {
    return supabaseClient.from('campaign_clients').select('*');
  }

  // Fetch dedicado e leve pra automação de boot de aviso de certificados
  // (store.processCertificateAlerts) — só as colunas necessárias pra
  // decidir elegibilidade, NUNCA loadCampaigns/state.campaigns (que só
  // carrega quando a tela Campanhas abre; carregar tudo todo boot cresceria
  // sem limite e contraria o design lazy da feature).
  function fetchActiveCertificateCampaigns() {
    return supabaseClient
      .from('campaigns')
      .select('id, alert_days, followup_project_id, followup_session_id')
      .eq('kind', 'certificados')
      .eq('status', 'ativa');
  }

  // A comparação cert_expiry - alert_days <= hoje é feita em JS (quem
  // chama já tem alert_days da query acima) — aqui só os dois guards que
  // dependem só desta tabela: status='pendente' e followup_task_id null.
  function fetchEligibleCertificateClients(campaignIds) {
    return supabaseClient
      .from('campaign_clients')
      .select('id, campaign_id, name, phone, cert_expiry')
      .in('campaign_id', campaignIds)
      .eq('status', 'pendente')
      .is('followup_task_id', null)
      .not('cert_expiry', 'is', null);
  }

  function insertCampaign(userId, {
    name,
    kind,
    trialDays,
    alertDays,
    followupProjectId,
    followupSessionId,
    fup1Date,
    fup2Date,
    fup3Date,
    fup1Message,
    fup2Message,
    fup3Message,
    systemName,
    targetVersion
  }) {
    return supabaseClient
      .from('campaigns')
      .insert({
        user_id: userId,
        name,
        kind: kind || 'vendas',
        trial_days: trialDays,
        alert_days: alertDays || null,
        followup_project_id: followupProjectId || null,
        followup_session_id: followupSessionId || null,
        fup1_date: fup1Date || null,
        fup2_date: fup2Date || null,
        fup3_date: fup3Date || null,
        fup1_message: fup1Message || null,
        fup2_message: fup2Message || null,
        fup3_message: fup3Message || null,
        system_name: systemName || null,
        target_version: targetVersion || null
      })
      .select()
      .single();
  }

  // Insere vários clientes de uma vez (usado pela criação de campanha) — o
  // chamador monta as linhas prontas (snake_case), mesmo padrão de
  // insertSessionsBatch/insertTasksBatch.
  function insertCampaignClientsBatch(rows) {
    return supabaseClient.from('campaign_clients').insert(rows).select();
  }

  // Inserção manual de 1 cliente (botão "+ Adicionar cliente" no detalhe da
  // campanha) — molde de insertCampaign: .select().single() porque o
  // chamador precisa do id real de volta pra substituir a linha otimista.
  // conexa_id sempre null aqui (cliente não veio do import da planilha).
  // status vem de quem chama (store.addCampaignClient decide o default por
  // kind da campanha) — a api não hardcoda mais 'sem_resposta'.
  function insertCampaignClientRow(userId, { campaignId, name, phone, notes, status }) {
    return supabaseClient
      .from('campaign_clients')
      .insert({
        campaign_id: campaignId,
        user_id: userId,
        conexa_id: null,
        name,
        phone: phone || null,
        notes: notes || null,
        status
      })
      .select()
      .single();
  }

  // Payload condicional (mesmo padrão de updateProfile) — patch é um objeto
  // parcial em camelCase, só os campos presentes viram coluna no update.
  function updateCampaignClientRow(id, patch) {
    const payload = {};
    if (patch.status !== undefined) payload.status = patch.status;
    if (patch.fup1Sent !== undefined) payload.fup1_sent = patch.fup1Sent;
    if (patch.fup2Sent !== undefined) payload.fup2_sent = patch.fup2Sent;
    if (patch.fup3Sent !== undefined) payload.fup3_sent = patch.fup3Sent;
    if (patch.trialStart !== undefined) payload.trial_start = patch.trialStart;
    if (patch.certExpiry !== undefined) payload.cert_expiry = patch.certExpiry;
    if (patch.mrr !== undefined) payload.mrr = patch.mrr;
    if (patch.notes !== undefined) payload.notes = patch.notes;
    if (patch.followupTaskId !== undefined) payload.followup_task_id = patch.followupTaskId;
    if (patch.scheduledAt !== undefined) payload.scheduled_at = patch.scheduledAt;
    if (patch.updatedOn !== undefined) payload.updated_on = patch.updatedOn;
    return supabaseClient.from('campaign_clients').update(payload).eq('id', id).select().single();
  }

  // Mesmo formato condicional — status e alert_days são os campos editáveis
  // hoje; escrito genérico pra reaproveitar se outros campos virarem editáveis.
  function updateCampaignRow(id, patch) {
    const payload = {};
    if (patch.status !== undefined) payload.status = patch.status;
    if (patch.alertDays !== undefined) payload.alert_days = patch.alertDays;
    return supabaseClient.from('campaigns').update(payload).eq('id', id).select().single();
  }

  // DELETE simples — campaign_clients.campaign_id tem "on delete cascade"
  // (migration 0015), então o banco já cuida dos clientes sozinho, sem RPC.
  function deleteCampaignRow(id) {
    return supabaseClient.from('campaigns').delete().eq('id', id);
  }

  // DELETE de 1 cliente isolado — RLS de campaign_clients já restringe por
  // user_id = auth.uid() (migration 0015), sem precisar de RPC.
  function deleteCampaignClientRow(id) {
    return supabaseClient.from('campaign_clients').delete().eq('id', id);
  }

  // Log de desfechos de certificado (0021_certificate_outcomes.sql) — evento
  // imutável (sem update), paralelo direto de fetchTaskCompletions.
  function fetchCertificateOutcomes() {
    return supabaseClient
      .from('certificate_outcomes')
      .select('id,campaign_client_id,campaign_id,outcome,occurred_on,previous_expiry,new_expiry,created_at')
      .order('occurred_on', { ascending: true });
  }

  // .select().single() (diferente de insertTaskCompletion) porque o
  // chamador precisa do id real de volta pra virar alvo de undo depois
  // (ver store.recordCertificateOutcome/undoLastCertificateOutcome).
  function insertCertificateOutcome(userId, { campaignClientId, campaignId, outcome, occurredOn, previousExpiry, newExpiry }) {
    return supabaseClient
      .from('certificate_outcomes')
      .insert({
        campaign_client_id: campaignClientId,
        campaign_id: campaignId,
        user_id: userId,
        outcome,
        occurred_on: occurredOn,
        previous_expiry: previousExpiry || null,
        new_expiry: newExpiry || null
      })
      .select()
      .single();
  }

  // Sem update — histórico imutável (0021 não tem policy de update).
  // Corrigir um evento errado é apagar (e, se preciso, deixar o fluxo normal
  // registrar de novo).
  function deleteCertificateOutcomeRow(id) {
    return supabaseClient.from('certificate_outcomes').delete().eq('id', id);
  }

  function fetchVoucherBatches() {
    return supabaseClient.from('voucher_batches').select('*').order('created_at', { ascending: false });
  }

  // Sem filtro por batch_id aqui — RLS já restringe ao dono; a filtragem por
  // lote acontece em memória no store (mesmo padrão de fetchCampaignClients).
  function fetchVouchers() {
    return supabaseClient.from('vouchers').select('*');
  }

  function insertVoucherBatch(userId, { name, description, defaultCostPrice, defaultSalePrice }) {
    return supabaseClient
      .from('voucher_batches')
      .insert({
        user_id: userId,
        name,
        description: description || null,
        default_cost_price: defaultCostPrice,
        default_sale_price: defaultSalePrice
      })
      .select()
      .single();
  }

  // Insere vários vouchers de uma vez (usado pela criação de lote via
  // import) — o chamador monta as linhas prontas (snake_case), mesmo padrão
  // de insertCampaignClientsBatch/insertSessionsBatch.
  function insertVouchersBatch(rows) {
    return supabaseClient.from('vouchers').insert(rows).select();
  }

  // Inserção manual de 1 voucher (botão "+ Adicionar voucher" no detalhe do
  // lote) — mesmo molde de insertCampaignClientRow: .select().single()
  // porque o chamador precisa do id real de volta pra substituir a linha
  // otimista.
  function insertVoucherRow(userId, { batchId, code, costPrice, salePrice, notes }) {
    return supabaseClient
      .from('vouchers')
      .insert({
        batch_id: batchId,
        user_id: userId,
        code,
        cost_price: costPrice,
        sale_price: salePrice,
        notes: notes || null
      })
      .select()
      .single();
  }

  // Payload condicional (mesmo padrão de updateCampaignClientRow) — patch é
  // um objeto parcial em camelCase, só os campos presentes viram coluna.
  function updateVoucherBatchRow(id, patch) {
    const payload = {};
    if (patch.name !== undefined) payload.name = patch.name;
    if (patch.description !== undefined) payload.description = patch.description;
    if (patch.status !== undefined) payload.status = patch.status;
    if (patch.defaultCostPrice !== undefined) payload.default_cost_price = patch.defaultCostPrice;
    if (patch.defaultSalePrice !== undefined) payload.default_sale_price = patch.defaultSalePrice;
    return supabaseClient.from('voucher_batches').update(payload).eq('id', id).select().single();
  }

  function updateVoucherRow(id, patch) {
    const payload = {};
    if (patch.status !== undefined) payload.status = patch.status;
    if (patch.costPrice !== undefined) payload.cost_price = patch.costPrice;
    if (patch.salePrice !== undefined) payload.sale_price = patch.salePrice;
    if (patch.notes !== undefined) payload.notes = patch.notes;
    return supabaseClient.from('vouchers').update(payload).eq('id', id).select().single();
  }

  // DELETE simples — vouchers.batch_id tem "on delete cascade" (migration
  // 0019), então o banco já cuida dos vouchers sozinho, sem RPC.
  function deleteVoucherBatchRow(id) {
    return supabaseClient.from('voucher_batches').delete().eq('id', id);
  }

  async function fetchAdminStats() {
    const { data, error } = await supabaseClient.rpc('admin_dashboard_stats');
    if (error) throw error;
    return data;
  }

  async function fetchAdminTasksByWeekday() {
    const { data, error } = await supabaseClient.rpc('admin_tasks_by_weekday');
    if (error) throw error;
    return data || [];
  }

  async function fetchAdminUserList() {
    const { data, error } = await supabaseClient.rpc('admin_user_list');
    if (error) throw error;
    return data || [];
  }

  async function createAdminUser(email, password) {
    const { data: sessionData, error: sessionError } = await App.auth.getSession();
    if (sessionError || !sessionData?.session?.access_token) return { status: 401 };

    const { data, error, response } = await supabaseClient.functions.invoke('admin-create-user', {
      method: 'POST',
      body: { email, password }
    });

    if (!error) return { status: response?.status ?? 200, data };
    if (error.name !== 'FunctionsHttpError') return { status: null };

    const body = await error.context.json().catch(() => null);
    return { status: error.context.status, message: body?.error };
  }

  // Cadastra o lead no Conexa pela Edge Function conexa-lead (o token do
  // Conexa fica no servidor). Devolve { ok, id, already, comment } ou
  // { ok: false, message, duplicates }.
  async function createConexaLead(payload) {
    const { data, error } = await supabaseClient.functions.invoke('conexa-lead', { method: 'POST', body: payload });
    if (!error) return { ok: true, ...data };
    if (error.name !== 'FunctionsHttpError') {
      return { ok: false, message: 'Sem confirmação do servidor. Confira no Conexa se o cadastro foi criado antes de tentar de novo.' };
    }
    const body = await error.context.json().catch(() => null);
    return { ok: false, message: body?.error || 'Não foi possível cadastrar no Conexa.', duplicates: body?.duplicates };
  }

  // Métricas detalhadas de UM usuário (drill-down no painel admin) —
  // migration 0018_metricas_usuarios.sql. Retorna já agregado por semana/mês/
  // projeto (mesma definição canônica de conclusão do resto do app: done +
  // cada linha de task_completions) — o client nunca re-agrega, só exibe.
  async function fetchAdminUserMetrics(userId) {
    const { data, error } = await supabaseClient.rpc('admin_user_metrics', { p_user_id: userId });
    if (error) throw error;
    return data;
  }

  function updateProfile(userId, { displayName, avatarUrl }) {
    const payload = {};
    if (displayName !== undefined) payload.display_name = displayName;
    if (avatarUrl !== undefined) payload.avatar_url = avatarUrl;
    return supabaseClient.from('profiles').update(payload).eq('id', userId).select().single();
  }

  function fetchApiTokens(userId) {
    return supabaseClient
      .from('api_tokens')
      .select('id,name,project_id,session_id,created_at,last_used_at')
      .eq('user_id', userId)
      .order('created_at', { ascending: true });
  }

  async function createApiTokenRpc({ name, projectId, sessionId }) {
    const { data, error } = await supabaseClient.rpc('create_api_token', {
      p_name: name,
      p_project_id: projectId || null,
      p_session_id: sessionId || null
    });
    if (error) throw error;
    return data;
  }

  function deleteApiTokenRow(id) {
    return supabaseClient.from('api_tokens').delete().eq('id', id);
  }

  async function uploadAvatar(userId, file) {
    const ext = (file.name.split('.').pop() || 'jpg').toLowerCase();
    const path = `${userId}/avatar.${ext}`;
    const { error: uploadError } = await supabaseClient.storage
      .from('avatars')
      .upload(path, file, { upsert: true, contentType: file.type });
    if (uploadError) throw uploadError;

    const {
      data: { publicUrl }
    } = supabaseClient.storage.from('avatars').getPublicUrl(path);
    // Cache-busting: o caminho é sempre o mesmo (upsert), então sem isso o
    // navegador poderia continuar mostrando a foto antiga em cache.
    return `${publicUrl}?t=${Date.now()}`;
  }

  App.api = {
    fetchProjects,
    fetchTasks,
    insertProject,
    updateProjectRow,
    updateProjectFavorite,
    updateProjectPosition,
    updateProjectBoardPosition,
    deleteProjectRow,
    deleteProjectCascade,
    deleteTasksByProject,
    fetchSessions,
    insertSessionRow,
    insertSessionsBatch,
    updateSessionRow,
    updateSessionPosition,
    deleteSessionRow,
    fetchTags,
    fetchTaskTags,
    insertTagRow,
    updateTagRow,
    updateTagFavorite,
    deleteTagRow,
    insertTaskTag,
    deleteTaskTag,
    insertTagsBatch,
    insertTaskTagsBatch,
    insertTask,
    updateTaskRow,
    deleteTaskRow,
    updateTaskStatusRow,
    updateTaskPosition,
    reopenTasksBatch,
    insertTaskCompletion,
    fetchAllDoneTasks,
    fetchTaskCompletions,
    fetchTaskProjectMap,
    updateTaskDueDate,
    updateTasksStatusBatch,
    updateTasksDueDateBatch,
    insertTaskCompletionsBatch,
    fetchComments,
    insertComment,
    deleteCommentRow,
    insertCommentsBatch,
    insertProjectsBatch,
    insertTasksBatch,
    fetchCampaigns,
    fetchCampaignClients,
    fetchActiveCertificateCampaigns,
    fetchEligibleCertificateClients,
    insertCampaign,
    insertCampaignClientsBatch,
    insertCampaignClientRow,
    updateCampaignClientRow,
    updateCampaignRow,
    deleteCampaignRow,
    deleteCampaignClientRow,
    fetchCertificateOutcomes,
    insertCertificateOutcome,
    deleteCertificateOutcomeRow,
    fetchVoucherBatches,
    fetchVouchers,
    insertVoucherBatch,
    insertVouchersBatch,
    insertVoucherRow,
    updateVoucherBatchRow,
    updateVoucherRow,
    deleteVoucherBatchRow,
    fetchAdminStats,
    fetchAdminTasksByWeekday,
    fetchAdminUserList,
    createAdminUser,
    createConexaLead,
    fetchAdminUserMetrics,
    updateProfile,
    uploadAvatar,
    fetchApiTokens,
    createApiTokenRpc,
    deleteApiTokenRow
  };
})(window.App = window.App || {});
