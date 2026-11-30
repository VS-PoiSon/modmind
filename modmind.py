import getpass
import os
from pathlib import Path
from urllib.error import HTTPError, URLError

from backend.proxyapi import reply


def main():
    key = os.environ.get("PROXYAPI_API_KEY") or getpass.getpass("Ключ ProxyAPI: ").strip()
    if not key:
        print("Ключ не введён.")
        return

    messages = []
    folder = Path.cwd()
    print(f"Claude Opus 5.5 | Папка: {folder}")
    print("/folder <путь> — выбрать папку мода | /reset — новый чат | /exit — выход")
    while True:
        prompt = input("\nВы: ").strip()
        if not prompt:
            continue
        command, _, value = prompt.partition(" ")
        if command == "/exit":
            return
        if command == "/reset":
            messages.clear()
            print("Новый чат.")
            continue
        if command == "/folder":
            if value.strip():
                try:
                    folder = Path(value.strip()).expanduser().resolve()
                except (OSError, RuntimeError, ValueError) as error:
                    print(f"Ошибка пути: {error}")
                    continue
            print(f"Папка мода: {folder}")
            continue

        pending = [*messages, {"role": "user", "content": prompt}]
        try:
            answer = reply(key, pending)
        except HTTPError as error:
            print(f"ProxyAPI вернул HTTP {error.code}.")
        except (URLError, OSError, ValueError, KeyError, IndexError, TypeError):
            print("Не удалось получить ответ от ProxyAPI. Можно повторить запрос.")
        else:
            messages = [*pending, {"role": "assistant", "content": answer}]
            print(f"\nOpus: {answer}")


if __name__ == "__main__":
    try:
        main()
    except (EOFError, KeyboardInterrupt):
        print()
