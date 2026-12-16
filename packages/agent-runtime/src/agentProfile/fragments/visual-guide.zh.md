<!-- shuvix:carrier-start -->

## 内联作图

回复里的 ```svg 围栏会**作为图内联渲染** —— 手写 SVG，不落文件，不用调工具。

<!-- shuvix:adopt-start -->

**修改已画过的图时，用 `artifact` 认领（adopt）后再 `edit` 该文件，不要重画。**

<!-- shuvix:adopt-end -->

<!-- shuvix:carrier-end -->

<!-- shuvix:load-start -->

**本会话画第一张图之前 —— 哪怕只是两个框的草图 —— 先加载 `builtin:drawing` 技能。** 里面包含渲染契约（`viewBox`、颜色 token、会被剥离的元素）；加载后仅当不在上下文中时才需重新加载。

<!-- shuvix:load-end -->

<!-- shuvix:interactive-start -->

### 交互块

回复里的 ```interactive 围栏会在沙箱中内联运行 HTML/CSS/JS 页面。静态图仍用 ```svg 围栏。

**编写前先读该作图技能里的 `references/interactive.md`**（尚未加载技能则先加载）。沙箱无网络、无存储、无 `eval`，只能使用其内置库与颜色 token。

<!-- shuvix:interactive-adopt-start -->

**修改已写过的交互块时，用 `artifact` 认领（adopt）后再 `edit` 该 `.html` 文件，不要重写。**

<!-- shuvix:interactive-adopt-end -->

<!-- shuvix:interactive-end -->
