/**
 * Accessibility Tree Generator
 * 注入到所有页面的 content script，生成页面结构化表示。
 * 每个元素分配一个 ref_id，供 Agent 引用和操作。
 */
(function () {
  // 全局状态：元素 ↔ ref_id 双向映射
  if (!window.__piElementMap) window.__piElementMap = {};
  if (!window.__piElementReverseMap) window.__piElementReverseMap = new WeakMap();
  if (!window.__piRefCounter) window.__piRefCounter = 0;

  /** HTML 标签 → ARIA role 映射 */
  const TAG_ROLE_MAP = {
    a: "link",
    button: "button",
    select: "combobox",
    textarea: "textbox",
    h1: "heading",
    h2: "heading",
    h3: "heading",
    h4: "heading",
    h5: "heading",
    h6: "heading",
    img: "image",
    nav: "navigation",
    main: "main",
    header: "banner",
    footer: "contentinfo",
    section: "region",
    article: "article",
    aside: "complementary",
    form: "form",
    table: "table",
    ul: "list",
    ol: "list",
    li: "listitem",
    label: "label",
  };

  /** input[type] → role 特殊映射 */
  const INPUT_TYPE_ROLE = {
    submit: "button",
    button: "button",
    checkbox: "checkbox",
    radio: "radio",
    file: "button",
  };

  /** 需要脱敏的 autocomplete 值 */
  const SENSITIVE_AUTOCOMPLETE = [
    "current-password",
    "new-password",
    "one-time-code",
    "cc-number",
    "cc-csc",
    "cc-exp",
  ];

  /** 不应该遍历的标签 */
  const SKIP_TAGS = new Set([
    "script",
    "style",
    "meta",
    "link",
    "title",
    "noscript",
  ]);

  /** 可交互元素标签 */
  const INTERACTIVE_TAGS = new Set([
    "a",
    "button",
    "input",
    "select",
    "textarea",
    "details",
    "summary",
  ]);

  /** 地标元素标签 */
  const LANDMARK_TAGS = new Set([
    "h1",
    "h2",
    "h3",
    "h4",
    "h5",
    "h6",
    "nav",
    "main",
    "header",
    "footer",
    "section",
    "article",
    "aside",
  ]);

  // 可编辑性靠行为信号识别，而非标签白名单（需求 4.5）：
  // isContentEditable 由浏览器沿祖先链计算，覆盖飞书/语雀/Notion 等自研 contenteditable 正文；
  // role=textbox/searchbox、aria-multiline 覆盖用 ARIA 声明的自定义编辑器。
  function isBehaviorEditable(el) {
    if (!el || el.nodeType !== 1) return false;
    if (
      el.disabled ||
      el.readOnly ||
      el.getAttribute?.("aria-disabled") === "true" ||
      el.getAttribute?.("aria-readonly") === "true"
    ) return false;
    if (el.getAttribute?.("contenteditable") === "false") return false;
    const tag = el.tagName?.toLowerCase?.() || "";
    if (tag === "textarea") return true;
    if (tag === "input") {
      const type = (el.getAttribute("type") || "text").toLowerCase();
      return !["hidden", "button", "submit", "reset", "checkbox", "radio", "file", "image", "range", "color"].includes(type);
    }
    const role = el.getAttribute?.("role");
    if (role === "textbox" || role === "searchbox") return true;
    if (el.getAttribute?.("aria-multiline") === "true") return true;
    if (el.isContentEditable) return true;
    return false;
  }

  function getRole(el) {
    // 主措施（需求 6.1）：规范级 ARIA 角色优先，覆盖 slider/spinbutton 等手搓映射盲区、穿透 input[type]。
    // 引擎缺失（bundle 未加载）或仅得 generic 时，回退到显式 role / 行为信号 / TAG_ROLE_MAP。
    const spec = globalThis.__bladeAria?.role?.(el);
    if (spec && spec !== "generic") return spec;

    const explicit = el.getAttribute("role");
    if (explicit) return explicit;

    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const type = el.getAttribute("type") || "text";
      return INPUT_TYPE_ROLE[type] || "textbox";
    }
    // 自研 contenteditable 正文无标准标签/角色，用行为信号暴露为可输入目标
    if (isBehaviorEditable(el)) return "textbox";
    return spec || TAG_ROLE_MAP[tag] || "generic";
  }

  // 无可访问名的 canvas / 大面积纯视觉区：无 AX 语义，作为占位节点入快照并标 needs_visual，
  // 提示智能体改走视觉引擎（截图 + 坐标），不得静默漏掉（需求 6.7 / 9.6）。
  function isNeedsVisualCandidate(el) {
    if (el.tagName?.toLowerCase?.() !== "canvas") return false;
    if (getLabel(el)) return false; // 有 aria-label 的 canvas 走图表 summary
    const rect = el.getBoundingClientRect();
    return rect.width >= 40 && rect.height >= 40;
  }

  function isSensitive(el) {
    const type = (el.getAttribute("type") || "").toLowerCase();
    if (type === "password" || type === "hidden") return true;

    const ac = (el.getAttribute("autocomplete") || "").toLowerCase();
    return SENSITIVE_AUTOCOMPLETE.some((s) => ac.includes(s));
  }

  /** 获取元素的直接文本子节点内容 */
  function directText(el) {
    let text = "";
    for (const child of el.childNodes) {
      if (child.nodeType === Node.TEXT_NODE) text += child.textContent;
    }
    return text.trim();
  }

  /** 获取元素的可读标签文本 */
  function getLabel(el) {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role") || "";

    // select 特殊处理
    if (tag === "select") {
      if (isSensitive(el)) return "[value redacted]";
      const selected =
        el.querySelector("option[selected]") || el.options[el.selectedIndex];
      if (selected?.textContent) return selected.textContent.trim();
    }

    // 主措施（需求 6.1）：规范级可访问名优先，覆盖 aria-labelledby/describedby 等手写 label 逻辑漏掉的来源。
    // 敏感字段（密码等）仍走下方脱敏分支，不用可访问名。
    if (!isSensitive(el)) {
      const specName = globalThis.__bladeAria?.accessibleName?.(el);
      if (specName?.trim()) return specName.trim().substring(0, 200);
    }

    // 依次尝试各种标签来源
    const aria = el.getAttribute("aria-label");
    if (aria?.trim()) return aria.trim();

    const placeholder = el.getAttribute("placeholder");
    if (placeholder?.trim()) return placeholder.trim();

    const title = el.getAttribute("title");
    if (title?.trim()) return title.trim();

    const alt = el.getAttribute("alt");
    if (alt?.trim()) return alt.trim();

    // 通过 label[for] 关联
    if (el.id) {
      const lbl = document.querySelector(`label[for="${el.id}"]`);
      if (lbl) {
        const lt = directText(lbl);
        if (lt) return lt;
      }
    }

    // 包裹 label，例如 <label>姓名 <input /></label>
    const wrappingLabel = el.closest?.("label");
    if (wrappingLabel) {
      const cloned = wrappingLabel.cloneNode(true);
      cloned.querySelectorAll("input,select,textarea,button").forEach((node) => node.remove());
      const text = cloned.textContent?.trim();
      if (text) return text.replace(/\s+/g, " ");
    }

    // input 特殊处理
    if (tag === "input") {
      const type = el.getAttribute("type") || "";
      if (type === "submit" && el.value?.trim()) return el.value.trim();
      if (isSensitive(el)) return el.value ? "[value redacted]" : "";
      if (el.value && el.value.length < 50 && el.value.trim())
        return el.value.trim();
    }

    if (tag === "textarea" && isSensitive(el))
      return el.value ? "[value redacted]" : "";

    // 按钮、链接的文本。组件库按钮常把文字包在 span 内，直接文本会为空。
    if (["button", "a", "summary"].includes(tag) || ["treeitem", "option", "menuitem", "menuitemcheckbox", "menuitemradio"].includes(role)) {
      const bt = directText(el);
      if (bt) return bt;
      const text = (el.innerText || el.textContent || "").replace(/\s+/g, " ").trim();
      if (text) return text.substring(0, 100);
    }

    // 标题
    if (tag.match(/^h[1-6]$/)) {
      const ht = el.textContent;
      if (ht?.trim()) return ht.trim().substring(0, 100);
    }

    // 通用：有足够长的直接文本
    const dt = directText(el);
    if (dt && dt.length >= 3) {
      return dt.length > 100 ? dt.substring(0, 100) + "..." : dt;
    }

    return "";
  }

  function isVisible(el) {
    if (!el || !(el instanceof Element)) return false;
    const style = window.getComputedStyle(el);
    const rect = el.getBoundingClientRect();
    const hasArea = rect.width > 0 && rect.height > 0;
    const inViewport =
      rect.top < window.innerHeight &&
      rect.bottom > 0 &&
      rect.left < window.innerWidth &&
      rect.right > 0;
    if (
      style.display === "none" ||
      style.visibility === "hidden" ||
      style.opacity === "0" ||
      !hasArea ||
      !inViewport
    ) {
      return false;
    }

    let current = el;
    while (current && current !== document.documentElement) {
      if (
        current.getAttribute?.("aria-hidden") === "true" ||
        current.hasAttribute?.("hidden") ||
        current.hasAttribute?.("inert")
      ) {
        return false;
      }
      current = current.parentElement;
    }

    return true;
  }

  function isHitTestVisible(el) {
    if (!isVisible(el)) return false;
    const rect = el.getBoundingClientRect();
    const points = [
      [rect.left + rect.width / 2, rect.top + rect.height / 2],
      [rect.left + Math.min(rect.width - 1, Math.max(1, rect.width * 0.25)), rect.top + Math.min(rect.height - 1, Math.max(1, rect.height * 0.25))],
      [rect.right - Math.min(rect.width - 1, Math.max(1, rect.width * 0.25)), rect.bottom - Math.min(rect.height - 1, Math.max(1, rect.height * 0.25))],
    ];
    return points.some(([x, y]) => {
      if (x < 0 || y < 0 || x > window.innerWidth || y > window.innerHeight) return false;
      const hit = document.elementFromPoint(x, y);
      return hit && (hit === el || el.contains(hit) || hit.contains(el));
    });
  }

  function isInteractive(el) {
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role");
    return (
      INTERACTIVE_TAGS.has(tag) ||
      el.getAttribute("onclick") !== null ||
      el.getAttribute("tabindex") !== null ||
      [
        "button",
        "link",
        "combobox",
        "textbox",
        "searchbox",
        "spinbutton",
        "slider",
        "checkbox",
        "radio",
        "option",
      ].includes(role) ||
      isBehaviorEditable(el)
    );
  }

  function classifyOverlay(el) {
    const role = el.getAttribute?.("role") || "";
    const className = String(el.className || "");
    const tag = el.tagName?.toLowerCase?.() || "";
    if (tag === "dialog" || role === "dialog" || role === "alertdialog" || el.getAttribute?.("aria-modal") === "true" || /(modal|dialog|drawer|ant-modal|el-dialog)/i.test(className)) {
      return "dialog";
    }
    if (role === "listbox" || el.querySelector?.("[role='option']") || /(select-dropdown|select__popper|autocomplete|suggestion)/i.test(className)) {
      return "listbox";
    }
    if (role === "menu" || role === "menubar" || el.querySelector?.("[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio']") || /(dropdown|menu|popover|popup|popper)/i.test(className)) {
      return "menu";
    }
    return "";
  }

  function isVisibleOverlay(el) {
    if (!el || !isVisible(el) || !isHitTestVisible(el)) return false;
    if (el.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble, #blade-bot-robot, #blade-bot-mini-dock, #blade-bot-console-panel, #blade-bot-askuser")) return false;
    const kind = classifyOverlay(el);
    if (!kind) return false;
    const rect = el.getBoundingClientRect();
    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
    const area = rect.width * rect.height;
    if (area > viewportArea * 0.75 && kind !== "dialog") return false;
    if (rect.width < 24 || rect.height < 20) return false;
    if (kind === "dialog") return visibleText(el, 400).length > 0;
    return collectOverlayItems(el, kind).length > 0;
  }

  function overlayContainerFor(node) {
    return node.closest?.(
      "[role='menu'],[role='menubar'],[role='listbox'],[role='dialog'],[role='alertdialog'],[aria-modal='true'],dialog,.ant-dropdown,.ant-select-dropdown,.ant-modal,.ant-modal-wrap,.ant-popover,.el-select__popper,.el-dialog,.el-overlay,.el-popper,[data-radix-popper-content-wrapper],[data-radix-select-content],.radix-popover-content"
    ) || node.parentElement || node;
  }

  function collectVisibleOverlays() {
    const selector = [
      "dialog",
      "[role='dialog']",
      "[role='alertdialog']",
      "[aria-modal='true']",
      "[role='menu']",
      "[role='menubar']",
      "[role='menuitem']",
      "[role='menuitemcheckbox']",
      "[role='menuitemradio']",
      "[role='listbox']",
      "[role='option']",
      ".ant-modal",
      ".ant-modal-wrap",
      ".ant-dropdown",
      ".ant-select-dropdown",
      ".ant-popover",
      ".el-dialog",
      ".el-overlay",
      ".el-select__popper",
      ".el-popper",
      "[data-radix-popper-content-wrapper]",
      "[data-radix-select-content]",
      ".radix-popover-content",
    ].join(",");
    const seen = new Set();
    return Array.from(document.querySelectorAll(selector))
      .map(overlayContainerFor)
      .filter((node) => {
        if (!node || seen.has(node)) return false;
        seen.add(node);
        return isVisibleOverlay(node);
      })
      .sort((a, b) => {
        const az = Number.parseInt(getComputedStyle(a).zIndex || "0", 10) || 0;
        const bz = Number.parseInt(getComputedStyle(b).zIndex || "0", 10) || 0;
        return bz - az;
      })
      .slice(0, 8);
  }

  function nearestClickableOverlayItem(node, container) {
    const clickable = node.closest?.("button,a,[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='option'],[role='button'],[tabindex]");
    if (clickable && container.contains(clickable)) return clickable;
    return node;
  }

  function collectOverlayItems(container, kind) {
    const selector = kind === "dialog"
      ? "button,a,input,select,textarea,[role='button'],[role='menuitem'],[role='option']"
      : "button,a,[role='menuitem'],[role='menuitemcheckbox'],[role='menuitemradio'],[role='option'],[role='button'],li,[tabindex]";
    const seen = new Set();
    return Array.from(container.querySelectorAll(selector))
      .map((node) => nearestClickableOverlayItem(node, container))
      .filter((node) => {
        if (!node || seen.has(node) || !isVisible(node)) return false;
        seen.add(node);
        if (node.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble, #blade-bot-robot, #blade-bot-mini-dock, #blade-bot-console-panel, #blade-bot-askuser")) return false;
        const label = cleanText(getLabel(node) || directVisibleText(node, 120), 120);
        if (!label) return false;
        if (node === container && kind !== "dialog") return false;
        return true;
      })
      .slice(0, kind === "dialog" ? 12 : 40);
  }

  function cardLabel(node) {
    const explicit = cleanText(getLabel(node) || node.getAttribute?.("aria-label") || node.getAttribute?.("title"), 100);
    if (explicit) return explicit;
    const titleNode = node.querySelector?.(
      "h1,h2,h3,h4,h5,h6,[role='heading'],[class*='title'],[class*='name'],[class*='Title'],[class*='Name']"
    );
    const title = cleanText(titleNode?.innerText || titleNode?.textContent, 100);
    if (title) return title;
    const rawLines = String(node.innerText || node.textContent || "")
      .split(/\n+/)
      .map((line) => cleanText(line, 100))
      .filter(Boolean);
    return rawLines.find((line) => line.length >= 2) || "";
  }

  function isLikelyDialogCard(node, container, actionNodes) {
    if (!node || node === container || actionNodes.has(node) || !isVisible(node) || !isHitTestVisible(node)) return false;
    if (node.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble, #blade-bot-robot, #blade-bot-mini-dock, #blade-bot-console-panel, #blade-bot-askuser")) return false;
    if (node.closest?.("button,a,input,select,textarea,[role='button'],[role='menuitem'],[role='option']")) return false;
    const rect = node.getBoundingClientRect();
    const containerRect = container.getBoundingClientRect();
    const viewportArea = Math.max(1, window.innerWidth * window.innerHeight);
    const area = rect.width * rect.height;
    if (rect.width < 96 || rect.height < 56) return false;
    if (area < 6000 || area > viewportArea * 0.18) return false;
    if (rect.width > containerRect.width * 0.6 || rect.height > containerRect.height * 0.55) return false;
    const label = cardLabel(node);
    if (!label || label.length > 80) return false;
    const className = String(node.className || "");
    const role = node.getAttribute?.("role") || "";
    const style = getComputedStyle(node);
    const hasCardSignal =
      role === "listitem" ||
      role === "article" ||
      style.cursor === "pointer" ||
      /(card|template|tpl|gallery|recommend|blank|cover|item|grid|tile)/i.test(className) ||
      Boolean(node.querySelector?.("img,svg,canvas,[class*='cover'],[class*='icon'],[class*='Icon']"));
    if (!hasCardSignal) return false;
    return true;
  }

  function collectDialogCards(container, actionItems) {
    const actionNodes = new Set(actionItems || []);
    const seen = new Set();
    const selector = [
      "article",
      "section",
      "li",
      "[role='listitem']",
      "[class*='card']",
      "[class*='Card']",
      "[class*='template']",
      "[class*='Template']",
      "[class*='item']",
      "[class*='Item']",
      "[class*='tile']",
      "[class*='Tile']",
      "[class*='cover']",
      "[class*='Cover']",
      "div",
    ].join(",");
    return Array.from(container.querySelectorAll(selector))
      .filter((node) => {
        if (seen.has(node) || !isLikelyDialogCard(node, container, actionNodes)) return false;
        seen.add(node);
        return true;
      })
      .filter((node, _index, nodes) => !nodes.some((other) => other !== node && node.contains(other) && cardLabel(other) === cardLabel(node)))
      .slice(0, 16);
  }

  function renderOverlaySummaries() {
    return collectVisibleOverlays()
      .map((overlay, index) => {
        const kind = classifyOverlay(overlay) || "unknown_overlay";
        const ref = assignRef(overlay);
        const label = cleanText(popupTitle(overlay) || getLabel(overlay) || nearestContext(overlay) || kind, 80);
        const lines = [
          `overlay_summary ${index + 1}: kind="${kind}" [${ref}] label="${escapeAttr(label)}" rect="${rectSummary(overlay)}"`,
        ];
        const items = collectOverlayItems(overlay, kind);
        items.forEach((item, itemIndex) => {
          const itemRef = assignRef(item);
          const itemLabel = cleanText(getLabel(item) || directVisibleText(item, 120), 120);
          const role = getRole(item);
          const prefix = kind === "dialog" ? "action" : kind === "listbox" ? "option" : "item";
          const attrs = [
            `label="${escapeAttr(itemLabel)}"`,
            `role="${escapeAttr(role)}"`,
            `rect="${rectSummary(item)}"`,
          ];
          if (kind === "listbox") {
            attrs.push(`selected="${item.getAttribute("aria-selected") || "false"}"`);
          }
          lines.push(` ${prefix} ${itemIndex + 1}: [${itemRef}] ${attrs.join(" ")}`);
        });
        if (kind === "dialog") {
          collectDialogCards(overlay, items).forEach((card, cardIndex) => {
            const cardRef = assignRef(card);
            const attrs = [
              `label="${escapeAttr(cardLabel(card))}"`,
              'role="card"',
              'recommended_action="click"',
              `rect="${rectSummary(card)}"`,
            ];
            lines.push(` card ${cardIndex + 1}: [${cardRef}] ${attrs.join(" ")}`);
          });
        }
        return lines.join("\n");
      })
      .join("\n");
  }

  // 页面滚动上下文（需求 6.6）：让智能体判断"视口外是否还有内容、是否需要滚动"，
  // 而不是把视口外元素误判为"不存在"。
  function scrollContext() {
    const doc = document.scrollingElement || document.documentElement;
    if (!doc) return {};
    const scrollTop = Math.round(doc.scrollTop || 0);
    const scrollHeight = Math.round(doc.scrollHeight || 0);
    const viewportHeight = window.innerHeight;
    return {
      scroll_top: scrollTop,
      scroll_height: scrollHeight,
      has_content_above: scrollTop > 4,
      has_content_below: scrollTop + viewportHeight < scrollHeight - 4,
    };
  }

  function pageSummary(interactiveCount) {
    const active = document.activeElement;
    const activeRegion = active && active !== document.body
      ? (getLabel(active) || getRole(active) || active.tagName.toLowerCase())
      : "";
    // 标注当前拥有光标/焦点的可编辑区（需求 4.6）：让智能体明确"往哪里输"，
    // 也是 type 聚焦守卫的观察侧对照。
    const focusedEditable = active && active !== document.body && isBehaviorEditable(active)
      ? {
          label: cleanText(getLabel(active) || directVisibleText(active, 60), 60),
          role: getRole(active),
          rect: rectSummary(active),
        }
      : null;
    const conversation = conversationStateSummary();
    const popup = controlPopupSummary();
    const overlays = collectVisibleOverlays();
    return {
      interactive_count: interactiveCount,
      overlay_count: overlays.length,
      active_overlay_kind: overlays.length > 0 ? classifyOverlay(overlays[0]) : "",
      has_dialog: popup.blockingDialogs.length > 0,
      has_control_popup: popup.hasControlPopup,
      active_popup_type: popup.type,
      popup_summary: popup.summary,
      has_iframe: Boolean(document.querySelector("iframe")),
      has_tablist: Boolean(document.querySelector('[role="tablist"]')),
      active_region: activeRegion,
      focused_editable: focusedEditable,
      ...scrollContext(),
      page_busy: conversation.pageBusy,
      input_ready: conversation.inputReady,
      latest_question: conversation.latestQuestion,
      visible_options: conversation.visibleOptions,
    };
  }

  function resultPayload(pageContent, interactiveCount, extra = {}) {
    const popup = controlPopupSummary();
    const hasDialog = popup.blockingDialogs.length > 0;
    return {
      pageContent,
      url: location.href,
      title: document.title || "",
      summary: pageSummary(interactiveCount),
      viewport: { width: window.innerWidth, height: window.innerHeight },
      hint: hasDialog
        ? "页面有业务弹窗，优先操作弹窗内元素。"
        : popup.type === "date_picker"
          ? "检测到日期选择面板；可直接 fill 开始日期/结束日期，或继续操作面板。"
          : popup.hasControlPopup
            ? "检测到控件浮层；优先根据当前控件语义操作，不要当作业务弹窗关闭。"
            : "",
      ...extra,
    };
  }

  function hasVisibleDialog() {
    return controlPopupSummary().blockingDialogs.length > 0;
  }

  function isVisibleBusinessDialog(el) {
    return (
      isPopupLikeElement(el) &&
      !isEffectivelyHiddenPopup(el) &&
      hasVisiblePopupContent(el) &&
      isHitTestVisible(el) &&
      visibleText(el, 400).length > 0 &&
      !isControlPopup(el)
    );
  }

  function isPopupLikeElement(el) {
    if (!el) return false;
    const tag = el.tagName.toLowerCase();
    const role = el.getAttribute("role");
    const className = String(el.className || "");
    return (
      tag === "dialog" ||
      role === "dialog" ||
      role === "listbox" ||
      role === "tooltip" ||
      el.getAttribute("aria-modal") === "true" ||
      /(dialog|modal|drawer|popover|popper|tooltip|dropdown|picker|select-dropdown|ant-select|ant-picker|ant-dropdown|el-select|el-picker|radix-popper|radix-popover)/i.test(className)
    );
  }

  function isHiddenPopupSubtree(el) {
    let current = el;
    while (current && current !== document.body) {
      if (isEffectivelyHiddenPopup(current)) return true;
      current = current.parentElement;
    }
    return false;
  }

  function isEffectivelyHiddenPopup(el) {
    return isPopupLikeElement(el) && (!isVisible(el) || !hasVisiblePopupContent(el) || !isHitTestVisible(el));
  }

  function hasVisiblePopupContent(el) {
    if (!el) return false;
    return Array.from(el.querySelectorAll("button,input,select,textarea,a,[role='button'],[role='option'],[role='gridcell'],[role='cell'],[role='heading'],h1,h2,h3,h4,h5,h6"))
      .some((node) => isVisible(node) && cleanText(node.innerText || node.textContent || getLabel(node), 120));
  }

  function isControlPopup(el) {
    if (!el) return false;
    const className = String(el.className || "");
    if (/(picker|datepicker|date-picker|time-picker|calendar|select-dropdown|cascader|popover|popper|tooltip|dropdown|ant-select|ant-picker|ant-dropdown|el-select|el-picker|radix-popper|radix-popover)/i.test(className)) {
      return true;
    }
    if (el.closest?.(".el-picker-panel,.el-select__popper,.el-popper,.ant-picker-dropdown,.ant-select-dropdown,.ant-dropdown,.ant-popover,.ant-tooltip,.radix-popover-content,[data-radix-popper-content-wrapper],[data-radix-select-content]")) {
      return true;
    }
    const text = (el.innerText || el.textContent || "").toLowerCase();
    return /previous (year|month)|next (year|month)|select the day|select the year|sunday|monday|tuesday|wednesday|thursday|friday|saturday/.test(text);
  }

  function popupType(el) {
    const className = String(el.className || "");
    const text = (el.innerText || el.textContent || "").toLowerCase();
    if (/(picker|datepicker|date-picker|time-picker|calendar)/i.test(className) ||
      /previous (year|month)|next (year|month)|select the day|select the year|sunday|monday|tuesday|wednesday|thursday|friday|saturday/.test(text)) {
      return "date_picker";
    }
    if (/(select|cascader|dropdown|popover|tooltip|popper)/i.test(className)) return "control_popup";
    return "control_popup";
  }

  function controlPopupSummary() {
    const candidates = Array.from(document.querySelectorAll(
      [
        "dialog",
        "[role='dialog']",
        "[aria-modal='true']",
        "[role='listbox']",
        "[role='tooltip']",
        ".ant-modal-root",
        ".ant-modal-wrap",
        ".ant-modal",
        ".ant-picker-dropdown",
        ".ant-select-dropdown",
        ".ant-dropdown",
        ".ant-popover",
        ".ant-tooltip",
        ".el-dialog",
        ".el-overlay",
        ".el-picker-panel",
        ".el-select__popper",
        ".el-popper",
        "[data-radix-popper-content-wrapper]",
        "[data-radix-select-content]",
        ".radix-popover-content",
      ].join(",")
    ));
    const hiddenResidue = candidates.filter((el) => isPopupLikeElement(el) && isEffectivelyHiddenPopup(el));
    const visible = candidates.filter((el) => isPopupLikeElement(el) && !isEffectivelyHiddenPopup(el));
    const controlPopups = visible.filter(isControlPopup);
    const blockingDialogs = visible.filter(isVisibleBusinessDialog);
    const activeControlPopup = controlPopups[0] || null;
    const visibleDialog = blockingDialogs[0] || null;
    const visibleDialogTitle = visibleDialog ? popupTitle(visibleDialog) : "";
    const type = activeControlPopup ? popupType(activeControlPopup) : "";
    return {
      hasControlPopup: controlPopups.length > 0,
      type,
      blockingDialogs,
      controlPopups,
      summary: {
        blocking_dialogs: blockingDialogs.length,
        control_popups: controlPopups.length,
        hidden_residue_count: hiddenResidue.length,
        active_popup_type: type,
        visible_dialog_title: visibleDialogTitle,
        visible_dialog_rect: visibleDialog ? rectSummary(visibleDialog) : "",
      },
    };
  }

  function popupTitle(el) {
    if (!el) return "";
    const labelledBy = el.getAttribute("aria-labelledby");
    if (labelledBy) {
      const text = labelledBy
        .split(/\s+/)
        .map((id) => {
          const node = document.getElementById(id);
          return node && isVisible(node) ? cleanText(node.innerText || node.textContent, 80) : "";
        })
        .filter(Boolean)
        .join(" ");
      if (text) return text;
    }
    const heading = Array.from(el.querySelectorAll("[role='heading'],h1,h2,h3,h4,h5,h6,.ant-modal-title,.el-dialog__title"))
      .find(isVisible);
    return cleanText(heading?.innerText || heading?.textContent || getLabel(el), 80);
  }

  function elementRegion(el) {
    const rect = el.getBoundingClientRect();
    const centerX = rect.left + rect.width / 2;
    const third = window.innerWidth / 3;
    if (centerX < third) return "left";
    if (centerX > third * 2) return "right";
    return "center";
  }

  function rectSummary(el) {
    const rect = el.getBoundingClientRect();
    return `${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}`;
  }

  function nearestContext(el) {
    const parts = [];
    let current = el.parentElement;
    let depth = 0;
    while (current && depth < 6 && parts.length < 2) {
      const labelledBy = current.getAttribute("aria-labelledby");
      if (labelledBy) {
        const label = labelledBy
          .split(/\s+/)
          .map((id) => {
            const labelEl = document.getElementById(id);
            return labelEl && isVisible(labelEl) ? labelEl.textContent?.trim() : "";
          })
          .filter(Boolean)
          .join(" ");
        if (label) parts.push(label);
      }

      const heading = Array.from(current.children || [])
        .find((child) => isVisible(child) && /^(h1|h2|h3|h4)$/i.test(child.tagName));
      const text = heading?.textContent?.trim();
      if (text) parts.push(text);

      const aria = current.getAttribute("aria-label");
      if (aria?.trim()) parts.push(aria.trim());

      current = current.parentElement;
      depth++;
    }

    return [...new Set(parts)]
      .map((text) => text.replace(/\s+/g, " ").substring(0, 60))
      .join(" / ");
  }

  function visibleText(el, maxLength = 240) {
    if (!el || !isVisible(el)) return "";
    return (el.innerText || el.textContent || "")
      .replace(/\s+/g, " ")
      .trim()
      .substring(0, maxLength);
  }

  function cleanText(text, maxLength = 160) {
    return String(text || "")
      .replace(/\s+/g, " ")
      .trim()
      .substring(0, maxLength);
  }

  function directVisibleText(el, maxLength = 160) {
    if (!el || !isVisible(el)) return "";
    return cleanText(el.innerText || el.textContent || "", maxLength);
  }

  function uniqueTexts(values) {
    return [...new Set(values.map((value) => cleanText(value)).filter(Boolean))];
  }

  function tableCellText(cell) {
    const choice = Array.from(cell.querySelectorAll("input[type='checkbox'],input[type='radio']"))
      .find(isVisible);
    if (choice && !directVisibleText(cell, 80)) {
      return choice.checked ? "<checked>" : "<unchecked>";
    }
    const interactive = Array.from(cell.querySelectorAll("button,a,[role='button'],input,select,textarea"))
      .filter(isVisible)
      .map((el) => getLabel(el) || directVisibleText(el, 80))
      .filter(Boolean);
    const text = directVisibleText(cell, 160);
    if (!text && interactive.length > 0) return uniqueTexts(interactive).join("|");
    return text;
  }

  function tableHeadersFrom(container) {
    const selectors = [
      ".ant-table-thead th",
      ".el-table__header-wrapper th",
      "[role='columnheader']",
      "thead th",
    ];
    for (const selector of selectors) {
      const headers = Array.from(container.querySelectorAll(selector))
        .filter(isVisible)
        .map((el, index) => {
          const text = directVisibleText(el, 80);
          if (text) return text;
          if (el.querySelector("input[type='checkbox'],input[type='radio']")) return "选择";
          return `列${index + 1}`;
        });
      if (headers.length > 0) return headers;
    }
    return [];
  }

  function tableRowsFrom(container) {
    const rowSelectors = [
      ".ant-table-tbody tr",
      ".el-table__body-wrapper tbody tr",
      "tbody tr",
      "[role='row']",
    ];
    for (const selector of rowSelectors) {
      const rows = Array.from(container.querySelectorAll(selector)).filter(isVisible);
      const parsed = rows.map((row) => {
        const cells = Array.from(row.querySelectorAll("td,[role='cell'],[role='gridcell']"))
          .filter(isVisible)
          .map(tableCellText)
          .filter((text) => text !== "");
        return cells;
      }).filter((cells) => cells.length > 0);
      if (parsed.length > 0) return parsed;
    }
    return [];
  }

  function tableSummaryLine(container, index) {
    const headers = tableHeadersFrom(container);
    const rows = tableRowsFrom(container).slice(0, 8).map((cells) => {
      if (headers[0] === "选择" && cells.length === headers.length - 1) {
        return ["未选择", ...cells];
      }
      return cells;
    });
    if (headers.length === 0 || rows.length === 0) return "";

    const lines = [`table_summary ${index + 1}:`];
    rows.forEach((cells, rowIndex) => {
      const pairs = cells.map((text, cellIndex) => {
        const header = headers[cellIndex] || `列${cellIndex + 1}`;
        return `${header}=${text}`;
      });
      lines.push(` row ${rowIndex + 1}: ${pairs.join(" | ")}`);
    });
    return lines.join("\n");
  }

  function tableSummaries(maxChars = 6000) {
    const containers = Array.from(document.querySelectorAll(".ant-table, .el-table, table, [role='table'], [role='grid']"))
      .filter(isVisible)
      .filter((el, index, arr) => !arr.some((other, otherIndex) => otherIndex !== index && other.contains(el)));
    const summaries = containers
      .map(tableSummaryLine)
      .filter(Boolean);
    if (summaries.length === 0) return "";
    const text = summaries.join("\n");
    if (text.length <= maxChars) return text;
    return text.slice(0, maxChars) + "\n[table_summary truncated]";
  }

  function hasBusySignal() {
    const hardBusySelectors = [
      '[aria-busy="true"]',
      '[data-loading="true"]',
      '[data-state="loading"]',
      '[role="progressbar"]',
      '.loading',
      '.animate-spin',
      '.spinner',
    ];
    if (hardBusySelectors.some((selector) =>
      Array.from(document.querySelectorAll(selector)).some(isVisible)
    )) return true;

    return Array.from(document.querySelectorAll('[role="status"]'))
      .filter(isVisible)
      .some((el) => /(正在|生成中|思考中|处理中|执行中|加载中|loading|thinking)/i.test(visibleText(el, 120)));
  }

  function isTextInputReady(el) {
    if (!el || !isVisible(el)) return false;
    return isBehaviorEditable(el);
  }

  function textInputReady() {
    return Array.from(
      document.querySelectorAll("textarea,input,[contenteditable],[role='textbox'],[role='searchbox']")
    )
      .filter((el) => !isBladeOverlayElement(el))
      .some(isTextInputReady);
  }

  function isBladeOverlayElement(el) {
    return Boolean(el?.closest?.("#pi-stop-container, #pi-stop-button, #pi-phantom-cursor, #pi-cursor, #pi-agent-intent-bubble, #pi-static-pill, #pi-agent-glow-border, #blade-bot-robot, #blade-bot-mini-dock, #blade-bot-console-panel, #blade-bot-askuser"));
  }

  function visibleOptionLabels() {
    return Array.from(document.querySelectorAll("button,[role='button'],label,[role='radio'],[role='option']"))
      .filter((el) =>
        !isBladeOverlayElement(el) &&
        isVisible(el) &&
        el.getAttribute("aria-disabled") !== "true" &&
        !el.disabled
      )
      .map((el) => getLabel(el) || visibleText(el, 100))
      .map((text) => text.replace(/\s+/g, " ").trim())
      .filter((text) => text && !/^(发送|提交|取消|确定|关闭|\+)$/.test(text))
      .slice(-8);
  }

  function latestQuestionText() {
    const candidates = Array.from(document.querySelectorAll("p,div,section,article,li,h1,h2,h3,h4,label"))
      .filter(isVisible)
      .map((el) => visibleText(el))
      .filter((text) => text.length >= 6 && text.length <= 260)
      .filter((text) => /[?？]|请选择|请告诉|请提供|是否|需要|希望|哪|什么|如何|风格|方式/.test(text));

    const unique = [...new Set(candidates)];
    return unique.slice(-1)[0] || "";
  }

  function conversationStateSummary() {
    const busy = hasBusySignal();
    const options = visibleOptionLabels();
    const question = latestQuestionText();
    return {
      pageBusy: busy,
      inputReady: !busy && (textInputReady() || options.length > 0),
      latestQuestion: busy ? "" : question,
      visibleOptions: busy ? [] : options,
    };
  }

  function isLandmark(el) {
    return (
      LANDMARK_TAGS.has(el.tagName.toLowerCase()) ||
      el.getAttribute("role") !== null
    );
  }

  function shouldInclude(el, opts) {
    const tag = el.tagName.toLowerCase();
    if (isBladeOverlayElement(el)) return false;
    if (SKIP_TAGS.has(tag)) return false;
    if (!opts.debugHidden && !isVisible(el)) return false;
    if (!opts.debugHidden && isHiddenPopupSubtree(el)) return false;

    if (opts.filter !== "all") {
      if (el.getAttribute("aria-hidden") === "true") return false;
      if (!isVisible(el)) return false;
      if (!opts.refId) {
        const rect = el.getBoundingClientRect();
        const inViewport =
          rect.top < window.innerHeight &&
          rect.bottom > 0 &&
          rect.left < window.innerWidth &&
          rect.right > 0;
        if (!inViewport) return false;
      }
    }

    if (opts.filter === "interactive") return isInteractive(el) || isNeedsVisualCandidate(el);

    return (
      isInteractive(el) ||
      isLandmark(el) ||
      getLabel(el).length > 0 ||
      isNeedsVisualCandidate(el) ||
      (getRole(el) !== "generic" && getRole(el) !== "image")
    );
  }

  /** 为元素分配或获取 ref_id */
  function assignRef(el) {
    let ref = window.__piElementReverseMap.get(el);
    if (ref) {
      const existing = window.__piElementMap[ref];
      if (existing && existing.deref() === el) return ref;
    }

    ref = "ref_" + ++window.__piRefCounter;
    window.__piElementMap[ref] = new WeakRef(el);
    window.__piElementReverseMap.set(el, ref);
    return ref;
  }
  window.__assignPiRef = assignRef;

  function semanticPath(el) {
    const parts = [];
    let current = el;
    while (current && current instanceof Element) {
      const role = getRole(current);
      if (role === "treeitem" || current.classList?.contains("el-tree-node") || current.classList?.contains("ant-tree-treenode")) {
        const text = cleanText(getLabel(current) || directVisibleText(current, 80), 80);
        if (text) parts.unshift(text);
      }
      current = current.parentElement;
    }
    return [...new Set(parts)].join(" / ");
  }

  function firstVisibleDescendantRef(el, selector) {
    const node = Array.from(el.querySelectorAll?.(selector) || []).find(isVisible);
    return node ? assignRef(node) : "";
  }

  function escapeAttr(value) {
    return String(value || "").replace(/"/g, '\\"');
  }

  function controlValue(node) {
    if (!node) return "";
    if (node instanceof HTMLInputElement || node instanceof HTMLTextAreaElement || node instanceof HTMLSelectElement) {
      if (node.type === "checkbox" || node.type === "radio") return node.checked ? "true" : "false";
      return node.value || "";
    }
    const input = node.querySelector?.("input,textarea,select");
    if (input) return controlValue(input);
    return cleanText(getLabel(node) || directVisibleText(node, 120), 120);
  }

  function businessStateSummaries() {
    const lines = [];

    const filterSections = Array.from(document.querySelectorAll("section,[role='region'],form"))
      .filter(isVisible)
      .filter((node) => /筛选|过滤|查询/.test(cleanText(getLabel(node) || directVisibleText(node, 220), 220)))
      .slice(0, 4);
    filterSections.forEach((section, index) => {
      const controls = Array.from(section.querySelectorAll("input,textarea,select,[role='combobox'],[role='switch']"))
        .filter(isVisible)
        .slice(0, 20)
        .map((node) => {
          const ref = assignRef(node);
          const label = cleanText(getLabel(node) || node.getAttribute?.("placeholder") || nearestContext(node) || node.getAttribute?.("aria-label") || "", 80);
          if (!label) return "";
          return ` field [${ref}] label="${escapeAttr(label)}" value="${escapeAttr(controlValue(node))}"`;
        })
        .filter(Boolean);
      if (controls.length > 0) {
        lines.push(`filter_summary ${index + 1}:`);
        lines.push(...controls);
      }
    });

    const summaries = Array.from(document.querySelectorAll("[aria-label*='摘要'],.summary"))
      .filter(isVisible)
      .map((node, index) => {
        const text = cleanText(getLabel(node) || directVisibleText(node, 260), 260);
        return text ? `state_summary ${index + 1}: "${escapeAttr(text)}"` : "";
      })
      .filter(Boolean)
      .slice(0, 16);
    lines.push(...summaries);

    const radioGroups = Array.from(document.querySelectorAll("[role='radiogroup'],.el-radio-group,.ant-radio-group"))
      .filter(isVisible)
      .slice(0, 12);
    radioGroups.forEach((group, index) => {
      const ref = assignRef(group);
      const label = cleanText(getLabel(group) || nearestContext(group) || "choice group", 80);
      lines.push(`choice_group_summary ${index + 1}: [${ref}] label="${escapeAttr(label)}"`);
      const options = Array.from(group.querySelectorAll("label,[role='radio'],button,input[type='radio'],.el-radio-button,.ant-radio-button-wrapper"))
        .filter(isVisible)
        .filter((node, nodeIndex, arr) => arr.indexOf(node) === nodeIndex)
        .slice(0, 20);
      options.forEach((option, optionIndex) => {
        const optionRef = assignRef(option);
        const optionLabel = cleanText(getLabel(option) || directVisibleText(option, 80), 80);
        if (!optionLabel) return;
        const checked = option.getAttribute("aria-checked") === "true" ||
          option.querySelector?.("input[type='radio']")?.checked === true ||
          /is-active|checked|selected/i.test(String(option.className || ""));
        lines.push(` option ${optionIndex + 1}: [${optionRef}] label="${escapeAttr(optionLabel)}" selected="${Boolean(checked)}"`);
      });
    });

    const transferRoots = Array.from(document.querySelectorAll(".el-transfer,.ant-transfer"))
      .filter(isVisible)
      .slice(0, 6);
    transferRoots.forEach((root, index) => {
      const ref = assignRef(root);
      lines.push(`transfer_summary ${index + 1}: [${ref}]`);
      const panels = Array.from(root.querySelectorAll(":scope > .el-transfer-panel, :scope > .ant-transfer-list, .el-transfer-panel, .ant-transfer-list"))
        .filter(isVisible)
        .filter((panel, panelIndex, arr) => !arr.some((other, otherIndex) => otherIndex !== panelIndex && other.contains(panel)))
        .slice(0, 2);
      panels.forEach((panel, panelIndex) => {
        const title = cleanText(
          panel.querySelector?.(".el-transfer-panel__header,.ant-transfer-list-header")?.innerText ||
          getLabel(panel) ||
          `panel ${panelIndex + 1}`,
          80
        );
        const items = Array.from(panel.querySelectorAll(".el-transfer-panel__item,.ant-transfer-list-content-item,[role='option'],li"))
          .filter(isVisible)
          .filter((node, nodeIndex, arr) => !arr.some((other, otherIndex) => otherIndex !== nodeIndex && node.contains(other)))
          .map((node) => {
            const text = cleanText(getLabel(node) || directVisibleText(node, 80), 80);
            if (!text || /全选|搜索|^\d+\s*\/\s*\d+$/.test(text)) return "";
            const checkbox = node.querySelector?.("input[type='checkbox']") || (node.matches?.("input[type='checkbox']") ? node : null);
            const attrs = [`label="${escapeAttr(text)}"`, `ref="${assignRef(node)}"`, 'recommended_action="click"'];
            if (checkbox) attrs.push(`checked="${Boolean(checkbox.checked)}"`);
            return `{${attrs.join(" ")}}`;
          })
          .filter(Boolean)
          .slice(0, 30);
        lines.push(` panel ${panelIndex + 1}: title="${escapeAttr(title)}" panel_ref="${assignRef(panel)}" items=${items.join(" ")}`);
      });
      const buttons = Array.from(root.querySelectorAll(".el-transfer__buttons button,.ant-transfer-operation button,button"))
        .filter(isVisible)
        .slice(0, 8)
        .map((button, buttonIndex) => {
          const rect = button.getBoundingClientRect();
          const centerX = rect.left + rect.width / 2;
          let direction = "";
          if (panels.length >= 2) {
            const first = panels[0].getBoundingClientRect();
            const second = panels[1].getBoundingClientRect();
            const betweenPanels = centerX > first.right && centerX < second.left;
            if (betweenPanels) {
              direction = /left|上一|向左|‹|<|←/.test(cleanText(getLabel(button) || directVisibleText(button, 40), 40))
                ? "to_previous_panel"
                : "to_next_panel";
            }
          }
          const label = cleanText(getLabel(button) || button.getAttribute("aria-label") || directVisibleText(button, 40) || `button ${buttonIndex + 1}`, 80);
          const attrs = [
            `ref="${assignRef(button)}"`,
            `label="${escapeAttr(label)}"`,
            `disabled="${Boolean(button.disabled || button.getAttribute("aria-disabled") === "true")}"`,
          ];
          if (direction) attrs.push(`direction="${direction}"`);
          return `{${attrs.join(" ")}}`;
        })
        .filter(Boolean);
      if (buttons.length > 0) {
        lines.push(` buttons=${buttons.join(" ")}`);
      }
    });

    return lines.join("\n");
  }

  function complexControlSummaries() {
    const lines = [];
    const treeRoots = Array.from(document.querySelectorAll("[role='tree'],.el-tree,.ant-tree"))
      .filter(isVisible);
    treeRoots.forEach((tree, treeIndex) => {
      const items = Array.from(tree.querySelectorAll("[role='treeitem'],.el-tree-node,.ant-tree-treenode"))
        .filter(isVisible)
        .slice(0, 40)
        .map((item) => {
          const ref = assignRef(item);
          const label = cleanText(getLabel(item) || directVisibleText(item, 80), 80);
          if (!label) return "";
          const checkboxRef = firstVisibleDescendantRef(item, "input[type='checkbox'],[role='checkbox'],.el-checkbox,.ant-tree-checkbox");
          const expandRef = firstVisibleDescendantRef(item, "[aria-label*='展开'],[aria-label*='收起'],.ant-tree-switcher,.el-tree-node__expand-icon,button");
          const checked = item.getAttribute("aria-checked") ||
            item.querySelector?.("input[type='checkbox']")?.checked?.toString() ||
            (item.className && /checked/i.test(String(item.className)) ? "true" : "false");
          const expanded = item.getAttribute("aria-expanded") ||
            (item.className && /expanded/i.test(String(item.className)) ? "true" : "");
          const attrs = [`label="${label.replace(/"/g, '\\"')}"`, `path="${semanticPath(item).replace(/"/g, '\\"')}"`, `checked="${checked}"`];
          if (expanded) attrs.push(`expanded="${expanded}"`);
          if (checkboxRef) attrs.push(`checkbox_ref="${checkboxRef}"`);
          if (expandRef) attrs.push(`expand_ref="${expandRef}"`);
          if (checkboxRef) attrs.push('recommended_action="click"');
          return ` treeitem [${ref}] ${attrs.join(" ")}`;
        })
        .filter(Boolean);
      if (items.length > 0) {
        lines.push(`tree_summary ${treeIndex + 1}:`);
        lines.push(...items);
      }
    });

    const cascaders = Array.from(document.querySelectorAll(".el-cascader,.ant-cascader,[data-cascader],input[placeholder*='地区'],input[placeholder*='选择']"))
      .filter(isVisible)
      .slice(0, 8);
    cascaders.forEach((node, index) => {
      const ref = assignRef(node);
      const value = cleanText(getLabel(node) || node.value || directVisibleText(node, 100), 100);
      lines.push(`cascader_summary ${index + 1}: [${ref}] value="${value.replace(/"/g, '\\"')}"`);
    });

    const autocompleteInputs = Array.from(document.querySelectorAll(".ant-select-auto-complete,.el-autocomplete,[aria-autocomplete],input[placeholder*='客户'],input[placeholder*='名称'],[role='combobox']"))
      .map((node) => node.matches?.("input,textarea,[contenteditable='true']") ? node : node.querySelector?.("input,textarea,[contenteditable='true']") || node)
      .filter((node, index, arr) => node && arr.indexOf(node) === index)
      .filter((node) => {
        const label = `${getLabel(node)} ${node.getAttribute("placeholder") || ""} ${nearestContext(node) || ""}`;
        return /客户|联想|自动|名称|autocomplete/i.test(label) || node.getAttribute("aria-autocomplete");
      })
      .slice(0, 12)
      .map((node, index) => {
        const ref = assignRef(node);
        const value = cleanText(node.value || getLabel(node) || directVisibleText(node, 100), 100);
        const placeholder = cleanText(node.getAttribute("placeholder") || "", 80);
        const label = cleanText(getLabel(node) || placeholder || nearestContext(node) || "autocomplete", 80);
        const attrs = [`label="${label.replace(/"/g, '\\"')}"`, `visible="${isVisible(node)}"`];
        if (placeholder) attrs.push(`placeholder="${placeholder.replace(/"/g, '\\"')}"`);
        const expanded = node.getAttribute("aria-expanded");
        if (expanded !== null) attrs.push(`expanded="${expanded}"`);
        const controls = node.getAttribute("aria-controls") || node.getAttribute("aria-owns") || "";
        if (controls) attrs.push(`popup_id="${controls.replace(/"/g, '\\"')}"`);
        const active = node.getAttribute("aria-activedescendant") || "";
        if (active) attrs.push(`active_descendant="${active.replace(/"/g, '\\"')}"`);
        attrs.push(`value="${value.replace(/"/g, '\\"')}"`);
        return `autocomplete_summary ${index + 1}: [${ref}] ${attrs.join(" ")}`;
      });
    lines.push(...autocompleteInputs);

    const popperOptions = Array.from(document.querySelectorAll(".el-cascader-panel [role='menuitem'],.el-cascader-node,.ant-cascader-dropdown .ant-cascader-menu-item,.ant-cascader-dropdown .ant-cascader-menu-item-content,.ant-cascader-menus .ant-cascader-menu-item,.ant-cascader-menus .ant-cascader-menu-item-content,.ant-select-dropdown [role='option'],.ant-select-dropdown .ant-select-item-option,.ant-select-dropdown .rc-select-item-option,.el-autocomplete-suggestion li,.el-select-dropdown__item,[role='listbox'] [role='option'],[role='option']"))
      .filter(isVisible)
      .slice(0, 60)
      .map((node, index) => {
        const ref = assignRef(node);
        const text = cleanText(getLabel(node) || directVisibleText(node, 80), 80);
        return text ? ` option ${index + 1}: [${ref}] "${text.replace(/"/g, '\\"')}" recommended_action="click"` : "";
      })
      .filter(Boolean);
    if (popperOptions.length > 0) {
      lines.push("visible_option_summary:");
      lines.push(...popperOptions);
    }

    const sliders = Array.from(document.querySelectorAll("[role='slider'],input[type='range'],.el-slider,.ant-slider,[class*='slider']"))
      .filter(isVisible)
      .slice(0, 12)
      .map((node, index) => {
        const ref = assignRef(node);
        const value = node.getAttribute("aria-valuenow") || node.value || cleanText(getLabel(node) || directVisibleText(node, 80), 80);
        return `slider_summary ${index + 1}: [${ref}] value="${String(value).replace(/"/g, '\\"')}"`;
      });
    lines.push(...sliders);

    const ratingRoots = Array.from(document.querySelectorAll(".ant-rate,.el-rate,[role='radiogroup'][aria-label*='评分'],[aria-label*='评分'] [role='radio'],input[type='range'][id*='rating'],input[type='range'][aria-label*='评分']"))
      .map((node) => node.closest?.(".ant-rate,.el-rate,[role='radiogroup']") || node)
      .filter((node, index, arr) => node && arr.indexOf(node) === index)
      .filter(isVisible)
      .slice(0, 8);
    ratingRoots.forEach((root, index) => {
      const ref = assignRef(root);
      const items = Array.from(root.querySelectorAll(".ant-rate-star,.el-rate__item,[role='radio'],button,input[type='radio']"))
        .filter(isVisible);
      const max = items.length || Number(root.getAttribute("aria-valuemax") || root.max || 5) || 5;
      const valueFromItems = items.findLastIndex?.((item) =>
        /full|selected|checked/i.test(String(item.className || "")) ||
        item.getAttribute("aria-checked") === "true" ||
        item.checked
      );
      const value = root.getAttribute("aria-valuenow") || root.value || (valueFromItems >= 0 ? String(valueFromItems + 1) : cleanText(root.innerText || root.textContent, 40));
      const label = cleanText(getLabel(root) || nearestContext(root) || "客户评分", 80);
      lines.push(`rating_summary ${index + 1}: [${ref}] label="${label.replace(/"/g, '\\"')}" value="${String(value).replace(/"/g, '\\"')}" max="${max}"`);
      items.slice(0, 10).forEach((item, itemIndex) => {
        const itemRef = assignRef(item);
        const selected = /full|selected|checked/i.test(String(item.className || "")) ||
          item.getAttribute("aria-checked") === "true" ||
          item.checked === true;
        lines.push(` rating_item ${itemIndex + 1}: [${itemRef}] value="${itemIndex + 1}" label="${itemIndex + 1} 星" selected="${Boolean(selected)}"`);
      });
    });

    const chartNodes = Array.from(document.querySelectorAll("[aria-label*='图表'],[aria-label*='chart'],svg[role='img'],canvas[aria-label],.chart,[data-chart]"))
      .filter((node, index, arr) => arr.indexOf(node) === index)
      .filter(isVisible)
      .slice(0, 8)
      .map((node, index) => {
        const ref = assignRef(node);
        const label = cleanText(node.getAttribute("aria-label") || getLabel(node) || directVisibleText(node, 180), 180);
        return label ? `chart_summary ${index + 1}: [${ref}] "${label.replace(/"/g, '\\"')}"` : "";
      })
      .filter(Boolean);
    lines.push(...chartNodes);

    const rectAttr = (node, name) => {
      try {
        const rect = node.getBoundingClientRect();
        if (!rect.width || !rect.height) return "";
        return `${name}="${Math.round(rect.left)},${Math.round(rect.top)},${Math.round(rect.width)}x${Math.round(rect.height)}"`;
      } catch {
        return "";
      }
    };
    const pointAttr = (node, name, mode) => {
      try {
        const rect = node.getBoundingClientRect();
        if (!rect.width || !rect.height) return "";
        const x = Math.round(rect.left + rect.width / 2);
        const y = mode === "before"
          ? Math.round(rect.top + Math.max(3, Math.min(10, rect.height * 0.18)))
          : Math.round(rect.bottom - Math.max(3, Math.min(10, rect.height * 0.18)));
        return `${name}="${x},${y}"`;
      } catch {
        return "";
      }
    };
    const findDragHandle = (item) => {
      const selectors = [
        "[data-sortable-handle]",
        "[data-dnd-kit-draggable]",
        "[data-rbd-drag-handle-draggable-id]",
        "[aria-label*='拖']",
        "[aria-label*='drag' i]",
        "[class*='drag' i]",
        "[class*='handle' i]",
        "[draggable='true']",
      ];
      for (const selector of selectors) {
        if (item.matches?.(selector)) return { node: item, kind: "item" };
        const found = item.querySelector?.(selector);
        if (found && isVisible(found)) return { node: found, kind: "explicit" };
      }
      const cursorHandle = Array.from(item.querySelectorAll?.("*") || [])
        .find((node) => {
          if (!isVisible(node)) return false;
          const cursor = getComputedStyle(node).cursor;
          return cursor === "grab" || cursor === "grabbing" || cursor === "move";
        });
      if (cursorHandle) return { node: cursorHandle, kind: "explicit" };
      return { node: item, kind: "item" };
    };

    const sortableContainers = Array.from(document.querySelectorAll("[aria-label*='排序'],[data-sortable],.sortable-list,ol,ul"))
      .filter(isVisible)
      .filter((node) => /排序|顺序|拖拽|审批步骤/.test(cleanText(getLabel(node) || directVisibleText(node, 200), 200)) ||
        node.querySelector?.("[draggable='true'],button"))
      .slice(0, 8);
    sortableContainers.forEach((container, index) => {
      const items = Array.from(container.querySelectorAll(":scope > li,[draggable='true']"))
        .filter(isVisible)
        .slice(0, 30)
        .map((item, itemIndex) => {
          const ref = assignRef(item);
          const clone = item.cloneNode(true);
          clone.querySelectorAll("button,[aria-hidden='true']").forEach((node) => node.remove());
          const label = cleanText(getLabel(item) || clone.textContent || directVisibleText(item, 100), 100);
          if (!label) return "";
          const up = Array.from(item.querySelectorAll("button,[role='button']")).find((node) => /上\s*移|up/i.test(cleanText(getLabel(node) || directVisibleText(node, 40), 40)));
          const down = Array.from(item.querySelectorAll("button,[role='button']")).find((node) => /下\s*移|down/i.test(cleanText(getLabel(node) || directVisibleText(node, 40), 40)));
          const handle = findDragHandle(item);
          const attrs = [
            `index="${itemIndex}"`,
            `label="${label.replace(/"/g, '\\"')}"`,
            `item_ref="${ref}"`,
            `container_ref="${assignRef(container)}"`,
          ];
          const itemRect = rectAttr(item, "rect");
          const handleRect = rectAttr(handle.node, "handle_rect");
          const beforePoint = pointAttr(item, "drop_before_point", "before");
          const afterPoint = pointAttr(item, "drop_after_point", "after");
          if (itemRect) attrs.push(itemRect);
          if (handle?.node) {
            attrs.push(`drag_handle_ref="${assignRef(handle.node)}"`);
            attrs.push(`handle_kind="${handle.kind}"`);
          }
          if (handleRect) attrs.push(handleRect);
          if (beforePoint) attrs.push(beforePoint);
          if (afterPoint) attrs.push(afterPoint);
          if (up) attrs.push(`move_up_ref="${assignRef(up)}"`);
          if (down) attrs.push(`move_down_ref="${assignRef(down)}"`);
          return ` item ${itemIndex + 1}: ${attrs.join(" ")}`;
        })
        .filter(Boolean);
      if (items.length > 0) {
        const ref = assignRef(container);
        lines.push(`sortable_summary ${index + 1}: [${ref}]`);
        lines.push(...items);
      }
    });

    const looksLikeUploadText = (node) => {
      const text = String(node?.innerText || node?.textContent || node?.getAttribute?.("aria-label") || "")
        .replace(/\s+/g, " ")
        .trim();
      return /上传|附件|选择文件|选择附件|upload|file/i.test(text);
    };
    const uploadNodes = [
      ...Array.from(document.querySelectorAll("input[type='file']")),
      ...Array.from(document.querySelectorAll(".el-upload,.ant-upload,[class*='upload']"))
        .filter((node) => isVisible(node) && (node.querySelector?.("input[type='file']") || looksLikeUploadText(node))),
    ];
    const uploads = uploadNodes
      .filter((node, index, arr) => arr.indexOf(node) === index)
      .filter((node) => node.matches?.("input[type='file']") || isVisible(node))
      .slice(0, 12)
      .map((node, index) => {
        const input = node.matches?.("input[type='file']") ? node : node.querySelector?.("input[type='file']");
        const target = input || node;
        const ref = assignRef(target);
        const label = cleanText(getLabel(node) || directVisibleText(node, 80) || "file input", 80);
        return `upload_summary ${index + 1}: [${ref}] label="${label.replace(/"/g, '\\"')}" type="${input ? "file_input" : "upload_trigger"}"`;
      });
    lines.push(...uploads);

    return lines.join("\n");
  }

  /**
   * 主入口：生成 accessibility tree
   * @param filter - "all" | "interactive"
   * @param maxDepth - 最大遍历深度，默认 15
   * @param maxChars - 输出最大字符数
   * @param refId - 聚焦某个子树
   */
  window.__generateAccessibilityTree = function (
    filter,
    maxDepth,
    maxChars,
    refId,
  ) {
    try {
      const lines = [];
      const depth = maxDepth ?? 15;
      const maxElements = 10000;
      let count = 0;
      let interactiveCount = 0;

      const opts = { filter: filter || "all", refId, debugHidden: false };

      function walk(el, level) {
        if (count >= maxElements || level > depth || !el?.tagName) return;
        if (!opts.debugHidden && isHiddenPopupSubtree(el)) return;

        const include = shouldInclude(el, opts) || (opts.refId && level === 0);

        if (include) {
          const role = getRole(el);
          const label = getLabel(el);
          const ref = assignRef(el);
          count++;
          if (isInteractive(el)) interactiveCount++;

          let line = " ".repeat(level) + role;
          if (label) {
            const escaped = label
              .replace(/\s+/g, " ")
              .substring(0, 100)
              .replace(/"/g, '\\"');
            line += ` "${escaped}"`;
          }
          line += ` [${ref}]`;

          // 附加有用属性
          const href = el.getAttribute("href");
          if (href) line += ` href="${href}"`;
          const type = el.getAttribute("type");
          if (type) line += ` type="${type}"`;
          const ph = el.getAttribute("placeholder");
          if (ph) line += ` placeholder="${ph}"`;
          // Accessible names describe the field, not its current value. Preserve manual edits
          // in a fresh read while retaining the existing sensitive-field redaction boundary.
          if (["input", "textarea"].includes(el.tagName.toLowerCase()) &&
              !isSensitive(el) && !["checkbox", "radio", "file"].includes(el.type)) {
            const value = String(el.value || "").replace(/\s+/g, " ");
            line += ` value="${escapeAttr(value.slice(0, 200))}"`;
            if (value.length > 200) line += " value_truncated";
          }
          if (el.tagName.toLowerCase() === "select" && !isSensitive(el)) {
            const selected =
              el.querySelector("option[selected]") || el.options[el.selectedIndex];
            const selectedText = selected?.textContent?.trim() || "";
            if (selectedText) line += ` value="${selectedText.replace(/\s+/g, " ").replace(/"/g, '\\"')}"`;
            if (selected?.value && selected.value !== selectedText) {
              line += ` selected_value="${String(selected.value).replace(/"/g, '\\"')}"`;
            }
            line += ` options="${el.options.length}"`;
          }
          if (el.disabled || el.getAttribute("aria-disabled") === "true")
            line += " disabled";
          const expanded = el.getAttribute("aria-expanded");
          if (expanded !== null) line += ` expanded="${expanded}"`;
          const selected = el.getAttribute("aria-selected");
          if (selected !== null) line += ` selected="${selected}"`;
          // 状态入主快照（需求 6.3）：aria-checked 优先，回退原生 checkbox/radio 的 .checked，
          // 不再只在专用 summary 里可读。
          let checked = el.getAttribute("aria-checked");
          if (checked === null) {
            const inputType = (el.getAttribute("type") || "").toLowerCase();
            if (el.tagName.toLowerCase() === "input" && (inputType === "checkbox" || inputType === "radio")) {
              checked = el.checked ? "true" : "false";
            }
          }
          if (checked !== null) line += ` checked="${checked}"`;
          // 原生 readonly / aria-readonly（输入只读状态）
          if (el.readOnly === true || el.getAttribute("aria-readonly") === "true") line += " readonly";
          // 无语义 canvas / 大面积视觉区：标 needs_visual，提示改走视觉引擎（截图 + 坐标，需求 6.7/9.6）
          if (isNeedsVisualCandidate(el)) line += " needs_visual";
          if (isInteractive(el)) {
            line += ` region="${elementRegion(el)}" rect="${rectSummary(el)}"`;
            const context = nearestContext(el);
            if (context) {
              line += ` context="${context.replace(/"/g, '\\"')}"`;
            }
          }

          lines.push(line);

          // select 的 option 子项
          if (el.tagName.toLowerCase() === "select" && !isSensitive(el)) {
            for (const opt of el.options) {
              let optLine = " ".repeat(level + 1) + "option";
              const optText = opt.textContent?.trim() || "";
              if (optText) {
                optLine += ` "${optText
                  .replace(/\s+/g, " ")
                  .substring(0, 100)
                  .replace(/"/g, '\\"')}"`;
              }
              if (opt.selected) optLine += " (selected)";
              if (opt.disabled) optLine += " disabled";
              if (opt.value && opt.value !== optText)
                optLine += ` value="${opt.value}"`;
              lines.push(optLine);
            }
          }
        }

        // 递归子元素（select 已处理则跳过）
        const tag = el.tagName.toLowerCase();
        if (!(tag === "select" && isSensitive(el))) {
          const nextLevel = include ? level + 1 : level;
          // 穿透 open shadow root，使 Web Components 内部控件可见（需求 6.2）。
          // closed shadow 返回 null（走需求 6.9 的 CDP 兜底）；slotted 光 DOM 仍由下方 el.children 覆盖，
          // shadow 内的 <slot> 元素无子节点，不会重复遍历。
          if (el.shadowRoot) {
            for (const child of el.shadowRoot.children) {
              walk(child, nextLevel);
            }
          }
          if (el.children) {
            for (const child of el.children) {
              walk(child, nextLevel);
            }
          }
        }
      }

      // 入口：聚焦 refId 或从 body 开始
      if (refId) {
        const ref = window.__piElementMap[refId];
        const root = ref?.deref();
        if (!root) {
          return resultPayload("", interactiveCount, {
            error: `Element ${refId} not found`,
            code: "element_not_found",
          });
        }
        if (!isVisible(root)) {
          return resultPayload("", interactiveCount, {
            error: `Element ${refId} is no longer visible. The ref may be stale; run read again to get the current page state.`,
            code: "element_not_visible",
            hint: "该区域当前不可见，ref 可能已过期；请重新全量 read 获取最新页面状态。",
          });
        }
        walk(root, 0);
      } else if (document.body) {
        walk(document.body, 0);
      }

      // 清理已失效的引用
      for (const key in window.__piElementMap) {
        if (!window.__piElementMap[key].deref())
          delete window.__piElementMap[key];
      }

      let output = lines.join("\n");
      const summaries = !refId ? [renderOverlaySummaries(), tableSummaries(), businessStateSummaries(), complexControlSummaries()].filter(Boolean).join("\n\n") : "";
      if (summaries) {
        output = `${summaries}\n\n${output}`;
      }
      if (count >= maxElements) {
        output += `\n[truncated at ${maxElements} elements]`;
      }

      if (maxChars && output.length > maxChars) {
        // 截断到最后一个完整行
        const truncated = output.slice(0, maxChars);
        const lastNewline = truncated.lastIndexOf("\n");
        output = (lastNewline > 0 ? truncated.slice(0, lastNewline) : truncated) +
          `\n[truncated: ${output.length} chars total, showing first ${maxChars}. Use filter="interactive" or refId to narrow scope]`;
        return resultPayload(output, interactiveCount, {
          truncated: true,
          hint: '页面内容已截断；可增大 --max-chars、使用 screenshot，或用 filter="interactive" 缩小范围。',
        });
      }

      return resultPayload(output, interactiveCount);
    } catch (e) {
      return resultPayload("", 0, {
        error: "Error: " + (e.message || "Unknown"),
      });
    }
  };
})();
