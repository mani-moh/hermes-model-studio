// Evaluate in a signed-in Hermes page with a focused chat and Model Studio enabled.
// Exercises views only; leaves provider settings, favorites and verification history untouched.
(async () => {
  const assert = (value, message) => { if (!value) throw new Error(message); };
  const pointerTarget = element => {
    const rect = element.getBoundingClientRect();
    const hit = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    assert(rect.width > 0 && rect.height > 0 && hit && (hit === element || element.contains(hit)), `Control is hidden or covered: ${element.getAttribute("aria-label") || element.textContent}`);
  };
  const wait = (test, stage) => new Promise((resolve, reject) => {
    const observer = new MutationObserver(check);
    const timeout = setTimeout(() => { observer.disconnect(); reject(new Error(`Hermes UI did not settle: ${stage}`)); }, 8000);
    function check() {
      const value = test();
      if (value) { clearTimeout(timeout); observer.disconnect(); resolve(value); }
    }
    observer.observe(document.body, { subtree: true, childList: true, attributes: true });
    check();
  });
  const result = { surface: "installed Hermes Webapp", checks: {}, gaps: [] };
  const existing = document.querySelector(".ms-studio-dialog[open]");
  assert(!existing, "Close Model Studio before running this check.");
  const open = document.querySelector(".ms-hermes-composer button");
  assert(open, "Focus a connected Hermes chat with Model Studio enabled.");
  open.click();
  const dialog = await wait(() => document.querySelector(".ms-studio-dialog[open]"), "dialog");
  try {
    for (const button of dialog.querySelectorAll(".ms-header button")) pointerTarget(button);
    result.checks.visibleHeaderControls = true;
    const table = await wait(() => {
      const element = dialog.querySelector("table[aria-rowcount]");
      return Number(element?.getAttribute("aria-rowcount")) > 0 && element;
    }, "catalog");
    result.checks.catalogModels = Number(table.getAttribute("aria-rowcount"));
    result.checks.activeModel = !!dialog.querySelector(".ms-active-pill");
    const search = dialog.querySelector('input[aria-label="Search models and providers"]');
    const previousSearch = search.value;
    const firstName = dialog.querySelector(".ms-model-slug").textContent;
    try {
      search.value = "__model_studio_search_no_match__";
      search.dispatchEvent(new Event("input", { bubbles: true }));
      await wait(() => dialog.querySelector("table[aria-rowcount]")?.getAttribute("aria-rowcount") === "0", "empty search results");
      search.value = firstName;
      search.dispatchEvent(new Event("input", { bubbles: true }));
      const row = await wait(() => {
        const count = Number(dialog.querySelector("table[aria-rowcount]")?.getAttribute("aria-rowcount"));
        const slug = [...dialog.querySelectorAll('.ms-model-slug')].find(element => element.textContent === firstName);
        return count > 0 && count <= result.checks.catalogModels && slug?.closest("tr.ms-row");
      }, "search results");
      pointerTarget(row);
      result.checks.searchModels = Number(dialog.querySelector("table[aria-rowcount]").getAttribute("aria-rowcount"));
      row.click();
      const drawer = await wait(() => dialog.querySelector(".ms-drawer"), "inspector");
      assert(drawer.textContent.includes(firstName), "Inspector opened a different model.");
      const endpoint = drawer.querySelector('select[aria-label^="API endpoint"]');
      assert(endpoint?.options.length === 4, "Endpoint modes missing from inspector.");
      result.checks.inspector = true;
      result.checks.endpointEditable = !endpoint.disabled;
      if (endpoint.disabled) result.gaps.push("Inspected inventory row has no editable endpoint binding.");
    } finally {
      search.value = previousSearch;
      search.dispatchEvent(new Event("input", { bubbles: true }));
    }
    for (const id of ["providers", "verification"]) {
      dialog.querySelector(`#ms-tab-${id}`).click();
      const panel = dialog.querySelector(`[role=tabpanel][aria-labelledby="ms-tab-${id}"]`);
      assert(!panel.hidden && panel.textContent.trim(), `${id} panel did not activate.`);
      result.checks[id] = true;
      if (id === "verification") assert(!/auto[- ]?(verify|check)|verification queue/i.test(panel.textContent), "Automatic verification controls returned.");
    }
    dialog.querySelector("#ms-tab-verification").dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    assert(dialog.querySelector("#ms-tab-models").getAttribute("aria-selected") === "true", "Tab keyboard wrap failed.");
    result.checks.keyboardTabs = true;
  } finally {
    dialog.querySelector('[aria-label="Close Model Studio"]')?.click();
  }
  const checkButton = document.querySelector('.ms-hermes-composer button[aria-controls="ms-hermes-check-popover"]');
  assert(checkButton, "Active model check control unavailable.");
  checkButton.click();
  const popover = await wait(() => document.querySelector("#ms-hermes-check-popover"), "manual check popover");
  assert(popover.textContent.includes("CCFP"), "Manual verification controls missing.");
  for (const button of popover.querySelectorAll("button")) pointerTarget(button);
  result.checks.visibleManualControls = true;
  popover.querySelector('[aria-label="Close model check"]').click();
  result.checks.manualPopover = true;
  result.inference = "No generation or verification action invoked.";
  return result;
})()
