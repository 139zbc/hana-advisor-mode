// 宿主主题跟随：把当前 Hana 主题样式表写进 <style data-hana-theme-style>，并设 <html data-theme>。
// SDK 只在收到主题变更消息时拉取样式表；页面首次加载时由这里主动拉一次，并订阅后续变更。
// 设置页与成本看板共用（避免两套主题逻辑漂移）。

const THEME_STYLE_ATTR = "data-hana-theme-style";
let appliedThemeKey = "";
/** 主题请求序号：快速切换主题时，慢响应不能覆盖新主题。 */
let themeSeq = 0;

/** 从 hana.theme 快照里取当前主题名与样式表样式地址；auto 主题用 palettes[appearance]。 */
function themeSource(snapshot) {
  const scheme = snapshot?.appearance === "dark" ? "dark" : "light";
  const palette = snapshot?.palettes && snapshot.palettes[scheme];
  const cssUrl =
    typeof snapshot?.cssUrl === "string" && snapshot.cssUrl
      ? snapshot.cssUrl
      : palette && typeof palette.cssUrl === "string"
        ? palette.cssUrl
        : "";
  const theme =
    typeof snapshot?.theme === "string" && snapshot.theme
      ? snapshot.theme
      : palette && typeof palette.theme === "string"
        ? palette.theme
        : "";
  return { theme, cssUrl, appearance: snapshot?.appearance };
}

/**
 * 对齐当前 Hana 主题：给 <html> 设 data-theme（主题 CSS 的选择器是 [data-theme="…"]），
 * 再把主题样式表写进 <style data-hana-theme-style>，页面 CSS 里的 --bg / --text / --accent 等就跟着变。
 * 与宿主 SDK 的 followHostTheme 同一手法，但首次加载也主动拉一次（SDK 只在主题变更消息时拉）。
 */
async function applyHostTheme(snapshot) {
  const source = themeSource(snapshot || {});
  const key = `${source.theme}|${source.cssUrl}|${source.appearance || ""}`;
  if (key === appliedThemeKey) return;
  appliedThemeKey = key;
  const seq = ++themeSeq;
  const root = document.documentElement;
  if (source.theme) root.dataset.theme = source.theme;
  if (source.appearance === "light" || source.appearance === "dark") root.dataset.appearance = source.appearance;
  if (!source.cssUrl) return;
  try {
    const response = await fetch(source.cssUrl, { credentials: "same-origin" });
    if (!response.ok) throw new Error(`theme stylesheet ${response.status}`);
    const css = await response.text();
    if (seq !== themeSeq) return;
    let style = document.head.querySelector(`style[${THEME_STYLE_ATTR}]`);
    if (!style) {
      style = document.createElement("style");
      style.setAttribute(THEME_STYLE_ATTR, "");
      document.head.appendChild(style);
    }
    style.textContent = css;
  } catch (error) {
    if (seq === themeSeq) appliedThemeKey = "";
    console.warn("[hana-advisor-mode] 读取宿主主题样式失败，沿用默认配色", error);
  }
}

/** 首次立即按当前主题上色；之后每次主题变更重新拉。 */
export function followHostTheme(hana) {
  try {
    const start = (snapshot) => {
      void applyHostTheme(snapshot);
    };
    if (typeof hana?.theme?.subscribe === "function") {
      hana.theme.subscribe(start); // subscribe 会立即回送一次当前快照
    } else {
      start(hana?.theme?.getSnapshot?.() || {});
    }
  } catch {
    // 主题读不到就用默认配色。
  }
}
