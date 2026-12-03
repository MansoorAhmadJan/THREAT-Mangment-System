(() => {
  const sidebar = document.querySelector("#soc-sidebar");
  const header = document.querySelector("#soc-header");
  const main = document.querySelector("#soc-main");
  if (!sidebar || !header || !main) return;

  let account;
  try {
    account = JSON.parse(localStorage.getItem("cy_user") || "null");
  } catch {
    account = null;
  }
  if (!account?.token) {
    window.location.replace("index.html");
    return;
  }

  const role = account.role;
  document.body.dataset.accountRole = ["Admin", "Analyst", "Viewer"].includes(role) ? role : "";
  const groups = [
    ["Operations", [
      ["dashboard", "Exposure Atlas", "layout-dashboard"],
      ["incidents", "Incidents", "shield-alert"],
      ["threats", "Threats", "radar"],
    ]],
    ["Exposure & assets", [
      ["vulnerabilities", "Vulnerabilities", "shield"],
      ["patches", "Patches", "badge-check"],
      ["systems", "Systems", "server"],
    ]],
    ["Administration", [
      ["analyst", "Analysts", "contact"],
      ["users", "Users", "users", ["Admin"]],
      ["auditlogs", "Audit logs", "scroll-text", ["Admin", "Analyst"]],
    ]],
  ];
  const links = groups.map(([label, pages]) => `
    <div class="soc-nav-group">
      <div class="soc-nav-label">${label}</div>
      ${pages.filter(([, , , roles]) => !roles || roles.includes(role)).map(([id, name, icon]) => `
        <a class="soc-nav-link" href="${id}.html" aria-label="${name}"${id === document.body.dataset.page ? ' aria-current="page"' : ""}>
          <i class="soc-nav-icon" data-lucide="${icon}" aria-hidden="true"></i><span class="soc-nav-text">${name}</span>
        </a>`).join("")}
    </div>`).join("");

  sidebar.innerHTML = `
    <a class="soc-brand" href="dashboard.html" aria-label="CTMS — Security Operations Platform, Exposure Atlas">
      <span class="soc-brand-mark" aria-hidden="true"><i data-lucide="shield-check"></i></span>
      <span><strong>CTMS</strong><small>Security Operations Platform</small></span>
    </a>
    <button class="soc-icon-button soc-nav-close" type="button" aria-label="Close navigation"><i data-lucide="x"></i></button>
    <nav aria-label="Primary navigation">${links}</nav>
    <button class="soc-button soc-collapse" type="button" aria-label="Collapse navigation" aria-controls="soc-sidebar" aria-expanded="true"><i data-lucide="panel-left-close"></i><span class="soc-nav-text">Collapse</span></button>`;

  header.innerHTML = `
    <div class="soc-header-location">
      <button class="soc-icon-button soc-nav-toggle" type="button" aria-controls="soc-sidebar" aria-expanded="false" aria-label="Open navigation"><i data-lucide="menu"></i></button>
      <span class="soc-header-brand">CTMS<span class="soc-header-product"> — Security Operations Platform</span></span><span class="soc-header-slash" aria-hidden="true">/</span><strong id="soc-location"></strong>
    </div>
    <div class="soc-header-actions">
    <button type="button" class="soc-button soc-command-trigger" aria-label="Open command palette"><i data-lucide="search"></i><span>Go to page</span><kbd>Ctrl K</kbd></button>
    <details class="soc-account">
      <summary><span class="soc-avatar" aria-hidden="true"></span><span class="soc-account-name"></span><i data-lucide="chevron-down"></i></summary>
      <div class="soc-account-panel">
        <p class="soc-account-role"></p>
        <button type="button" id="soc-theme"></button>
        <button type="button" id="soc-logout">Sign out</button>
      </div>
    </details></div>`;
  header.querySelector("#soc-location").textContent = main.querySelector("h1").textContent;
  const username = typeof account.username === "string" && account.username ? account.username : "Account";
  header.querySelector(".soc-avatar").textContent = username.slice(0, 2).toUpperCase();
  header.querySelector(".soc-account-name").textContent = username;
  header.querySelector(".soc-account-role").textContent = ["Admin", "Analyst", "Viewer"].includes(role) ? role : "Account";
  const theme = header.querySelector("#soc-theme");
  function updateThemeLabel() {
    theme.textContent = document.body.classList.contains("light-mode") ? "Use dark theme" : "Use light theme";
  }
  updateThemeLabel();
  theme.addEventListener("click", () => {
    toggleTheme();
    updateThemeLabel();
    document.dispatchEvent(new Event("ctms:theme"));
  });
  header.querySelector("#soc-logout").addEventListener("click", logout);

  const menu = header.querySelector(".soc-account");
  const toggle = header.querySelector(".soc-nav-toggle");
  const close = sidebar.querySelector(".soc-nav-close");
  const backdrop = document.querySelector("#soc-backdrop");
  const mobile = matchMedia("(max-width: 780px)");
  const collapse = sidebar.querySelector(".soc-collapse");
  const floating = window.socVendor?.floating;
  const updateIcons = () => window.socVendor?.renderIcons();

  function setCollapsed(collapsed) {
    document.body.classList.toggle("soc-collapsed", collapsed);
    const label = collapsed ? "Expand navigation" : "Collapse navigation";
    collapse.setAttribute("aria-label", label);
    collapse.setAttribute("aria-expanded", String(!collapsed));
    collapse.innerHTML = `<i data-lucide="${collapsed ? "panel-left-open" : "panel-left-close"}"></i><span class="soc-nav-text">Collapse</span>`;
    updateIcons();
  }
  try { setCollapsed(localStorage.getItem("ctms_nav_collapsed") !== "no"); }
  catch { setCollapsed(true); }
  collapse.addEventListener("click", () => {
    const collapsed = !document.body.classList.contains("soc-collapsed");
    setCollapsed(collapsed);
    try { localStorage.setItem("ctms_nav_collapsed", collapsed ? "yes" : "no"); } catch { /* Layout still works. */ }
  });

  const menuButton = menu.querySelector("summary");
  const menuPanel = menu.querySelector(".soc-account-panel");
  let stopPositioning;
  function position(reference, element, placement) {
    return floating.computePosition(reference, element, {
      strategy: "fixed", placement,
      middleware: [floating.offset(8), floating.flip(), floating.shift({ padding: 8 })]
    }).then(({ x, y, placement: resolvedPlacement }) => {
      Object.assign(element.style, { position: "fixed", left: x + "px", top: y + "px", right: "auto" });
      element.dataset.placement = resolvedPlacement;
    });
  }
  if (floating) {
    menu.addEventListener("toggle", () => {
      stopPositioning?.();
      stopPositioning = menu.open
        ? floating.autoUpdate(menuButton, menuPanel, () => position(menuButton, menuPanel, "bottom-end"))
        : undefined;
    });
  }

  const tooltip = document.createElement("span");
  tooltip.className = "soc-tooltip";
  tooltip.id = "soc-nav-tooltip";
  tooltip.role = "tooltip";
  tooltip.hidden = true;
  document.body.append(tooltip);
  let activeTrigger, hoveredTrigger, focusedTrigger, dismissedTrigger, stopTooltip, tooltipTimer;
  let overTooltip = false;
  function hideTooltip() {
    clearTimeout(tooltipTimer);
    stopTooltip?.();
    stopTooltip = undefined;
    activeTrigger?.removeAttribute("aria-describedby");
    activeTrigger = undefined;
    overTooltip = false;
    tooltip.hidden = true;
  }

  function updateTooltip() {
    clearTimeout(tooltipTimer);
    const trigger = hoveredTrigger || (overTooltip ? activeTrigger : focusedTrigger);
    if (mobile.matches || !document.body.classList.contains("soc-collapsed") ||
        !trigger || trigger === dismissedTrigger) {
      hideTooltip();
      return;
    }
    if (trigger === activeTrigger) return;
    hideTooltip();
    activeTrigger = trigger;
    tooltip.textContent = trigger.getAttribute("aria-label");
    tooltip.hidden = false;
    trigger.setAttribute("aria-describedby", tooltip.id);
    const rect = trigger.getBoundingClientRect();
    tooltip.style.left = rect.right + 8 + "px";
    tooltip.style.top = Math.max(8, Math.min(rect.top + (rect.height - tooltip.offsetHeight) / 2,
      window.innerHeight - tooltip.offsetHeight - 8)) + "px";
    tooltip.dataset.placement = "right";
    if (floating) stopTooltip = floating.autoUpdate(trigger, tooltip, () => position(trigger, tooltip, "right"));
  }

  function deferTooltipUpdate() {
    clearTimeout(tooltipTimer);
    tooltipTimer = setTimeout(updateTooltip, 150);
  }

  for (const trigger of sidebar.querySelectorAll(".soc-nav-link, .soc-brand, .soc-collapse")) {
    trigger.addEventListener("pointerenter", event => {
      if (event.pointerType === "touch") return;
      hoveredTrigger = trigger;
      dismissedTrigger = undefined;
      updateTooltip();
    });
    trigger.addEventListener("pointerleave", () => {
      if (hoveredTrigger === trigger) hoveredTrigger = undefined;
      deferTooltipUpdate();
    });
    trigger.addEventListener("focus", () => {
      focusedTrigger = trigger;
      dismissedTrigger = undefined;
      updateTooltip();
    });
    trigger.addEventListener("blur", () => {
      if (focusedTrigger === trigger) focusedTrigger = undefined;
      deferTooltipUpdate();
    });
  }
  tooltip.addEventListener("pointerenter", () => {
    overTooltip = true;
    updateTooltip();
  });
  tooltip.addEventListener("pointerleave", () => {
    overTooltip = false;
    deferTooltipUpdate();
  });
  collapse.addEventListener("click", hideTooltip);
  mobile.addEventListener("change", hideTooltip);

  const commandButton = header.querySelector(".soc-command-trigger");
  const palette = document.createElement("dialog");
  palette.className = "soc-palette";
  palette.setAttribute("aria-labelledby", "soc-command-title");
  palette.innerHTML = `
    <div class="soc-palette-heading"><h2 id="soc-command-title">Go to page</h2><button class="soc-icon-button" type="button" aria-label="Close command palette"><i data-lucide="x"></i></button></div>
    <label for="soc-command-query" class="soc-visually-hidden">Find a page</label>
    <input id="soc-command-query" type="search" placeholder="Find a page…" autocomplete="off">
    <ul class="soc-command-results"></ul>
    <p class="soc-command-empty" hidden>No matching pages</p>`;
  document.body.append(palette);
  const query = palette.querySelector("input");
  const results = palette.querySelector("ul");
  const allowedLinks = Array.from(sidebar.querySelectorAll(".soc-nav-link"));
  let paletteTrigger;
  function renderCommands() {
    const value = query.value.trim().toLowerCase();
    const matches = allowedLinks.filter(link => link.textContent.toLowerCase().includes(value));
    results.replaceChildren(...matches.map(link => {
      const item = document.createElement("li");
      const action = document.createElement("a");
      action.href = link.getAttribute("href");
      action.textContent = link.textContent.trim();
      item.append(action);
      return item;
    }));
    palette.querySelector(".soc-command-empty").hidden = matches.length > 0;
  }
  function openPalette() {
    if (palette.open || document.querySelector(".modal-overlay.active, .confirm-overlay.active")) return;
    paletteTrigger = document.activeElement;
    hideTooltip();
    menu.open = false;
    setNavigation(false);
    query.value = "";
    renderCommands();
    palette.showModal();
    query.focus();
  }
  commandButton.addEventListener("click", openPalette);
  palette.querySelector("button").addEventListener("click", () => palette.close());
  palette.addEventListener("close", () => paletteTrigger?.focus());
  query.addEventListener("input", renderCommands);
  palette.addEventListener("keydown", event => {
    const actions = Array.from(results.querySelectorAll("a"));
    if (event.key === "Enter" && event.target === query && actions.length) {
      actions[0].click();
      event.preventDefault();
    }
    if (!["ArrowDown", "ArrowUp"].includes(event.key)) return;
    const index = actions.indexOf(document.activeElement);
    const next = event.key === "ArrowDown" ? actions[index + 1] : actions[index - 1];
    if (next || index !== -1) (next || query).focus();
    event.preventDefault();
  });
  document.addEventListener("keydown", event => {
    if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "k") {
      event.preventDefault();
      openPalette();
    }
  }, true);
  updateIcons();

  function setNavigation(open, returnFocus = false) {
    const visible = mobile.matches && open;
    document.body.classList.toggle("soc-nav-open", visible);
    toggle.setAttribute("aria-expanded", String(visible));
    sidebar.inert = mobile.matches && !visible;
    main.inert = visible;
    header.inert = visible;
    backdrop.hidden = !visible;
    if (visible) {
      menu.open = false;
      close.focus();
    } else if (returnFocus && mobile.matches) {
      toggle.focus();
    }
  }

  setNavigation(false);
  mobile.addEventListener("change", () => setNavigation(false));
  toggle.addEventListener("click", () => setNavigation(true));
  close.addEventListener("click", () => setNavigation(false, true));
  backdrop.addEventListener("click", () => setNavigation(false, true));
  document.addEventListener("click", event => {
    if (menu.open && !menu.contains(event.target)) menu.open = false;
  });
  document.addEventListener("keydown", event => {
    if (event.key !== "Escape" || !event.target || palette.open) return;
    if (document.body.classList.contains("soc-nav-open")) {
      setNavigation(false, true);
    } else if (menu.open) {
      menu.open = false;
      menu.querySelector("summary").focus();
    } else if (activeTrigger) {
      dismissedTrigger = activeTrigger;
      hideTooltip();
    } else {
      return;
    }
    event.preventDefault();
  }, true);
})();
