// Сервер бота-редактора (Cloudflare Worker).
// Пускает одного владельца по Telegram ID и передаёт запросы редактора
// в один репозиторий GitHub. Все ключи лежат в секретах Worker, не здесь.

const enc = new TextEncoder();
const SESSION_TTL = 30 * 24 * 3600;
const CODE_TTL = 5 * 60;
const INIT_DATA_TTL = 24 * 3600;

// Только то, чем пользуется редактор
const ALLOWED = [
  ["GET", /^$/],
  ["GET", /^\/git\/(ref\/heads|trees|commits)\/[\w.\-]+$/],
  ["GET", /^\/contents\/[\w.\-\/]+$/],
  ["POST", /^\/git\/(blobs|trees|commits)$/],
  ["PATCH", /^\/git\/refs\/heads\/[\w.\-]+$/],
];

const now = () => Math.floor(Date.now() / 1000);

async function hmac(key, data) {
  const raw = typeof key === "string" ? enc.encode(key) : key;
  const k = await crypto.subtle.importKey("raw", raw, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", k, enc.encode(data)));
}

const hex = (bytes) => Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");

function safeEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function signToken(env, kind, ttl) {
  const body = `${kind}.${now() + ttl}.${hex(crypto.getRandomValues(new Uint8Array(8)))}`;
  return `${body}.${hex(await hmac(env.SESSION_SECRET, body))}`;
}

async function checkToken(env, kind, token) {
  const parts = String(token || "").split(".");
  if (parts.length !== 4 || parts[0] !== kind) return false;
  const expected = hex(await hmac(env.SESSION_SECRET, parts.slice(0, 3).join(".")));
  return safeEqual(parts[3], expected) && Number(parts[1]) > now();
}

// Проверка подписи Telegram Mini App
async function checkInitData(env, initData) {
  const params = new URLSearchParams(String(initData || ""));
  const hash = params.get("hash") || "";
  params.delete("hash");
  const check = [...params].map(([k, v]) => `${k}=${v}`).sort().join("\n");
  const secret = await hmac("WebAppData", env.BOT_TOKEN);
  if (!safeEqual(hash, hex(await hmac(secret, check)))) return false;
  if (!(Number(params.get("auth_date")) > now() - INIT_DATA_TTL)) return false;
  try {
    return String(JSON.parse(params.get("user") || "{}").id) === String(env.OWNER_ID);
  } catch {
    return false;
  }
}

function corsHeaders(env) {
  const old = env.OLD_ORIGIN && env.requestOrigin === env.OLD_ORIGIN;
  return {
    "Access-Control-Allow-Origin": old ? env.OLD_ORIGIN : new URL(env.SITE_URL).origin,
    "Access-Control-Allow-Methods": "GET, POST, PATCH",
    "Access-Control-Allow-Headers":
      "Authorization, Content-Type, Accept, X-GitHub-Api-Version",
    "Access-Control-Max-Age": "86400",
    "Cache-Control": "no-store",
    Vary: "Origin",
  };
}

const json = (env, data, status = 200) =>
  new Response(JSON.stringify(data), {
    status,
    headers: { ...corsHeaders(env), "Content-Type": "application/json; charset=utf-8" },
  });

async function handleAuth(request, env) {
  const body = await request.json().catch(() => ({}));
  const allowed = body.code
    ? await checkToken(env, "code", body.code)
    : await checkInitData(env, body.initData);
  if (!allowed) {
    return json(env, { message: "Не удалось войти. Откройте редактор заново через бота." }, 403);
  }
  const [owner, repo] = env.REPO.split("/");
  return json(env, {
    owner,
    repo,
    branch: env.BRANCH || "main",
    token: await signToken(env, "session", SESSION_TTL),
  });
}

/* Копия сайта в хранилище Cloudflare: её показывает site/public/_worker.js */
const SITE_PATH = /^(?:index\.html|favicon\.ico|(?:posts|assets|studio)\/.+)$/;

const github = (env, path, accept) =>
  fetch(`${env.GITHUB_API || "https://api.github.com"}/repos/${env.REPO}${path}`, {
    headers: {
      Authorization: `Bearer ${env.GITHUB_TOKEN}`,
      Accept: accept || "application/vnd.github+json",
      "User-Agent": "notes-editor",
      "X-GitHub-Api-Version": "2022-11-28",
    },
  });

async function refreshSite(env) {
  const res = await github(env, `/git/trees/${env.BRANCH || "main"}?recursive=1`);
  if (!res.ok) throw new Error(`GitHub: ${res.status}`);
  const tree = await res.json();
  if (tree.truncated) throw new Error("GitHub: неполный список файлов");
  const files = {};
  for (const item of tree.tree) {
    if (item.type === "blob" && SITE_PATH.test(item.path)) files[item.path] = item.sha;
  }
  // Пустой список означал бы сбой, а не пустой сайт
  if (!files["index.html"]) throw new Error("GitHub: нет index.html");
  const next = JSON.stringify(files);
  if (next !== (await env.SITE_FILES.get("manifest"))) {
    await env.SITE_FILES.put("manifest", next);
  }
}

// Отдаёт только файлы сайта: остальное в закрытом репозитории посторонним не видно
async function handleBlob(env, sha, ctx) {
  const files = (await env.SITE_FILES.get("manifest", "json")) || {};
  if (!Object.values(files).includes(sha)) return new Response("not found", { status: 404 });
  const saved = await env.SITE_FILES.get("b/" + sha, "arrayBuffer");
  if (saved) return new Response(saved);
  const res = await github(env, `/git/blobs/${sha}`, "application/vnd.github.raw+json");
  if (!res.ok) return new Response("upstream error", { status: 502 });
  const data = await res.arrayBuffer();
  ctx.waitUntil(env.SITE_FILES.put("b/" + sha, data));
  return new Response(data);
}

// GitHub сообщает о каждой публикации, в том числе с Мака
async function handlePush(request, env, ctx) {
  const body = await request.text();
  const given = request.headers.get("X-Hub-Signature-256") || "";
  if (
    !env.GITHUB_HOOK_SECRET ||
    !safeEqual(given, "sha256=" + hex(await hmac(env.GITHUB_HOOK_SECRET, body)))
  ) {
    return new Response("forbidden", { status: 403 });
  }
  ctx.waitUntil(refreshSite(env));
  return new Response("ok");
}

async function handleGitHub(request, env, url, ctx) {
  const token = (request.headers.get("Authorization") || "").replace(/^Bearer /, "");
  if (!(await checkToken(env, "session", token))) {
    return json(env, { message: "Вход истёк. Откройте редактор через бота ещё раз." }, 401);
  }
  const path = url.pathname.slice("/gh".length);
  const ok = ALLOWED.some(([method, re]) => method === request.method && re.test(path));
  if (!ok) return json(env, { message: "Действие не разрешено." }, 403);

  const upstream = await fetch(
    `${env.GITHUB_API || "https://api.github.com"}/repos/${env.REPO}${path}${url.search}`,
    {
      method: request.method,
      headers: {
        Authorization: `Bearer ${env.GITHUB_TOKEN}`,
        Accept: request.headers.get("Accept") || "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "notes-editor",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      body: request.method === "GET" ? undefined : await request.arrayBuffer(),
    }
  );
  if (upstream.status === 401) {
    return json(env, { message: "Токен GitHub истёк, его нужно обновить." }, 502);
  }
  if (request.method === "PATCH" && upstream.ok) ctx.waitUntil(refreshSite(env));
  return new Response(upstream.body, {
    status: upstream.status,
    headers: {
      ...corsHeaders(env),
      "Content-Type": upstream.headers.get("Content-Type") || "application/json",
    },
  });
}

async function handleWebhook(request, env) {
  const given = request.headers.get("X-Telegram-Bot-Api-Secret-Token") || "";
  if (!safeEqual(given, hex(await hmac(env.SESSION_SECRET, "webhook")))) {
    return new Response("forbidden", { status: 403 });
  }
  const update = await request.json().catch(() => ({}));
  const msg = update.message;
  if (!msg || !msg.from || msg.chat.type !== "private") return new Response("ok");

  const site = env.SITE_URL.replace(/\/+$/, "");
  const telegram = (method, data) =>
    fetch(`${env.TELEGRAM_API || "https://api.telegram.org"}/bot${env.BOT_TOKEN}/${method}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(data),
    });
  let reply;
  if (String(msg.from.id) === String(env.OWNER_ID)) {
    const code = await signToken(env, "code", CODE_TTL);
    // Кнопка меню всегда ведёт на текущий адрес сайта
    await telegram("setChatMenuButton", {
      chat_id: msg.chat.id,
      menu_button: { type: "web_app", text: "Редактор", web_app: { url: `${site}/studio/` } },
    });
    reply = {
      text: "Здесь можно писать и править статьи.\n\nКнопка для браузера действует 5 минут. Чтобы получить новую, отправьте любое сообщение.",
      reply_markup: {
        inline_keyboard: [
          [{ text: "Открыть редактор", web_app: { url: `${site}/studio/` } }],
          [{ text: "Войти в браузере", url: `${site}/studio/#tglogin=${code}` }],
          [{ text: "Все статьи", url: `${site}/` }],
        ],
      },
    };
  } else {
    reply = {
      text: "Это личный бот автора. Статьи можно читать на сайте.",
      reply_markup: { inline_keyboard: [[{ text: "Читать", url: `${site}/` }]] },
    };
  }
  await telegram("sendMessage", { chat_id: msg.chat.id, ...reply });
  return new Response("ok");
}

export default {
  async scheduled(event, env, ctx) {
    ctx.waitUntil(refreshSite(env));
  },
  async fetch(request, baseEnv, ctx) {
    const env = { ...baseEnv, requestOrigin: request.headers.get("Origin") };
    const url = new URL(request.url);
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(env) });
    }
    try {
      if (url.pathname === "/webhook" && request.method === "POST") {
        return await handleWebhook(request, env);
      }
      if (url.pathname === "/push" && request.method === "POST") {
        return await handlePush(request, env, ctx);
      }
      const blob = /^\/blob\/([0-9a-f]{40})$/.exec(url.pathname);
      if (blob && request.method === "GET") return await handleBlob(env, blob[1], ctx);
      if (url.pathname === "/auth" && request.method === "POST") {
        return await handleAuth(request, env);
      }
      if (url.pathname === "/gh" || url.pathname.startsWith("/gh/")) {
        return await handleGitHub(request, env, url, ctx);
      }
    } catch {
      return json(env, { message: "Ошибка сервера, попробуйте ещё раз." }, 500);
    }
    return json(env, { message: "Не найдено." }, 404);
  },
};
