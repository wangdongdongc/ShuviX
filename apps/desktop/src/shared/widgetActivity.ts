/**
 * 小组件页面的「活跃度」—— 让没人看着的 widget 不再满帧空转。
 *
 * 背景：主进程带着 `disable-backgrounding-occluded-windows`（内置浏览器的 view 要靠它拿首帧），于是被盖住 /
 * 失焦的窗口 Chromium 也照常合成，`requestAnimationFrame` 一直 60fps。时钟、动画类 widget 常见的
 * `rAF → setState(new Date())` 写法会在后台持续整树重渲染（实测两个时钟 widget 就拖着 GPU 进程 130% CPU、
 * WindowServer 90%）。浏览器自己的后台节流在这里不生效，只能由宿主补上。
 *
 * 做法：承载 widget 的 iframe 所在页（渲染端 WidgetFrame）把「这一页现在有没有人在看」用 postMessage 告诉
 * widget 页面；页面骨架里的脚本（widgetActivityScript）把 `requestAnimationFrame` 包一层，不活跃时降到
 * `WIDGET_INACTIVE_FRAME_MS` 一帧（时钟这类仍会走，只是不再 60fps）。组件代码不用改。
 *
 * 纯字符串 / 常量：主进程（拼进页面骨架）与渲染端（发消息）都引。
 */

/** postMessage 的 `type` */
export const WIDGET_ACTIVITY_MESSAGE = 'shuvix-widget:activity'

/** 不活跃时 rAF 回调的间隔（≈10fps） */
export const WIDGET_INACTIVE_FRAME_MS = 100

export interface WidgetActivityMessage {
  type: typeof WIDGET_ACTIVITY_MESSAGE
  active: boolean
}

export function widgetActivityMessage(active: boolean): WidgetActivityMessage {
  return { type: WIDGET_ACTIVITY_MESSAGE, active }
}

/**
 * 页面骨架里的脚本（放进 `<script>`，要早于组件 bundle：组件加载时拿到的就得是包过的 rAF）。
 * 顶层页面（预览窗口，没有父页面）不装 —— 那边自己是窗口，没有「承载页」可问。
 */
export function widgetActivityScript(): string {
  return `(function () {
  if (window.parent === window) return;
  var MSG = ${JSON.stringify(WIDGET_ACTIVITY_MESSAGE)}, SLOW = ${WIDGET_INACTIVE_FRAME_MS};
  var active = true, nextId = 1, pending = {};
  var realRaf = window.requestAnimationFrame.bind(window);
  var realCaf = window.cancelAnimationFrame.bind(window);
  window.requestAnimationFrame = function (cb) {
    var id = nextId++;
    if (active) {
      pending[id] = { raf: realRaf(function (t) { delete pending[id]; cb(t); }) };
    } else {
      pending[id] = { timer: setTimeout(function () { delete pending[id]; cb(performance.now()); }, SLOW) };
    }
    return id;
  };
  window.cancelAnimationFrame = function (id) {
    var h = pending[id];
    if (!h) return;
    delete pending[id];
    if (h.raf !== undefined) realCaf(h.raf);
    if (h.timer !== undefined) clearTimeout(h.timer);
  };
  window.addEventListener('message', function (e) {
    if (e.source !== window.parent) return;
    var d = e.data;
    if (d && d.type === MSG) active = d.active !== false;
  });
})();`
}
