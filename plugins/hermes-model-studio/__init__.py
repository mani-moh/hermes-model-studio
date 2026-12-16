"""Model Studio's native Hermes tools, RPC methods and runtime compatibility hooks."""
from pathlib import Path
import json
import sys

_ROOT = str(Path(__file__).resolve().parent)
# Keep this plugin's directory ahead of sibling profiles' copies: every profile
# ships a ``plugins/model-studio`` and the top-level ``studio`` package name is
# shared process-wide, so the first root on sys.path would otherwise win.
if _ROOT in sys.path:
    sys.path.remove(_ROOT)
sys.path.insert(0, _ROOT)

# A plugin reload re-executes this module, but Hermes only evicts the
# ``hermes_plugins.<name>`` namespace, not the top-level ``studio`` package this
# plugin adds to sys.path. Evict the ``studio`` package and its submodules so
# reloads pick up updated host, service and routing code, while keeping the
# existing ``studio.entry`` module object: the dashboard router mounted at
# startup holds its ``get_service`` reference, and ``bind_service`` below must
# update that same module's instance registry.
_PREVIOUS_ENTRY = sys.modules.get("studio.entry")
for _name in list(sys.modules):
    if _name == "studio" or (_name.startswith("studio.") and _name != "studio.entry"):
        sys.modules.pop(_name, None)

from studio.service import StudioService
from studio.routing import register_routing
from studio.entry import bind_service, call_params, cancel_params

if _PREVIOUS_ENTRY is not None:
    _PREVIOUS_ENTRY.StudioService = StudioService


def _bind_all_entries(service):
    """Bind the fresh service into every live ``studio.entry`` module namespace.

    A force reload evicts ``studio.*`` from sys.modules, but the dashboard
    router mounted at startup still holds the original ``studio.entry``
    ``get_service`` function (and its globals dict). Updating every live copy
    keeps that router pointed at the reloaded service instead of a stale one.
    """
    import gc
    import types

    home = str(service.host.home())
    for obj in gc.get_objects():
        if not isinstance(obj, types.FunctionType) or getattr(obj, "__module__", "") != "studio.entry":
            continue
        try:
            namespace = obj.__globals__
        except Exception:
            continue
        if not isinstance(namespace, dict):
            continue
        namespace["StudioService"] = StudioService
        instances = namespace.get("_instances")
        if isinstance(instances, dict):
            instances[home] = service


def register(ctx):
    service = StudioService(ctx)
    dispose_routing = register_routing(ctx, host=service.host)
    # The dashboard and native RPC use the same instance when hosted in one process.
    bind_service(service)
    if _PREVIOUS_ENTRY is not None and _PREVIOUS_ENTRY is not sys.modules.get("studio.entry"):
        _PREVIOUS_ENTRY.bind_service(service)
    _bind_all_entries(service)
    ctx.on_unload(dispose_routing)
    ctx.on_unload(service.close)
    ctx.register_skill("opencode-local", Path(_ROOT) / "skills" / "opencode-local" / "SKILL.md")

    def call(params, *, session_id=None, **kwargs):
        return call_params(service, params, session_id=session_id, authorized=True)

    def cancel(params, *, session_id=None, **kwargs):
        return cancel_params(service, params, session_id=session_id, authorized=True)

    ctx.register_rpc("call", call)
    ctx.register_rpc("cancel", cancel)

    refresh_schema = {"type": "object", "properties": {"providerID": {"type": "string", "maxLength": 128}}, "additionalProperties": False}
    add_schema = {"type": "object", "properties": {"providerID": {"type": "string", "maxLength": 128}, "baseURL": {"type": "string", "maxLength": 2048}, "name": {"type": "string", "maxLength": 256}, "overwrite": {"type": "boolean"}}, "required": ["providerID", "baseURL"], "additionalProperties": False}

    def refresh(input, **kwargs):
        result = service.call("providerRefresh", input)
        return json.dumps(result, ensure_ascii=False)

    def add(input, **kwargs):
        from studio.errors import StudioError
        from studio.validation import validate
        try:
            validate(input, add_schema)
            approved = service.host.authorize_agent_provider(input)
            result = service.call("providerSave", approved)
        except StudioError as error:
            result = {"ok": False, "code": error.code, "message": str(error)}
        except Exception:
            result = {"ok": False, "code": "operation_failed", "message": "Provider could not be saved. Use Model Studio to review the endpoint."}
        return json.dumps(result, ensure_ascii=False)

    for name, schema, handler, description in (
        ("refresh-models", refresh_schema, refresh, "Refresh configured dynamic providers. Failed discovery retains their previous models."),
        ("add-provider", add_schema, add, "Add an OpenAI-compatible provider only on an already approved origin. Does not accept API keys; use Model Studio for new origins or credential changes."),
    ):
        ctx.register_tool(name=name, toolset="model-studio", schema={"name": name, "description": description, "parameters": schema}, handler=handler, description=description)

    def refresh_command(raw_args="", **kwargs):
        identity = raw_args.strip()
        return refresh({"providerID": identity} if identity else {})
    ctx.register_command("refresh-models", refresh_command, description="Refresh dynamic provider models", args_hint="[provider ID]")
    ctx.register_command("reload-models", refresh_command, description="Refresh dynamic provider models", args_hint="[provider ID]")
