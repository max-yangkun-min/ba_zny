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

  function getRole(el) {
    const explicit = el.getAttribute("role");
    if (explicit) return explicit;

    const tag = el.tagName.toLowerCase();
    if (tag === "input") {
      const type = el.getAttribute("type") || "text";
      return INPUT_TYPE_ROLE[type] || "textbox";
    }
    return TAG_ROLE_MAP[tag] || "generic";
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

    // select 特殊处理
    if (tag === "select") {
      if (isSensitive(el)) return "[value redacted]";
      const selected =
        el.querySelector("option[selected]") || el.options[el.selectedIndex];
      if (selected?.textContent) return selected.textContent.trim();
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

    // 按钮、链接的直接文本
    if (["button", "a", "summary"].includes(tag)) {
      const bt = directText(el);
      if (bt) return bt;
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
    const style = window.getComputedStyle(el);
    return (
      style.display !== "none" &&
      style.visibility !== "hidden" &&
      style.opacity !== "0" &&
      el.offsetWidth > 0 &&
      el.offsetHeight > 0
    );
  }

  function isInteractive(el) {
    const tag = el.tagName.toLowerCase();
    return (
      INTERACTIVE_TAGS.has(tag) ||
      el.getAttribute("onclick") !== null ||
      el.getAttribute("tabindex") !== null ||
      el.getAttribute("role") === "button" ||
      el.getAttribute("role") === "link" ||
      el.getAttribute("contenteditable") === "true"
    );
  }

  function isLandmark(el) {
    return (
      LANDMARK_TAGS.has(el.tagName.toLowerCase()) ||
      el.getAttribute("role") !== null
    );
  }

  function shouldInclude(el, opts) {
    const tag = el.tagName.toLowerCase();
    if (SKIP_TAGS.has(tag)) return false;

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

    if (opts.filter === "interactive") return isInteractive(el);

    return (
      isInteractive(el) ||
      isLandmark(el) ||
      getLabel(el).length > 0 ||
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

      const opts = { filter: filter || "all", refId };

      function walk(el, level) {
        if (count >= maxElements || level > depth || !el?.tagName) return;

        const include = shouldInclude(el, opts) || (opts.refId && level === 0);

        if (include) {
          const role = getRole(el);
          const label = getLabel(el);
          const ref = assignRef(el);
          count++;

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
              if (opt.value && opt.value !== optText)
                optLine += ` value="${opt.value}"`;
              lines.push(optLine);
            }
          }
        }

        // 递归子元素（select 已处理则跳过）
        const tag = el.tagName.toLowerCase();
        if (!(tag === "select" && isSensitive(el)) && el.children) {
          const nextLevel = include ? level + 1 : level;
          for (const child of el.children) {
            walk(child, nextLevel);
          }
        }
      }

      // 入口：聚焦 refId 或从 body 开始
      if (refId) {
        const ref = window.__piElementMap[refId];
        if (!ref?.deref()) {
          return {
            error: `Element ${refId} not found`,
            pageContent: "",
            viewport: {
              width: window.innerWidth,
              height: window.innerHeight,
            },
          };
        }
        walk(ref.deref(), 0);
      } else if (document.body) {
        walk(document.body, 0);
      }

      // 清理已失效的引用
      for (const key in window.__piElementMap) {
        if (!window.__piElementMap[key].deref())
          delete window.__piElementMap[key];
      }

      let output = lines.join("\n");
      if (count >= maxElements) {
        output += `\n[truncated at ${maxElements} elements]`;
      }

      if (maxChars && output.length > maxChars) {
        // 截断到最后一个完整行
        const truncated = output.slice(0, maxChars);
        const lastNewline = truncated.lastIndexOf("\n");
        output = (lastNewline > 0 ? truncated.slice(0, lastNewline) : truncated) +
          `\n[truncated: ${output.length} chars total, showing first ${maxChars}. Use filter="interactive" or refId to narrow scope]`;
        return {
          pageContent: output,
          viewport: { width: window.innerWidth, height: window.innerHeight },
        };
      }

      return {
        pageContent: output,
        viewport: { width: window.innerWidth, height: window.innerHeight },
      };
    } catch (e) {
      return {
        error: "Error: " + (e.message || "Unknown"),
        pageContent: "",
        viewport: { width: window.innerWidth, height: window.innerHeight },
      };
    }
  };
})();
