import { createClient } from "https://esm.sh/@supabase/supabase-js@2.119.2";

const corsHeaders = {
  "Access-Control-Allow-Origin": "https://todolist.dfsystem.com.br",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
};

const authOptions = {
  persistSession: false,
  autoRefreshToken: false,
  detectSessionInUrl: false,
};

const reservedEmail = "dfsystemsolucoes@gmail.com";
const emailPattern =
  /^[a-z0-9!#$%&'*+/=?^_`{|}~-]+(?:\.[a-z0-9!#$%&'*+/=?^_`{|}~-]+)*@(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i;

function json(status: number, body: Record<string, string>, headers = {}) {
  return Response.json(body, {
    status,
    headers: { ...corsHeaders, "Cache-Control": "no-store", ...headers },
  });
}

Deno.serve(async (request) => {
  try {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders });
    }

    if (request.method !== "POST") {
      return json(405, { error: "Método não permitido." }, {
        Allow: "POST, OPTIONS",
      });
    }

    const authorization = request.headers.get("Authorization");
    const jwt = authorization?.match(/^Bearer[ \t]+([^\s,]+)$/i)?.[1];
    if (!jwt) {
      return json(401, { error: "Token de autenticação obrigatório." });
    }

    const url = Deno.env.get("SUPABASE_URL");
    const anonKey = Deno.env.get("SUPABASE_ANON_KEY");
    if (!url || !anonKey) {
      return json(500, { error: "Não foi possível criar a conta." });
    }

    const caller = createClient(url, anonKey, {
      auth: authOptions,
      global: { headers: { Authorization: `Bearer ${jwt}` } },
    });

    const { data: { user }, error: authError } = await caller.auth.getUser(jwt);
    if (authError || !user) {
      return json(401, {
        error: "Token de autenticação inválido ou expirado.",
      });
    }

    const { data: profile, error: profileError } = await caller.from("profiles")
      .select("is_admin")
      .eq("id", user.id)
      .maybeSingle();
    if (profileError) {
      return json(500, { error: "Não foi possível verificar a permissão." });
    }
    if (profile?.is_admin !== true) {
      return json(403, { error: "Apenas administradores podem criar contas." });
    }

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return json(400, { error: "Envie um corpo JSON válido." });
    }

    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return json(400, { error: "Envie um objeto JSON com e-mail e senha." });
    }

    const { email: rawEmail, password } = body as Record<string, unknown>;
    const email = typeof rawEmail === "string" ? rawEmail.trim() : "";
    if (
      email.length > 254 || email.indexOf("@") > 64 || !emailPattern.test(email)
    ) {
      return json(400, { error: "Informe um e-mail válido." });
    }
    if (email.toLowerCase() === reservedEmail) {
      return json(400, { error: "Esse e-mail é reservado." });
    }
    if (typeof password !== "string" || Array.from(password).length < 8) {
      return json(400, { error: "A senha deve ter pelo menos 8 caracteres." });
    }

    const serviceRoleKey = Deno.env.get("SUPABASE_SERVICE_ROLE_KEY");
    if (!serviceRoleKey) {
      return json(500, { error: "Não foi possível criar a conta." });
    }

    const admin = createClient(url, serviceRoleKey, { auth: authOptions });
    const { data, error } = await admin.auth.admin.createUser({
      email,
      password,
      email_confirm: true,
    });

    if (
      error?.code === "email_exists" || error?.code === "user_already_exists"
    ) {
      return json(409, { error: "Já existe uma conta com esse e-mail" });
    }
    if (
      error?.code === "weak_password" || error?.name === "AuthWeakPasswordError"
    ) {
      return json(400, {
        error:
          "A senha não atende aos requisitos de segurança. Escolha outra senha.",
      });
    }
    if (error || !data.user?.email) {
      return json(500, { error: "Não foi possível criar a conta." });
    }

    return json(200, { id: data.user.id, email: data.user.email });
  } catch {
    return json(500, { error: "Não foi possível criar a conta." });
  }
});
