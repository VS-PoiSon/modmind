import getpass
import os

import uvicorn


def main():
    if not os.environ.get("PROXYAPI_API_KEY", "").strip():
        key = getpass.getpass("Вставь ключ ProxyAPI и нажми Enter (ввод скрыт): ").strip()
        if not key:
            raise SystemExit("Ключ не введён.")
        os.environ["PROXYAPI_API_KEY"] = key
    uvicorn.run("backend.main:app", host="127.0.0.1", port=8000)


if __name__ == "__main__":
    main()
