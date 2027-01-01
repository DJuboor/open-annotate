"""Messages of chats, whichever tool wrote them, in the shape of labels.Message.

Reads what the OpenAI and Anthropic APIs, LangChain, OpenTelemetry and ShareGPT files call a
message. Every model output and every tool result becomes a message of its own, because labels
point at single steps. What was measured about a step (model, tokens, timing, errors) is in its
`metadata`; what the model thought is in its `reasoning`.
"""

import json
import math
from datetime import UTC, datetime
from typing import Any

Json = dict[str, Any]

# Larger pictures inside messages are left out: every list of items would have to load them.
MAX_INLINE_IMAGE = 1024 * 1024

_ROLES = {
    "system": "system",
    "developer": "developer",
    "user": "user",
    "human": "user",
    "assistant": "assistant",
    "ai": "assistant",
    "gpt": "assistant",
    "bot": "assistant",
    "chatbot": "assistant",
    "model": "assistant",
    "tool": "tool",
    "function": "tool",
    "observation": "tool",
    "tool_response": "tool",
}
_CALLS = {
    "tool_use",
    "tool_call",
    "server_tool_use",
    "server_tool_call",
    "mcp_tool_use",
    "function_call",
    "custom_tool_call",
}
_THOUGHTS = {"thinking", "reasoning", "redacted_thinking"}
# Fields of a raw message that are read below, or that tell a reviewer nothing.
_READ = frozenset(
    [
        "role",
        "from",
        "type",
        "content",
        "parts",
        "value",
        "name",
        "tool_calls",
        "tool_call_id",
        "function_call",
        "metadata",
        "id",
        "additional_kwargs",
        "response_metadata",
        "usage_metadata",
        "example",
        "invalid_tool_calls",
        "index",
        "logprobs",
        "reasoning",
        "reasoning_content",
        "lc",
        "data",
        "call_id",
        "object",
        "usage",
        "audio",
        "tool_use_id",
    ]
)


# --- Small helpers -----------------------------------------------------------------------


def first(source: Json, *names: str) -> Any:
    """Return the first of these fields that has a value."""
    for name in names:
        if source.get(name) not in (None, "", [], {}):
            return source[name]
    return None


def as_object(value: Any) -> Json:
    """Return a value that should be an object, parsing it when it is JSON text."""
    value = parsed(value)
    return value if isinstance(value, dict) else {}


def parsed(value: Any) -> Any:
    """Parse JSON objects and arrays that were exported as text. Other values stay the same."""
    if isinstance(value, str) and value.lstrip()[:1] in ("{", "["):
        try:
            return json.loads(value)
        except ValueError:
            return value
    return value


def as_text(value: Any) -> str:
    """Return a value as people read it: text as it is, anything else as JSON."""
    if value is None:
        return ""
    return value if isinstance(value, str) else json.dumps(value, ensure_ascii=False, default=str)


def present(values: Json) -> Json:
    """Return the fields that have a value."""
    return {k: v for k, v in values.items() if v not in (None, "", [], {})}


def milliseconds(value: Any) -> float | None:
    """Return a point in time as milliseconds since 1970, from ISO text or a number."""
    if isinstance(value, str):
        try:
            value = float(value)
        except ValueError:
            try:
                moment = datetime.fromisoformat(value)
            except ValueError:
                return None
            return moment.replace(tzinfo=moment.tzinfo or UTC).timestamp() * 1000
    if not isinstance(value, int | float) or isinstance(value, bool) or not math.isfinite(value):
        return None
    # Nanoseconds, microseconds, milliseconds or seconds: today is 1.8e9 seconds after 1970.
    for limit, per_ms in ((1e17, 1e6), (1e14, 1e3), (1e11, 1)):
        if value >= limit:
            return value / per_ms
    return value * 1000


def iso_time(ms: float | None) -> str | None:
    """Return milliseconds since 1970 as ISO text, or None for nonsense."""
    if not ms:
        return None
    try:
        return datetime.fromtimestamp(ms / 1000, UTC).isoformat(timespec="milliseconds")
    except (ValueError, OverflowError, OSError):
        return None


def token_counts(usage: Any) -> Json:
    """Return token counts under one pair of names."""
    usage = as_object(usage)
    return present(
        {
            "input_tokens": first(
                usage, "input_tokens", "prompt_tokens", "input", "promptTokens", "inputTokens"
            ),
            "output_tokens": first(
                usage,
                "output_tokens",
                "completion_tokens",
                "output",
                "completionTokens",
                "outputTokens",
            ),
        }
    )


# --- Messages ----------------------------------------------------------------------------


def role_of(name: Any) -> str:
    """Return the role in the label contract for the name another tool uses.

    Raises:
        ValueError: If nobody uses this name.
    """
    plain = str(name or "").lower().removesuffix("chunk").removesuffix("message")
    if plain not in _ROLES:
        raise ValueError(f"unknown role {name!r} in a message")
    return _ROLES[plain]


def is_message(value: Json) -> bool:
    """Return whether an object is a message, rather than a piece of one or something else."""
    if "role" in value or value.get("lc") or ("from" in value and "value" in value):
        return True
    kind = str(value.get("type", "")).lower().removesuffix("chunk").removesuffix("message")
    return kind in _ROLES and ("content" in value or "data" in value)


def _call(raw: Json) -> Json:
    """Return a tool call in the OpenAI shape, where the arguments are JSON text."""
    raw = raw.get("tool_call") if isinstance(raw.get("tool_call"), dict) else raw
    function = raw["function"] if isinstance(raw.get("function"), dict) else raw
    arguments = next(
        (function[k] for k in ("arguments", "args", "input", "parameters") if k in function), {}
    )
    return {
        "id": first(raw, "call_id", "id", "tool_call_id"),
        "type": "function",
        "function": {
            "name": str(first(function, "name", "tool_name") or "tool"),
            "arguments": arguments if isinstance(arguments, str) else as_text(arguments or {}),
        },
    }


def image_part(url: str) -> Json:
    """Return a picture in a message. Large ones that are not links are replaced by a note."""
    if url.startswith("data:") and len(url) * 3 / 4 > MAX_INLINE_IMAGE:
        return {"type": "text", "text": f"[image of {len(url) * 3 // 4 // 1024:,} KB left out]"}
    return {"type": "image_url", "image_url": {"url": url}}


def _part(block: Json) -> Json:
    """Return a piece of message content in the OpenAI shape. Unknown pieces stay as they are."""
    kind = str(block.get("type", ""))
    text = first(block, "text", "content", "refusal")
    if kind in ("", "text", "input_text", "output_text", "refusal") and isinstance(text, str):
        return {"type": "text", "text": text}
    source = as_object(block.get("source"))
    if kind in ("image_url", "input_image"):
        link = block.get("image_url")
        link = link.get("url") if isinstance(link, dict) else link
        return image_part(link) if isinstance(link, str) else block
    if kind == "image" and source.get("url"):
        return image_part(str(source["url"]))
    if kind == "image" and source.get("data"):
        return image_part(f"data:{source.get('media_type', 'image/png')};base64,{source['data']}")
    if kind in ("video", "video_url", "input_video"):
        link = first(block, "video_url", "video", "url")
        link = first(link, "url") if isinstance(link, dict) else link
        return {"type": "video_url", "video_url": {"url": link}} if isinstance(link, str) else block
    if kind == "text" and not text:
        return {"type": "text", "text": ""}
    if (size := len(as_text(block))) > MAX_INLINE_IMAGE * 4 / 3:
        return {"type": "text", "text": f"[{kind or 'content'} of {size // 1024:,} KB left out]"}
    return block


def _content(parts: list[Json]) -> str | list[Json]:
    """Return plain text when a message is only text, because labels point into it."""
    if all(p.get("type") == "text" for p in parts):
        return "\n".join(p["text"] for p in parts if p["text"])
    return list(parts)  # the caller empties its own


def _is_result(kind: str) -> bool:
    return kind in ("tool_result", "tool_call_response") or kind.endswith(
        ("_tool_result", "_call_output")
    )


def tool_message(block: Json, name: str | None = None) -> Json:
    """Return the message for what a tool answered."""
    found = next((block[k] for k in ("content", "response", "result", "output") if k in block), "")
    if isinstance(found, list) and all(isinstance(b, dict) and "type" in b for b in found):
        parts = [_part(b) for b in found]
        texts = all(p.get("type") in ("text", "image_url") for p in parts)
        content = _content(parts) if texts else as_text(found)
    else:
        content = as_text(found)
    failed = block.get("is_error") or block.get("status") == "error"
    message = {
        "role": "tool",
        "tool_call_id": first(block, "tool_use_id", "tool_call_id", "call_id", "id"),
        "name": block.get("name") or name,
        "content": content,
        "metadata": {"error": True} if failed else None,
    }
    if isinstance(message["tool_call_id"], str):
        message["tool_call_id"] = message["tool_call_id"].strip()
    return {k: v for k, v in message.items() if v is not None}


def _measured(raw: Json) -> Json:
    """Return what a raw message says about itself besides its content."""
    about = {k: v for k, v in raw.items() if k not in _READ and not k.startswith("_")}
    response = as_object(raw.get("response_metadata"))
    about["model"] = first(raw, "model") or first(response, "model_name", "model")
    about["finish_reason"] = first(raw, "finish_reason", "stop_reason") or first(
        response, "finish_reason", "stop_reason"
    )
    about.pop("stop_reason", None)
    about |= token_counts(first(raw, "usage_metadata", "usage"))
    return present(about) | present(as_object(raw.get("metadata")))


def split_message(raw: Json, default_role: str) -> list[Json]:
    """Return one raw message as steps: an assistant's words and calls, and each tool result.

    Text that follows a tool call starts a new step, so the order inside a turn survives.
    """
    if raw.get("lc"):  # LangChain's constructor form
        raw = {"type": (raw.get("id") or [""])[-1]} | as_object(raw.get("kwargs"))
    elif isinstance(raw.get("data"), dict) and "content" in raw["data"]:
        raw = {"type": raw.get("type")} | raw["data"]
    if is_message(raw):
        role = role_of(raw.get("role") or raw.get("from") or raw.get("type"))
    else:
        role = default_role
    content = next((raw[k] for k in ("content", "parts", "value") if raw.get(k) is not None), None)
    if role == "tool" and not (
        isinstance(content, list)
        and any(isinstance(b, dict) and _is_result(str(b.get("type"))) for b in content)
    ):
        return [tool_message(raw | {"content": content})]

    steps: list[Json] = []
    parts: list[Json] = []
    calls: list[Json] = []
    thought = first(raw, "reasoning_content", "reasoning")
    thoughts: list[str] = [thought] if isinstance(thought, str) else []

    def end_step() -> None:
        if parts or calls or thoughts:
            said_by = "assistant" if calls or thoughts else role
            step: Json = {"role": said_by, "content": _content(parts)}
            if thoughts:
                step["reasoning"] = "\n".join(thoughts)
            if calls:
                step["tool_calls"] = list(calls)
            steps.append(step)
        parts.clear(), calls.clear(), thoughts.clear()

    for block in content if isinstance(content, list) else [content]:
        if block is None or block == "":
            continue
        block = {"type": "text", "text": as_text(block)} if not isinstance(block, dict) else block
        kind = str(block.get("type", ""))
        if _is_result(kind):
            end_step()
            steps.append(tool_message(block))
        elif kind in _CALLS:
            calls.append(_call(block))
        elif kind in _THOUGHTS:
            if calls:
                end_step()
            summary = block.get("summary")
            thought = first(block, "thinking", "text", "content", "reasoning")
            if isinstance(summary, list) and not thought:
                thought = "\n".join(s.get("text", "") for s in summary if isinstance(s, dict))
            if thought:
                thoughts.append(as_text(thought))
        else:
            if calls:
                end_step()
            parts.append(_part(block))

    extra = as_object(raw.get("additional_kwargs"))
    known = {c["id"] for c in calls} | {c["id"] for s in steps for c in s.get("tool_calls", [])}
    for listed in parsed(raw.get("tool_calls")) or extra.get("tool_calls") or []:
        call = _call(as_object(listed))
        if call["id"] is None or call["id"] not in known:
            calls.append(call)
    if legacy := as_object(raw.get("function_call") or extra.get("function_call")):
        calls.append(_call(legacy))
    end_step()
    if not steps:
        steps = [{"role": role, "content": ""}]
    if name := raw.get("name"):
        steps[-1].setdefault("name", str(name))
    if measured := steps[-1].get("metadata", {}) | _measured(raw):
        steps[-1]["metadata"] = measured
    return steps


def _with_thoughts(messages: list[Json]) -> list[Json]:
    """Join reasoning that was logged on its own to the message it led to."""
    joined: list[Json] = []
    for message in messages:
        before = joined[-1] if joined else {}
        only_thought = before.get("reasoning") and not (before["content"] or "tool_calls" in before)
        if only_thought and message["role"] == "assistant" and "reasoning" not in message:
            message = message | {"reasoning": joined.pop()["reasoning"]}
        joined.append(message)
    return joined


def _known(value: Any, role: str) -> list[Json] | None:
    """Return the messages in a value whose shape is known, or None."""
    if isinstance(value, list):
        if not value or not all(isinstance(v, dict | list | str) for v in value):
            return None
        if all(isinstance(v, str) for v in value):
            return None
        found: list[Json] = []
        loose: list[Any] = []  # pieces of content that belong to one message
        for entry in value:
            if isinstance(entry, dict) and not is_message(entry):
                if "type" not in entry and "text" not in entry:
                    return None
                loose.append(entry)
                continue
            if loose:
                found += split_message({"content": list(loose)}, role)
                loose.clear()
            found += messages_of(entry, role)
        return _with_thoughts(found + (split_message({"content": loose}, role) if loose else []))
    if not isinstance(value, dict):
        return None
    if is_message(value):
        return split_message(value, role)
    if choices := value.get("choices"):
        return [
            message | {"metadata": present({"finish_reason": c.get("finish_reason")}) | about}
            for c in choices
            for message in messages_of(c.get("message") or c.get("text"), "assistant")
            for about in [message.get("metadata", {})]
        ]
    if generations := value.get("generations"):
        flat = [g for some in generations for g in (some if isinstance(some, list) else [some])]
        return [m for g in flat for m in messages_of(g.get("message") or g.get("text"), role)]
    for name in ("messages", "message", "parts"):
        if value.get(name):
            return messages_of(value[name], role)
    if str(value.get("type")) in _CALLS or _is_result(str(value.get("type"))):
        return split_message({"content": [value]}, role)
    if len(filled := present(value)) == 1:
        ((name, only),) = filled.items()
        if name in ("input", "output", "text", "content", "prompt", "question", "query", "answer"):
            return messages_of(only, role)
    return None


def messages_of(value: Any, role: str = "user") -> list[Json]:
    """Return a value as messages: text, one message, or any of the lists that tools log.

    Args:
        value: Text, a message, a list of messages or content blocks, an API response, or any of
            these as JSON text.
        role: Who said it, where the value does not tell.
    """
    if value in (None, "", [], {}):
        return []
    found = _known(parsed(value), role)
    # Text that happens to be JSON, such as a structured answer, stays exactly as it was.
    return [{"role": role, "content": as_text(value)}] if found is None else found


def response_of(response_id: str, steps: list[Json], model: str | None = None) -> Json:
    """Return a labels.Response: plain text when the answer is one message, else its steps."""
    only = steps[0] if len(steps) == 1 else {}
    if not steps:
        only = {"content": ""}
    is_media = isinstance(only.get("content"), list) and only.keys() == {"role", "content"}
    if (is_media or isinstance(only.get("content"), str)) and "tool_calls" not in only:
        return present({"id": response_id, "model": model}) | {"content": only["content"]}
    return present({"id": response_id, "model": model, "messages": steps})
