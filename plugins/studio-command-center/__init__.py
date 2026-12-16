"""Studio Command Center plugin entry point (zero core overrides, host-isolation safe)."""
from __future__ import annotations

from typing import Any


def register(ctx: Any) -> None:
    """Register Studio Command Center without core overrides or private Hermes imports.

    Backend REST proxy routes live in ``dashboard/plugin_api.py`` and UI bundles
    live in ``dashboard/dist/`` and ``desktop/plugin.js``.
    """
    _ = ctx
