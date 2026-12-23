// Cadastra o lead do Funil de Vendas no Conexa: negociação (Cliente Potencial)
// ou cliente. O token fica só no segredo CONEXA_TOKEN; nunca vai ao navegador.
import { createClient } from "https://esm.sh/@supabase/supabase-js@2.119.2";

const BASE = "https://dfsystemsolucoes.conexa.app/index.php/api/v2";
const COMPANY_ID = 3;
const RESPONSIBLE_ID = 1;
const STATUS_NEGOTIATING = 1;
const CONTACT_SITE_FORM = 3;
const CONTACT_WHATSAPP = 5;

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://todolist.dfsystem.com.br",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
};

function json(status: number, body: Record<string, unknown>) {
  return Response.json(body, {
    status,
    headers: { ...corsHeaders, "Cache-Control": "no-store" },
  });
}

class ConexaError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

// deno-lint-ignore no-explicit-any
async function conexa(token: string, path: string, body?: unknown): Promise<any> {
  let res: Response;
  try {
    res = await fetch(BASE + path, {
      method: body ? "POST" : "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: "application/json",
        ...(body ? { "Content-Type": "application/json" } : {}),
      },
      body: body ? JSON.stringify(body) : undefined,
      redirect: "error",
      signal: AbortSignal.timeout(20000),
    });
  } catch {
    // Num POST não dá para saber se o Conexa gravou antes de a conexão cair.
    throw new ConexaError(
      504,
      body
        ? "O Conexa não confirmou o cadastro. Confira lá se ele foi criado antes de tentar de novo."
        : "O Conexa não respondeu. Nada foi cadastrado; tente de novo em instantes.",
    );
  }
  const data = await res.json().catch(() => null);
  if (res.ok) {
    if (data) return data;
    throw new ConexaError(
      502,
      body
        ? "O Conexa respondeu sem o número do cadastro. Confira lá antes de tentar de novo."
        : "O Conexa deu uma resposta inesperada. Nada foi cadastrado.",
    );
  }
  if (res.status === 401) {
    throw new ConexaError(502, "O Conexa recusou o token. Ele pode ter vencido ou sido apagado.");
  }
  if (res.status === 403) {
    throw new ConexaError(502, "O token do Conexa não tem permissão para isso.");
  }
  if (res.status === 429) {
    throw new ConexaError(502, "O Conexa atingiu o limite de consultas. Tente de novo em 1 minuto.");
  }
  if (res.status >= 500 && body) {
    throw new ConexaError(502, "O Conexa deu erro ao cadastrar. Confira lá se ele foi criado antes de tentar de novo.");
  }
  // deno-lint-ignore no-explicit-any
  const fields = Array.isArray(data?.errors) ? data.errors.map((e: any) =>
    `${e?.field ?? ""}: ${[].concat(e?.messages ?? []).join(", ")}`
  ).join("; ") : "";
  throw new ConexaError(
    502,
    `O Conexa não aceitou: ${(fields || data?.message || `erro ${res.status}`).toString().slice(0, 400)}`,
  );
}

const digits = (v: unknown) => String(v ?? "").replace(/\D/g, "");
const plain = (v: unknown) =>
  String(v ?? "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toLowerCase()
    .replace(/[^a-z0-9]+/g, " ").trim();
// Celular com ou sem o nono dígito conta como o mesmo número.
const phoneKey = (v: unknown) => {
  const d = digits(v).replace(/^55(?=\d{10,11}$)/, "");
  return d.length >= 10 ? d.slice(0, 2) + d.slice(-8) : "";
};

// deno-lint-ignore no-explicit-any
async function findDuplicates(token: string, doc: string, phone: string, name: string) {
  // deno-lint-ignore no-explicit-any
  const found = new Map<number, any>();
  // deno-lint-ignore no-explicit-any
  const look = async (query: string, match: (c: any) => boolean, why: string) => {
    for (let offset = 0; offset < 300; offset += 100) {
      const r = await conexa(token, `/customers?${query}&limit=100&offset=${offset}`);
      for (const c of r.data ?? []) {
        const id = c.customerId ?? c.id;
        if (id && !found.has(id) && match(c)) {
          found.set(id, { id, name: c.tradeName || c.name, active: c.isActive !== false, why });
        }
      }
      if (!r.pagination?.hasNext) break;
    }
  };
  if (doc) await look(`${doc.length === 11 ? "cpf" : "cnpj"}=${encodeURIComponent(doc)}`, () => true, "mesmo documento");
  if (phone) {
    await look(
      `cellNumber=${phone.slice(-4)}`,
      (c) => [c.cellNumber, ...(c.phones ?? [])].some((p) => phoneKey(p) === phoneKey(phone)),
      "mesmo WhatsApp",
    );
  }
  const same = (c: { name?: string; tradeName?: string }) =>
    plain(c.name) === plain(name) || plain(c.tradeName) === plain(name);
  await look(`name=${encodeURIComponent(name)}`, same, "mesmo nome");
  await look(`tradeName=${encodeURIComponent(name)}`, same, "mesmo nome");
  return [...found.values()].slice(0, 5);
}

// Vale para CPF e CNPJ, inclusive o CNPJ com letras.
function validDocument(doc: string) {
  const cpf = /^\d{11}$/.test(doc);
  if (!cpf && !/^[0-9A-Z]{12}\d{2}$/.test(doc)) return false;
  if (/^(.)\1+$/.test(doc)) return false;
  const size = doc.length - 2;
  const digit = (base: string) => {
    let sum = 0;
    let weight = 2;
    for (let i = base.length - 1; i >= 0; i--) {
      sum += (base.charCodeAt(i) - 48) * weight;
      weight = !cpf && weight === 9 ? 2 : weight + 1;
    }
    const rest = sum % 11;
    return rest < 2 ? 0 : 11 - rest;
  };
  const d1 = digit(doc.slice(0, size));
  return doc.slice(size) === `${d1}${digit(doc.slice(0, size) + d1)}`;
}

const formatDocument = (d: string) =>
  d.length === 11
    ? d.replace(/(.{3})(.{3})(.{3})(.{2})/, "$1.$2.$3-$4")
    : d.replace(/(.{2})(.{3})(.{3})(.{4})(.{2})/, "$1.$2.$3/$4-$5");

Deno.serve(async (request) => {
  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders });
  }
  if (request.method !== "POST") return json(405, { error: "Método não permitido." });
  try {
    const jwt = request.headers.get("Authorization")?.match(/^Bearer[ \t]+([^\s,]+)$/i)?.[1];
    if (!jwt) return json(401, { error: "Entre de novo no aplicativo." });
    const caller = createClient(Deno.env.get("SUPABASE_URL")!, Deno.env.get("SUPABASE_ANON_KEY")!, {
      auth: { persistSession: false, autoRefreshToken: false, detectSessionInUrl: false },
      global: { headers: { Authorization: `Bearer ${jwt}` } },
    });
    const { data: { user } } = await caller.auth.getUser(jwt);
    if (!user) return json(401, { error: "Entre de novo no aplicativo." });
    const { data: profile } = await caller.from("profiles").select("is_admin").eq("id", user.id).maybeSingle();
    if (profile?.is_admin !== true) return json(403, { error: "Sua conta não pode cadastrar no Conexa." });

    const token = Deno.env.get("CONEXA_TOKEN")?.trim();
    if (!token) return json(503, { error: "Falta configurar o token do Conexa." });

    const b = await request.json().catch(() => null);
    if (!b || typeof b !== "object") return json(400, { error: "Pedido inválido." });
    const text = (v: unknown, max: number) => (typeof v === "string" ? v.trim().slice(0, max) : "");
    const client = b.kind === "cliente";
    if (!client && b.kind !== "negociacao") return json(400, { error: "Escolha Em negociação ou Já fechou." });
    const contact = text(b.name, 200);
    const company = text(b.company, 255);
    const phone = digits(b.phone).replace(/^55(?=\d{10,11}$)/, "");
    const email = text(b.email, 200);
    const doc = text(b.document, 30).toUpperCase().replace(/[^0-9A-Z]/g, "");
    const notes = text(b.notes, 4000);
    if (!contact) return json(400, { error: "Informe o nome do contato." });
    if (phone && !/^\d{10,11}$/.test(phone)) return json(400, { error: "Confira o WhatsApp: use DDD e número." });
    if (email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return json(400, { error: "Confira o e-mail." });
    if (doc && !validDocument(doc)) return json(400, { error: "Confira o CNPJ ou CPF." });
    if (!client && !(Number.isInteger(b.partnerId) && b.partnerId > 0)) return json(400, { error: "Escolha a origem." });

    const taskId = text(b.taskId, 60);
    const { data: task } = await caller.from("tasks").select("id,status").eq("id", taskId).maybeSingle();
    if (!task) return json(404, { error: "Tarefa não encontrada." });

    // Já cadastrado por este botão: devolve o mesmo número em vez de repetir.
    const label = client ? "cliente" : "negociação";
    const { data: history, error: historyError } = await caller.from("task_comments").select("id,content,created_at")
      .eq("task_id", taskId).like("content", `Resultado: cadastrado no Conexa (${label} nº %`).limit(1);
    if (historyError) return json(500, { error: "Não foi possível conferir o histórico. Nada foi cadastrado." });
    if (history?.length) {
      const id = Number(/nº (\d+)/.exec(history[0].content)?.[1]);
      return json(200, { id, already: true, comment: null });
    }
    if (task.status === "done") return json(409, { error: "Esta tarefa já está concluída." });

    const name = company || contact;
    if (b.allowDuplicate !== true) {
      const duplicates = await findDuplicates(token, doc, phone, name);
      if (duplicates.length) return json(409, { error: "Já existe cliente parecido no Conexa.", duplicates });
    }

    const created = client
      ? await conexa(token, "/customer", {
        companyId: COMPANY_ID,
        name,
        ...(phone ? { cellNumber: phone } : {}),
        ...(email ? { emailsMessage: [email] } : {}),
        ...(doc ? (doc.length === 11
          ? { naturalPerson: { cpf: formatDocument(doc) } }
          : { legalPerson: { cnpj: formatDocument(doc) } }) : {}),
        notes: [company ? `Contato: ${contact}` : "", notes].filter(Boolean).join("\n"),
      })
      : await conexa(token, "/potentialCustomer", {
        companyId: COMPANY_ID,
        partnerId: b.partnerId,
        contactNames: contact,
        ...(company ? { name: company } : {}),
        ...(phone ? { phones: [phone] } : {}),
        ...(email ? { emails: [email] } : {}),
        statusId: STATUS_NEGOTIATING,
        responsibleUserId: RESPONSIBLE_ID,
        contactMethodId: b.fromSite === true ? CONTACT_SITE_FORM : CONTACT_WHATSAPP,
        notes: [doc ? `CNPJ/CPF: ${formatDocument(doc)}` : "", notes].filter(Boolean).join("\n"),
      });
    if (!created.id) {
      return json(502, { error: "O Conexa respondeu sem o número do cadastro. Confira lá antes de tentar de novo." });
    }

    const { data: comment } = await caller.from("task_comments").insert({
      task_id: taskId,
      user_id: user.id,
      content: `Resultado: cadastrado no Conexa (${label} nº ${created.id}).`,
    }).select("id,content,created_at").single();
    return json(200, { id: created.id, already: false, comment: comment ?? null });
  } catch (e) {
    if (e instanceof ConexaError) return json(e.status, { error: e.message });
    return json(500, { error: "Erro inesperado. Confira no Conexa antes de tentar de novo." });
  }
});
