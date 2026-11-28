---
name: design
description: Designs interfaces by studying real references dimension by dimension, building several complete rendered comps, choosing by side-by-side comparison with a fresh reviewer, refining the winner in rounds, and only then recording the project's design system and a project skill that keeps later work consistent. Use when the user asks for UI, visual, brand, motion, or game-feel work, when a product with several screens has no design rules yet, or when how something looks is the point of the change. For a small fix inside an existing system, use that project's own skill.
---

# design

Follow `../../playbook/default.md` (relative to this skill's directory). Read `../../playbook/packs/frontend-visual.md` now: it holds what to check once things render.

Good design is found in pixels and chosen by comparison. Describing a look in words, freezing it into rules early, or grading your own screenshot all produce the safe, generic page any model makes alone. So this skill spends its effort on looking, comparing, and redrawing. Every step leaves something that renders. Rules and tokens record a look that has already proved itself; they do not create one. If process starts to crowd out the screens, cut process: the result must beat what you would have built without this skill.

## 1. Look at what exists

Read the project's tokens, components, and real screens, and look at them rendered. Collect what the user has said about looks before, from memory and the repository, into the brief. An existing design system or brand is a constraint, not one option among others.

| The project | Do |
|---|---|
| Small change inside an existing system | Use the project's own skill and rules. Not this flow. |
| New page or module inside an existing system | Light flow: references for layout and interaction only, two or three comps inside the system's tokens and components, and "consistent with the existing pages" added to the review. Propose new tokens or components with the comp; add them once the user agrees. |
| Has a look but no written rules | Record the real system as the "Existing projects" section of `references/design-system.md` says, then improve page by page with this flow. |
| New, a brand, a restyle, or a system the user finds thin | All steps. A comp may break the old system; the winner then upgrades the system, rather than patching it. For a restyle, show today's screens as the baseline and state the migration cost, but let the look be chosen first. |
| One page or a throwaway | Steps 2 to 7 with two comps; skip step 8. |

## 2. Brief and bar

One page: who it is for, what they should feel, the one thing each screen must get done, devices and platform, what content is real, and the user's known likes and dislikes. Take the answers from the request and the repository where you can.

Then set the bar: name one or two real products the result must stand next to without looking worse. "Better than a template" is not a bar.

## 3. References, by design dimension

Write two to four rough directions first, a sentence each, as hypotheses to guide the search, not decisions. Then open real references, following `references/references.md`: at least six, from the product's own world and at least two from outside its category. Look at the rendered page at desktop and phone widths: the first screen, a dense screen, and an interaction state when there is one. Never describe a page you have not opened, and never invent a link or a source.

Then study them per design dimension, not per site, using the dimensions in `references/critique.md`. For each dimension, write what the best references do as facts you can check (a radius, a timing, a size ratio, a screenshot position), what is worth taking, and what not to take. Take tendencies and values, never assets or copy. Keep the screenshots: this board feeds the comps and is what the reviewer judges against.

## 4. Concepts

Turn the board into two or three concepts, each a different combination: "color from A, layout rhythm from B, motion from C". A concept also needs a central idea from the product's world that every section expresses, such as a roast log, a tide chart, or a ship's logbook. A style alone (minimal, warm, dark) is not a concept. Use `references/styles.md` so the concepts differ on at least two structural axes, not only in color.

## 5. Comps

Build each concept as a comp at full fidelity. Every comp covers the same ground so they can be compared: the hero or main working screen, one dense data or form screen, the phone width, and a strip of components in their states, with real copy and data, and light and dark when the product has both. For a marketing page, write the section table first: each section's lead fragment, layout, background, motion, and phone layout, so layout changes from section to section instead of stacking cards.

Hold every comp to these:

- No purple-blue gradients, gradient buttons, or top-to-bottom bulging gradients; no glass on everything; no single-letter logo in a rounded square; no random-gradient avatars; no default sidebar-plus-KPI-cards template; no stack of identical cards; no hook-style headlines.
- Copy is plain and specific: what it is, who it is for, what it does. Put the detail in the demo data, not in slogans.
- Each comp carries a small banner saying it is a direction comp, not the finished design.

A sketch or a hero-only comp loses to a finished one for reasons that have nothing to do with its idea, so never cut comps down to save budget; build two complete comps rather than three partial ones. When you can run sub-agents, build the comps in parallel, one agent per concept with the brief, the board, its concept, and these rules; one model writing all three in a row makes them converge. Different model families add useful spread. Otherwise build them one after another, each from its own concept, without reusing the previous one's markup. Each builder renders its comp at desktop and phone width and looks at every screenshot before handing it over.

## 6. Compare and choose

Comparison, not self-grading. Give a reviewer that did not build the comps only screenshots, never source: same widths, same screens, random labels, with the brief, the board, the bar, and the reviewer brief in `references/critique.md`. It compares dimension by dimension, names the overall winner, the part of each other comp worth taking, the generic patterns it sees, and the winner's biggest gaps against the bar. A sub-agent on another model family, or at least a fresh session on a strong model, is best; without one, compare the screenshots yourself against the reference screenshots and say the review was not independent.

Show the person the comps side by side with the review and your recommendation. People choose far better from pictures than from paragraphs. One concept leads; it may take named strengths from the others. If the person is away, take the reviewer's winner, record it in `DECISIONS.md`, and carry on: the look is confirmed before going live.

Then write `DESIGN.md` from the template below.

## 7. Refine to the final comp

Merge the winner and the named strengths into one comp. From now on it is the single visual truth: build to it, not to a description of it, and when porting into an existing product, replace the old styles instead of recoloring them. Accept every screen by putting it next to the comp.

Each round: fix the biggest gaps the last review named, render the same screens, and have a fresh reviewer compare this round with the previous one and with the bar. Stop when a round no longer improves on the last, or after three rounds. Gaps against the bar are fixed, not filed as suggestions.

A concept never buys character with legibility or completeness. At real size, before any detail work, check the plain things a striking comp tends to lose: every label readable at its actual size, nothing cropped or overlapped (hands of cards, frames, sticky bars), the primary information scannable at a glance and at play speed, every field the task needs present (a status on every incident, a price with its fees), and each chart's form true to its data (counts as bars or steps, never smoothed curves that dip below zero). Key objects stand out from their background: a dark mood is no excuse for a monster, a product, or a chart line that melts into the scene. Check every chart and every dense block one by one at phone width too: a chart that drops its labels or a column there has failed, however good it looks on a desktop. Fix these first; they outrank every refinement of style.

Then finish the details, which is where good pages separate from generic ones:

- Interaction: hover, press, focus, selected, disabled, loading, error, and empty states for every interactive element; menus, drawers, validation, and add and remove that really work.
- Motion: read `references/motion.md`, and `references/atomic-motion.md` for interface details. Name easing and duration from the tables, use one recipe per element class, and keep a product's own motion style when it has one. Judge motion from a recording or frame sequence, never a screenshot; if you cannot, write `motion not seen`.
- Content edges: long names, missing images, zero items, large numbers.
- Copy: short labels, one action per button, errors that say what to do next.
- Responsive and themes: every width without horizontal scroll, light and dark when present.

With no fresh reviewer available, use the step 6 fallback for each round and say so in the report.

Finish with one more fresh review of detail and finish only: alignment, radii, states, generic patterns. The design is done when its findings are fixed. Comps and in-between previews carry their stage banner; the final comp does not, even while the person has yet to confirm it: record that in `DECISIONS.md`, not on the page.

## 8. Record the system

Once the person has confirmed the final comp, and only for a product that will keep growing, extract it: follow `references/design-system.md` for tokens, components, rules, a showcase, and a project skill that loads them for every later UI change. Take every value from the final comp, mapping each comp variable to a token; do not invent a scale it does not use. Write rules as facts already built, each with how to check it. Then move every page already built onto these tokens and components, so page code holds no raw values, and accept each page again next to the final comp. If the person is away, deliver the confirmed-pending pages as they are, list the extraction as the next step in `DECISIONS.md`, and do it once they confirm. A one-off page needs none of this: the final comp is the deliverable.

## 9. Deliver

Follow the frontend pack: real render on every changed page at desktop and phone widths, safety and quality reported separately. Report the comps, why the winner won, what each round changed, and what you did not see.

When the user corrects the look and it reads as a lasting rule, write it into the project's rules in the same change.

## DESIGN.md

One page, next to the plan. Leave out what does not apply.

```markdown
# <surface>

Intent: <who, feeling, the one job>
Bar: <the products this must stand next to, and what would count as not good enough>
Concept: <the central idea; which comp won and why; what it took from the others>
Board: <link to the reference board: per dimension, the source and what was taken>
Final comp: <path; the single visual truth>
Tokens: <color, type, spacing, radius; names from the project where they exist>
Layout: <grid, widths, section rhythm, what collapses on a phone>
States: <empty, loading, error, long text>
Motion: <personality; element class -> recipe>
Icons: <one family, its license>
References: <links opened, the date, and a license note when reusing code, fonts, images, or icons>
Not doing: <what was left out>
```
