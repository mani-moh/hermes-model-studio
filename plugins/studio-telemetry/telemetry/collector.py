"""Zero-core-override hook collector for Hermes API request & auxiliary lifecycle hooks."""
from __future__ import annotations

from collections import OrderedDict
import os
import queue
import re
import threading
import time
from typing import Any, Callable, Optional
import uuid

from .pricing import PricingCatalog, normalize_usage_dict
from .store import TelemetryStore

_KANBAN_TASK_RE = re.compile(r"^t_[a-f0-9]{6,16}$")
_MAX_INFLIGHT = 2048
_MAX_SUBSCRIBERS = 64


def _infer_kanban_task_id(task_id: str = "", session_meta: Optional[dict[str, Any]] = None) -> str:
    if task_id and _KANBAN_TASK_RE.match(task_id.strip()):
        return task_id.strip()
    env_task = (os.environ.get("HERMES_KANBAN_TASK") or "").strip()
    if env_task:
        return env_task
    if session_meta and session_meta.get("kanban_task_id"):
        return str(session_meta["kanban_task_id"])
    return ""


def _detect_rate_limit(status_code: Optional[int], reason: str, error_type: str, error_msg: str) -> bool:
    if status_code == 429:
        return True
    low_reason = (reason or "").lower()
    if "rate_limit" in low_reason or "429" in low_reason or "too_many_requests" in low_reason:
        return True
    low_type = (error_type or "").lower()
    if "ratelimit" in low_type or "rate_limit" in low_type:
        return True
    low_msg = (error_msg or "").lower()
    return "429" in low_msg or "rate limit" in low_msg or "too many requests" in low_msg


def _broadcast_event_safe(event: str, payload: dict[str, Any]) -> None:
    try:
        from hermes_cli.plugin_events import broadcast_plugin_event
        broadcast_plugin_event("studio-telemetry", event, payload)
    except Exception:
        pass


class TelemetryCollector:
    """Consumes Hermes public lifecycle hooks and persists structured telemetry rows."""

    def __init__(
        self,
        store: TelemetryStore,
        pricing: PricingCatalog,
        *,
        profile_name: str = "default",
        broadcast_fn: Optional[Callable[[str, dict[str, Any]], None]] = None,
    ) -> None:
        self.store = store
        self.pricing = pricing
        self.profile_name = profile_name or "default"
        self._broadcast = broadcast_fn if broadcast_fn is not None else _broadcast_event_safe
        self._lock = threading.RLock()
        self._inflight: OrderedDict[str, dict[str, Any]] = OrderedDict()
        self._subscribers: set[queue.Queue[dict[str, Any]]] = set()

    # --- Live SSE pubsub -----------------------------------------------------

    def subscribe(self) -> queue.Queue[dict[str, Any]]:
        q: queue.Queue[dict[str, Any]] = queue.Queue(maxsize=256)
        with self._lock:
            if len(self._subscribers) >= _MAX_SUBSCRIBERS:
                # Drop oldest subscriber queue if saturated
                oldest = next(iter(self._subscribers))
                self._subscribers.discard(oldest)
            self._subscribers.add(q)
        return q

    def unsubscribe(self, q: queue.Queue[dict[str, Any]]) -> None:
        with self._lock:
            self._subscribers.discard(q)

    def _publish(self, event_type: str, data: dict[str, Any]) -> None:
        frame = {"event": event_type, "ts": time.time(), "data": data}
        with self._lock:
            subs = list(self._subscribers)
        for q in subs:
            try:
                q.put_nowait(frame)
            except queue.Full:
                try:
                    q.get_nowait()
                    q.put_nowait(frame)
                except Exception:
                    pass
        self._broadcast(event_type, data)

    def _remember_inflight(self, key: str, payload: dict[str, Any]) -> None:
        if not key:
            return
        with self._lock:
            self._inflight[key] = payload
            self._inflight.move_to_end(key)
            while len(self._inflight) > _MAX_INFLIGHT:
                self._inflight.popitem(last=False)

    def _pop_inflight(self, key: str) -> dict[str, Any]:
        if not key:
            return {}
        with self._lock:
            return self._inflight.pop(key, {})

    # --- Session lifecycle hooks ---------------------------------------------

    def on_session_start(
        self,
        *,
        session_id: str = "",
        model: str = "",
        platform: str = "",
        profile_name: Optional[str] = None,
        subagent_role: str = "",
        parent_session_id: str = "",
        kanban_task_id: str = "",
        **kwargs: Any,
    ) -> None:
        if not session_id:
            return
        prof = str(profile_name or self.profile_name)
        role = str(subagent_role or kwargs.get("role") or ("subagent" if parent_session_id else prof))
        ktask = _infer_kanban_task_id(kanban_task_id or str(kwargs.get("task_id") or ""))
        self.store.upsert_session_meta(
            session_id,
            profile_name=prof,
            subagent_role=role,
            parent_session_id=str(parent_session_id or ""),
            kanban_task_id=ktask,
            model=str(model or ""),
            platform=str(platform or ""),
            started_at=time.time(),
        )

    def on_session_end(
        self,
        *,
        session_id: str = "",
        **kwargs: Any,
    ) -> None:
        if not session_id:
            return
        self.store.upsert_session_meta(session_id, ended_at=time.time())

    # --- API request lifecycle hooks -----------------------------------------

    def on_pre_api_request(
        self,
        *,
        api_request_id: str = "",
        session_id: str = "",
        task_id: str = "",
        turn_id: str = "",
        model: str = "",
        provider: str = "",
        base_url: str = "",
        api_mode: str = "",
        platform: str = "",
        retry_count: int = 0,
        started_at: Optional[float] = None,
        **kwargs: Any,
    ) -> None:
        key = api_request_id or f"{session_id}:{turn_id}:{retry_count}"
        self._remember_inflight(key, {
            "started_at": float(started_at) if started_at is not None else time.time(),
            "retry_count": max(0, int(retry_count or 0)),
            "session_id": str(session_id or ""),
            "task_id": str(task_id or ""),
            "turn_id": str(turn_id or ""),
            "model": str(model or ""),
            "provider": str(provider or ""),
            "base_url": str(base_url or ""),
            "api_mode": str(api_mode or ""),
            "platform": str(platform or ""),
            "subagent_role": str(kwargs.get("subagent_role") or kwargs.get("role") or ""),
            "kanban_task_id": str(kwargs.get("kanban_task_id") or ""),
            "profile_name": str(kwargs.get("profile_name") or ""),
        })

    def on_post_api_request(
        self,
        *,
        api_request_id: str = "",
        session_id: str = "",
        task_id: str = "",
        turn_id: str = "",
        model: str = "",
        response_model: Optional[str] = None,
        provider: str = "",
        base_url: str = "",
        api_mode: str = "",
        platform: str = "",
        api_duration: Optional[float] = None,
        started_at: Optional[float] = None,
        ended_at: Optional[float] = None,
        first_chunk_at: Optional[float] = None,
        finish_reason: Optional[str] = None,
        usage: Any = None,
        response: Any = None,
        context_length: Optional[int] = None,
        retry_count: Optional[int] = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        return self._record_completion(
            event_kind="api_request",
            aux_task="",
            api_request_id=api_request_id,
            session_id=session_id,
            task_id=task_id,
            turn_id=turn_id,
            model=model,
            response_model=response_model,
            provider=provider,
            base_url=base_url,
            api_mode=api_mode,
            platform=platform,
            api_duration=api_duration,
            started_at=started_at,
            ended_at=ended_at,
            first_chunk_at=first_chunk_at,
            finish_reason=finish_reason,
            usage=usage,
            response=response,
            context_length=context_length,
            retry_count=retry_count,
            **kwargs,
        )

    def on_api_request_error(
        self,
        *,
        api_request_id: str = "",
        session_id: str = "",
        task_id: str = "",
        turn_id: str = "",
        model: str = "",
        provider: str = "",
        base_url: str = "",
        api_mode: str = "",
        platform: str = "",
        api_duration: Optional[float] = None,
        started_at: Optional[float] = None,
        ended_at: Optional[float] = None,
        status_code: Optional[int] = None,
        retry_count: Optional[int] = None,
        reason: Optional[str] = None,
        error: Any = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        key = api_request_id or f"{session_id}:{turn_id}:{retry_count or 0}"
        pre = self._pop_inflight(key)
        now = float(ended_at) if ended_at is not None else time.time()
        start = float(started_at) if started_at is not None else pre.get("started_at")
        dur_s = float(api_duration) if api_duration is not None else (max(0.0, now - start) if start is not None else None)
        latency_ms = round(dur_s * 1000.0, 3) if dur_s is not None else None

        err_type = ""
        err_msg = ""
        if isinstance(error, dict):
            err_type = str(error.get("type") or "")
            err_msg = str(error.get("message") or "")
        elif error is not None:
            err_msg = str(error)
        err_reason = str(reason or "")
        code_int = int(status_code) if status_code is not None else None
        is_rl = _detect_rate_limit(code_int, err_reason, err_type, err_msg)

        smeta = self.store.get_session_meta(session_id) if session_id else {}
        prof = str(kwargs.get("profile_name") or pre.get("profile_name") or smeta.get("profile_name") or self.profile_name)
        role = str(kwargs.get("subagent_role") or pre.get("subagent_role") or smeta.get("subagent_role") or prof)
        ktask = _infer_kanban_task_id(
            str(kwargs.get("kanban_task_id") or pre.get("kanban_task_id") or task_id or ""),
            smeta,
        )
        retries = max(0, int(retry_count if retry_count is not None else pre.get("retry_count", 0)))
        uid = f"err:{api_request_id}:{retries}:{int(now * 1000)}" if api_request_id else f"err:{uuid.uuid4().hex}"

        row = self.store.record_event({
            "event_uid": uid,
            "ts": now,
            "started_at": start,
            "ended_at": now,
            "event_kind": "api_error",
            "session_id": str(session_id or pre.get("session_id") or ""),
            "parent_session_id": str(smeta.get("parent_session_id") or ""),
            "profile_name": prof,
            "subagent_role": role,
            "kanban_task_id": ktask,
            "turn_id": str(turn_id or pre.get("turn_id") or ""),
            "task_id": str(task_id or pre.get("task_id") or ""),
            "api_request_id": str(api_request_id or ""),
            "platform": str(platform or pre.get("platform") or ""),
            "provider": str(provider or pre.get("provider") or ""),
            "model": str(model or pre.get("model") or ""),
            "base_url": str(base_url or pre.get("base_url") or ""),
            "api_mode": str(api_mode or pre.get("api_mode") or ""),
            "latency_ms": latency_ms,
            "status_code": code_int,
            "is_error": 1,
            "is_rate_limit": 1 if is_rl else 0,
            "error_type": err_type[:160],
            "error_reason": err_reason[:160],
            "retry_count": retries,
            "source": "hook",
        })
        self._publish("telemetry.event", row)
        return row

    # --- Auxiliary LLM call hooks --------------------------------------------

    def on_pre_auxiliary_call(
        self,
        *,
        aux_task: str = "",
        api_request_id: str = "",
        session_id: str = "",
        task_id: str = "",
        turn_id: str = "",
        model: str = "",
        provider: str = "",
        base_url: str = "",
        api_mode: str = "",
        platform: str = "",
        retry_count: int = 0,
        started_at: Optional[float] = None,
        **kwargs: Any,
    ) -> None:
        key = f"aux:{api_request_id or uuid.uuid4().hex}"
        self._remember_inflight(key, {
            "started_at": float(started_at) if started_at is not None else time.time(),
            "retry_count": max(0, int(retry_count or 0)),
            "aux_task": str(aux_task or "auxiliary"),
            "session_id": str(session_id or ""),
            "task_id": str(task_id or ""),
            "turn_id": str(turn_id or ""),
            "model": str(model or ""),
            "provider": str(provider or ""),
            "base_url": str(base_url or ""),
            "api_mode": str(api_mode or ""),
            "platform": str(platform or ""),
        })

    def on_post_auxiliary_call(
        self,
        *,
        aux_task: str = "",
        api_request_id: str = "",
        session_id: str = "",
        task_id: str = "",
        turn_id: str = "",
        model: str = "",
        response_model: Optional[str] = None,
        provider: str = "",
        base_url: str = "",
        api_mode: str = "",
        platform: str = "",
        api_duration: Optional[float] = None,
        started_at: Optional[float] = None,
        ended_at: Optional[float] = None,
        finish_reason: Optional[str] = None,
        usage: Any = None,
        response: Any = None,
        error: Any = None,
        error_type: Optional[str] = None,
        retry_count: Optional[int] = None,
        **kwargs: Any,
    ) -> dict[str, Any]:
        if error is not None:
            return self.on_api_request_error(
                api_request_id=f"aux:{api_request_id}" if api_request_id else "",
                session_id=session_id,
                task_id=task_id,
                turn_id=turn_id,
                model=model,
                provider=provider,
                base_url=base_url,
                api_mode=api_mode,
                platform=platform,
                api_duration=api_duration,
                started_at=started_at,
                ended_at=ended_at,
                retry_count=retry_count,
                reason=str(aux_task or "auxiliary_error"),
                error={"type": str(error_type or "AuxiliaryError"), "message": str(error)},
                subagent_role=f"aux:{aux_task}" if aux_task else "auxiliary",
                **kwargs,
            )
        return self._record_completion(
            event_kind="auxiliary_call",
            aux_task=str(aux_task or "auxiliary"),
            api_request_id=api_request_id,
            session_id=session_id,
            task_id=task_id,
            turn_id=turn_id,
            model=model,
            response_model=response_model,
            provider=provider,
            base_url=base_url,
            api_mode=api_mode,
            platform=platform,
            api_duration=api_duration,
            started_at=started_at,
            ended_at=ended_at,
            first_chunk_at=kwargs.pop("first_chunk_at", None),
            finish_reason=finish_reason,
            usage=usage,
            response=response,
            context_length=kwargs.pop("context_length", None),
            retry_count=retry_count,
            **kwargs,
        )

    # --- Shared completion path ----------------------------------------------

    def _record_completion(
        self,
        *,
        event_kind: str,
        aux_task: str,
        api_request_id: str,
        session_id: str,
        task_id: str,
        turn_id: str,
        model: str,
        response_model: Optional[str],
        provider: str,
        base_url: str,
        api_mode: str,
        platform: str,
        api_duration: Optional[float],
        started_at: Optional[float],
        ended_at: Optional[float],
        first_chunk_at: Optional[float],
        finish_reason: Optional[str],
        usage: Any,
        response: Any,
        context_length: Optional[int],
        retry_count: Optional[int],
        **kwargs: Any,
    ) -> dict[str, Any]:
        inflight_key = f"aux:{api_request_id}" if event_kind == "auxiliary_call" else (api_request_id or f"{session_id}:{turn_id}:{retry_count or 0}")
        pre = self._pop_inflight(inflight_key)

        start = float(started_at) if started_at is not None else pre.get("started_at")
        if ended_at is not None:
            end = float(ended_at)
        elif start is not None and api_duration is not None:
            end = start + max(0.0, float(api_duration))
        else:
            end = time.time()

        dur_s: Optional[float]
        if api_duration is not None:
            dur_s = max(0.0, float(api_duration))
        elif start is not None:
            dur_s = max(0.0, end - start)
        else:
            dur_s = None
        latency_ms = round(dur_s * 1000.0, 3) if dur_s is not None else None

        ttft_ms: Optional[float] = None
        if first_chunk_at is not None and start is not None:
            f_first = float(first_chunk_at)
            if f_first >= start:
                ttft_ms = round((f_first - start) * 1000.0, 3)

        eff_provider = str(provider or pre.get("provider") or "")
        eff_model = str(model or pre.get("model") or "")
        eff_mode = str(api_mode or pre.get("api_mode") or "")
        upstream_provider = ""
        if isinstance(response, dict):
            upstream_provider = str(response.get("upstream_provider") or "")
            if usage is None and response.get("usage") is not None:
                usage = response.get("usage")

        norm = normalize_usage_dict(usage, provider=eff_provider, api_mode=eff_mode)
        actual_cost_override = kwargs.get("actual_cost_usd")
        actual_cost = actual_cost_override if actual_cost_override is not None else norm["actual_cost_usd"]

        cost = self.pricing.calculate_cost(
            model=eff_model or str(response_model or ""),
            provider=eff_provider,
            billing_mode=str(kwargs.get("billing_mode") or ""),
            input_tokens=norm["input_tokens"],
            output_tokens=norm["output_tokens"],
            cache_read_tokens=norm["cache_read_tokens"],
            cache_write_tokens=norm["cache_write_tokens"],
            actual_cost_usd=actual_cost,
            request_count=1,
        )

        tps: Optional[float] = None
        if dur_s is not None and dur_s > 0 and norm["output_tokens"] > 0:
            # If TTFT is measured and strictly smaller than total duration, measure decode throughput after first chunk
            gen_s = dur_s - (ttft_ms / 1000.0) if (ttft_ms is not None and (ttft_ms / 1000.0) < dur_s) else dur_s
            tps = round(norm["output_tokens"] / max(gen_s, 0.001), 3)

        smeta = self.store.get_session_meta(session_id) if session_id else {}
        prof = str(kwargs.get("profile_name") or pre.get("profile_name") or smeta.get("profile_name") or self.profile_name)
        default_role = f"aux:{aux_task}" if aux_task else (smeta.get("subagent_role") or prof)
        role = str(kwargs.get("subagent_role") or kwargs.get("role") or pre.get("subagent_role") or default_role)
        ktask = _infer_kanban_task_id(
            str(kwargs.get("kanban_task_id") or pre.get("kanban_task_id") or task_id or ""),
            smeta,
        )
        retries = max(0, int(retry_count if retry_count is not None else pre.get("retry_count", 0)))
        uid = f"{event_kind}:{api_request_id}:{retries}" if api_request_id else f"{event_kind}:{uuid.uuid4().hex}"

        row = self.store.record_event({
            "event_uid": uid,
            "ts": end,
            "started_at": start,
            "ended_at": end,
            "first_chunk_at": first_chunk_at,
            "event_kind": event_kind,
            "aux_task": aux_task,
            "session_id": str(session_id or pre.get("session_id") or ""),
            "parent_session_id": str(smeta.get("parent_session_id") or ""),
            "profile_name": prof,
            "subagent_role": role,
            "kanban_task_id": ktask,
            "turn_id": str(turn_id or pre.get("turn_id") or ""),
            "task_id": str(task_id or pre.get("task_id") or ""),
            "api_request_id": str(api_request_id or ""),
            "platform": str(platform or pre.get("platform") or ""),
            "provider": eff_provider,
            "upstream_provider": upstream_provider,
            "model": eff_model,
            "response_model": str(response_model or ""),
            "base_url": str(base_url or pre.get("base_url") or ""),
            "api_mode": eff_mode,
            "input_tokens": norm["input_tokens"],
            "output_tokens": norm["output_tokens"],
            "reasoning_tokens": norm["reasoning_tokens"],
            "cache_read_tokens": norm["cache_read_tokens"],
            "cache_write_tokens": norm["cache_write_tokens"],
            "prompt_tokens": norm["prompt_tokens"],
            "total_tokens": norm["total_tokens"],
            "estimated_cost_usd": cost.estimated_cost_usd,
            "actual_cost_usd": cost.actual_cost_usd,
            "effective_cost_usd": cost.effective_cost_usd,
            "cache_savings_usd": cost.cache_savings_usd,
            "cache_write_surcharge_usd": cost.cache_write_surcharge_usd,
            "net_cache_savings_usd": cost.net_cache_savings_usd,
            "cost_status": cost.cost_status,
            "cost_source": cost.cost_source,
            "latency_ms": latency_ms,
            "ttft_ms": ttft_ms,
            "tokens_per_sec": tps,
            "is_error": 0,
            "is_rate_limit": 0,
            "retry_count": retries,
            "finish_reason": str(finish_reason or ""),
            "context_length": context_length,
            "source": "hook",
        })
        self._publish("telemetry.event", row)

        # Evaluate budgets after recording spend and emit any newly tripped alerts
        budget_eval = self.store.evaluate_budgets(now=end, record_new=True)
        for alert in budget_eval.get("newly_recorded", []):
            self._publish("budget.alert", alert)

        return row
