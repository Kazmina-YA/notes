(function () {
  var THEME_KEY = "tl-theme";
  var root = document.documentElement;

  function getStoredTheme() {
    try {
      var saved = window.localStorage.getItem(THEME_KEY);
      return saved === "light" || saved === "dark" ? saved : null;
    } catch (err) {
      return null;
    }
  }

  function storeTheme(theme) {
    try {
      window.localStorage.setItem(THEME_KEY, theme);
    } catch (err) {
      // Игнорируем ошибки хранилища (например, в приватном режиме)
    }
  }

  function getEffectiveTheme() {
    var attr = root.getAttribute("data-theme");
    if (attr === "light" || attr === "dark") {
      return attr;
    }
    return window.matchMedia &&
      window.matchMedia("(prefers-color-scheme: dark)").matches
      ? "dark"
      : "light";
  }

  function updateToggleButton(btn) {
    var current = getEffectiveTheme();
    var isDark = current === "dark";
    btn.textContent = isDark ? "Светлая тема" : "Тёмная тема";
    btn.setAttribute(
      "aria-label",
      isDark ? "Переключить на светлую тему" : "Переключить на тёмную тему"
    );
    btn.setAttribute("aria-pressed", String(isDark));
  }

  function initTheme() {
    var saved = getStoredTheme();
    if (saved) {
      root.setAttribute("data-theme", saved);
    }

    var buttons = document.querySelectorAll("[data-theme-toggle]");
    buttons.forEach(function (btn) {
      updateToggleButton(btn);
      btn.addEventListener("click", function () {
        var next = getEffectiveTheme() === "dark" ? "light" : "dark";
        root.setAttribute("data-theme", next);
        storeTheme(next);
        buttons.forEach(updateToggleButton);
      });
    });

    if (window.matchMedia) {
      var mq = window.matchMedia("(prefers-color-scheme: dark)");
      var onChange = function () {
        if (!getStoredTheme()) {
          buttons.forEach(updateToggleButton);
        }
      };
      if (typeof mq.addEventListener === "function") {
        mq.addEventListener("change", onChange);
      } else if (typeof mq.addListener === "function") {
        mq.addListener(onChange);
      }
    }
  }

  function initLightbox() {
    var images = document.querySelectorAll("article figure img");
    var eligible = Array.prototype.filter.call(images, function (img) {
      return !img.closest("a");
    });

    if (!eligible.length) {
      return;
    }

    var overlay = document.createElement("div");
    overlay.className = "tl-lightbox";
    overlay.setAttribute("role", "dialog");
    overlay.setAttribute("aria-modal", "true");
    overlay.setAttribute("aria-label", "Просмотр изображения");
    overlay.hidden = true;

    var closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "tl-lightbox-close";
    closeBtn.setAttribute("aria-label", "Закрыть просмотр");
    closeBtn.textContent = "×";

    var fullImg = document.createElement("img");
    fullImg.className = "tl-lightbox-img";
    fullImg.alt = "";

    var captionEl = document.createElement("div");
    captionEl.className = "tl-lightbox-caption";

    overlay.appendChild(closeBtn);
    overlay.appendChild(fullImg);
    overlay.appendChild(captionEl);
    document.body.appendChild(overlay);

    var lastTrigger = null;

    function getCaption(img) {
      var figure = img.closest("figure");
      if (!figure) {
        return img.alt || "";
      }
      var figcaption = figure.querySelector("figcaption");
      if (figcaption && figcaption.textContent.trim()) {
        return figcaption.textContent.trim();
      }
      return img.alt || "";
    }

    function openLightbox(img) {
      lastTrigger = img;
      fullImg.src = img.currentSrc || img.src;
      fullImg.alt = img.alt || "";
      captionEl.textContent = getCaption(img);
      overlay.hidden = false;
      // Принудительный кадр, чтобы плавно сработало появление
      window.requestAnimationFrame(function () {
        overlay.classList.add("is-open");
      });
      document.body.classList.add("lightbox-open");
      closeBtn.focus();
    }

    function closeLightbox() {
      if (overlay.hidden) {
        return;
      }
      overlay.classList.remove("is-open");
      overlay.hidden = true;
      fullImg.removeAttribute("src");
      captionEl.textContent = "";
      document.body.classList.remove("lightbox-open");
      if (lastTrigger && typeof lastTrigger.focus === "function") {
        lastTrigger.focus();
      }
      lastTrigger = null;
    }

    eligible.forEach(function (img) {
      if (!img.hasAttribute("tabindex")) {
        img.setAttribute("tabindex", "0");
      }
      img.addEventListener("click", function () {
        openLightbox(img);
      });
      img.addEventListener("keydown", function (event) {
        if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          openLightbox(img);
        }
      });
    });

    closeBtn.addEventListener("click", closeLightbox);
    overlay.addEventListener("click", function (event) {
      if (event.target === overlay) {
        closeLightbox();
      }
    });

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape" && !overlay.hidden) {
        closeLightbox();
      }
    });
  }

  function hasStoredGitHubAuth() {
    try {
      var raw = window.localStorage.getItem("tl-gh-auth");
      if (!raw) return false;
      var parsed = JSON.parse(raw);
      return Boolean(parsed && parsed.token && parsed.owner && parsed.repo);
    } catch (err) {
      return false;
    }
  }

  function initEditButton() {
    var topbar = document.querySelector(".tl-topbar");
    if (!topbar) {
      return;
    }

    var loc = window.location;
    var isLocalServer =
      loc.hostname === "127.0.0.1" || loc.hostname === "localhost";
    var isAuthor = isLocalServer || hasStoredGitHubAuth();
    if (!isAuthor) {
      return;
    }

    var isArticle = Boolean(document.querySelector("article.tl-article"));
    var isIndex = Boolean(document.querySelector(".post-list")) && !isArticle;
    var label = "";
    var href = "";

    if (isArticle) {
      var match = loc.pathname.match(/\/posts\/([a-z0-9-]+)(?:\/|$)/i);
      if (!match) {
        return;
      }
      label = "Редактировать";
      href = "../../studio/?edit=" + encodeURIComponent(match[1]);
    } else if (isIndex) {
      label = "+ Новая статья";
      href = "studio/";
    } else {
      return;
    }

    var link = document.createElement("a");
    link.className = "tl-edit-link";
    link.textContent = label;
    link.href = href;

    var toggleBtn = topbar.querySelector("[data-theme-toggle]");
    var actions = topbar.querySelector(".tl-topbar-actions");
    if (!actions) {
      actions = document.createElement("div");
      actions.className = "tl-topbar-actions";
      if (toggleBtn) {
        topbar.insertBefore(actions, toggleBtn);
        actions.appendChild(link);
        actions.appendChild(toggleBtn);
      } else {
        actions.appendChild(link);
        topbar.appendChild(actions);
      }
    } else if (toggleBtn && toggleBtn.parentNode === actions) {
      actions.insertBefore(link, toggleBtn);
    } else {
      actions.appendChild(link);
    }
  }

  function init() {
    initTheme();
    initEditButton();
    initLightbox();
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
