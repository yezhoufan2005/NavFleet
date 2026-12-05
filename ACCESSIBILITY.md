# Accessibility

NavFleet aims to provide an accessible monitoring console for operators, administrators and wall-display viewers.

The project applies these practices:

- Keyboard navigation and visible focus indicators are part of the shared shell and UI primitives.
- Dynamic loading, errors and empty results use distinct accessible states.
- Historical and live device charts offer data tables with native column headers. The visible header stays above the content scrollbars; header help controls are not duplicated. Live device curves also expose the latest available reading and its timestamp.
- Pie charts do not have a table alternative; severity and handling-duration cards switch only between pie and bar views. Their text legends and values remain available. See [the design system](docs/design-system.md#控制台组件组合) for these deliberate exceptions.
- The ROS canvas does not draw a frame-wide focus outline; individual map controls retain visible keyboard focus.
- Semantic severity and handling labels accompany colour and visual status cues.
- Playwright plus axe-core checks serious and critical violations in light and dark themes. The suite checks all product routes at 1440 px, and checks representative routes at 1024, 1920 and 2560 px. Separate cases cover the open navigation drawer, account menu and an invalid formation form.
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
