/** @type {import("@opencode/plugin")} */
const plugin = require("@opencode/plugin")
/** @type {import("@opencode/ui")} */
const ui = require("@opencode/ui")

/** @param {ModelsService} Models @param {string | undefined} providerId @param {string | undefined} modelId */
function readModelInfo(Models, providerId, modelId) {
  if (!providerId || !modelId) return null
  try {
    const info = Models.Get(providerId, modelId)
    if (!info || typeof info !== "object") return null
    return {
      providerName: typeof info.providerName === "string" && info.providerName.trim() ? info.providerName : undefined,
      modelName: typeof info.modelName === "string" && info.modelName.trim() ? info.modelName : undefined,
      contextLimit: typeof info.contextLimit === "number" && Number.isFinite(info.contextLimit) ? info.contextLimit : undefined,
      outputLimit: typeof info.outputLimit === "number" && Number.isFinite(info.outputLimit) ? info.outputLimit : undefined,
      paid: typeof info.paid === "boolean" ? info.paid : undefined,
    }
  } catch {
    return null
  }
}

/** @param {ReturnType<typeof readModelInfo>} info */
function modelMetadataRows(info) {
  /** @type {UiNode[]} */
  const rows = []
  /** @param {string} label @param {string | number | undefined} value */
  const add = (label, value) => {
    if (value === undefined) return
    rows.push(ui.row({ key: label, gap: 8 }, [
      ui.text(`${label}:`, { color: "text-weak" }),
      ui.text(String(value), { color: "text-strong" }),
    ]))
  }
  add("Provider", info?.providerName)
  add("Model", info?.modelName)
  add("Context limit", info?.contextLimit)
  add("Output limit", info?.outputLimit)
  add("Billing", info?.paid === undefined ? undefined : info.paid ? "Paid" : "Free")
  return rows.length ? rows : [ui.text("No model metadata available.", { color: "text-weak" })]
}

/** @param {Session | null} session */
function sessionContext(session) {
  return session ? [session.id, session.serverId, session.directory, session.created ?? null, session.version] : null
}

module.exports = plugin.defineWindow((ctx) => {
  const Layout = ctx.GetService("Layout")
  const Models = ctx.GetService("Models")
  const Sessions = ctx.GetService("Sessions")
  const Composer = ctx.GetService("Composer")
  const searchEditor = ctx.CreateEditor("")
  let routeGeneration = 0
  // Use the host route signal, not JS object identity: services may return snapshots.
  Sessions.RoutedChanged.Connect(() => { routeGeneration++ })

  ctx.AddCommand({
    id: "open",
    title: "Open Model Studio",
    description: "Browse the OpenCode model catalog",
    keywords: "model provider catalog",
    bind: "mod+shift+m",
    requiresSession: true,
    run: () => Layout.OpenPanel("catalog"),
  })

  ctx.AddPanel({
    id: "catalog",
    title: "Model Studio",
    description: "Browse the current model catalog",
    icon: "server",
    order: 40,
    wide: true,
    mobile: { title: "Model Studio", order: 40, kind: "tab", icon: "server" },
    render: (view, props) => {
      const models = Models.List()
      const session = Sessions.Get(props.sessionId)
      const routed = Sessions.Routed()
      const panelState = Layout.PanelState("catalog", props.sessionId)
      const composerActive = Composer.Active()
      const renderedGeneration = routeGeneration
      const renderedRoute = JSON.stringify(sessionContext(routed))
      const renderedSession = JSON.stringify(sessionContext(session))
      const matchesRoute = !!routed && !!session && routed.id === props.sessionId && session.id === routed.id &&
        session.serverId === routed.serverId && routed.directory === props.directory && session.directory === props.directory
      const composerModel = matchesRoute && composerActive ? Composer.Model() : null
      const selectedProvider = composerModel ? composerModel.providerId : session?.providerId
      const selectedModel = composerModel ? composerModel.modelId : session?.modelId
      const selectedVariant = composerModel ? composerModel.variant : session?.variant
      const selected = selectedProvider && selectedModel
        ? `${selectedProvider}/${selectedModel}${selectedVariant ? ` (${selectedVariant})` : ""}`
        : "No model selected"
      const selectedCatalogModel = selectedProvider && selectedModel
        ? models.find((model) => model.providerId === selectedProvider && model.modelId === selectedModel)
        : null
      const modelInfo = selectedCatalogModel ? readModelInfo(Models, selectedProvider, selectedModel) : null
      const query = searchEditor.Text().trim().toLocaleLowerCase()
      const catalogVersion = JSON.stringify(models.map((model) => [
        model.providerId, model.modelId, model.name, model.providerName, model.free, model.paid,
      ]))
      const version = JSON.stringify([
        props.sessionId,
        props.directory,
        props.active,
        routeGeneration,
        sessionContext(routed),
        sessionContext(session),
        routed?.version,
        session?.version,
        matchesRoute,
        composerActive,
        panelState,
        searchEditor.Version(),
        selectedProvider ?? "",
        selectedModel ?? "",
        selectedVariant ?? "",
        modelInfo?.providerName ?? "",
        modelInfo?.modelName ?? "",
        modelInfo?.contextLimit ?? null,
        modelInfo?.outputLimit ?? null,
        modelInfo?.paid ?? null,
        catalogVersion,
      ])

      return ui.col({ w: "full", h: "full", gap: 12, pad: 16, fill: "bg-base" }, [
        view.Memo("catalog-content", version, () => {
          const matches = models.filter((model) => {
            const haystack = [model.name, model.modelId, model.providerName, model.providerId]
              .filter(Boolean).join(" ").toLocaleLowerCase()
            return !query || haystack.includes(query)
          })
          const rows = matches.slice(0, 200).map((model) => {
            const isSelected = model.providerId === selectedProvider && model.modelId === selectedModel
            const name = model.name || model.modelId
            const detail = `${model.providerName ?? model.providerId} · ${model.paid ? "paid" : "free"}`
            const isSelectable = props.active && matchesRoute && (panelState === "selected" || panelState === "visible") && composerActive
            return ui.row({ key: `${model.providerId}/${model.modelId}`, gap: 8, py: 4, align: "center" }, [
              ui.col({ gap: 2, grow: 1 }, [
                ui.text(name, { color: "text-strong" }),
                ui.text(detail, { color: "text-weak" }),
              ]),
              ui.button({
                text: isSelected ? "Selected" : "Use model",
                variant: isSelected ? "neutral" : "outline",
                disabled: isSelected || !isSelectable,
                onPress: () => {
                  const currentRoute = Sessions.Routed()
                  const targetSession = Sessions.Get(props.sessionId)
                  const panelState = Layout.PanelState("catalog", props.sessionId)
                  if (!isSelectable || routeGeneration !== renderedGeneration ||
                      JSON.stringify(sessionContext(currentRoute)) !== renderedRoute ||
                      JSON.stringify(sessionContext(targetSession)) !== renderedSession ||
                      !currentRoute || currentRoute.id !== props.sessionId || currentRoute.directory !== props.directory ||
                      !targetSession || targetSession.id !== props.sessionId || targetSession.serverId !== currentRoute.serverId ||
                      targetSession.directory !== props.directory ||
                      (panelState !== "selected" && panelState !== "visible") || !Composer.Active()) return
                  if (!Models.List().some((entry) => entry.providerId === model.providerId && entry.modelId === model.modelId)) return
                  Composer.SetModel(model.providerId, model.modelId)
                },
              }),
            ])
          })
          const empty = models.length === 0
            ? ui.text("No models are available from the active server.", { color: "text-weak" })
            : ui.text("No models match your search.", { color: "text-weak" })
          const inspector = selectedCatalogModel
            ? ui.col({ gap: 6, w: "full", role: "group", label: "Model metadata" }, [
                ui.text("Model details", { role: "heading", size: 14, weight: "semibold", color: "text-strong" }),
                ui.text(`Catalog identity: ${selectedProvider}/${selectedModel}`, { color: "text-weak" }),
                ...modelMetadataRows(modelInfo),
              ])
            : null
          return ui.col({ gap: 12, w: "full", h: "full" }, [
            ui.text("Model Studio", { size: 16, weight: "semibold", color: "text-strong" }),
            ui.text(matchesRoute ? `Routed model: ${selected}` : "No active session", { color: "text-weak" }),
            inspector,
            ui.field({ editor: searchEditor, placeholder: "Search models and providers", icon: "magnifying-glass", clearable: true }),
            ui.divider(),
            models.length === 0 || matches.length === 0
              ? empty
              : ui.col({ gap: 2, scrollY: true }, rows),
          ])
        }),
      ])
    },
  })

  ctx.AddComposerPill({
    id: "model-status",
    order: 40,
    show: ({ sessionId }) => {
      const session = Sessions.Get(sessionId)
      if (!session?.modelId) return null
      return {
        label: session.modelId,
        title: "Open Model Studio",
        rows: [{ id: "open", label: "Browse models", run: () => Layout.OpenPanel("catalog") }],
      }
    },
  })
})
