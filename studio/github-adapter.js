(function (root) {
  "use strict";

  var AUTH_KEY = "tl-gh-auth";
  var SLUG_RE = /^[a-z0-9-]+$/;
  var ALLOWED_INLINE = {
    STRONG: true,
    B: true,
    EM: true,
    I: true,
    CODE: true,
    BR: true,
    A: true,
  };
  var MIME_TO_EXT = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/svg+xml": ".svg",
  };
  var RASTER_EXTS = { ".jpg": true, ".jpeg": true, ".png": true, ".webp": true };
  var MONTHS_RU = [
    "января",
    "февраля",
    "марта",
    "апреля",
    "мая",
    "июня",
    "июля",
    "августа",
    "сентября",
    "октября",
    "ноября",
    "декабря",
  ];
  var RESERVED_SEGMENTS = {
    studio: true,
    posts: true,
    assets: true,
    template: true,
    "index.html": true,
  };

  var stagedUploads = Object.create(null);

  function escapeHtml(text) {
    return String(text || "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;");
  }

  function escapeAttr(text) {
    return escapeHtml(text).replace(/"/g, "&quot;");
  }

  function isSafeUrl(url) {
    var u = String(url || "").trim().toLowerCase();
    return (
      u.indexOf("http://") === 0 ||
      u.indexOf("https://") === 0 ||
      u.indexOf("mailto:") === 0
    );
  }

  function formatDateRu(dateIso) {
    var m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(dateIso || "").trim());
    var dt;
    if (m) {
      dt = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
    } else {
      dt = new Date();
    }
    return dt.getDate() + " " + MONTHS_RU[dt.getMonth()] + " " + dt.getFullYear();
  }

  function normalizeDateIso(value) {
    var s = String(value || "").trim();
    if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
      return s;
    }
    var d = new Date();
    return (
      d.getFullYear() +
      "-" +
      String(d.getMonth() + 1).padStart(2, "0") +
      "-" +
      String(d.getDate()).padStart(2, "0")
    );
  }

  function stripHtmlTags(raw) {
    return String(raw || "")
      .replace(/<br\s*\/?>/gi, " ")
      .replace(/<[^>]+>/g, "")
      .replace(/&amp;/g, "&")
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&#39;/g, "'")
      .replace(/\s+/g, " ")
      .trim();
  }

  function sanitizeNode(node) {
    if (node.nodeType === 3) {
      return escapeHtml(node.nodeValue || "");
    }
    if (node.nodeType !== 1) {
      return "";
    }
    var tag = node.tagName.toUpperCase();
    if (tag === "SCRIPT" || tag === "STYLE") {
      return "";
    }
    var inner = "";
    for (var i = 0; i < node.childNodes.length; i++) {
      inner += sanitizeNode(node.childNodes[i]);
    }
    if (!ALLOWED_INLINE[tag]) {
      return inner;
    }
    if (tag === "BR") {
      return "<br />";
    }
    if (tag === "A") {
      var href = node.getAttribute("href") || "";
      if (!isSafeUrl(href)) {
        return inner;
      }
      return (
        '<a href="' +
        escapeAttr(href.trim()) +
        '" target="_blank" rel="noopener">' +
        inner +
        "</a>"
      );
    }
    var low = tag.toLowerCase();
    return "<" + low + ">" + inner + "</" + low + ">";
  }

  function sanitizeInlineHtml(raw) {
    var str = String(raw || "");
    if (!str) return "";
    if (typeof DOMParser !== "undefined") {
      var doc = new DOMParser().parseFromString("<div>" + str + "</div>", "text/html");
      var container = doc.body.firstChild;
      if (!container) return "";
      var out = "";
      for (var i = 0; i < container.childNodes.length; i++) {
        out += sanitizeNode(container.childNodes[i]);
      }
      return out.trim();
    }
    // Резерв для среды без DOM (например, модульные тесты в Node)
    var cleaned = str
      .replace(/<script[\s\S]*?<\/script>/gi, "")
      .replace(/<style[\s\S]*?<\/style>/gi, "")
      .replace(/\s+on[a-z]+\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+)/gi, "");
    return cleaned
      .replace(/<\/?([a-z0-9]+)(\s[^>]*)?>/gi, function (match, tagName, attrs) {
        var up = String(tagName).toUpperCase();
        if (!ALLOWED_INLINE[up]) return "";
        if (match.indexOf("</") === 0) {
          return up === "BR" ? "" : "</" + up.toLowerCase() + ">";
        }
        if (up === "BR") return "<br />";
        if (up === "A") {
          var hm = /href\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i.exec(attrs || "");
          var href = hm ? hm[1] || hm[2] || hm[3] || "" : "";
          if (!isSafeUrl(href)) return "";
          return (
            '<a href="' +
            escapeAttr(href.trim()) +
            '" target="_blank" rel="noopener">'
          );
        }
        return "<" + up.toLowerCase() + ">";
      })
      .trim();
  }

  function computeExcerpt(blocks, maxLen) {
    var limit = maxLen || 160;
    for (var i = 0; i < (blocks || []).length; i++) {
      var blk = blocks[i];
      if (!blk) continue;
      var raw = "";
      if (blk.type === "p" || blk.type === "blockquote" || blk.type === "aside") {
        raw = blk.html || blk.text || "";
      } else if (blk.type === "ul" && Array.isArray(blk.items) && blk.items.length) {
        raw = blk.items.slice(0, 3).join(" ");
      } else {
        continue;
      }
      var text = stripHtmlTags(raw);
      if (text) {
        if (text.length <= limit) return text;
        var cut = text.slice(0, limit - 1);
        var lastSpace = cut.lastIndexOf(" ");
        if (lastSpace > 40) cut = cut.slice(0, lastSpace);
        return cut.replace(/[.,;:—–-]+$/, "") + "…";
      }
    }
    return "";
  }

  function getPagesBaseUrl(owner, repo) {
    var lowOwner = String(owner || "").toLowerCase();
    var lowRepo = String(repo || "").toLowerCase();
    if (!lowOwner || !lowRepo) return "";
    if (typeof window !== "undefined" && window.TL_SITE) return window.TL_SITE;
    if (lowRepo === lowOwner + ".github.io") {
      return "https://" + lowOwner + ".github.io";
    }
    return "https://" + lowOwner + ".github.io/" + repo;
  }

  function detectRepoFromLocation(hostname, pathname) {
    var host = String(hostname || "").toLowerCase();
    var path = String(pathname || "");
    var owner = "";
    var repo = "";
    if (host.endsWith(".github.io")) {
      owner = host.slice(0, -".github.io".length);
      var segments = path.split("/").filter(Boolean);
      var first = segments[0] || "";
      if (first && !RESERVED_SEGMENTS[first.toLowerCase()]) {
        repo = first;
      } else {
        repo = owner + ".github.io";
      }
    }
    return {
      owner: owner,
      repo: repo,
      branch: "main",
      pagesBaseUrl: getPagesBaseUrl(owner, repo),
    };
  }

  function getStoredAuth() {
    try {
      var raw = window.localStorage.getItem(AUTH_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      if (
        parsed &&
        typeof parsed === "object" &&
        parsed.owner &&
        parsed.repo &&
        parsed.token
      ) {
        return {
          owner: String(parsed.owner).trim(),
          repo: String(parsed.repo).trim(),
          branch: String(parsed.branch || "main").trim() || "main",
          token: String(parsed.token).trim(),
          viaBot: Boolean(parsed.viaBot),
        };
      }
    } catch (err) {
      return null;
    }
    return null;
  }

  function saveAuth(auth) {
    var clean = {
      owner: String(auth.owner || "").trim(),
      repo: String(auth.repo || "").trim(),
      branch: String(auth.branch || "main").trim() || "main",
      token: String(auth.token || "").trim(),
      viaBot: Boolean(auth.viaBot),
    };
    window.localStorage.setItem(AUTH_KEY, JSON.stringify(clean));
    return clean;
  }

  function clearAuth() {
    try {
      window.localStorage.removeItem(AUTH_KEY);
    } catch (err) {
      // Игнорируем
    }
  }

  function sanitizeFilename(name, fallbackExt) {
    var base = String(name || "image").split("/").pop().split("\\").pop();
    var dotIdx = base.lastIndexOf(".");
    var stem = dotIdx > 0 ? base.slice(0, dotIdx) : base;
    var ext = dotIdx > 0 ? base.slice(dotIdx).toLowerCase() : fallbackExt;
    if (!{ ".png": 1, ".jpg": 1, ".jpeg": 1, ".webp": 1, ".gif": 1, ".svg": 1 }[ext]) {
      ext = fallbackExt;
    } else if (ext === ".jpeg") {
      ext = ".jpg";
    }
    stem = stem
      .replace(/[^a-zA-Z0-9_-]+/g, "-")
      .replace(/^[-_]+|[-_]+$/g, "")
      .toLowerCase();
    if (!stem) stem = "image";
    return stem.slice(0, 48) + ext;
  }

  function randomHex(len) {
    var out = "";
    if (typeof crypto !== "undefined" && crypto.getRandomValues) {
      var arr = new Uint8Array(Math.ceil(len / 2));
      crypto.getRandomValues(arr);
      for (var i = 0; i < arr.length; i++) {
        out += arr[i].toString(16).padStart(2, "0");
      }
      return out.slice(0, len);
    }
    return Math.random().toString(16).slice(2, 2 + len);
  }

  function parseDataUrl(dataUrl) {
    var m = /^data:([a-zA-Z0-9.+/-]+);base64,([\s\S]+)$/.exec(String(dataUrl || ""));
    if (!m) return null;
    var mime = m[1].toLowerCase();
    if (!MIME_TO_EXT[mime]) return null;
    return { mime: mime, base64: m[2].replace(/\s+/g, ""), ext: MIME_TO_EXT[mime] };
  }

  function stageDataUrl(dataUrl, filename) {
    var parsed = parseDataUrl(dataUrl);
    if (!parsed) {
      throw new Error("Поддерживаются только PNG, JPG, WebP, GIF и SVG.");
    }
    var safeName = sanitizeFilename(filename || "image" + parsed.ext, parsed.ext);
    var outName = Math.floor(Date.now() / 1000) + "-" + randomHex(6) + "-" + safeName;
    stagedUploads[dataUrl] = {
      filename: outName,
      mime: parsed.mime,
      base64: parsed.base64,
    };
    return dataUrl;
  }

  function stageFile(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        try {
          var dataUrl = String(reader.result || "");
          stageDataUrl(dataUrl, file.name || "image.png");
          resolve(dataUrl);
        } catch (err) {
          reject(err);
        }
      };
      reader.onerror = function () {
        reject(new Error("Не удалось прочитать файл"));
      };
      reader.readAsDataURL(file);
    });
  }

  function findOgImageUrl(blocks, slug, pagesBaseUrl) {
    for (var i = 0; i < (blocks || []).length; i++) {
      var blk = blocks[i];
      var candidates = [];
      if (blk.type === "figure") {
        candidates.push(String(blk.src || ""));
      } else if (blk.type === "gallery" && Array.isArray(blk.images)) {
        for (var j = 0; j < blk.images.length; j++) {
          candidates.push(String(blk.images[j].src || ""));
        }
      }
      for (var k = 0; k < candidates.length; k++) {
        var src = candidates[k];
        if (!src) continue;
        var cleanPath = src.split("?")[0].split("#")[0];
        var dot = cleanPath.lastIndexOf(".");
        var ext = dot >= 0 ? cleanPath.slice(dot).toLowerCase() : "";
        if (RASTER_EXTS[ext]) {
          if (src.indexOf("https://") === 0 || src.indexOf("http://") === 0) {
            return src;
          }
          if (pagesBaseUrl && src.indexOf("images/") === 0) {
            return pagesBaseUrl.replace(/\/+$/, "") + "/posts/" + slug + "/" + src;
          }
        }
      }
    }
    return "";
  }

  // Название для списка и вкладки: у статьи без заголовка это её первые слова
  function displayTitle(title, description, blocks) {
    if (title) return title;
    var text = computeExcerpt(blocks || []) || description || "";
    if (text.length > 60) {
      text =
        text
          .slice(0, 60)
          .replace(/\s+\S*$/, "")
          .replace(/[ ,.;:—…-]+$/, "") + "…";
    }
    return text || "Без заголовка";
  }

  function renderArticleHtml(post, pagesBaseUrl) {
    var slug = post.slug;
    var title = post.title || "";
    var author = post.author || "Яна";
    var dateIso = normalizeDateIso(post.dateIso);
    var dateHuman = post.dateHuman || formatDateRu(dateIso);
    var blocks = Array.isArray(post.blocks) ? post.blocks : [];
    var description = post.description || computeExcerpt(blocks) || title;

    var shownTitle = displayTitle(title, description, blocks);

    var ogImageUrl = findOgImageUrl(blocks, slug, pagesBaseUrl || "");
    var ogImageLine = ogImageUrl
      ? '    <meta property="og:image" content="' + escapeAttr(ogImageUrl) + '" />'
      : "    <!-- Для превью в Telegram добавьте растровую картинку (.jpg/.png/.webp) -->";

    var bodyParts = [];
    for (var i = 0; i < blocks.length; i++) {
      var blk = blocks[i];
      if (!blk) continue;
      if (blk.type === "p") {
        bodyParts.push("        <p>\n          " + blk.html + "\n        </p>");
      } else if (blk.type === "h3" || blk.type === "h4") {
        bodyParts.push(
          "        <" + blk.type + ">" + escapeHtml(blk.text) + "</" + blk.type + ">"
        );
      } else if (blk.type === "blockquote") {
        bodyParts.push(
          "        <blockquote>\n          <p>\n            " +
            blk.html +
            "\n          </p>\n        </blockquote>"
        );
      } else if (blk.type === "aside") {
        bodyParts.push("        <aside>" + blk.html + "</aside>");
      } else if (blk.type === "ul" && Array.isArray(blk.items)) {
        var lis = blk.items
          .map(function (it) {
            return "          <li>" + it + "</li>";
          })
          .join("\n");
        bodyParts.push("        <ul>\n" + lis + "\n        </ul>");
      } else if (blk.type === "pre") {
        bodyParts.push("        <pre><code>" + escapeHtml(blk.code) + "</code></pre>");
      } else if (blk.type === "hr") {
        bodyParts.push("        <hr />");
      } else if (blk.type === "figure") {
        var cls = blk.wide ? ' class="wide"' : "";
        var altText = blk.alt || blk.caption || "";
        var capHtml = blk.caption
          ? "\n          <figcaption>" + escapeHtml(blk.caption) + "</figcaption>"
          : "";
        bodyParts.push(
          "        <figure" +
            cls +
            '>\n          <img src="' +
            escapeAttr(blk.src) +
            '" alt="' +
            escapeAttr(altText) +
            '" />' +
            capHtml +
            "\n        </figure>"
        );
      } else if (blk.type === "video") {
        var vCap = blk.caption
          ? "\n          <figcaption>" + escapeHtml(blk.caption) + "</figcaption>"
          : "";
        bodyParts.push(
          '        <figure>\n          <video src="' +
            escapeAttr(blk.src) +
            '" autoplay loop muted playsinline controls preload="metadata"></video>' +
            vCap +
            "\n        </figure>"
        );
      } else if (blk.type === "gallery" && Array.isArray(blk.images)) {
        var gCls = blk.cols === 3 ? "gallery cols-3" : "gallery";
        var imgsHtml = blk.images
          .map(function (im) {
            return (
              '            <img src="' +
              escapeAttr(im.src) +
              '" alt="' +
              escapeAttr(im.alt || blk.caption || "") +
              '" />'
            );
          })
          .join("\n");
        var gCap = blk.caption
          ? "\n          <figcaption>" + escapeHtml(blk.caption) + "</figcaption>"
          : "";
        bodyParts.push(
          '        <figure class="' +
            gCls +
            '">\n          <div class="gallery-grid">\n' +
            imgsHtml +
            "\n          </div>" +
            gCap +
            "\n        </figure>"
        );
      }
    }

    var bodyHtml = bodyParts.length ? "\n\n" + bodyParts.join("\n\n") : "";
    var postData = {
      slug: slug,
      title: title,
      author: author,
      dateIso: dateIso,
      dateHuman: dateHuman,
      description: description,
      blocks: blocks,
    };
    var postJson = JSON.stringify(postData).replace(/<\//g, "<\\/");

    return (
      '<!doctype html>\n<html lang="ru">\n  <head>\n' +
      '    <meta charset="UTF-8" />\n' +
      '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n' +
      "    <title>" +
      escapeHtml(shownTitle) +
      "</title>\n" +
      '    <meta name="description" content="' +
      escapeAttr(description) +
      '" />\n\n' +
      '    <meta property="og:type" content="article" />\n' +
      '    <meta property="og:title" content="' +
      escapeAttr(shownTitle) +
      '" />\n' +
      '    <meta property="og:description" content="' +
      escapeAttr(description) +
      '" />\n' +
      ogImageLine +
      '\n    <meta name="twitter:card" content="summary_large_image" />\n\n' +
      '    <link rel="preconnect" href="https://fonts.googleapis.com" />\n' +
      '    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />\n' +
      '    <link\n      href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=PT+Serif:ital,wght@0,400;0,700;1,400&display=swap"\n      rel="stylesheet"\n    />\n' +
      '    <link rel="stylesheet" href="../../assets/style.css" />\n' +
      '    <script src="../../assets/article.js" defer></script>\n' +
      "  </head>\n  <body>\n" +
      '    <div class="tl-page">\n' +
      '      <header class="tl-topbar">\n' +
      '        <a class="tl-back" href="../../">← Все статьи</a>\n' +
      '        <button class="tl-theme-toggle" type="button" data-theme-toggle>Тёмная тема</button>\n' +
      "      </header>\n\n" +
      '      <article class="tl-article">\n' +
      (title ? "        <h1>" + escapeHtml(title) + "</h1>\n" : "") +
      "        <address>\n          <span>" +
      escapeHtml(author) +
      '</span>\n          <time datetime="' +
      escapeAttr(dateIso) +
      '">' +
      escapeHtml(dateHuman) +
      "</time>\n        </address>" +
      bodyHtml +
      "\n      </article>\n    </div>\n" +
      '    <script type="application/json" id="tl-post-data">' +
      postJson +
      "</script>\n  </body>\n</html>\n"
    );
  }

  function rebuildIndexHtml(existingIndexHtml, posts) {
    var sorted = (posts || []).slice().sort(function (a, b) {
      var cmp = String(b.dateIso || "").localeCompare(String(a.dateIso || ""));
      if (cmp !== 0) return cmp;
      return String(b.slug || "").localeCompare(String(a.slug || ""));
    });

    var itemsHtml = sorted.map(function (p) {
      var excerptBlock = p.excerpt
        ? '\n              <span class="post-excerpt">\n                ' +
          escapeHtml(p.excerpt) +
          "\n              </span>"
        : "";
      return (
        "          <li>\n" +
        '            <a class="post-link" href="posts/' +
        escapeAttr(p.slug) +
        '/">\n' +
        '              <span class="post-title">' +
        escapeHtml(p.title) +
        "</span>" +
        excerptBlock +
        '\n              <span class="post-date">' +
        escapeHtml(p.dateHuman || formatDateRu(p.dateIso)) +
        "</span>\n" +
        "            </a>\n" +
        "          </li>"
      );
    });

    var listBody = itemsHtml.length ? "\n" + itemsHtml.join("\n") + "\n        " : "\n        ";
    var re = /(<ul\s+class="post-list">)([\s\S]*?)(<\/ul>)/i;
    if (existingIndexHtml && re.test(existingIndexHtml)) {
      return existingIndexHtml.replace(re, "$1" + listBody + "$3");
    }

    return (
      '<!doctype html>\n<html lang="ru">\n  <head>\n' +
      '    <meta charset="UTF-8" />\n' +
      '    <meta name="viewport" content="width=device-width, initial-scale=1.0" />\n' +
      "    <title>Статьи</title>\n" +
      '    <meta name="description" content="Личные статьи и заметки в чистой журнальной вёрстке." />\n' +
      '    <link rel="preconnect" href="https://fonts.googleapis.com" />\n' +
      '    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />\n' +
      '    <link\n      href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=PT+Serif:ital,wght@0,400;0,700;1,400&display=swap"\n      rel="stylesheet"\n    />\n' +
      '    <link rel="stylesheet" href="assets/style.css" />\n' +
      '    <script src="assets/article.js" defer></script>\n' +
      "  </head>\n  <body>\n" +
      '    <div class="tl-page">\n' +
      '      <header class="tl-topbar">\n' +
      '        <span class="tl-brand">Заметки</span>\n' +
      '        <button class="tl-theme-toggle" type="button" data-theme-toggle>Тёмная тема</button>\n' +
      "      </header>\n      <main>\n" +
      '        <div class="tl-index-header">\n          <h1>Статьи</h1>\n' +
      '          <p class="tl-index-desc">Лонгриды, разборы и заметки со своими картинками.</p>\n' +
      "        </div>\n" +
      '        <ul class="post-list">' +
      listBody +
      "</ul>\n      </main>\n    </div>\n  </body>\n</html>\n"
    );
  }

  function prefixImagesForEditor(blocks, slug) {
    return (blocks || []).map(function (blk) {
      var copy = Object.assign({}, blk);
      if ((copy.type === "figure" || copy.type === "video") && String(copy.src || "").indexOf("images/") === 0) {
        copy.src = "../posts/" + slug + "/" + copy.src;
      } else if (copy.type === "gallery" && Array.isArray(copy.images)) {
        copy.images = copy.images.map(function (im) {
          var ic = Object.assign({}, im);
          if (String(ic.src || "").indexOf("images/") === 0) {
            ic.src = "../posts/" + slug + "/" + ic.src;
          }
          return ic;
        });
      }
      return copy;
    });
  }

  function parsePostHtml(rawHtml, slug, forEditor) {
    var m = /<script\s+type="application\/json"\s+id="tl-post-data">\s*([\s\S]*?)\s*<\/script>/i.exec(
      rawHtml || ""
    );
    if (m) {
      try {
        var jsonText = m[1].replace(/<\\\//g, "</");
        var data = JSON.parse(jsonText);
        if (data && typeof data === "object") {
          var dateIso = normalizeDateIso(data.dateIso);
          var blocks = Array.isArray(data.blocks) ? data.blocks : [];
          return {
            slug: slug,
            title: String(data.title || ""),
            author: data.author || "Яна",
            dateIso: dateIso,
            dateHuman: data.dateHuman || formatDateRu(dateIso),
            description: data.description || computeExcerpt(blocks),
            blocks: forEditor ? prefixImagesForEditor(blocks, slug) : blocks,
          };
        }
      } catch (err) {
        // Fallback ниже
      }
    }

    if (typeof DOMParser !== "undefined") {
      var doc = new DOMParser().parseFromString(rawHtml || "", "text/html");
      var h1 = doc.querySelector("article h1");
      var titleEl = doc.querySelector("title");
      var timeEl = doc.querySelector("article address time");
      var authorEl = doc.querySelector("article address span, article address a");
      var descMeta = doc.querySelector('meta[name="description"], meta[property="og:description"]');
      var dateIsoF = normalizeDateIso(timeEl ? timeEl.getAttribute("datetime") : "");
      var dateHumanF = (timeEl && timeEl.textContent.trim()) || formatDateRu(dateIsoF);
      var blocksF = [];
      var article = doc.querySelector("article");
      if (article) {
        for (var i = 0; i < article.children.length; i++) {
          var child = article.children[i];
          var tag = child.tagName.toLowerCase();
          if (tag === "h1" || tag === "address") continue;
          if (tag === "hr") {
            blocksF.push({ type: "hr" });
          } else if (tag === "h3" || tag === "h4") {
            blocksF.push({ type: tag, text: child.textContent.trim() });
          } else if (tag === "p" || tag === "aside") {
            var htmlVal = sanitizeInlineHtml(child.innerHTML);
            if (htmlVal) blocksF.push({ type: tag, html: htmlVal });
          } else if (tag === "blockquote") {
            var bqP = child.querySelector("p");
            var bqHtml = sanitizeInlineHtml(bqP ? bqP.innerHTML : child.innerHTML);
            if (bqHtml) blocksF.push({ type: "blockquote", html: bqHtml });
          } else if (tag === "ul") {
            var items = Array.prototype.map
              .call(child.querySelectorAll("li"), function (li) {
                return sanitizeInlineHtml(li.innerHTML);
              })
              .filter(Boolean);
            if (items.length) blocksF.push({ type: "ul", items: items });
          } else if (tag === "pre") {
            blocksF.push({ type: "pre", code: child.textContent || "" });
          } else if (tag === "figure") {
            var imgs = Array.prototype.map.call(child.querySelectorAll("img"), function (im) {
              return { src: im.getAttribute("src") || "", alt: im.getAttribute("alt") || "" };
            });
            var cap = child.querySelector("figcaption");
            var caption = cap ? cap.textContent.trim() : "";
            if (child.classList.contains("gallery") || imgs.length > 1) {
              blocksF.push({
                type: "gallery",
                cols: child.classList.contains("cols-3") ? 3 : 2,
                images: imgs,
                caption: caption,
              });
            } else if (imgs.length === 1) {
              blocksF.push({
                type: "figure",
                src: imgs[0].src,
                alt: imgs[0].alt,
                wide: child.classList.contains("wide"),
                caption: caption,
              });
            }
          }
        }
      }
      return {
        slug: slug,
        title: (h1 && h1.textContent.trim()) || (titleEl && titleEl.textContent.trim()) || slug,
        author: (authorEl && authorEl.textContent.trim()) || "Яна",
        dateIso: dateIsoF,
        dateHuman: dateHumanF,
        description: (descMeta && descMeta.getAttribute("content")) || computeExcerpt(blocksF),
        blocks: forEditor ? prefixImagesForEditor(blocksF, slug) : blocksF,
      };
    }

    return {
      slug: slug,
      title: slug,
      author: "Яна",
      dateIso: normalizeDateIso(""),
      dateHuman: formatDateRu(""),
      description: "",
      blocks: [],
    };
  }

  function botApi() {
    var cfg = (typeof window !== "undefined" && window.TL_BOT) || {};
    return String(cfg.api || "").replace(/\/+$/, "");
  }

  // Вход через Telegram: payload = { initData } или { code }
  function loginViaBot(payload) {
    return fetch(botApi() + "/auth", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    })
      .then(function (res) {
        return res.json().then(function (data) {
          if (!res.ok) throw new Error(data.message || "Не удалось войти через Telegram.");
          return saveAuth(Object.assign({}, data, { viaBot: true }));
        });
      });
  }

  function apiFetch(auth, path, options) {
    var opts = options || {};
    var headers = Object.assign(
      {
        Authorization: "Bearer " + auth.token,
        Accept: opts.raw
          ? "application/vnd.github.raw+json"
          : "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
      },
      opts.headers || {}
    );
    var url =
      "https://api.github.com/repos/" +
      encodeURIComponent(auth.owner) +
      "/" +
      encodeURIComponent(auth.repo) +
      path;
    if (auth.viaBot) url = botApi() + "/gh" + path;

    return fetch(url, {
      method: opts.method || "GET",
      headers: headers,
      body: opts.body,
      cache: "no-store",
    }).then(function (res) {
      if (opts.raw) {
        if (!res.ok) {
          throw new Error("GitHub API " + res.status + " при чтении файла");
        }
        return res.text();
      }
      return res
        .json()
        .catch(function () {
          return {};
        })
        .then(function (data) {
          if (!res.ok) {
            var msg = (data && data.message) || "HTTP " + res.status;
            if (auth.viaBot && data && data.message && res.status !== 404) {
              throw new Error(msg);
            }
            if (res.status === 401) msg = "Неверный или просроченный токен GitHub.";
            if (res.status === 403)
              msg = "Недостаточно прав у токена (нужно Contents: Read and write).";
            if (res.status === 404) msg = "Репозиторий или файл не найден (" + msg + ").";
            throw new Error(msg);
          }
          return data;
        });
    });
  }

  function encodePathSegments(relPath) {
    return String(relPath)
      .split("/")
      .map(encodeURIComponent)
      .join("/");
  }

  function verifyAuth(auth) {
    return apiFetch(auth, "").then(function (repoData) {
      if (repoData.permissions && repoData.permissions.push === false) {
        throw new Error("У этого токена нет права записи в репозиторий.");
      }
      var branch = auth.branch || repoData.default_branch || "main";
      return {
        owner: repoData.owner && repoData.owner.login ? repoData.owner.login : auth.owner,
        repo: repoData.name || auth.repo,
        branch: branch,
        token: auth.token,
        viaBot: Boolean(auth.viaBot),
        pagesBaseUrl: getPagesBaseUrl(
          repoData.owner && repoData.owner.login ? repoData.owner.login : auth.owner,
          repoData.name || auth.repo
        ),
      };
    });
  }

  function fetchTree(auth) {
    return apiFetch(
      auth,
      "/git/trees/" + encodeURIComponent(auth.branch) + "?recursive=1"
    );
  }

  function fetchRawFile(auth, relPath) {
    return apiFetch(
      auth,
      "/contents/" +
        encodePathSegments(relPath) +
        "?ref=" +
        encodeURIComponent(auth.branch),
      { raw: true }
    );
  }

  function listPosts(auth) {
    return fetchTree(auth).then(function (treeData) {
      var entries = Array.isArray(treeData.tree) ? treeData.tree : [];
      var slugs = [];
      for (var i = 0; i < entries.length; i++) {
        var p = entries[i].path || "";
        var m = /^posts\/([a-z0-9-]+)\/index\.html$/.exec(p);
        if (m) slugs.push(m[1]);
      }
      return Promise.all(
        slugs.map(function (slug) {
          return fetchRawFile(auth, "posts/" + slug + "/index.html")
            .then(function (rawHtml) {
              var parsed = parsePostHtml(rawHtml, slug, false);
              return {
                slug: parsed.slug,
                title: displayTitle(parsed.title, parsed.description, parsed.blocks),
                author: parsed.author,
                dateIso: parsed.dateIso,
                dateHuman: parsed.dateHuman,
                excerpt: parsed.title
                  ? parsed.description || computeExcerpt(parsed.blocks)
                  : "",
              };
            })
            .catch(function () {
              return null;
            });
        })
      ).then(function (list) {
        var clean = list.filter(Boolean);
        clean.sort(function (a, b) {
          var cmp = String(b.dateIso || "").localeCompare(String(a.dateIso || ""));
          if (cmp !== 0) return cmp;
          return String(b.slug || "").localeCompare(String(a.slug || ""));
        });
        return clean;
      });
    });
  }

  function loadPost(auth, slug) {
    if (!SLUG_RE.test(slug)) {
      return Promise.reject(new Error("Некорректный slug."));
    }
    return fetchRawFile(auth, "posts/" + slug + "/index.html").then(function (rawHtml) {
      return parsePostHtml(rawHtml, slug, true);
    });
  }

  function uploadBlob(auth, base64Content) {
    return apiFetch(auth, "/git/blobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ content: base64Content, encoding: "base64" }),
    }).then(function (blob) {
      return blob.sha;
    });
  }

  function publishPost(auth, payload) {
    var slug = String(payload.slug || "").trim().toLowerCase();
    if (!SLUG_RE.test(slug)) {
      return Promise.reject(
        new Error("Адрес (slug) должен содержать только строчные латинские буквы, цифры и дефис.")
      );
    }
    var title = String(payload.title || "").trim();

    var author = String(payload.author || "").trim() || "Яна";
    var dateIso = normalizeDateIso(payload.dateIso);
    var dateHuman = String(payload.dateHuman || "").trim() || formatDateRu(dateIso);
    var pagesBaseUrl = getPagesBaseUrl(auth.owner, auth.repo);
    var rawBlocks = Array.isArray(payload.blocks) ? payload.blocks : [];

    var pendingUploads = [];
    var cleanBlocks = [];

    function prepareImageSrc(src) {
      var s = String(src || "").trim();
      if (!s) return "";
      if (s.indexOf("https://") === 0 || s.indexOf("http://") === 0) {
        return s;
      }
      if (s.indexOf("images/") === 0) {
        return s;
      }
      var relRe = /^\.\.\/posts\/([a-z0-9-]+)\/images\/([^/?#]+)$/;
      var absRe = /^\/posts\/([a-z0-9-]+)\/images\/([^/?#]+)$/;
      var m = relRe.exec(s) || absRe.exec(s);
      if (m && m[1] === slug) {
        return "images/" + m[2];
      }
      var staged = stagedUploads[s];
      if (!staged && s.indexOf("data:") === 0) {
        var parsed = parseDataUrl(s);
        if (parsed) {
          staged = {
            filename: Math.floor(Date.now() / 1000) + "-" + randomHex(6) + "-image" + parsed.ext,
            mime: parsed.mime,
            base64: parsed.base64,
          };
          stagedUploads[s] = staged;
        }
      }
      if (staged) {
        var repoPath = "posts/" + slug + "/images/" + staged.filename;
        pendingUploads.push({ repoPath: repoPath, base64: staged.base64 });
        return "images/" + staged.filename;
      }
      return "";
    }

    for (var i = 0; i < rawBlocks.length; i++) {
      var rawBlk = rawBlocks[i];
      if (!rawBlk || typeof rawBlk !== "object") continue;
      var t = rawBlk.type;
      if (t === "p" || t === "blockquote" || t === "aside") {
        var san = sanitizeInlineHtml(rawBlk.html || rawBlk.text || "");
        if (san) cleanBlocks.push({ type: t, html: san });
      } else if (t === "h3" || t === "h4") {
        var txt = stripHtmlTags(rawBlk.text || rawBlk.html || "");
        if (txt) cleanBlocks.push({ type: t, text: txt });
      } else if (t === "ul" && Array.isArray(rawBlk.items)) {
        var items = rawBlk.items
          .map(function (it) {
            return sanitizeInlineHtml(String(it || ""));
          })
          .filter(Boolean);
        if (items.length) cleanBlocks.push({ type: "ul", items: items });
      } else if (t === "pre") {
        var code = String(rawBlk.code || "").replace(/\r\n/g, "\n");
        if (code.trim()) cleanBlocks.push({ type: "pre", code: code.replace(/\n+$/, "") });
      } else if (t === "hr") {
        cleanBlocks.push({ type: "hr" });
      } else if (t === "figure") {
        var figSrc = prepareImageSrc(rawBlk.src);
        if (!figSrc) continue;
        cleanBlocks.push({
          type: "figure",
          src: figSrc,
          alt: String(rawBlk.alt || "").replace(/\s+/g, " ").trim(),
          wide: Boolean(rawBlk.wide),
          caption: String(rawBlk.caption || "").replace(/\s+/g, " ").trim(),
        });
      } else if (t === "video") {
        var vidSrc = prepareImageSrc(rawBlk.src);
        if (!vidSrc) continue;
        cleanBlocks.push({
          type: "video",
          src: vidSrc,
          caption: String(rawBlk.caption || "").replace(/\s+/g, " ").trim(),
        });
      } else if (t === "gallery" && Array.isArray(rawBlk.images)) {
        var imgs = [];
        for (var j = 0; j < rawBlk.images.length; j++) {
          var im = rawBlk.images[j];
          if (!im) continue;
          var gSrc = prepareImageSrc(im.src);
          if (!gSrc) continue;
          imgs.push({
            src: gSrc,
            alt: String(im.alt || "").replace(/\s+/g, " ").trim(),
          });
        }
        if (imgs.length) {
          cleanBlocks.push({
            type: "gallery",
            cols: Number(rawBlk.cols) === 3 ? 3 : 2,
            images: imgs,
            caption: String(rawBlk.caption || "").replace(/\s+/g, " ").trim(),
          });
        }
      }
    }

    var description = String(payload.description || "").replace(/\s+/g, " ").trim();
    if (!description) {
      description = computeExcerpt(cleanBlocks) || title;
    }

    var shownTitle = displayTitle(title, description, cleanBlocks);

    var articleHtml = renderArticleHtml(
      {
        slug: slug,
        title: title,
        author: author,
        dateIso: dateIso,
        dateHuman: dateHuman,
        description: description,
        blocks: cleanBlocks,
      },
      pagesBaseUrl
    );

    var refPath = "/git/ref/heads/" + encodeURIComponent(auth.branch);
    var commitSha = "";
    var baseTreeSha = "";
    var updatedPosts = [];

    return Promise.all([
      apiFetch(auth, refPath),
      fetchRawFile(auth, "index.html").catch(function () {
        return "";
      }),
      listPosts(auth),
    ])
      .then(function (results) {
        commitSha = results[0].object.sha;
        var existingIndex = results[1];
        var existingPosts = results[2].filter(function (p) {
          return p.slug !== slug;
        });
        existingPosts.push({
          slug: slug,
          title: shownTitle,
          author: author,
          dateIso: dateIso,
          dateHuman: dateHuman,
          excerpt: title ? description : "",
        });
        existingPosts.sort(function (a, b) {
          var cmp = String(b.dateIso || "").localeCompare(String(a.dateIso || ""));
          if (cmp !== 0) return cmp;
          return String(b.slug || "").localeCompare(String(a.slug || ""));
        });
        updatedPosts = existingPosts;
        var newIndexHtml = rebuildIndexHtml(existingIndex, updatedPosts);

        return Promise.all([
          apiFetch(auth, "/git/commits/" + commitSha),
          Promise.all(
            pendingUploads.map(function (u) {
              return uploadBlob(auth, u.base64).then(function (sha) {
                return { path: u.repoPath, mode: "100644", type: "blob", sha: sha };
              });
            })
          ),
        ]).then(function (r2) {
          baseTreeSha = r2[0].tree.sha;
          var treeEntries = r2[1].slice();
          treeEntries.push({
            path: "posts/" + slug + "/index.html",
            mode: "100644",
            type: "blob",
            content: articleHtml,
          });
          treeEntries.push({
            path: "index.html",
            mode: "100644",
            type: "blob",
            content: newIndexHtml,
          });
          return apiFetch(auth, "/git/trees", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ base_tree: baseTreeSha, tree: treeEntries }),
          });
        });
      })
      .then(function (newTree) {
        return apiFetch(auth, "/git/commits", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: "Publish: " + shownTitle,
            tree: newTree.sha,
            parents: [commitSha],
          }),
        });
      })
      .then(function (newCommit) {
        return apiFetch(auth, "/git/refs/heads/" + encodeURIComponent(auth.branch), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sha: newCommit.sha, force: false }),
        });
      })
      .then(function () {
        return {
          ok: true,
          slug: slug,
          localUrl: "../posts/" + slug + "/",
          publicUrl: pagesBaseUrl ? pagesBaseUrl.replace(/\/+$/, "") + "/posts/" + slug + "/" : "",
          pushed: true,
          pushMessage: "Опубликовано на GitHub Pages.",
          posts: updatedPosts,
        };
      });
  }

  function deletePost(auth, slug) {
    if (!SLUG_RE.test(slug)) {
      return Promise.reject(new Error("Некорректный slug."));
    }
    var refPath = "/git/ref/heads/" + encodeURIComponent(auth.branch);
    var prefix = "posts/" + slug + "/";
    var commitSha = "";
    var updatedPosts = [];

    return Promise.all([
      apiFetch(auth, refPath),
      fetchTree(auth),
      fetchRawFile(auth, "index.html").catch(function () {
        return "";
      }),
      listPosts(auth),
    ])
      .then(function (results) {
        commitSha = results[0].object.sha;
        var treeEntriesAll = Array.isArray(results[1].tree) ? results[1].tree : [];
        var existingIndex = results[2];
        updatedPosts = results[3].filter(function (p) {
          return p.slug !== slug;
        });

        var deleteEntries = treeEntriesAll
          .filter(function (e) {
            return e.type === "blob" && String(e.path || "").indexOf(prefix) === 0;
          })
          .map(function (e) {
            return { path: e.path, mode: e.mode || "100644", type: "blob", sha: null };
          });

        if (!deleteEntries.length) {
          throw new Error("Статья не найдена.");
        }

        deleteEntries.push({
          path: "index.html",
          mode: "100644",
          type: "blob",
          content: rebuildIndexHtml(existingIndex, updatedPosts),
        });

        return apiFetch(auth, "/git/commits/" + commitSha).then(function (commit) {
          return apiFetch(auth, "/git/trees", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ base_tree: commit.tree.sha, tree: deleteEntries }),
          });
        });
      })
      .then(function (newTree) {
        return apiFetch(auth, "/git/commits", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            message: "Delete: " + slug,
            tree: newTree.sha,
            parents: [commitSha],
          }),
        });
      })
      .then(function (newCommit) {
        return apiFetch(auth, "/git/refs/heads/" + encodeURIComponent(auth.branch), {
          method: "PATCH",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ sha: newCommit.sha, force: false }),
        });
      })
      .then(function () {
        return { ok: true, posts: updatedPosts };
      });
  }

  var api = {
    AUTH_KEY: AUTH_KEY,
    detectRepoFromLocation: detectRepoFromLocation,
    getPagesBaseUrl: getPagesBaseUrl,
    getStoredAuth: getStoredAuth,
    saveAuth: saveAuth,
    clearAuth: clearAuth,
    verifyAuth: verifyAuth,
    loginViaBot: loginViaBot,
    listPosts: listPosts,
    loadPost: loadPost,
    stageFile: stageFile,
    stageDataUrl: stageDataUrl,
    publishPost: publishPost,
    deletePost: deletePost,
    renderArticleHtml: renderArticleHtml,
    rebuildIndexHtml: rebuildIndexHtml,
    sanitizeInlineHtml: sanitizeInlineHtml,
    parsePostHtml: parsePostHtml,
  };

  if (typeof window !== "undefined") {
    window.TLGitHubAdapter = api;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = api;
  }
})(this);
