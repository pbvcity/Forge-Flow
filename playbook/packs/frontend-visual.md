# Pack: frontend and visual work

Read when a change touches what users see. Reading the code does not tell you how it looks.

## First

If the project has its own UI skill or design rules, they come first. A product with several screens and no rules should get them: use the `design` skill.

## See it

- Look at the real render at a desktop width and a phone width. Use the host's browser sub-agent or browser tool (such as Antigravity's built-in `browser` sub-agent) when available.
- With no way to see it, write `not seen rendered` in the report. Do not imply a pass.
- Look at every page you changed, not one sample. Shared styles reach further than the diff suggests.
- Check the production build as well as the dev server. Bundling, strict compilation, and server rendering fail only there.

## Check

- [ ] No horizontal scroll at 360px wide.
- [ ] Empty, loading, error, and very-long-text states all render.
- [ ] Real data shapes work: long names, missing images, zero items.
- [ ] Keyboard reaches every control, and focus is visible.
- [ ] Text contrast is at least 4.5:1, computed from the color values rather than judged from a screenshot. Touch targets are at least 44px where people touch.
- [ ] Motion respects `prefers-reduced-motion`.
- [ ] Images declare dimensions, so the layout does not jump.
- [ ] Unexpected errors land on an error page. A blank page or a soft 200 can be indexed as duplicate content.
- [ ] Test records are excluded from sitemaps and listings.
- [ ] Users never see internal markers, enum names, or raw error strings.
- [ ] The console shows no new errors on the changed pages.

## Judge the look

Judge against the product's own standard: the Intent, Concept, and Bar in DESIGN.md. Without one, use the request and the existing product.

- Report safety and quality separately. Safety is what is broken: overflow, unreadable text, contrast, missing states, focus. Quality is whether it meets the bar. Safe but generic, below what DESIGN.md asks for, is a finding, not a pass.
- For each value DESIGN.md fixes, such as type sizes at each width, colors, spacing, and breakpoints, mark it same or drifted. Drift without a reason is a finding.
- Compare against what you are replacing or what was chosen: before and after, the final comp, or the named reference.
- For game screens, check HUD legibility at play speed, contrast against the moving background, the safe area on the smallest target screen, which state wins when several show at once, and how much the player must read mid-action.
- Do not invent problems to fill a list. If it meets the bar, say so. Mark taste preferences as suggestions, not defects.
- When you are building the design, fix the gaps against the bar before delivering; the `design` skill's refinement rounds say how. When you are reviewing someone else's work, report them, and name the one detail that would lift it most.
- Judge by comparison: put the screens next to the final comp, the bar, or reference screenshots. A lone screenshot looks better to its author than it is.

Capture what you judged: the same screens before and after, light and dark when the product has both, and a short recording when it moves.

## Build

- Use the project's tokens and existing components. Page code holds no raw colors or one-off spacing.
- If a shared component is missing, report it. Do not assemble a lookalike from something else.
- Follow the design system first, then taste. A consistent plain page beats a clever inconsistent one.
- Keep the copy in the user's voice. Short labels, one action per button, errors that say what to do next.
- Quote button and field names exactly in instructions and reports.

## Avoid

- Regex tests on stylesheets, or snapshots of whole pages. They fail on normal changes.
- Motion that blocks input or delays content.
- Mechanical sweeps across pages without looking at each result.
