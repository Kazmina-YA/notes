// Публичный адрес блога (Cloudflare Pages).
// Страницы и фото лежат в хранилище Cloudflare (KV): "manifest" связывает
// путь с номером версии файла, "b/<версия>" хранит сам файл. Обновляет их
// сервер бота (bot/worker.js), поэтому репозиторий на GitHub может быть закрытым.

const TYPES = {
  html: "text/html; charset=utf-8", js: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8", jpg: "image/jpeg", jpeg: "image/jpeg",
  png: "image/png", webp: "image/webp", gif: "image/gif", svg: "image/svg+xml",
  mp4: "video/mp4", webm: "video/webm", ico: "image/x-icon",
};
const MANIFEST_TTL = 15000;
let manifest = null;
let manifestAt = 0;

async function getManifest(env) {
  if (!manifest || Date.now() - manifestAt > MANIFEST_TTL) {
    manifest = (await env.SITE_FILES.get("manifest", "json")) || {};
    manifestAt = Date.now();
  }
  return manifest;
}

async function getFile(env, sha) {
  const saved = await env.SITE_FILES.get("b/" + sha, "arrayBuffer");
  if (saved) return saved;
  // Файл новый: сервер бота возьмёт его с GitHub и сохранит
  const res = await env.EDITOR.fetch("https://editor/blob/" + sha);
  return res.ok ? res.arrayBuffer() : null;
}

function page(status, text) {
  return new Response(
    '<!doctype html><html lang="ru"><meta charset="utf-8">' +
      '<meta name="viewport" content="width=device-width"><title>' + text + "</title><p>" +
      text + '. <a href="/">Все статьи</a></p></html>',
    { status, headers: { "Content-Type": TYPES.html, "Cache-Control": "no-store" } }
  );
}

// Видео в Safari работает, только если отдавать его частями
function parseRange(value, size) {
  const m = /^bytes=(\d*)-(\d*)$/.exec(value || "");
  if (!m || (!m[1] && !m[2])) return null;
  const start = m[1] ? Number(m[1]) : Math.max(0, size - Number(m[2]));
  const end = m[1] && m[2] ? Math.min(Number(m[2]), size - 1) : size - 1;
  return start > end || start >= size ? "bad" : { start, end };
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405 });
    }
    try {
      const files = await getManifest(env);
      let path;
      try {
        path = decodeURIComponent(url.pathname).slice(1);
      } catch {
        return page(404, "Такой страницы нет");
      }
      if (path && !path.endsWith("/") && Object.hasOwn(files, path + "/index.html")) {
        url.pathname += "/";
        return Response.redirect(url.toString(), 301);
      }
      if (!path || path.endsWith("/")) path += "index.html";
      if (!Object.hasOwn(files, path)) return page(404, "Такой страницы нет");

      const sha = files[path];
      const ext = path.split(".").pop().toLowerCase();
      const isMedia = !["html", "js", "css"].includes(ext);
      const headers = new Headers({
        "Content-Type": TYPES[ext] || "application/octet-stream",
        ETag: `"${sha}"`,
        // Текст всегда свежий, фото и видео браузер помнит сутки
        "Cache-Control": isMedia ? "public, max-age=86400" : "no-cache",
        "Accept-Ranges": "bytes",
        "X-Content-Type-Options": "nosniff",
      });
      if ((request.headers.get("If-None-Match") || "").includes(sha)) {
        return new Response(null, { status: 304, headers });
      }
      const data = await getFile(env, sha);
      if (!data) return page(503, "Страница временно недоступна, обновите её через минуту");

      const head = request.method === "HEAD";
      const ifRange = request.headers.get("If-Range");
      const range =
        !ifRange || ifRange.includes(sha)
          ? parseRange(request.headers.get("Range"), data.byteLength)
          : null;
      if (range === "bad") {
        headers.set("Content-Range", `bytes */${data.byteLength}`);
        return new Response(null, { status: 416, headers });
      }
      if (range) {
        const part = data.slice(range.start, range.end + 1);
        headers.set("Content-Range", `bytes ${range.start}-${range.end}/${data.byteLength}`);
        headers.set("Content-Length", String(part.byteLength));
        return new Response(head ? null : part, { status: 206, headers });
      }
      headers.set("Content-Length", String(data.byteLength));
      return new Response(head ? null : data, { headers });
    } catch {
      return page(503, "Страница временно недоступна, обновите её через минуту");
    }
  },
};
