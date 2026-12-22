// 顾问建议正文的轻量 Markdown 渲染：不依赖外部库，只用 DOM API；
// 所有文本通过 text node 输出，不拼接 HTML（不碰 innerHTML），因此原文里的标签只是字面量。
// 支持：标题（# 起，映射为 h2–h6）、无序/有序列表、引用、代码围栏、分隔线、段落、**粗体**、`行内代码`。

const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const UNORDERED = /^\s{0,3}[-*+]\s+(.*)$/;
const ORDERED = /^\s{0,3}(\d+)[.)]\s+(.*)$/;
const QUOTE = /^\s{0,3}>\s?(.*)$/;
const RULE = /^\s{0,3}([-*_])(\s*\1){2,}\s*$/;
const FENCE = /^\s{0,3}(```|~~~)/;
const INLINE = /\*\*([^*]+)\*\*|`([^`]+)`/g;

/** 把一个段落的行内标记（**粗体**、`行内代码`）拆成节点；其余文本一律按字面量输出。 */
export function appendInline(parent, text) {
  const value = String(text ?? "");
  let last = 0;
  INLINE.lastIndex = 0;
  let match = INLINE.exec(value);
  while (match) {
    if (match.index > last) parent.append(document.createTextNode(value.slice(last, match.index)));
    if (match[1] !== undefined) {
      const strong = document.createElement("strong");
      strong.textContent = match[1];
      parent.append(strong);
    } else {
      const code = document.createElement("code");
      code.textContent = match[2];
      parent.append(code);
    }
    last = match.index + match[0].length;
    match = INLINE.exec(value);
  }
  if (last < value.length) parent.append(document.createTextNode(value.slice(last)));
}

/** 把顾问建议（Markdown 或纯文本）渲染到容器。 */
export function renderMarkdown(container, text) {
  container.replaceChildren();
  const lines = String(text ?? "").replace(/\r\n?/g, "\n").split("\n");
  let i = 0;
  let paragraph = [];
  const flushParagraph = () => {
    if (!paragraph.length) return;
    const p = document.createElement("p");
    paragraph.forEach((line, index) => {
      if (index > 0) p.append(document.createElement("br"));
      appendInline(p, line);
    });
    container.append(p);
    paragraph = [];
  };

  while (i < lines.length) {
    const line = lines[i];

    const fenceMatch = FENCE.exec(line);
    if (fenceMatch) {
      flushParagraph();
      const fence = fenceMatch[1];
      const codeLines = [];
      i += 1;
      while (i < lines.length && !lines[i].trim().startsWith(fence)) {
        codeLines.push(lines[i]);
        i += 1;
      }
      i += 1; // 跳过结束围栏
      const pre = document.createElement("pre");
      const code = document.createElement("code");
      code.textContent = codeLines.join("\n");
      pre.append(code);
      container.append(pre);
      continue;
    }

    const heading = HEADING.exec(line);
    if (heading) {
      flushParagraph();
      // 卡片本身已有一个 h1 标题，Markdown 的 # 从 h2 起算并收一号，便于排版。
      const level = Math.min(6, Math.max(2, heading[1].length + 1));
      const node = document.createElement(`h${level}`);
      appendInline(node, heading[2]);
      container.append(node);
      i += 1;
      continue;
    }

    if (RULE.exec(line)) {
      flushParagraph();
      container.append(document.createElement("hr"));
      i += 1;
      continue;
    }

    let match = UNORDERED.exec(line);
    if (match) {
      flushParagraph();
      const list = document.createElement("ul");
      while (i < lines.length && (match = UNORDERED.exec(lines[i]))) {
        const li = document.createElement("li");
        appendInline(li, match[1]);
        list.append(li);
        i += 1;
      }
      container.append(list);
      continue;
    }

    match = ORDERED.exec(line);
    if (match) {
      flushParagraph();
      const list = document.createElement("ol");
      const startNumber = Number.parseInt(match[1], 10);
      if (Number.isFinite(startNumber) && startNumber > 0) list.start = startNumber;
      while (i < lines.length && (match = ORDERED.exec(lines[i]))) {
        const li = document.createElement("li");
        appendInline(li, match[2]);
        list.append(li);
        i += 1;
      }
      container.append(list);
      continue;
    }

    match = QUOTE.exec(line);
    if (match) {
      flushParagraph();
      const quote = document.createElement("blockquote");
      while (i < lines.length && (match = QUOTE.exec(lines[i]))) {
        const p = document.createElement("p");
        appendInline(p, match[1]);
        quote.append(p);
        i += 1;
      }
      container.append(quote);
      continue;
    }

    if (!line.trim()) {
      flushParagraph();
      i += 1;
      continue;
    }

    paragraph.push(line);
    i += 1;
  }
  flushParagraph();
}
