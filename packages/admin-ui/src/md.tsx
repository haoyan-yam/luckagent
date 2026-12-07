import { marked } from 'marked';

/** 链接/图片地址只放行这些协议；相对路径和 `#锚点` 解析后是当前页的协议，也放行。 */
const SAFE_PROTOCOLS = new Set(['http:', 'https:', 'mailto:']);

/**
 * 去掉渲染结果里危险的链接和图片地址（`javascript:`、`data:`、`vbscript:` 等）。
 * 交给浏览器自己的 HTML/URL 解析来判断协议，实体编码（`javascript&#58;`）、
 * 大小写混写、夹带空白和控制字符这些绕过写法都会被还原后再判断。
 */
function sanitizeUrls(html: string): string {
  const doc = new DOMParser().parseFromString(`<body>${html}</body>`, 'text/html');
  for (const el of Array.from(doc.body.querySelectorAll('[href], [src]'))) {
    for (const attr of ['href', 'src']) {
      const raw = el.getAttribute(attr);
      if (raw === null) continue;
      let ok: boolean;
      try {
        ok = SAFE_PROTOCOLS.has(new URL(raw, window.location.href).protocol);
      } catch {
        ok = false;
      }
      if (!ok) el.setAttribute(attr, '#');
    }
  }
  return doc.body.innerHTML;
}

/**
 * 只读 Markdown 渲染（记忆/SKILL.md 明细用）。
 * 这些内容可能由 bot 根据群消息写入，也可能来自 peer 发布的技能，所以按不可信
 * 内容处理：先转义类标签的 `<` 防原生 HTML 注入（代码块里的 <xxx> 会显示为
 * 字面量，可接受），渲染后再清掉危险协议的链接。
 */
export function renderMarkdown(md: string): { __html: string } {
  const escaped = md.replace(/<(?=[a-zA-Z/!])/g, '&lt;');
  return { __html: sanitizeUrls(marked.parse(escaped, { async: false, breaks: true }) as string) };
}

/**
 * onLinkClick：拦截正文里的链接点击（如记忆之间的互相引用）；返回 true 表示已处理、
 * 不再走浏览器默认跳转。
 */
export function MarkdownView({ text, onLinkClick }: { text: string; onLinkClick?: (href: string) => boolean }) {
  return (
    <div
      className="md-view"
      style={{ lineHeight: 1.7, wordBreak: 'break-word' }}
      dangerouslySetInnerHTML={renderMarkdown(text)}
      onClick={(e) => {
        if (!onLinkClick) return;
        const a = (e.target as HTMLElement).closest('a');
        const href = a?.getAttribute('href');
        if (href && onLinkClick(href)) e.preventDefault();
      }}
    />
  );
}
