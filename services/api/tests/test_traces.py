"""Traces of every format become the same chat, step by step.

The samples follow the public documentation of each format and all tell one story: somebody asks
for the weather in Paris, the model calls a tool, the tool answers, the model replies.
"""

import json

import pytest

from openannotate_server.labels import ChatContent
from openannotate_server.messages import messages_of
from openannotate_server.traces import Trace, Unreadable, read_traces

SYSTEM = "Answer briefly."
QUESTION = "What is the weather in Paris?"
WEATHER = "rainy, 57°F"
REPLY = "It is raining in Paris at 57°F."
CALL = "call_VSPygqKTWdrhaFErNvMV18Yl"
ARGUMENTS = {"location": "Paris"}
MODEL = "gpt-4o-2024-08-06"
TOOL = {"type": "function", "function": {"name": "get_weather", "parameters": {"type": "object"}}}

# --- OpenAI and Anthropic ----------------------------------------------------------------

OPENAI_CALL = {
    "id": CALL,
    "type": "function",
    "function": {"name": "get_weather", "arguments": json.dumps(ARGUMENTS)},
}
OPENAI_HISTORY = [
    {"role": "system", "content": SYSTEM},
    {"role": "user", "content": QUESTION},
    {"role": "assistant", "content": None, "tool_calls": [OPENAI_CALL]},
    {"role": "tool", "tool_call_id": CALL, "content": WEATHER},
]
OPENAI = {
    "request": {"model": "gpt-4o", "messages": OPENAI_HISTORY, "tools": [TOOL], "temperature": 0},
    "response": {
        "id": "chatcmpl-1",
        "object": "chat.completion",
        "created": 1741569952,
        "model": MODEL,
        "choices": [
            {
                "index": 0,
                "message": {"role": "assistant", "content": REPLY, "refusal": None},
                "finish_reason": "stop",
            }
        ],
        "usage": {"prompt_tokens": 82, "completion_tokens": 17, "total_tokens": 99},
    },
}
OPENAI_RESPONSES = {
    "id": "resp_1",
    "object": "response",
    "created_at": 1741476542,
    "model": MODEL,
    "instructions": SYSTEM,
    "input": [
        {"role": "user", "content": [{"type": "input_text", "text": QUESTION}]},
        {
            "type": "function_call",
            "id": "fc_1",
            "call_id": CALL,
            "name": "get_weather",
            "arguments": json.dumps(ARGUMENTS),
        },
        {"type": "function_call_output", "call_id": CALL, "output": WEATHER},
    ],
    "output": [
        {"type": "reasoning", "id": "rs_1", "summary": [{"type": "summary_text", "text": "Rain."}]},
        {
            "type": "message",
            "id": "msg_1",
            "status": "completed",
            "role": "assistant",
            "content": [{"type": "output_text", "text": REPLY, "annotations": []}],
        },
    ],
    "usage": {"input_tokens": 82, "output_tokens": 17, "total_tokens": 99},
}
ANTHROPIC = {
    "model": "claude-sonnet-4-5",
    "max_tokens": 1024,
    "system": [{"type": "text", "text": SYSTEM, "cache_control": {"type": "ephemeral"}}],
    "tools": [{"name": "get_weather", "input_schema": {"type": "object"}}],
    "messages": [
        {"role": "user", "content": QUESTION},
        {
            "role": "assistant",
            "content": [
                {"type": "tool_use", "id": CALL, "name": "get_weather", "input": ARGUMENTS}
            ],
        },
        {
            "role": "user",
            "content": [
                {
                    "type": "tool_result",
                    "tool_use_id": CALL,
                    "content": [{"type": "text", "text": WEATHER}],
                }
            ],
        },
    ],
    "response": {
        "id": "msg_1",
        "type": "message",
        "role": "assistant",
        "model": MODEL,
        "content": [
            {"type": "thinking", "thinking": "Rain.", "signature": "EqQB"},
            {"type": "text", "text": REPLY},
        ],
        "stop_reason": "end_turn",
        "usage": {"input_tokens": 82, "output_tokens": 17},
    },
}

# --- OpenTelemetry -----------------------------------------------------------------------


def _attributes(**values) -> list[dict]:
    """Return attributes as OTLP writes them. Two underscores stand for a dot."""
    kinds = {str: "stringValue", int: "intValue", float: "doubleValue"}
    return [
        {"key": k.replace("__", "."), "value": {kinds[type(v)]: str(v) if type(v) is int else v}}
        for k, v in values.items()
    ]


def _otlp(span_id: str, start: int, end: int, name: str, parent: str = "a0", **values) -> dict:
    """Return one line of a collector's file exporter, with a single span."""
    span = {
        "traceId": "5b8efff798038103d269b633813fc60c",
        "spanId": span_id,
        "parentSpanId": parent,
        "name": name,
        "kind": 3,
        "startTimeUnixNano": str(1_741_569_952_000_000_000 + start * 1_000_000),
        "endTimeUnixNano": str(1_741_569_952_000_000_000 + end * 1_000_000),
        "attributes": _attributes(**values),
        "status": {},
    }
    resource = {"attributes": _attributes(service__name="travel-agent")}
    return {"resourceSpans": [{"resource": resource, "scopeSpans": [{"spans": [span]}]}]}


def _part(kind: str, **fields) -> dict:
    return {"type": kind, **fields}


OTEL_ASKED = [{"role": "user", "parts": [_part("text", content=QUESTION)]}]
OTEL_CALLED = {
    "role": "assistant",
    "parts": [_part("tool_call", id=CALL, name="get_weather", arguments=ARGUMENTS)],
}
OTEL_ANSWERED = {"role": "tool", "parts": [_part("tool_call_response", id=CALL, response=WEATHER)]}
OTEL_SYSTEM = json.dumps([_part("text", content=SYSTEM)])
OTEL_CHAT = {"gen_ai__operation__name": "chat", "gen_ai__response__model": MODEL}
# The collector writes spans as they end, and in batches, so the root comes last here.
OPENTELEMETRY = [
    _otlp(
        "a3",
        1100,
        1900,
        "chat gpt-4o",
        **OTEL_CHAT,
        gen_ai__system_instructions=OTEL_SYSTEM,
        gen_ai__input__messages=json.dumps([*OTEL_ASKED, OTEL_CALLED, OTEL_ANSWERED]),
        gen_ai__output__messages=json.dumps(
            [
                {
                    "role": "assistant",
                    "parts": [_part("text", content=REPLY)],
                    "finish_reason": "stop",
                }
            ]
        ),
        gen_ai__usage__input_tokens=52,
        gen_ai__usage__output_tokens=10,
    ),
    _otlp(
        "a2",
        900,
        1050,
        "execute_tool get_weather",
        gen_ai__operation__name="execute_tool",
        gen_ai__tool__name="get_weather",
        gen_ai__tool__call__id=CALL,
        gen_ai__tool__call__arguments=json.dumps(ARGUMENTS),
        gen_ai__tool__call__result=WEATHER,
    ),
    _otlp(
        "a1",
        10,
        800,
        "chat gpt-4o",
        **OTEL_CHAT,
        gen_ai__system_instructions=OTEL_SYSTEM,
        gen_ai__input__messages=json.dumps(OTEL_ASKED),
        gen_ai__output__messages=json.dumps([OTEL_CALLED | {"finish_reason": "tool_call"}]),
        gen_ai__usage__input_tokens=30,
        gen_ai__usage__output_tokens=7,
    ),
    _otlp(
        "a0",
        0,
        2000,
        "invoke_agent weather",
        parent="",
        gen_ai__operation__name="invoke_agent",
        gen_ai__agent__name="weather",
        gen_ai__input__messages=json.dumps(OTEL_ASKED),
    ),
]


def _numbered(prefix: str, messages: list[dict]) -> dict[str, str]:
    """Flatten messages into attributes the way OpenLLMetry does."""
    flat = {}
    for n, message in enumerate(messages):
        for name, value in message.items():
            if name == "tool_calls":
                for c, call in enumerate(value):
                    at = f"{prefix}__{n}__tool_calls__{c}"
                    flat |= {f"{at}__id": call["id"], f"{at}__name": call["function"]["name"]}
                    flat[f"{at}__arguments"] = call["function"]["arguments"]
            elif value is not None:
                flat[f"{prefix}__{n}__{name}"] = value
    return flat


OPENLLMETRY = [
    _otlp(
        "b1",
        10,
        800,
        "openai.chat",
        llm__request__type="chat",
        gen_ai__request__model=MODEL,
        gen_ai__usage__prompt_tokens=82,
        gen_ai__usage__completion_tokens=17,
        **_numbered("gen_ai__prompt", OPENAI_HISTORY),
        **_numbered("gen_ai__completion", [{"role": "assistant", "content": REPLY}]),
    )
]


def _openinference(prefix: str, messages: list[dict]) -> dict[str, str]:
    flat = {}
    for n, message in enumerate(messages):
        at = f"{prefix}__{n}__message"
        for name in ("role", "content", "tool_call_id"):
            if message.get(name):
                flat[f"{at}__{name}"] = message[name]
        for c, call in enumerate(message.get("tool_calls", [])):
            inner = f"{at}__tool_calls__{c}__tool_call"
            flat[f"{inner}__id"] = call["id"]
            flat[f"{inner}__function__name"] = call["function"]["name"]
            flat[f"{inner}__function__arguments"] = call["function"]["arguments"]
    return flat


OPENINFERENCE = [
    _otlp(
        "c1",
        10,
        800,
        "ChatCompletion",
        openinference__span__kind="LLM",
        llm__model_name=MODEL,
        llm__token_count__prompt=82,
        llm__token_count__completion=17,
        **_openinference("llm__input_messages", OPENAI_HISTORY),
        **_openinference("llm__output_messages", [{"role": "assistant", "content": REPLY}]),
    )
]


def _event(name: str, **values) -> dict:
    return {"name": name, "attributes": _attributes(**values)}


OTEL_EVENTS = [_otlp("d1", 10, 800, "chat gpt-4o", **OTEL_CHAT, gen_ai__usage__input_tokens=82)]
OTEL_EVENTS[0]["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["events"] = [
    _event("gen_ai.system.message", content=SYSTEM),
    _event("gen_ai.user.message", content=QUESTION),
    _event("gen_ai.assistant.message", tool_calls=json.dumps([OPENAI_CALL])),
    _event("gen_ai.tool.message", id=CALL, content=WEATHER),
    _event(
        "gen_ai.choice",
        index=0,
        finish_reason="stop",
        message=json.dumps({"role": "assistant", "content": REPLY}),
    ),
]

# --- LangSmith ---------------------------------------------------------------------------

ROOT_RUN = "0193b5c1-0000-7000-8000-000000000000"


def _run(n: int, run_type: str, name: str, inputs: dict, outputs: dict, **more) -> dict:
    run_id = f"0193b5c1-0000-7000-8000-00000000000{n}"
    return {
        "id": run_id,
        "trace_id": ROOT_RUN,
        "parent_run_id": ROOT_RUN if n else None,
        "name": name,
        "run_type": run_type,
        "start_time": f"2025-03-10T01:25:5{n}.000000",
        "end_time": f"2025-03-10T01:25:5{n}.750000",
        "inputs": inputs,
        "outputs": outputs,
        "error": None,
        "tags": ["production"] if n == 0 else [],
        "extra": {"metadata": {"customer": "acme"} if n == 0 else {"ls_model_name": MODEL}},
        "session_id": "5a3f8f5e-0000-4000-8000-000000000000",
    } | more


def _constructor(kind: str, **kwargs) -> dict:
    return {
        "lc": 1,
        "type": "constructor",
        "id": ["langchain", "schema", "messages", kind],
        "kwargs": kwargs,
    }


LC_CALLED = _constructor(
    "AIMessage",
    content="",
    type="ai",
    additional_kwargs={"tool_calls": [OPENAI_CALL]},
    tool_calls=[{"name": "get_weather", "args": ARGUMENTS, "id": CALL, "type": "tool_call"}],
    response_metadata={"finish_reason": "tool_calls", "model_name": MODEL},
    usage_metadata={"input_tokens": 30, "output_tokens": 7, "total_tokens": 37},
)
LC_ASKED = [
    _constructor("SystemMessage", content=SYSTEM, type="system"),
    _constructor("HumanMessage", content=QUESTION, type="human", id="6f1e"),
]
LC_ANSWERED = _constructor(
    "ToolMessage", content=WEATHER, type="tool", name="get_weather", tool_call_id=CALL
)
LANGSMITH = [
    _run(0, "chain", "LangGraph", {"messages": [{"role": "user", "content": QUESTION}]}, {}),
    _run(
        1,
        "llm",
        "ChatOpenAI",
        {"messages": [LC_ASKED]},
        {"generations": [[{"text": "", "type": "ChatGeneration", "message": LC_CALLED}]]},
        prompt_tokens=30,
        completion_tokens=7,
    ),
    _run(
        2,
        "tool",
        "get_weather",
        {"input": "{'location': 'Paris'}"},  # LangChain logs the arguments as Python shows them
        {"output": LC_ANSWERED},
    ),
    _run(
        3,
        "llm",
        "ChatOpenAI",
        {"messages": [[*LC_ASKED, LC_CALLED, LC_ANSWERED]]},
        {
            "generations": [
                [{"text": REPLY, "message": _constructor("AIMessage", content=REPLY, type="ai")}]
            ]
        },
        prompt_tokens=52,
        completion_tokens=10,
    ),
]

# --- Langfuse ----------------------------------------------------------------------------


def _observation(n: int, kind: str, name: str, given: object, answer: object, **more) -> dict:
    return {
        "id": f"obs-{n}",
        "traceId": "trace-1",
        "type": kind,
        "name": name,
        "startTime": f"2025-03-10T01:25:5{n}.000Z",
        "endTime": f"2025-03-10T01:25:5{n}.750Z",
        "parentObservationId": None,
        "input": given,
        "output": answer,
        "level": "DEFAULT",
    } | more


LANGFUSE_OBSERVATIONS = [
    _observation(
        3,
        "GENERATION",
        "openai",
        OPENAI_HISTORY,
        {"role": "assistant", "content": REPLY},
        model=MODEL,
        usageDetails={"input": 52, "output": 10, "total": 62},
    ),
    _observation(2, "TOOL", "get_weather", ARGUMENTS, WEATHER),
    _observation(
        1,
        "GENERATION",
        "openai",
        {"messages": OPENAI_HISTORY[:2], "tools": [TOOL]},
        {"role": "assistant", "content": None, "tool_calls": [OPENAI_CALL]},
        model=MODEL,
        usageDetails={"input": 30, "output": 7, "total": 37},
    ),
]
LANGFUSE = [
    {
        "id": "trace-1",
        "timestamp": "2025-03-10T01:25:50.000Z",
        "name": "weather-agent",
        "userId": "user-7",
        "tags": ["production"],
        "input": QUESTION,
        "output": REPLY,
        "observations": LANGFUSE_OBSERVATIONS,
        "scores": [{"name": "helpful", "value": 1, "source": "API"}],
    }
]
_SNAKE = {
    "traceId": "trace_id",
    "startTime": "start_time",
    "endTime": "end_time",
    "parentObservationId": "parent_observation_id",
    "usageDetails": "usage_details",
    "model": "provided_model_name",
}
# The export to blob storage: snake case, no envelope, and input and output are JSON text.
LANGFUSE_BLOB = [
    {_SNAKE.get(k, k): v for k, v in o.items()}
    | {
        "input": json.dumps(o["input"]),
        "output": o["output"] if isinstance(o["output"], str) else json.dumps(o["output"]),
        "start_time": o["startTime"].replace("T", " ").replace("Z", "000"),
        "trace_name": "weather-agent",
        "tags": ["production"],
    }
    for o in LANGFUSE_OBSERVATIONS
]


def _read(*rows, wanted: str = "auto") -> list[Trace | Unreadable]:
    return list(read_traces(enumerate(rows, 1), wanted))


def _story(trace: Trace) -> list[tuple]:
    """Return what a reviewer sees of each step."""
    told = []
    for step in ChatContent.model_validate(trace.content).messages:
        calls = [
            (c.id, c.function["name"], json.loads(c.function["arguments"]))
            for c in step.tool_calls or []
        ]
        told.append((step.role, step.content or "", calls or step.tool_call_id))
    return told


@pytest.mark.parametrize(
    ("source", "rows"),
    [
        ("openai", [OPENAI]),
        ("openai", [OPENAI_RESPONSES]),
        ("anthropic", [ANTHROPIC]),
        ("opentelemetry", OPENTELEMETRY),
        ("opentelemetry", OPENLLMETRY),
        ("opentelemetry", OPENINFERENCE),
        ("opentelemetry", OTEL_EVENTS),
        ("langsmith", LANGSMITH),
        ("langsmith", [LANGSMITH[0] | {"child_runs": LANGSMITH[1:]}]),
        ("langfuse", LANGFUSE),
        ("langfuse", [{"data": LANGFUSE, "meta": {"page": 1}}]),
        ("langfuse", LANGFUSE_BLOB),
    ],
    ids=[
        "openai",
        "responses",
        "anthropic",
        "otel",
        "openllmetry",
        "openinference",
        "otel-events",
        "langsmith",
        "langsmith-nested",
        "langfuse",
        "langfuse-api",
        "langfuse-blob",
    ],
)
def test_every_format_tells_the_same_story(source: str, rows: list[dict]):
    """Given one conversation in each format, the format is detected and the steps are the same."""
    (trace,) = _read(*rows)
    assert isinstance(trace, Trace), trace
    assert trace.metadata["source"] == source
    assert _story(trace) == [
        ("system", SYSTEM, None),
        ("user", QUESTION, None),
        ("assistant", "", [(CALL, "get_weather", ARGUMENTS)]),
        ("tool", WEATHER, CALL),
        ("assistant", REPLY, None),
    ]
    assert trace.content["messages"][-1]["metadata"]["model"] == MODEL


def test_steps_carry_what_was_measured():
    """Given spans with tokens and times, each step has its own, and the item has the totals."""
    (trace,) = _read(*OPENTELEMETRY)
    called, answered, replied = trace.content["messages"][2:]
    assert called["metadata"]["input_tokens"] == 30 and called["metadata"]["duration_ms"] == 790
    assert answered["metadata"]["duration_ms"] == 150 and answered["name"] == "get_weather"
    assert replied["metadata"]["finish_reason"] == "stop"
    assert replied["metadata"]["started_at"].startswith("2025-03-10T01:25:53.100")
    about = trace.metadata
    assert (about["input_tokens"], about["output_tokens"]) == (82, 17)
    assert about["duration_ms"] == 2000 and about["models"] == [MODEL]
    assert about["service"] == "travel-agent" and about["agent"] == "weather"

    (trace,) = _read(*LANGFUSE)
    assert trace.key == "trace-1" and trace.tags == ["production"]
    assert trace.metadata["scores"] == {"helpful": 1} and trace.metadata["user_id"] == "user-7"
    assert trace.content["tools"] == [TOOL]
    (trace,) = _read(*LANGSMITH)
    assert trace.metadata["customer"] == "acme" and trace.metadata["input_tokens"] == 82


def test_order_inside_a_turn_is_kept():
    """Given a turn that talks between tool calls, each stretch is a step of its own."""
    turn = [
        {"type": "text", "text": "Let me look."},
        {"type": "server_tool_use", "id": "s1", "name": "web_search", "input": {"query": "a"}},
        {"type": "web_search_tool_result", "tool_use_id": "s1", "content": "found a"},
        {"type": "text", "text": "Now b."},
        {"type": "tool_use", "id": "t1", "name": "read", "input": {"path": "b"}},
        {"type": "tool_use", "id": "t2", "name": "read", "input": {"path": "c"}},
    ]
    results = [
        {"type": "tool_result", "tool_use_id": "t2", "content": "gone", "is_error": True},
        {"type": "tool_result", "tool_use_id": "t1", "content": "text of b"},
        {"type": "text", "text": "Go on."},
    ]
    (trace,) = _read(
        {"messages": [{"role": "assistant", "content": turn}, {"role": "user", "content": results}]}
    )
    steps = trace.content["messages"]
    assert [(s["role"], s["content"]) for s in steps] == [
        ("assistant", "Let me look."),
        ("tool", "found a"),
        ("assistant", "Now b."),
        ("tool", "gone"),
        ("tool", "text of b"),
        ("user", "Go on."),
    ]
    assert [c["id"] for c in steps[2]["tool_calls"]] == ["t1", "t2"]
    assert steps[3]["metadata"] == {"error": True}


def test_repeated_turns_and_missing_ids_are_told_apart():
    """Given spans without call ids and a user who says the same twice, no step is lost."""

    def call(**arguments) -> dict:
        return {
            "role": "assistant",
            "tool_calls": [{"function": {"name": "f", "arguments": arguments}}],
        }

    def said(role: str, content: str) -> dict:
        return {"role": role, "content": content}

    first = [said("user", "yes"), call(n=1), said("tool", "one")]
    second = [*first, said("assistant", "ok"), said("user", "yes"), call(n=1)]
    third = [*second, said("tool", "one")]
    answers = [call(n=1), said("assistant", "ok"), call(n=1), said("assistant", "done")]
    seen = [
        _observation(1, "GENERATION", "m", first[:1], answers[0]),
        _observation(2, "TOOL", "f", {"n": 1}, "one"),
        _observation(3, "GENERATION", "m", first, answers[1]),
        _observation(4, "GENERATION", "m", second[:-1], answers[2]),
        _observation(5, "TOOL", "f", {"n": 1}, "one"),
        _observation(6, "GENERATION", "m", third, answers[3]),
    ]
    (trace,) = _read(*seen)
    steps = trace.content["messages"]
    assert [s["role"] for s in steps] == (
        ["user", "assistant", "tool", "assistant", "user", "assistant", "tool", "assistant"]
    )
    for asked, answered in ((1, 2), (5, 6)):
        assert steps[asked]["tool_calls"][0]["id"] == steps[answered]["tool_call_id"]


def test_failures_and_several_answers_are_kept():
    """Given a failed call and a request for two answers, a reviewer sees the error and both."""
    failed = _otlp("e1", 0, 5, "chat", **OTEL_CHAT, gen_ai__input__messages=json.dumps(OTEL_ASKED))
    span = failed["resourceSpans"][0]["scopeSpans"][0]["spans"][0]
    span["status"] = {"code": 2, "message": "rate limited"}
    (trace,) = _read(failed)
    assert trace.content["messages"][-1]["metadata"]["error"] == "rate limited"
    assert trace.metadata["errors"] == 1

    choices = [{"message": {"role": "assistant", "content": c}} for c in ("Rain", "Sun")]
    (trace,) = _read({"messages": OPENAI_HISTORY[:2], "response": {"choices": choices}})
    answers = [(r["id"], r["content"]) for r in trace.content["responses"]]
    assert answers == [("1", "Rain"), ("2", "Sun")]


def test_results_of_batches():
    """Given the output files of batch APIs, each line is a trace, failed requests included."""
    body = OPENAI["response"]
    failed = {"type": "error", "error": {"type": "invalid_request", "message": "prompt too long"}}
    found = _read(
        {"id": "batch_req_1", "custom_id": "a", "response": {"status_code": 200, "body": body}},
        {"custom_id": "b", "result": {"type": "succeeded", "message": ANTHROPIC["response"]}},
        {"custom_id": "c", "result": {"type": "errored", "error": failed}},
    )
    assert [t.key for t in found] == ["a", "b", "c"]
    assert [t.content["messages"][0]["content"] for t in found] == [REPLY, REPLY, ""]
    assert found[2].content["messages"][0]["metadata"]["error"] == "prompt too long"


def test_pictures_between_texts_stay_in_their_message():
    """Given a message with a picture and a question, both are there in the same order."""
    picture = {"type": "image_url", "image_url": {"url": "https://example.com/cat.jpg"}}
    question = {"type": "text", "text": "What is this?"}
    asked = {"role": "user", "content": [picture, question]}
    assert messages_of([asked]) == [asked]


def test_what_is_not_understood_is_reported():
    """Given rows that are no traces, or traces without messages, each says what is wrong."""
    silent = _otlp("f1", 0, 5, "chat gpt-4o", **OTEL_CHAT)
    web = _otlp("f2", 0, 5, "GET /", http__request__method="GET")
    web["resourceSpans"][0]["scopeSpans"][0]["spans"][0]["traceId"] = "web"
    odd = {"messages": [{"role": "wizard", "content": "hi"}]}
    found = _read({"foo": 1}, silent, {"resourceLogs": []}, web, odd, OPENAI)
    problems = {f.row: f.message for f in found if isinstance(f, Unreadable)}
    assert "not a trace" in problems[1]
    assert "CAPTURE_MESSAGE_CONTENT" in problems[2]
    assert "logs" in problems[3]
    assert "none of its 1 spans" in problems[4]
    assert "wizard" in problems[5]
    assert sum(isinstance(f, Trace) for f in found) == 1
