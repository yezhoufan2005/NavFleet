# Accessibility

NavFleet aims to provide an accessible monitoring console for operators, administrators and wall-display viewers.

The project applies these practices:

- Keyboard navigation and visible focus indicators are part of the shared shell and UI primitives.
- Dynamic loading, errors and empty results use distinct accessible states.
- Charts provide a data-table alternative so values do not depend on colour alone.
- Semantic severity and handling labels accompany colour and visual status cues.
- Playwright plus axe-core checks serious and critical violations across the supported console routes, themes and viewport sizes.
- The map canvas has a separate contrast check because canvas-drawn graphics are outside the normal DOM contrast audit.

The automated accessibility suite is run with:

```bash
npm run e2e
```

The axe `incomplete` result is a human-review queue rather than an automatic pass or failure. The review procedure is documented in [docs/accessibility-incomplete-review.md](docs/accessibility-incomplete-review.md). Run it on demand with:

```bash
npm run axe:incomplete
```

Accessibility issues should include the affected route, role or interaction, theme and viewport when those details affect reproduction. Fixes should add a focused automated test when the behavior can be tested reliably.
