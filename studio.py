#!/usr/bin/env python3
"""Локальный визуальный редактор в стиле Telegraph (Studio) для статического сайта."""

from __future__ import annotations

import argparse
import base64
import datetime
import hashlib
import html
import http.server
import json
import mimetypes
import os
import re
import secrets
import shutil
import socketserver
import subprocess
import sys
import threading
import time
import urllib.parse
import webbrowser
from html.parser import HTMLParser
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
POSTS_DIR = ROOT_DIR / "posts"
INDEX_FILE = ROOT_DIR / "index.html"
UPLOADS_DIR = ROOT_DIR / "studio" / ".uploads"

SLUG_RE = re.compile(r"^[a-z0-9-]+$")
POST_DATA_RE = re.compile(
    r'<script\s+type="application/json"\s+id="tl-post-data">\s*(.*?)\s*</script>',
    re.DOTALL | re.IGNORECASE,
)
POST_LIST_RE = re.compile(
    r'(<ul\s+class="post-list">)(.*?)(</ul>)',
    re.DOTALL | re.IGNORECASE,
)

MAX_UPLOAD_BYTES = 25 * 1024 * 1024  # 25 MB
MAX_JSON_BODY_BYTES = 38 * 1024 * 1024  # запас под base64

ALLOWED_MIMES = {
    "image/png": ".png",
    "image/jpeg": ".jpg",
    "image/jpg": ".jpg",
    "image/webp": ".webp",
    "image/gif": ".gif",
    "image/svg+xml": ".svg",
}

RASTER_EXTS = {".jpg", ".jpeg", ".png", ".webp"}

MONTHS_RU = [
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
]


def format_date_ru(date_iso: str) -> str:
    try:
        dt = datetime.date.fromisoformat(date_iso)
    except (ValueError, TypeError):
        dt = datetime.date.today()
    return f"{dt.day} {MONTHS_RU[dt.month - 1]} {dt.year}"


def normalize_date_iso(value: str | None) -> str:
    if isinstance(value, str):
        value = value.strip()
        try:
            return datetime.date.fromisoformat(value).isoformat()
        except ValueError:
            pass
    return datetime.date.today().isoformat()


def is_safe_url(url: str) -> bool:
    u = url.strip().lower()
    return (
        u.startswith("http://")
        or u.startswith("https://")
        or u.startswith("mailto:")
    )


def sanitize_filename(name: str, fallback_ext: str) -> tuple[str, str]:
    raw = Path(name or "image").name
    stem = Path(raw).stem
    ext = Path(raw).suffix.lower()
    if ext not in {".png", ".jpg", ".jpeg", ".webp", ".gif", ".svg"}:
        ext = fallback_ext
    elif ext == ".jpeg":
        ext = ".jpg"
    stem = re.sub(r"[^a-zA-Z0-9_-]+", "-", stem).strip("-_").lower()
    if not stem:
        stem = "image"
    return stem[:48], ext


def unique_dest_path(dest_dir: Path, filename: str, content_bytes: bytes) -> Path:
    stem = Path(filename).stem
    ext = Path(filename).suffix
    candidate = dest_dir / f"{stem}{ext}"
    if not candidate.exists():
        return candidate
    new_hash = hashlib.sha256(content_bytes).digest()
    if candidate.is_file() and hashlib.sha256(candidate.read_bytes()).digest() == new_hash:
        return candidate
    counter = 2
    while True:
        candidate = dest_dir / f"{stem}-{counter}{ext}"
        if not candidate.exists():
            return candidate
        if candidate.is_file() and hashlib.sha256(candidate.read_bytes()).digest() == new_hash:
            return candidate
        counter += 1


def is_within(path: Path, parent: Path) -> bool:
    try:
        path.resolve().relative_to(parent.resolve())
        return True
    except ValueError:
        return False


class InlineSanitizer(HTMLParser):
    """Строгий белый список inline-тегов: strong, b, em, i, code, br, a."""

    ALLOWED = {"strong", "b", "em", "i", "code", "br", "a"}
    SKIP_CONTENT = {"script", "style"}

    def __init__(self) -> None:
        super().__init__(convert_charrefs=True)
        self.parts: list[str] = []
        self.open_tags: list[str] = []
        self.skip_depth = 0

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        if tag in self.SKIP_CONTENT:
            self.skip_depth += 1
            return
        if self.skip_depth > 0:
            return
        if tag == "br":
            self.parts.append("<br />")
            return
        if tag not in self.ALLOWED:
            return
        if tag == "a":
            href = ""
            for k, v in attrs:
                if k.lower() == "href" and v and is_safe_url(v):
                    href = v.strip()
                    break
            if not href:
                return
            escaped_href = html.escape(href, quote=True)
            self.parts.append(
                f'<a href="{escaped_href}" target="_blank" rel="noopener">'
            )
            self.open_tags.append("a")
        else:
            self.parts.append(f"<{tag}>")
            self.open_tags.append(tag)

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        if self.skip_depth > 0:
            return
        if tag == "br":
            self.parts.append("<br />")

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag in self.SKIP_CONTENT:
            if self.skip_depth > 0:
                self.skip_depth -= 1
            return
        if self.skip_depth > 0 or tag not in self.ALLOWED or tag == "br":
            return
        if tag in self.open_tags:
            while self.open_tags:
                top = self.open_tags.pop()
                self.parts.append(f"</{top}>")
                if top == tag:
                    break

    def handle_data(self, data: str) -> None:
        if self.skip_depth > 0:
            return
        self.parts.append(html.escape(data, quote=False))

    def get_html(self) -> str:
        while self.open_tags:
            top = self.open_tags.pop()
            self.parts.append(f"</{top}>")
        return "".join(self.parts).strip()


def sanitize_inline_html(raw: str | None) -> str:
    if not raw:
        return ""
    parser = InlineSanitizer()
    parser.feed(str(raw))
    parser.close()
    return parser.get_html()


def strip_html_tags(raw: str | None) -> str:
    if not raw:
        return ""
    text = re.sub(r"<br\s*/?>", " ", str(raw), flags=re.IGNORECASE)
    text = re.sub(r"<[^>]+>", "", text)
    text = html.unescape(text)
    return re.sub(r"\s+", " ", text).strip()


class ArticleHTMLParser(HTMLParser):
    """Резервный парсер существующих HTML-статей без #tl-post-data."""

    INLINE_TAGS = {"a", "strong", "b", "em", "i", "code", "br"}

    def __init__(self, slug: str) -> None:
        super().__init__(convert_charrefs=True)
        self.slug = slug
        self.title = ""
        self.author = "Яна"
        self.date_iso = ""
        self.date_human = ""
        self.description = ""
        self.blocks: list[dict] = []

        self._in_title_tag = False
        self._in_article = False
        self._article_depth = 0
        self._in_h1 = False
        self._in_address = False
        self._in_time = False
        self._in_author_span = False
        self._current_block: dict | None = None
        self._current_tag: str | None = None
        self._in_li = False
        self._li_parts: list[str] = []
        self._in_pre = False
        self._pre_parts: list[str] = []
        self._in_figure = False
        self._figure_classes: set[str] = set()
        self._figure_images: list[dict] = []
        self._in_figcaption = False
        self._caption_parts: list[str] = []
        self._in_blockquote = False
        self._blockquote_parts: list[str] = []
        self._in_ul = False
        self._ul_items: list[str] = []
        self._text_parts: list[str] = []
        self._title_parts: list[str] = []
        self._h1_parts: list[str] = []
        self._author_parts: list[str] = []
        self._time_parts: list[str] = []

    def _rewrite_img_src(self, src: str) -> str:
        s = (src or "").strip()
        if s.startswith("images/"):
            return f"/posts/{self.slug}/{s}"
        return s

    def _format_inline_start(self, tag: str, attrs_dict: dict[str, str]) -> str:
        if tag == "br":
            return "<br />"
        if tag == "a":
            href = attrs_dict.get("href", "")
            if is_safe_url(href):
                return f'<a href="{html.escape(href, quote=True)}" target="_blank" rel="noopener">'
            return ""
        return f"<{tag}>"

    def _append_inline(self, chunk: str) -> None:
        if self._in_li:
            self._li_parts.append(chunk)
        elif self._in_blockquote:
            self._blockquote_parts.append(chunk)
        elif self._current_tag in {"p", "h3", "h4", "aside"}:
            self._text_parts.append(chunk)

    def handle_starttag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        attrs_dict = {k.lower(): (v or "") for k, v in attrs}

        if tag == "title" and not self.title:
            self._in_title_tag = True
            return
        if tag == "meta":
            name = attrs_dict.get("name", "").lower()
            prop = attrs_dict.get("property", "").lower()
            if (name == "description" or prop == "og:description") and not self.description:
                self.description = attrs_dict.get("content", "").strip()
            return

        if tag == "article":
            self._in_article = True
            self._article_depth = 1
            return
        if not self._in_article:
            return
        if tag not in {"br", "hr", "img", "meta", "link", "input"}:
            self._article_depth += 1

        if tag == "h1":
            self._in_h1 = True
            self._h1_parts = []
        elif tag == "address":
            self._in_address = True
        elif self._in_address and tag == "time":
            self._in_time = True
            self.date_iso = attrs_dict.get("datetime", "").strip()
            self._time_parts = []
        elif self._in_address and tag in {"span", "a"}:
            self._in_author_span = True
            self._author_parts = []
        elif tag == "hr":
            self.blocks.append({"type": "hr"})
        elif tag == "figure":
            self._in_figure = True
            self._figure_classes = set(attrs_dict.get("class", "").split())
            self._figure_images = []
            self._caption_parts = []
        elif self._in_figure and tag == "img":
            self._figure_images.append(
                {
                    "src": self._rewrite_img_src(attrs_dict.get("src", "")),
                    "alt": attrs_dict.get("alt", ""),
                }
            )
        elif self._in_figure and tag == "figcaption":
            self._in_figcaption = True
            self._caption_parts = []
        elif tag == "blockquote":
            self._in_blockquote = True
            self._blockquote_parts = []
        elif tag == "ul":
            self._in_ul = True
            self._ul_items = []
        elif self._in_ul and tag == "li":
            self._in_li = True
            self._li_parts = []
        elif tag == "pre":
            self._in_pre = True
            self._pre_parts = []
        elif tag in {"p", "h3", "h4", "aside"} and not self._in_blockquote and not self._in_ul and not self._in_figure:
            self._current_tag = tag
            self._text_parts = []
        elif self._in_pre:
            return
        elif tag in self.INLINE_TAGS:
            self._append_inline(self._format_inline_start(tag, attrs_dict))

    def handle_startendtag(self, tag: str, attrs: list[tuple[str, str | None]]) -> None:
        tag = tag.lower()
        attrs_dict = {k.lower(): (v or "") for k, v in attrs}
        if not self._in_article:
            if tag == "meta":
                name = attrs_dict.get("name", "").lower()
                prop = attrs_dict.get("property", "").lower()
                if (name == "description" or prop == "og:description") and not self.description:
                    self.description = attrs_dict.get("content", "").strip()
            return
        if tag == "hr":
            self.blocks.append({"type": "hr"})
        elif tag == "br":
            self._append_inline("<br />")
        elif self._in_figure and tag == "img":
            self._figure_images.append(
                {
                    "src": self._rewrite_img_src(attrs_dict.get("src", "")),
                    "alt": attrs_dict.get("alt", ""),
                }
            )

    def handle_endtag(self, tag: str) -> None:
        tag = tag.lower()
        if tag == "title" and self._in_title_tag:
            self._in_title_tag = False
            if not self.title:
                self.title = "".join(self._title_parts).strip()
            return
        if not self._in_article:
            return

        if tag == "h1" and self._in_h1:
            self._in_h1 = False
            self.title = "".join(self._h1_parts).strip() or self.title
        elif tag == "time" and self._in_time:
            self._in_time = False
            self.date_human = "".join(self._time_parts).strip()
        elif self._in_author_span and tag in {"span", "a"}:
            self._in_author_span = False
            author_val = "".join(self._author_parts).strip()
            if author_val:
                self.author = author_val
        elif tag == "address" and self._in_address:
            self._in_address = False
        elif tag == "figcaption" and self._in_figcaption:
            self._in_figcaption = False
        elif tag == "figure" and self._in_figure:
            self._in_figure = False
            caption = re.sub(r"\s+", " ", "".join(self._caption_parts)).strip()
            if "gallery" in self._figure_classes or len(self._figure_images) > 1:
                cols = 3 if "cols-3" in self._figure_classes else 2
                self.blocks.append(
                    {
                        "type": "gallery",
                        "cols": cols,
                        "images": self._figure_images,
                        "caption": caption,
                    }
                )
            elif self._figure_images:
                img = self._figure_images[0]
                self.blocks.append(
                    {
                        "type": "figure",
                        "src": img["src"],
                        "alt": img["alt"],
                        "wide": "wide" in self._figure_classes,
                        "caption": caption,
                    }
                )
        elif tag == "li" and self._in_li:
            self._in_li = False
            item = sanitize_inline_html("".join(self._li_parts))
            if item:
                self._ul_items.append(item)
        elif tag == "ul" and self._in_ul:
            self._in_ul = False
            if self._ul_items:
                self.blocks.append({"type": "ul", "items": self._ul_items})
        elif tag == "blockquote" and self._in_blockquote:
            self._in_blockquote = False
            text = sanitize_inline_html("".join(self._blockquote_parts))
            if text:
                self.blocks.append({"type": "blockquote", "html": text})
        elif tag == "pre" and self._in_pre:
            self._in_pre = False
            self.blocks.append({"type": "pre", "code": "".join(self._pre_parts).strip("\n")})
        elif tag == self._current_tag and tag in {"p", "h3", "h4", "aside"}:
            self._current_tag = None
            raw = "".join(self._text_parts)
            if tag in {"h3", "h4"}:
                text = strip_html_tags(raw)
                if text:
                    self.blocks.append({"type": tag, "text": text})
            else:
                sanitized = sanitize_inline_html(raw)
                if sanitized:
                    self.blocks.append({"type": tag, "html": sanitized})
        elif tag in self.INLINE_TAGS and tag != "br" and not self._in_pre:
            self._append_inline(f"</{tag}>")

        if tag == "article":
            self._in_article = False
            self._article_depth = 0
        elif tag not in {"br", "hr", "img", "meta", "link", "input"}:
            self._article_depth = max(0, self._article_depth - 1)
            if self._article_depth == 0:
                self._in_article = False

    def handle_data(self, data: str) -> None:
        if self._in_title_tag:
            self._title_parts.append(data)
            return
        if not self._in_article:
            return
        if self._in_h1:
            self._h1_parts.append(data)
        elif self._in_time:
            self._time_parts.append(data)
        elif self._in_author_span:
            self._author_parts.append(data)
        elif self._in_figcaption:
            self._caption_parts.append(data)
        elif self._in_pre:
            self._pre_parts.append(data)
        elif self._in_li:
            self._li_parts.append(html.escape(data, quote=False))
        elif self._in_blockquote:
            self._blockquote_parts.append(html.escape(data, quote=False))
        elif self._current_tag in {"p", "h3", "h4", "aside"}:
            self._text_parts.append(html.escape(data, quote=False))


def get_git_remote_info() -> dict:
    info = {
        "hasGit": (ROOT_DIR / ".git").exists(),
        "hasRemote": False,
        "remoteUrl": "",
        "pagesBaseUrl": "",
    }
    if not info["hasGit"]:
        return info
    try:
        res = subprocess.run(
            ["git", "remote", "get-url", "origin"],
            cwd=str(ROOT_DIR),
            capture_output=True,
            text=True,
            timeout=5,
        )
    except (OSError, subprocess.SubprocessError):
        return info
    if res.returncode != 0:
        return info
    remote_url = res.stdout.strip()
    if not remote_url:
        return info
    info["hasRemote"] = True
    info["remoteUrl"] = remote_url

    m = re.search(
        r"github\.com[:/]([^/]+)/([^/]+?)(?:\.git)?/?$",
        remote_url,
        re.IGNORECASE,
    )
    if m:
        user, repo = m.group(1), m.group(2)
        if repo.lower() == f"{user.lower()}.github.io":
            info["pagesBaseUrl"] = f"https://{user.lower()}.github.io"
        else:
            info["pagesBaseUrl"] = f"https://{user.lower()}.github.io/{repo}"
        info["pagesBaseUrl"] = read_public_site_url() or info["pagesBaseUrl"]
    return info


def read_public_site_url() -> str:
    """Публичный адрес сайта из studio/config.js, общий с редактором на сайте."""
    try:
        text = (ROOT_DIR / "studio" / "config.js").read_text(encoding="utf-8")
    except OSError:
        return ""
    m = re.search(r'TL_SITE\s*=\s*"(https://[^"]+)"', text)
    return m.group(1).rstrip("/") if m else ""


def prefix_post_images_for_editor(blocks: list[dict], slug: str) -> list[dict]:
    out = []
    for blk in blocks:
        b = dict(blk)
        btype = b.get("type")
        if btype in {"figure", "video"}:
            src = str(b.get("src", ""))
            if src.startswith("images/"):
                b["src"] = f"../posts/{slug}/{src}"
        elif btype == "gallery":
            imgs = []
            for img in b.get("images", []):
                item = dict(img)
                src = str(item.get("src", ""))
                if src.startswith("images/"):
                    item["src"] = f"../posts/{slug}/{src}"
                imgs.append(item)
            b["images"] = imgs
        out.append(b)
    return out


def compute_excerpt(blocks: list[dict], max_len: int = 160) -> str:
    for blk in blocks:
        btype = blk.get("type")
        raw = ""
        if btype in {"p", "blockquote", "aside"}:
            raw = blk.get("html") or blk.get("text") or ""
        elif btype in {"h3", "h4"}:
            continue
        elif btype == "ul":
            items = blk.get("items") or []
            if items:
                raw = " ".join(str(x) for x in items[:3])
        text = strip_html_tags(raw)
        if text:
            if len(text) <= max_len:
                return text
            cut = text[: max_len - 1].rsplit(" ", 1)[0].rstrip(".,;:—–-")
            return (cut or text[: max_len - 1]) + "…"
    return ""


def display_title(title: str, description: str, blocks: list) -> str:
    """Название для списка и вкладки: у статьи без заголовка это её первые слова."""
    if title:
        return title
    text = compute_excerpt(blocks) or description
    if len(text) > 60:
        text = text[:60].rsplit(" ", 1)[0].rstrip(" ,.;:—-…") + "…"
    return text or "Без заголовка"


def read_post(slug: str, for_editor: bool = True) -> dict | None:
    if not SLUG_RE.match(slug):
        return None
    post_file = POSTS_DIR / slug / "index.html"
    if not post_file.is_file() or not is_within(post_file, POSTS_DIR):
        return None
    raw_html = post_file.read_text(encoding="utf-8")

    m = POST_DATA_RE.search(raw_html)
    if m:
        json_text = m.group(1).replace("<\\/", "</")
        try:
            data = json.loads(json_text)
            if isinstance(data, dict):
                data["slug"] = slug
                data["title"] = str(data.get("title") or "")
                data["dateIso"] = normalize_date_iso(data.get("dateIso"))
                data["dateHuman"] = data.get("dateHuman") or format_date_ru(data["dateIso"])
                data["author"] = data.get("author") or "Яна"
                data["description"] = data.get("description") or compute_excerpt(data.get("blocks", []))
                blocks = data.get("blocks") if isinstance(data.get("blocks"), list) else []
                data["blocks"] = prefix_post_images_for_editor(blocks, slug) if for_editor else blocks
                return data
        except json.JSONDecodeError:
            pass

    parser = ArticleHTMLParser(slug)
    parser.feed(raw_html)
    parser.close()
    date_iso = normalize_date_iso(parser.date_iso) if parser.date_iso else ""
    if not date_iso:
        mtime = datetime.date.fromtimestamp(post_file.stat().st_mtime)
        date_iso = mtime.isoformat()
    date_human = parser.date_human or format_date_ru(date_iso)
    description = parser.description or compute_excerpt(parser.blocks)
    blocks = parser.blocks
    if not for_editor:
        # Откатываем абсолютные локальные пути обратно к относительным
        fixed = []
        prefix = f"/posts/{slug}/"
        for blk in blocks:
            b = dict(blk)
            if b.get("type") == "figure" and str(b.get("src", "")).startswith(prefix):
                b["src"] = str(b["src"])[len(prefix) :]
            elif b.get("type") == "gallery":
                imgs = []
                for im in b.get("images", []):
                    item = dict(im)
                    if str(item.get("src", "")).startswith(prefix):
                        item["src"] = str(item["src"])[len(prefix) :]
                    imgs.append(item)
                b["images"] = imgs
            fixed.append(b)
        blocks = fixed

    return {
        "slug": slug,
        "title": parser.title or slug,
        "author": parser.author or "Яна",
        "dateIso": date_iso,
        "dateHuman": date_human,
        "description": description,
        "blocks": blocks,
    }


def list_all_posts() -> list[dict]:
    posts: list[dict] = []
    if not POSTS_DIR.is_dir():
        return posts
    for child in POSTS_DIR.iterdir():
        if not child.is_dir() or not SLUG_RE.match(child.name):
            continue
        if not (child / "index.html").is_file():
            continue
        data = read_post(child.name, for_editor=False)
        if not data:
            continue
        excerpt = data.get("description") or compute_excerpt(data.get("blocks", []))
        posts.append(
            {
                "slug": data["slug"],
                "title": display_title(data["title"], excerpt, data.get("blocks", [])),
                "author": data["author"],
                "dateIso": data["dateIso"],
                "dateHuman": data["dateHuman"],
                "excerpt": excerpt if data["title"] else "",
            }
        )
    posts.sort(key=lambda p: (p["dateIso"], p["slug"]), reverse=True)
    return posts


def regenerate_index_html() -> None:
    posts = list_all_posts()
    items_html: list[str] = []
    for p in posts:
        slug_esc = html.escape(p["slug"], quote=True)
        title_esc = html.escape(p["title"], quote=False)
        excerpt_esc = html.escape(p["excerpt"], quote=False)
        date_esc = html.escape(p["dateHuman"], quote=False)
        excerpt_block = (
            f'\n              <span class="post-excerpt">\n                {excerpt_esc}\n              </span>'
            if excerpt_esc
            else ""
        )
        items_html.append(
            f'          <li>\n'
            f'            <a class="post-link" href="posts/{slug_esc}/">\n'
            f'              <span class="post-title">{title_esc}</span>{excerpt_block}\n'
            f'              <span class="post-date">{date_esc}</span>\n'
            f'            </a>\n'
            f'          </li>'
        )
    list_body = "\n" + "\n".join(items_html) + "\n        " if items_html else "\n        "

    if INDEX_FILE.is_file():
        content = INDEX_FILE.read_text(encoding="utf-8")
        if POST_LIST_RE.search(content):
            updated = POST_LIST_RE.sub(
                lambda m: f"{m.group(1)}{list_body}{m.group(3)}",
                content,
                count=1,
            )
            INDEX_FILE.write_text(updated, encoding="utf-8")
            return

    fallback = f"""<!doctype html>
<html lang="ru">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>Статьи</title>
    <meta name="description" content="Личные статьи и заметки в чистой журнальной вёрстке." />
    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link
      href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=PT+Serif:ital,wght@0,400;0,700;1,400&display=swap"
      rel="stylesheet"
    />
    <link rel="stylesheet" href="assets/style.css" />
    <script src="assets/article.js" defer></script>
  </head>
  <body>
    <div class="tl-page">
      <header class="tl-topbar">
        <span class="tl-brand">Заметки</span>
        <button class="tl-theme-toggle" type="button" data-theme-toggle>Тёмная тема</button>
      </header>
      <main>
        <div class="tl-index-header">
          <h1>Статьи</h1>
          <p class="tl-index-desc">Лонгриды, разборы и заметки со своими картинками.</p>
        </div>
        <ul class="post-list">{list_body}</ul>
      </main>
    </div>
  </body>
</html>
"""
    INDEX_FILE.write_text(fallback, encoding="utf-8")


def materialize_image(src: str, slug: str, images_dir: Path) -> str:
    """Копирует локальную картинку в posts/<slug>/images/ и возвращает путь для HTML."""
    s = (src or "").strip()
    if not s:
        return ""

    if s.startswith("https://") or s.startswith("http://"):
        return s

    # Убираем query/hash на всякий случай
    parsed = urllib.parse.urlparse(s)
    path_part = urllib.parse.unquote(parsed.path)

    # Уже относительный путь внутри статьи
    if path_part.startswith("images/"):
        rel_name = Path(path_part).name
        candidate = images_dir / rel_name
        if candidate.is_file() and is_within(candidate, images_dir):
            return f"images/{rel_name}"
        return ""

    # Из временной папки редактора studio/.uploads/
    if path_part.startswith("/studio/.uploads/"):
        fname = Path(path_part).name
        source = UPLOADS_DIR / fname
        if source.is_file() and is_within(source, UPLOADS_DIR):
            data = source.read_bytes()
            dest = unique_dest_path(images_dir, fname, data)
            if not dest.exists():
                dest.write_bytes(data)
            return f"images/{dest.name}"
        return ""

    # Из папки ../posts/<slug>/images/ или /posts/<slug>/images/ (и других статей)
    m = re.match(r"^(?:\.\.)?/posts/([a-z0-9-]+)/images/([^/]+)$", path_part)
    if m:
        src_slug, fname = m.group(1), m.group(2)
        if src_slug == slug:
            candidate = images_dir / fname
            if candidate.is_file() and is_within(candidate, images_dir):
                return f"images/{fname}"
            return ""
        source = POSTS_DIR / src_slug / "images" / fname
        if source.is_file() and is_within(source, POSTS_DIR):
            data = source.read_bytes()
            dest = unique_dest_path(images_dir, fname, data)
            if not dest.exists():
                dest.write_bytes(data)
            return f"images/{dest.name}"
        return ""

    return ""


def find_og_image_url(blocks: list[dict], slug: str, pages_base_url: str) -> str:
    for blk in blocks:
        btype = blk.get("type")
        candidates: list[str] = []
        if btype == "figure":
            candidates.append(str(blk.get("src", "")))
        elif btype == "gallery":
            candidates.extend(str(im.get("src", "")) for im in blk.get("images", []))
        for src in candidates:
            if not src:
                continue
            ext = Path(urllib.parse.urlparse(src).path).suffix.lower()
            if ext in RASTER_EXTS:
                if src.startswith("https://") or src.startswith("http://"):
                    return src
                if pages_base_url and src.startswith("images/"):
                    return f"{pages_base_url.rstrip('/')}/posts/{slug}/{src}"
    return ""


def render_article_html(
    slug: str,
    title: str,
    author: str,
    date_iso: str,
    date_human: str,
    description: str,
    blocks: list[dict],
    pages_base_url: str,
) -> str:
    title_esc = html.escape(display_title(title, description, blocks), quote=True)
    h1_line = f"        <h1>{html.escape(title, quote=False)}</h1>\n" if title else ""
    author_text = html.escape(author, quote=False)
    date_iso_esc = html.escape(date_iso, quote=True)
    date_human_text = html.escape(date_human, quote=False)
    desc_esc = html.escape(description, quote=True)

    og_image_url = find_og_image_url(blocks, slug, pages_base_url)
    if og_image_url:
        og_image_line = (
            f'    <meta property="og:image" content="{html.escape(og_image_url, quote=True)}" />'
        )
    else:
        og_image_line = (
            f"    <!-- Для превью в Telegram добавьте растровую картинку (.jpg/.png/.webp) "
            f"и подключите GitHub Pages -->"
        )

    body_parts: list[str] = []
    for blk in blocks:
        btype = blk.get("type")
        if btype == "p":
            body_parts.append(f"        <p>\n          {blk['html']}\n        </p>")
        elif btype in {"h3", "h4"}:
            body_parts.append(
                f"        <{btype}>{html.escape(blk['text'], quote=False)}</{btype}>"
            )
        elif btype == "blockquote":
            body_parts.append(
                f"        <blockquote>\n          <p>\n            {blk['html']}\n          </p>\n        </blockquote>"
            )
        elif btype == "aside":
            body_parts.append(f"        <aside>{blk['html']}</aside>")
        elif btype == "ul":
            lis = "\n".join(f"          <li>{item}</li>" for item in blk["items"])
            body_parts.append(f"        <ul>\n{lis}\n        </ul>")
        elif btype == "pre":
            code_esc = html.escape(blk["code"], quote=False)
            body_parts.append(f"        <pre><code>{code_esc}</code></pre>")
        elif btype == "hr":
            body_parts.append("        <hr />")
        elif btype == "figure":
            cls = ' class="wide"' if blk.get("wide") else ""
            src_esc = html.escape(blk["src"], quote=True)
            alt_text = blk.get("alt") or blk.get("caption") or ""
            alt_esc = html.escape(alt_text, quote=True)
            caption = blk.get("caption", "")
            cap_html = (
                f"\n          <figcaption>{html.escape(caption, quote=False)}</figcaption>"
                if caption
                else ""
            )
            body_parts.append(
                f"        <figure{cls}>\n"
                f'          <img src="{src_esc}" alt="{alt_esc}" />{cap_html}\n'
                f"        </figure>"
            )
        elif btype == "video":
            src_esc = html.escape(blk["src"], quote=True)
            caption = blk.get("caption", "")
            cap_html = (
                f"\n          <figcaption>{html.escape(caption, quote=False)}</figcaption>"
                if caption
                else ""
            )
            body_parts.append(
                f"        <figure>\n"
                f'          <video src="{src_esc}" autoplay loop muted playsinline controls preload="metadata"></video>{cap_html}\n'
                f"        </figure>"
            )
        elif btype == "gallery":
            cols = 3 if blk.get("cols") == 3 else 2
            cls = "gallery cols-3" if cols == 3 else "gallery"
            imgs_html = "\n".join(
                f'            <img src="{html.escape(im["src"], quote=True)}" '
                f'alt="{html.escape(im.get("alt") or blk.get("caption") or "", quote=True)}" />'
                for im in blk["images"]
            )
            caption = blk.get("caption", "")
            cap_html = (
                f"\n          <figcaption>{html.escape(caption, quote=False)}</figcaption>"
                if caption
                else ""
            )
            body_parts.append(
                f'        <figure class="{cls}">\n'
                f'          <div class="gallery-grid">\n{imgs_html}\n          </div>{cap_html}\n'
                f"        </figure>"
            )

    body_html = "\n\n".join(body_parts)
    if body_html:
        body_html = "\n\n" + body_html

    post_data = {
        "slug": slug,
        "title": title,
        "author": author,
        "dateIso": date_iso,
        "dateHuman": date_human,
        "description": description,
        "blocks": blocks,
    }
    post_json = json.dumps(post_data, ensure_ascii=False).replace("</", "<\\/")

    return f"""<!doctype html>
<html lang="ru">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1.0" />
    <title>{title_esc}</title>
    <meta name="description" content="{desc_esc}" />

    <meta property="og:type" content="article" />
    <meta property="og:title" content="{title_esc}" />
    <meta property="og:description" content="{desc_esc}" />
{og_image_line}
    <meta name="twitter:card" content="summary_large_image" />

    <link rel="preconnect" href="https://fonts.googleapis.com" />
    <link rel="preconnect" href="https://fonts.gstatic.com" crossorigin />
    <link
      href="https://fonts.googleapis.com/css2?family=Inter:wght@400;500;600;700&family=PT+Serif:ital,wght@0,400;0,700;1,400&display=swap"
      rel="stylesheet"
    />
    <link rel="stylesheet" href="../../assets/style.css" />
    <script src="../../assets/article.js" defer></script>
  </head>
  <body>
    <div class="tl-page">
      <header class="tl-topbar">
        <a class="tl-back" href="../../">← Все статьи</a>
        <button class="tl-theme-toggle" type="button" data-theme-toggle>Тёмная тема</button>
      </header>

      <article class="tl-article">
{h1_line}        <address>
          <span>{author_text}</span>
          <time datetime="{date_iso_esc}">{date_human_text}</time>
        </address>{body_html}
      </article>
    </div>
    <script type="application/json" id="tl-post-data">{post_json}</script>
  </body>
</html>
"""


GIT_LOCK = threading.RLock()
_last_sync = 0.0


def git(*args: str, timeout: int = 10) -> subprocess.CompletedProcess:
    return subprocess.run(
        ["git", *args], cwd=str(ROOT_DIR), capture_output=True, text=True, timeout=timeout
    )


def sync_from_github(force: bool = False) -> None:
    """Забирает правки, сделанные на сайте или в боте. Местные правки статей не трогает."""
    global _last_sync
    with GIT_LOCK:
        if not force and time.monotonic() - _last_sync < 4:
            return
        try:
            if git("fetch", "--quiet", timeout=12).returncode != 0:
                return
            if git("merge-base", "--is-ancestor", "@{u}", "HEAD").returncode == 0:
                return
            if git("merge", "--ff-only", "--quiet", "@{u}").returncode == 0:
                return
            # Мешать может список статей: он собирается заново из самих статей
            if git("diff", "--quiet", "--", "index.html").returncode != 0:
                git("checkout", "--", "index.html")
                git("merge", "--ff-only", "--quiet", "@{u}")
                regenerate_index_html()
        except (OSError, subprocess.SubprocessError):
            pass  # нет интернета: работаем с тем, что есть
        finally:
            _last_sync = time.monotonic()


def site_is_newer(slug: str) -> bool:
    """На сайте есть правки этой статьи, которые не удалось забрать."""
    try:
        return git("diff", "--quiet", "HEAD...@{u}", "--", f"posts/{slug}").returncode == 1
    except (OSError, subprocess.SubprocessError):
        return False


def post_revision(slug: str) -> str:
    post_file = POSTS_DIR / slug / "index.html"
    return hashlib.sha1(post_file.read_bytes()).hexdigest() if post_file.is_file() else ""


def run_git_publish(slug: str, title: str) -> tuple[bool, str]:
    remote_info = get_git_remote_info()
    if not remote_info["hasRemote"]:
        return False, "GitHub-репозиторий ещё не подключён — статья сохранена локально."
    try:
        paths_to_add = ["index.html", f"posts/{slug}"]
        for extra in (".nojekyll", "assets"):
            if (ROOT_DIR / extra).exists():
                paths_to_add.append(extra)
        add_res = subprocess.run(
            ["git", "add", *paths_to_add],
            cwd=str(ROOT_DIR),
            capture_output=True,
            text=True,
            timeout=15,
        )
        if add_res.returncode != 0:
            return False, f"Ошибка git add: {add_res.stderr.strip() or add_res.stdout.strip()}"

        diff_res = subprocess.run(
            ["git", "diff", "--cached", "--quiet"],
            cwd=str(ROOT_DIR),
            timeout=10,
        )
        if diff_res.returncode != 0:
            commit_msg = f"Publish: {title}"
            commit_res = subprocess.run(
                ["git", "commit", "-m", commit_msg],
                cwd=str(ROOT_DIR),
                capture_output=True,
                text=True,
                timeout=15,
            )
            if commit_res.returncode != 0:
                return (
                    False,
                    f"Ошибка git commit: {commit_res.stderr.strip() or commit_res.stdout.strip()}",
                )

        pull_res = subprocess.run(
            ["git", "pull", "--rebase", "--autostash"],
            cwd=str(ROOT_DIR),
            capture_output=True,
            text=True,
            timeout=30,
        )
        if pull_res.returncode != 0:
            subprocess.run(
                ["git", "rebase", "--abort"], cwd=str(ROOT_DIR), capture_output=True, timeout=10
            )
            return (
                False,
                "Сохранено локально, но на сайте уже есть другие правки этой статьи: "
                "отправить автоматически не получилось.",
            )

        push_res = subprocess.run(
            ["git", "push"],
            cwd=str(ROOT_DIR),
            capture_output=True,
            text=True,
            timeout=30,
        )
        if push_res.returncode != 0:
            return (
                False,
                f"Сохранено локально, но не удалось отправить на GitHub: {push_res.stderr.strip() or push_res.stdout.strip()}",
            )
        return True, "Отправлено на GitHub Pages."
    except subprocess.TimeoutExpired:
        return False, "Сохранено локально, но отправка на GitHub заняла слишком много времени."
    except (OSError, subprocess.SubprocessError) as exc:
        return False, f"Сохранено локально, ошибка git: {exc}"


class StudioHandler(http.server.SimpleHTTPRequestHandler):
    def __init__(self, *args, **kwargs):
        super().__init__(*args, directory=str(ROOT_DIR), **kwargs)

    def log_message(self, format: str, *args) -> None:
        sys.stderr.write(f"[studio] {format % args}\n")

    def _send_json(self, payload: dict, status: int = 200) -> None:
        body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(body)

    def _read_json_body(self) -> dict:
        raw_len = self.headers.get("Content-Length")
        if not raw_len:
            raise ValueError("Пустое тело запроса")
        try:
            length = int(raw_len)
        except ValueError as exc:
            raise ValueError("Некорректный Content-Length") from exc
        if length <= 0 or length > MAX_JSON_BODY_BYTES:
            raise ValueError("Размер запроса превышает допустимый лимит")
        raw = self.rfile.read(length)
        data = json.loads(raw.decode("utf-8"))
        if not isinstance(data, dict):
            raise ValueError("Ожидается JSON-объект")
        return data

    def end_headers(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        if parsed.path.startswith("/studio/") and not parsed.path.startswith("/studio/.uploads/"):
            self.send_header("Cache-Control", "no-store")
        elif not parsed.path.startswith("/api/"):
            # Иначе после сохранения браузер показывает старую версию статьи
            self.send_header("Cache-Control", "no-cache")
        super().end_headers()

    def do_GET(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path

        if route == "/api/status":
            sync_from_github()
            remote = get_git_remote_info()
            self._send_json(
                {
                    "ok": True,
                    "rootDir": str(ROOT_DIR),
                    "hasRemote": remote["hasRemote"],
                    "remoteUrl": remote["remoteUrl"],
                    "pagesBaseUrl": remote["pagesBaseUrl"],
                    "posts": list_all_posts(),
                }
            )
            return

        if route == "/api/post":
            qs = urllib.parse.parse_qs(parsed.query)
            slug = (qs.get("slug") or [""])[0].strip()
            if not SLUG_RE.match(slug):
                self._send_json({"ok": False, "error": "Некорректный адрес (slug) статьи."}, 400)
                return
            sync_from_github()
            revision = post_revision(slug)
            post = read_post(slug, for_editor=True)
            if not post:
                self._send_json({"ok": False, "error": "Статья не найдена."}, 404)
                return
            post["rev"] = revision
            self._send_json({"ok": True, "post": post, "siteIsNewer": site_is_newer(slug)})
            return

        super().do_GET()

    def do_POST(self) -> None:
        parsed = urllib.parse.urlparse(self.path)
        route = parsed.path

        if route == "/api/upload":
            self._handle_upload()
            return
        if route == "/api/publish":
            with GIT_LOCK:
                self._handle_publish()
            return
        if route == "/api/delete":
            with GIT_LOCK:
                self._handle_delete()
            return

        self._send_json({"ok": False, "error": "Неизвестный endpoint."}, 404)

    def _handle_upload(self) -> None:
        try:
            body = self._read_json_body()
        except (ValueError, json.JSONDecodeError) as exc:
            self._send_json({"ok": False, "error": str(exc)}, 400)
            return

        data_url = str(body.get("dataUrl", ""))
        filename = str(body.get("filename", "image"))
        m = re.match(r"^data:([a-zA-Z0-9.+/-]+);base64,(.+)$", data_url, re.DOTALL)
        if not m:
            self._send_json({"ok": False, "error": "Некорректный формат изображения."}, 400)
            return

        mime = m.group(1).lower()
        if mime not in ALLOWED_MIMES:
            self._send_json(
                {
                    "ok": False,
                    "error": "Поддерживаются только PNG, JPG, WebP, GIF и SVG.",
                },
                400,
            )
            return

        b64_data = m.group(2)
        try:
            raw_bytes = base64.b64decode(b64_data, validate=True)
        except ValueError:
            self._send_json({"ok": False, "error": "Не удалось декодировать файл."}, 400)
            return

        if not raw_bytes or len(raw_bytes) > MAX_UPLOAD_BYTES:
            self._send_json(
                {"ok": False, "error": "Файл пустой или больше 25 МБ."},
                400,
            )
            return

        UPLOADS_DIR.mkdir(parents=True, exist_ok=True)
        stem, ext = sanitize_filename(filename, ALLOWED_MIMES[mime])
        out_name = f"{int(time.time())}-{secrets.token_hex(3)}-{stem}{ext}"
        out_path = UPLOADS_DIR / out_name
        out_path.write_bytes(raw_bytes)

        self._send_json({"ok": True, "url": f"/studio/.uploads/{out_name}", "filename": out_name})

    def _handle_publish(self) -> None:
        try:
            body = self._read_json_body()
        except (ValueError, json.JSONDecodeError) as exc:
            self._send_json({"ok": False, "error": str(exc)}, 400)
            return

        slug = str(body.get("slug", "")).strip().lower()
        if not SLUG_RE.match(slug):
            self._send_json(
                {
                    "ok": False,
                    "error": "Адрес (slug) должен содержать только строчные латинские буквы, цифры и дефис.",
                },
                400,
            )
            return

        title = str(body.get("title", "")).strip()

        author = str(body.get("author", "")).strip() or "Яна"
        date_iso = normalize_date_iso(body.get("dateIso"))
        date_human = str(body.get("dateHuman", "")).strip() or format_date_ru(date_iso)
        raw_blocks = body.get("blocks")
        if not isinstance(raw_blocks, list):
            raw_blocks = []
        want_push = bool(body.get("push", False))

        post_dir = POSTS_DIR / slug
        if not is_within(post_dir, POSTS_DIR):
            self._send_json({"ok": False, "error": "Недопустимый путь статьи."}, 400)
            return

        # Не затираем правки, сделанные на сайте, в боте или в другой вкладке
        sync_from_github(force=True)
        if "baseRev" in body:
            stale = site_is_newer(slug)
            if not body.get("force") and (stale or post_revision(slug) != (body["baseRev"] or "")):
                self._send_json({"ok": False, "conflict": True, "error": "Статью изменили в другом месте."}, 409)
                return
            if stale:
                # Яна выбрала свою версию: местный файл ниже будет записан заново
                git("checkout", "--", f"posts/{slug}/index.html")
                sync_from_github(force=True)

        images_dir = post_dir / "images"
        images_dir.mkdir(parents=True, exist_ok=True)

        clean_blocks: list[dict] = []
        for raw_blk in raw_blocks:
            if not isinstance(raw_blk, dict):
                continue
            btype = str(raw_blk.get("type", "")).strip()
            if btype in {"p", "blockquote", "aside"}:
                sanitized = sanitize_inline_html(raw_blk.get("html") or raw_blk.get("text") or "")
                if sanitized:
                    clean_blocks.append({"type": btype, "html": sanitized})
            elif btype in {"h3", "h4"}:
                text = strip_html_tags(raw_blk.get("text") or raw_blk.get("html") or "")
                if text:
                    clean_blocks.append({"type": btype, "text": text})
            elif btype == "ul":
                items_in = raw_blk.get("items") or []
                items_out = []
                if isinstance(items_in, list):
                    for it in items_in:
                        san = sanitize_inline_html(str(it))
                        if san:
                            items_out.append(san)
                if items_out:
                    clean_blocks.append({"type": "ul", "items": items_out})
            elif btype == "pre":
                code = str(raw_blk.get("code", "")).replace("\r\n", "\n")
                if code.strip():
                    clean_blocks.append({"type": "pre", "code": code.rstrip("\n")})
            elif btype == "hr":
                clean_blocks.append({"type": "hr"})
            elif btype == "figure":
                src = materialize_image(str(raw_blk.get("src", "")), slug, images_dir)
                if not src:
                    continue
                caption = re.sub(r"\s+", " ", str(raw_blk.get("caption", ""))).strip()
                alt = re.sub(r"\s+", " ", str(raw_blk.get("alt", ""))).strip()
                clean_blocks.append(
                    {
                        "type": "figure",
                        "src": src,
                        "alt": alt,
                        "wide": bool(raw_blk.get("wide", False)),
                        "caption": caption,
                    }
                )
            elif btype == "video":
                src = materialize_image(str(raw_blk.get("src", "")), slug, images_dir)
                if not src:
                    continue
                caption = re.sub(r"\s+", " ", str(raw_blk.get("caption", ""))).strip()
                clean_blocks.append(
                    {
                        "type": "video",
                        "src": src,
                        "caption": caption,
                    }
                )
            elif btype == "gallery":
                imgs_in = raw_blk.get("images") or []
                imgs_out = []
                if isinstance(imgs_in, list):
                    for im in imgs_in:
                        if not isinstance(im, dict):
                            continue
                        src = materialize_image(str(im.get("src", "")), slug, images_dir)
                        if not src:
                            continue
                        alt = re.sub(r"\s+", " ", str(im.get("alt", ""))).strip()
                        imgs_out.append({"src": src, "alt": alt})
                if imgs_out:
                    cols = 3 if int(raw_blk.get("cols") or 2) == 3 else 2
                    caption = re.sub(r"\s+", " ", str(raw_blk.get("caption", ""))).strip()
                    clean_blocks.append(
                        {
                            "type": "gallery",
                            "cols": cols,
                            "images": imgs_out,
                            "caption": caption,
                        }
                    )

        description = re.sub(r"\s+", " ", str(body.get("description", ""))).strip()
        if not description:
            description = compute_excerpt(clean_blocks) or title

        remote_info = get_git_remote_info()
        pages_base_url = remote_info["pagesBaseUrl"]
        article_html = render_article_html(
            slug=slug,
            title=title,
            author=author,
            date_iso=date_iso,
            date_human=date_human,
            description=description,
            blocks=clean_blocks,
            pages_base_url=pages_base_url,
        )

        (post_dir / "index.html").write_text(article_html, encoding="utf-8")
        regenerate_index_html()

        pushed = False
        push_message = "Статья сохранена локально."
        if want_push:
            pushed, push_message = run_git_publish(slug, display_title(title, description, clean_blocks))

        public_url = f"{pages_base_url.rstrip('/')}/posts/{slug}/" if pages_base_url else ""
        self._send_json(
            {
                "ok": True,
                "slug": slug,
                "rev": post_revision(slug),
                "localUrl": f"../posts/{slug}/",
                "publicUrl": public_url,
                "pushed": pushed,
                "pushMessage": push_message,
                "posts": list_all_posts(),
            }
        )

    def _handle_delete(self) -> None:
        try:
            body = self._read_json_body()
        except (ValueError, json.JSONDecodeError) as exc:
            self._send_json({"ok": False, "error": str(exc)}, 400)
            return

        slug = str(body.get("slug", "")).strip().lower()
        if not SLUG_RE.match(slug):
            self._send_json({"ok": False, "error": "Некорректный slug."}, 400)
            return

        post_dir = POSTS_DIR / slug
        if not post_dir.exists() or not post_dir.is_dir() or not is_within(post_dir, POSTS_DIR):
            self._send_json({"ok": False, "error": "Статья не найдена."}, 404)
            return

        shutil.rmtree(post_dir)
        regenerate_index_html()
        self._send_json({"ok": True, "posts": list_all_posts()})


class ReusableThreadingHTTPServer(socketserver.ThreadingMixIn, http.server.HTTPServer):
    allow_reuse_address = True
    daemon_threads = True


def create_server(port: int) -> ReusableThreadingHTTPServer:
    try:
        return ReusableThreadingHTTPServer(("127.0.0.1", port), StudioHandler)
    except OSError:
        if port == 8765:
            return ReusableThreadingHTTPServer(("127.0.0.1", 0), StudioHandler)
        raise


def main() -> int:
    mimetypes.add_type("image/webp", ".webp")
    mimetypes.add_type("image/svg+xml", ".svg")

    parser = argparse.ArgumentParser(description="Локальный редактор статей (Studio)")
    parser.add_argument("--port", type=int, default=8765, help="Порт сервера (по умолчанию 8765)")
    parser.add_argument("--no-browser", action="store_true", help="Не открывать браузер автоматически")
    args = parser.parse_args()

    POSTS_DIR.mkdir(parents=True, exist_ok=True)
    sync_from_github()
    server = create_server(args.port)
    actual_port = server.server_address[1]
    url = f"http://127.0.0.1:{actual_port}/studio/"

    print(f"Редактор запущен: {url}", flush=True)
    print("Чтобы остановить — закройте это окно или нажмите Ctrl+C.", flush=True)

    if not args.no_browser:
        threading.Timer(0.4, lambda: webbrowser.open(url)).start()

    try:
        server.serve_forever()
    except KeyboardInterrupt:
        print("\nОстановка редактора...", flush=True)
    finally:
        server.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
