(function (App) {
  const { utils, localPrefs, api } = App;
  const listeners = [];

  const state = {
    projects: [],
    sessions: [],
    tasks: [],
    tags: [],
    apiTokens: [],
    campaigns: [],
    campaignClients: [],
    // Log de desfechos de certificado (0021_certificate_outcomes.sql),
    // carregado junto de campaigns/campaignClients em loadCampaigns — ver
    // getCampaignOutcomeMetrics/getClientRenewalHistory abaixo.
    certificateOutcomes: [],
    // Carregadas sob demanda (loadCampaigns), só quando a tela Campanhas
    // abre — não fazem parte de loadInitialData, mesmo padrão de apiTokens.
    campaignsLoaded: false,
    // true só enquanto uma chamada a loadCampaigns está em voo — usado pra
    // não disparar duas buscas concorrentes (gatilho de boot + clique na
    // sidebar podem competir). Sempre volta a false ao final (sucesso ou
    // erro), então um retry nunca fica bloqueado.
    campaignsLoading: false,
    // Preenchido quando loadCampaigns falha — permite a UI mostrar um
    // estado de erro com botão "Tentar de novo" em vez de loading eterno.
    campaignsError: null,
    campaignImportStatus: { loading: false, error: null },
    voucherBatches: [],
    vouchers: [],
    // Carregados sob demanda (loadVoucherBatches), só quando a tela Vouchers
    // abre — mesmo padrão de campaignsLoaded/campaignsLoading/campaignsError
    // acima, incluindo o guard de chamada concorrente.
    voucherBatchesLoaded: false,
    voucherBatchesLoading: false,
    voucherBatchesError: null,
    voucherImportStatus: { loading: false, error: null },
    // Filtro rápido de status na tela de detalhe do lote — efêmero, mesmo
    // caráter de campaignClientStatusFilter: não persiste, reseta a cada
    // openVoucherBatchDetail.
    voucherStatusFilter: 'all',
    // Busca por substring de código na tela de detalhe do lote — mesmo
    // caráter efêmero de campaignClientSearch: não persiste, reseta a cada
    // openVoucherBatchDetail.
    voucherCodeSearch: '',
    // Carregados sob demanda (loadStats), só quando a tela "Minhas
    // estatísticas" abre — mesmo padrão de campaignsLoaded acima, incluindo
    // o guard de chamada concorrente (statsLoading) e o estado de erro com
    // retry (statsError). statsLoaded é invalidado (volta a false) direto em
    // setTaskStatus/deleteTask/deleteProject, pontos únicos por onde toda
    // mutação que muda os totais agregados passa — ver comentários lá.
    // Seleção múltipla (modo seleção + lote Concluir/Agendar). Efêmera: nunca
    // persistida (nem em localPrefs), some ao trocar filtro/visão/tela.
    selection: { active: false, ids: new Set() },
    statsLoaded: false,
    statsLoading: false,
    statsError: null,
    statsDoneTasks: [], // [{ id, projectId, completedDate }]
    statsCompletions: [], // [{ id, taskId, completedOn }]
    statsTaskProjectMap: {}, // { [taskId]: projectId }, TODAS as tarefas do usuário
    // Mapa taskId -> [tagId, ...]. Não é persistido: reconstruído a cada
    // loadInitialData a partir das linhas de task_tags.
    taskTags: {},
    // Mapa taskId -> [{id, taskId, userId, content, createdAt}, ...],
    // carregado sob demanda (loadComments) ao abrir o modal de edição de
    // uma tarefa — não faz parte de loadInitialData.
    commentsByTask: {},
    // Texto de busca digitado no momento — não persiste entre recarregamentos.
    search: '',
    // Filtro rápido de status na tela de detalhe da campanha — efêmero,
    // igual "search" acima: não persiste, reseta a cada openCampaignDetail.
    campaignClientStatusFilter: 'all',
    // Busca por nome na tela de detalhe da campanha — mesmo caráter efêmero
    // do filtro de status acima.
    campaignClientSearch: '',
    // Ano selecionado no bloco "Resultado" (renovados/perdidos) da tela de
    // detalhe — mesmo caráter efêmero acima: não persiste, reseta a cada
    // openCampaignDetail pro ano corrente. 'all' = todos os anos.
    campaignOutcomeYear: '',
    // Estado do import do Todoist (sem otimismo — a UI só mostra loading).
    importStatus: { loading: false, error: null },
    ui: localPrefs.load()
  };

  let currentUserId = null;
  let onAuthError = null;

  function subscribe(fn) {
    listeners.push(fn);
  }

  function emit() {
    listeners.forEach((fn) => fn(state));
  }

  function persistUi() {
    localPrefs.save(state.ui);
  }

  function getState() {
    return state;
  }

  function setAuthErrorHandler(fn) {
    onAuthError = fn;
  }

  function isAuthError(error) {
    return !!error && (error.code === 'PGRST301' || /jwt/i.test(error.message || ''));
  }

  function handleMutationError(context, error) {
    console.error(context, error);
    if (isAuthError(error) && onAuthError) {
      onAuthError();
      return;
    }
    // Sem isso, uma mutação que falha (ex: rede, permissão) parecia
    // simplesmente "não salvar" sem nenhum aviso pro usuário.
    alert(`${context}. Tente novamente.`);
  }

  function mapProjectFromRow(row) {
    return {
      id: row.id,
      name: row.name,
      color: row.color,
      isFavorite: !!row.is_favorite,
      position: row.position,
      boardPosition: row.board_position
    };
  }

  // Posição fracionária: a nova entra na média entre os vizinhos (ou
  // ±1000 se for na ponta/lista vazia). Isso permite reordenar sem
  // renumerar todo mundo. POSITION_GAP_EPSILON é o limite de segurança —
  // abaixo dele, a precisão de double já não garante mais uma inserção no
  // meio, e reindexamos em lote (ver reindexProjectPositions/
  // reindexSessionPositions). Na prática, o espaçamento inicial de 1000
  // permite dezenas de inserções no MESMO ponto antes de chegar perto do
  // limite, então reindexação deve ser raríssima.
  const POSITION_GAP_EPSILON = 1e-7;

  function calculateNewPosition(prevPosition, nextPosition) {
    if (prevPosition == null && nextPosition == null) return 1000;
    if (prevPosition == null) return nextPosition - 1000;
    if (nextPosition == null) return prevPosition + 1000;
    return (prevPosition + nextPosition) / 2;
  }

  function needsReindex(prevPosition, nextPosition) {
    if (prevPosition == null || nextPosition == null) return false;
    return nextPosition - prevPosition < POSITION_GAP_EPSILON;
  }

  // Núcleo puro (sem emit/API/rollback, que ficam por conta de cada
  // chamador) do cálculo de arrastar-e-soltar: dado `list` já ordenada
  // pelo campo de posição relevante, remove o item arrastado e o
  // reinsere ao lado do alvo, devolvendo a nova position (média dos
  // vizinhos) e quem são os vizinhos (pro needsReindex de cada chamador).
  // getId/getPosition abstraem qual campo é a "posição" (position ou
  // boardPosition) e servem sidebar, sessões e colunas do Painel com o
  // mesmo código.
  function computeReorderPosition(list, draggedId, targetId, placeAfter, getId, getPosition) {
    const draggedIdx = list.findIndex((item) => getId(item) === draggedId);
    const targetIdx = list.findIndex((item) => getId(item) === targetId);
    if (draggedIdx === -1 || targetIdx === -1 || draggedId === targetId) return null;

    const [removed] = list.splice(draggedIdx, 1);
    const insertAt = list.findIndex((item) => getId(item) === targetId) + (placeAfter ? 1 : 0);
    list.splice(insertAt, 0, removed);

    const prevNeighbor = list[insertAt - 1];
    const nextNeighbor = list[insertAt + 1];
    const prevPosition = prevNeighbor && getId(prevNeighbor) !== draggedId ? getPosition(prevNeighbor) : null;
    const nextPosition = nextNeighbor && getId(nextNeighbor) !== draggedId ? getPosition(nextNeighbor) : null;
    return { newPosition: calculateNewPosition(prevPosition, nextPosition), prevPosition, nextPosition };
  }

  function mapTagFromRow(row) {
    return { id: row.id, name: row.name, color: row.color, isFavorite: !!row.is_favorite };
  }

  function mapSessionFromRow(row) {
    return { id: row.id, projectId: row.project_id, name: row.name, position: row.position };
  }

  function mapApiTokenFromRow(row) {
    return {
      id: row.id,
      name: row.name,
      projectId: row.project_id,
      sessionId: row.session_id,
      createdAt: row.created_at,
      lastUsedAt: row.last_used_at
    };
  }

  function mapCommentFromRow(row) {
    return { id: row.id, taskId: row.task_id, userId: row.user_id, content: row.content, createdAt: row.created_at };
  }

  function mapCampaignFromRow(row) {
    return {
      id: row.id,
      name: row.name,
      kind: row.kind,
      trialDays: row.trial_days,
      alertDays: row.alert_days,
      followupProjectId: row.followup_project_id,
      followupSessionId: row.followup_session_id,
      fup1Date: row.fup1_date,
      fup2Date: row.fup2_date,
      fup3Date: row.fup3_date,
      fup1Message: row.fup1_message,
      fup2Message: row.fup2_message,
      fup3Message: row.fup3_message,
      status: row.status,
      createdAt: row.created_at,
      systemName: row.system_name,
      targetVersion: row.target_version
    };
  }

  function mapCampaignClientFromRow(row) {
    return {
      id: row.id,
      campaignId: row.campaign_id,
      conexaId: row.conexa_id,
      name: row.name,
      phone: row.phone,
      status: row.status,
      fup1Sent: !!row.fup1_sent,
      fup2Sent: !!row.fup2_sent,
      fup3Sent: !!row.fup3_sent,
      trialStart: row.trial_start,
      certExpiry: row.cert_expiry,
      followupTaskId: row.followup_task_id,
      mrr: row.mrr,
      notes: row.notes,
      scheduledAt: row.scheduled_at,
      updatedOn: row.updated_on
    };
  }

  function mapCertificateOutcomeFromRow(row) {
    return {
      id: row.id,
      campaignClientId: row.campaign_client_id,
      campaignId: row.campaign_id,
      outcome: row.outcome,
      occurredOn: row.occurred_on,
      previousExpiry: row.previous_expiry,
      newExpiry: row.new_expiry,
      createdAt: row.created_at
    };
  }

  function mapVoucherBatchFromRow(row) {
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      defaultCostPrice: row.default_cost_price,
      defaultSalePrice: row.default_sale_price,
      status: row.status,
      createdAt: row.created_at
    };
  }

  function mapVoucherFromRow(row) {
    return {
      id: row.id,
      batchId: row.batch_id,
      code: row.code,
      costPrice: row.cost_price,
      salePrice: row.sale_price,
      status: row.status,
      notes: row.notes,
      createdAt: row.created_at
    };
  }

  // Mappers da tela "Minhas estatísticas" (js/stats.js) — rows mínimas dos
  // fetches dedicados de js/api.js, nunca as rows completas de mapTaskFromRow.
  function mapStatsDoneTaskFromRow(row) {
    return { id: row.id, projectId: row.project_id, completedDate: row.completed_date };
  }

  function mapStatsCompletionFromRow(row) {
    return { id: row.id, taskId: row.task_id, completedOn: row.completed_on };
  }

  function mapTaskFromRow(row) {
    return {
      id: row.id,
      title: row.title,
      projectId: row.project_id,
      sessionId: row.session_id,
      dueDate: row.due_date,
      dueTime: row.due_time,
      recurring: row.recurring,
      recurrence: row.recurrence,
      description: row.description,
      status: row.status,
      completedDate: row.completed_date,
      parentTaskId: row.parent_task_id,
      position: row.position,
      createdAt: row.created_at ? new Date(row.created_at).getTime() : Date.now()
    };
  }

  function getFilteredTasks() {
    const { tasks, ui, search } = state;
    const today = utils.todayISO();
    // "Em breve" é uma janela corrida (hoje + 7 dias seguintes), não a
    // semana de calendário — bate com o mesmo período usado no Painel
    // agrupado por data (ver buildDateColumns em render.js).
    const upcomingEnd = utils.addDaysISO(today, 7);
    const query = search.trim().toLowerCase();

    return tasks.filter((t) => {
      // Subtarefas nunca aparecem como linha/card independente — só
      // aninhadas dentro da tarefa mãe (ver getSubtasks).
      if (t.parentTaskId) return false;
      // Visão "Recorrentes": ignora projeto/etiqueta/período, mostra só as
      // recorrentes de qualquer lugar (mas ainda respeita uma busca).
      if (ui.recurringOnly) return t.recurrence && (!query || t.title.toLowerCase().includes(query));
      if (ui.projectFilter !== 'all' && t.projectId !== ui.projectFilter) return false;
      if (ui.tagFilter && !(state.taskTags[t.id] || []).includes(ui.tagFilter)) return false;
      // Buscando por texto, o filtro de período não se aplica — a busca
      // precisa achar a tarefa não importa quando ela vence.
      if (query) return t.title.toLowerCase().includes(query);
      if (ui.period === 'all') return true;
      // No modelo Todoist a recorrente tem due_date real (avança pra próxima
      // ocorrência só ao concluir, ver setTaskStatus) — por isso ela não
      // precisa de bypass aqui, o filtro por data abaixo já a posiciona no
      // período certo como qualquer outra tarefa.
      if (!t.dueDate) return false;
      // Atrasada (vencida e não concluída) sempre aparece, não importa o
      // período — senão ela "some" de vista assim que passa o dia.
      if (t.status !== 'done' && utils.isOverdue(t.dueDate, today)) return true;
      if (ui.period === 'today') return t.dueDate === today;
      if (ui.period === 'week') return utils.isDateInRange(t.dueDate, today, upcomingEnd);
      if (ui.period === 'month') return t.dueDate.slice(0, 7) === today.slice(0, 7);
      return true;
    });
  }

  function getSubtasks(parentTaskId) {
    // Tarefas criadas pela API (create_task_v2) gravam todas as subtarefas na
    // mesma transação: created_at sai idêntico e só position guarda a ordem
    // certa. As criadas à mão têm position null e ficam no fim, por criação.
    return state.tasks
      .filter((t) => t.parentTaskId === parentTaskId)
      .sort((a, b) => {
        const aPos = a.position == null ? Infinity : a.position;
        const bPos = b.position == null ? Infinity : b.position;
        if (aPos !== bPos) return aPos < bPos ? -1 : 1;
        return a.createdAt - b.createdAt;
      });
  }

  function getTaskTags(taskId) {
    const ids = state.taskTags[taskId] || [];
    return ids.map((id) => state.tags.find((tag) => tag.id === id)).filter(Boolean);
  }

  function getComments(taskId) {
    return state.commentsByTask[taskId] || [];
  }

  function getSessionsForProject(projectId) {
    return state.sessions.filter((s) => s.projectId === projectId).sort((a, b) => a.position - b.position);
  }

  function getApiTokens() {
    return state.apiTokens;
  }

  // Carregado sob demanda (só quando a tela de Integrações abre), não no
  // bootstrap geral — é uma lista de baixo tráfego que a maioria das
  // sessões nunca chega a abrir.
  async function loadApiTokens() {
    const { data, error } = await api.fetchApiTokens(currentUserId);
    if (error) {
      handleMutationError('Falha ao carregar tokens de API', error);
      return;
    }
    state.apiTokens = (data || []).map(mapApiTokenFromRow);
    emit();
  }

  async function createApiToken({ name, projectId, sessionId }) {
    try {
      const token = await api.createApiTokenRpc({ name, projectId, sessionId });
      await loadApiTokens();
      return token;
    } catch (error) {
      handleMutationError('Falha ao criar token de API', error);
      return null;
    }
  }

  // Métricas por campanha são calculadas aqui, no client, a partir da
  // contagem real de campaign_clients por status — nunca persistidas como
  // coluna agregada (evita duas fontes de verdade dessincronizando).
  function getCampaignClientCounts(campaignId) {
    const clients = state.campaignClients.filter((c) => c.campaignId === campaignId);
    const counts = { total: clients.length, sem_resposta: 0, respondeu: 0, trial: 0, convertido: 0, recusou: 0 };
    clients.forEach((c) => {
      counts[c.status] = (counts[c.status] || 0) + 1;
    });
    return counts;
  }

  // Métricas do cabeçalho da tela de detalhe — distinta de
  // getCampaignClientCounts (que é contagem EXATA por status, usada só na
  // lista). Aqui "responded" é status ALÉM de sem_resposta (respondeu +
  // trial + convertido + recusou somados), não o status literal
  // "respondeu" — fácil de confundir com counts.respondeu acima, que é
  // outra coisa. Recalcula do zero a cada chamada: como toda mutação de
  // cliente passa por emit() -> renderAll() -> renderCampaignDetail(), as
  // métricas atualizam sozinhas, sem nenhuma assinatura/cache.
  function getCampaignMetrics(campaignId) {
    const campaign = state.campaigns.find((c) => c.id === campaignId);
    const clients = state.campaignClients.filter((c) => c.campaignId === campaignId);
    const total = clients.length;

    if (campaign && campaign.kind === 'certificados') {
      // Só Pipeline (estado atual) — Resultado (renovados/perdidos/taxa) vem
      // de certificate_outcomes via getCampaignOutcomeMetrics, não daqui:
      // status atual perde o histórico assim que o ciclo reinicia pra
      // 'pendente' (ver comentário no topo de 0021_certificate_outcomes.sql).
      const withExpiry = clients.filter((c) => !!c.certExpiry).length;
      const pendentes = clients.filter((c) => c.status === 'pendente').length;
      const avisados = clients.filter((c) => c.status === 'avisado').length;
      return { total, withExpiry, pendentes, avisados };
    }

    if (campaign && campaign.kind === 'atualizacao') {
      const pendentes = clients.filter((c) => c.status === 'pendente').length;
      const agendados = clients.filter((c) => c.status === 'agendado').length;
      const atualizados = clients.filter((c) => c.status === 'atualizado').length;
      const recusadosOuNaoLocalizados = clients.filter(
        (c) => c.status === 'recusou' || c.status === 'nao_localizado'
      ).length;
      const completionRate = total > 0 ? atualizados / total : 0;
      return { total, pendentes, agendados, atualizados, recusadosOuNaoLocalizados, completionRate };
    }

    const responded = clients.filter((c) => c.status !== 'sem_resposta').length;
    const trial = clients.filter((c) => c.status === 'trial').length;
    const convertido = clients.filter((c) => c.status === 'convertido').length;
    const mrrAdicional = clients
      .filter((c) => c.status === 'convertido')
      .reduce((sum, c) => sum + (Number(c.mrr) || 0), 0);
    const conversionRate = total > 0 ? convertido / total : 0;
    return { total, responded, trial, convertido, mrrAdicional, conversionRate };
  }

  // Bloco "Resultado" da tela de detalhe (certificados) — de
  // certificate_outcomes, nunca de campaign_clients.status (essa é a
  // diferença deliberada com getCampaignMetrics acima). year é uma string
  // ('YYYY') ou 'all'. Pipeline (getCampaignMetrics) nunca é filtrado por
  // ano — só este bloco.
  function getCampaignOutcomeMetrics(campaignId, year) {
    const outcomes = state.certificateOutcomes.filter((o) => {
      if (o.campaignId !== campaignId) return false;
      return year === 'all' || o.occurredOn.slice(0, 4) === year;
    });
    const renovados = outcomes.filter((o) => o.outcome === 'renovado').length;
    const perdidos = outcomes.filter((o) => o.outcome === 'perdido').length;
    const renewalRate = renovados + perdidos > 0 ? renovados / (renovados + perdidos) : 0;
    return { renovados, perdidos, renewalRate };
  }

  // Anos disponíveis pro seletor do bloco Resultado — o ano corrente sempre
  // entra, mesmo sem nenhum evento ainda, pra garantir uma opção válida
  // selecionável no primeiro acesso da campanha.
  function getCertificateOutcomeYears(campaignId) {
    const years = new Set(
      state.certificateOutcomes.filter((o) => o.campaignId === campaignId).map((o) => o.occurredOn.slice(0, 4))
    );
    years.add(utils.todayISO().slice(0, 4));
    return Array.from(years).sort((a, b) => b.localeCompare(a));
  }

  // Histórico de renovações de 1 cliente — badge "3×" na linha da tabela
  // (js/render.js). Só conta outcome 'renovado' (perdido não entra na
  // contagem "quantas vezes já renovou").
  function getClientRenewalHistory(clientId) {
    const renewals = state.certificateOutcomes.filter(
      (o) => o.campaignClientId === clientId && o.outcome === 'renovado'
    );
    const years = renewals.map((o) => o.occurredOn.slice(0, 4)).sort();
    return { count: renewals.length, years };
  }

  // IDs de campaign_clients com pelo menos 1 evento `outcome` no `year` dado
  // — usado pelos filtros "Renovado"/"Perdido" da tela de detalhe
  // (js/render.js), que (só pra certificados) filtram por EVENTO em
  // certificate_outcomes, não por status atual (mesmo motivo de
  // getCampaignOutcomeMetrics vs. getCampaignMetrics). year é 'YYYY' ou 'all'.
  function getCampaignClientIdsByOutcome(campaignId, outcome, year) {
    const ids = new Set();
    state.certificateOutcomes.forEach((o) => {
      if (o.campaignId !== campaignId || o.outcome !== outcome) return;
      if (year !== 'all' && o.occurredOn.slice(0, 4) !== year) return;
      ids.add(o.campaignClientId);
    });
    return ids;
  }

  // Métricas do lote de vouchers — nunca persistidas como coluna agregada
  // (mesma razão de getCampaignMetrics: evita duas fontes de verdade
  // dessincronizando). Recalculada do zero a cada chamada; usada tanto nos
  // cards da tela de detalhe (todos os campos) quanto no resumo dos cards da
  // lista (subconjunto Total/Vendidos/Lucro) — uma função só, sem duplicar
  // em duas versões como Campanhas faz (lá se justifica por ter dois
  // "kinds" de campanha; aqui não há essa divergência).
  function getVoucherBatchMetrics(batchId) {
    const list = state.vouchers.filter((v) => v.batchId === batchId);
    const byStatus = (s) => list.filter((v) => v.status === s);
    const vendidos = byStatus('vendido');
    const receita = vendidos.reduce((sum, v) => sum + (Number(v.salePrice) || 0), 0);
    const custoTotal = vendidos.reduce((sum, v) => sum + (Number(v.costPrice) || 0), 0);
    const lucro = receita - custoTotal;
    return {
      total: list.length,
      disponiveis: byStatus('disponivel').length,
      reservados: byStatus('reservado').length,
      vendidos: vendidos.length,
      receita,
      custoTotal,
      lucro,
      margem: receita > 0 ? lucro / receita : 0,
      ticketMedio: vendidos.length > 0 ? receita / vendidos.length : 0
    };
  }

  // Navegação pra tela de detalhe — screen/campaignDetailId persistem
  // (mesmo mecanismo de projectFilter/tagFilter), então F5 dentro do
  // detalhe reabre na mesma campanha.
  function openCampaignDetail(campaignId) {
    state.ui.screen = 'campaignDetail';
    state.ui.campaignDetailId = campaignId;
    state.campaignClientStatusFilter = 'all';
    state.campaignClientSearch = '';
    state.campaignOutcomeYear = utils.todayISO().slice(0, 4);
    persistUi();
    emit();
  }

  function setCampaignClientStatusFilter(status) {
    state.campaignClientStatusFilter = status;
    emit();
  }

  function setCampaignClientSearch(query) {
    state.campaignClientSearch = query;
    emit();
  }

  function setCampaignOutcomeYear(year) {
    state.campaignOutcomeYear = year;
    emit();
  }

  // Navegação pra tela de detalhe do lote — mesmo molde de
  // openCampaignDetail: screen/voucherBatchDetailId persistem juntos
  // (localPrefs), então F5 dentro do detalhe reabre no mesmo lote.
  function openVoucherBatchDetail(batchId) {
    state.ui.screen = 'voucherBatchDetail';
    state.ui.voucherBatchDetailId = batchId;
    state.voucherStatusFilter = 'all';
    state.voucherCodeSearch = '';
    persistUi();
    emit();
  }

  function setVoucherStatusFilter(status) {
    state.voucherStatusFilter = status;
    emit();
  }

  function setVoucherCodeSearch(query) {
    state.voucherCodeSearch = query || '';
    emit();
  }

  // Carregado sob demanda (só quando a tela Campanhas abre), não no
  // loadInitialData geral — mesmo padrão de loadApiTokens.
  // Guard contra chamadas concorrentes (gatilho de boot + clique na
  // sidebar podem disparar quase juntos) — nunca contra retry sequencial:
  // campaignsLoading sempre volta a false no fim, sucesso ou erro, então
  // um clique em "Tentar de novo" depois de uma falha sempre dispara de novo.
  async function loadCampaigns() {
    if (state.campaignsLoading) return;
    state.campaignsLoading = true;
    state.campaignsError = null;
    emit();
    try {
      const [campaignsRes, clientsRes, outcomesRes] = await Promise.all([
        api.fetchCampaigns(),
        api.fetchCampaignClients(),
        api.fetchCertificateOutcomes()
      ]);
      const error = campaignsRes.error || clientsRes.error || outcomesRes.error;
      if (error) throw error;
      state.campaigns = (campaignsRes.data || []).map(mapCampaignFromRow);
      state.campaignClients = (clientsRes.data || []).map(mapCampaignClientFromRow);
      state.certificateOutcomes = (outcomesRes.data || []).map(mapCertificateOutcomeFromRow);
      state.campaignsLoaded = true;
      state.campaignsLoading = false;
      state.campaignsError = null;
      emit();
    } catch (error) {
      console.error('Falha ao carregar campanhas', error);
      state.campaignsLoading = false;
      state.campaignsError = error;
      emit();
      // Erro de autenticação (ex: JWT expirado) força logout, igual ao
      // resto do app — sem alert() aqui: a UI já mostra o estado de erro
      // com "Tentar de novo", um alert bloqueante seria redundante.
      if (isAuthError(error) && onAuthError) onAuthError();
    }
  }

  // Carregado sob demanda (só quando a tela "Minhas estatísticas" abre), não
  // no loadInitialData geral — mesmo padrão de loadCampaigns acima, incluindo
  // o guard de chamada concorrente e o tratamento de erro (sem alert(): é
  // leitura, não mutação, a UI mostra o estado de erro com "Tentar de novo").
  // `force` (chamado pelo botão "Atualizar" da tela) ignora o cache e refaz
  // a busca mesmo com statsLoaded já true — cobre conclusões feitas em outro
  // dispositivo/aba, que não passam pela invalidação local de statsLoaded.
  async function loadStats(force) {
    if (state.statsLoading) return;
    if (state.statsLoaded && !force) return;
    state.statsLoading = true;
    state.statsError = null;
    emit();
    try {
      const [doneRes, complRes, mapRes] = await Promise.all([
        api.fetchAllDoneTasks(),
        api.fetchTaskCompletions(),
        api.fetchTaskProjectMap()
      ]);
      const error = doneRes.error || complRes.error || mapRes.error;
      if (error) throw error;
      state.statsDoneTasks = (doneRes.data || []).map(mapStatsDoneTaskFromRow);
      state.statsCompletions = (complRes.data || []).map(mapStatsCompletionFromRow);
      const taskProjectMap = {};
      (mapRes.data || []).forEach((row) => {
        taskProjectMap[row.id] = row.project_id;
      });
      state.statsTaskProjectMap = taskProjectMap;
      state.statsLoaded = true;
      state.statsLoading = false;
      state.statsError = null;
      emit();
    } catch (error) {
      console.error('Falha ao carregar estatísticas', error);
      state.statsLoading = false;
      state.statsError = error;
      emit();
      if (isAuthError(error) && onAuthError) onAuthError();
    }
  }

  // Carregado sob demanda (só quando a tela Vouchers abre), não no
  // loadInitialData geral — mesmo padrão de loadCampaigns, incluindo o
  // guard de chamada concorrente (voucherBatchesLoading sempre volta a
  // false no fim, sucesso ou erro, então um retry nunca fica bloqueado).
  async function loadVoucherBatches() {
    if (state.voucherBatchesLoading) return;
    state.voucherBatchesLoading = true;
    state.voucherBatchesError = null;
    emit();
    try {
      const [batchesRes, vouchersRes] = await Promise.all([api.fetchVoucherBatches(), api.fetchVouchers()]);
      const error = batchesRes.error || vouchersRes.error;
      if (error) throw error;
      state.voucherBatches = (batchesRes.data || []).map(mapVoucherBatchFromRow);
      state.vouchers = (vouchersRes.data || []).map(mapVoucherFromRow);
      state.voucherBatchesLoaded = true;
      state.voucherBatchesLoading = false;
      state.voucherBatchesError = null;
      emit();
    } catch (error) {
      console.error('Falha ao carregar vouchers', error);
      state.voucherBatchesLoading = false;
      state.voucherBatchesError = error;
      emit();
      if (isAuthError(error) && onAuthError) onAuthError();
    }
  }

  // Criação de campanha: sem update otimista (é uma inserção em lote de
  // campanha + clientes, não uma mutação isolada) — mesma exceção do import
  // do Todoist. Se o insert de campaign_clients falhar, a campanha já
  // inserida fica inserida (sem rollback parcial); o estado real é
  // recarregado via loadCampaigns no final.
  async function createCampaignWithClients(fields, clients) {
    state.campaignImportStatus = { loading: true, error: null };
    emit();
    try {
      const { data: campaignRow, error: cErr } = await api.insertCampaign(currentUserId, fields);
      if (cErr) throw cErr;

      if (clients.length > 0) {
        // Default de status por kind: sem isso, o insert cairia no default
        // da coluna ('sem_resposta'), que não existe no vocabulário de
        // certificados/atualizacao e ficaria sem label na tela de detalhe.
        const defaultStatus = fields.kind === 'vendas' ? 'sem_resposta' : 'pendente';
        const rows = clients.map((c) => ({
          campaign_id: campaignRow.id,
          user_id: currentUserId,
          conexa_id: c.conexaId || null,
          name: c.name,
          phone: c.phone || null,
          status: defaultStatus
        }));
        const { error: ccErr } = await api.insertCampaignClientsBatch(rows);
        if (ccErr) throw ccErr;
      }

      await loadCampaigns();
      state.campaignImportStatus = { loading: false, error: null };
      emit();
      return { ok: true };
    } catch (err) {
      state.campaignImportStatus = { loading: false, error: err };
      emit();
      handleMutationError('Falha ao criar campanha (import ficou incompleto)', err);
      return { ok: false, error: err };
    }
  }

  // Criação de lote de vouchers: sem update otimista, mesma exceção
  // documentada de createCampaignWithClients (inserção em lote, não mutação
  // isolada). Se o insert de vouchers falhar, o lote já inserido fica
  // inserido (sem rollback parcial); o estado real é recarregado via
  // loadVoucherBatches no final.
  async function createVoucherBatchWithVouchers(fields, vouchers) {
    state.voucherImportStatus = { loading: true, error: null };
    emit();
    try {
      const { data: batchRow, error: bErr } = await api.insertVoucherBatch(currentUserId, fields);
      if (bErr) throw bErr;

      if (vouchers.length > 0) {
        const rows = vouchers.map((v) => ({
          batch_id: batchRow.id,
          user_id: currentUserId,
          code: v.code,
          cost_price: fields.defaultCostPrice,
          sale_price: fields.defaultSalePrice,
          status: v.status
        }));
        const { error: vErr } = await api.insertVouchersBatch(rows);
        if (vErr) throw vErr;
      }

      await loadVoucherBatches();
      state.voucherImportStatus = { loading: false, error: null };
      emit();
      return { ok: true, batchId: batchRow.id };
    } catch (err) {
      state.voucherImportStatus = { loading: false, error: err };
      emit();
      // Mensagem específica pros códigos de erro mais prováveis aqui (em vez
      // do texto genérico de handleMutationError) — sem isso, uma violação
      // de unique(user_id, code) (código já importado antes) ou do check de
      // status/preço fica indistinguível de qualquer outra falha pro
      // usuário, que só vê "tente novamente" sem saber o motivo real.
      // Códigos padrão do Postgres, repassados pelo Supabase/PostgREST em
      // error.code — mesmo padrão já usado por isAuthError acima.
      let context = 'Falha ao criar lote de vouchers (import ficou incompleto)';
      if (err && err.code === '23505') {
        context = 'Falha ao criar lote: um ou mais códigos deste arquivo já foram importados antes por você (código repetido não é permitido)';
      } else if (err && err.code === '23514') {
        context = 'Falha ao criar lote: algum valor não passou pelas regras do banco (status/preço inválido)';
      }
      handleMutationError(context, err);
      return { ok: false, error: err };
    }
  }

  // Inserção manual (botão "+ Adicionar cliente" no detalhe da campanha) —
  // mesmo molde de addSession: linha otimista com id temporário entra na
  // tabela na hora (métricas recalculam sozinhas via emit -> renderCampaignDetail),
  // e é substituída pela linha real quando o insert confirma; erro remove a
  // otimista pelo tempId.
  function addCampaignClient(campaignId, { name, phone, notes }) {
    const campaign = state.campaigns.find((c) => c.id === campaignId);
    const defaultStatus = campaign && campaign.kind === 'certificados' ? 'pendente' : 'sem_resposta';
    const tempId = `tmp-${utils.uid()}`;
    const optimistic = {
      id: tempId,
      campaignId,
      conexaId: null,
      name: name.trim(),
      phone: phone ? phone.trim() : null,
      status: defaultStatus,
      fup1Sent: false,
      fup2Sent: false,
      fup3Sent: false,
      trialStart: null,
      certExpiry: null,
      followupTaskId: null,
      mrr: 0,
      notes: notes ? notes.trim() : null
    };
    state.campaignClients.push(optimistic);
    emit();

    api
      .insertCampaignClientRow(currentUserId, {
        campaignId,
        name: optimistic.name,
        phone: optimistic.phone,
        notes: optimistic.notes,
        status: defaultStatus
      })
      .then(({ data, error }) => {
        if (error) {
          state.campaignClients = state.campaignClients.filter((c) => c.id !== tempId);
          emit();
          handleMutationError('Falha ao adicionar cliente', error);
          return;
        }
        const idx = state.campaignClients.findIndex((c) => c.id === tempId);
        if (idx !== -1) state.campaignClients[idx] = mapCampaignClientFromRow(data);
        emit();
      });
  }

  // Inserção manual (botão "+ Adicionar voucher" no detalhe do lote) —
  // mesmo molde de addCampaignClient: linha otimista com id temporário
  // entra na tabela na hora (métricas recalculam sozinhas via emit ->
  // renderVoucherBatchDetail), substituída pela linha real quando o insert
  // confirma; erro remove a otimista pelo tempId. Sem lógica de default por
  // "kind" (isso é específico de campanha) — status sempre nasce
  // 'disponivel' aqui.
  function addVoucher(batchId, { code, costPrice, salePrice, notes }) {
    const tempId = `tmp-${utils.uid()}`;
    const optimistic = {
      id: tempId,
      batchId,
      code: code.trim(),
      costPrice,
      salePrice,
      status: 'disponivel',
      notes: notes ? notes.trim() : null
    };
    state.vouchers.push(optimistic);
    emit();

    api
      .insertVoucherRow(currentUserId, {
        batchId,
        code: optimistic.code,
        costPrice: optimistic.costPrice,
        salePrice: optimistic.salePrice,
        notes: optimistic.notes
      })
      .then(({ data, error }) => {
        if (error) {
          state.vouchers = state.vouchers.filter((v) => v.id !== tempId);
          emit();
          handleMutationError('Falha ao adicionar voucher', error);
          return;
        }
        const idx = state.vouchers.findIndex((v) => v.id === tempId);
        if (idx !== -1) state.vouchers[idx] = mapVoucherFromRow(data);
        emit();
      });
  }

  // Mutação otimista genérica de 1 patch por vez (nunca mistura campos de
  // fontes diferentes no mesmo patch) — molde de toggleProjectFavorite/
  // updateProject: snapshot, muta, emit, chama API, reverte no erro.
  // Ao ativar trial (patch.status === 'trial'): marca trial_start = hoje
  // (só se ainda vazio) no mesmo patch, e — de forma assíncrona, depois da
  // mutação otimista já ter emitido — cria a tarefa de acompanhamento pelo
  // fluxo normal do app (addTask), guardando o id em followup_task_id.
  // Idempotente por followupTaskId (não por status): sair e voltar pra
  // trial não duplica a tarefa. 'convertido'/'recusou' não tocam nisso —
  // são só o patch genérico normal, encerramento da tarefa é manual.
  // certificateOutcome ('renovado'|'perdido', opcional, ver js/app.js) NÃO é
  // coluna de campaign_clients — é um sinalizador do chamador dizendo "isto
  // foi uma renovação/perda de certificado", removido do patch antes de ir
  // pra API. Não dá pra inferir isso só do patch.status final: o reinício
  // imediato do ciclo manda status:'pendente' direto, pulando por cima de
  // 'renovado' (ver 0021_certificate_outcomes.sql) — só quem capturou a
  // escolha do usuário no <select> (app.js) sabe que isso foi um desfecho.
  async function updateCampaignClientField(id, patch) {
    const c = state.campaignClients.find((x) => x.id === id);
    if (!c) return;
    const previous = { ...c };
    const { certificateOutcome, ...rest } = patch;
    const isActivatingTrial = rest.status === 'trial';
    const effectivePatch = { ...rest };
    if (isActivatingTrial && !c.trialStart) {
      effectivePatch.trialStart = utils.todayISO();
    }

    Object.assign(c, effectivePatch);
    emit();
    api.updateCampaignClientRow(id, effectivePatch).then(({ error }) => {
      if (error) {
        Object.assign(c, previous);
        emit();
        handleMutationError('Falha ao atualizar cliente da campanha', error);
      }
    });

    // Guarda de idempotência: só registra se o status realmente mudou (nunca
    // em reenvio do mesmo patch) — ver comentário acima sobre por que o
    // gatilho é o sinalizador explícito, não o valor final de status.
    if (certificateOutcome && previous.status !== c.status) {
      recordCertificateOutcome(c.campaignId, id, certificateOutcome, {
        previousExpiry: previous.certExpiry,
        newExpiry: effectivePatch.certExpiry !== undefined ? effectivePatch.certExpiry : null
      });
    }

    const campaign = state.campaigns.find((camp) => camp.id === c.campaignId);
    await runUpdateCampaignAutomation(campaign, id, c, previous, effectivePatch);

    if (!isActivatingTrial || previous.followupTaskId) return;

    if (!campaign || !campaign.followupProjectId) {
      console.error('Trial ativado sem projeto de destino configurado na campanha', c.campaignId);
      alert(
        'Cliente marcado como trial, mas a campanha não tem projeto de destino configurado — a tarefa de acompanhamento não foi criada. Configure o projeto na campanha e crie a tarefa manualmente se precisar.'
      );
      return;
    }

    const task = await addTask({
      title: `Acompanhar trial: ${c.name} (${c.phone || ''})`,
      projectId: campaign.followupProjectId,
      sessionId: campaign.followupSessionId || null,
      dueDate: utils.addDaysISO(utils.todayISO(), 7)
    });
    if (task) {
      updateCampaignClientField(id, { followupTaskId: task.id });
    }
  }

  // Automação status-driven da campanha 'atualizacao' (diferente da automação
  // date-driven de certificados, que roda no boot via processCertificateAlerts
  // — aqui a tarefa nasce/muda reagindo à própria mutação do cliente, sem
  // varredura). followup_task_id continua sendo o mecanismo de idempotência,
  // igual aos outros dois kinds. Guards (projeto ausente, já tem tarefa,
  // 'agendado' sem data) ficam documentados nos comentários de cada branch.
  async function runUpdateCampaignAutomation(campaign, id, c, previous, effectivePatch) {
    if (!campaign || campaign.kind !== 'atualizacao') return;

    const isSchedulingNow = effectivePatch.status === 'agendado' && !previous.followupTaskId;
    const isReschedule =
      effectivePatch.scheduledAt !== undefined && c.status === 'agendado' && previous.followupTaskId;
    const isCancelingSchedule =
      previous.status === 'agendado' &&
      (effectivePatch.status === 'recusou' || effectivePatch.status === 'nao_localizado') &&
      previous.followupTaskId;
    // Concluir a tarefa junto (não pedido explicitamente, mas evita a mesma
    // tarefa órfã em "Hoje"/"Atrasada" que o cancelamento acima já evita) —
    // fácil de remover se não for desejado.
    const isCompleting = effectivePatch.status === 'atualizado' && previous.followupTaskId;

    if (isSchedulingNow) {
      // 'agendado' sem scheduled_at é bloqueado em js/app.js antes de chamar
      // este fluxo (mantendo o status anterior) — guard aqui é só defesa
      // extra, nunca deveria disparar na prática.
      if (!c.scheduledAt) return;
      if (!campaign.followupProjectId) {
        console.error('Atualização agendada sem projeto de destino configurado na campanha', c.campaignId);
        alert(
          'Cliente marcado como agendado, mas a campanha não tem projeto de destino configurado — a tarefa não foi criada. Configure o projeto na campanha e crie a tarefa manualmente se precisar.'
        );
        return;
      }
      const { dueDate, dueTime } = utils.splitScheduledAt(c.scheduledAt);
      const task = await addTask({
        title: `Atualizar ${campaign.systemName || ''}: ${c.name} (${c.phone || ''})`,
        projectId: campaign.followupProjectId,
        sessionId: campaign.followupSessionId || null,
        dueDate,
        dueTime
      });
      if (task) {
        updateCampaignClientField(id, { followupTaskId: task.id });
      }
      return;
    }

    if (isReschedule) {
      rescheduleFollowupTask(previous.followupTaskId, c.scheduledAt);
      return;
    }

    if (isCancelingSchedule) {
      deleteTask(previous.followupTaskId);
      updateCampaignClientField(id, { followupTaskId: null });
      return;
    }

    if (isCompleting) {
      setTaskStatus(previous.followupTaskId, 'done');
    }
  }

  // Reagenda a MESMA tarefa (nunca cria uma nova, nunca deixa a antiga
  // órfã) quando o usuário muda scheduled_at com o cliente já 'agendado'.
  // updateTask exige o objeto completo (não é patch parcial), por isso
  // reaproveita os campos atuais da tarefa e só troca dueDate/dueTime.
  function rescheduleFollowupTask(taskId, scheduledAtIso) {
    const task = state.tasks.find((t) => t.id === taskId);
    if (!task) return; // tarefa apagada manualmente fora do fluxo — nada a reagendar
    const { dueDate, dueTime } = utils.splitScheduledAt(scheduledAtIso);
    updateTask(taskId, {
      title: task.title,
      projectId: task.projectId,
      sessionId: task.sessionId,
      dueDate,
      dueTime,
      recurrence: task.recurrence,
      description: task.description
    });
  }

  // Grava 1 evento de desfecho de certificado (0021_certificate_outcomes.sql)
  // — chamado só por updateCampaignClientField, nunca direto. Otimista com
  // rollback (molde de addCampaignClient/addVoucher: id temporário, troca
  // pelo real no sucesso, remove no erro) — diferente do fire-and-forget de
  // insertTaskCompletion porque, ao contrário de task_completions, este
  // array É espelhado em state e consumido ao vivo pela UI (badge de
  // renovações, métricas do bloco Resultado).
  function recordCertificateOutcome(campaignId, campaignClientId, outcome, { previousExpiry, newExpiry }) {
    const tempId = `tmp-${utils.uid()}`;
    const optimistic = {
      id: tempId,
      campaignClientId,
      campaignId,
      outcome,
      occurredOn: utils.todayISO(),
      previousExpiry: previousExpiry || null,
      newExpiry: newExpiry || null
    };
    state.certificateOutcomes.push(optimistic);
    emit();

    api
      .insertCertificateOutcome(currentUserId, {
        campaignClientId,
        campaignId,
        outcome,
        occurredOn: optimistic.occurredOn,
        previousExpiry: optimistic.previousExpiry,
        newExpiry: optimistic.newExpiry
      })
      .then(({ data, error }) => {
        if (error) {
          state.certificateOutcomes = state.certificateOutcomes.filter((o) => o.id !== tempId);
          emit();
          handleMutationError('Falha ao registrar desfecho do certificado', error);
          return;
        }
        const idx = state.certificateOutcomes.findIndex((o) => o.id === tempId);
        if (idx !== -1) state.certificateOutcomes[idx] = mapCertificateOutcomeFromRow(data);
        emit();
      });
  }

  // Desfaz (apaga) só o registro de histórico mais recente deste cliente —
  // NUNCA reverte campaign_clients.status/cert_expiry junto (o registro é
  // avulso do estado atual, mesmo espírito do comentário de correção na
  // migration 0021: apagar e, se preciso, deixar o fluxo normal recriar).
  // Uso: corrigir um clique errado no select de status.
  function undoLastCertificateOutcome(clientId) {
    const clientOutcomes = state.certificateOutcomes
      .filter((o) => o.campaignClientId === clientId)
      .sort((a, b) => (a.occurredOn < b.occurredOn ? 1 : a.occurredOn > b.occurredOn ? -1 : 0));
    const last = clientOutcomes[0];
    if (!last) return;

    state.certificateOutcomes = state.certificateOutcomes.filter((o) => o.id !== last.id);
    emit();
    api.deleteCertificateOutcomeRow(last.id).then(({ error }) => {
      if (error) {
        state.certificateOutcomes.push(last);
        emit();
        handleMutationError('Falha ao desfazer registro de desfecho', error);
      }
    });
  }

  // Mutação otimista genérica de 1 patch por vez — cópia direta do molde
  // snapshot/restore de updateCampaignClientField/updateSession, sem o
  // efeito colateral de criar tarefa (isso é específico de trial de
  // campanha). O guard de validação de custo/venda (não gravar entrada não
  // numérica) e o confirm() de reversão de "vendido" ficam no listener em
  // js/app.js, antes de chamar esta função — aqui já chega um patch válido.
  function updateVoucherField(id, patch) {
    const v = state.vouchers.find((x) => x.id === id);
    if (!v) return;
    const previous = { ...v };
    Object.assign(v, patch);
    emit();
    api.updateVoucherRow(id, patch).then(({ error }) => {
      if (error) {
        Object.assign(v, previous);
        emit();
        handleMutationError('Falha ao atualizar voucher', error);
      }
    });
  }

  // Automação de boot: aviso de vencimento de certificado. Chamada em todo
  // boot (js/app.js enterApp, depois de loadInitialData), não em
  // loadCampaigns/state.campaigns (que só carrega quando a tela Campanhas
  // abre) — usa fetches dedicados e leves (api.fetchActiveCertificateCampaigns/
  // fetchEligibleCertificateClients) pra não crescer sem limite todo boot.
  // Fire-and-forget no chamador; try/catch aqui garante que uma falha de
  // rede nunca quebra o boot.
  async function processCertificateAlerts() {
    try {
      const { data: campaigns, error: campErr } = await api.fetchActiveCertificateCampaigns();
      if (campErr) {
        console.error('Falha ao buscar campanhas de certificados na automação de boot', campErr);
        return;
      }
      if (!campaigns || campaigns.length === 0) return;

      const campaignsById = new Map(campaigns.map((c) => [c.id, c]));
      const { data: clients, error: clientErr } = await api.fetchEligibleCertificateClients(
        campaigns.map((c) => c.id)
      );
      if (clientErr) {
        console.error('Falha ao buscar clientes elegíveis pra aviso de certificado', clientErr);
        return;
      }

      const today = utils.todayISO();
      for (const row of clients || []) {
        const campaign = campaignsById.get(row.campaign_id);
        const alertDate = utils.addDaysISO(row.cert_expiry, -(campaign.alert_days || 45));
        if (alertDate > today) continue; // ainda não chegou a data de aviso

        if (!campaign.followup_project_id) {
          console.warn('Campanha de certificados sem projeto de destino — pulando cliente', row.id, campaign.id);
          continue;
        }

        // addTask primeiro: só depois de ter o id real da tarefa é que
        // consideramos o cliente "processado". Se o app fechar/cair entre
        // aqui e a gravação abaixo, o pior caso é uma tarefa órfã (sem
        // followup_task_id apontando pra ela) — nunca duas tarefas pro
        // mesmo cliente neste boot (mesmo gap teórico que já existe hoje
        // no fluxo de trial acima — não é uma regressão nova).
        const task = await addTask({
          title: `Renovar certificado: ${row.name} (${row.phone || ''}) — vence ${utils.formatDateBR(row.cert_expiry)}`,
          projectId: campaign.followup_project_id,
          sessionId: campaign.followup_session_id || null,
          dueDate: alertDate
        });
        if (!task) continue; // addTask já chamou handleMutationError; sem task real, não marca nada

        const { error: updErr } = await api.updateCampaignClientRow(row.id, {
          followupTaskId: task.id,
          status: 'avisado'
        });
        if (updErr) {
          console.error(
            'Tarefa de aviso criada mas falha ao marcar cliente como avisado (tarefa pode ficar órfã)',
            row.id,
            updErr
          );
        }
      }
    } catch (err) {
      console.error('Falha inesperada na automação de aviso de certificados', err);
    }
  }

  // Encerrar/reativar campanha — mesma função nos dois sentidos.
  function setCampaignStatus(id, status) {
    const camp = state.campaigns.find((x) => x.id === id);
    if (!camp) return;
    const previous = camp.status;
    camp.status = status;
    emit();
    api.updateCampaignRow(id, { status }).then(({ error }) => {
      if (error) {
        camp.status = previous;
        emit();
        handleMutationError('Falha ao atualizar status da campanha', error);
      }
    });
  }

  // Encerrar/reativar lote de vouchers — mesma função nos dois sentidos,
  // cópia de setCampaignStatus.
  function setVoucherBatchStatus(id, status) {
    const batch = state.voucherBatches.find((x) => x.id === id);
    if (!batch) return;
    const previous = batch.status;
    batch.status = status;
    emit();
    api.updateVoucherBatchRow(id, { status }).then(({ error }) => {
      if (error) {
        batch.status = previous;
        emit();
        handleMutationError('Falha ao atualizar status do lote', error);
      }
    });
  }

  // Dias de antecedência do aviso (só campanhas kind='certificados') — só
  // editável depois da criação, mesmo molde otimista de setCampaignStatus.
  function updateCampaignAlertDays(id, alertDays) {
    const camp = state.campaigns.find((x) => x.id === id);
    if (!camp) return;
    const previous = camp.alertDays;
    camp.alertDays = alertDays;
    emit();
    api.updateCampaignRow(id, { alertDays }).then(({ error }) => {
      if (error) {
        camp.alertDays = previous;
        emit();
        handleMutationError('Falha ao atualizar dias de antecedência', error);
      }
    });
  }

  // Sem RPC: campaign_clients.campaign_id já tem "on delete cascade" (ver
  // migration 0015), então o DELETE simples já cascateia no banco sozinho.
  // O strip local de campaignClients é só o espelho otimista, mesmo padrão
  // de deleteProject com sessions/tasks.
  function deleteCampaign(id) {
    const removedCampaign = state.campaigns.find((c) => c.id === id);
    const removedClients = state.campaignClients.filter((c) => c.campaignId === id);
    state.campaigns = state.campaigns.filter((c) => c.id !== id);
    state.campaignClients = state.campaignClients.filter((c) => c.campaignId !== id);
    emit();
    api.deleteCampaignRow(id).then(({ error }) => {
      if (error) {
        // Reinsere no fim do array (não na posição original) — a ordem
        // exata só é restaurada no próximo loadCampaigns() (reordena por
        // created_at). Transitório e intencional: só afeta a ordem visual
        // por um instante após uma falha de exclusão, nunca os dados.
        if (removedCampaign) state.campaigns.push(removedCampaign);
        state.campaignClients = state.campaignClients.concat(removedClients);
        emit();
        handleMutationError('Falha ao excluir campanha', error);
      }
    });
  }

  // Exclusão de 1 cliente da lista (mantendo a campanha) — mesmo molde
  // otimista de deleteCampaign, mas removendo só o cliente do array.
  function deleteCampaignClient(id) {
    const removed = state.campaignClients.find((c) => c.id === id);
    state.campaignClients = state.campaignClients.filter((c) => c.id !== id);
    emit();
    api.deleteCampaignClientRow(id).then(({ error }) => {
      if (error) {
        if (removed) state.campaignClients.push(removed);
        emit();
        handleMutationError('Falha ao excluir cliente', error);
      }
    });
  }

  // Sem RPC: vouchers.batch_id já tem "on delete cascade" (migration 0019),
  // então o DELETE simples já cascateia no banco sozinho. O strip local de
  // state.vouchers é só o espelho otimista, mesmo padrão de deleteCampaign.
  function deleteVoucherBatch(id) {
    const removedBatch = state.voucherBatches.find((b) => b.id === id);
    const removedVouchers = state.vouchers.filter((v) => v.batchId === id);
    state.voucherBatches = state.voucherBatches.filter((b) => b.id !== id);
    state.vouchers = state.vouchers.filter((v) => v.batchId !== id);
    emit();
    api.deleteVoucherBatchRow(id).then(({ error }) => {
      if (error) {
        if (removedBatch) state.voucherBatches.push(removedBatch);
        state.vouchers = state.vouchers.concat(removedVouchers);
        emit();
        handleMutationError('Falha ao excluir lote de vouchers', error);
      }
    });
  }

  function deleteApiToken(id) {
    const removed = state.apiTokens.find((t) => t.id === id);
    state.apiTokens = state.apiTokens.filter((t) => t.id !== id);
    emit();

    api.deleteApiTokenRow(id).then(({ error }) => {
      if (error) {
        if (removed) state.apiTokens.push(removed);
        emit();
        handleMutationError('Falha ao excluir token de API', error);
      }
    });
  }

  async function loadInitialData(userId) {
    currentUserId = userId;
    const [projectsRes, sessionsRes, tasksRes, tagsRes, taskTagsRes] = await Promise.all([
      api.fetchProjects(),
      api.fetchSessions(),
      api.fetchTasks(),
      api.fetchTags(),
      api.fetchTaskTags()
    ]);
    if (projectsRes.error) throw projectsRes.error;
    if (sessionsRes.error) throw sessionsRes.error;
    if (tasksRes.error) throw tasksRes.error;
    if (tagsRes.error) throw tagsRes.error;
    if (taskTagsRes.error) throw taskTagsRes.error;

    state.projects = (projectsRes.data || []).map(mapProjectFromRow);
    state.sessions = (sessionsRes.data || []).map(mapSessionFromRow);
    state.tasks = (tasksRes.data || []).map(mapTaskFromRow);
    state.tags = (tagsRes.data || []).map(mapTagFromRow);
    state.taskTags = {};
    (taskTagsRes.data || []).forEach((row) => {
      if (!state.taskTags[row.task_id]) state.taskTags[row.task_id] = [];
      state.taskTags[row.task_id].push(row.tag_id);
    });
    // O modelo antigo de recorrência (normalizeRecurringTasksOnce, reabria
    // a tarefa "diária" toda vez que os dados carregavam) foi substituído:
    // agora o avanço pra próxima ocorrência acontece no momento de
    // concluir (ver setTaskStatus), não mais varrendo o estado no load.
    emit();
  }

  function clearState() {
    currentUserId = null;
    state.projects = [];
    state.sessions = [];
    state.tasks = [];
    state.tags = [];
    state.taskTags = {};
    state.commentsByTask = {};
    state.search = '';
    clearSelection();
    state.importStatus = { loading: false, error: null };
    state.campaigns = [];
    state.campaignClients = [];
    state.certificateOutcomes = [];
    state.campaignsLoaded = false;
    state.campaignsLoading = false;
    state.campaignsError = null;
    state.campaignImportStatus = { loading: false, error: null };
    state.campaignClientStatusFilter = 'all';
    state.campaignClientSearch = '';
    state.voucherBatches = [];
    state.vouchers = [];
    state.voucherBatchesLoaded = false;
    state.voucherBatchesLoading = false;
    state.voucherBatchesError = null;
    state.voucherImportStatus = { loading: false, error: null };
    state.voucherStatusFilter = 'all';
    state.voucherCodeSearch = '';
    state.statsLoaded = false;
    state.statsLoading = false;
    state.statsError = null;
    state.statsDoneTasks = [];
    state.statsCompletions = [];
    state.statsTaskProjectMap = {};
    emit();
  }

  function addProject({ name, color }) {
    const tempId = `tmp-${utils.uid()}`;
    const lastPosition = state.projects.reduce((max, p) => (p.position > max ? p.position : max), null);
    const lastBoardPosition = state.projects.reduce((max, p) => (p.boardPosition > max ? p.boardPosition : max), null);
    const optimistic = {
      id: tempId,
      name: name.trim(),
      color: color || '#6c5ce7',
      position: calculateNewPosition(lastPosition, null),
      boardPosition: calculateNewPosition(lastBoardPosition, null)
    };
    state.projects.push(optimistic);
    emit();

    api.insertProject(currentUserId, optimistic).then(({ data, error }) => {
      if (error) {
        state.projects = state.projects.filter((p) => p.id !== tempId);
        emit();
        handleMutationError('Falha ao criar projeto', error);
        return;
      }
      const idx = state.projects.findIndex((p) => p.id === tempId);
      if (idx !== -1) state.projects[idx] = mapProjectFromRow(data);
      emit();
    });
  }

  function updateProject(id, { name, color }) {
    const p = state.projects.find((p) => p.id === id);
    if (!p) return;
    const previous = { ...p };
    p.name = name.trim();
    p.color = color;
    emit();

    api.updateProjectRow(id, { name: p.name, color: p.color }).then(({ error }) => {
      if (error) {
        Object.assign(p, previous);
        emit();
        handleMutationError('Falha ao atualizar projeto', error);
      }
    });
  }

  function deleteProject(id) {
    // Apaga (via cascade) tarefas done do projeto junto — muda os totais
    // agregados de "Minhas estatísticas", então invalida o cache.
    state.statsLoaded = false;
    const removedProject = state.projects.find((p) => p.id === id);
    const removedTasks = state.tasks.filter((t) => t.projectId === id);
    // As sessões do projeto somem junto (o banco já faz isso via cascade;
    // aqui só espelha no estado local pra sidebar/modal atualizarem na hora).
    const removedSessions = state.sessions.filter((s) => s.projectId === id);
    state.projects = state.projects.filter((p) => p.id !== id);
    state.sessions = state.sessions.filter((s) => s.projectId !== id);
    state.tasks = state.tasks.filter((t) => t.projectId !== id);
    if (state.ui.projectFilter === id) state.ui.projectFilter = 'all';
    persistUi();
    emit();

    api.deleteProjectCascade(id).then(({ error }) => {
      if (error) {
        if (removedProject) state.projects.push(removedProject);
        state.sessions = state.sessions.concat(removedSessions);
        state.tasks = state.tasks.concat(removedTasks);
        emit();
        handleMutationError('Falha ao excluir projeto', error);
      }
    });
  }

  function toggleProjectFavorite(id) {
    const p = state.projects.find((p) => p.id === id);
    if (!p) return;
    const previous = p.isFavorite;
    p.isFavorite = !previous;
    emit();

    api.updateProjectFavorite(id, p.isFavorite).then(({ error }) => {
      if (error) {
        p.isFavorite = previous;
        emit();
        handleMutationError('Falha ao favoritar projeto', error);
      }
    });
  }

  // Arrastar-e-soltar: recalcula a position do projeto arrastado como a
  // média entre os vizinhos na nova posição (ver calculateNewPosition) —
  // não reordena o array em si, só o campo position; renderSidebar
  // (render.js) já ordena por position antes de desenhar a lista.
  function reorderProjects(draggedId, targetId, placeAfter) {
    const list = state.projects.slice().sort((a, b) => a.position - b.position);
    const dragged = state.projects.find((p) => p.id === draggedId);
    if (!dragged) return;
    const result = computeReorderPosition(list, draggedId, targetId, placeAfter, (p) => p.id, (p) => p.position);
    if (!result) return;

    const previousPosition = dragged.position;
    dragged.position = result.newPosition;
    emit();

    api.updateProjectPosition(draggedId, result.newPosition).then(({ error }) => {
      if (error) {
        dragged.position = previousPosition;
        emit();
        handleMutationError('Falha ao reordenar projeto', error);
        return;
      }
      if (needsReindex(result.prevPosition, result.nextPosition)) {
        reindexProjectPositions();
      }
    });
  }

  // Fallback defensivo: só dispara quando o espaço entre dois vizinhos
  // ficou pequeno demais pra calcular uma média útil (ver
  // POSITION_GAP_EPSILON). Renumera tudo em múltiplos de 1000 na MESMA
  // ordem já visível — não muda o que o usuário vê, só limpa os números.
  function reindexProjectPositions() {
    const sorted = state.projects.slice().sort((a, b) => a.position - b.position);
    const updates = [];
    sorted.forEach((p, i) => {
      const newPos = (i + 1) * 1000;
      if (p.position !== newPos) {
        updates.push({ id: p.id, position: newPos });
        p.position = newPos;
      }
    });
    if (!updates.length) return;
    emit();
    // Sem rollback aqui de propósito: reindex só normaliza números que já
    // representam a MESMA ordem visível já otimista; uma falha parcial de
    // rede deixa o estado local correto pro usuário, só os números remotos
    // ficam temporariamente desatualizados até a próxima gravação bem-sucedida.
    Promise.all(updates.map((u) => api.updateProjectPosition(u.id, u.position))).catch((error) =>
      handleMutationError('Falha ao reindexar projetos', error)
    );
  }

  // Mesmo desenho de reorderProjects, mas para a ordem PRÓPRIA das colunas
  // do Painel (boardPosition), independente da position da sidebar —
  // arrastar uma coluna aqui nunca move o projeto na lista lateral, e
  // vice-versa. Não é escopado por projeto (ao contrário de
  // reorderSessions): colunas do Painel competem pelo mesmo espaço de
  // boardPosition entre todos os projetos do usuário.
  function reorderProjectsBoard(draggedId, targetId, placeAfter) {
    const list = state.projects.slice().sort((a, b) => a.boardPosition - b.boardPosition);
    const dragged = state.projects.find((p) => p.id === draggedId);
    if (!dragged) return;
    const result = computeReorderPosition(list, draggedId, targetId, placeAfter, (p) => p.id, (p) => p.boardPosition);
    if (!result) return;

    const previousBoardPosition = dragged.boardPosition;
    dragged.boardPosition = result.newPosition;
    emit();

    api.updateProjectBoardPosition(draggedId, result.newPosition).then(({ error }) => {
      if (error) {
        dragged.boardPosition = previousBoardPosition;
        emit();
        handleMutationError('Falha ao reordenar coluna do Painel', error);
        return;
      }
      if (needsReindex(result.prevPosition, result.nextPosition)) {
        reindexProjectBoardPositions();
      }
    });
  }

  function reindexProjectBoardPositions() {
    const sorted = state.projects.slice().sort((a, b) => a.boardPosition - b.boardPosition);
    const updates = [];
    sorted.forEach((p, i) => {
      const newPos = (i + 1) * 1000;
      if (p.boardPosition !== newPos) {
        updates.push({ id: p.id, boardPosition: newPos });
        p.boardPosition = newPos;
      }
    });
    if (!updates.length) return;
    emit();
    Promise.all(updates.map((u) => api.updateProjectBoardPosition(u.id, u.boardPosition))).catch((error) =>
      handleMutationError('Falha ao reindexar colunas do Painel', error)
    );
  }

  function addSession({ projectId, name }) {
    const tempId = `tmp-${utils.uid()}`;
    const lastPosition = getSessionsForProject(projectId).reduce((max, s) => (s.position > max ? s.position : max), null);
    const optimistic = { id: tempId, projectId, name: name.trim(), position: calculateNewPosition(lastPosition, null) };
    state.sessions.push(optimistic);
    emit();

    api.insertSessionRow(currentUserId, { projectId, name: optimistic.name, position: optimistic.position }).then(({ data, error }) => {
      if (error) {
        state.sessions = state.sessions.filter((s) => s.id !== tempId);
        emit();
        handleMutationError('Falha ao criar sessão', error);
        return;
      }
      const idx = state.sessions.findIndex((s) => s.id === tempId);
      if (idx !== -1) state.sessions[idx] = mapSessionFromRow(data);
      emit();
    });
  }

  function updateSession(id, { name }) {
    const s = state.sessions.find((s) => s.id === id);
    if (!s) return;
    const previous = { ...s };
    s.name = name.trim();
    emit();

    api.updateSessionRow(id, { name: s.name }).then(({ error }) => {
      if (error) {
        Object.assign(s, previous);
        emit();
        handleMutationError('Falha ao atualizar sessão', error);
      }
    });
  }

  function deleteSession(id) {
    const removedSession = state.sessions.find((s) => s.id === id);
    const affectedTasks = state.tasks.filter((t) => t.sessionId === id);
    state.sessions = state.sessions.filter((s) => s.id !== id);
    affectedTasks.forEach((t) => {
      t.sessionId = null;
    });
    emit();

    api.deleteSessionRow(id).then(({ error }) => {
      if (error) {
        if (removedSession) state.sessions.push(removedSession);
        affectedTasks.forEach((t) => {
          t.sessionId = id;
        });
        emit();
        handleMutationError('Falha ao excluir sessão', error);
      }
    });
  }

  // Mesmo desenho de reorderProjects, mas os vizinhos vêm de
  // getSessionsForProject(projectId) (já ordenada e escopada a um só
  // projeto) — sessões de projetos diferentes não competem pelo mesmo
  // espaço de position.
  function reorderSessions(projectId, draggedId, targetId, placeAfter) {
    const list = getSessionsForProject(projectId);
    const dragged = state.sessions.find((s) => s.id === draggedId);
    if (!dragged) return;
    const result = computeReorderPosition(list, draggedId, targetId, placeAfter, (s) => s.id, (s) => s.position);
    if (!result) return;

    const previousPosition = dragged.position;
    dragged.position = result.newPosition;
    emit();

    api.updateSessionPosition(draggedId, result.newPosition).then(({ error }) => {
      if (error) {
        dragged.position = previousPosition;
        emit();
        handleMutationError('Falha ao reordenar sessão', error);
        return;
      }
      if (needsReindex(result.prevPosition, result.nextPosition)) {
        reindexSessionPositions(projectId);
      }
    });
  }

  function reindexSessionPositions(projectId) {
    const sorted = getSessionsForProject(projectId);
    const updates = [];
    sorted.forEach((s, i) => {
      const newPos = (i + 1) * 1000;
      if (s.position !== newPos) {
        updates.push({ id: s.id, position: newPos });
        s.position = newPos;
      }
    });
    if (!updates.length) return;
    emit();
    Promise.all(updates.map((u) => api.updateSessionPosition(u.id, u.position))).catch((error) =>
      handleMutationError('Falha ao reindexar sessões', error)
    );
  }

  // Mesmo desenho de reorderSessions, mas o "escopo" (vizinhos válidos pro
  // cálculo de position) não vem de uma FK fixa — vem da coluna/grupo que
  // está na tela no momento do arraste (coluna de data, de projeto+sessão,
  // ou grupo da Lista), passada pelo chamador (js/app.js) como a lista de
  // ids já na ordem visível. tasks.position continua sendo uma única
  // coluna global (sem partição no schema) — ver decisão de design no
  // plano: como só é consultado como desempate depois de
  // dueDate/dueTime já terem empatado (sortTasks, js/render.js), um
  // ranking escalar único já basta pra não perder a ordem manual ao trocar
  // de agrupamento.
  function reorderTasks(scopeTaskIds, draggedId, targetId, placeAfter) {
    const list = scopeTaskIds.map((id) => state.tasks.find((t) => t.id === id)).filter(Boolean);
    const dragged = state.tasks.find((t) => t.id === draggedId);
    if (!dragged) return;
    const result = computeReorderPosition(list, draggedId, targetId, placeAfter, (t) => t.id, (t) => t.position);
    if (!result) return;

    const previousPosition = dragged.position;
    dragged.position = result.newPosition;
    emit();

    api.updateTaskPosition(draggedId, result.newPosition).then(({ error }) => {
      if (error) {
        dragged.position = previousPosition;
        emit();
        handleMutationError('Falha ao reordenar tarefa', error);
        return;
      }
      if (needsReindex(result.prevPosition, result.nextPosition)) {
        reindexTaskPositions(scopeTaskIds);
      }
    });
  }

  function reindexTaskPositions(scopeTaskIds) {
    // scopeTaskIds já vem na ordem visível (ver reorderTasksInScope,
    // js/app.js) — position == null (tarefa nunca arrastada) não pode
    // entrar direto numa subtração (vira 0 por coerção, embaralhando quem
    // nunca foi arrastado pro início). Mesmo desempate de sortTasks:
    // null sempre depois de qualquer position numérica.
    const sorted = scopeTaskIds
      .map((id) => state.tasks.find((t) => t.id === id))
      .filter(Boolean)
      .sort((a, b) => {
        if (a.position == null && b.position == null) return 0;
        if (a.position == null) return 1;
        if (b.position == null) return -1;
        return a.position - b.position;
      });
    const updates = [];
    sorted.forEach((t, i) => {
      const newPos = (i + 1) * 1000;
      if (t.position !== newPos) {
        updates.push({ id: t.id, position: newPos });
        t.position = newPos;
      }
    });
    if (!updates.length) return;
    emit();
    Promise.all(updates.map((u) => api.updateTaskPosition(u.id, u.position))).catch((error) =>
      handleMutationError('Falha ao reindexar tarefas', error)
    );
  }

  function addTag({ name, color }) {
    const tempId = `tmp-${utils.uid()}`;
    const optimistic = { id: tempId, name: name.trim(), color: color || '#6c5ce7', isFavorite: false };
    state.tags.push(optimistic);
    emit();

    return api.insertTagRow(currentUserId, optimistic).then(({ data, error }) => {
      if (error) {
        state.tags = state.tags.filter((t) => t.id !== tempId);
        emit();
        handleMutationError('Falha ao criar etiqueta', error);
        return null;
      }
      const idx = state.tags.findIndex((t) => t.id === tempId);
      const finalTag = mapTagFromRow(data);
      if (idx !== -1) state.tags[idx] = finalTag;
      emit();
      return finalTag;
    });
  }

  function updateTag(id, { name, color }) {
    const tag = state.tags.find((t) => t.id === id);
    if (!tag) return;
    const previous = { ...tag };
    tag.name = name.trim();
    tag.color = color;
    emit();

    api.updateTagRow(id, { name: tag.name, color: tag.color }).then(({ error }) => {
      if (error) {
        Object.assign(tag, previous);
        emit();
        handleMutationError('Falha ao atualizar etiqueta', error);
      }
    });
  }

  function deleteTag(id) {
    const removedTag = state.tags.find((t) => t.id === id);
    const removedFromTasks = [];
    Object.keys(state.taskTags).forEach((taskId) => {
      if (state.taskTags[taskId].includes(id)) {
        removedFromTasks.push(taskId);
        state.taskTags[taskId] = state.taskTags[taskId].filter((tagId) => tagId !== id);
      }
    });
    state.tags = state.tags.filter((t) => t.id !== id);
    if (state.ui.tagFilter === id) state.ui.tagFilter = null;
    persistUi();
    emit();

    api.deleteTagRow(id).then(({ error }) => {
      if (error) {
        if (removedTag) state.tags.push(removedTag);
        removedFromTasks.forEach((taskId) => {
          if (!state.taskTags[taskId]) state.taskTags[taskId] = [];
          state.taskTags[taskId].push(id);
        });
        emit();
        handleMutationError('Falha ao excluir etiqueta', error);
      }
    });
  }

  function toggleTagFavorite(id) {
    const tag = state.tags.find((t) => t.id === id);
    if (!tag) return;
    const previous = tag.isFavorite;
    tag.isFavorite = !previous;
    emit();

    api.updateTagFavorite(id, tag.isFavorite).then(({ error }) => {
      if (error) {
        tag.isFavorite = previous;
        emit();
        handleMutationError('Falha ao favoritar etiqueta', error);
      }
    });
  }

  function addTagToTask(taskId, tagId) {
    if (!state.taskTags[taskId]) state.taskTags[taskId] = [];
    if (state.taskTags[taskId].includes(tagId)) return;
    state.taskTags[taskId].push(tagId);
    emit();

    api.insertTaskTag(taskId, tagId).then(({ error }) => {
      if (error) {
        state.taskTags[taskId] = state.taskTags[taskId].filter((id) => id !== tagId);
        emit();
        handleMutationError('Falha ao vincular etiqueta', error);
      }
    });
  }

  function removeTagFromTask(taskId, tagId) {
    if (!state.taskTags[taskId] || !state.taskTags[taskId].includes(tagId)) return;
    state.taskTags[taskId] = state.taskTags[taskId].filter((id) => id !== tagId);
    emit();

    api.deleteTaskTag(taskId, tagId).then(({ error }) => {
      if (error) {
        state.taskTags[taskId].push(tagId);
        emit();
        handleMutationError('Falha ao remover etiqueta', error);
      }
    });
  }

  // Carregado sob demanda, ao abrir o modal de edição de uma tarefa já
  // salva — não faz parte de loadInitialData (a maioria das tarefas nunca
  // tem comentário, não vale a pena trazer isso tudo no boot geral).
  async function loadComments(taskId) {
    const { data, error } = await api.fetchComments(taskId);
    if (error) {
      handleMutationError('Falha ao carregar comentários', error);
      return;
    }
    state.commentsByTask[taskId] = (data || []).map(mapCommentFromRow);
    emit();
  }

  function addComment(taskId, content) {
    const trimmed = content.trim();
    if (!trimmed) return Promise.resolve(false);
    const tempId = `tmp-${utils.uid()}`;
    if (!state.commentsByTask[taskId]) state.commentsByTask[taskId] = [];
    const optimistic = { id: tempId, taskId, userId: currentUserId, content: trimmed, createdAt: new Date().toISOString() };
    state.commentsByTask[taskId].push(optimistic);
    emit();

    // Resolve true/false: registerLeadOutcome só conclui a tarefa depois que o
    // resultado estiver gravado.
    return api.insertComment({ user_id: currentUserId, task_id: taskId, content: trimmed }).then(({ data, error }) => {
      if (error) {
        state.commentsByTask[taskId] = state.commentsByTask[taskId].filter((c) => c.id !== tempId);
        emit();
        handleMutationError('Falha ao adicionar comentário', error);
        return false;
      }
      const idx = state.commentsByTask[taskId].findIndex((c) => c.id === tempId);
      if (idx !== -1) state.commentsByTask[taskId][idx] = mapCommentFromRow(data);
      emit();
      return true;
    });
  }

  // Assinatura de 1 argumento só — commentsByTask é um mapa por-tarefa (não
  // uma lista única como apiTokens), então varremos as chaves pra achar em
  // qual tarefa o comentário está antes de remover/reverter.
  function deleteComment(id) {
    const taskId = Object.keys(state.commentsByTask).find((key) => state.commentsByTask[key].some((c) => c.id === id));
    if (!taskId) return;
    const list = state.commentsByTask[taskId];
    const removedIndex = list.findIndex((c) => c.id === id);
    const removed = list[removedIndex];
    state.commentsByTask[taskId] = list.filter((c) => c.id !== id);
    emit();

    api.deleteCommentRow(id).then(({ error }) => {
      if (error) {
        state.commentsByTask[taskId].splice(removedIndex, 0, removed);
        emit();
        handleMutationError('Falha ao excluir comentário', error);
      }
    });
  }

  // Retorna uma Promise que resolve com a tarefa final (já com o id de
  // verdade do Supabase) ou null se a criação falhar — usado pelo modal
  // de criação para só criar as subtarefas depois que a tarefa mãe tiver
  // sido salva de verdade.
  function addTask({ title, projectId, sessionId, dueDate, dueTime, recurrence, description, parentTaskId, position }) {
    const tempId = `tmp-${utils.uid()}`;
    const optimistic = {
      id: tempId,
      title: title.trim(),
      projectId: projectId || null,
      sessionId: sessionId || null,
      dueDate: dueDate || null,
      dueTime: dueTime || null,
      recurring: !!recurrence,
      recurrence: recurrence || null,
      description: description || null,
      status: 'todo',
      completedDate: null,
      parentTaskId: parentTaskId || null,
      position: position == null ? null : position,
      createdAt: Date.now()
    };
    state.tasks.push(optimistic);
    emit();

    return api.insertTask(currentUserId, optimistic).then(({ data, error }) => {
      if (error) {
        state.tasks = state.tasks.filter((t) => t.id !== tempId);
        emit();
        handleMutationError('Falha ao criar tarefa', error);
        return null;
      }
      const idx = state.tasks.findIndex((t) => t.id === tempId);
      const finalTask = mapTaskFromRow(data);
      if (idx !== -1) state.tasks[idx] = finalTask;
      emit();
      return finalTask;
    });
  }

  // Subtarefa: só título + concluída, sem data/projeto/sessão/recorrência próprios.
  // `position` só ao criar várias de uma vez: os inserts correm em paralelo e
  // a ordem de chegada no banco não é garantida (ver getSubtasks).
  function addSubtask(parentTaskId, title, position) {
    return addTask({ title, projectId: null, sessionId: null, dueDate: null, recurring: false, parentTaskId, position });
  }

  function updateTask(id, { title, projectId, sessionId, dueDate, dueTime, recurrence, description }) {
    const t = state.tasks.find((t) => t.id === id);
    if (!t) return;
    const previous = { ...t };
    t.title = title.trim();
    t.projectId = projectId || null;
    t.sessionId = sessionId || null;
    t.dueDate = dueDate || null;
    t.dueTime = dueTime || null;
    t.recurrence = recurrence || null;
    t.recurring = !!recurrence;
    t.description = description || null;
    emit();

    api
      .updateTaskRow(id, {
        title: t.title,
        projectId: t.projectId,
        sessionId: t.sessionId,
        dueDate: t.dueDate,
        dueTime: t.dueTime,
        recurrence: t.recurrence,
        description: t.description
      })
      .then(({ error }) => {
        if (error) {
          Object.assign(t, previous);
          emit();
          handleMutationError('Falha ao atualizar tarefa', error);
        }
      });
  }

  function deleteTask(id) {
    // Apagar uma tarefa done (ou uma mãe com subtarefas done) muda os totais
    // agregados de "Minhas estatísticas" — invalida o cache.
    state.statsLoaded = false;
    const removedIndex = state.tasks.findIndex((t) => t.id === id);
    const removed = state.tasks[removedIndex];
    // Espelha o "on delete cascade" do banco: apagar a tarefa mãe também
    // some com as subtarefas dela localmente.
    const removedSubtasks = state.tasks.filter((t) => t.parentTaskId === id);
    state.tasks = state.tasks.filter((t) => t.id !== id && t.parentTaskId !== id);
    emit();

    api.deleteTaskRow(id).then(({ error }) => {
      if (error) {
        if (removed) state.tasks.splice(removedIndex, 0, removed);
        state.tasks = state.tasks.concat(removedSubtasks);
        emit();
        handleMutationError('Falha ao excluir tarefa', error);
      }
    });
  }

  function setTaskStatus(id, status) {
    const t = state.tasks.find((t) => t.id === id);
    if (!t) return;

    // Ponto único de invalidação do cache de "Minhas estatísticas": cobre
    // concluir, desmarcar/reabrir, recorrente e subtarefa (todas passam por
    // aqui), sem precisar espalhar isso pelos vários handlers de UI.
    state.statsLoaded = false;

    // Tarefa com regra de recorrência: concluir nunca marca 'done' de
    // verdade — grava a conclusão no histórico (task_completions) e avança
    // due_date pra próxima ocorrência (App.recurrence.nextOccurrence). Só
    // vira 'done' de fato quando a regra já esgotou (`until` alcançado,
    // nextOccurrence devolve null). Substitui o modelo antigo de reabertura
    // diária (normalizeRecurringTasksOnce, removida — ver loadInitialData).
    if (t.recurrence && status === 'done') {
      const today = utils.todayISO();
      const next = App.recurrence.nextOccurrence(t.recurrence, t.dueDate, today);

      if (next) {
        const previousDueDate = t.dueDate;
        t.dueDate = next;
        emit();
        api.updateTaskDueDate(id, next).then(({ error }) => {
          if (error) {
            t.dueDate = previousDueDate;
            emit();
            handleMutationError('Falha ao avançar tarefa recorrente', error);
          }
        });
      } else {
        const previous = { status: t.status, completedDate: t.completedDate };
        t.status = 'done';
        t.completedDate = today;
        emit();
        api.updateTaskStatusRow(id, 'done', today).then(({ error }) => {
          if (error) {
            Object.assign(t, previous);
            emit();
            handleMutationError('Falha ao atualizar status da tarefa', error);
          }
        });
      }

      api.insertTaskCompletion(currentUserId, id, today).then(({ error }) => {
        if (error) handleMutationError('Falha ao registrar conclusão da tarefa recorrente', error);
      });
      return;
    }

    const previous = { status: t.status, completedDate: t.completedDate };
    t.status = status;
    if (status === 'done') {
      t.completedDate = utils.todayISO();
    } else if (!t.recurring) {
      t.completedDate = null;
    }
    // Numa recorrente, desmarcar não apaga completedDate — ele continua
    // valendo como "última vez que foi concluída de verdade" (usado pra
    // mostrar desde quando ela está atrasada, ver taskMetaHtml).
    emit();

    api.updateTaskStatusRow(id, t.status, t.completedDate).then(({ error }) => {
      if (error) {
        Object.assign(t, previous);
        emit();
        handleMutationError('Falha ao atualizar status da tarefa', error);
      }
    });
  }

  function toggleComplete(id) {
    const t = state.tasks.find((t) => t.id === id);
    if (!t) return;
    setTaskStatus(id, t.status === 'done' ? 'todo' : 'done');
  }

  // ---- Resultado do lead (Funil de Vendas) ----
  // Regra: o lead só é concluído quando está no Conexa ou foi descartado com
  // motivo. O histórico fica nos comentários e o resultado final também vira
  // etiqueta, para filtrar e contar. Sem coluna nova no banco.
  const LEAD_MAX_ATTEMPTS = 3;
  const LEAD_OUTCOME_TAGS = {
    conexa: { name: 'no_conexa', color: '#00b894' },
    descartado: { name: 'descartado', color: '#636e72' }
  };

  function isLead(task) {
    return !!task && utils.isLeadTask(task, getTaskTags(task.id).map((t) => t.name));
  }

  // null enquanto os comentários não carregaram: sem eles não dá para contar.
  function getLeadAttempts(taskId) {
    const comments = state.commentsByTask[taskId];
    if (!comments) return null;
    const attempts = comments.filter((c) => /^Tentativa \d+ de \d+: não respondeu/.test(c.content));
    const today = utils.todayISO();
    return {
      count: attempts.length,
      max: LEAD_MAX_ATTEMPTS,
      today: attempts.some((c) => utils.dateToISO(new Date(c.createdAt)) === today)
    };
  }

  function getLeadOutcome(taskId) {
    const names = getTaskTags(taskId).map((t) => t.name);
    return Object.keys(LEAD_OUTCOME_TAGS).find((k) => names.includes(LEAD_OUTCOME_TAGS[k].name)) || null;
  }

  function clearLeadOutcome(taskId) {
    const names = Object.values(LEAD_OUTCOME_TAGS).map((t) => t.name);
    getTaskTags(taskId)
      .filter((t) => names.includes(t.name))
      .forEach((t) => removeTagFromTask(taskId, t.id));
  }

  async function closeLead(taskId, kind, comment) {
    if (comment && !(await addComment(taskId, comment))) return false;
    const { name, color } = LEAD_OUTCOME_TAGS[kind];
    clearLeadOutcome(taskId);
    const tag = state.tags.find((t) => t.name === name) || (await addTag({ name, color }));
    if (tag) addTagToTask(taskId, tag.id);
    setTaskStatus(taskId, 'done');
    return true;
  }

  async function tagAsLead(taskId) {
    const tag = state.tags.find((t) => t.name.toLowerCase() === 'lead') || (await addTag({ name: 'lead', color: '#6c5ce7' }));
    if (tag) addTagToTask(taskId, tag.id);
  }

  function registerLeadConexa(taskId) {
    return closeLead(taskId, 'conexa', 'Resultado: cadastrado no Conexa.');
  }

  // Cadastra pela Edge Function e só então conclui. Sem rollback otimista: o
  // cadastro nasce fora do app, então nada muda aqui antes da confirmação. O
  // comentário com o número é gravado pela função, para uma nova tentativa
  // não cadastrar duas vezes.
  async function createLeadInConexa(taskId, payload) {
    const r = await api.createConexaLead({ ...payload, taskId });
    if (!r.ok) return r;
    if (r.comment) {
      state.commentsByTask[taskId] = [...(state.commentsByTask[taskId] || []), mapCommentFromRow({ task_id: taskId, user_id: currentUserId, ...r.comment })];
      emit();
    }
    const label = payload.kind === 'cliente' ? 'cliente' : 'negociação';
    const missing = !r.comment && !r.already;
    const closed = await closeLead(taskId, 'conexa', missing ? `Resultado: cadastrado no Conexa (${label} nº ${r.id}).` : null);
    return { ...r, label, closed };
  }

  function registerLeadDiscard(taskId, reason, detail) {
    const extra = (detail || '').trim();
    return closeLead(taskId, 'descartado', `Resultado: descartado. Motivo: ${reason}${extra ? ` (${extra})` : ''}`);
  }

  // Conta a tentativa e devolve a tarefa para o próximo dia útil. Reunião já
  // marcada para depois disso mantém a data e a hora dela.
  async function registerLeadNoAnswer(taskId) {
    const t = state.tasks.find((x) => x.id === taskId);
    const attempts = getLeadAttempts(taskId);
    if (!t || !attempts || attempts.today || attempts.count >= attempts.max) return null;
    const n = attempts.count + 1;
    if (!(await addComment(taskId, `Tentativa ${n} de ${attempts.max}: não respondeu.`))) return null;
    if (n < attempts.max) {
      const next = utils.nextWeekdayISO(utils.todayISO());
      if (!t.dueDate || t.dueDate < next) updateTask(taskId, { ...t, dueDate: next, dueTime: null });
    }
    return { count: n, max: attempts.max, dueDate: t.dueDate };
  }

  // Import do Todoist: sem update otimista (é uma inserção em lote de
  // projeto+sessões+tarefas+subtarefas, não uma mutação isolada) — usa um
  // estado de loading e recarrega tudo do banco no final. Se qualquer etapa
  // falhar, o que já foi inserido fica inserido (sem rollback parcial).
  async function importTodoistProject(parsed, projectName, tagChoices) {
    state.importStatus = { loading: true, error: null };
    emit();
    try {
      const { data: projectRow, error: pErr } = await api.insertProject(currentUserId, {
        name: projectName.trim(),
        color: '#6c5ce7'
      });
      if (pErr) throw pErr;

      // parsed.sections[0] é sempre a seção sintética "Sem seção" (nunca vira
      // sessão de verdade) — só as demais são sessões reais do projeto.
      const realSections = parsed.sections.slice(1);
      let sessionRows = [];
      if (realSections.length > 0) {
        const { data, error } = await api.insertSessionsBatch(
          realSections.map((s) => ({ user_id: currentUserId, project_id: projectRow.id, name: s.name }))
        );
        if (error) throw error;
        sessionRows = data;
      }

      const groups = [
        { sessionId: null, tasks: parsed.sections[0].tasks },
        ...realSections.map((s, i) => ({ sessionId: sessionRows[i].id, tasks: s.tasks }))
      ];
      const plan = [];
      groups.forEach((g) => g.tasks.forEach((task) => plan.push({ task, sessionId: g.sessionId })));

      const toRow = (task, sessionId, parentTaskId) => {
        const d = App.importTodoist.parseTodoistDate(task.dateRaw, task.dateLang);
        return {
          user_id: currentUserId,
          project_id: parentTaskId ? null : projectRow.id,
          session_id: parentTaskId ? null : sessionId,
          title: task.title,
          due_date: d.dueDate,
          due_time: d.dueTime,
          recurrence: d.recurrence,
          recurring: !!d.recurrence,
          description: task.description || null,
          status: 'todo',
          completed_date: null,
          parent_task_id: parentTaskId || null
        };
      };

      let topLevelRows = [];
      if (plan.length > 0) {
        const { data, error } = await api.insertTasksBatch(plan.map((p) => toRow(p.task, p.sessionId, null)));
        if (error) throw error;
        topLevelRows = data;
      }

      // Qualquer nível de indentação abaixo do nível 1 (o Todoist permite
      // indent 3+) vira subtarefa direta da tarefa de nível 1 mais próxima —
      // nosso modelo só tem 1 nível de subtarefa. subtaskNodes fica em
      // paralelo a subtaskRows (mesma ordem) pra depois casar cada linha
      // inserida com o nó original, que carrega os comentários dela.
      const subtaskNodes = [];
      const subtaskRows = [];
      plan.forEach((p, i) => {
        const parentId = topLevelRows[i].id;
        const flatten = (nodes) =>
          nodes.forEach((n) => {
            subtaskRows.push(toRow(n, null, parentId));
            subtaskNodes.push(n);
            if (n.children && n.children.length) flatten(n.children);
          });
        flatten(p.task.children);
      });
      let subtaskInsertedRows = [];
      if (subtaskRows.length > 0) {
        const { data, error } = await api.insertTasksBatch(subtaskRows);
        if (error) throw error;
        subtaskInsertedRows = data;
      }

      // Etiquetas: cria em lote as marcadas como 'create', monta um mapa
      // nome-normalizado -> tagId real (combinando recém-criadas + vinculadas a
      // existentes escolhidas no preview), depois vincula em lote via
      // task_tags. Usa App.importTodoist.normalizeTagKey (não um
      // .toLowerCase() local) pra garantir a MESMA regra de acento/caixa usada
      // no casamento do preview — uma segunda normalização reimplementada aqui
      // poderia divergir sutilmente e vincular à etiqueta errada sem erro
      // nenhum. Ordem importa: tags e tasks precisam existir ANTES do insert
      // de task_tags (RLS de task_tags_insert_own exige as duas).
      const normalizeTagKey = App.importTodoist.normalizeTagKey;
      const tagIdByName = {};
      (tagChoices || []).forEach((c) => {
        if (c.action === 'link') tagIdByName[normalizeTagKey(c.name)] = c.tagId;
      });
      const toCreate = (tagChoices || []).filter((c) => c.action === 'create');
      if (toCreate.length > 0) {
        const { data, error } = await api.insertTagsBatch(toCreate.map((c) => ({ user_id: currentUserId, name: c.name })));
        if (error) throw error;
        // Correlação posicional por índice (mesmo padrão do resto da função) —
        // data[i] corresponde a toCreate[i] na mesma ordem de envio.
        toCreate.forEach((c, i) => {
          tagIdByName[normalizeTagKey(c.name)] = data[i].id;
        });
      }

      const seenPairs = new Set();
      const taskTagRows = [];
      const pushTagRows = (node, taskId) => {
        (node.tagNames || []).forEach((name) => {
          const tagId = tagIdByName[normalizeTagKey(name)];
          const key = `${taskId}:${tagId}`;
          if (!tagId || seenPairs.has(key)) return;
          seenPairs.add(key);
          taskTagRows.push({ task_id: taskId, tag_id: tagId });
        });
      };
      plan.forEach((p, i) => pushTagRows(p.task, topLevelRows[i].id));
      subtaskNodes.forEach((n, i) => pushTagRows(n, subtaskInsertedRows[i].id));
      if (taskTagRows.length > 0) {
        const { error } = await api.insertTaskTagsBatch(taskTagRows);
        if (error) throw error;
      }

      // Comentários das tarefas (notas do Todoist) — casados pelos ids reais
      // recém-recebidos, na mesma ordem posicional de plan/topLevelRows e
      // subtaskNodes/subtaskInsertedRows. created_at explícito preserva a
      // data original da nota (sobrescreve o default now() da coluna).
      const commentRows = [];
      plan.forEach((p, i) => {
        (p.task.comments || []).forEach((c) => {
          commentRows.push({ user_id: currentUserId, task_id: topLevelRows[i].id, content: c.content, created_at: c.createdAt });
        });
      });
      subtaskNodes.forEach((n, i) => {
        (n.comments || []).forEach((c) => {
          commentRows.push({ user_id: currentUserId, task_id: subtaskInsertedRows[i].id, content: c.content, created_at: c.createdAt });
        });
      });
      if (commentRows.length > 0) {
        const { error } = await api.insertCommentsBatch(commentRows);
        if (error) throw error;
      }

      await loadInitialData(currentUserId);
      state.importStatus = { loading: false, error: null };
      emit();
      return { ok: true };
    } catch (err) {
      state.importStatus = { loading: false, error: err };
      emit();
      handleMutationError('Falha ao importar do Todoist (import ficou incompleto)', err);
      return { ok: false, error: err };
    }
  }

  // Preferências de UI (view/period/filtro/tema): locais por dispositivo,
  // nunca sincronizadas com o Supabase.
  function setView(view) {
    clearSelection();
    state.ui.view = view;
    persistUi();
    emit();
  }

  function setPeriod(period) {
    clearSelection();
    state.ui.screen = 'tasks';
    state.ui.period = period;
    state.ui.recurringOnly = false;
    persistUi();
    emit();
  }

  function setProjectFilter(projectId) {
    clearSelection();
    state.ui.screen = 'tasks';
    state.ui.projectFilter = projectId;
    state.ui.tagFilter = null;
    state.ui.recurringOnly = false;
    persistUi();
    emit();
  }

  // Filtro por etiqueta é global (não amarrado a um projeto): selecionar
  // uma etiqueta favorita mostra a tarefa em qualquer projeto que ela
  // esteja, por isso zera o filtro de projeto (mesmo "um filtro por vez"
  // que já existia entre projeto e período).
  function setTagFilter(tagId) {
    clearSelection();
    state.ui.screen = 'tasks';
    state.ui.tagFilter = tagId;
    state.ui.projectFilter = 'all';
    state.ui.recurringOnly = false;
    persistUi();
    emit();
  }

  // Visão global "Recorrentes" (atalho da lateral) — mesmo padrão de
  // mútua exclusão: ligar ela não mexe em projeto/etiqueta/período aqui
  // (quem chama já reseta o filtro de projeto antes, ver app.js), mas
  // qualquer um dos outros filtros acima desliga ela de volta.
  function setRecurringOnly(value) {
    clearSelection();
    state.ui.screen = 'tasks';
    state.ui.recurringOnly = !!value;
    persistUi();
    emit();
  }

  // Tela "Campanhas": ortogonal a período/projeto/etiqueta — trocar de tela
  // preserva o filtro que estava ativo antes. Os 4 setters acima já voltam
  // pra 'tasks' de graça (são o ponto de entrada de toda navegação de
  // filtro); a exceção manual é a aba mobile "Buscar" (ver js/app.js).
  // "stats" (Minhas estatísticas) e "vouchers" seguem a mesma regra de
  // "campaigns".
  function setScreen(screen) {
    clearSelection();
    state.ui.screen = ['campaigns', 'stats', 'vouchers'].includes(screen) ? screen : 'tasks';
    persistUi();
    emit();
  }

  function setSearchQuery(text) {
    clearSelection();
    state.search = text || '';
    emit();
  }

  function setTheme(theme) {
    state.ui.theme = ['light', 'dark', 'system'].includes(theme) ? theme : 'system';
    persistUi();
    emit();
  }

  function setGroupByProject(groupByProject) {
    clearSelection();
    state.ui.groupByProject = !!groupByProject;
    persistUi();
    emit();
  }

  function setShowCompleted(showCompleted) {
    clearSelection();
    state.ui.showCompleted = !!showCompleted;
    persistUi();
    emit();
  }

  // ---------------------------------------------------------------------
  // Seleção múltipla (efêmera, só em state.selection — nunca em localPrefs).
  // A saída automática por troca de filtro/visão/tela está nos setters acima
  // (clearSelection), assim cobre qualquer caminho de navegação.
  // ---------------------------------------------------------------------
  function clearSelection() {
    state.selection = { active: false, ids: new Set() };
  }

  function enterSelectionMode() {
    state.selection = { active: true, ids: new Set(state.selection.ids) };
    emit();
  }

  function exitSelectionMode() {
    clearSelection();
    emit();
  }

  // Marcar uma tarefa liga o modo; desmarcar a última o desliga (regra da fase).
  function toggleTaskSelected(id) {
    const ids = new Set(state.selection.ids);
    if (ids.has(id)) ids.delete(id);
    else ids.add(id);
    state.selection = { active: ids.size > 0, ids };
    emit();
  }

  // Usado pelo "selecionar todas" de um grupo: recebe só ids já visíveis
  // (abertas do array do grupo, vindo do render — nunca lógica de filtro).
  function setGroupSelected(ids, selected) {
    const next = new Set(state.selection.ids);
    ids.forEach((id) => (selected ? next.add(id) : next.delete(id)));
    state.selection = { active: next.size > 0, ids: next };
    emit();
  }

  // Poda ids que deixaram de estar visíveis (ex.: concluída com "mostrar
  // concluídas" desligado, tarefa excluída por outra via). Silenciosa: quem
  // chama (renderAll) já está dentro de um emit.
  function pruneSelection(visibleIds) {
    if (state.selection.ids.size === 0) return;
    const visible = new Set(visibleIds);
    const next = new Set([...state.selection.ids].filter((id) => visible.has(id)));
    if (next.size === state.selection.ids.size) return;
    state.selection = { active: next.size > 0, ids: next };
  }

  // Recarrega tarefas do servidor para reconciliar um lote que falhou no meio
  // (uma parte pode ter sido gravada antes do erro). Mesmo mapeamento do
  // loadInitialData; não recarrega o resto do estado.
  // Nunca lança: é chamada sem await pelos lotes (não pode prender a UI).
  async function reloadTasksFromServer() {
    try {
      const { data, error } = await api.fetchTasks();
      if (error) {
        handleMutationError('Falha ao recarregar tarefas', error);
        return;
      }
      state.tasks = (data || []).map(mapTaskFromRow);
      emit();
    } catch (err) {
      handleMutationError('Falha ao recarregar tarefas', err);
    }
  }

  // Concluir em lote. Normais: 1 update .in. Recorrentes: mesma regra de
  // setTaskStatus (nextOccurrence; sem próxima = done), agrupadas pela nova
  // data pra minimizar chamadas. task_completions: 1 insert com array.
  // Recorrente sem dueDate é ignorada e contada (nunca nextOccurrence com null).
  // Erro: rollback de todas as tarefas afetadas, mantém a seleção e recarrega
  // do servidor pra reconciliar possível escrita parcial.
  async function completeTasksBatch(ids) {
    const today = utils.todayISO();
    const targets = ids.map((id) => state.tasks.find((t) => t.id === id)).filter(Boolean);
    const open = targets.filter((t) => t.status !== 'done');
    const normal = open.filter((t) => !t.recurrence);
    const recurring = open.filter((t) => !!t.recurrence);
    const recurringNoDate = recurring.filter((t) => !t.dueDate);
    const recurringOk = recurring.filter((t) => !!t.dueDate);

    const advanced = [];
    const finished = [];
    recurringOk.forEach((t) => {
      const next = App.recurrence.nextOccurrence(t.recurrence, t.dueDate, today);
      if (next) advanced.push({ task: t, next });
      else finished.push(t);
    });

    const snapshots = new Map(
      open.map((t) => [t.id, { status: t.status, completedDate: t.completedDate, dueDate: t.dueDate }])
    );
    const previousSelection = state.selection;

    // Otimista, uma vez.
    [...normal, ...finished].forEach((t) => {
      t.status = 'done';
      t.completedDate = today;
    });
    advanced.forEach(({ task, next }) => {
      task.dueDate = next;
    });
    state.statsLoaded = false; // lote contorna setTaskStatus: invalida aqui
    clearSelection();
    emit();

    const doneIds = [...normal, ...finished].map((t) => t.id);
    const byNewDate = new Map();
    advanced.forEach(({ task, next }) => {
      if (!byNewDate.has(next)) byNewDate.set(next, []);
      byNewDate.get(next).push(task.id);
    });
    const completionRows = recurringOk.map((t) => ({
      user_id: currentUserId,
      task_id: t.id,
      completed_on: today
    }));

    const writes = [];
    if (doneIds.length) writes.push({ ids: doneIds, res: api.updateTasksStatusBatch(doneIds, 'done', today) });
    byNewDate.forEach((groupIds, date) => {
      writes.push({ ids: groupIds, res: api.updateTasksDueDateBatch(groupIds, date) });
    });
    if (completionRows.length) {
      writes.push({ ids: null, res: api.insertTaskCompletionsBatch(completionRows) });
    }

    // Exceção lançada (não só { error }) vira erro tratado: rollback + feedback.
    const results = await Promise.all(
      writes.map((w) =>
        Promise.resolve(w.res).catch((err) => ({ data: null, error: err }))
      )
    );
    const failed = results.find((r, i) => {
      if (r.error) return true;
      // Update com .select('id'): se RLS filtrou linhas, devolve menos ids.
      return writes[i].ids && (r.data || []).length !== writes[i].ids.length;
    });

    if (failed) {
      open.forEach((t) => Object.assign(t, snapshots.get(t.id)));
      state.selection = previousSelection;
      emit();
      handleMutationError('Falha ao concluir tarefas em lote', failed.error || new Error('Atualização parcial'));
      reloadTasksFromServer(); // sem await: não pode prender o retorno/UI
      return { ok: false };
    }

    return {
      ok: true,
      done: normal.length + finished.length,
      advanced: advanced.length,
      skippedDone: targets.length - open.length,
      skippedNoDate: recurringNoDate.length
    };
  }

  // Agendar em lote (data obrigatória, hora opcional). Recorrentes são puladas
  // (a data é governada pela regra de repetição). Hora vazia preserva a hora
  // de cada tarefa (due_time não é tocado). Não usa updateTask (substituição
  // completa). Não invalida statsLoaded: agendar não muda estatística.
  async function scheduleTasksBatch(ids, { dueDate, dueTime }) {
    const targets = ids.map((id) => state.tasks.find((t) => t.id === id)).filter(Boolean);
    const open = targets.filter((t) => t.status !== 'done');
    const scheduleable = open.filter((t) => !t.recurrence);
    const skippedRecurring = open.length - scheduleable.length;

    const snapshots = new Map(scheduleable.map((t) => [t.id, { dueDate: t.dueDate, dueTime: t.dueTime }]));
    const previousSelection = state.selection;

    scheduleable.forEach((t) => {
      t.dueDate = dueDate;
      if (dueTime) t.dueTime = dueTime;
    });
    clearSelection();
    emit();

    const scheduledIds = scheduleable.map((t) => t.id);
    if (scheduledIds.length === 0) {
      return { ok: true, scheduled: 0, skippedRecurring, skippedDone: targets.length - open.length };
    }
    const res = await Promise.resolve()
      .then(() => api.updateTasksDueDateBatch(scheduledIds, dueDate, dueTime || undefined))
      .catch((err) => ({ data: null, error: err }));
    const shortRead = !res.error && (res.data || []).length !== scheduledIds.length;

    if (res.error || shortRead) {
      scheduleable.forEach((t) => Object.assign(t, snapshots.get(t.id)));
      state.selection = previousSelection;
      emit();
      handleMutationError('Falha ao agendar tarefas em lote', res.error || new Error('Atualização parcial'));
      reloadTasksFromServer(); // sem await: não pode prender o retorno/UI
      return { ok: false };
    }

    return {
      ok: true,
      scheduled: scheduleable.length,
      skippedRecurring,
      skippedDone: targets.length - open.length
    };
  }

  // "Encerrar" tira a campanha da lista padrão sem escondê-la de vez —
  // este toggle é como ela continua acessível (persiste, igual showCompleted).
  function setShowEncerradas(showEncerradas) {
    state.ui.showEncerradas = !!showEncerradas;
    persistUi();
    emit();
  }

  // Mesmo papel de setShowEncerradas, chave dedicada pra não colidir com a
  // de Campanhas (telas independentes, cada uma com seu próprio toggle).
  function setShowVoucherBatchesEncerrados(show) {
    state.ui.showVoucherBatchesEncerrados = !!show;
    persistUi();
    emit();
  }

  App.store = {
    getState,
    getFilteredTasks,
    getSubtasks,
    getTaskTags,
    getComments,
    getSessionsForProject,
    getApiTokens,
    loadApiTokens,
    createApiToken,
    deleteApiToken,
    getCampaignClientCounts,
    getCampaignMetrics,
    getCampaignOutcomeMetrics,
    getCertificateOutcomeYears,
    getClientRenewalHistory,
    getCampaignClientIdsByOutcome,
    loadCampaigns,
    loadStats,
    createCampaignWithClients,
    addCampaignClient,
    openCampaignDetail,
    updateCampaignClientField,
    undoLastCertificateOutcome,
    processCertificateAlerts,
    setCampaignStatus,
    updateCampaignAlertDays,
    deleteCampaign,
    deleteCampaignClient,
    setCampaignClientStatusFilter,
    setCampaignClientSearch,
    setCampaignOutcomeYear,
    getVoucherBatchMetrics,
    loadVoucherBatches,
    createVoucherBatchWithVouchers,
    addVoucher,
    openVoucherBatchDetail,
    updateVoucherField,
    setVoucherBatchStatus,
    deleteVoucherBatch,
    setVoucherStatusFilter,
    setVoucherCodeSearch,
    setShowVoucherBatchesEncerrados,
    subscribe,
    setAuthErrorHandler,
    loadInitialData,
    clearState,
    addProject,
    updateProject,
    deleteProject,
    toggleProjectFavorite,
    reorderProjects,
    reorderProjectsBoard,
    addSession,
    updateSession,
    deleteSession,
    reorderSessions,
    reorderTasks,
    addTag,
    updateTag,
    deleteTag,
    toggleTagFavorite,
    addTagToTask,
    removeTagFromTask,
    loadComments,
    addComment,
    deleteComment,
    addTask,
    addSubtask,
    updateTask,
    deleteTask,
    handleMutationError,
    enterSelectionMode,
    exitSelectionMode,
    toggleTaskSelected,
    setGroupSelected,
    pruneSelection,
    completeTasksBatch,
    scheduleTasksBatch,
    setTaskStatus,
    toggleComplete,
    isLead,
    tagAsLead,
    getLeadAttempts,
    getLeadOutcome,
    clearLeadOutcome,
    registerLeadConexa,
    createLeadInConexa,
    registerLeadDiscard,
    registerLeadNoAnswer,
    importTodoistProject,
    setView,
    setPeriod,
    setProjectFilter,
    setTagFilter,
    setRecurringOnly,
    setScreen,
    setSearchQuery,
    setTheme,
    setGroupByProject,
    setShowCompleted,
    setShowEncerradas
  };
})(window.App = window.App || {});
