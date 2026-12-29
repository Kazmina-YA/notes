#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 2 || $# -gt 3 ]]; then
  echo "Использование: ./new-post.sh <slug> \"<Заголовок>\" [Автор]" >&2
  echo "Пример: ./new-post.sh moya-statya \"Моя новая статья\" \"Яна\"" >&2
  exit 1
fi

SLUG="$1"
TITLE="$2"
AUTHOR="${3:-Яна}"

if [[ ! "$SLUG" =~ ^[a-z0-9-]+$ ]]; then
  echo "Ошибка: slug должен содержать только строчные латинские буквы, цифры и дефис." >&2
  exit 1
fi

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
TEMPLATE_FILE="$ROOT_DIR/template/index.html"
POST_DIR="$ROOT_DIR/posts/$SLUG"
POST_FILE="$POST_DIR/index.html"

if [[ ! -f "$TEMPLATE_FILE" ]]; then
  echo "Ошибка: не найден шаблон $TEMPLATE_FILE" >&2
  exit 1
fi

if [[ -e "$POST_DIR" ]]; then
  echo "Ошибка: папка $POST_DIR уже существует." >&2
  exit 1
fi

mkdir -p "$POST_DIR/images"
cp "$TEMPLATE_FILE" "$POST_FILE"

python3 - "$POST_FILE" "$TITLE" "$AUTHOR" "$SLUG" <<'PY'
import datetime
import html
import sys
from pathlib import Path

path = Path(sys.argv[1])
title_raw = sys.argv[2]
author_raw = sys.argv[3]
slug = sys.argv[4]

months = [
    "января", "февраля", "марта", "апреля", "мая", "июня",
    "июля", "августа", "сентября", "октября", "ноября", "декабря",
]

today = datetime.date.today()
date_iso = today.isoformat()
date_human = f"{today.day} {months[today.month - 1]} {today.year}"

title_esc = html.escape(title_raw, quote=True)
author_esc = html.escape(author_raw, quote=True)

content = path.read_text(encoding="utf-8")
content = content.replace("Заголовок статьи", title_esc)
content = content.replace("<span>Яна</span>", f"<span>{author_esc}</span>")
content = content.replace("2026-12-29", date_iso)
content = content.replace("29 декабря 2026", date_human)
content = content.replace("posts/slug/", f"posts/{slug}/")

path.write_text(content, encoding="utf-8")
PY

echo "Создан черновик: $POST_FILE"
echo "Папка для картинок: $POST_DIR/images"
echo "Не забудьте добавить ссылку на posts/$SLUG/ в $ROOT_DIR/index.html"
