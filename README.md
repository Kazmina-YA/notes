# Страницы в стиле Telegraph

Простой статический сайт для статей и заметок со своими картинками — без сборки, базы данных и сторонних фотохостингов. Готов к публикации на GitHub Pages.

## Структура

- `index.html` — главная страница со списком статей.
- `assets/style.css` — оформление (светлая и тёмная тема, типографика, галереи, лайтбокс).
- `assets/article.js` — переключение темы и просмотр картинок на весь экран.
- `template/index.html` — шаблон новой статьи.
- `posts/<slug>/` — папка отдельной статьи и её изображений (`images/`).
- `new-post.sh` — скрипт создания черновика новой статьи.
- `.nojekyll` — отключает обработку Jekyll на GitHub Pages.

## Новая статья

Через скрипт:

```bash
./new-post.sh moya-statya "Моя новая статья" "Яна"
```

Скрипт создаст `posts/moya-statya/index.html` с сегодняшней датой и пустую папку `posts/moya-statya/images/`. После этого добавьте ссылку на статью в `index.html`.

Можно и вручную: скопируйте папку `template/` в `posts/<slug>/`, создайте рядом `images/` и отредактируйте `index.html`.

## Как вставлять картинки

Положите файлы в `posts/<slug>/images/` и ссылайтесь на них относительным путём.

Обычная картинка:

```html
<figure>
  <img src="images/photo.jpg" alt="Описание картинки" />
  <figcaption>Подпись</figcaption>
</figure>
```

Широкая картинка (на больших экранах чуть шире текста):

```html
<figure class="wide">
  <img src="images/cover.jpg" alt="Обложка" />
  <figcaption>Подпись</figcaption>
</figure>
```

Галерея из 2 картинок (для 3 колонок добавьте `cols-3`):

```html
<figure class="gallery">
  <div class="gallery-grid">
    <img src="images/photo-1.jpg" alt="Первое фото" />
    <img src="images/photo-2.jpg" alt="Второе фото" />
  </div>
  <figcaption>Общая подпись</figcaption>
</figure>
```

Все картинки внутри `<figure>` автоматически открываются крупно по клику (лайтбокс).

## Превью ссылок в Telegram (`og:image`)

Чтобы ссылка на статью красиво раскрывалась в Telegram и соцсетях, укажите полный URL к `.jpg` или `.png` файлу в `<head>` статьи:

```html
<meta property="og:image" content="https://kazmina-ya.github.io/ИМЯ-РЕПОЗИТОРИЯ/posts/slug/images/cover.jpg" />
```

## Локальный просмотр

Открыть пример прямо в браузере:

```bash
open posts/example/index.html
```

Или поднять локальный сервер:

```bash
python3 -m http.server 8000
```

Затем открыть `http://localhost:8000`.

## Публикация на GitHub Pages

1. Создайте публичный репозиторий и отправьте файлы (подставьте нужное имя):

```bash
gh repo create ИМЯ-РЕПОЗИТОРИЯ --public --source=. --push
```

2. Включите GitHub Pages для ветки `main` (корень `/`):

```bash
gh api -X POST repos/Kazmina-YA/ИМЯ-РЕПОЗИТОРИЯ/pages -f source='{"branch":"main","path":"/"}'
```

Через пару минут сайт откроется по адресу `https://kazmina-ya.github.io/ИМЯ-РЕПОЗИТОРИЯ/`.

Дальше новые статьи публикуются обычным `git add . && git commit -m "Новая статья" && git push`.
