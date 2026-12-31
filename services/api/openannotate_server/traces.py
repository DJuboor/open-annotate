"""Agent traces as chats, so that people can review them step by step.

Two families of files hold traces:
    - Logs of requests, in the shapes of the OpenAI and Anthropic APIs: one row is one trace.
    - Spans, as OpenTelemetry collectors, LangSmith and Langfuse export them: one trace is spread
      over many rows, in any order. They are grouped in a temporary file, not in memory.

Steps are in the order things happened. messages.py explains what a step looks like.
"""

import json
import sqlite3
from collections.abc import Callable, Iterable, Iterator
from dataclasses import dataclass, field
from typing import Any

from openannotate_server.messages import (
    Json,
    as_object,
    as_text,
    first,
    is_message,
    iso_time,
    messages_of,
    milliseconds,
    parsed,
    present,
    response_of,
    split_message,
    token_counts,
    tool_message,
)

SPAN_FORMATS = ("opentelemetry", "langsmith", "langfuse")


@dataclass
class Trace:
    """One trace, ready to become a chat item. key is empty when the source gave it no id."""

    row: int
    key: str | None
    content: Json
    metadata: Json = field(default_factory=dict)
    tags: list[str] = field(default_factory=list)


@dataclass
class Unreadable:
    """A row or trace that could not be understood, and why."""

    row: int
    key: str | None
    message: str


@dataclass
class _Span:
    """The part of a span that a reviewer sees, whatever exported it."""

    id: str
    parent: str | None
    name: str
    kind: str  # "model", "tool", or "other" for the code around them
    start: float
    end: float
    inputs: list[Json] = field(default_factory=list)
    outputs: list[Json] = field(default_factory=list)
    tool: str | None = None
    call_id: str | None = None
    arguments: Any = None
    result: Any = None
    tools: Any = None
    metadata: Json = field(default_factory=dict)


# --- Logs of requests --------------------------------------------------------------------


# Fields of a logged request that become messages. The others are metadata of the item.
_NOT_METADATA = frozenset(
    {
        *("messages", "input", "prompt", "system", "instructions", "tools", "functions"),
        *("response", "result", "output", "choices", "completion", "content", "role"),
        *("request", "body", "kwargs", "metadata", "error", "object", "usage", "type"),
        *("stop_reason", "stop_sequence", "stream"),
    }
)


def _response_of(value: Json) -> tuple[Any, str | None]:
    """Return the response in a logged request, and what went wrong with it."""
    response = parsed(first(value, "response", "result", "completion"))
    if response is None and (value.get("choices") or value.get("stop_reason")):
        response = value
    if response is None and value.get("output") is not None:
        response = value if isinstance(value["output"], list) else parsed(value["output"])
    error = value.get("error")
    if isinstance(response, dict):
        error = error or response.get("error")
        if isinstance(response.get("body"), dict):  # OpenAI's batch output
            response = response["body"]
            error = error or response.get("error")
        elif isinstance(response.get("message"), dict) and "type" in response:  # Anthropic's
            response = response["message"]
    if isinstance(error, dict):
        inner = as_object(error.get("error")) or error
        error = inner.get("message") or as_text(error)
        if isinstance(response, dict) and not first(response, "choices", "content", "output"):
            response = None
    return response, as_text(error) or None


def read_log(value: Any) -> tuple[str | None, Json, Json]:
    """Return the key, content and metadata of a logged request with its response.

    Raises:
        ValueError: If there is no conversation in it.
    """
    if isinstance(value, list):
        value = {"messages": value}
    if not isinstance(value, dict):
        raise ValueError("this row is not a JSON object")
    response, error = _response_of(value)
    request = as_object(first(value, "request", "body", "kwargs")) or value
    if isinstance(request.get("body"), dict):
        request = request["body"]
    messages = [
        m | {"role": "system"} for m in messages_of(first(request, "system", "instructions"))
    ]
    messages += messages_of(first(request, "messages", "input", "prompt"))

    responses: list[Json] = []
    answer = as_object(response) if not isinstance(response, str) else {}
    if len(answer.get("choices") or []) > 1:
        for n, choice in enumerate(answer["choices"], 1):
            steps = messages_of({"choices": [choice]}, "assistant")
            responses.append(response_of(str(n), steps, answer.get("model")))
        outputs = []
    elif isinstance(answer.get("output"), list):  # OpenAI's Responses API
        outputs = messages_of(answer["output"], "assistant")
    else:
        outputs = messages_of(response, "assistant")
    if error and not outputs and not responses:
        outputs = [{"role": "assistant", "content": "", "metadata": {}}]
    if not (messages or outputs or responses):
        raise ValueError("this row has no messages, input or response")
    if outputs:
        took = first(value, "duration_ms", "latency_ms")
        outputs[-1]["metadata"] = (
            present(
                {
                    "model": answer.get("model") or request.get("model"),
                    "started_at": iso_time(
                        milliseconds(first(answer, "created", "created_at", "created_at_ms"))
                    ),
                    "duration_ms": took,
                    "error": error,
                }
            )
            | token_counts(answer.get("usage"))
            | outputs[-1].get("metadata", {})
        )
    talk = _Conversation()
    for message in messages + outputs:
        talk.append(message)
    content: Json = {"messages": talk.steps}
    if responses:
        content["responses"] = responses
    if tools := first(request, "tools", "functions"):
        content["tools"] = tools

    about = {
        k: v
        for source in ([value] if request is value else [value, request])
        for k, v in source.items()
        if k not in _NOT_METADATA
    }
    about |= as_object(value.get("metadata")) | as_object(request.get("metadata"))
    about["model"] = answer.get("model") or request.get("model")
    key = first(value, "trace_id", "custom_id", "id", "request_id") or first(answer, "id")
    return str(key) if key else None, content, present(about)


# --- Spans -------------------------------------------------------------------------------


def _signature(message: Json) -> str:
    """Return what makes two records of the same message the same."""
    if calls := message.get("tool_calls"):
        named = [(c["function"]["name"], parsed(c["function"]["arguments"])) for c in calls]
        return "calls:" + json.dumps(named, sort_keys=True, default=str)
    return f"{message['role']}:{as_text(message.get('content')).strip()}"


class _Conversation:
    """Steps in order. Model calls repeat the conversation so far, so only news is added."""

    def __init__(self) -> None:
        self.steps: list[Json] = []
        self._signatures: list[str] = []
        self._names: dict[str, str] = {}  # of the tools, by the id of their call

    def append(self, message: Json) -> None:
        """Add a step, giving calls without an id one, and results the id of their call."""
        for n, call in enumerate(message.get("tool_calls") or []):
            call["id"] = call["id"] or f"call-{len(self.steps) + 1}-{n + 1}"
            self._names[call["id"]] = call["function"]["name"]
        if message["role"] == "tool" and not message.get("tool_call_id"):
            message["tool_call_id"] = self.unanswered(message.get("name"))
        if message["role"] == "tool" and not message.get("name"):
            message["name"] = self._names.get(message["tool_call_id"])
        self._signatures.append(_signature(message))
        self.steps.append({k: v for k, v in message.items() if v is not None and v != {}})

    def unanswered(self, name: str | None, arguments: Any = None) -> str | None:
        """Return the id of the oldest call of a tool that has no result yet."""
        answered = {s.get("tool_call_id") for s in self.steps if s["role"] == "tool"}
        waiting = [
            call
            for step in self.steps
            for call in step.get("tool_calls", [])
            if call["id"] not in answered and name in (None, call["function"]["name"])
        ]
        same = [c for c in waiting if parsed(c["function"]["arguments"]) == parsed(arguments)]
        return (same or waiting or [{"id": None}])[0]["id"]

    def add_history(self, messages: list[Json]) -> None:
        """Add those messages of a model's input that are not steps yet."""
        after = 0
        for message in messages:
            at = self._find(message, after)
            if at is None:
                self.append(message)
                at = len(self.steps) - 1
            elif message["role"] == "tool" and not self.steps[at].get("content"):
                self.steps[at]["content"] = message["content"]
            if message["role"] != "tool":  # results of parallel calls come in any order
                after = at + 1

    def _find(self, message: Json, after: int) -> int | None:
        wanted, call_id = _signature(message), message.get("tool_call_id")
        for at in range(after, len(self.steps)):
            if call_id and self.steps[at].get("tool_call_id") == call_id:
                return at
            if self._signatures[at] == wanted and not (
                call_id and self.steps[at].get("tool_call_id")
            ):
                return at
        return None


def _model_spans(spans: list[_Span]) -> list[_Span]:
    """Return the calls of models. Wrappers that report the same call again are left out."""
    by_id = {s.id: s for s in spans}
    calls = [s for s in spans if s.kind == "model"]
    wrappers = set()
    for call in calls:
        above, seen = by_id.get(call.parent or ""), {call.id}
        # A tool that calls a model is work of its own, so nothing above it wraps this call.
        while above and above.kind != "tool" and above.id not in seen:
            seen.add(above.id)
            wrappers.add(above.id)
            above = by_id.get(above.parent or "")
    return [c for c in calls if c.id not in wrappers]


def _step_metadata(span: _Span) -> Json:
    return present(
        {
            "started_at": iso_time(span.start),
            "duration_ms": round(span.end - span.start) if span.end >= span.start else None,
            "span_id": span.id,
        }
        | span.metadata
    )


def _add_tool_result(talk: _Conversation, span: _Span) -> None:
    call_id = span.call_id or talk.unanswered(span.tool, span.arguments)
    result = tool_message({"content": parsed(span.result)})
    message = {
        "role": "tool",
        "tool_call_id": call_id,
        "name": span.tool,
        "content": result["content"],
        "metadata": result.get("metadata", {}) | _step_metadata(span),
    }
    asked = {c["id"] for s in talk.steps for c in s.get("tool_calls", [])}
    if span.arguments not in (None, "", {}) and call_id not in asked:
        message["metadata"]["arguments"] = span.arguments  # nothing else would show them
    talk.append(message)


def _as_conversation(spans: list[_Span], capture_hint: str) -> tuple[Json, Json]:
    """Return the chat of a trace and its totals.

    Raises:
        ValueError: If no span holds messages.
    """
    calls = [s for s in _model_spans(spans) if s.inputs or s.outputs or s.metadata.get("error")]
    tools = [s for s in spans if s.kind == "tool"]
    if not any(s.inputs or s.outputs for s in calls):
        # Some exports have only the agent around the calls, which knows how it began and ended.
        around = sorted((s for s in spans if s.inputs or s.outputs), key=lambda s: s.start)
        calls = around[:1]
    if not calls:
        silent = sum(s.kind == "model" for s in spans)
        if silent:
            raise ValueError(f"none of its {silent} model calls recorded messages. {capture_hint}")
        raise ValueError(f"none of its {len(spans)} spans is a model call with messages")

    talk = _Conversation()
    # A tool counts from when it answered, because an agent inside it may take steps of its own.
    timeline = [(s.end, 0, s) for s in tools] + [(s.start, 1, s) for s in calls]
    for _, _, span in sorted(timeline, key=lambda entry: entry[:2]):
        if span.kind == "tool":
            _add_tool_result(talk, span)
        else:
            talk.add_history(span.inputs)
        if span.kind == "model":
            for output in span.outputs or [{"role": "assistant", "content": ""}]:
                output["metadata"] = _step_metadata(span) | output.get("metadata", {})
                talk.append(output)
    if calls[0].kind == "other":
        talk.add_history(calls[0].outputs)

    content: Json = {"messages": talk.steps}
    if definitions := next((s.tools for s in calls if s.tools), None):
        content["tools"] = definitions
    models = {s.metadata["model"]: None for s in calls if s.metadata.get("model")}
    totals = {
        "models": list(models),
        "input_tokens": sum(s.metadata.get("input_tokens", 0) for s in calls) or None,
        "output_tokens": sum(s.metadata.get("output_tokens", 0) for s in calls) or None,
        "started_at": iso_time(min(s.start for s in spans)),
        "duration_ms": round(max(s.end for s in spans) - min(s.start for s in spans)),
        "steps": len(talk.steps),
        "errors": sum(bool(s.metadata.get("error")) for s in spans),
    }
    return content, present(totals)


# --- OpenTelemetry -----------------------------------------------------------------------


def _otel_value(value: Json) -> Any:
    """Return an attribute value of OTLP JSON as a plain value."""
    for name, inner in value.items():
        if name == "intValue":
            return int(inner)
        if name == "arrayValue":
            return [_otel_value(v) for v in inner.get("values", [])]
        if name == "kvlistValue":
            return _otel_attributes(inner.get("values", []))
        return inner
    return None


def _otel_attributes(listed: Any) -> Json:
    if isinstance(listed, dict):
        return listed
    return {a["key"]: _otel_value(a.get("value") or {}) for a in listed or []}


def _numbered(attributes: Json, prefix: str) -> list[Json]:
    """Return a list that was flattened into attributes: prefix.0.role, prefix.0.content, ..."""
    tree: Json = {}
    for name, value in attributes.items():
        if name.startswith(prefix):
            *path, last = name.removeprefix(prefix).split(".")
            node = tree
            for part in path:
                node = node.setdefault(part, {})
                if not isinstance(node, dict):
                    break
            else:
                node[last] = value

    def lists(node: Any) -> Any:
        if not isinstance(node, dict):
            return node
        if node and all(k.isdigit() for k in node):
            return [lists(node[k]) for k in sorted(node, key=int)]
        return {k: lists(v) for k, v in node.items()}

    found = lists(tree)
    return found if isinstance(found, list) else []


def _otel_event_messages(events: list[Json]) -> tuple[list[Json], list[Json]]:
    """Return the messages that older instrumentations record as events of a span."""
    inputs: list[Json] = []
    outputs: list[Json] = []
    for event in events:
        name, values = str(event.get("name")), _otel_attributes(event.get("attributes"))
        if name == "gen_ai.choice":
            message = as_object(values.get("message")) or values
            outputs += split_message({"role": "assistant"} | message, "assistant")
        elif name.startswith("gen_ai.") and name.endswith(".message"):
            role = values.get("role") or name.split(".")[1]
            inputs += split_message(values | {"role": role}, "user")
        elif "gen_ai.input.messages" in values or "gen_ai.output.messages" in values:
            inputs += messages_of(values.get("gen_ai.input.messages"))
            outputs += messages_of(values.get("gen_ai.output.messages"), "assistant")
    return inputs, outputs


def _otel_messages(values: Json, events: list[Json]) -> tuple[list[Json], list[Json]]:
    """Return what went into a model and what came out, from any known set of attributes."""
    inputs = messages_of(values.get("gen_ai.input.messages"))
    outputs = messages_of(values.get("gen_ai.output.messages"), "assistant")
    if not inputs and not outputs:
        inputs, outputs = _otel_event_messages(events)
    if not inputs and not outputs:  # OpenLLMetry
        inputs = messages_of(_numbered(values, "gen_ai.prompt."))
        outputs = messages_of(_numbered(values, "gen_ai.completion."), "assistant")
    if not inputs and not outputs:  # OpenInference
        inputs = [
            m for e in _numbered(values, "llm.input_messages.") for m in messages_of(e["message"])
        ]
        outputs = [
            m
            for e in _numbered(values, "llm.output_messages.")
            for m in messages_of(e["message"], "assistant")
        ]
    system = messages_of(values.get("gen_ai.system_instructions"))
    return [m | {"role": "system"} for m in system] + inputs, outputs


def _otel_kind(values: Json) -> str:
    operation = values.get("gen_ai.operation.name")
    kind = str(values.get("openinference.span.kind") or values.get("traceloop.span.kind")).lower()
    if operation == "execute_tool" or kind in ("tool", "retriever"):
        return "tool"
    if operation in ("chat", "text_completion", "generate_content") or kind == "llm":
        return "model"
    if operation is None and ("gen_ai.request.model" in values or "llm.request.type" in values):
        return "model"
    return "other"


def _otel_span(record: Json) -> _Span:
    values = _otel_attributes(record.get("attributes"))
    events = record.get("events") or []
    status = record.get("status") or {}
    failed = status.get("code") in (2, "STATUS_CODE_ERROR")
    kind = _otel_kind(values)
    inputs, outputs = _otel_messages(values, events)
    start = milliseconds(record.get("startTimeUnixNano")) or 0
    about = {
        "model": first(values, "gen_ai.response.model", "gen_ai.request.model", "llm.model_name"),
        "input_tokens": first(
            values,
            "gen_ai.usage.input_tokens",
            "gen_ai.usage.prompt_tokens",
            "llm.token_count.prompt",
        ),
        "output_tokens": first(
            values,
            "gen_ai.usage.output_tokens",
            "gen_ai.usage.completion_tokens",
            "llm.token_count.completion",
        ),
        "temperature": values.get("gen_ai.request.temperature"),
        "agent": values.get("gen_ai.agent.name"),
        "error": (status.get("message") or values.get("error.type") or "failed")
        if failed
        else values.get("error.type"),
    }
    reasons = parsed(values.get("gen_ai.response.finish_reasons"))
    if isinstance(reasons, list) and reasons:
        about["finish_reason"] = reasons[0]
    return _Span(
        id=str(record.get("spanId") or ""),
        parent=record.get("parentSpanId") or None,
        name=str(record.get("name") or ""),
        kind=kind,
        start=start,
        end=milliseconds(record.get("endTimeUnixNano")) or start,
        inputs=[] if kind == "tool" else inputs,
        outputs=[] if kind == "tool" else outputs,
        tool=first(values, "gen_ai.tool.name", "tool.name", "traceloop.entity.name")
        or str(record.get("name") or "").removeprefix("execute_tool "),
        call_id=first(values, "gen_ai.tool.call.id", "tool_call.id"),
        arguments=parsed(
            first(
                values,
                "gen_ai.tool.call.arguments",
                "tool.parameters",
                "input.value",
                "traceloop.entity.input",
            )
        ),
        result=first(values, "gen_ai.tool.call.result", "output.value", "traceloop.entity.output"),
        tools=parsed(values.get("gen_ai.tool.definitions")),
        metadata=present(about),
    )


def _split_otel(value: Json) -> Iterator[tuple[str, Json]]:
    for resource in value["resourceSpans"]:
        service = _otel_attributes((resource.get("resource") or {}).get("attributes"))
        for scope in resource.get("scopeSpans") or []:
            for span in scope.get("spans") or []:
                yield str(span.get("traceId")), span | {"service": service.get("service.name")}


def _read_otel(records: list[Json]) -> tuple[Json, Json, list[str]]:
    content, totals = _as_conversation(
        [_otel_span(r) for r in records],
        "Set OTEL_INSTRUMENTATION_GENAI_CAPTURE_MESSAGE_CONTENT=true where the agent runs",
    )
    root = next((r for r in records if not r.get("parentSpanId")), records[0])
    values: Json = {}
    for record in records:
        values = _otel_attributes(record.get("attributes")) | values
    about = {
        "name": root.get("name"),
        "service": root.get("service"),
        "agent": values.get("gen_ai.agent.name"),
        "conversation_id": first(values, "gen_ai.conversation.id", "session.id"),
        "user_id": first(values, "user.id", "enduser.id"),
    }
    return content, about | totals, []


# --- LangSmith ---------------------------------------------------------------------------


def _split_langsmith(value: Json) -> Iterator[tuple[str, Json]]:
    trace_id = value.get("trace_id")
    if not trace_id and value.get("dotted_order"):  # it starts with the id of the root run
        trace_id = str(value["dotted_order"]).split(".")[0][-36:]
    waiting = [value]
    while waiting:
        run = waiting.pop()
        waiting += run.get("child_runs") or []
        yield str(trace_id or value.get("id")), {k: v for k, v in run.items() if k != "child_runs"}


def _langsmith_span(run: Json) -> _Span:
    kind = {"llm": "model", "tool": "tool", "retriever": "tool"}.get(
        str(run.get("run_type")), "other"
    )
    inputs, outputs = as_object(run.get("inputs")), as_object(run.get("outputs"))
    extra = as_object(run.get("extra"))
    about, params = as_object(extra.get("metadata")), as_object(extra.get("invocation_params"))
    start = milliseconds(run.get("start_time")) or 0
    result = parsed(first(outputs, "output", "documents", "result") or outputs)
    call_id = None
    if isinstance(result, dict) and is_message(result):  # a ToolMessage knows its call
        answer = split_message(result, "tool")[0]
        call_id, result = answer.get("tool_call_id"), answer["content"]
    usage = first(outputs, "usage_metadata", "usage") or first(
        as_object(outputs.get("llm_output")), "token_usage", "usage"
    )
    span = _Span(
        id=str(run.get("id")),
        parent=str(run["parent_run_id"]) if run.get("parent_run_id") else None,
        name=str(run.get("name") or ""),
        kind=kind,
        start=start,
        end=milliseconds(run.get("end_time")) or start,
        tool=str(run.get("name") or "tool"),
        metadata=present(
            {
                "model": first(about, "ls_model_name")
                or first(params, "model", "model_name")
                or as_object(outputs.get("llm_output")).get("model_name"),
                "temperature": first(about, "ls_temperature"),
                "error": run.get("error"),
                "feedback": run.get("feedback_stats"),
            }
            | token_counts(run)
            | token_counts(usage)
        ),
    )
    if kind == "tool":
        asked = parsed(first(inputs, "input", "query") if len(inputs) == 1 else inputs)
        span.arguments, span.result, span.call_id = asked or inputs, result, call_id
        return span
    span.inputs = messages_of(first(inputs, "messages", "input", "prompts", "prompt") or inputs)
    span.outputs = messages_of(outputs, "assistant")
    span.tools = first(inputs, "tools") or params.get("tools")
    return span


def _read_langsmith(records: list[Json]) -> tuple[Json, Json, list[str]]:
    content, totals = _as_conversation(
        [_langsmith_span(r) for r in records],
        "Include inputs and outputs in the export, and trace without LANGSMITH_HIDE_INPUTS",
    )
    root = next((r for r in records if not r.get("parent_run_id")), records[0])
    noise = ("ls_", "langgraph_", "LANGSMITH_", "revision_id")
    extra = as_object(as_object(root.get("extra")).get("metadata"))
    about = {k: v for k, v in extra.items() if not k.startswith(noise)} | {
        "name": root.get("name"),
        "status": root.get("status"),
        "error": root.get("error"),
        "feedback": root.get("feedback_stats"),
        "session_id": root.get("session_id"),
    }
    tags = parsed(root.get("tags")) or []
    return content, about | totals, [str(t) for t in tags if isinstance(tags, list)]


# --- Langfuse ----------------------------------------------------------------------------


_OBSERVATIONS = {"SPAN", "GENERATION", "EVENT", "TOOL", "AGENT", "CHAIN", "RETRIEVER"} | {
    "EVALUATOR",
    "EMBEDDING",
    "GUARDRAIL",
}


def _split_langfuse(value: Json) -> Iterator[tuple[str, Json]]:
    trace_id = first(value, "traceId", "trace_id")
    if trace_id:
        yield str(trace_id), value
        return
    yield str(value["id"]), {k: v for k, v in value.items() if k != "observations"} | {"_trace": 1}
    for observation in parsed(value.get("observations")) or []:
        if isinstance(observation, dict):  # lists of traces hold only the ids
            yield str(value["id"]), observation


def _langfuse_span(seen: Json) -> _Span:
    kind = {"GENERATION": "model", "TOOL": "tool", "RETRIEVER": "tool"}.get(
        str(seen.get("type")).upper(), "other"
    )
    start = milliseconds(first(seen, "startTime", "start_time", "timestamp")) or 0
    failed = str(seen.get("level")).upper() == "ERROR"
    asked = parsed(seen.get("input"))
    span = _Span(
        id=str(seen.get("id")),
        parent=first(seen, "parentObservationId", "parent_observation_id"),
        name=str(seen.get("name") or ""),
        kind=kind,
        start=start,
        end=milliseconds(first(seen, "endTime", "end_time")) or start,
        tool=str(seen.get("name") or "tool"),
        metadata=present(
            {
                "model": first(seen, "model", "providedModelName", "provided_model_name"),
                "parameters": as_object(first(seen, "modelParameters", "model_parameters")),
                "error": (first(seen, "statusMessage", "status_message") or "failed")
                if failed
                else None,
                "prompt": first(seen, "promptName", "prompt_name"),
            }
            | token_counts(first(seen, "usageDetails", "usage_details", "usage"))
        ),
    )
    if kind == "tool":
        span.arguments, span.result = asked, seen.get("output")
        span.call_id = first(as_object(seen.get("metadata")), "tool_call_id", "toolCallId")
        return span
    span.inputs = messages_of(seen.get("input"))
    span.outputs = messages_of(seen.get("output"), "assistant")
    span.tools = first(asked, "tools") if isinstance(asked, dict) else None
    return span


def _read_langfuse(records: list[Json]) -> tuple[Json, Json, list[str]]:
    content, totals = _as_conversation(
        [_langfuse_span(r) for r in records], "Include input and output in the export"
    )
    trace = next((r for r in records if r.get("_trace")), {})
    root = trace or next(
        (r for r in records if not first(r, "parentObservationId", "parent_observation_id")),
        records[0],
    )
    scores = parsed(trace.get("scores")) or []
    about = as_object(root.get("metadata")) | {
        "name": first(root, "traceName", "trace_name", "name"),
        "user_id": first(root, "userId", "user_id"),
        "session_id": first(root, "sessionId", "session_id"),
        "release": root.get("release"),
        "version": root.get("version"),
        "scores": {s["name"]: s.get("value") for s in scores if isinstance(s, dict)},
    }
    tags = parsed(root.get("tags")) or []
    return content, about | totals, [str(t) for t in tags if isinstance(tags, list)]


# --- Files -------------------------------------------------------------------------------


_SPLITTERS: dict[str, Callable[[Json], Iterator[tuple[str, Json]]]] = {
    "opentelemetry": _split_otel,
    "langsmith": _split_langsmith,
    "langfuse": _split_langfuse,
}
_READERS: dict[str, Callable[[list[Json]], tuple[Json, Json, list[str]]]] = {
    "opentelemetry": _read_otel,
    "langsmith": _read_langsmith,
    "langfuse": _read_langfuse,
}


def detect(value: Any) -> str | None:
    """Return the format of a row, or None when it is not a trace."""
    if isinstance(value, list):
        return "openai" if value and is_message(as_object(value[0])) else None
    if not isinstance(value, dict):
        return None
    if "resourceSpans" in value:
        return "opentelemetry"
    if "run_type" in value:
        return "langsmith"
    if isinstance(parsed(value.get("observations")), list):
        return "langfuse"
    if first(value, "traceId", "trace_id") and str(value.get("type")).upper() in _OBSERVATIONS:
        return "langfuse"
    if "id" in value and "timestamp" in value and ("input" in value or "output" in value):
        return "langfuse"
    result = as_object(value.get("result"))
    response = as_object(value.get("response")) or as_object(result.get("message"))
    batch_result = result.get("type") in ("succeeded", "errored", "canceled", "expired")
    answered = response.get("type") == "message" or batch_result
    if "system" in value or "stop_reason" in value or answered:
        return "anthropic"
    known = ("messages", "request", "response", "choices", "input", "output", "body", "prompt")
    return "openai" if any(value.get(k) for k in known) else None


def _unwrapped(rows: Iterable[tuple[int, Any]]) -> Iterator[tuple[int, Any]]:
    """Open the envelope that APIs put around a page of traces."""
    for row, value in rows:
        inside = None
        if isinstance(value, dict) and detect(value) is None:
            inside = first(value, "data", "runs", "traces", "observations")
        if isinstance(inside, list):
            yield from ((n, entry) for n, entry in enumerate(inside, 1))
        else:
            yield row, value


def _explain(exc: Exception) -> str:
    if isinstance(exc, ValueError):
        return str(exc)
    return f"this does not have the shape that was expected ({type(exc).__name__}: {exc})"


def read_traces(
    rows: Iterable[tuple[int, Any]], wanted: str = "auto"
) -> Iterator[Trace | Unreadable]:
    """Return every trace in the rows of a file. What is not understood is reported.

    Args:
        rows: Row numbers with the decoded JSON of each row.
        wanted: One of the formats, or "auto" to look at each row.
    """
    with sqlite3.connect("") as spans:  # an empty name is a temporary file
        spans.execute("CREATE TABLE spans (trace TEXT, format TEXT, row INTEGER, body TEXT)")
        for row, value in _unwrapped(rows):
            found = detect(value) if wanted == "auto" else wanted
            if found is None:
                kinds = "resourceLogs" in value if isinstance(value, dict) else False
                message = (
                    "these are logs, not traces. Export the spans"
                    if kinds
                    else "this is not a trace in the OpenAI, Anthropic, OpenTelemetry, LangSmith or"
                    " Langfuse format"
                )
                yield Unreadable(row, None, message)
                continue
            try:
                if found in SPAN_FORMATS:
                    spans.executemany(
                        "INSERT INTO spans VALUES (?, ?, ?, ?)",
                        [(t, found, row, json.dumps(r)) for t, r in _SPLITTERS[found](value)],
                    )
                else:
                    key, content, about = read_log(value)
                    tags = about.pop("tags", None)
                    tags = [str(t) for t in tags] if isinstance(tags, list) else []
                    yield Trace(row, key, content, {"source": found} | about, tags)
            except (ValueError, KeyError, TypeError, AttributeError) as exc:
                yield Unreadable(row, None, _explain(exc))
        yield from _grouped(spans)


def _grouped(spans: sqlite3.Connection) -> Iterator[Trace | Unreadable]:
    """Return the traces whose spans were collected, in the order they first appeared."""
    spans.execute("CREATE INDEX by_trace ON spans (trace)")
    traces = spans.execute(
        "SELECT trace, format, min(row) FROM spans GROUP BY trace, format ORDER BY min(rowid)"
    )
    for trace_id, found, row in traces:
        bodies = spans.execute(
            "SELECT body FROM spans WHERE trace = ? AND format = ? ORDER BY rowid",
            (trace_id, found),
        )
        try:
            content, about, tags = _READERS[found]([json.loads(b) for (b,) in bodies])
        except (ValueError, KeyError, TypeError, AttributeError) as exc:
            yield Unreadable(row, trace_id, _explain(exc))
            continue
        about = {"source": found, "trace_id": trace_id} | present(about)
        yield Trace(row, trace_id, content, about, tags)
