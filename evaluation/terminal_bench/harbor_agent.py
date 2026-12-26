"""Harbor adapter for controlled Pi baseline / context-agent ablations.

Build the package first with ``npm pack --pack-destination release``. The optional
``pi_auth_file`` argument explicitly imports only the selected provider credential;
credentials are never copied into benchmark artifacts or nested tool environments.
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
_PACKAGE_VERSION = "0.2.0"
_PI_VERSION = "0.84.1"
_ARCHIVE = _ROOT / "release" / f"context-agent-{_PACKAGE_VERSION}.tgz"
_REMOTE_ARCHIVE = PurePosixPath("/installed-agent/context-agent.tgz")
_REMOTE_DATA = PurePosixPath("/tmp/context-agent-data")
_REMOTE_AUTH = _REMOTE_DATA / "data" / "context-agent" / "auth.json"
_REMOTE_PI_AUTH = PurePosixPath("/tmp/context-agent-pi/auth.json")
_VARIANTS = {"pi-baseline", "single-agent", "delegation", "full"}


def _parse_bool(value: bool | str) -> bool:
    if isinstance(value, bool):
        return value
    return str(value).strip().lower() in {"1", "true", "yes", "on"}


def _split_model_name(model_name: str | None) -> tuple[str, str]:
    raw = (model_name or "").strip()
    if "/" in raw:
        provider, model_id = raw.split("/", 1)
        if provider.strip() and model_id.strip():
            return provider.strip(), model_id.strip()
    return "openai-codex", "gpt-5.6-sol"


def _provider_of_spec(spec: str | None) -> str | None:
    if not spec or "/" not in spec:
        return None
    provider = spec.split("/", 1)[0].strip()
    return provider or None


class ContextAgentBench(Pi):
    """Paired ablation adapter with identical main model, thinking level, and seed."""

    def __init__(
        self,
        *args: Any,
        variant: str = "full",
        seed: int | str = 1592598566,
        pi_auth_file: str | None = None,
        models_store_file: str | None = None,
        thinking: str = "high",
        executor_model: str | None = None,
        research_model: str | None = None,
        memory_model: str | None = None,
        compaction_ledger: bool | str = False,
        max_delegations: int | str | None = None,
        retry_max_retries: int | str = 6,
        retry_base_delay_ms: int | str = 3000,
        **kwargs: Any,
    ) -> None:
        if variant not in _VARIANTS:
            raise ValueError(f"variant must be one of {sorted(_VARIANTS)}")
        self.variant = variant
        self.seed = int(seed)
        if not 0 <= self.seed <= 0xFFFF_FFFF:
            raise ValueError("seed must be a uint32 integer")
        self.pi_auth_file = Path(pi_auth_file).expanduser() if pi_auth_file else None
        self.models_store_file = Path(models_store_file).expanduser() if models_store_file else None
        self.thinking_level = str(thinking).strip() or "high"
        self.executor_model = executor_model.strip() if executor_model else None
        self.research_model = research_model.strip() if research_model else None
        self.memory_model = memory_model.strip() if memory_model else None
        self.compaction_ledger = _parse_bool(compaction_ledger)
        self.max_delegations = int(max_delegations) if max_delegations is not None and str(max_delegations).strip() else None
        self.retry_max_retries = int(retry_max_retries)
        self.retry_base_delay_ms = int(retry_base_delay_ms)
        kwargs.setdefault("version", _PI_VERSION)
        kwargs.setdefault("thinking", self.thinking_level)
        super().__init__(*args, **kwargs)

    def _resolved_provider_and_model(self) -> tuple[str, str]:
        return _split_model_name(getattr(self, "model_name", None))

    def _required_providers(self) -> list[str]:
        provider, _ = self._resolved_provider_and_model()
        providers = {provider}
        if self.variant != "pi-baseline":
            for spec in (self.executor_model, self.research_model, self.memory_model):
                extra = _provider_of_spec(spec)
                if extra:
                    providers.add(extra)
        return sorted(providers)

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
            selected: dict[str, Any] = {}
            for provider in self._required_providers():
                credential = source.get(provider)
                if credential is None:
                    raise ValueError(f"pi_auth_file has no {provider} credential")
                selected[provider] = credential
            credential_json = json.dumps(selected) + "\n"
            for remote_auth in (_REMOTE_AUTH, _REMOTE_PI_AUTH):
                await self.exec_as_agent(environment, command=f"mkdir -p {shlex.quote(remote_auth.parent.as_posix())}")
                await self._upload_config_text(
                    environment,
                    content=credential_json,
                    remote_path=remote_auth.as_posix(),
                    filename=remote_auth.name,
                )
        if self.models_store_file and self.models_store_file.is_file():
            store_text = self.models_store_file.read_text()
            for remote_store in (
                _REMOTE_DATA / "data" / "context-agent" / "models-store.json",
                _REMOTE_PI_AUTH.parent / "models-store.json",
            ):
                await self.exec_as_agent(environment, command=f"mkdir -p {shlex.quote(remote_store.parent.as_posix())}")
                await self._upload_config_text(
                    environment,
                    content=store_text,
                    remote_path=remote_store.as_posix(),
                    filename=remote_store.name,
                )
        # Match retry policy symmetrically across pi-baseline and context-agent so transient
        # proxy hiccups affect both arms identically.
        pi_settings_path = _REMOTE_PI_AUTH.parent / "settings.json"
        pi_settings_json = (
            json.dumps(
                {
                    "retry": {
                        "enabled": True,
                        "maxRetries": self.retry_max_retries,
                        "baseDelayMs": self.retry_base_delay_ms,
                    }
                },
                indent=2,
            )
            + "\n"
        )
        await self.exec_as_agent(environment, command=f"mkdir -p {shlex.quote(pi_settings_path.parent.as_posix())}")
        await self._upload_config_text(
            environment,
            content=pi_settings_json,
            remote_path=pi_settings_path.as_posix(),
            filename=pi_settings_path.name,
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
        provider, model_id = self._resolved_provider_and_model()
        if self.variant == "pi-baseline":
            env = dict(self.model_connection.env)
            command = (
                ". ~/.nvm/nvm.sh; mkdir -p /logs/agent/pi/sessions; "
                f"PI_CODING_AGENT_DIR={shlex.quote(_REMOTE_PI_AUTH.parent.as_posix())} "
                "pi --print --mode json --no-extensions --no-skills --no-prompt-templates --no-themes "
                f"--session-dir /logs/agent/pi/sessions --provider {shlex.quote(provider)} "
                f"--model {shlex.quote(model_id)} --thinking {shlex.quote(self.thinking_level)} "
                f"{shlex.quote(instruction)} 2>&1 </dev/null "
                "| grep -v '\"type\":\"message_update\"' | stdbuf -oL tee /logs/agent/pi.txt"
            )
            await self.exec_as_agent(environment, command=command, env=env)
            return

        env = dict(self.model_connection.env)
        env.update(
            {
                "XDG_CONFIG_HOME": (_REMOTE_DATA / "config").as_posix(),
                "XDG_DATA_HOME": (_REMOTE_DATA / "data").as_posix(),
                "XDG_CACHE_HOME": (_REMOTE_DATA / "cache").as_posix(),
                "CONTEXT_AGENT_EVAL_VARIANT": self.variant,
                "CONTEXT_AGENT_EVAL_SEED": str(self.seed),
                "CONTEXT_AGENT_EVAL_RETRY_MAX_RETRIES": str(self.retry_max_retries),
                "CONTEXT_AGENT_EVAL_RETRY_BASE_DELAY_MS": str(self.retry_base_delay_ms),
            }
        )
        ledger_flag = "--compaction-ledger" if self.compaction_ledger else "--no-compaction-ledger"
        extra_flags: list[str] = []
        if self.executor_model:
            extra_flags.extend(["--executor-model", shlex.quote(self.executor_model)])
        if self.research_model:
            extra_flags.extend(["--research-model", shlex.quote(self.research_model)])
        if self.memory_model:
            extra_flags.extend(["--memory-model", shlex.quote(self.memory_model)])
        if self.max_delegations is not None:
            extra_flags.extend(["--max-delegations", str(self.max_delegations)])
        extra_str = (" " + " ".join(extra_flags)) if extra_flags else ""
        command = (
            "set -o pipefail; . ~/.nvm/nvm.sh; mkdir -p /logs/agent/pi/sessions; "
            "context-agent --print "
            + shlex.quote(instruction)
            + f" --mode json --no-session --external-isolated --debug {ledger_flag} "
            f"--eval-variant {shlex.quote(self.variant)} --eval-seed {self.seed} "
            f"--provider {shlex.quote(provider)} --model {shlex.quote(model_id)} --thinking {shlex.quote(self.thinking_level)}"
            + extra_str
            + " 2>&1 </dev/null | grep -v '\"type\":\"message_update\"' | stdbuf -oL tee /logs/agent/pi.txt"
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
        # Note: Harbor's base `Pi.populate_context_post_run` already sums top-level `message_end`
        # assistant messages from `pi.txt` into `context.n_*_tokens` and `context.cost_usd`,
        # AND `createDelegationTools` attaches delegated subagent usage onto `toolResult` messages
        # (not assistant messages). We therefore:
        # 1) Populate symmetric `model_calls` and `tool_calls` even for `pi-baseline`.
        # 2) Seed `seen_orchestrator_messages` from top-level `message_end` assistant events so
        #    appended `orchestrator_model_call` JSONL audit lines never double-count `super()`,
        #    while adding exact `delegated_run_settled` subagent token/cost usage once per `runId`.
        super().populate_context_post_run(context)
        output = self.logs_dir / self._OUTPUT_FILENAME
        if not output.exists():
            return

        lines = output.read_text().splitlines()
        if self.variant == "pi-baseline":
            baseline_model_calls = 0
            baseline_tool_calls = 0
            for line in lines:
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if event.get("type") == "tool_execution_end":
                    baseline_tool_calls += 1
                elif event.get("type") == "message_end" and (event.get("message") or {}).get("role") == "assistant":
                    baseline_model_calls += 1
            context.metadata = {
                **(context.metadata or {}),
                "model_calls": baseline_model_calls,
                "tool_calls": baseline_tool_calls,
                "variant": self.variant,
                "seed": self.seed,
            }
            return

        nested_input = nested_output = nested_cache = 0
        nested_cost = 0.0
        model_calls = tool_calls = 0
        agent_calls: dict[str, dict[str, Any]] = {}
        seen_delegated_runs: set[str] = set()
        seen_orchestrator_messages: set[int | str] = set()
        seen_tool_calls: set[str] = set()

        for line in lines:
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue

            if event.get("type") == "tool_execution_end":
                tc_id = event.get("toolCallId")
                if tc_id not in seen_tool_calls:
                    tool_calls += 1
                    if tc_id:
                        seen_tool_calls.add(tc_id)
                continue

            if event.get("type") == "message_end":
                message = event.get("message") or {}
                if message.get("role") == "assistant":
                    ts = message.get("timestamp")
                    if ts is not None:
                        seen_orchestrator_messages.add(ts)
                    model_calls += 1
                    usage = message.get("usage") or {}
                    role = agent_calls.setdefault(
                        "orchestrator",
                        {"model_calls": 0, "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0},
                    )
                    role["model_calls"] += 1
                    role["input_tokens"] += int(usage.get("input", 0))
                    role["output_tokens"] += int(usage.get("output", 0))
                    role["cache_read_tokens"] += int(usage.get("cacheRead", 0))
                    role["cost_usd"] += float((usage.get("cost") or {}).get("total", 0.0))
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
                role = agent_calls.setdefault(
                    "orchestrator",
                    {"model_calls": 0, "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0},
                )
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

            if event.get("category") == "memory" and event.get("type") in {"ledger_extraction", "ledger_extraction_failed"}:
                usage = event.get("usage") or {}
                nested_input += int(usage.get("inputTokens", 0))
                nested_output += int(usage.get("outputTokens", 0))
                nested_cache += int(usage.get("cacheReadTokens", 0))
                nested_cost += float(usage.get("cost", 0.0))
                calls = int(usage.get("modelCalls", 0))
                model_calls += calls
                role = agent_calls.setdefault(
                    "compaction_ledger",
                    {"model_calls": 0, "input_tokens": 0, "output_tokens": 0, "cache_read_tokens": 0, "cost_usd": 0.0},
                )
                role["model_calls"] += calls
                role["input_tokens"] += int(usage.get("inputTokens", 0))
                role["output_tokens"] += int(usage.get("outputTokens", 0))
                role["cache_read_tokens"] += int(usage.get("cacheReadTokens", 0))
                role["cost_usd"] += float(usage.get("cost", 0.0))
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
                    role = agent_calls.setdefault(
                        delegated_role,
                        {
                            "model_calls": 0,
                            "input_tokens": 0,
                            "output_tokens": 0,
                            "cache_read_tokens": 0,
                            "cost_usd": 0.0,
                            "runs": [],
                        },
                    )
                    role["model_calls"] += calls
                    role["input_tokens"] += int(usage.get("inputTokens", 0))
                    role["output_tokens"] += int(usage.get("outputTokens", 0))
                    role["cache_read_tokens"] += int(usage.get("cacheReadTokens", 0))
                    role["cost_usd"] += float(usage.get("cost", 0.0))
                    role["runs"].append({"run_id": run_id, "status": event.get("status")})
                continue

        context.n_input_tokens = (context.n_input_tokens or 0) + nested_input + nested_cache
        context.n_output_tokens = (context.n_output_tokens or 0) + nested_output
        context.n_cache_tokens = (context.n_cache_tokens or 0) + nested_cache
        total_cost = (context.cost_usd or 0.0) + nested_cost
        context.cost_usd = total_cost if total_cost > 0 else None
        context.metadata = {
            **(context.metadata or {}),
            "model_calls": model_calls,
            "tool_calls": tool_calls,
            "agent_calls": agent_calls,
            "variant": self.variant,
            "seed": self.seed,
        }
