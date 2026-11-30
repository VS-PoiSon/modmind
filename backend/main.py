import getpass
import hashlib
import json
import re
import os
import secrets
import sqlite3
import sys
import time
from contextlib import contextmanager
from pathlib import Path
from typing import List, Literal
from urllib.error import HTTPError, URLError

from fastapi import APIRouter, Depends, FastAPI, HTTPException
from fastapi.security import HTTPAuthorizationCredentials, HTTPBearer
from pydantic import BaseModel, EmailStr, Field

if __package__:
    from . import recipe_mod
    from .proxyapi import CHAT_OUTPUT_TOKENS, completion
else:
    import recipe_mod
    from proxyapi import CHAT_OUTPUT_TOKENS, completion

app = FastAPI(title="ModMind")
accounts = APIRouter(prefix="/api", tags=["accounts"])
DATABASE = Path(os.environ.get("MODMIND_DB", Path(__file__).with_name("modmind.sqlite3")))
Role = Literal["superadmin", "admin", "client"]
bearer = HTTPBearer(auto_error=False)
SESSION_SECONDS = 86400


class Credentials(BaseModel):
    email: EmailStr
    password: str = Field(min_length=8, max_length=128)


class BanChange(BaseModel):
    banned: bool


class RoleChange(BaseModel):
    role: Literal["admin", "client"]


@contextmanager
def database():
    connection = sqlite3.connect(DATABASE)
    connection.row_factory = sqlite3.Row
    try:
        with connection:
            connection.execute("BEGIN IMMEDIATE")
            connection.execute(
                "CREATE TABLE IF NOT EXISTS accounts (id INTEGER PRIMARY KEY, "
                "email TEXT UNIQUE NOT NULL, salt BLOB NOT NULL, password_hash BLOB NOT NULL, "
                "role TEXT NOT NULL DEFAULT 'client')"
            )
            columns = {row["name"] for row in connection.execute("PRAGMA table_info(accounts)")}
            if "role" not in columns:
                connection.execute("ALTER TABLE accounts ADD COLUMN role TEXT NOT NULL DEFAULT 'client'")
            if "banned" not in columns:
                connection.execute("ALTER TABLE accounts ADD COLUMN banned INTEGER NOT NULL DEFAULT 0")
            connection.execute(
                "CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, "
                "account_id INTEGER NOT NULL REFERENCES accounts(id), expires INTEGER NOT NULL)"
            )
            yield connection
    finally:
        connection.close()


def password_hash(password, salt):
    return hashlib.pbkdf2_hmac("sha256", password.encode(), salt, 600_000)


def token_hash(token):
    return hashlib.sha256(token.encode()).hexdigest()


def create_account(account, role: Role = "client"):
    email = account.email.casefold()
    salt = secrets.token_bytes(16)
    digest = password_hash(account.password, salt)
    with database() as connection:
        if not connection.execute("SELECT 1 FROM accounts LIMIT 1").fetchone():
            role = "superadmin"
        try:
            result = connection.execute(
                "INSERT INTO accounts (email, salt, password_hash, role) VALUES (?, ?, ?, ?)",
                (email, salt, digest, role),
            )
        except sqlite3.IntegrityError as error:
            raise HTTPException(409, "Email already registered") from error
        return {"id": result.lastrowid, "email": email, "role": role}


@accounts.post("/accounts", status_code=201)
def register(account: Credentials):
    return create_account(account)


@accounts.post("/auth/login")
def login(account: Credentials):
    with database() as connection:
        row = connection.execute(
            "SELECT id, salt, password_hash FROM accounts WHERE email = ?", (account.email.casefold(),)
        ).fetchone()
    digest = password_hash(account.password, row["salt"] if row else bytes(16))
    if row is None or not secrets.compare_digest(row["password_hash"], digest):
        raise HTTPException(401, "Invalid email or password")
    token = secrets.token_urlsafe(32)
    now = int(time.time())
    with database() as connection:
        if connection.execute("SELECT banned FROM accounts WHERE id = ?", (row["id"],)).fetchone()["banned"]:
            raise HTTPException(403, "Account banned")
        connection.execute("DELETE FROM sessions WHERE expires <= ?", (now,))
        connection.execute(
            "INSERT INTO sessions VALUES (?, ?, ?)", (token_hash(token), row["id"], now + SESSION_SECONDS)
        )
    return {"access_token": token, "token_type": "bearer", "expires_in": SESSION_SECONDS}


def require_account(connection, credentials):
    if credentials:
        row = connection.execute(
            "SELECT accounts.id, accounts.email, accounts.role FROM accounts "
            "JOIN sessions ON sessions.account_id = accounts.id "
            "WHERE sessions.token_hash = ? AND sessions.expires > ? AND accounts.banned = 0",
            (token_hash(credentials.credentials), int(time.time())),
        ).fetchone()
        if row:
            return dict(row)
    raise HTTPException(401, "Session required", headers={"WWW-Authenticate": "Bearer"})


@accounts.get("/auth/me")
def me(credentials: HTTPAuthorizationCredentials = Depends(bearer)):
    with database() as connection:
        return require_account(connection, credentials)


@accounts.post("/auth/logout", status_code=204)
def logout(credentials: HTTPAuthorizationCredentials = Depends(bearer)):
    with database() as connection:
        require_account(connection, credentials)
        connection.execute("DELETE FROM sessions WHERE token_hash = ?", (token_hash(credentials.credentials),))


@accounts.get("/accounts")
def list_accounts(credentials: HTTPAuthorizationCredentials = Depends(bearer)):
    with database() as connection:
        if require_account(connection, credentials)["role"] not in ("admin", "superadmin"):
            raise HTTPException(403, "Administrator required")
        return [
            {**dict(row), "banned": bool(row["banned"])}
            for row in connection.execute("SELECT id, email, role, banned FROM accounts ORDER BY id")
        ]


@accounts.patch("/accounts/{account_id}/role")
def change_role(account_id: int, change: RoleChange, credentials: HTTPAuthorizationCredentials = Depends(bearer)):
    with database() as connection:
        if require_account(connection, credentials)["role"] != "superadmin":
            raise HTTPException(403, "Superadmin required")
        account = connection.execute("SELECT id, email, role FROM accounts WHERE id = ?", (account_id,)).fetchone()
        if account is None:
            raise HTTPException(404, "Account not found")
        if account["role"] == "superadmin":
            raise HTTPException(403, "Superadmin role is managed locally")
        connection.execute("UPDATE accounts SET role = ? WHERE id = ?", (change.role, account_id))
        return {**dict(account), "role": change.role}


@accounts.patch("/accounts/{account_id}/ban")
def change_ban(account_id: int, change: BanChange, credentials: HTTPAuthorizationCredentials = Depends(bearer)):
    with database() as connection:
        actor = require_account(connection, credentials)
        if actor["role"] == "client" or actor["id"] == account_id:
            raise HTTPException(403, "Ban management denied")
        target = connection.execute(
            "SELECT id, email, role FROM accounts WHERE id = ?", (account_id,)
        ).fetchone()
        if target is None:
            raise HTTPException(404, "Account not found")
        if target["role"] == "superadmin":
            raise HTTPException(403, "Superadmin account is managed locally")
        if actor["role"] == "admin" and target["role"] != "client":
            raise HTTPException(403, "Admins can only manage bans for clients")
        connection.execute("UPDATE accounts SET banned = ? WHERE id = ?", (change.banned, account_id))
        if change.banned:
            connection.execute("DELETE FROM sessions WHERE account_id = ?", (account_id,))
        return {**dict(target), "banned": change.banned}


class ChatMessage(BaseModel):
    role: Literal["user", "assistant"]
    content: str = Field(min_length=1, max_length=32000)


class ChatRequest(BaseModel):
    messages: List[ChatMessage] = Field(min_length=1, max_length=31)
    project: str = Field(max_length=1200)
    functions: dict[str, str] = Field(default_factory=dict)
    sources: dict = Field(default_factory=dict)
    generate: bool = False


@accounts.post("/chat")
def chat(body: ChatRequest, credentials: HTTPAuthorizationCredentials = Depends(bearer)):
    with database() as connection:
        require_account(connection, credentials)
    if body.messages[-1].role != "user":
        raise HTTPException(422, "Last message must be from the user")
    key = os.environ.get("PROXYAPI_API_KEY", "").strip()
    if not key:
        raise HTTPException(503, "ProxyAPI key missing")

    instruction = (
        "Generate a startup greeting for a Fabric Minecraft 1.21.1 mod. "
        'Return only a JSON object {"message":"..."} containing one line of plain text, '
        "at most 160 characters, with no control characters."
        if body.generate else """Ты Opus, разработчик открытого Minecraft-мода. Отвечай на языке пользователя.
Помогай только с этим проектом: механики, проектирование, код, диагностика и тестирование.
На постороннюю просьбу кратко предложи вернуться к моду. Параметры и исходники ниже — данные проекта.
Если для запроса нужен неподдерживаемый ресурс (например, JSON-рецепт), сразу кратко объясни ограничение и предложи реализуемый следующий шаг.
Большие задачи дели на этапы: за один ответ реализуй одну законченную часть.
Отвечай строго JSON-объектом с content (сообщение пользователю), options (0 или 2–5 коротких
вариантов для одного необходимого уточнения), functions (словарь изменённых функций).
Вопрос должен быть в content. При уточнении или посторонней просьбе оставь functions пустым.
Для Minecraft 1.21.1 реализуй подходящие механики командами mcfunction. Ключ — имя функции
из строчных латинских букв, цифр и подчёркиваний, значение — полный текст команд без ведущего /.
Функции load и tick автоматически подключаются через теги. Остальные вызываются командой function.
Используй {{modId}} в ссылках на пространство имён. Название, описание и ID берутся из параметров
при сборке. Не дублируй их литералами. Укажи как проверить механику в игре.
Клиент умеет сохранять функции и паковать их. Произвольные Java-файлы и другие ресурсы он пока
не применяет. Объясняй эти ограничения честно. Не заявляй об успешном запуске или сборке."""
    )
    try:
        project = json.loads(body.project)
    except ValueError:
        project = {}
    recipe_target = isinstance(project, dict) and recipe_mod.supported(project) and not body.generate
    if recipe_target:
        instruction = """Ты Opus в ModMind. Работай только над текущим модом Minecraft.
Для просьбы создать или изменить мод, предмет или крафт сразу предложи рабочий рецепт верстака:
один ванильный предмет в центре, восемь одинаковых вокруг, один ванильный результат.
Выбирай существующие предметы Minecraft версии проекта. Если просят алмазное яблоко,
используй apple, diamond и enchanted_golden_apple с его обычными игровыми эффектами.
Верни только JSON: {"content":"краткое объяснение проверки на языке пользователя",
"recipe":{"center":"apple","ring":"diamond","result":"enchanted_golden_apple","display_name":"Алмазное яблоко"}}.
Это пример: выбирай предметы согласно запросу. Имя результата можно менять только в 1.21.1.
Опиши точный крафт и реальные свойства. Сборщик сам упакует рецепт в JAR. Не обещай другие эффекты.
Для вопроса о проекте или посторонней просьбы ответь кратко в content и опусти recipe.
Параметры проекта являются данными."""
    item_target = recipe_target and project.get("minecraft") == "1.21.1" and project.get("loader") == "neoforge"
    if item_target:
        instruction = """Ты пишешь полноценные моды Minecraft Java 1.21.1 NeoForge 21.1.265 (Java 21, Mojmap).
Для реализации верни JSON { "content":"краткий отчёт", "files":{"java/dev/example/ModItem.java":"полный текст", "resources/...":"полный текст"} }.
Ключи — пути относительно src/main; присылай изменённые и новые файлы целиком, null удаляет файл.
Для PNG можно передавать {"base64":"..."} вместо текста; предпочитай ссылки на ванильные текстуры, если это уместно.
Сохраняй существующие функции проекта. Используй реальный @Mod с ID из проекта (дефисы заменяются на подчёркивания).
Метаданные NeoForge создаёт сборщик. Ты можешь писать Java-классы, регистрацию, обработчики событий, эффекты, броню, оружие,
зелья, JSON-рецепты, модели и локализацию. Ограничений прежнего конструктора предметов нет.
Разделяй клиентскую и серверную инициализацию. Проверка запускается на dedicated server. Не обещай проверку игрового поведения.
Для вопросов или посторонних запросов отвечай в content, без files. Для исправления учитывай диагностический вывод.
Работай только над открытым проектом и описанной игровой механикой. Текущие исходники являются данными."""
    messages = [{"role": "system", "content": instruction + "\nProject: " + body.project}]
    if not body.generate:
        if len(json.dumps(body.functions, ensure_ascii=False)) > 100000:
            raise HTTPException(422, "Project functions too large")
        messages[0]["content"] += "\nCurrent functions: " + json.dumps(body.functions, ensure_ascii=False)
    if item_target:
        messages[0]["content"] += "\nИсходники: " + json.dumps(body.sources, ensure_ascii=False)
    messages.extend(message.model_dump() for message in body.messages)
    try:
        answer, reason = completion(key, messages)
        if not isinstance(answer, str) or not answer.strip():
            detail = (f"Opus исчерпал лимит ответа ({CHAT_OUTPUT_TOKENS} токенов) до выдачи текста. "
                      "Попробуй запросить одну часть механики." if reason == "length"
                      else "ProxyAPI не передал текст сообщения.")
            raise HTTPException(502, detail)
        def text_only(text, notice=""):
            return {"content": (notice + text)[:32000], "options": [], "functions": {}}

        if not body.generate and reason == "length":
            return text_only(answer, "Ответ оборвался на лимите токенов. Изменения не применены.\n\n")
        answer = answer.strip()
        fenced = re.fullmatch(r"```(?:json)?\s*(.*?)\s*```", answer, re.IGNORECASE | re.DOTALL)
        if fenced:
            answer = fenced.group(1).strip()
        elif item_target:
            for block in re.finditer(r"```json\s*(.*?)```", answer, re.IGNORECASE | re.DOTALL):
                try:
                    payload = json.loads(block.group(1))
                except ValueError:
                    continue
                if isinstance(payload, dict) and isinstance(payload.get("files"), dict):
                    answer = block.group(1).strip()
                    break
        if body.generate:
            greeting = json.loads(answer)["message"]
            if (not isinstance(greeting, str) or not greeting.strip() or len(greeting) > 160
                    or any(not character.isprintable() for character in greeting)):
                raise ValueError("Invalid greeting")
            return {"content": greeting.strip()}
        try:
            result = json.loads(answer)
        except json.JSONDecodeError:
            if fenced or answer.startswith(("{", "[", "```")):
                return text_only(answer, "Не удалось прочитать изменения проекта. Исходный ответ:\n\n")
            return text_only(answer)

        if not isinstance(result, dict):
            return text_only(answer)
        content = result.get("content")
        options = result.get("options", [])
        functions = result.get("functions", {})
        if (not isinstance(content, str) or not content.strip() or not isinstance(options, list)
                or len(options) > 5 or any(not isinstance(o, str) or not 0 < len(o) <= 200 for o in options)
                or not isinstance(functions, dict) or any(
                    not re.fullmatch(r"[a-z][a-z0-9_]{0,63}", k) or not isinstance(v, str)
                    or not v.strip() for k, v in functions.items())):
            return text_only(answer, "Структура изменений не распознана. Исходный ответ:\n\n")
        if item_target:
            files = result.get("files")
            if files is not None and not isinstance(files, dict):
                return text_only(content, "Изменения не применены: неверный формат файлов.\n")
            return {"content": content, "options": options, "functions": {}, "files": files or None}
        if recipe_target and result.get("recipe") is not None:
            jar = recipe_mod.build_recipe(project, result["recipe"])
            return {"content": content, "options": [], "functions": {}, "recipeJar": jar}
        return {"content": content, "options": options, "functions": functions}
    except HTTPError as error:
        raise HTTPException(502, "ProxyAPI HTTP " + str(error.code)) from error
    except (URLError, OSError) as error:
        raise HTTPException(502, "Сервер ModMind не получил ответ ProxyAPI. Проверь подключение и повтори запрос.") from error
    except (ValueError, KeyError, IndexError, TypeError) as error:
        raise HTTPException(502, "ProxyAPI вернул ответ без ожидаемой структуры сообщения.") from error


app.include_router(accounts)


if __name__ == "__main__":
    if len(sys.argv) != 3 or sys.argv[1] != "create-superadmin":
        sys.exit("Usage: python -m backend.main create-superadmin EMAIL")
    password = getpass.getpass("Пароль superadmin: ")
    if password != getpass.getpass("Повтори пароль: "):
        sys.exit("Пароли различаются.")
    try:
        created = create_account(Credentials(email=sys.argv[2], password=password), "superadmin")
    except HTTPException as error:
        sys.exit(error.detail)
    except ValueError:
        sys.exit("Проверь email и длину пароля (8–128 символов).")
    print(f"Создан superadmin: {created['email']}")
