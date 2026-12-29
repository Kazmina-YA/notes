"""Подключение бота-редактора. Запускать через «Подключить бота.command».

Ключи вводятся вручную, на экране не видны и сохраняются только
в секретах Cloudflare Worker: ни в файлы, ни в git они не попадают.
"""
import getpass
import json
import os
import secrets
import subprocess
import sys
import tempfile
import urllib.error
import urllib.request
from pathlib import Path

BOT_DIR = Path(__file__).resolve().parent
ROOT = BOT_DIR.parent
REPO = "Kazmina-YA/notes"
SITE = "https://yana-blog.pages.dev"
WRANGLER = ["npx", "--yes", "wrangler@4"]
GH_TOKEN_URL = (
    "https://github.com/settings/personal-access-tokens/new"
    "?name=notes-editor&target_name=Kazmina-YA&expires_in=366&contents=write"
)


def request(url, data=None, headers=None):
    body = json.dumps(data).encode() if data is not None else None
    head = {"Content-Type": "application/json", "User-Agent": "notes-editor", **(headers or {})}
    try:
        with urllib.request.urlopen(urllib.request.Request(url, body, head), timeout=20) as res:
            return res.status, json.load(res)
    except urllib.error.HTTPError as err:
        try:
            return err.code, json.load(err)
        except ValueError:
            return err.code, {}


def hmac_hex(key, text):
    import hashlib
    import hmac

    return hmac.new(key.encode(), text.encode(), hashlib.sha256).hexdigest()


def stop(text):
    print("\n✗ " + text)
    sys.exit(1)


def wrangler(*args, **kwargs):
    return subprocess.run([*WRANGLER, *args], cwd=BOT_DIR, **kwargs)


def ask_bot_token():
    print("\nШаг 2 из 3. Бот")
    print("В Telegram откройте @BotFather, отправьте /newbot и следуйте подсказкам.")
    subprocess.run(["open", "https://t.me/BotFather"])
    while True:
        token = getpass.getpass("Вставьте токен бота (на экране не виден) и нажмите Enter: ").strip()
        try:
            _, data = request(f"https://api.telegram.org/bot{token}/getMe")
        except (urllib.error.URLError, ValueError):
            data = {}
        if data.get("ok"):
            print("✓ Бот найден: @" + data["result"]["username"])
            return token, data["result"]["username"]
        print("Токен не подошёл, попробуйте ещё раз.")


def ask_github_token():
    print("\nШаг 3 из 3. Доступ к сайту на GitHub")
    print("В браузере выберите Only select repositories → notes.")
    print("В Permissions должно стоять Contents: Read and write. Нажмите Generate token.")
    subprocess.run(["open", GH_TOKEN_URL])
    while True:
        token = getpass.getpass("Вставьте токен GitHub (на экране не виден) и нажмите Enter: ").strip()
        # Обычный «классический» токен открыл бы серверу все репозитории
        if not token.startswith("github_pat_"):
            print("Нужен токен, который начинается с github_pat_.")
            continue
        status, data = request(
            f"https://api.github.com/repos/{REPO}", headers={"Authorization": f"Bearer {token}"}
        )
        if status == 200 and data.get("permissions", {}).get("push"):
            print("✓ Доступ к notes есть")
            return token
        print("У токена нет записи в notes: проверьте репозиторий и право Contents.")


def main():
    owner_file = BOT_DIR / ".owner"
    owner = owner_file.read_text().strip() if owner_file.exists() else ""
    if not owner.isdigit():
        stop("Нет файла bot/.owner с вашим Telegram ID.")
    if subprocess.run(["git", "status", "--porcelain", "studio/config.js"], cwd=ROOT, capture_output=True, text=True).stdout.strip():
        stop("В studio/config.js есть несохранённые изменения.")

    print("Шаг 1 из 3. Cloudflare")
    who = wrangler("whoami", capture_output=True, text=True)
    if "not authenticated" in (who.stdout + who.stderr).lower() or who.returncode:
        print("Откроется браузер: войдите или зарегистрируйтесь (бесплатно) и нажмите Allow.")
        if wrangler("login").returncode:
            stop("Не удалось войти в Cloudflare.")
    print("✓ Cloudflare подключён")

    # Сервер разворачиваем до ввода ключей: если Cloudflare откажет, их не придётся вводить заново
    print("\nЗапускаю сервер бота. Если спросят про адрес workers.dev, придумайте любое имя.")
    with tempfile.TemporaryDirectory() as tmp:
        out = Path(tmp) / "out.ndjson"
        env = {**os.environ, "WRANGLER_OUTPUT_FILE_PATH": str(out)}
        if wrangler("deploy", env=env).returncode or not out.exists():
            stop("Cloudflare не принял сервер, текст ошибки выше.")
        entries = [json.loads(line) for line in out.read_text().splitlines() if line.strip()]
    targets = [t for e in entries if e.get("type") == "deploy" for t in e.get("targets") or []]
    api = next((t for t in targets if "workers.dev" in t), "").rstrip("/")
    if not api:
        stop("Не удалось узнать адрес сервера.")
    if not api.startswith("https://"):
        api = "https://" + api

    bot_token, username = ask_bot_token()
    session_secret = secrets.token_hex(32)
    payload = {
        "BOT_TOKEN": bot_token,
        "SESSION_SECRET": session_secret,
        "OWNER_ID": owner,
    }
    saved = wrangler("secret", "list", capture_output=True, text=True)
    if saved.returncode == 0 and '"GITHUB_TOKEN"' in saved.stdout and "--github" not in sys.argv:
        print("✓ Ключ GitHub уже сохранён (заменить: python3 bot/ustanovka.py --github)")
    else:
        payload["GITHUB_TOKEN"] = ask_github_token()
    if wrangler("secret", "bulk", input=json.dumps(payload), text=True).returncode:
        stop("Не удалось сохранить ключи в Cloudflare.")

    tg = f"https://api.telegram.org/bot{bot_token}/"
    calls = {
        "setWebhook": {
            "url": api + "/webhook",
            "secret_token": hmac_hex(session_secret, "webhook"),
            "allowed_updates": ["message"],
        },
        "setChatMenuButton": {
            "chat_id": int(owner),
            "menu_button": {
                "type": "web_app",
                "text": "Редактор",
                "web_app": {"url": SITE + "/studio/"},
            },
        },
    }
    for method, data in calls.items():
        _, res = request(tg + method, data)
        # Кнопку меню Telegram ставит только после первого «Старт», это не ошибка
        if not res.get("ok") and method == "setWebhook":
            stop("Telegram не принял адрес сервера: " + str(res.get("description")))

    (ROOT / "studio" / "config.js").write_text(
        "// Заполняется установщиком бота. Секретов здесь нет.\n"
        "// Публичный адрес сайта: его получают ссылки на статьи.\n"
        f'window.TL_SITE = "{SITE}";\n'
        f"window.TL_BOT = {json.dumps({'api': api, 'username': username})};\n",
        encoding="utf-8",
    )
    for cmd in (
        ["git", "add", "studio/config.js"],
        ["git", "commit", "-q", "-m", "Connect editor bot", "--", "studio/config.js"],
        ["git", "pull", "-q", "--rebase", "--autostash"],
        ["git", "push", "-q"],
    ):
        if subprocess.run(cmd, cwd=ROOT).returncode:
            stop("Бот работает, но адрес не отправился на сайт. Напишите об этом Claude.")

    print(f"\n✓ Готово. Через минуту откройте https://t.me/{username} и нажмите «Старт».")
    subprocess.run(["open", f"https://t.me/{username}"])


if __name__ == "__main__":
    try:
        main()
    except KeyboardInterrupt:
        stop("Остановлено. Можно запустить ещё раз.")
