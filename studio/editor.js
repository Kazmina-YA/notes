(function () {
  var DRAFT_KEY = "tl-studio-draft-v1";
  var TRANSLIT = {
    а: "a",
    б: "b",
    в: "v",
    г: "g",
    д: "d",
    е: "e",
    ё: "yo",
    ж: "zh",
    з: "z",
    и: "i",
    й: "y",
    к: "k",
    л: "l",
    м: "m",
    н: "n",
    о: "o",
    п: "p",
    р: "r",
    с: "s",
    т: "t",
    у: "u",
    ф: "f",
    х: "h",
    ц: "ts",
    ч: "ch",
    ш: "sh",
    щ: "sch",
    ъ: "",
    ы: "y",
    ь: "",
    э: "e",
    ю: "yu",
    я: "ya",
  };

  var state = {
    mode: "offline",
    online: false,
    ghAuth: null,
    hasRemote: false,
    pagesBaseUrl: "",
    posts: [],
    slugManual: false,
    editingExistingSlug: null,
    rev: "",
    activeBlockIndex: null,
    dirty: false,
    blocks: [],
    pendingFileAction: null,
    savedSelectionRange: null,
    dragCounter: 0,
    lastToastCopyUrl: "",
    undo: [],
    redo: [],
    snapshot: null,
    lastEdit: null,
    rendered: false,
  };
  var UNDO_LIMIT = 200;

  var el = {};

  function todayIso() {
    var d = new Date();
    var y = d.getFullYear();
    var m = String(d.getMonth() + 1).padStart(2, "0");
    var day = String(d.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + day;
  }

  function transliterate(text) {
    var out = "";
    var lower = String(text || "").toLowerCase();
    for (var i = 0; i < lower.length; i++) {
      var ch = lower[i];
      if (Object.prototype.hasOwnProperty.call(TRANSLIT, ch)) {
        out += TRANSLIT[ch];
      } else {
        out += ch;
      }
    }
    return out
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 60);
  }

  function setStatus(text, isError) {
    if (!el.status) return;
    el.status.textContent = text;
    el.status.classList.toggle("is-error", Boolean(isError));
  }

  function autoResize(textarea) {
    if (!textarea) return;
    textarea.style.height = "auto";
    textarea.style.height = textarea.scrollHeight + "px";
  }

  function makeBlock(type, extra) {
    if (type === "p" || type === "blockquote" || type === "aside") {
      return Object.assign({ type: type, html: "" }, extra);
    }
    if (type === "h3" || type === "h4") {
      return Object.assign({ type: type, text: "" }, extra);
    }
    if (type === "ul") {
      return Object.assign({ type: "ul", items: [""] }, extra);
    }
    if (type === "pre") {
      return Object.assign({ type: "pre", code: "" }, extra);
    }
    if (type === "hr") {
      return { type: "hr" };
    }
    if (type === "figure") {
      return Object.assign({ type: "figure", src: "", alt: "", wide: false, caption: "" }, extra);
    }
    if (type === "gallery") {
      return Object.assign({ type: "gallery", cols: 2, images: [], caption: "" }, extra);
    }
    return { type: "p", html: "" };
  }

  function saveDraftToStorage() {
    if (state.editingExistingSlug) return;
    try {
      var payload = {
        title: el.title.value,
        author: el.author.value,
        dateIso: el.date.value,
        slug: el.slug.value,
        slugManual: state.slugManual,
        description: el.description.value,
        blocks: state.blocks,
      };
      window.localStorage.setItem(DRAFT_KEY, JSON.stringify(payload));
    } catch (err) {
      // Игнорируем ошибки localStorage
    }
  }

  function loadDraftFromStorage() {
    try {
      var raw = window.localStorage.getItem(DRAFT_KEY);
      if (!raw) return null;
      var parsed = JSON.parse(raw);
      return parsed && typeof parsed === "object" ? parsed : null;
    } catch (err) {
      return null;
    }
  }

  function clearDraftStorage() {
    try {
      window.localStorage.removeItem(DRAFT_KEY);
    } catch (err) {
      // Игнорируем
    }
  }

  /* История правок для «Отменить» и «Вернуть» */
  function cloneBlocks(blocks) {
    return blocks.map(function (blk) {
      var copy = Object.assign({}, blk);
      if (Array.isArray(blk.items)) copy.items = blk.items.slice();
      if (Array.isArray(blk.images)) {
        copy.images = blk.images.map(function (im) {
          return Object.assign({}, im);
        });
      }
      return copy;
    });
  }

  function takeSnapshot() {
    return {
      title: el.title.value,
      author: el.author.value,
      date: el.date.value,
      slug: el.slug.value,
      slugManual: state.slugManual,
      description: el.description.value,
      blocks: cloneBlocks(state.blocks),
    };
  }

  function updateHistoryButtons() {
    el.btnUndo.disabled = !state.undo.length;
    el.btnRedo.disabled = !state.redo.length;
  }

  function resetHistory() {
    state.undo = [];
    state.redo = [];
    state.lastEdit = null;
    state.rendered = false;
    state.snapshot = takeSnapshot();
    updateHistoryButtons();
  }

  function recordHistory() {
    var now = Date.now();
    var last = state.lastEdit;
    var field = document.activeElement;
    // Набор текста подряд в одном поле отменяется одним шагом
    var sameTyping = last && last.field === field && now - last.time < 800;
    if (!sameTyping) {
      state.undo.push(state.snapshot);
      if (state.undo.length > UNDO_LIMIT) state.undo.shift();
    }
    state.redo = [];
    state.snapshot = takeSnapshot();
    // После вставки, удаления или переноса блока набор текста идёт новым шагом
    state.lastEdit = state.rendered ? null : { field: field, time: now };
    state.rendered = false;
    updateHistoryButtons();
  }

  function stepHistory(from, to) {
    if (!from.length) return;
    var before = state.snapshot;
    var snap = from.pop();
    to.push(before);
    state.snapshot = snap;
    el.title.value = snap.title;
    el.author.value = snap.author;
    el.date.value = snap.date;
    el.slug.value = snap.slug;
    state.slugManual = snap.slugManual;
    el.description.value = snap.description;
    if (snap.description) el.descWrap.hidden = false;
    state.blocks = cloneBlocks(snap.blocks);
    state.activeBlockIndex = null;
    hideFmtToolbar();
    autoResize(el.title);
    renderBlocks();
    state.rendered = false;
    state.dirty = true;
    setStatus("Есть несохранённые правки", false);
    saveDraftToStorage();
    updateHistoryButtons();
    showChangedBlock(before.blocks, snap.blocks);
  }

  // Показывает место, где что-то вернулось или исчезло
  function showChangedBlock(before, after) {
    var i = 0;
    while (
      i < before.length &&
      i < after.length &&
      JSON.stringify(before[i]) === JSON.stringify(after[i])
    ) {
      i++;
    }
    if (i === before.length && i === after.length) return;
    var index = Math.min(i, after.length - 1);
    state.activeBlockIndex = index;
    var wrap = el.blocks.children[index];
    wrap.scrollIntoView({ block: "nearest" });
    var editable = wrap.querySelector(".studio-editable, textarea");
    if (editable) focusEditableEnd(editable);
  }

  function undo() {
    stepHistory(state.undo, state.redo);
  }

  function redo() {
    stepHistory(state.redo, state.undo);
  }

  function markDirty() {
    recordHistory();
    state.dirty = true;
    setStatus("Есть несохранённые правки", false);
    saveDraftToStorage();
  }

  function insertPlainText(text) {
    if (!text) return;
    if (document.queryCommandSupported && document.queryCommandSupported("insertText")) {
      document.execCommand("insertText", false, text);
      return;
    }
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount) return;
    var range = sel.getRangeAt(0);
    range.deleteContents();
    var node = document.createTextNode(text);
    range.insertNode(node);
    range.setStartAfter(node);
    range.collapse(true);
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function focusEditableEnd(node) {
    if (!node) return;
    node.focus();
    if (node.tagName === "TEXTAREA" || node.tagName === "INPUT") {
      var len = node.value.length;
      node.setSelectionRange(len, len);
      return;
    }
    try {
      var range = document.createRange();
      range.selectNodeContents(node);
      range.collapse(false);
      var sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
    } catch (err) {
      // Ничего страшного
    }
  }

  function isRichText(blk) {
    return blk && (blk.type === "p" || blk.type === "blockquote" || blk.type === "aside");
  }

  function escapeText(text) {
    var box = document.createElement("div");
    box.textContent = text || "";
    return box.innerHTML;
  }

  function stripTags(html) {
    var doc = new DOMParser().parseFromString(html || "", "text/html");
    return doc.body.textContent || "";
  }

  // Делит содержимое поля по курсору; выделенное удаляется
  function splitAtCaret(node) {
    var sel = window.getSelection();
    if (!sel.rangeCount || !node.contains(sel.getRangeAt(0).startContainer)) {
      return { before: node.innerHTML, after: "" };
    }
    var range = sel.getRangeAt(0);
    range.deleteContents();
    var tail = document.createRange();
    tail.selectNodeContents(node);
    tail.setStart(range.startContainer, range.startOffset);
    var box = document.createElement("div");
    box.appendChild(tail.extractContents());
    // Пустые теги, оставшиеся после разреза ссылки или жирного текста
    [node, box].forEach(function (part) {
      if (!part.textContent) part.innerHTML = "";
    });
    return { before: node.innerHTML, after: box.innerHTML };
  }

  function isCaretAtStart(node) {
    var sel = window.getSelection();
    if (!sel.rangeCount || !sel.isCollapsed) return false;
    var range = sel.getRangeAt(0);
    if (!node.contains(range.startContainer)) return false;
    var head = document.createRange();
    head.selectNodeContents(node);
    head.setEnd(range.startContainer, range.startOffset);
    return head.toString().length === 0 && !head.cloneContents().querySelector("br");
  }

  // Ставит курсор после offset символов текста блока
  function focusBlockAt(index, offset) {
    var wrapper = el.blocks.children[index];
    var node = wrapper && wrapper.querySelector(".studio-editable");
    if (!node) return;
    node.focus();
    var range = document.createRange();
    range.selectNodeContents(node);
    range.collapse(true);
    var walker = document.createTreeWalker(node, NodeFilter.SHOW_TEXT);
    var left = offset;
    var textNode;
    while ((textNode = walker.nextNode())) {
      if (left <= textNode.length) {
        range.setStart(textNode, left);
        range.collapse(true);
        break;
      }
      left -= textNode.length;
    }
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(range);
  }

  function mergeWithPrevious(index) {
    var prev = state.blocks[index - 1];
    var cur = state.blocks[index];
    var prevIsHeading = prev && (prev.type === "h3" || prev.type === "h4");
    if (!prevIsHeading && !isRichText(prev)) return false;
    var curHtml = isRichText(cur) ? cur.html : escapeText(cur.text);
    var offset = (prevIsHeading ? prev.text || "" : stripTags(prev.html)).length;
    if (prevIsHeading) {
      prev.text = (prev.text || "") + stripTags(curHtml);
    } else {
      prev.html = (prev.html || "") + curHtml;
    }
    state.blocks.splice(index, 1);
    renderBlocks();
    focusBlockAt(index - 1, offset);
    markDirty();
    return true;
  }

  function focusBlock(index) {
    var wrapper = el.blocks.children[index];
    if (!wrapper) return;
    var target = wrapper.querySelector("[contenteditable='true'], textarea, input");
    if (target) focusEditableEnd(target);
  }

  function isElementEmpty(node) {
    var txt = (node.textContent || "").replace(/\u200B/g, "");
    return txt.length === 0 && !node.querySelector("img");
  }

  function createControls(index) {
    var box = document.createElement("div");
    box.className = "studio-block-controls";

    var up = document.createElement("button");
    up.type = "button";
    up.title = "Передвинуть выше";
    up.setAttribute("aria-label", "Переместить выше");
    up.textContent = "↑";
    up.disabled = index === 0;
    up.addEventListener("click", function () {
      if (index === 0) return;
      var tmp = state.blocks[index - 1];
      state.blocks[index - 1] = state.blocks[index];
      state.blocks[index] = tmp;
      renderBlocks();
      markDirty();
    });

    var down = document.createElement("button");
    down.type = "button";
    down.title = "Передвинуть ниже";
    down.setAttribute("aria-label", "Переместить ниже");
    down.textContent = "↓";
    down.disabled = index === state.blocks.length - 1;
    down.addEventListener("click", function () {
      if (index >= state.blocks.length - 1) return;
      var tmp = state.blocks[index + 1];
      state.blocks[index + 1] = state.blocks[index];
      state.blocks[index] = tmp;
      renderBlocks();
      markDirty();
    });

    var del = document.createElement("button");
    del.type = "button";
    del.title = "Удалить блок";
    del.setAttribute("aria-label", "Удалить блок");
    del.textContent = "×";
    del.addEventListener("click", function () {
      state.blocks.splice(index, 1);
      if (!state.blocks.length) {
        state.blocks.push(makeBlock("p"));
      }
      renderBlocks();
      focusBlock(Math.max(0, index - 1));
      markDirty();
    });

    box.appendChild(up);
    box.appendChild(down);
    box.appendChild(del);
    return box;
  }

  function bindTextEditable(node, index, blk, key, placeholder) {
    node.contentEditable = "true";
    node.classList.add("studio-editable");
    node.setAttribute("data-placeholder", placeholder);
    if (key === "html") {
      node.innerHTML = blk.html || "";
    } else {
      node.textContent = blk.text || "";
    }

    node.addEventListener("focus", function () {
      state.activeBlockIndex = index;
    });

    node.addEventListener("input", function () {
      if (key === "html") {
        blk.html = node.innerHTML;
      } else {
        blk.text = node.textContent || "";
      }
      markDirty();
    });

    node.addEventListener("paste", function (event) {
      var files = getClipboardImages(event);
      if (files.length) return; // обработается глобально
      event.preventDefault();
      var text = event.clipboardData ? event.clipboardData.getData("text/plain") : "";
      var parts = text.split(/\r?\n\s*\n|\r?\n/).filter(function (part) {
        return part.trim();
      });
      if (key !== "html" || parts.length < 2) {
        insertPlainText(key === "html" ? text : text.replace(/\s+/g, " "));
        return;
      }
      // Несколько абзацев: каждый становится отдельным блоком
      var halves = splitAtCaret(node);
      blk.html = halves.before + escapeText(parts[0]);
      var added = parts.slice(1).map(function (part) {
        return makeBlock("p", { html: escapeText(part) });
      });
      var last = added[added.length - 1];
      var caret = stripTags(last.html).length;
      last.html += halves.after;
      state.blocks.splice.apply(state.blocks, [index + 1, 0].concat(added));
      renderBlocks();
      focusBlockAt(index + added.length, caret);
      markDirty();
    });

    node.addEventListener("keydown", function (event) {
      if (event.isComposing) return;
      if (event.key === "Enter" && !event.shiftKey) {
        event.preventDefault();
        var halves = splitAtCaret(node);
        if (key === "html") {
          blk.html = halves.before;
        } else {
          blk.text = stripTags(halves.before);
        }
        state.blocks.splice(index + 1, 0, makeBlock("p", { html: halves.after }));
        renderBlocks();
        focusBlockAt(index + 1, 0);
        markDirty();
        return;
      }
      if (event.key === "Backspace" && isElementEmpty(node) && state.blocks.length > 1) {
        event.preventDefault();
        state.blocks.splice(index, 1);
        renderBlocks();
        focusBlock(Math.max(0, index - 1));
        markDirty();
        return;
      }
      if (event.key === "Backspace" && index > 0 && isCaretAtStart(node)) {
        if (mergeWithPrevious(index)) event.preventDefault();
        return;
      }
      if ((event.metaKey || event.ctrlKey) && key === "html") {
        var k = event.key.toLowerCase();
        if (k === "b") {
          event.preventDefault();
          applyFormat("bold");
        } else if (k === "i") {
          event.preventDefault();
          applyFormat("italic");
        } else if (k === "k") {
          event.preventDefault();
          showFmtToolbarForCurrentSelection(true);
        }
      }
    });
  }

  function isMedia(blk) {
    return (
      Boolean(blk) &&
      (blk.type === "figure" ||
        blk.type === "gallery" ||
        blk.type === "video" ||
        blk.type === "hr")
    );
  }

  // Щелчок между блоками ставит курсор: в пустой абзац рядом или в новый
  function writeAt(index) {
    var near = [index, index - 1].filter(function (i) {
      var blk = state.blocks[i];
      return blk && blk.type === "p" && !stripTags(blk.html).trim();
    });
    if (near.length) focusBlock(near[0]);
    else addBlock("p", index);
  }

  // Строка вставки рядом с фото: щелчок по ней ставит курсор
  function createInserter(index) {
    var box = document.createElement("div");
    box.className = "studio-inserter";
    box.title = "Щёлкните, чтобы писать здесь";
    box.addEventListener("click", function (event) {
      if (event.target === box) writeAt(index);
    });
    [
      ["p", "+ Текст"],
      ["figure", "+ Фото"],
    ].forEach(function (item) {
      var btn = document.createElement("button");
      btn.type = "button";
      btn.textContent = item[1];
      btn.addEventListener("click", function () {
        if (item[0] === "p") writeAt(index);
        else addBlock(item[0], index);
      });
      box.appendChild(btn);
    });
    return box;
  }

  function renderBlock(blk, index) {
    var wrap = document.createElement("div");
    wrap.className = "studio-block studio-block-" + blk.type;
    wrap.dataset.index = String(index);
    if (isMedia(blk) || isMedia(state.blocks[index - 1])) {
      wrap.classList.add("has-inserter");
      wrap.appendChild(createInserter(index));
    }
    wrap.addEventListener("focusin", function (event) {
      if (!event.target.closest(".studio-inserter")) state.activeBlockIndex = index;
    });
    wrap.addEventListener("keydown", function (event) {
      if (event.key !== "Enter" || event.isComposing) return;
      if (!event.target.classList.contains("studio-caption-input")) return;
      event.preventDefault();
      addBlock("p", index + 1);
    });
    wrap.appendChild(createControls(index));

    if (blk.type === "p") {
      var p = document.createElement("p");
      bindTextEditable(p, index, blk, "html", "Начните писать текст…");
      wrap.appendChild(p);
    } else if (blk.type === "h3" || blk.type === "h4") {
      var h = document.createElement(blk.type);
      bindTextEditable(
        h,
        index,
        blk,
        "text",
        blk.type === "h3" ? "Заголовок раздела" : "Подзаголовок"
      );
      wrap.appendChild(h);
    } else if (blk.type === "blockquote") {
      var bq = document.createElement("blockquote");
      var bqp = document.createElement("p");
      bindTextEditable(bqp, index, blk, "html", "Цитата");
      bq.appendChild(bqp);
      wrap.appendChild(bq);
    } else if (blk.type === "aside") {
      var aside = document.createElement("aside");
      bindTextEditable(aside, index, blk, "html", "Крупная вынесенная цитата");
      wrap.appendChild(aside);
    } else if (blk.type === "ul") {
      var ul = document.createElement("ul");
      ul.className = "studio-ul-editor";
      if (!Array.isArray(blk.items) || !blk.items.length) {
        blk.items = [""];
      }
      blk.items.forEach(function (itemHtml, itemIdx) {
        var li = document.createElement("li");
        li.contentEditable = "true";
        li.className = "studio-editable";
        li.setAttribute("data-placeholder", "Пункт списка");
        li.innerHTML = itemHtml || "";

        li.addEventListener("focus", function () {
          state.activeBlockIndex = index;
        });
        li.addEventListener("input", function () {
          blk.items[itemIdx] = li.innerHTML;
          markDirty();
        });
        li.addEventListener("paste", function (event) {
          var files = getClipboardImages(event);
          if (files.length) return;
          event.preventDefault();
          var text = event.clipboardData ? event.clipboardData.getData("text/plain") : "";
          insertPlainText(text);
        });
        li.addEventListener("keydown", function (event) {
          if (event.key === "Enter" && !event.shiftKey) {
            event.preventDefault();
            blk.items.splice(itemIdx + 1, 0, "");
            renderBlocks();
            var nextLi = el.blocks.children[index].querySelectorAll("li")[itemIdx + 1];
            focusEditableEnd(nextLi);
            markDirty();
          } else if (event.key === "Backspace" && isElementEmpty(li)) {
            event.preventDefault();
            if (blk.items.length > 1) {
              blk.items.splice(itemIdx, 1);
              renderBlocks();
              var prevLi =
                el.blocks.children[index].querySelectorAll("li")[Math.max(0, itemIdx - 1)];
              focusEditableEnd(prevLi);
            } else {
              state.blocks.splice(index, 1);
              if (!state.blocks.length) state.blocks.push(makeBlock("p"));
              renderBlocks();
              focusBlock(Math.max(0, index - 1));
            }
            markDirty();
          }
        });

        ul.appendChild(li);
      });
      wrap.appendChild(ul);
    } else if (blk.type === "pre") {
      var ta = document.createElement("textarea");
      ta.className = "studio-pre-editor";
      ta.placeholder = "Код или команда";
      ta.value = blk.code || "";
      ta.addEventListener("focus", function () {
        state.activeBlockIndex = index;
      });
      ta.addEventListener("input", function () {
        blk.code = ta.value;
        autoResize(ta);
        markDirty();
      });
      wrap.appendChild(ta);
      window.requestAnimationFrame(function () {
        autoResize(ta);
      });
    } else if (blk.type === "hr") {
      wrap.appendChild(document.createElement("hr"));
    } else if (blk.type === "figure") {
      wrap.appendChild(renderFigureEditor(blk, index));
    } else if (blk.type === "video") {
      wrap.appendChild(renderVideoEditor(blk));
    } else if (blk.type === "gallery") {
      wrap.appendChild(renderGalleryEditor(blk, index));
    }

    return wrap;
  }

  function renderVideoEditor(blk) {
    var box = document.createElement("div");
    box.className = "studio-figure-box";

    var fig = document.createElement("figure");
    var video = document.createElement("video");
    video.src = blk.src || "";
    video.autoplay = true;
    video.loop = true;
    video.muted = true;
    video.playsInline = true;
    video.controls = true;
    video.style.maxHeight = "460px";
    video.style.maxWidth = "100%";
    video.style.display = "block";
    video.style.margin = "0 auto";
    video.style.borderRadius = "4px";
    fig.appendChild(video);
    box.appendChild(fig);

    var cap = document.createElement("input");
    cap.type = "text";
    cap.className = "studio-caption-input";
    cap.placeholder = "Подпись под видео (необязательно)";
    cap.value = blk.caption || "";
    cap.addEventListener("input", function () {
      blk.caption = cap.value;
      markDirty();
    });
    box.appendChild(cap);

    return box;
  }

  function renderFigureEditor(blk, index) {
    var box = document.createElement("div");
    box.className = "studio-figure-box";

    var bar = document.createElement("div");
    bar.className = "studio-figure-toolbar";

    var wideBtn = document.createElement("button");
    wideBtn.type = "button";
    wideBtn.className = "studio-chip" + (blk.wide ? " is-active" : "");
    wideBtn.textContent = "Широкая";
    wideBtn.addEventListener("click", function () {
      blk.wide = !blk.wide;
      renderBlocks();
      markDirty();
    });

    var replaceBtn = document.createElement("button");
    replaceBtn.type = "button";
    replaceBtn.className = "studio-chip";
    replaceBtn.textContent = blk.src ? "Заменить фото" : "Выбрать фото";
    replaceBtn.addEventListener("click", function () {
      openFilePicker(function (urls) {
        if (!urls.length) return;
        blk.src = urls[0];
        renderBlocks();
        markDirty();
      }, false);
    });

    bar.appendChild(wideBtn);
    bar.appendChild(replaceBtn);
    box.appendChild(bar);

    var fig = document.createElement("figure");
    if (blk.src) {
      var img = document.createElement("img");
      img.src = blk.src;
      img.alt = blk.alt || blk.caption || "";
      fig.appendChild(img);
    } else {
      var placeholder = document.createElement("div");
      placeholder.style.padding = "28px 16px";
      placeholder.style.textAlign = "center";
      placeholder.style.color = "var(--muted)";
      placeholder.style.fontFamily =
        '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      placeholder.style.fontSize = "14px";
      placeholder.textContent = "Нажмите «Выбрать фото» или перетащите картинку сюда";
      fig.appendChild(placeholder);
    }
    box.appendChild(fig);

    var cap = document.createElement("input");
    cap.type = "text";
    cap.className = "studio-caption-input";
    cap.placeholder = "Подпись под картинкой (необязательно)";
    cap.value = blk.caption || "";
    cap.addEventListener("input", function () {
      blk.caption = cap.value;
      markDirty();
    });
    box.appendChild(cap);

    return box;
  }

  function renderGalleryEditor(blk, index) {
    var box = document.createElement("div");
    box.className = "studio-figure-box";
    box.dataset.galleryIndex = String(index);

    var bar = document.createElement("div");
    bar.className = "studio-figure-toolbar";

    var col2 = document.createElement("button");
    col2.type = "button";
    col2.className = "studio-chip" + (blk.cols !== 3 ? " is-active" : "");
    col2.textContent = "2 кол.";
    col2.addEventListener("click", function () {
      blk.cols = 2;
      renderBlocks();
      markDirty();
    });

    var col3 = document.createElement("button");
    col3.type = "button";
    col3.className = "studio-chip" + (blk.cols === 3 ? " is-active" : "");
    col3.textContent = "3 кол.";
    col3.addEventListener("click", function () {
      blk.cols = 3;
      renderBlocks();
      markDirty();
    });

    var addBtn = document.createElement("button");
    addBtn.type = "button";
    addBtn.className = "studio-chip";
    addBtn.textContent = "+ Фото";
    addBtn.addEventListener("click", function () {
      openFilePicker(function (urls) {
        urls.forEach(function (url) {
          blk.images.push({ src: url, alt: "" });
        });
        renderBlocks();
        markDirty();
      }, true);
    });

    bar.appendChild(col2);
    bar.appendChild(col3);
    bar.appendChild(addBtn);
    box.appendChild(bar);

    var fig = document.createElement("figure");
    fig.className = blk.cols === 3 ? "gallery cols-3" : "gallery";

    if (Array.isArray(blk.images) && blk.images.length) {
      var grid = document.createElement("div");
      grid.className = "gallery-grid";
      blk.images.forEach(function (im, imgIdx) {
        var cell = document.createElement("div");
        cell.className = "studio-gallery-item";
        var img = document.createElement("img");
        img.src = im.src;
        img.alt = im.alt || "";
        var rm = document.createElement("button");
        rm.type = "button";
        rm.className = "studio-gallery-remove";
        rm.setAttribute("aria-label", "Убрать фото из галереи");
        rm.textContent = "×";
        rm.addEventListener("click", function () {
          blk.images.splice(imgIdx, 1);
          renderBlocks();
          markDirty();
        });
        cell.appendChild(img);
        cell.appendChild(rm);
        grid.appendChild(cell);
      });
      fig.appendChild(grid);
    } else {
      var empty = document.createElement("div");
      empty.style.padding = "28px 16px";
      empty.style.textAlign = "center";
      empty.style.color = "var(--muted)";
      empty.style.fontFamily =
        '"Inter", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif';
      empty.style.fontSize = "14px";
      empty.textContent = "Перетащите сюда несколько фото или нажмите «+ Фото»";
      fig.appendChild(empty);
    }
    box.appendChild(fig);

    var cap = document.createElement("input");
    cap.type = "text";
    cap.className = "studio-caption-input";
    cap.placeholder = "Общая подпись для галереи (необязательно)";
    cap.value = blk.caption || "";
    cap.addEventListener("input", function () {
      blk.caption = cap.value;
      markDirty();
    });
    box.appendChild(cap);

    // Перетаскивание фото прямо в конкретную галерею
    box.addEventListener("dragover", function (event) {
      if (!hasImageDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      box.classList.add("is-drag-over");
    });
    box.addEventListener("dragleave", function () {
      box.classList.remove("is-drag-over");
    });
    box.addEventListener("drop", function (event) {
      if (!hasImageDrag(event)) return;
      event.preventDefault();
      event.stopPropagation();
      box.classList.remove("is-drag-over");
      state.dragCounter = 0;
      el.dropOverlay.hidden = true;
      var files = filterImageFiles(event.dataTransfer && event.dataTransfer.files);
      if (!files.length) return;
      uploadFiles(files).then(function (urls) {
        if (!urls.length) return;
        urls.forEach(function (url) {
          blk.images.push({ src: url, alt: "" });
        });
        renderBlocks();
        markDirty();
      });
    });

    return box;
  }

  function renderBlocks() {
    state.lastEdit = null;
    state.rendered = true;
    el.blocks.innerHTML = "";
    state.blocks.forEach(function (blk, idx) {
      el.blocks.appendChild(renderBlock(blk, idx));
    });
  }

  function openFilePicker(callback, multiple) {
    state.pendingFileAction = callback;
    el.filePicker.multiple = Boolean(multiple);
    el.filePicker.value = "";
    el.filePicker.click();
  }

  function filterImageFiles(fileList) {
    if (!fileList) return [];
    return Array.prototype.filter.call(fileList, function (f) {
      return f && f.type && f.type.indexOf("image/") === 0;
    });
  }

  function hasImageDrag(event) {
    if (!event.dataTransfer) return false;
    var types = event.dataTransfer.types;
    if (!types) return false;
    for (var i = 0; i < types.length; i++) {
      if (types[i] === "Files") return true;
    }
    return false;
  }

  function getClipboardImages(event) {
    var cd = event.clipboardData;
    if (!cd) return [];
    // Word и браузеры кладут рядом с текстом его картинку: важнее текст
    if ((cd.getData("text/plain") || "").trim()) return [];
    var files = [];
    if (cd.items) {
      for (var i = 0; i < cd.items.length; i++) {
        var item = cd.items[i];
        if (item.kind === "file" && item.type && item.type.indexOf("image/") === 0) {
          var f = item.getAsFile();
          if (f) files.push(f);
        }
      }
    } else if (cd.files) {
      files = filterImageFiles(cd.files);
    }
    return files;
  }

  function readFileAsDataUrl(file) {
    return new Promise(function (resolve, reject) {
      var reader = new FileReader();
      reader.onload = function () {
        resolve(String(reader.result || ""));
      };
      reader.onerror = function () {
        reject(new Error("Не удалось прочитать файл"));
      };
      reader.readAsDataURL(file);
    });
  }

  function uploadFiles(files) {
    if (!state.online) {
      setStatus("Сначала войдите в редактор", true);
      return Promise.resolve([]);
    }
    if (state.mode === "github") {
      setStatus("Подготовка фото…", false);
      return Promise.all(
        files.map(function (file) {
          return window.TLGitHubAdapter.stageFile(file);
        })
      )
        .then(function (urls) {
          setStatus("Фото добавлено (улетит при публикации)", false);
          return urls;
        })
        .catch(function (err) {
          setStatus(err.message || "Ошибка чтения фото", true);
          return [];
        });
    }
    setStatus("Загрузка фото…", false);
    var urls = [];
    var chain = Promise.resolve();
    files.forEach(function (file) {
      chain = chain
        .then(function () {
          return readFileAsDataUrl(file);
        })
        .then(function (dataUrl) {
          return fetch("/api/upload", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              dataUrl: dataUrl,
              filename: file.name || "image.png",
            }),
          });
        })
        .then(function (res) {
          return res.json();
        })
        .then(function (data) {
          if (!data.ok) {
            throw new Error(data.error || "Ошибка загрузки фото");
          }
          urls.push(data.url);
        });
    });

    return chain
      .then(function () {
        setStatus("Фото загружено", false);
        return urls;
      })
      .catch(function (err) {
        setStatus(err.message || "Ошибка загрузки", true);
        return urls;
      });
  }

  function insertImagesAsBlock(urls, afterIndex) {
    if (!urls.length) return;
    var insertAt =
      typeof afterIndex === "number"
        ? Math.min(state.blocks.length, afterIndex + 1)
        : state.blocks.length;

    if (urls.length === 1) {
      state.blocks.splice(insertAt, 0, makeBlock("figure", { src: urls[0] }));
    } else {
      var cols = urls.length >= 3 ? 3 : 2;
      var imgs = urls.map(function (u) {
        return { src: u, alt: "" };
      });
      state.blocks.splice(insertAt, 0, makeBlock("gallery", { cols: cols, images: imgs }));
    }
    renderBlocks();
    markDirty();
  }

  // Новые блоки встают после того, где стоял курсор
  function getInsertIndex() {
    var active = state.activeBlockIndex;
    return typeof active === "number" && active < state.blocks.length
      ? active + 1
      : state.blocks.length;
  }

  function addBlock(type, at) {
    var insertAt = typeof at === "number" ? at : getInsertIndex();
    if (type === "figure") {
      openFilePicker(function (urls) {
        if (!urls.length) return;
        insertImagesAsBlock([urls[0]], insertAt - 1);
      }, false);
      return;
    }
    if (type === "gallery") {
      openFilePicker(function (urls) {
        if (!urls.length) return;
        var cols = urls.length >= 3 ? 3 : 2;
        var imgs = urls.map(function (u) {
          return { src: u, alt: "" };
        });
        state.blocks.splice(insertAt, 0, makeBlock("gallery", { cols: cols, images: imgs }));
        renderBlocks();
        markDirty();
      }, true);
      return;
    }
    var blk = makeBlock(type);
    state.blocks.splice(insertAt, 0, blk);
    renderBlocks();
    state.activeBlockIndex = insertAt;
    focusBlock(insertAt);
    markDirty();
  }

  /* Форматирование выделенного текста */
  function hideFmtToolbar() {
    el.fmtToolbar.hidden = true;
    el.fmtButtons.hidden = false;
    el.fmtLinkForm.hidden = true;
    state.savedSelectionRange = null;
  }

  function isSelectionInFormattable() {
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return null;
    var node = sel.anchorNode;
    var elem = node && node.nodeType === 1 ? node : node ? node.parentElement : null;
    if (!elem) return null;
    var editable = elem.closest(".studio-editable");
    if (!editable) return null;
    if (editable.tagName === "H3" || editable.tagName === "H4") return null;
    return sel;
  }

  function showFmtToolbarForCurrentSelection(openLinkMode) {
    var sel = isSelectionInFormattable();
    if (!sel) {
      if (!openLinkMode) hideFmtToolbar();
      return;
    }
    var range = sel.getRangeAt(0);
    var rect = range.getBoundingClientRect();
    if (!rect || (rect.width === 0 && rect.height === 0)) {
      hideFmtToolbar();
      return;
    }
    state.savedSelectionRange = range.cloneRange();
    el.fmtToolbar.style.left =
      Math.max(90, Math.min(window.innerWidth - 90, rect.left + rect.width / 2)) + "px";
    el.fmtToolbar.style.top = Math.max(56, rect.top - 10) + "px";
    el.fmtToolbar.hidden = false;
    if (openLinkMode) {
      el.fmtButtons.hidden = true;
      el.fmtLinkForm.hidden = false;
      el.fmtLinkInput.value = getSelectedLinkUrl();
      el.fmtLinkInput.focus();
    } else {
      el.fmtButtons.hidden = false;
      el.fmtLinkForm.hidden = true;
    }
  }

  function syncBlockFromDom(node) {
    if (!node) return;
    var wrap = node.closest ? node.closest(".studio-block") : null;
    if (!wrap) return;
    var idx = Number(wrap.dataset.index);
    var blk = state.blocks[idx];
    if (!blk) return;
    if (blk.type === "ul") {
      var items = wrap.querySelectorAll("li");
      blk.items = Array.prototype.map.call(items, function (li) {
        return li.innerHTML;
      });
    } else if (blk.type === "p" || blk.type === "blockquote" || blk.type === "aside") {
      var editable = wrap.querySelector(".studio-editable");
      if (editable) blk.html = editable.innerHTML;
    }
    state.lastEdit = null;
    markDirty();
    state.lastEdit = null;
  }

  function restoreSavedSelection() {
    if (!state.savedSelectionRange) return false;
    var sel = window.getSelection();
    sel.removeAllRanges();
    sel.addRange(state.savedSelectionRange);
    return true;
  }

  function getSelectedLink() {
    var range = state.savedSelectionRange;
    if (!range) return null;
    var node = range.commonAncestorContainer;
    var elem = node.nodeType === 1 ? node : node.parentElement;
    var link = elem && elem.closest(".studio-editable a");
    if (link) return link;
    var links = elem ? elem.querySelectorAll("a") : [];
    return (
      Array.prototype.find.call(links, function (a) {
        return range.intersectsNode(a);
      }) || null
    );
  }

  function getSelectedLinkUrl() {
    var link = getSelectedLink();
    return link ? link.getAttribute("href") || "" : "";
  }

  function applyFormat(fmt) {
    if (fmt === "link") {
      el.fmtButtons.hidden = true;
      el.fmtLinkForm.hidden = false;
      el.fmtLinkInput.value = getSelectedLinkUrl() || "https://";
      el.fmtLinkInput.focus();
      el.fmtLinkInput.setSelectionRange(el.fmtLinkInput.value.length, el.fmtLinkInput.value.length);
      return;
    }
    restoreSavedSelection();
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) return;
    var range = sel.getRangeAt(0);
    var anchor = range.commonAncestorContainer;

    if (fmt === "bold") {
      document.execCommand("bold");
    } else if (fmt === "italic") {
      document.execCommand("italic");
    } else if (fmt === "code") {
      var selectedText = range.toString();
      var codeEl = document.createElement("code");
      codeEl.textContent = selectedText;
      range.deleteContents();
      range.insertNode(codeEl);
      range.setStartAfter(codeEl);
      range.collapse(true);
      sel.removeAllRanges();
      sel.addRange(range);
    }
    syncBlockFromDom(anchor.nodeType === 1 ? anchor : anchor.parentElement);
    hideFmtToolbar();
  }

  function applyLinkFormat() {
    var url = (el.fmtLinkInput.value || "").trim();
    var existing = getSelectedLink();
    if (existing) {
      // Пустой адрес убирает ссылку, новый заменяет прежний
      if (url && !/^https?:\/\/\S|^mailto:/i.test(url)) {
        el.fmtLinkInput.focus();
        return;
      }
      var parent = existing.parentElement;
      if (url) {
        existing.setAttribute("href", url);
      } else {
        while (existing.firstChild) parent.insertBefore(existing.firstChild, existing);
        parent.removeChild(existing);
      }
      syncBlockFromDom(parent);
      hideFmtToolbar();
      return;
    }
    if (!url || !/^https?:\/\/|^mailto:/i.test(url)) {
      el.fmtLinkInput.focus();
      return;
    }
    restoreSavedSelection();
    var sel = window.getSelection();
    if (!sel || !sel.rangeCount || sel.isCollapsed) {
      hideFmtToolbar();
      return;
    }
    var range = sel.getRangeAt(0);
    var anchor = range.commonAncestorContainer;
    var a = document.createElement("a");
    a.href = url;
    a.target = "_blank";
    a.rel = "noopener";
    try {
      range.surroundContents(a);
    } catch (err) {
      var frag = range.extractContents();
      a.appendChild(frag);
      range.insertNode(a);
    }
    syncBlockFromDom(anchor.nodeType === 1 ? anchor : anchor.parentElement);
    hideFmtToolbar();
  }

  /* Панель «Мои статьи» */
  function setDrawerOpen(open) {
    el.drawer.hidden = !open;
    el.drawerBackdrop.hidden = !open;
    el.btnPosts.setAttribute("aria-expanded", String(open));
  }

  function renderPostsDrawer() {
    if (state.mode === "github" && state.ghAuth) {
      el.repoNote.textContent = state.pagesBaseUrl
        ? "Режим GitHub Pages: " + state.pagesBaseUrl
        : "GitHub: " + state.ghAuth.owner + "/" + state.ghAuth.repo;
      el.drawerFooter.hidden = false;
    } else if (state.hasRemote) {
      el.repoNote.textContent = state.pagesBaseUrl
        ? "GitHub Pages подключён: " + state.pagesBaseUrl
        : "GitHub-репозиторий подключён.";
      el.drawerFooter.hidden = true;
    } else {
      el.repoNote.textContent =
        "GitHub Pages пока не подключён — кнопка «Опубликовать» сохраняет статьи локально.";
      el.drawerFooter.hidden = true;
    }

    el.postsList.innerHTML = "";
    if (!state.posts.length) {
      var empty = document.createElement("li");
      empty.style.color = "var(--muted)";
      empty.style.fontSize = "14px";
      empty.textContent = "Пока нет опубликованных статей.";
      el.postsList.appendChild(empty);
      return;
    }

    state.posts.forEach(function (post) {
      var li = document.createElement("li");

      var titleEl = document.createElement("span");
      titleEl.className = "studio-post-item-title";
      titleEl.textContent = post.title;

      var metaEl = document.createElement("span");
      metaEl.className = "studio-post-item-meta";
      metaEl.textContent = post.dateHuman + " · posts/" + post.slug + "/";

      var actions = document.createElement("div");
      actions.className = "studio-post-item-actions";

      var openBtn = document.createElement("button");
      openBtn.type = "button";
      openBtn.className = "studio-btn";
      openBtn.textContent = "Открыть";
      openBtn.addEventListener("click", function () {
        if (!confirmDiscard()) return;
        loadPost(post.slug);
        setDrawerOpen(false);
      });

      var viewLink = document.createElement("a");
      viewLink.className = "studio-btn";
      viewLink.href = "../posts/" + encodeURIComponent(post.slug) + "/";
      viewLink.target = "_blank";
      viewLink.rel = "noopener";
      viewLink.textContent = "Просмотр";

      var delBtn = document.createElement("button");
      delBtn.type = "button";
      delBtn.className = "studio-btn studio-btn-danger";
      delBtn.textContent = "Удалить";
      delBtn.addEventListener("click", function () {
        if (!window.confirm("Удалить статью «" + post.title + "» вместе с её картинками?")) {
          return;
        }
        deletePost(post.slug);
      });

      actions.appendChild(openBtn);
      actions.appendChild(viewLink);
      actions.appendChild(delBtn);

      li.appendChild(titleEl);
      li.appendChild(metaEl);
      li.appendChild(actions);
      el.postsList.appendChild(li);
    });
  }

  // Куда ведёт «Выйти»: в открытую статью или к списку
  function updateExitLink() {
    var slug = state.editingExistingSlug;
    el.btnExit.href = slug ? "../posts/" + encodeURIComponent(slug) + "/" : "../";
    el.btnExit.textContent = slug ? "← К статье" : "← Все статьи";
  }

  function confirmDiscard() {
    return (
      !state.dirty ||
      !state.editingExistingSlug ||
      window.confirm("Есть несохранённые правки. Уйти без сохранения?")
    );
  }

  function hasContent() {
    return (
      Boolean(el.title.value.trim()) ||
      state.blocks.some(function (blk) {
        return JSON.stringify(blk) !== JSON.stringify(makeBlock(blk.type));
      })
    );
  }

  function newPost(skipConfirm) {
    if (!skipConfirm && hasContent()) {
      if (!window.confirm("Начать новую статью? Несохранённый черновик будет очищен.")) {
        return;
      }
    }
    state.editingExistingSlug = null;
    state.rev = "";
    state.activeBlockIndex = null;
    state.dirty = false;
    state.slugManual = false;
    updateExitLink();
    el.title.value = "";
    el.author.value = "Яна";
    el.date.value = todayIso();
    el.slug.value = "";
    el.description.value = "";
    el.descWrap.hidden = true;
    state.blocks = [makeBlock("p")];
    autoResize(el.title);
    renderBlocks();
    clearDraftStorage();
    resetHistory();
    setStatus("Черновик", false);
    el.title.focus();
  }

  function applyLoadedPost(post) {
    state.editingExistingSlug = post.slug;
    state.rev = post.rev || "";
    state.activeBlockIndex = null;
    state.dirty = false;
    updateExitLink();
    state.slugManual = true;
    el.title.value = post.title || "";
    el.author.value = post.author || "Яна";
    el.date.value = post.dateIso || todayIso();
    el.slug.value = post.slug;
    el.description.value = post.description || "";
    el.descWrap.hidden = !post.description;
    state.blocks =
      Array.isArray(post.blocks) && post.blocks.length ? post.blocks : [makeBlock("p")];
    autoResize(el.title);
    renderBlocks();
    resetHistory();
    setStatus("Открыта: posts/" + post.slug, false);
  }

  function loadPost(slug) {
    setStatus("Загрузка…", false);
    if (state.mode === "github" && state.ghAuth) {
      window.TLGitHubAdapter.loadPost(state.ghAuth, slug)
        .then(applyLoadedPost)
        .catch(function (err) {
          setStatus(err.message || "Ошибка загрузки", true);
        });
      return;
    }
    fetch("/api/post?slug=" + encodeURIComponent(slug))
      .then(function (res) {
        return res.json();
      })
      .then(function (data) {
        if (!data.ok || !data.post) {
          throw new Error(data.error || "Не удалось загрузить статью");
        }
        applyLoadedPost(data.post);
        if (data.siteIsNewer) warnSiteIsNewer();
      })
      .catch(function (err) {
        setStatus(err.message || "Ошибка загрузки", true);
      });
  }

  function warnSiteIsNewer() {
    setStatus("На сайте есть более новая версия этой статьи", true);
  }

  // Возврат на вкладку редактора на Маке: забираем правки с сайта и из бота
  function pullFreshPost() {
    var slug = state.editingExistingSlug;
    if (state.mode !== "local" || !slug || document.hidden || state.pulling) return;
    state.pulling = true;
    fetch("/api/post?slug=" + encodeURIComponent(slug))
      .then(function (res) {
        return res.json();
      })
      .then(function (data) {
        if (!data.ok || state.saving || state.editingExistingSlug !== slug) return;
        if (data.post.rev === state.rev) {
          if (data.siteIsNewer) warnSiteIsNewer();
          return;
        }
        if (state.dirty) {
          warnSiteIsNewer();
          return;
        }
        var scroll = window.scrollY;
        applyLoadedPost(data.post);
        window.scrollTo(0, scroll);
        setStatus("Подтянуты свежие правки", false);
      })
      .catch(function () {
        // Сервер выключен: сообщит кнопка «Сохранить»
      })
      .finally(function () {
        state.pulling = false;
      });
  }

  function deletePost(slug) {
    if (state.mode === "github" && state.ghAuth) {
      setStatus("Удаление…", false);
      window.TLGitHubAdapter.deletePost(state.ghAuth, slug)
        .then(function (data) {
          state.posts = data.posts || [];
          renderPostsDrawer();
          if (state.editingExistingSlug === slug) {
            newPost(true);
          }
          setStatus("Статья удалена из GitHub", false);
        })
        .catch(function (err) {
          setStatus(err.message || "Ошибка удаления", true);
        });
      return;
    }
    fetch("/api/delete", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ slug: slug }),
    })
      .then(function (res) {
        return res.json();
      })
      .then(function (data) {
        if (!data.ok) {
          throw new Error(data.error || "Ошибка удаления");
        }
        state.posts = data.posts || [];
        renderPostsDrawer();
        if (state.editingExistingSlug === slug) {
          newPost(true);
        }
        setStatus("Статья удалена", false);
      })
      .catch(function (err) {
        setStatus(err.message || "Ошибка удаления", true);
      });
  }

  function showToast(title, message, localUrl, publicUrl) {
    el.toastTitle.textContent = title;
    el.toastMessage.textContent = message;
    el.toastLocalLink.href = localUrl || "#";
    if (publicUrl) {
      state.lastToastCopyUrl = publicUrl;
      el.toastCopyBtn.hidden = false;
      el.toastCopyBtn.textContent = "Скопировать ссылку";
      el.toastShareLink.href =
        "https://t.me/share/url?url=" + encodeURIComponent(publicUrl);
      el.toastShareLink.hidden = false;
    } else {
      el.toastShareLink.hidden = true;
      state.lastToastCopyUrl = "";
      el.toastCopyBtn.hidden = true;
    }
    el.toast.hidden = false;
  }

  function saveOrPublish(wantPush, force) {
    if (!state.online) {
      setStatus("Сначала войдите в редактор", true);
      return;
    }
    var title = (el.title.value || "").trim();
    if (!hasContent()) {
      setStatus("Статья пока пустая", true);
      return;
    }
    var slug = (el.slug.value || "").trim().toLowerCase();
    if (!slug) {
      slug = transliterate(title) || "post-" + Math.floor(Date.now() / 1000);
      el.slug.value = slug;
    }
    if (!/^[a-z0-9-]+$/.test(slug)) {
      setStatus("Slug: только латиница, цифры и дефис", true);
      el.slug.focus();
      return;
    }

    var payload = {
      slug: slug,
      title: title,
      author: (el.author.value || "").trim() || "Яна",
      dateIso: el.date.value || todayIso(),
      description: (el.description.value || "").trim(),
      blocks: state.blocks,
      push: Boolean(wantPush),
      baseRev: slug === state.editingExistingSlug ? state.rev : "",
      force: force === true,
    };
    state.saving = true;

    el.btnSave.disabled = true;
    el.btnPublish.disabled = true;
    setStatus(state.mode === "github" || wantPush ? "Публикация…" : "Сохранение…", false);

    var reqPromise =
      state.mode === "github" && state.ghAuth
        ? window.TLGitHubAdapter.publishPost(state.ghAuth, payload)
        : fetch("/api/publish", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload),
          }).then(function (res) {
            return res.json();
          });

    var retry = false;
    reqPromise
      .then(function (data) {
        if (data.conflict) {
          setStatus("Не сохранено: статью изменили в другом месте", true);
          retry = window.confirm(
            "Статья с этим адресом уже есть в другой, возможно более новой версии " +
              "(с сайта, из бота или из другой вкладки).\n\n" +
              "ОК: заменить её тем, что сейчас на экране.\nОтмена: пока ничего не сохранять."
          );
          return;
        }
        if (!data.ok) {
          throw new Error(data.error || "Ошибка сохранения");
        }
        state.editingExistingSlug = data.slug;
        state.rev = data.rev || "";
        state.dirty = false;
        updateExitLink();
        state.slugManual = true;
        state.posts = data.posts || state.posts;
        renderPostsDrawer();
        clearDraftStorage();

        if (data.pushed && data.publicUrl) {
          setStatus("Опубликовано", false);
          showToast(
            "Опубликовано на GitHub Pages",
            data.publicUrl + " (откроется через 30–60 секунд)",
            data.localUrl,
            data.publicUrl
          );
        } else {
          setStatus("Сохранено локально", false);
          showToast(
            wantPush ? "Статья сохранена" : "Сохранено",
            data.pushMessage || "Файл обновлён: " + data.localUrl,
            data.localUrl,
            data.publicUrl || ""
          );
        }
      })
      .catch(function (err) {
        setStatus(err.message || "Ошибка публикации", true);
      })
      .finally(function () {
        state.saving = false;
        el.btnSave.disabled = false;
        el.btnPublish.disabled = false;
        if (retry) saveOrPublish(wantPush, true);
      });
  }

  function isEditorTarget(node) {
    return (
      node === document.body ||
      el.editorRoot.contains(node) ||
      node === el.btnUndo ||
      node === el.btnRedo
    );
  }

  function bindEvents() {
    window.addEventListener("focus", pullFreshPost);
    document.addEventListener("visibilitychange", pullFreshPost);

    // Щелчок по пустому промежутку между блоками
    el.blocks.addEventListener("click", function (event) {
      var target = event.target;
      if (target !== el.blocks && !target.classList.contains("studio-block")) return;
      var index = Array.prototype.filter.call(el.blocks.children, function (wrap) {
        var box = wrap.getBoundingClientRect();
        return event.clientY > box.top + box.height / 2;
      }).length;
      if (isMedia(state.blocks[index]) || isMedia(state.blocks[index - 1])) writeAt(index);
    });

    el.title.addEventListener("input", function () {
      autoResize(el.title);
      if (!state.slugManual) {
        el.slug.value = transliterate(el.title.value);
      }
      markDirty();
    });

    el.title.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        focusBlock(0);
      }
    });

    el.slug.addEventListener("input", function () {
      state.slugManual = true;
      el.slug.value = el.slug.value.toLowerCase().replace(/[^a-z0-9-]/g, "");
      markDirty();
    });

    el.author.addEventListener("input", markDirty);
    el.date.addEventListener("change", markDirty);
    el.description.addEventListener("input", markDirty);

    el.btnToggleDesc.addEventListener("click", function () {
      el.descWrap.hidden = !el.descWrap.hidden;
      if (!el.descWrap.hidden) el.description.focus();
    });

    el.btnExit.addEventListener("click", function (event) {
      if (!confirmDiscard()) {
        event.preventDefault();
        return;
      }
      state.dirty = false;
    });
    window.addEventListener("beforeunload", function (event) {
      if (state.dirty && state.editingExistingSlug) {
        event.preventDefault();
        event.returnValue = "";
      }
    });

    el.btnPosts.addEventListener("click", function () {
      setDrawerOpen(el.drawer.hidden);
    });
    el.btnCloseDrawer.addEventListener("click", function () {
      setDrawerOpen(false);
    });
    el.drawerBackdrop.addEventListener("click", function () {
      setDrawerOpen(false);
    });
    el.btnNew.addEventListener("click", function () {
      newPost(false);
    });
    el.btnUndo.addEventListener("click", undo);
    el.btnRedo.addEventListener("click", redo);
    document.addEventListener("keydown", function (event) {
      if (!(event.metaKey || event.ctrlKey) || event.altKey) return;
      // code, а не key: в русской раскладке на этой клавише «я»
      if (event.code !== "KeyZ" && event.key.toLowerCase() !== "z") return;
      if (el.editorRoot.hidden || !isEditorTarget(event.target)) return;
      event.preventDefault();
      if (event.shiftKey) redo();
      else undo();
    });
    // «Отменить» из меню браузера или жестом на телефоне
    document.addEventListener("beforeinput", function (event) {
      if (event.inputType !== "historyUndo" && event.inputType !== "historyRedo") return;
      if (!event.cancelable || !isEditorTarget(event.target)) return;
      event.preventDefault();
      if (event.inputType === "historyRedo") redo();
      else undo();
    });
    el.btnSave.addEventListener("click", function () {
      saveOrPublish(false);
    });
    el.btnPublish.addEventListener("click", function () {
      saveOrPublish(true);
    });

    el.toastClose.addEventListener("click", function () {
      el.toast.hidden = true;
    });
    el.toastShareLink.addEventListener("click", function (event) {
      var tg = window.Telegram && window.Telegram.WebApp;
      if (tg && tg.initData && tg.openTelegramLink) {
        event.preventDefault();
        tg.openTelegramLink(el.toastShareLink.href);
      }
    });
    el.toastCopyBtn.addEventListener("click", function () {
      if (!state.lastToastCopyUrl) return;
      if (navigator.clipboard && navigator.clipboard.writeText) {
        navigator.clipboard.writeText(state.lastToastCopyUrl).then(function () {
          el.toastCopyBtn.textContent = "Скопировано";
        });
      }
    });

    document.querySelectorAll("[data-add]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        addBlock(btn.getAttribute("data-add"));
      });
    });

    el.filePicker.addEventListener("change", function () {
      var files = filterImageFiles(el.filePicker.files);
      var cb = state.pendingFileAction;
      state.pendingFileAction = null;
      if (!files.length || !cb) return;
      uploadFiles(files).then(function (urls) {
        if (urls.length) cb(urls);
      });
    });

    // Глобальный Drag & Drop
    window.addEventListener("dragenter", function (event) {
      if (!hasImageDrag(event)) return;
      event.preventDefault();
      state.dragCounter++;
      el.dropOverlay.hidden = false;
    });
    window.addEventListener("dragover", function (event) {
      if (!hasImageDrag(event)) return;
      event.preventDefault();
    });
    window.addEventListener("dragleave", function (event) {
      if (!hasImageDrag(event)) return;
      state.dragCounter = Math.max(0, state.dragCounter - 1);
      if (state.dragCounter === 0) {
        el.dropOverlay.hidden = true;
      }
    });
    window.addEventListener("drop", function (event) {
      if (!hasImageDrag(event)) return;
      event.preventDefault();
      state.dragCounter = 0;
      el.dropOverlay.hidden = true;
      var files = filterImageFiles(event.dataTransfer && event.dataTransfer.files);
      if (!files.length) return;
      uploadFiles(files).then(function (urls) {
        insertImagesAsBlock(urls, state.activeBlockIndex);
      });
    });

    // Глобальная вставка изображений (Cmd+V)
    document.addEventListener("paste", function (event) {
      var files = getClipboardImages(event);
      if (!files.length) return;
      event.preventDefault();
      uploadFiles(files).then(function (urls) {
        insertImagesAsBlock(urls, state.activeBlockIndex);
      });
    });

    // Плавающая панель форматирования
    document.addEventListener("selectionchange", function () {
      if (!el.fmtLinkForm.hidden) return;
      window.requestAnimationFrame(function () {
        showFmtToolbarForCurrentSelection(false);
      });
    });
    el.fmtToolbar.addEventListener("mousedown", function (event) {
      if (event.target.tagName !== "INPUT") {
        event.preventDefault();
      }
    });
    el.fmtButtons.querySelectorAll("[data-fmt]").forEach(function (btn) {
      btn.addEventListener("click", function () {
        applyFormat(btn.getAttribute("data-fmt"));
      });
    });
    el.fmtLinkApply.addEventListener("click", applyLinkFormat);
    el.fmtLinkCancel.addEventListener("click", hideFmtToolbar);
    el.fmtLinkInput.addEventListener("keydown", function (event) {
      if (event.key === "Enter") {
        event.preventDefault();
        applyLinkFormat();
      } else if (event.key === "Escape") {
        event.preventDefault();
        hideFmtToolbar();
      }
    });

    document.addEventListener("keydown", function (event) {
      if (event.key === "Escape") {
        if (!el.drawer.hidden) setDrawerOpen(false);
        if (!el.fmtToolbar.hidden) hideFmtToolbar();
      }
      if ((event.metaKey || event.ctrlKey) && event.key.toLowerCase() === "s") {
        event.preventDefault();
        if (state.mode === "local") {
          saveOrPublish(false);
        } else if (state.online) {
          saveDraftToStorage();
          setStatus("Черновик сохранён в браузере", false);
        }
      }
    });

    el.ghAuthForm.addEventListener("submit", function (event) {
      event.preventDefault();
      var candidate = {
        owner: (el.ghOwner.value || "").trim(),
        repo: (el.ghRepo.value || "").trim(),
        branch: (el.ghBranch.value || "").trim() || "main",
        token: (el.ghToken.value || "").trim(),
      };
      el.ghAuthError.hidden = true;
      el.ghAuthSubmit.disabled = true;
      el.ghAuthSubmit.textContent = "Проверка…";
      window.TLGitHubAdapter.verifyAuth(candidate)
        .then(function (verified) {
          window.TLGitHubAdapter.saveAuth(verified);
          el.ghToken.value = "";
          activateGitHubMode(verified);
        })
        .catch(function (err) {
          el.ghAuthError.textContent = err.message || "Не удалось войти в GitHub.";
          el.ghAuthError.hidden = false;
        })
        .finally(function () {
          el.ghAuthSubmit.disabled = false;
          el.ghAuthSubmit.textContent = "Войти";
        });
    });

    el.btnLogoutGh.addEventListener("click", function () {
      if (!window.confirm("Выйти из GitHub и удалить токен из этого браузера?")) {
        return;
      }
      window.TLGitHubAdapter.clearAuth();
      state.ghAuth = null;
      state.online = false;
      state.hasRemote = false;
      setDrawerOpen(false);
      showGitHubAuthPanel();
    });
  }

  function showGitHubAuthPanel(errorMsg) {
    state.mode = "github";
    state.online = false;
    el.editorRoot.hidden = true;
    el.ghAuthPanel.hidden = false;
    el.btnSave.hidden = true;
    el.btnPublish.disabled = true;
    el.btnPosts.disabled = true;
    el.btnNew.disabled = true;
    el.drawerFooter.hidden = true;
    setStatus("Нужен вход", false);

    var detected = window.TLGitHubAdapter.detectRepoFromLocation(
      window.location.hostname,
      window.location.pathname
    );
    if (!el.ghOwner.value && detected.owner) el.ghOwner.value = detected.owner;
    if (!el.ghRepo.value && detected.repo) el.ghRepo.value = detected.repo;
    if (!el.ghBranch.value) el.ghBranch.value = detected.branch || "main";

    var bot = window.TL_BOT || {};
    var hasBot = Boolean(bot.api && bot.username);
    el.tgLogin.hidden = !hasBot;
    el.ghTokenDetails.open = !hasBot;
    if (hasBot) {
      el.tgLoginLink.href = "https://t.me/" + encodeURIComponent(bot.username) + "?start=login";
    }
    var errorBox = hasBot ? el.tgAuthError : el.ghAuthError;
    errorBox.textContent = errorMsg || "";
    errorBox.hidden = !errorMsg;
  }

  function getHashParam(name) {
    return new URLSearchParams(window.location.hash.slice(1)).get(name) || "";
  }

  // Редактор открыт внутри Telegram: на весь экран, без случайного закрытия жестом
  function setupTelegramWebApp() {
    var script = document.createElement("script");
    script.src = "https://telegram.org/js/telegram-web-app.js";
    script.onload = function () {
      var tg = window.Telegram && window.Telegram.WebApp;
      if (!tg) return;
      tg.ready();
      tg.expand();
      if (tg.disableVerticalSwipes) tg.disableVerticalSwipes();
    };
    document.head.appendChild(script);
  }

  function startRemoteMode() {
    var bot = window.TL_BOT || {};
    var stored = window.TLGitHubAdapter.getStoredAuth();
    var initData = getHashParam("tgWebAppData");
    var code = getHashParam("tglogin");
    if (initData) setupTelegramWebApp();
    if (code) {
      // Код входа не должен оставаться в адресе и истории
      window.history.replaceState(null, "", window.location.pathname + window.location.search);
    }
    if (bot.api && (initData || code)) {
      setStatus("Вход через Telegram…", false);
      window.TLGitHubAdapter.loginViaBot(code ? { code: code } : { initData: initData })
        .then(activateGitHubMode)
        .catch(function (err) {
          if (stored) {
            activateGitHubMode(stored);
          } else {
            showGitHubAuthPanel(err.message);
          }
        });
      return;
    }
    if (stored) {
      activateGitHubMode(stored);
    } else {
      showGitHubAuthPanel();
    }
  }

  function openEditSlugFromQuery() {
    var editSlug = new URLSearchParams(window.location.search).get("edit");
    if (editSlug && /^[a-z0-9-]+$/.test(editSlug)) {
      loadPost(editSlug);
    }
  }

  function activateGitHubMode(auth) {
    state.mode = "github";
    state.ghAuth = auth;
    state.online = true;
    state.hasRemote = true;
    state.pagesBaseUrl = window.TLGitHubAdapter.getPagesBaseUrl(auth.owner, auth.repo);

    el.ghAuthPanel.hidden = true;
    el.editorRoot.hidden = false;
    el.btnSave.hidden = true;
    el.btnPublish.disabled = false;
    el.btnPosts.disabled = false;
    el.btnNew.disabled = false;
    el.drawerFooter.hidden = false;
    setStatus("Загрузка статей…", false);

    window.TLGitHubAdapter.listPosts(auth)
      .then(function (posts) {
        state.posts = posts || [];
        renderPostsDrawer();
        setStatus("Готово (GitHub)", false);
        openEditSlugFromQuery();
      })
      .catch(function (err) {
        window.TLGitHubAdapter.clearAuth();
        showGitHubAuthPanel(err.message || "Токен не подошёл, войдите заново.");
      });
  }

  function init() {
    el = {
      btnExit: document.getElementById("btn-exit"),
      btnPosts: document.getElementById("btn-posts"),
      btnNew: document.getElementById("btn-new"),
      btnUndo: document.getElementById("btn-undo"),
      btnRedo: document.getElementById("btn-redo"),
      btnSave: document.getElementById("btn-save"),
      btnPublish: document.getElementById("btn-publish"),
      status: document.getElementById("studio-status"),
      drawer: document.getElementById("posts-drawer"),
      drawerBackdrop: document.getElementById("drawer-backdrop"),
      btnCloseDrawer: document.getElementById("btn-close-drawer"),
      repoNote: document.getElementById("repo-status-note"),
      postsList: document.getElementById("posts-list"),
      drawerFooter: document.getElementById("drawer-footer"),
      btnLogoutGh: document.getElementById("btn-logout-gh"),
      ghAuthPanel: document.getElementById("github-auth-panel"),
      ghAuthForm: document.getElementById("gh-auth-form"),
      tgLogin: document.getElementById("tg-login"),
      tgLoginLink: document.getElementById("tg-login-link"),
      tgAuthError: document.getElementById("tg-auth-error"),
      ghTokenDetails: document.getElementById("gh-token-details"),
      toastShareLink: document.getElementById("toast-share-link"),
      ghOwner: document.getElementById("gh-owner"),
      ghRepo: document.getElementById("gh-repo"),
      ghBranch: document.getElementById("gh-branch"),
      ghToken: document.getElementById("gh-token"),
      ghAuthError: document.getElementById("gh-auth-error"),
      ghAuthSubmit: document.getElementById("gh-auth-submit"),
      editorRoot: document.getElementById("editor-root"),
      toast: document.getElementById("publish-toast"),
      toastTitle: document.getElementById("toast-title"),
      toastMessage: document.getElementById("toast-message"),
      toastLocalLink: document.getElementById("toast-local-link"),
      toastCopyBtn: document.getElementById("toast-copy-btn"),
      toastClose: document.getElementById("toast-close"),
      title: document.getElementById("post-title"),
      author: document.getElementById("post-author"),
      date: document.getElementById("post-date"),
      slug: document.getElementById("post-slug"),
      btnToggleDesc: document.getElementById("btn-toggle-desc"),
      descWrap: document.getElementById("desc-wrap"),
      description: document.getElementById("post-description"),
      blocks: document.getElementById("blocks"),
      dropOverlay: document.getElementById("drop-overlay"),
      fmtToolbar: document.getElementById("fmt-toolbar"),
      fmtButtons: document.getElementById("fmt-buttons"),
      fmtLinkForm: document.getElementById("fmt-link-form"),
      fmtLinkInput: document.getElementById("fmt-link-input"),
      fmtLinkApply: document.getElementById("fmt-link-apply"),
      fmtLinkCancel: document.getElementById("fmt-link-cancel"),
      filePicker: document.getElementById("file-picker"),
    };

    var draft = loadDraftFromStorage();
    if (draft && (draft.title || (Array.isArray(draft.blocks) && draft.blocks.length))) {
      el.title.value = draft.title || "";
      el.author.value = draft.author || "Яна";
      el.date.value = draft.dateIso || todayIso();
      el.slug.value = draft.slug || "";
      state.slugManual = Boolean(draft.slugManual);
      el.description.value = draft.description || "";
      el.descWrap.hidden = !draft.description;
      state.blocks =
        Array.isArray(draft.blocks) && draft.blocks.length ? draft.blocks : [makeBlock("p")];
      setStatus("Восстановлен черновик", false);
    } else {
      el.date.value = todayIso();
      state.blocks = [makeBlock("p")];
    }

    autoResize(el.title);
    renderBlocks();
    resetHistory();
    bindEvents();

    var locHost = window.location.hostname;
    var isLocalHost = locHost === "127.0.0.1" || locHost === "localhost";

    if (isLocalHost) {
      fetch("/api/status")
        .then(function (res) {
          if (!res.ok) throw new Error("HTTP " + res.status);
          return res.json();
        })
        .then(function (data) {
          state.mode = "local";
          state.online = true;
          state.hasRemote = Boolean(data.hasRemote);
          state.pagesBaseUrl = data.pagesBaseUrl || "";
          state.posts = data.posts || [];
          renderPostsDrawer();
          openEditSlugFromQuery();
        })
        .catch(startRemoteMode);
    } else {
      startRemoteMode();
    }
  }

  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", init);
  } else {
    init();
  }
})();
