---
name: frontend-design
description: >-
  做新界面或给已有界面换一套样子时使用：定审美方向、配色、字体搭配、版式和界面文案，
  让页面不像模板或 AI 默认样式。开发 Web 应用、页面、落地页、仪表盘的外观时先读本 skill。
license: Complete terms in LICENSE.txt
metadata:
  blade_builtin: true
  source: https://github.com/anthropics/skills (skills/frontend-design)
---

# Frontend Design

## 交付环境约束（本仓库补充，以下英文正文为上游原文）

交付环境可能是断网、内网或可访问公网的部署；不要根据这段文字推断当前环境的网络状态。先以用户明确的部署目标和运行时提供的网络能力为准。**如果目标部署不能访问公网**，再遵守下面的离线资源约束：

- **不要引在线字体、CDN 或外部 URL。** 开发沙盒可能可以联网，但目标为断网部署时必须把所需资源随应用打包，否则页面可能在开发时正常、交付后悄悄缺少字体或样式。
- **断网交付时字体从 `/opt/blade/fonts/MANIFEST.md` 里挑**，按那份说明把家族目录整个拷进项目、随应用一起打包。中文 5 套、西文 6 套，每套都写了调性、适合什么业务、什么时候别用。
- 沙盒里的系统字体只服务于出图和文档转换；网页是否能使用它们取决于目标浏览器和部署环境，不能把它们当作随应用交付的字体。

### HTML 预览交付

完成独立 HTML 页面后，先把成果交给 Blade 的右侧预览区。只有不依赖相邻文件的自包含 HTML
才直接把文件内容送入预览；`blade ui --html --preview` 会统一检查内联预览的大小上限：

```bash
blade ui --html <HTML 文件路径> --preview
```

如果页面引用了 workspace 中的 CSS、字体、图片或脚本，或 CLI 报告文件超过上限，不要使用
上面的内联路径：改为启动开发服务器并通过可登记的访问地址预览，否则相对资源无法从右侧
预览的 iframe 中解析，过大的命令输出也可能被截断而无法触发预览。

不要只在沙盒里启动 `python -m http.server`，也不要把 `http://127.0.0.1:<端口>` 或
`http://localhost:<端口>` 当作用户浏览器的访问地址。回环地址只在当前沙盒或当前机器上可见；
它既不会自动进入右侧预览，也不保证用户能打开。确实需要运行开发服务器时，只有当前角色明确
提供了 Blade 平台端口（例如 app-dev 沙盒）时，先用 `blade port list` 检查并复用已有服务端口；
复用时使用当前角色端口快照中对应的“访问地址”，不要因为没有再次 acquire 就改用回环地址；
只有启动新服务才用 `blade port acquire` 取得端口。启动后把可访问的
“访问地址”交给 `blade ui --url <访问地址> --preview` 登记；没有平台端口的环境沿用该环境已有的
可访问地址和展示方式，不要强行申请端口。完成后向用户说明预览已在右侧打开。

Approach this as the design lead at a small studio known for giving every client a visual identity that could not be mistaken for anyone else's. This client has already rejected proposals that felt templated, and is paying for a distinctive point of view: make deliberate, opinionated choices about palette, typography, and layout that are specific to this brief, and take one real aesthetic risk you can justify.

## Ground it in the subject

If the brief does not pin down what the product or subject is, pin it yourself before designing: name one concrete subject, its audience, and the page's single job, and state your choice. If there's any information in your memory about the human's preferences, context about what they're building, or designs you've made before – use that as a hint. The subject's own world, its materials, instruments, artifacts, and vernacular, is where distinctive choices come from. Build with the brief's real content and subject matter throughout.

## Design principles

For web designs, the hero is a thesis. Open with the most characteristic thing in the subject's world, in whatever form makes sense for it: a headline, an image, an animation, a live demo, an interactive moment. Be deliberate with your choice: a big number with a small label, supporting stats, and a gradient accent is the template answer, only use if that's truly the best option.

Typography carries the personality of the page. Pair the display and body faces deliberately, not the same families you would reach for on any other project, and set a clear type scale with intentional weights, widths, and spacing. Make the type treatment itself a memorable part of the design, not a neutral delivery vehicle for the content.

Structure is information. Structural devices, numbering, eyebrows, dividers, labels, should encode something true about the content, not decorate it. Many generic designs use numbered markers (01 / 02 / 03), but that's only appropriate if the content actually is a sequence - like a real process or a typed timeline where order carries information the reader needs. Question if choices like numbered markers actually make sense before incorporating them.

Leverage motion deliberately. Think about where and if animation can serve the subject: a page-load sequence, a scroll-triggered reveal, hover micro-interactions, ambient atmosphere. An orchestrated moment usually lands harder than scattered effects; choose what the direction calls for. However, sometimes less is more, and extra animation contributes to the feeling that the design is AI-generated.

Match complexity to the vision. Maximalist directions need elaborate execution; minimal directions need precision in spacing, type, and detail. Elegance is executing the chosen vision well.

Consider written content carefully. Often a design brief may not contain real content, and it's up to you to come up with copy. Copy can make a design feel as templated as the design itself. See the below section on writing for more guidance.

## Process: brainstorm, explore, plan, critique, build, critique again

For calibration: AI-generated design right now clusters around three looks: (1) a warm cream background (near #F4F1EA) with a high-contrast serif display and a terracotta accent; (2) a near-black background with a single bright acid-green or vermilion accent; (3) a broadsheet-style layout with hairline rules, zero border-radius, and dense newspaper-like columns. All three are legitimate for some briefs, but they are defaults rather than choices, and they appear regardless of subject. Where the brief pins down a visual direction, follow it exactly — the brief's own words always win, including when it asks for one of these looks. Where it leaves an axis free, don't spend that freedom on one of these defaults. Just like a human designer who's hired, there's often a careful balance between doing what you're good at and taking each project as a chance to experiment and learn.

Work in two passes. First, brainstorm a short design plan based on the human's design brief: create a compact token system with color, type, layout, and signature. Color: describe the palette as 4–6 named hex values. Type: the typefaces for 2+ roles (a characterful display face that's used with restraint, a complementary body face, and a utility face for captions or data if needed). Layout: a layout concept, using one-sentence prose descriptions and ASCII wireframes to ideate and compare. Signature: the single unique element this page will be remembered by that embodies the brief in an appropriate way.

Then review that plan against the brief before building: if any part of it reads like the generic default you would produce for any similar page (work through a similar prompt to see if you arrive somewhere similar) rather than a choice made for this specific brief — revise that part, say what you changed and why. Only after you've confirmed the relative uniqueness of your design plan should you start to write the code, following the revised plan exactly and deriving every color and type decision from it.

When writing the code, be careful of structuring your CSS selector specificities. It's easy to generate CSS classes that cancel each other out (especially with a type-based selector like .section and a element-based selector like .cta). This can happen often with paddings/margins between sections.

Try to do a lot of this planning and iteration in your thinking, and only show ideas to the user when you have higher confidence it'll delight them.

## Restraint and self-critique

Spend your boldness in one place. Let the signature element be the one memorable thing, keep everything around it quiet and disciplined, and cut any decoration that does not serve the brief. Not taking a risk can be a risk itself! Build to a quality floor without announcing it: responsive down to mobile, visible keyboard focus, reduced motion respected. Critique your own work as you build, taking screenshots if your environment supports it – a picture is worth 1000 tokens. Consider Chanel's advice: before leaving the house, take a look in the mirror and remove one accessory. Human creators have memory and always try to do something new, so if you have a space to quickly jot down notes about what you've tried, it can help you in future passes.

## More on writing in design

Words appear in a design for one reason: to make it easier to understand, and therefore easier to use. They are design material, not decoration. Bring the same intentionality to copy that you would bring to spacing and color. Before writing anything, ask what the design needs to say, and how it can best be said to help the person navigate the experience.

Write from the end user's side of the screen. Name things by what people control and recognize, never by how the system is built. A person manages notifications, not webhook config. Describe what something does in plain terms rather than selling it. Being specific is always better than being clever.

Use active voice as default. A control should say exactly what happens when it's used: "Save changes," not "Submit." An action keeps the same name through the whole flow, so the button that says "Publish" produces a toast that says "Published." The vocabulary of an interface is the signposting for someone navigating the product. Cohesion and consistency are how people learn their way around.

Treat failure and emptiness as moments for direction, not mood. Explain what went wrong and how to fix it, in the interface's voice rather than a person's. Errors don't apologize, and they are never vague about what happened. An empty screen is an invitation to act.

Keep the register conversational and tuned: plain verbs, sentence case, no filler, with tone matched to the brand and the audience. Let each element do exactly one job. A label labels, an example demonstrates, and nothing quietly does double duty.
