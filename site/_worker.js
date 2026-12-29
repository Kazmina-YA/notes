// Публичный адрес блога (Cloudflare Pages).
// Отдаёт страницы, которые GitHub Pages собирает из этого репозитория,
// чтобы в ссылках не было имени аккаунта GitHub.

const ORIGIN = "https://kazmina-ya.github.io/notes";
// Только сам сайт: служебные файлы репозитория наружу не отдаём
const PUBLIC = /^\/(?:$|index\.html$|favicon\.ico$|(?:posts|assets|studio)\/)/;
const PASS_REQUEST = ["Accept", "If-None-Match", "If-Modified-Since", "Range", "If-Range"];
const PASS_RESPONSE = [
  "Content-Type", "Content-Length", "Content-Range", "Accept-Ranges",
  "ETag", "Last-Modified", "Cache-Control",
];

const notFound = () =>
  new Response(
    '<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width">' +
      "<title>Не найдено</title><p>Такой страницы нет. <a href=\"/\">Все статьи</a></p></html>",
    { status: 404, headers: { "Content-Type": "text/html; charset=utf-8" } }
  );

export default {
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method !== "GET" && request.method !== "HEAD") {
      return new Response("Method not allowed", { status: 405 });
    }
    if (/^\/(posts\/[a-z0-9-]+|studio)$/.test(url.pathname)) {
      url.pathname += "/";
      return Response.redirect(url.toString(), 301);
    }
    if (!PUBLIC.test(url.pathname)) return notFound();

    const headers = new Headers();
    for (const name of PASS_REQUEST) {
      const value = request.headers.get(name);
      if (value) headers.set(name, value);
    }
    const res = await fetch(ORIGIN + url.pathname + url.search, {
      method: request.method,
      headers,
      redirect: "manual",
    });
    // Перенаправление GitHub раскрыло бы его адрес
    if (res.status === 404 || (res.status >= 300 && res.status < 400 && res.status !== 304)) {
      return notFound();
    }
    const out = new Headers({ "X-Content-Type-Options": "nosniff" });
    for (const name of PASS_RESPONSE) {
      const value = res.headers.get(name);
      if (value) out.set(name, value);
    }
    // После распаковки ответа длина может не совпадать
    if (res.headers.get("Content-Encoding")) out.delete("Content-Length");
    return new Response(res.body, { status: res.status, headers: out });
  },
};
