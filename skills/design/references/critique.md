# Comparing designs

Models judge their own screenshot generously and judge two screenshots side by side well. So every design decision here is a comparison: references against each other, comps against each other, a round against the last one, and everything against the bar.

## Dimensions

Use these for the reference board and for every review. Leave out what the surface does not have.

| Dimension | Look at |
|---|---|
| Concept and brand feel | The three-second impression. Is there one idea you could name, a recurring motif, a real mark? Would the page still belong to this product with the logo removed, or does it look like a template? |
| Color | Base and neutral steps (do the grays lean warm or cool?), how many accents and in what proportion, where gradients go and how far their hue travels, dark mode tuned on its own, semantic colors, contrast |
| Typography | Typefaces and fallbacks (including CJK), how many size and weight steps, contrast between big numbers and small labels, line height and length, tabular numerals |
| Layout and rhythm | Grid and spacing scale, layout changing from section to section, one focal point per screen, light and dark bands, density, and how the phone layout reorders rather than shrinks |
| Shape and surface | Radius steps and nesting, hairline borders, shadow layers and tint, whether depth comes from fills, shadows, or borders, material (flat, glass, clay, paper) |
| Icons, imagery, illustration | Stroke and fill rules, one optical size, photography or illustration or pure graphics, and whether it carries the concept or just decorates |
| Component language | Button levels and states, form controls, cards, lists, and tables, navigation form, how components change color inside colored blocks |
| Motion | Press, hover, entrance, transition, data, and ambient motion; durations and easing; transform and opacity only; reduced-motion fallback; judged from recordings |
| Content and copy | Plain and specific, real names and numbers, honest empty and error text, no slogans |
| Data display | Chart types and colors, labelling, restraint in grids and ticks, tooltips, tabular numbers |
| States and feedback | Hover, focus, disabled, loading, empty, error; what happens after a click; a visible focus ring |
| Atmosphere and background | Gradients, dot grids, noise, edge fades, decoration, and whether they ever outweigh the content |
| Accessibility and performance | A veto, not a strength: contrast, 44px touch targets, reduced motion, the cost of blur and stacked shadows |

## Reference board

One table: a row per dimension, a column per reference, and a last column for what this project takes and why. Each cell holds what you saw as a checkable fact (a radius in px, a duration in ms, a size ratio, a screenshot position), the one thing worth taking, and the one thing not to take. "Feels premium" is not something you can take.

## Reviewer brief

Give this to a reviewer that did not build the work, with screenshots only. Do not give it your opinion of which is best.

```text
You are judging <N> designs for <product>: <intent in one sentence>.
The bar: <products this must stand next to>. The reference board is attached.
Screenshots are labelled A, B, C at desktop and phone width; the labels are random.

1. For each dimension below, rank the designs and say why in one line, pointing at what you see.
   <dimensions that apply>
2. Name the overall winner and why, in two sentences.
3. For each other design, name the one part worth taking into the winner.
4. List the winner's three biggest gaps against the bar, most important first, each as something a designer can act on.
5. List generic patterns you see in any design: gradient overuse, a single-letter logo, empty or slogan copy, stacked identical cards, the default sidebar-plus-KPI-cards look.
6. Say what you could not judge from screenshots (motion, hover, long content).
Do not invent problems to fill a list, and mark taste preferences as preferences.
```

For a refinement round, give the previous round and the current one as A and B in random order, and ask whether the current one is better on each dimension and what the next biggest gap is.

## Rules

- Screenshots only, never source: a reviewer with code grades the code.
- Randomize labels so the reviewer cannot tell which comp is newer or which one you prefer, and leave out direction names and the builders' own notes.
- Same widths, same scroll position, same content for every image in a comparison.
- A reviewer on another model family catches what yours shares. When none is available, compare against the reference screenshots yourself and say the review was not independent.
- The reviewer advises; the lead decides and writes the reason in `DESIGN.md`.
