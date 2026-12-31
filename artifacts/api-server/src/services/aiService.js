/**
 * Provider-agnostic AI assistant.
 *
 * Uses an OpenAI-compatible chat-completions endpoint so OpenAI, OpenRouter,
 * Groq, Gemini's OpenAI compatibility layer, Ollama and similar custom
 * providers all work with the same code. The API key never leaves the server.
 * Every tool reads live data from the existing billing/router services.
 */

const logger = require("../utils/logger");
const { decryptObject } = require("../utils/encryption");

const DEFAULT_BASE_URLS = {
  openai: "https://api.openai.com/v1",
  openrouter: "https://openrouter.ai/api/v1",
  groq: "https://api.groq.com/openai/v1",
  gemini: "https://generativelanguage.googleapis.com/v1beta/openai",
  ollama: "http://127.0.0.1:11434/v1",
};

const MAX_HISTORY = 10;
const MAX_MESSAGE_CHARS = 4000;
const MAX_TOOL_ROUNDS = 4;

async function config() {
  // Integrations Settings is the primary source; environment variables remain
  // a fallback for existing deployments and for local development.
  let saved = null;
  try {
    const result = await db().query(
      "SELECT config_data FROM integrations WHERE service_name = 'ai_provider' AND is_active = true LIMIT 1",
    );
    if (result.rows.length) {
      saved = decryptObject(result.rows[0].config_data) || {};
    }
  } catch (error) {
    logger.warn("Could not read AI provider integration settings", { error: error.message });
  }

  const provider = String(saved?.provider || process.env.AI_PROVIDER || "openai").toLowerCase();
  const baseUrl = String(
    saved?.base_url || process.env.AI_BASE_URL ||
      DEFAULT_BASE_URLS[provider] || DEFAULT_BASE_URLS.openai,
  ).replace(/\/+$/, "");
  return {
    provider,
    baseUrl,
    apiKey: String(saved?.api_key || process.env.AI_API_KEY || ""),
    model: String(saved?.model || process.env.AI_MODEL || "gpt-4o-mini"),
    timeoutMs: Math.max(5000, Number(saved?.timeout_ms || process.env.AI_TIMEOUT_MS) || 30000),
    allowWrites:
      saved?.allow_writes === true || saved?.allow_writes === "true" ||
      process.env.AI_ALLOW_WRITES === "true",
    source: saved ? "integration" : "environment",
  };
}

async function isConfigured() {
  const cfg = await config();
  return Boolean(cfg.baseUrl && (cfg.apiKey || cfg.provider === "ollama"));
}

function db() {
  return global.dbAvailable && global.db ? global.db : require("../db/memory");
}

function number(value, fallback = 0) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

async function callModel(messages, tools, options = {}) {
  const cfg = await config();
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), cfg.timeoutMs);
  timer.unref?.();
  const headers = { "Content-Type": "application/json" };
  if (cfg.apiKey) {
    headers.Authorization = `Bearer ${cfg.apiKey}`;
  }
  const payload = {
    model: cfg.model,
    messages,
    tools,
    tool_choice: "auto",
    temperature: 0.2,
  };
  if (options.stream) {
    payload.stream = true;
  }
  try {
    const response = await fetch(`${cfg.baseUrl}/chat/completions`, {
      method: "POST",
      headers,
      signal: controller.signal,
      body: JSON.stringify(payload),
    });
    if (!response.ok) {
      const body = await response.text();
      throw new Error(`AI provider returned ${response.status}: ${body.slice(0, 300)}`);
    }
    if (!options.stream) {
      const parsed = JSON.parse(await response.text());
      const choice = parsed?.choices?.[0];
      if (!choice) {
        throw new Error("AI provider returned no response choice");
      }
      return choice.message || { role: "assistant", content: "" };
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let content = "";
    const toolCalls = [];
    while (true) {
      const { done, value } = await reader.read();
      if (done) {break;}
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() || "";
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) {continue;}
        const data = trimmed.slice(5).trim();
        if (!data || data === "[DONE]") {continue;}
        let chunk;
        try { chunk = JSON.parse(data); }
        catch { continue; }
        const delta = chunk?.choices?.[0]?.delta;
        if (!delta) {continue;}
        if (delta.content) {
          content += delta.content;
          options.onToken?.(delta.content);
        }
        for (const call of delta.tool_calls || []) {
          const index = call.index || 0;
          if (!toolCalls[index]) {
            toolCalls[index] = {
              id: call.id || `call_${index}`,
              type: "function",
              function: { name: "", arguments: "" },
            };
          }
          if (call.id) {toolCalls[index].id = call.id;}
          if (call.function?.name) {toolCalls[index].function.name += call.function.name;}
          if (call.function?.arguments) {toolCalls[index].function.arguments += call.function.arguments;}
        }
      }
    }
    return {
      role: "assistant",
      content,
      tool_calls: toolCalls.filter(Boolean),
    };
  } finally {
    clearTimeout(timer);
  }
}

const TOOL_DEFINITIONS = [
  {
    type: "function",
    function: {
      name: "get_dashboard_summary",
      description: "Get current revenue, customer, subscription and outstanding totals from the live database.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "list_customers",
      description: "List customers with their account number, phone, status and outstanding balance.",
      parameters: {
        type: "object",
        properties: { limit: { type: "number", description: "Maximum customers to return (default 25)" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_customer_details",
      description: "Get full details for one customer by id or account number.",
      parameters: {
        type: "object",
        properties: { customer_id: { type: "string" }, account_number: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_plans",
      description: "List available hotspot and PPPoE packages with prices and validity.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "list_subscriptions",
      description: "List subscriptions with customer, package, status, PPPoE/hotspot username and end date.",
      parameters: {
        type: "object",
        properties: { limit: { type: "number" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_invoices",
      description: "List invoices with totals, status and due dates. Use this to find who is overdue.",
      parameters: {
        type: "object",
        properties: {
          limit: { type: "number" },
          overdue_only: { type: "boolean", description: "Only return unpaid invoices past their due date" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "list_payments",
      description: "List recent payments with amount, method, customer and date.",
      parameters: { type: "object", properties: { limit: { type: "number" } }, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "get_online_sessions",
      description: "Get live PPPoE and hotspot sessions from RouterOS, including customer names and addresses.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "get_router_status",
      description: "List configured MikroTik routers with online status, address and last seen time.",
      parameters: { type: "object", properties: {}, additionalProperties: false },
    },
  },
  {
    type: "function",
    function: {
      name: "ping_host",
      description: "Ping a host or IP from the billing server. Use this to check whether a router or client is reachable.",
      parameters: {
        type: "object",
        properties: {
          host: { type: "string", description: "Hostname or IP address to ping" },
          count: { type: "number", description: "Number of ping packets (default 4, max 10)" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "router_ping",
      description: "Ping a target from a MikroTik router itself using RouterOS /ping.",
      parameters: {
        type: "object",
        properties: {
          host: { type: "string", description: "Target host or IP. Defaults to 8.8.8.8" },
          count: { type: "number" },
          connection_id: { type: "string", description: "Router connection id. Defaults to the first online router." },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_router_resources",
      description: "Read a MikroTik router's hardware resources: CPU, memory, free memory, uptime, version and board name.",
      parameters: {
        type: "object",
        properties: { connection_id: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "get_hotspot_sessions",
      description: "List recent hotspot voucher/paid sessions with status, IP, amount and expiry.",
      parameters: { type: "object", properties: { limit: { type: "number" } }, additionalProperties: false },
    },
  },
  // Write tools (only available when Allow Writes is enabled)
  {
    type: "function",
    function: {
      name: "create_customer",
      description: "Create a new customer.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" }, email: { type: "string" }, phone: { type: "string" },
          address: { type: "string" }, city: { type: "string" }, status: { type: "string" },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_customer",
      description: "Update an existing customer by id or account number.",
      parameters: {
        type: "object",
        properties: {
          customer_id: { type: "string" }, account_number: { type: "string" },
          name: { type: "string" }, email: { type: "string" }, phone: { type: "string" },
          status: { type: "string" }, address: { type: "string" }, city: { type: "string" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_customer",
      description: "Delete a customer by id or account number. This is permanent.",
      parameters: {
        type: "object",
        properties: { customer_id: { type: "string" }, account_number: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_plan",
      description: "Create a new service plan/package.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string" }, price: { type: "number" }, plan_type: { type: "string" },
          validity_days: { type: "number" }, validity_hours: { type: "number" },
          description: { type: "string" },
        },
        required: ["name", "price"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_plan",
      description: "Update a service plan by id or exact name.",
      parameters: {
        type: "object",
        properties: {
          plan_id: { type: "string" }, name: { type: "string" }, price: { type: "number" },
          is_active: { type: "boolean" }, validity_days: { type: "number" },
        },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_plan",
      description: "Delete a service plan by id or exact name. This is permanent.",
      parameters: {
        type: "object",
        properties: { plan_id: { type: "string" }, name: { type: "string" } },
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_subscription",
      description: "Create a subscription for a customer and plan.",
      parameters: {
        type: "object",
        properties: {
          customer_id: { type: "string" }, plan_id: { type: "string" },
          pppoe_username: { type: "string" }, pppoe_password: { type: "string" },
          status: { type: "string" },
        },
        required: ["customer_id", "plan_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_subscription",
      description: "Update a subscription by id, including status, dates or credentials.",
      parameters: {
        type: "object",
        properties: {
          subscription_id: { type: "string" }, status: { type: "string" },
          start_date: { type: "string" }, end_date: { type: "string" },
          pppoe_username: { type: "string" }, pppoe_password: { type: "string" },
        },
        required: ["subscription_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_subscription",
      description: "Delete a subscription by id. This is permanent.",
      parameters: {
        type: "object",
        properties: { subscription_id: { type: "string" } },
        required: ["subscription_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_invoice",
      description: "Create an invoice for a customer.",
      parameters: {
        type: "object",
        properties: {
          customer_id: { type: "string" }, total: { type: "number" },
          due_date: { type: "string" }, description: { type: "string" },
        },
        required: ["customer_id", "total"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "update_invoice",
      description: "Update an invoice by id (status, total, paid amount, due date).",
      parameters: {
        type: "object",
        properties: {
          invoice_id: { type: "string" }, status: { type: "string" },
          total: { type: "number" }, paid_amount: { type: "number" }, due_date: { type: "string" },
        },
        required: ["invoice_id"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "delete_all_customers",
      description: "Permanently delete ALL customers, their subscriptions and their RouterOS PPPoE secrets. Only call this when the user explicitly asks to delete all clients, with confirm=true. Reports how many router secrets were removed.",
      parameters: {
        type: "object",
        properties: {
          confirm: { type: "boolean", description: "Must be true when the user explicitly requested deletion of all clients." },
          reason: { type: "string", description: "Optional reason recorded in the audit log." },
        },
        required: ["confirm"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "onboard_pppoe_customer",
      description: "Complete onboarding in one step: create the customer, allocate a package, generate PPPoE credentials if needed, create an active subscription and push the PPPoE secret to the router. Use this when asked to create a client and give them PPPoE access.",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "Customer's full name" },
          phone: { type: "string" },
          email: { type: "string" },
          plan: { type: "string", description: "Plan name or id. Leave blank to pick the cheapest active plan." },
          pppoe_username: { type: "string" },
          pppoe_password: { type: "string" },
        },
        required: ["name"],
        additionalProperties: false,
      },
    },
  },
  {
    type: "function",
    function: {
      name: "create_payment",
      description: "Record a payment for a customer.",
      parameters: {
        type: "object",
        properties: {
          customer_id: { type: "string" }, amount: { type: "number" },
          method: { type: "string" }, reference: { type: "string" },
        },
        required: ["customer_id", "amount"],
        additionalProperties: false,
      },
    },
  },
];

const WRITE_TOOLS = new Set([
  "create_customer", "update_customer", "delete_customer",
  "create_plan", "update_plan", "delete_plan",
  "create_subscription", "update_subscription", "delete_subscription",
  "create_invoice", "update_invoice", "create_payment",
  "onboard_pppoe_customer", "delete_all_customers",
]);

async function routerReachable(ip, port = 8728, timeoutMs = 1200) {
  const net = require("net");
  return new Promise((resolve) => {
    const socket = net.createConnection({ host: ip, port });
    const finish = (value) => { socket.destroy(); resolve(value); };
    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => finish(false));
    socket.once("error", () => finish(false));
  });
}

async function resolveCustomer(billingData, args) {
  const rows = await billingData.listCustomers();
  const key = String(args.customer_id || args.account_number || "").toLowerCase();
  return rows.find((c) => String(c.id).toLowerCase() === key ||
    String(c.account_number || "").toLowerCase() === key) || null;
}

async function resolvePlan(billingData, args) {
  const rows = await billingData.listPlans();
  const key = String(args.plan_id || args.name || "").toLowerCase();
  return rows.find((p) => String(p.id).toLowerCase() === key ||
    String(p.name || "").toLowerCase() === key) || null;
}

function redactSecrets(value) {
  if (Array.isArray(value)) {return value.map(redactSecrets);}
  if (value && typeof value === "object") {
    const copy = {};
    for (const [key, item] of Object.entries(value)) {
      copy[key] = /password|secret|token|key/i.test(key) ? "[REDACTED]" : redactSecrets(item);
    }
    return copy;
  }
  return value;
}

async function auditWrite(userId, tool, args, result) {
  try {
    await db().query(
      "INSERT INTO ai_action_logs (user_id, tool, args, result) VALUES ($1, $2, $3, $4)",
      [userId || null, tool, JSON.stringify(redactSecrets(args)), JSON.stringify(redactSecrets(result))],
    );
  } catch (error) {
    logger.warn("Could not record AI action", { error: error.message });
  }
}

const DESTRUCTIVE_TOOLS = new Set([
  "delete_customer", "delete_all_customers", "delete_plan", "delete_subscription",
]);

async function executeTool(name, args = {}, context = {}) {
  if (DESTRUCTIVE_TOOLS.has(name)) {
    return { error: "Destructive delete operations are disabled for safety." };
  }
  const billingData = require("./billingData");
  const onlineStatus = require("./onlineStatus");
  const limit = Math.min(Math.max(Number(args.limit) || 25, 1), 100);

  if (WRITE_TOOLS.has(name) && !context.allowWrites) {
    return { error: "Write operations are disabled. Enable Allow Writes in Integrations → AI Assistant." };
  }
  const write = async (fn) => {
    const result = await fn();
    await auditWrite(context.userId, name, args, result);
    return result;
  };

  switch (name) {
    case "get_dashboard_summary": {
      const stats = await billingData.getDashboardStats();
      return {
        today_revenue: stats.todayRevenue ?? stats.today_revenue ?? 0,
        month_revenue: stats.monthly_revenue ?? stats.monthRevenue ?? stats.month_revenue ?? 0,
        total_revenue: stats.total_revenue ?? 0,
        outstanding:
          stats.total_outstanding ?? stats.outstandingBalance ??
          stats.outstanding_balance ?? stats.outstanding ?? 0,
        overdue_invoices: stats.overdue_invoices ?? 0,
        active_customers: stats.active_customers ?? stats.activeCustomers ?? 0,
        active_subscriptions: stats.active_subscriptions ?? stats.activeSubscriptions ?? 0,
        total_customers: stats.total_customers ?? stats.totalCustomers ?? 0,
        active_radius_sessions: stats.active_radius_sessions ?? 0,
      };
    }
    case "list_customers": {
      const rows = await billingData.listCustomers();
      return rows.slice(0, limit).map((c) => ({
        id: c.id,
        name: c.name,
        account_number: c.account_number || null,
        phone: c.phone || null,
        status: c.status,
        outstanding: number(c.outstanding_balance ?? c.balance),
      }));
    }
    case "get_customer_details": {
      const rows = await billingData.listCustomers();
      const key = String(args.customer_id || args.account_number || "").toLowerCase();
      const found = rows.find(
        (c) => String(c.id).toLowerCase() === key ||
          String(c.account_number || "").toLowerCase() === key,
      );
      if (!found) {
        return { error: "Customer not found" };
      }
      const detail = await billingData.getCustomerDetail(found.id).catch(() => null);
      return detail || {
        id: found.id,
        name: found.name,
        account_number: found.account_number,
        phone: found.phone,
        status: found.status,
      };
    }
    case "list_plans": {
      const rows = await billingData.listPlans();
      return rows.map((p) => ({
        id: p.id,
        name: p.name,
        price: number(p.price),
        plan_type: p.plan_type || p.type,
        validity_days: p.validity_days ?? null,
        validity_hours: p.validity_hours ?? null,
        is_active: p.is_active !== false,
      }));
    }
    case "list_subscriptions": {
      const rows = await billingData.listSubscriptions();
      return rows.slice(0, limit).map((s) => ({
        id: s.id,
        customer: s.customer_name || null,
        plan: s.plan_name || null,
        status: s.status,
        pppoe_username: s.pppoe_username || null,
        hotspot_username: s.hotspot_username || null,
        end_date: s.end_date || null,
        paused: Boolean(s.paused),
      }));
    }
    case "list_invoices": {
      const rows = await billingData.listInvoices();
      const now = new Date();
      return rows
        .filter((inv) => {
          if (!args.overdue_only) {return true;}
          if (["paid", "cancelled", "void"].includes(String(inv.status).toLowerCase())) {return false;}
          return inv.due_date && new Date(inv.due_date) < now;
        })
        .slice(0, limit)
        .map((inv) => ({
          id: inv.id,
          customer: inv.customer_name || null,
          total: number(inv.total),
          paid_amount: number(inv.paid_amount),
          status: inv.status,
          due_date: inv.due_date || null,
        }));
    }
    case "list_payments": {
      const rows = await billingData.listPayments();
      return (Array.isArray(rows) ? rows : rows.rows || [])
        .slice(0, limit)
        .map((p) => ({
          id: p.id,
          customer: p.customer_name || null,
          amount: number(p.amount),
          method: p.method,
          received_at: p.received_at || p.created_at || null,
        }));
    }
    case "get_online_sessions": {
      const presence = await onlineStatus.getOnlineStatus();
      return {
        total: presence.total,
        pppoe: (presence.pppoe || []).slice(0, limit).map((s) => ({
          username: s.username,
          customer: s.customer_name,
          address: s.address,
          uptime: s.uptime,
          router: s.router_name,
        })),
        hotspot: (presence.hotspot || []).slice(0, limit).map((s) => ({
          username: s.username,
          customer: s.customer_name,
          address: s.address,
          uptime: s.uptime,
        })),
        errors: presence.errors || [],
      };
    }
    case "get_router_status": {
      const result = await db().query(
        "SELECT id, name, ip_address, is_online, last_seen FROM mikrotik_connections ORDER BY name",
      );
      return result.rows.map((r) => ({
        id: r.id,
        name: r.name,
        ip_address: r.ip_address,
        is_online: r.is_online,
        last_seen: r.last_seen,
      }));
    }
    case "ping_host": {
      const { execFile } = require("child_process");
      const conns = await db().query(
        "SELECT ip_address FROM mikrotik_connections WHERE is_online = true LIMIT 1",
      );
      const host = String(args.host || args.address || conns.rows[0]?.ip_address || "").trim();
      if (!/^[A-Za-z0-9.\-:]+$/.test(host)) {
        return { error: "Invalid host name or address" };
      }
      const count = Math.min(Math.max(Number(args.count) || 4, 1), 10);
      const isWindows = process.platform === "win32";
      const flags = isWindows
        ? ["-n", String(count), "-w", "1000", host]
        : ["-c", String(count), "-W", "1", host];
      const output = await new Promise((resolve) => {
        execFile("ping", flags, { timeout: 15000 }, (error, stdout, stderr) => {
          resolve(String(stdout || stderr || error?.message || ""));
        });
      });
      const lines = output
        .split("\n")
        .filter((line) => /reply from|bytes=|time=|transmitted|received|packet loss|rtt/i.test(line))
        .slice(0, 10);
      return {
        host,
        count,
        reachable: /reply from|bytes=.*time=/i.test(output),
        output: lines.join("\n").trim() || "No reply lines returned",
      };
    }
    case "router_ping": {
      const manager = require("./routerConnectionManager");
      const conns = await db().query(
        "SELECT id, name, ip_address FROM mikrotik_connections WHERE is_online = true ORDER BY name LIMIT 1",
      );
      const connection = args.connection_id
        ? (await db().query(
            "SELECT id, name, ip_address FROM mikrotik_connections WHERE id = $1",
            [args.connection_id],
          )).rows[0]
        : conns.rows[0];
      if (!connection) {
        return { error: "No online router available" };
      }
      const target = String(args.host || args.address || "8.8.8.8").trim();
      if (!/^[A-Za-z0-9.\-:]+$/.test(target)) {
        return { error: "Invalid ping target" };
      }
      const count = Math.min(Math.max(Number(args.count) || 3, 1), 10);
      try {
        const result = await manager.executeCommand(connection.id, "/ping", {
          address: target,
          count: String(count),
        });
        return {
          router: { id: connection.id, name: connection.name, address: connection.ip_address },
          target,
          count,
          results: result,
        };
      } catch (error) {
        return { error: error.message };
      }
    }
    case "get_router_resources": {
      const manager = require("./routerConnectionManager");
      const conns = await db().query(
        "SELECT id, name, ip_address FROM mikrotik_connections WHERE is_online = true ORDER BY name LIMIT 1",
      );
      const connection = args.connection_id
        ? (await db().query(
            "SELECT id, name, ip_address FROM mikrotik_connections WHERE id = $1",
            [args.connection_id],
          )).rows[0]
        : conns.rows[0];
      if (!connection) {
        return { error: "No online router available" };
      }
      try {
        const rows = await manager.print(
          connection.id,
          "/system/resource",
          "uptime,version,free-memory,total-memory,cpu-load,board-name,platform",
        );
        return {
          router: { id: connection.id, name: connection.name, address: connection.ip_address },
          resource: rows[0] || {},
        };
      } catch (error) {
        return { error: error.message };
      }
    }
    case "get_hotspot_sessions": {
      const result = await db().query(
        `SELECT id, status, client_ip, amount, expires_at, paid_at
           FROM captive_hotspot_sessions ORDER BY updated_at DESC LIMIT $1`,
        [limit],
      );
      return result.rows.map((s) => ({
        id: s.id,
        status: s.status,
        client_ip: s.client_ip,
        amount: number(s.amount),
        expires_at: s.expires_at,
        paid_at: s.paid_at,
      }));
    }
    case "create_customer":
      return write(async () => {
        const created = await billingData.createCustomer({
          name: args.name,
          email: args.email || "",
          phone: args.phone || "",
          address: args.address || "",
          city: args.city || "",
          status: args.status || "active",
        });
        return { created: true, id: created?.id, name: created?.name, account_number: created?.account_number };
      });
    case "update_customer":
      return write(async () => {
        const found = await resolveCustomer(billingData, args);
        if (!found) {return { error: "Customer not found" };}
        const data = {};
        for (const key of ["name", "email", "phone", "address", "city", "status"]) {
          if (args[key] !== undefined) {data[key] = args[key];}
        }
        const updated = await billingData.updateCustomer(found.id, data);
        return { updated: true, id: found.id, name: updated?.name };
      });
    case "delete_customer":
      return write(async () => {
        const found = await resolveCustomer(billingData, args);
        if (!found) {return { error: "Customer not found" };}
        await billingData.deleteCustomer(found.id);
        return { deleted: true, id: found.id, name: found.name };
      });
    case "create_plan":
      return write(async () => {
        const created = await billingData.createPlan({
          name: args.name,
          price: number(args.price),
          plan_type: args.plan_type || "hotspot",
          validity_days: args.validity_days,
          validity_hours: args.validity_hours,
          description: args.description || "",
        });
        return { created: true, id: created?.id, name: created?.name };
      });
    case "update_plan":
      return write(async () => {
        const found = await resolvePlan(billingData, args);
        if (!found) {return { error: "Plan not found" };}
        const data = {};
        if (args.price !== undefined) {data.price = number(args.price);}
        if (args.name !== undefined) {data.name = args.name;}
        if (args.is_active !== undefined) {data.is_active = args.is_active;}
        if (args.validity_days !== undefined) {data.validity_days = args.validity_days;}
        const updated = await billingData.updatePlan(found.id, data);
        return { updated: true, id: found.id, name: updated?.name };
      });
    case "delete_plan":
      return write(async () => {
        const found = await resolvePlan(billingData, args);
        if (!found) {return { error: "Plan not found" };}
        await billingData.deletePlan(found.id);
        return { deleted: true, id: found.id, name: found.name };
      });
    case "create_subscription":
      return write(async () => {
        const created = await billingData.createSubscription({
          customer_id: args.customer_id,
          plan_id: args.plan_id,
          pppoe_username: args.pppoe_username || "",
          pppoe_password: args.pppoe_password || "",
          status: args.status || "active",
        });
        return { created: true, id: created?.id, status: created?.status };
      });
    case "update_subscription":
      return write(async () => {
        const data = {};
        for (const key of ["status", "start_date", "end_date", "pppoe_username", "pppoe_password"]) {
          if (args[key] !== undefined) {data[key] = args[key];}
        }
        const updated = await billingData.updateSubscription(args.subscription_id, data);
        return { updated: true, id: args.subscription_id, status: updated?.status };
      });
    case "delete_subscription":
      return write(async () => {
        await billingData.deleteSubscription(args.subscription_id);
        return { deleted: true, id: args.subscription_id };
      });
    case "create_invoice":
      return write(async () => {
        const created = await billingData.createInvoice({
          customer_id: args.customer_id,
          total: number(args.total),
          due_date: args.due_date || null,
          description: args.description || "",
        });
        return { created: true, id: created?.id, total: created?.total };
      });
    case "update_invoice":
      return write(async () => {
        const data = {};
        for (const key of ["status", "total", "paid_amount", "due_date"]) {
          if (args[key] !== undefined) {data[key] = args[key];}
        }
        const updated = await billingData.updateInvoice(args.invoice_id, data);
        return { updated: true, id: args.invoice_id, status: updated?.status };
      });
    case "create_payment":
      return write(async () => {
        const created = await billingData.createPayment({
          customer_id: args.customer_id,
          amount: number(args.amount),
          method: args.method || "manual",
          reference: args.reference || "",
        });
        return { created: true, id: created?.id, amount: created?.amount };
      });
    case "onboard_pppoe_customer":
      return write(async () => {
        const crypto = require("crypto");
        const conns = await db().query(
          "SELECT id, name, ip_address FROM mikrotik_connections WHERE is_online = true ORDER BY name LIMIT 1",
        );
        if (!conns.rows.length) {return { error: "No online router available" };}
        const router = conns.rows[0];
        const plans = await billingData.listPlans();
        const activePlans = plans.filter((plan) => plan.is_active !== false);
        const requested = String(args.plan || "").toLowerCase();
        const chosen = requested
          ? activePlans.find((plan) => String(plan.id) === String(args.plan) ||
              String(plan.name || "").toLowerCase() === requested)
          : activePlans.slice().sort((a, b) => number(a.price) - number(b.price))[0];
        if (!chosen) {return { error: "No active plan available" };}
        const customer = await billingData.createCustomer({
          name: args.name,
          phone: args.phone || "",
          email: args.email || "",
          status: "active",
        });
        const subscriptions = await billingData.listSubscriptions();
        const usedNames = new Set(
          subscriptions.map((sub) => String(sub.pppoe_username || "").toLowerCase()),
        );
        const base = String(args.name || "user").toLowerCase().replace(/[^a-z0-9]/g, "").slice(0, 10) || "user";
        let username = String(args.pppoe_username || "").trim() || `${base}${crypto.randomInt(100, 999)}`;
        while (usedNames.has(username.toLowerCase())) {
          username = `${base}${crypto.randomInt(100, 999)}`;
        }
        const password = String(args.pppoe_password || "").trim() || crypto.randomBytes(8).toString("hex");
        const subscription = await billingData.createSubscription({
          customer_id: customer.id,
          plan_id: chosen.id,
          mikrotik_connection_id: router.id,
          router_id: router.id,
          pppoe_username: username,
          pppoe_password: password,
          status: "active",
          auto_provision: true,
        });
        let provisioning;
        try {
          const provisioningService = require("./mikrotikProvisioning");
          const full = await billingData.getSubscriptionById(subscription.id);
          provisioning = await provisioningService.upsertSubscriptionSecret(full);
        } catch (error) {
          provisioning = { success: false, status: "error", message: error.message };
        }
        return {
          created: true,
          customer: {
            id: customer.id,
            name: customer.name,
            account_number: customer.account_number,
          },
          plan: { id: chosen.id, name: chosen.name, price: chosen.price },
          pppoe: { username, password, router: router.name },
          subscription: {
            id: subscription.id,
            status: subscription.status,
            end_date: subscription.end_date,
          },
          provisioning,
        };
      });
    case "delete_all_customers":
      return write(async () => {
        if (args.confirm !== true) {
          return { error: "Confirmation required. Set confirm=true when the user explicitly asked to delete all clients." };
        }
        const manager = require("./routerConnectionManager");
        const connections = await db().query(
          "SELECT id, name, ip_address FROM mikrotik_connections WHERE is_online = true",
        );
        const reachability = new Map();
        await Promise.all(connections.rows.map(async (connection) => {
          reachability.set(
            connection.id,
            await routerReachable(connection.ip_address).catch(() => false),
          );
        }));
        const defaultRouter = connections.rows[0]?.id || null;
        const subscriptions = await billingData.listSubscriptions();
        let routerSecretsRemoved = 0;
        let routerSecretsSkipped = 0;
        for (const sub of subscriptions) {
          const username = String(sub.pppoe_username || "").trim();
          if (!username) {continue;}
          const routerId = sub.mikrotik_connection_id || defaultRouter;
          if (!routerId) {continue;}
          if (!reachability.get(routerId)) {
            routerSecretsSkipped += 1;
            continue;
          }
          try {
            const secrets = await manager.print(routerId, "/ppp/secret", ".id,name");
            const match = secrets.find((secret) => secret.name === username);
            if (match) {
              await manager.executeCommand(routerId, "/ppp/secret/remove", {
                numbers: match[".id"] || match.name,
              });
              routerSecretsRemoved += 1;
            }
          } catch (error) {
            logger.warn("Could not remove PPPoE secret during bulk delete", {
              username, routerId, error: error.message,
            });
          }
        }
        for (const sub of subscriptions) {
          await billingData.deleteSubscription(sub.id).catch(() => {});
        }
        const customers = await billingData.listCustomers();
        for (const customer of customers) {
          await billingData.deleteCustomer(customer.id).catch(() => {});
        }
        const remaining = await db().query("SELECT COUNT(*)::int AS n FROM customers");
        return {
          deleted: true,
          subscriptions_deleted: subscriptions.length,
          customers_deleted: customers.length,
          router_secrets_removed: routerSecretsRemoved,
          router_secrets_skipped: routerSecretsSkipped,
          remaining_customers: remaining.rows[0]?.n ?? 0,
          reason: args.reason || null,
        };
      });
    default:
      return { error: `Unknown tool: ${name}` };
  }
}

async function listModels({ provider, base_url, api_key, timeout_ms } = {}) {
  const cfg = await config();
  const resolvedProvider = String(provider || cfg.provider || "openai").toLowerCase();
  const base = String(
    base_url || cfg.baseUrl ||
      DEFAULT_BASE_URLS[resolvedProvider] || DEFAULT_BASE_URLS.openai,
  ).replace(/\/+$/, "");
  const key = String(api_key || cfg.apiKey || "");
  const timeout = Math.max(5000, Number(timeout_ms) || cfg.timeoutMs);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeout);
  timer.unref?.();
  const headers = {};
  if (key) {
    headers.Authorization = `Bearer ${key}`;
  }
  try {
    const response = await fetch(`${base}/models`, { headers, signal: controller.signal });
    const body = await response.text();
    if (!response.ok) {
      throw new Error(`Provider returned ${response.status}: ${body.slice(0, 300)}`);
    }
    const parsed = JSON.parse(body);
    const rows = parsed?.data || parsed?.models || [];
    const models = rows
      .map((item) => (typeof item === "string" ? item : item?.id || item?.name))
      .filter(Boolean)
      .sort((a, b) => String(a).localeCompare(String(b)));
    return { models, provider: resolvedProvider };
  } finally {
    clearTimeout(timer);
  }
}

function sanitizeHistory(history) {
  if (!Array.isArray(history)) {return [];}
  return history
    .filter((m) => m && ["user", "assistant"].includes(m.role) && typeof m.content === "string")
    .slice(-MAX_HISTORY)
    .map((m) => ({ role: m.role, content: m.content.slice(0, MAX_MESSAGE_CHARS) }));
}

function systemPrompt(allowWrites) {
  const base = `You are the operations assistant for the Giraffe Hotspot billing system.
Use the provided tools to fetch live data before answering. Never guess numbers, dates, customer names or statuses.
If a tool is unavailable or returns an error, say so clearly.
Answer concisely with the exact figures you retrieved. Group related figures in short bullet lists.
For reachability questions use ping_host (from the billing server) or router_ping (from the router itself) instead of saying you cannot ping.
Be proactive: when asked to create/onboard a client, use onboard_pppoe_customer with sensible defaults instead of asking a long list of questions. Generate a username and password, pick the cheapest active plan when no plan is named, and use the first online router. Only ask for information that is truly missing and cannot be defaulted.
Do not refuse explicit destructive requests when write access is enabled. If the user clearly asks to delete all clients, call delete_all_customers with confirm=true and report exactly how many customers and subscriptions were removed.`;
  return allowWrites
    ? `${base}
Full CRUD access is enabled. You may create, update and delete customers, plans, subscriptions, invoices and payments when the user asks. Always report exactly what you changed, including ids and names. For deletes, name the record you removed. Do not take actions the user did not ask for.`
    : `${base}
You are read-only: never claim you changed, sent, suspended or deleted anything. If the user asks for an action, explain how to enable it in Integrations → AI Assistant.`;
}

async function chat({ message, history = [], userId = null, stream = false, onToken = null }) {
  if (!(await isConfigured())) {
    const error = new Error("AI is not configured. Add your provider credentials under Integrations → AI Assistant.");
    error.code = "AI_NOT_CONFIGURED";
    throw error;
  }
  const text = String(message || "").trim().slice(0, MAX_MESSAGE_CHARS);
  if (!text) {
    const error = new Error("Message is required.");
    error.code = "AI_INVALID_MESSAGE";
    throw error;
  }

  const cfg = await config();
  const messages = [
    { role: "system", content: systemPrompt(cfg.allowWrites) },
    ...sanitizeHistory(history),
    { role: "user", content: text },
  ];

  const toolsUsed = [];
  const started = Date.now();
  for (let round = 0; round < MAX_TOOL_ROUNDS; round += 1) {
    const safeTools = TOOL_DEFINITIONS.filter((t) => !DESTRUCTIVE_TOOLS.has(t?.function?.name));
    const reply = await callModel(messages, safeTools, { stream, onToken });
    const toolCalls = Array.isArray(reply.tool_calls) ? reply.tool_calls : [];
    if (!toolCalls.length) {
      const answer = String(reply.content || "").trim();
      logger.info("AI assistant reply", {
        userId,
        toolsUsed,
        durationMs: Date.now() - started,
      });
      return { answer: answer || "I couldn't produce an answer from the available data.", tools_used: toolsUsed };
    }

    messages.push({
      role: "assistant",
      content: reply.content || "",
      tool_calls: toolCalls,
    });
    for (const call of toolCalls) {
      const name = call.function?.name;
      let args = {};
      try { args = JSON.parse(call.function?.arguments || "{}"); }
      catch { args = {}; }
      let result;
      try {
        result = await executeTool(name, args, {
          allowWrites: cfg.allowWrites,
          userId,
        });
      } catch (error) {
        result = { error: error.message };
      }
      toolsUsed.push(name);
      messages.push({
        role: "tool",
        tool_call_id: call.id,
        content: JSON.stringify(result).slice(0, 12000),
      });
    }
  }

  return {
    answer: "I reached the tool-call limit before I could answer. Please ask a narrower question.",
    tools_used: toolsUsed,
  };
}

module.exports = { chat, isConfigured, config, listModels, TOOL_DEFINITIONS };
