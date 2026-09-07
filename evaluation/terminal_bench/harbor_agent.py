"""Harbor adapter for controlled Pi baseline/context-agent ablations.

Build the package first with ``npm pack --pack-destination release``. The optional
``pi_auth_file`` argument explicitly imports only the selected provider credential;
credentials are never copied into benchmark artifacts or nested tool containers.
"""

import json
import shlex
from pathlib import Path, PurePosixPath
from typing import Any, override

from harbor.agents.installed.base import with_prompt_template
from harbor.agents.installed.pi import Pi
from harbor.agents.installed.node_install import nvm_node_install_snippet
from harbor.environments.base import BaseEnvironment
from harbor.models.agent.context import AgentContext

_ROOT = Path(__file__).resolve().parents[2]
_PACKAGE_VERSION = "0.1.0"
_PI_VERSION = "0.84.1"
_ARCHIVE = _ROOT / "release" / f"context-agent-{_PACKAGE_VERSION}.tgz"
_REMOTE_ARCHIVE = PurePosixPath("/installed-agent/context-agent.tgz")
_REMOTE_DATA = PurePosixPath("/tmp/context-agent-data")
_REMOTE_AUTH = _REMOTE_DATA / "data" / "context-agent" / "auth.json"
_REMOTE_PI_AUTH = PurePosixPath("/tmp/context-agent-pi/auth.json")
_VARIANTS = {"pi-baseline", "delegation", "gssc", "memory", "shadow", "full"}


class ContextAgentBench(Pi):
    """Ablation adapter with fixed model, seed, package, and isolated tool backend."""

    def __init__(
        self,
        *args: Any,
        variant: str = "full",
        seed: int | str = 1592598566,
        pi_auth_file: str | None = None,
        **kwargs: Any,
    ) -> None:
        if variant not in _VARIANTS:
            raise ValueError(f"variant must be one of {sorted(_VARIANTS)}")
        self.variant = variant
        self.seed = int(seed)
        if not 0 <= self.seed <= 0xFFFF_FFFF:
            raise ValueError("seed must be a uint32 integer")
        self.pi_auth_file = Path(pi_auth_file).expanduser() if pi_auth_file else None
        kwargs.setdefault("version", _PI_VERSION)
        kwargs.setdefault("thinking", "high")
        super().__init__(*args, **kwargs)

    @staticmethod
    @override
    def name() -> str:
        return "context-agent-bench"

    @override
    def get_version_command(self) -> str | None:
        return super().get_version_command() if self.variant == "pi-baseline" else ". ~/.nvm/nvm.sh; context-agent --version"

    @override
    async def install(self, environment: BaseEnvironment) -> None:
        await super().install(environment)
        if self.pi_auth_file:
            source = json.loads(self.pi_auth_file.read_text())
            credential = source.get("openai-codex")
            if credential is None:
                raise ValueError("pi_auth_file has no openai-codex credential")
            credential_json = json.dumps({"openai-codex": credential}) + "\n"
            for remote_auth in (_REMOTE_AUTH, _REMOTE_PI_AUTH):
                await self.exec_as_agent(environment, command=f"mkdir -p {shlex.quote(remote_auth.parent.as_posix())}")
                await self._upload_config_text(
                    environment, content=credential_json,
                    remote_path=remote_auth.as_posix(), filename=remote_auth.name,
                )
        if self.variant == "pi-baseline":
            return
        if not _ARCHIVE.is_file():
            raise FileNotFoundError(f"Run npm pack --pack-destination release first: {_ARCHIVE}")
        await environment.upload_file(_ARCHIVE, _REMOTE_ARCHIVE.as_posix())
        await self.exec_as_agent(
            environment,
            command=(
                "set -euo pipefail; "
                f"{nvm_node_install_snippet()} && "
                f"npm install -g --ignore-scripts {shlex.quote(_REMOTE_ARCHIVE.as_posix())}"
            ),
        )

    @override
    @with_prompt_template
    async def run(self, instruction: str, environment: BaseEnvironment, context: AgentContext) -> None:
        if self.variant == "pi-baseline":
            env = dict(self.model_connection.env)
            command = (
                ". ~/.nvm/nvm.sh; mkdir -p /logs/agent/pi/sessions; "
                f"PI_CODING_AGENT_DIR={shlex.quote(_REMOTE_PI_AUTH.parent.as_posix())} "
                "pi --print --mode json --no-extensions --no-skills --no-prompt-templates --no-themes "
                "--session-dir /logs/agent/pi/sessions --provider openai-codex --model gpt-5.6-sol --thinking high "
                f"{shlex.quote(instruction)} 2>&1 </dev/null "
                "| grep -v '\"type\":\"message_update\"' | stdbuf -oL tee /logs/agent/pi.txt"
            )
            await self.exec_as_agent(environment, command=command, env=env)
            return
        env = dict(self.model_connection.env)
        env.update({
            "XDG_CONFIG_HOME": (_REMOTE_DATA / "config").as_posix(),
            "XDG_DATA_HOME": (_REMOTE_DATA / "data").as_posix(),
            "XDG_CACHE_HOME": (_REMOTE_DATA / "cache").as_posix(),
            "CONTEXT_AGENT_EVAL_VARIANT": self.variant,
            "CONTEXT_AGENT_EVAL_SEED": str(self.seed),
        })
        command = (
            "set -o pipefail; . ~/.nvm/nvm.sh; mkdir -p /logs/agent/pi/sessions; "
            "context-agent --print " + shlex.quote(instruction) +
            " --mode json --no-session --auto-approve --external-isolated --debug "
            f" --eval-variant {shlex.quote(self.variant)} --eval-seed {self.seed} "
            " --provider openai-codex --model gpt-5.6-sol --thinking high "
            "2>&1 </dev/null | grep -v '\"type\":\"message_update\"' | stdbuf -oL tee /logs/agent/pi.txt"
        )
        try:
            await self.exec_as_agent(environment, command=command, env=env)
        finally:
            product_logs = _REMOTE_DATA / "data" / "context-agent" / "logs"
            await self.exec_as_agent(
                environment,
                command=(
                    "mkdir -p /logs/artifacts/context-agent; "
                    f"if [ -d {shlex.quote(product_logs.as_posix())} ]; then "
                    f"find {shlex.quote(product_logs.as_posix())} -name '*.jsonl' -type f -exec cat {{}} + >> /logs/agent/pi.txt; "
                    f"cp -R {shlex.quote(product_logs.as_posix())}/. /logs/artifacts/context-agent/; fi"
                ),
                env=env,
            )

    @override
    def populate_context_post_run(self, context: AgentContext) -> None:
        super().populate_context_post_run(context)
        if self.variant == "pi-baseline":
            return
        nested_input = nested_output = nested_cache = 0
        nested_cost = 0.0
        model_calls = tool_calls = 0
        agent_calls: dict[str, dict[str, Any]] = {}
        seen_shadow_events: set[str] = set()
        seen_delegated_runs: set[str] = set()
        seen_orchestrator_messages: set[int | str] = set()
        seen_tool_calls: set[str] = set()
        output = self.logs_dir / self._OUTPUT_FILENAME
        if output.exists():
            for line in output.read_text().splitlines():
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if event.get("category") == "run" and event.get("type") == "orchestrator_model_call":
                    timestamp = (event.get("data") or {}).get("messageTimestamp")
                    if timestamp in seen_orchestrator_messages:
                        continue
                    if timestamp is not None:
                        seen_orchestrator_messages.add(timestamp)
                    usage = event.get("usage") or {}
                    nested_input += int(usage.get("inputTokens", 0))
                    nested_output += int(usage.get("outputTokens", 0))
                    nested_cache += int(usage.get("cacheReadTokens", 0))
                    nested_cost += float(usage.get("cost", 0.0))
                    calls = int(usage.get("modelCalls", 0))
                    model_calls += calls
                    role = agent_calls.setdefault("orchestrator", {"model_calls": 0, "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0})
                    role["model_calls"] += calls
                    role["input_tokens"] += int(usage.get("inputTokens", 0))
                    role["output_tokens"] += int(usage.get("outputTokens", 0))
                    role["cache_read_tokens"] += int(usage.get("cacheReadTokens", 0))
                    role["cost_usd"] += float(usage.get("cost", 0.0))
                    continue
                if event.get("category") == "tool" and event.get("type") == "tool_end":
                    tool_call_id = (event.get("data") or {}).get("toolCallId")
                    if tool_call_id not in seen_tool_calls:
                        tool_calls += 1
                        if tool_call_id:
                            seen_tool_calls.add(tool_call_id)
                    continue
                if event.get("category") == "run" and event.get("type") == "delegated_run_settled":
                    run_id = event.get("runId")
                    if run_id in seen_delegated_runs:
                        continue
                    if run_id:
                        seen_delegated_runs.add(run_id)
                    delegated_role = event.get("role")
                    usage = event.get("usage") or {}
                    nested_input += int(usage.get("inputTokens", 0))
                    nested_output += int(usage.get("outputTokens", 0))
                    nested_cache += int(usage.get("cacheReadTokens", 0))
                    nested_cost += float(usage.get("cost", 0.0))
                    calls = int(usage.get("modelCalls", 0))
                    model_calls += calls
                    if delegated_role:
                        role = agent_calls.setdefault(delegated_role, {"model_calls": 0, "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0, "runs": []})
                        role["model_calls"] += calls
                        role["input_tokens"] += int(usage.get("inputTokens", 0))
                        role["output_tokens"] += int(usage.get("outputTokens", 0))
                        role["cache_read_tokens"] += int(usage.get("cacheReadTokens", 0))
                        role["cost_usd"] += float(usage.get("cost", 0.0))
                        role["runs"].append({"run_id": run_id, "status": event.get("status")})
                    continue
                if event.get("category") == "shadow" and event.get("type") in {"completion_review", "evidence_heartbeat"}:
                    if event.get("id"):
                        seen_shadow_events.add(event["id"])
                    usage = event.get("usage") or {}
                    if usage:
                        nested_input += int(usage.get("inputTokens", 0))
                        nested_output += int(usage.get("outputTokens", 0))
                        nested_cache += int(usage.get("cacheReadTokens", 0))
                        nested_cost += float(usage.get("cost", 0.0))
                        calls = int(usage.get("modelCalls", 0))
                        model_calls += calls
                        shadow_role = "completion-shadow" if event.get("type") == "completion_review" else "evidence-shadow"
                        role = agent_calls.setdefault(shadow_role, {"model_calls": 0, "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0, "runs": []})
                        role["model_calls"] += calls
                        role["input_tokens"] += int(usage.get("inputTokens", 0))
                        role["output_tokens"] += int(usage.get("outputTokens", 0))
                        role["cache_read_tokens"] += int(usage.get("cacheReadTokens", 0))
                        role["cost_usd"] += float(usage.get("cost", 0.0))
                        role["runs"].append({"run_id": event.get("runId"), "status": (event.get("data") or {}).get("verdict", event.get("status"))})
                    continue
                if event.get("type") == "tool_execution_end":
                    tool_calls += 1
                    if event.get("toolCallId"):
                        seen_tool_calls.add(event["toolCallId"])
                if event.get("type") != "message_end":
                    continue
                message = event.get("message") or {}
                if message.get("role") == "assistant":
                    if message.get("timestamp") is not None:
                        seen_orchestrator_messages.add(message["timestamp"])
                    model_calls += 1
                    usage = message.get("usage") or {}
                    role = agent_calls.setdefault("orchestrator", {"model_calls": 0, "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0})
                    role["model_calls"] += 1
                    role["input_tokens"] += int(usage.get("input", 0))
                    role["output_tokens"] += int(usage.get("output", 0))
                    role["cache_read_tokens"] += int(usage.get("cacheRead", 0))
                    role["cost_usd"] += float((usage.get("cost") or {}).get("total", 0.0))
                if message.get("role") != "toolResult":
                    continue
                usage = message.get("usage") or {}
                nested_input += int(usage.get("input", 0))
                nested_output += int(usage.get("output", 0))
                nested_cache += int(usage.get("cacheRead", 0))
                nested_cost += float((usage.get("cost") or {}).get("total", 0.0))
                result = (message.get("details") or {}).get("result") or {}
                delegated_role = (message.get("details") or {}).get("role")
                delegated_usage = result.get("usage") or {}
                if result.get("runId"):
                    seen_delegated_runs.add(result["runId"])
                if delegated_role:
                    role = agent_calls.setdefault(delegated_role, {"model_calls": 0, "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0, "runs": []})
                    calls = int(delegated_usage.get("modelCalls", 0))
                    model_calls += calls
                    role["model_calls"] += calls
                    role["input_tokens"] += int(delegated_usage.get("inputTokens", 0))
                    role["output_tokens"] += int(delegated_usage.get("outputTokens", 0))
                    role["cache_read_tokens"] += int(delegated_usage.get("cacheReadTokens", 0))
                    role["cost_usd"] += float(delegated_usage.get("cost", 0.0))
                    role["runs"].append({"run_id": result.get("runId"), "status": result.get("status")})
        artifact_roots = [
            self.logs_dir.parent / "artifacts" / "context-agent",
            self.logs_dir.parent / "artifacts" / "logs" / "artifacts" / "context-agent",
        ]
        for artifacts in artifact_roots:
            if not artifacts.exists():
                continue
            for event_file in artifacts.rglob("*.jsonl"):
                for line in event_file.read_text().splitlines():
                    try:
                        event = json.loads(line)
                    except json.JSONDecodeError:
                        continue
                    if event.get("category") != "shadow" or event.get("type") not in {"completion_review", "evidence_heartbeat"}:
                        continue
                    if event.get("id") in seen_shadow_events:
                        continue
                    if event.get("id"):
                        seen_shadow_events.add(event["id"])
                    usage = event.get("usage") or {}
                    if not usage:
                        continue
                    nested_input += int(usage.get("inputTokens", 0))
                    nested_output += int(usage.get("outputTokens", 0))
                    nested_cache += int(usage.get("cacheReadTokens", 0))
                    nested_cost += float(usage.get("cost", 0.0))
                    calls = int(usage.get("modelCalls", 0))
                    model_calls += calls
                    shadow_role = "completion-shadow" if event.get("type") == "completion_review" else "evidence-shadow"
                    role = agent_calls.setdefault(shadow_role, {"model_calls": 0, "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0, "runs": []})
                    role["model_calls"] += calls
                    role["input_tokens"] += int(usage.get("inputTokens", 0))
                    role["output_tokens"] += int(usage.get("outputTokens", 0))
                    role["cache_read_tokens"] += int(usage.get("cacheReadTokens", 0))
                    role["cost_usd"] += float(usage.get("cost", 0.0))
                    role["runs"].append({"run_id": event.get("runId"), "status": (event.get("data") or {}).get("verdict", event.get("status"))})
        context.n_input_tokens = (context.n_input_tokens or 0) + nested_input + nested_cache
        context.n_output_tokens = (context.n_output_tokens or 0) + nested_output
        context.n_cache_tokens = (context.n_cache_tokens or 0) + nested_cache
        context.cost_usd = (context.cost_usd or 0.0) + nested_cost
        context.metadata = {**(context.metadata or {}), "model_calls": model_calls, "tool_calls": tool_calls, "agent_calls": agent_calls, "variant": self.variant, "seed": self.seed}
