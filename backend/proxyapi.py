import json
from urllib.request import Request, urlopen

MODEL = "anthropic/claude-opus-5-5"
URL = "https://api.proxyapi.ru/v1/chat/completions"


CHAT_OUTPUT_TOKENS = 16384


def completion(key, messages, max_tokens=CHAT_OUTPUT_TOKENS):
    request = Request(
        URL,
        data=json.dumps({"model": MODEL, "messages": messages, "max_tokens": max_tokens}).encode(),
        headers={"Authorization": f"Bearer {key}", "Content-Type": "application/json"},
    )
    with urlopen(request, timeout=240) as response:
        choice = json.load(response)["choices"][0]
    message = choice["message"]
    text = message.get("content")
    if isinstance(text, list):
        text = "".join(part["text"] for part in text if isinstance(part, dict)
                       and part.get("type") in ("text", "output_text") and isinstance(part.get("text"), str))
    return text or message.get("refusal") or "", choice.get("finish_reason")


def reply(key, messages):
    return completion(key, messages, max_tokens=4096)[0]
