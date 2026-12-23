(function (App) {
  function pad(n) {
    return String(n).padStart(2, '0');
  }

  function dateToISO(date) {
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
  }

  function todayISO() {
    return dateToISO(new Date());
  }

  function addDaysISO(dateStr, days) {
    const d = parseISO(dateStr);
    d.setDate(d.getDate() + days);
    return dateToISO(d);
  }

  // Clampa no último dia do mês de destino em vez de deixar o overflow do
  // setMonth rolar pro mês seguinte (ex: 31/01 +1 mês vira 28 ou 29/02,
  // nunca 03/03).
  function addMonthsISO(dateStr, months) {
    const d = parseISO(dateStr);
    const day = d.getDate();
    d.setDate(1);
    d.setMonth(d.getMonth() + months);
    const lastDayOfTargetMonth = new Date(d.getFullYear(), d.getMonth() + 1, 0).getDate();
    d.setDate(Math.min(day, lastDayOfTargetMonth));
    return dateToISO(d);
  }

  function parseISO(dateStr) {
    const [y, m, d] = dateStr.split('-').map(Number);
    return new Date(y, m - 1, d);
  }

  // Datas em ISO (YYYY-MM-DD) comparam corretamente como string, sem
  // precisar converter pra Date.
  function isDateInRange(dateStr, startStr, endStr) {
    return !!dateStr && dateStr >= startStr && dateStr <= endStr;
  }

  function formatDateBR(dateStr) {
    if (!dateStr) return '';
    const [y, m, d] = dateStr.split('-');
    return `${d}/${m}/${y}`;
  }

  function isOverdue(dateStr, todayStr) {
    return !!dateStr && dateStr < todayStr;
  }

  function uid() {
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }

  // Mesmo corpo das cópias locais já existentes em render.js/app.js/
  // adminDashboard.js — essa aqui é só pra código novo que precisa de
  // escapeHtml sem já ter uma cópia própria no módulo.
  function escapeHtml(str) {
    const div = document.createElement('div');
    div.textContent = str == null ? '' : str;
    return div.innerHTML;
  }

  // Qual FUP (1, 2 ou 3) é o próximo a enviar para um cliente de campanha:
  // o primeiro ainda não marcado como enviado; se os três já foram
  // marcados, reusa o FUP3 (reenvio). Compartilhado entre render.js
  // (tooltip do botão) e app.js (mensagem que o botão realmente abre) pra
  // não haver dois lugares decidindo isso de formas diferentes.
  function nextCampaignFollowupIndex(client) {
    if (!client.fup1Sent) return 1;
    if (!client.fup2Sent) return 2;
    return 3;
  }

  // Higieniza texto (em geral mensagens de FUP com emoji) antes de mandar
  // pro WhatsApp ou gravar no banco. Cada remoção resolve um sintoma
  // específico de "emoji chega quebrado (�)" já visto em produção:
  // - U+FE0F (Variation Selector-16): força apresentação colorida do
  //   emoji anterior, mas alguns clientes do WhatsApp não lidam bem com
  //   ele quando a string passou por normalização/encoding intermediário
  //   — o emoji já é colorido por padrão nesses code points, então dá
  //   pra remover sem perder o emoji.
  // - U+FFFD (replacement character): é o próprio símbolo de "byte que
  //   não decodificou" — se já está na string de origem, é lixo de uma
  //   conversão de encoding anterior, nunca conteúdo válido.
  // - U+FEFF (BOM/zero-width no-break space): sobra de cópia/cola de
  //   arquivos com BOM; invisível mas quebra o parsing em alguns clientes.
  // - Surrogates órfãos (metade de um par UTF-16 sem a outra metade):
  //   acontecem quando um emoji de 2 code units é cortado no meio (ex:
  //   truncamento por tamanho de campo) — corrompem o UTF-8 gerado por
  //   encodeURIComponent daí pra frente, então removemos a metade solta.
  function cleanWhatsAppText(text) {
    if (!text) return '';
    return text
      .normalize('NFC')
      .replace(/[\uFFFD\uFE0F\uFEFF]/g, '')
      .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g, '')
      .replace(/(^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/g, '$1')
      .replace(/\r\n/g, '\n');
  }

  // Ponto único de montagem da URL de envio: api.whatsapp.com/send é mais
  // tolerante que wa.me para URLs longas (mensagens de FUP costumam ser
  // parágrafos inteiros), e o texto sempre passa por cleanWhatsAppText
  // antes do encode. Sem mensagem, o parâmetro text nem aparece na URL.
  function buildWhatsAppUrl(phone, text) {
    const clean = cleanWhatsAppText(text);
    const base = `https://api.whatsapp.com/send?phone=${phone}`;
    return clean ? `${base}&text=${encodeURIComponent(clean)}` : base;
  }

  // Exports de sistemas brasileiros nem sempre são UTF-8 — é comum vir em
  // Windows-1252/Latin-1 (ex: CSV exportado pelo Conexa: o "ç" de
  // "Descrição" é o byte 0xE7, que não é UTF-8 válido sozinho). Tenta
  // decodificar como UTF-8 primeiro (fatal:true faz lançar em vez de trocar
  // silenciosamente cada byte inválido por U+FFFD, o que corromperia o
  // texto sem avisar); se lançar, refaz como windows-1252 — suportado
  // nativamente pelo TextDecoder dos navegadores e cobre Latin-1 na
  // prática. Ponto único usado por todo caminho de import que lê um
  // arquivo local como texto (Todoist, Vouchers), pra não duplicar esse
  // try/catch em cada um.
  function decodeFileText(arrayBuffer) {
    try {
      return new TextDecoder('utf-8', { fatal: true }).decode(arrayBuffer);
    } catch (err) {
      return new TextDecoder('windows-1252').decode(arrayBuffer);
    }
  }

  // scheduled_at (campaign_clients) é timestamptz — um instante real, vindo
  // do Supabase em UTC. O <input type="datetime-local"> não entende
  // timezone: espera "YYYY-MM-DDTHH:mm" em horário LOCAL do navegador. Por
  // isso a conversão sempre passa pelo Date nativo (que já sabe interpretar/
  // formatar em horário local sozinho) — nunca por aritmética manual de
  // fuso, que é como se introduz o bug clássico de "salvei 09:30 e voltou
  // 06:30".
  function toDatetimeLocalValue(iso) {
    if (!iso) return '';
    const d = new Date(iso);
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
  }

  function fromDatetimeLocalValue(value) {
    if (!value) return null;
    return new Date(value).toISOString();
  }

  // Extrai a data/hora LOCAL de um scheduled_at (timestamptz) pra alimentar
  // tasks.due_date/due_time (campos de calendário sem timezone) — usado pela
  // automação status-driven da campanha 'atualizacao' ao criar/reagendar a
  // tarefa de follow-up.
  function splitScheduledAt(iso) {
    const d = new Date(iso);
    return {
      dueDate: `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`,
      dueTime: `${pad(d.getHours())}:${pad(d.getMinutes())}`
    };
  }

  // Escape para dentro de atributo: escapeHtml não troca aspas.
  function escapeAttr(str) {
    return escapeHtml(str).replace(/"/g, '&quot;');
  }

  function formatPhoneBR(digits) {
    const m = /^55(\d{2})(\d{4,5})(\d{4})$/.exec(digits);
    return m ? `(${m[1]}) ${m[2]}-${m[3]}` : `+${digits}`;
  }

  // Acha, na ordem do texto, links em Markdown ([texto](url)), URLs http(s) e
  // e-mails. Devolve { start, end, text, href } de cada trecho. Só http(s) e
  // mailto viram link: nada de javascript: ou outro protocolo.
  function findLinks(text) {
    const re = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|https?:\/\/[^\s<>"]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+/gi;
    const found = [];
    let m;
    while ((m = re.exec(text || ''))) {
      let raw = m[0];
      if (!m[2]) {
        // Pontuação colada no fim da frase não faz parte do link.
        raw = raw.replace(/[.,;:!?'\]]+$/, '');
        if (raw.endsWith(')') && !raw.includes('(')) raw = raw.slice(0, -1);
      }
      const isEmail = !m[2] && !/^https?:/i.test(raw);
      let href;
      try {
        href = isEmail ? `mailto:${raw}` : new URL(m[2] || raw).href;
      } catch (err) {
        continue;
      }
      found.push({ start: m.index, end: m.index + raw.length, text: m[1] || raw, titled: !!m[1], href, isEmail });
    }
    return found;
  }

  function linkifyHtml(text) {
    let html = '';
    let last = 0;
    findLinks(text).forEach((l) => {
      html += escapeHtml(text.slice(last, l.start));
      html += `<a href="${escapeAttr(l.href)}" target="_blank" rel="noopener noreferrer">${escapeHtml(l.text)}</a>`;
      last = l.end;
    });
    return html + escapeHtml((text || '').slice(last));
  }

  // Links da descrição prontos para virar campo no modal: { kind, label,
  // value, href, copy }. O rótulo vem do texto antes do link na mesma linha
  // ("Remarcar: https://..."). Número solto em "WhatsApp: 5564..." também
  // vira conversa. Repetidos aparecem uma vez só.
  function extractTaskLinks(text) {
    const src = text || '';
    const seen = new Set();
    const out = [];
    const add = (item, key) => {
      if (seen.has(key)) return;
      seen.add(key);
      out.push(item);
    };
    const addPhone = (digits) =>
      add(
        { kind: 'whatsapp', label: 'WhatsApp', value: formatPhoneBR(digits), href: buildWhatsAppUrl(digits), copy: digits },
        `wa:${digits}`
      );

    findLinks(src).forEach((l) => {
      if (l.isEmail) {
        add({ kind: 'email', label: 'E-mail', value: l.text, href: l.href, copy: l.text }, l.href.toLowerCase());
        return;
      }
      const url = new URL(l.href);
      const phone =
        (url.hostname === 'wa.me' && /^\/\+?(\d{10,15})\/?$/.exec(url.pathname)) ||
        (/(^|\.)whatsapp\.com$/.test(url.hostname) && /^\+?(\d{10,15})$/.exec((url.searchParams.get('phone') || '').trim()));
      if (phone && !url.searchParams.get('text')) {
        addPhone(phone[1]);
        return;
      }
      const host = url.hostname.replace(/^www\./, '');
      const lineStart = src.lastIndexOf('\n', l.start - 1) + 1;
      const prefix = /([^.:;\n]{2,40}):\s*$/.exec(src.slice(lineStart, l.start));
      const meeting = /(^|\.)(meet\.google\.com|zoom\.us)$/.test(host) || /\/(google_meet|zoom)/.test(url.pathname);
      const label = phone ? 'WhatsApp' : meeting ? 'Entrar na reunião' : l.titled ? l.text : prefix ? prefix[1].trim() : 'Link';
      add({ kind: phone ? 'whatsapp' : meeting ? 'meeting' : 'link', label, value: host, href: l.href, copy: l.href }, l.href);
    });

    const loose = /^\s*(?:whatsapp|telefone|celular)\s*:\s*(\+?[\d\s().-]{10,20})\s*$/gim;
    let m;
    while ((m = loose.exec(src))) {
      let digits = m[1].replace(/\D/g, '');
      if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
      if (digits.length >= 12 && digits.length <= 15) addPhone(digits);
    }
    const order = { whatsapp: 0, meeting: 1, email: 2, link: 3 };
    return out.sort((a, b) => order[a.kind] - order[b.kind]);
  }

  // Dados do lead (Funil de Vendas), lidos das linhas "Rótulo: valor" que o
  // site, o portfólio e o Calendly gravam na descrição. Devolve [] quando a
  // tarefa não é um lead. Um rótulo novo na origem entra em LEAD_FIELDS.
  const LEAD_MARK = /^(Lead d[aeo] |Reunião marcada pelo Calendly)|OPORTUNIDADE COMERCIAL/m;
  const LEAD_FIELDS = [
    ['Nome', ['nome']],
    ['Empresa', ['empresa', 'nome da empresa']],
    ['Segmento', ['segmento', 'atividade', 'ramo']],
    ['Reunião', ['quando']],
    ['Interesse', ['solução', 'opção em avaliação', 'indicado', 'interesse']],
    ['Sistema atual', ['sistema atual', 'sistema']],
    ['Nota', ['nota']],
    ['Nível', ['nível']],
    ['Prioridade', ['prioridade']],
    ['Prazo', ['prazo', 'contratação']],
    ['Investimento', ['investimento']],
    ['Origem', ['origem']]
  ];

  function extractLeadFields(title, text) {
    const src = text || '';
    if (!LEAD_MARK.test(src)) return [];
    const values = {};
    src.split('\n').forEach((line) => {
      // "Indicado: DFmoney · Prioridade: Alta" traz dois campos na mesma linha.
      line.split(/\s·\s(?=[A-ZÀ-Ú][^:·]{2,30}:\s)/).forEach((part) => {
        const m = /^[•\s]*([^:]{2,30}):\s+(.+)$/.exec(part);
        if (!m) return;
        const key = m[1].trim().toLowerCase();
        const value = m[2].trim();
        if (!(key in values) && value && !/^(-|não informou|não informado)$/i.test(value)) values[key] = value;
      });
    });
    // Check-up, IA e Reforma levam o nome (e a empresa) só no título:
    // "Diagnóstico IA · Maria (Loja X) · Nível".
    if (!values.nome) {
      const m = /^([^()]+?)(?:\s*\((.+)\))?$/.exec(((title || '').split(' · ')[1] || '').trim());
      if (m) {
        values.nome = m[1];
        if (m[2] && !values.empresa) values.empresa = m[2];
      }
    }
    return LEAD_FIELDS.map(([label, keys]) => ({ label, value: values[keys.find((k) => values[k])] })).filter((f) => f.value);
  }

  // Lead aberto do funil: veio de uma origem conhecida ou tem a etiqueta
  // "lead" (contato direto cadastrado à mão). Subtarefa e recorrente, não.
  function isLeadTask(task, tagNames) {
    if (!task || task.parentTaskId || task.recurrence) return false;
    return LEAD_MARK.test(task.description || '') || (tagNames || []).some((n) => n.toLowerCase() === 'lead');
  }

  // Próximo dia útil: pula fim de semana e feriado nacional de data fixa.
  // Feriados móveis (Carnaval, Paixão) e locais não entram na conta.
  const FIXED_HOLIDAYS = ['01-01', '04-21', '05-01', '09-07', '10-12', '11-02', '11-15', '11-20', '12-25'];
  function nextWeekdayISO(dateStr) {
    let next = addDaysISO(dateStr, 1);
    while ([0, 6].includes(parseISO(next).getDay()) || FIXED_HOLIDAYS.includes(next.slice(5))) next = addDaysISO(next, 1);
    return next;
  }

  // Lead digitado à mão no Funil de Vendas. Mesmo formato de texto que a
  // automação grava, para extractLeadFields/extractTaskLinks lerem igual.
  const LEAD_STEPS = ['Chamar no WhatsApp', 'Entender a necessidade', 'Agendar demonstração', 'Registrar o resultado'];

  function isSalesFunnel(projectName) {
    return /^funil de vendas\b/i.test((projectName || '').trim());
  }

  // Devolve só dígitos com 55 na frente, '' se vazio, ou null se inválido.
  function normalizePhoneBR(text) {
    let digits = (text || '').replace(/\D/g, '');
    if (!digits) return '';
    if (digits.length === 10 || digits.length === 11) digits = `55${digits}`;
    return /^55[1-9]{2}\d{8,9}$/.test(digits) ? digits : null;
  }

  function buildManualLead({ name, phone, email, company, segment, interest, origin, notes }) {
    const lines = ['Lead de Contato direto'];
    if (phone) lines.push(`Conversar: https://wa.me/${phone}`);
    lines.push('');
    [
      ['Nome', name],
      ['WhatsApp', phone],
      ['E-mail', email],
      ['Empresa', company],
      ['Segmento', segment],
      ['Interesse', interest],
      ['Origem', origin]
    ].forEach(([label, value]) => {
      if (value) lines.push(`${label}: ${value}`);
    });
    if (notes) lines.push('', 'Observações:', notes);
    return {
      title: `Contato direto · ${name}${company ? ` (${company})` : ''} · ${origin}`.slice(0, 240),
      description: lines.join('\n')
    };
  }

  // Origens (Parceiro/Origem) cadastradas no Conexa. O número é o código de lá.
  const CONEXA_ORIGINS = [
    [1, 'Site/Internet'],
    [9, 'Instagram'],
    [8, 'Facebook'],
    [4, 'Google Adwords'],
    [15, 'Leads Orgânicos'],
    [7, 'Indicação Outro Cliente'],
    [5, 'Indicação Amigo'],
    [12, 'Rede de Conhecidos'],
    [16, 'Contabilidade Parceira'],
    [17, 'Stone'],
    [2, 'E-Mail Marketing'],
    [11, 'Panfletagem'],
    [13, 'Iniciativa Própria']
  ];

  // Rascunho do cadastro no Conexa a partir da tarefa. partnerId vazio quando
  // a origem não tem correspondente certo: quem cadastra escolhe.
  function buildConexaDraft(task) {
    const src = task.description || '';
    const fields = {};
    extractLeadFields(task.title, src).forEach((f) => (fields[f.label] = f.value));
    const links = extractTaskLinks(src);
    const link = (kind) => (links.find((l) => l.kind === kind) || {}).copy || '';
    const fromSite = LEAD_MARK.test(src) && !/^Lead de Contato direto/m.test(src);
    const origin = fields.Origem || '';
    const partnerId = fromSite ? 1 : /^indicação de cliente/i.test(origin) ? 7 : /^stone/i.test(origin) ? 17 : '';
    return {
      name: fields.Nome || '',
      company: fields.Empresa || '',
      phone: link('whatsapp') ? formatPhoneBR(link('whatsapp')) : '',
      email: link('email'),
      partnerId,
      fromSite,
      notes: src.replace(/^Conversar:.*$/gm, '').replace(/\n{3,}/g, '\n\n').trim().slice(0, 4000)
    };
  }

  App.utils = {
    CONEXA_ORIGINS,
    buildConexaDraft,
    LEAD_STEPS,
    isSalesFunnel,
    normalizePhoneBR,
    buildManualLead,
    isLeadTask,
    nextWeekdayISO,
    extractLeadFields,
    linkifyHtml,
    extractTaskLinks,
    escapeAttr,
    todayISO,
    dateToISO,
    addDaysISO,
    addMonthsISO,
    parseISO,
    isDateInRange,
    formatDateBR,
    isOverdue,
    uid,
    escapeHtml,
    nextCampaignFollowupIndex,
    cleanWhatsAppText,
    buildWhatsAppUrl,
    decodeFileText,
    toDatetimeLocalValue,
    fromDatetimeLocalValue,
    splitScheduledAt
  };
})(window.App = window.App || {});
