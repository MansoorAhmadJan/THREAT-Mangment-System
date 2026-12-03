const socRegister = (() => {
  const chartById = new Map();
  const severity = new Map([
    ["Critical", ["badge-critical", "--red"]],
    ["High", ["badge-high", "--warning"]],
    ["Medium", ["badge-medium", "--cyan"]],
    ["Low", ["badge-low", "--green"]]
  ]);
  let requestPending = false;
  const element = id => document.getElementById(id);
  const make = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };

  async function request(path, options) {
    const response = await authFetch(API + path, options);
    if (response.ok === false) throw new Error("Request failed");
    return response;
  }

  async function load(table, endpoint, summarize = () => {}, prepare = records => records) {
    const status = element("register-status");
    try {
      const records = await request(endpoint).then(response => response.json());
      if (!Array.isArray(records)) throw new Error("Invalid register response");
      const prepared = prepare(records);
      table.load(prepared);
      summarize(prepared);
      status.hidden = true;
    } catch {
      status.textContent = "Unable to load records. Refresh the page to try again.";
      status.dataset.error = "";
      status.hidden = false;
    }
  }

  async function mutate(path, options, success, onSuccess) {
    if (requestPending) return;
    requestPending = true;
    const button = document.querySelector("#modal .btn-green");
    if (button) button.disabled = true;
    try {
      await request(path, options);
      showToast(success);
      onSuccess();
    } catch {
      showToast("Unable to complete the request", "error");
    } finally {
      requestPending = false;
      if (button) button.disabled = false;
    }
  }

  function filterButton(label, value, count, filter, badge) {
    const button = make("button", undefined, "register-breakdown-button");
    button.type = "button";
    const select = element(filter);
    const sync = () => button.setAttribute("aria-pressed", String(select.value === value));
    button.append(make("span", label, badge ? "badge " + badge : ""), make("strong", count));
    sync();
    button.addEventListener("click", () => {
      select.value = select.value === value ? "" : value;
      select.dispatchEvent(new Event("change"));
    });
    return { button, sync };
  }

  function filterBreakdown(container, filter, items) {
    const controls = items.map(([label, value, count, badge]) => filterButton(label, value, count, filter, badge));
    const target = element(container);
    target.replaceChildren(...controls.map(control => control.button));
    // Replace the handler when data reloads to release the old buttons.
    const select = element(filter);
    const sync = () => controls.forEach(control => control.sync());
    if (target.syncFilter) select.removeEventListener("change", target.syncFilter);
    target.syncFilter = sync;
    select.addEventListener("change", sync);
  }

  function summarizeOptions(id, records, key) {
    const counts = new Map();
    for (const record of records) {
      const value = record[key];
      if (typeof value === "string" && value) counts.set(value, (counts.get(value) || 0) + 1);
    }
    const entries = [...counts].sort(([a], [b]) => a.localeCompare(b));
    const select = element(id);
    const selected = select.value;
    select.replaceChildren(select.options[0], ...entries.map(([label]) => new Option(label, label)));
    select.value = counts.has(selected) ? selected : "";
    if (select.value !== selected) select.dispatchEvent(new Event("change"));
    return entries;
  }

  function chart(id, type, labels, counts, colors, extra = {}) {
    const target = element(id);
    chartById.get(id)?.destroy();
    chartById.delete(id);
    target.setAttribute("aria-label", labels.map((label, index) => label + ": " + counts[index]).join(", "));
    if (typeof createSocChart === "function") {
      chartById.set(id, createSocChart(target, {
        type, data: { labels, datasets: [{ label: "Records", data: counts, backgroundColor: colors }] }, ...extra
      }));
    }
  }

  function severitySummary(records, field, filter, breakdown, chartId, type) {
    const counts = new Map(Array.from(severity.keys(), label => [label, 0]));
    for (const record of records) {
      const label = record[field];
      if (counts.has(label)) counts.set(label, counts.get(label) + 1);
    }
    const style = getComputedStyle(document.body);
    const labels = [...counts.keys()];
    chart(chartId, type, labels, [...counts.values()], labels.map(label => style.getPropertyValue(severity.get(label)[1]).trim()));
    filterBreakdown(breakdown, filter, labels.map(label => [label, label, counts.get(label), severity.get(label)[0]]));
  }

  function openDialog(dialog = modal, onCancel = () => closeDialog(dialog)) {
    dialogTrigger = document.activeElement;
    activeEditor = dialog;
    cancelEditor = onCancel;
    dialog.classList.add("active");
    dialog.querySelector("input:not([type=hidden]), select, textarea")?.focus();
  }

  function closeDialog(dialog = modal) {
    dialog.classList.remove("active");
    if (activeEditor === dialog) {
      activeEditor = undefined;
      cancelEditor = undefined;
    }
    dialogTrigger?.focus();
  }

  const modal = element("modal");
  const confirmation = element("confirmOverlay");
  let dialogTrigger, activeEditor, cancelEditor;
  function confirmDelete(message, callback, title) {
    dialogTrigger = document.activeElement;
    showConfirm(message, callback, title);
    confirmation.querySelector("button")?.focus();
  }
  confirmation?.querySelector(".confirm-btns").addEventListener("click", () => dialogTrigger?.focus());
  document.addEventListener("keydown", event => {
    const dialog = confirmation?.classList.contains("active") ? confirmation : activeEditor;
    if (!dialog) return;
    if (event.key === "Escape") {
      if (dialog === activeEditor) cancelEditor();
      else {
        confirmNo();
        dialogTrigger?.focus();
      }
      event.preventDefault();
    } else if (event.key === "Tab") {
      const fields = [...dialog.querySelectorAll("input:not([type=hidden]), select, textarea, button")]
        .filter(field => !field.disabled && field.getClientRects().length);
      const first = fields[0];
      const last = fields.at(-1);
      if ((event.shiftKey && document.activeElement === first) || (!event.shiftKey && document.activeElement === last)) {
        (event.shiftKey ? last : first)?.focus();
        event.preventDefault();
      }
    }
  }, true);

  return { load, request, mutate, filterBreakdown, summarizeOptions, chart, severitySummary, openDialog, closeDialog, confirmDelete };
})();
