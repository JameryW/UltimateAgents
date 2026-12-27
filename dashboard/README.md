# UltimateAgents Dashboard

The browser UI has two routes: `/` for the product overview and
`#/dashboard` (also `/dashboard`) for live task, worker, event, scheduler,
search, file, metrics, and realtime-decision views. Most views use the Rust
Gateway through gRPC-Web; the Dashboard API provides REST and SSE snapshots as
a fallback.

The old browser OMP terminal (`#/tui`) and its `/ws/tui` PTY bridge have been
removed. Native OMP remains available separately through `run-omp.sh` and the
`packages/uc-orchestrator` extension.

## Brand icon — Ascent Ligature

![UltimateAgents brand icon system: the ascent-ligature mark, its meaning, scale checks, palette and delivery set](../docs/screenshots/brand-icon-system.png)

The browser icon is an original **ascent ligature** (`上升连笔`). One unbroken main stroke draws a U whose right stem climbs into the apex and diagonal of an A; a short crossbar completes the letter. It sits on a deep-teal squircle with a mint→aqua→sky ink gradient and soft mint/violet ambient light, so dark and light themes share one stable, recognizable mark.

- `src/components/ui/brand-mark.tsx` is the single in-app vector source. It is used by the product header (`.home-brand-mark`), operator sign-in (`.uc-login-mark`) and operations header (`.terminal-brand-mark`). Gradient ids are scoped with `useId()`, the mark is decorative (`aria-hidden`) beside the wordmark, and an optional `title` exposes it as a named image. Keep its stroke geometry in sync with `public/favicon.svg`.
- `public/favicon.svg` is the 64×64 master. The delivery set adds `public/favicon.ico` (16/32/48 frames), `favicon-32x32.png`, an opaque full-bleed 180×180 `apple-touch-icon.png`, transparent rounded 192/512 app icons, an opaque `icon-maskable-512.png` whose glyph stays inside the maskable safe circle, and `public/site.webmanifest`. `index.html` declares the SVG, ICO, PNG, Apple Touch and manifest entry points.
- The old boxed monogram borders, translucent fills and font rules were removed from the header/login/terminal CSS; the dark squircle now carries its own colour in both themes. The breathing home halo and login glow remain (with `prefers-reduced-motion` shutdown), while the operations header uses a theme-aware drop shadow. `tests/brandIcon.test.mjs` guards stroke sync, accessible markup, manifest metadata and raster dimensions.

## Runtime flow

```text
Browser overview `/` → gRPC-Web → Gateway :50051
Operations dashboard `#/dashboard`
  ├─ Task / Worker / Event / Scheduler panels → Gateway DashboardService
  ├─ Search / File / Repository panels → Gateway EngineService
  ├─ Realtime decision studio `#/dashboard/realtime` (shortcut R)
  │    ├─ live probes → Dashboard API → Gateway media :50052 + Valen :8088
  │    ├─ typed instruction + screenshot → POST /dashboard/api/realtime/decide
  │    └─ frame-linked computer.commands + gated fallback labels
  └─ REST / SSE fallback → Dashboard API :8080
```

## Product overview and screenshot tour

![UltimateAgents product home with the real screenshot tour](../docs/screenshots/product-overview-tour.png)

![UltimateAgents product home in the light editorial theme](../docs/screenshots/product-overview-light.png)

![English product home in the light editorial theme](../docs/screenshots/product-overview-light-en.png)

![Light theme system map and execution loop](../docs/screenshots/product-overview-light-system-map.png)

![Light theme capability cards with tone-tinted surfaces and multi-hue accents](../docs/screenshots/product-overview-light-capabilities.png)

![Theme-aware product gallery showing light-theme real interface captures inside the dark device frame](../docs/screenshots/product-overview-light-gallery.png)

![Pointer-follow hero aurora and orbiting conic border on the runtime card](../docs/screenshots/product-overview-light-aurora.png)

![Enterprise solutions in the dark theme: access control and knowledge-base management side by side](../docs/screenshots/product-enterprise-dark.png)

![Enterprise solutions in the light theme, English interface](../docs/screenshots/product-enterprise-light-en.png)

![Enterprise solutions on a 390px phone: both pillars stacked with readable guards and controls](../docs/screenshots/product-enterprise-mobile.png)

The `/` product page was refreshed with a tighter editorial rhythm and a
real-screenshot tour directly below the hero and metrics:

- `home-showcase` (**Product tour**) renders every capture from
  `src/lib/productShowcase.ts`: realtime click decision, guarded fallback,
  operator login, login-error feedback, and the command-center overview.
  Assets live under `public/showcase/` as optimized WebP files plus 560px rail
  thumbnails.
- The large stage and the **All screens** rail stay in sync. Every screenshot
  is visible in the rail; arrows and rail selection switch the active screen.
  Clicking the stage opens a lightbox rendered through a body portal so it
  covers the full viewport. `←`/`→` navigate, `Esc` closes, `Tab` is trapped
  inside the dialog, and focus returns to the stage button.
- The product page is fully bilingual: Chinese is the default and the top-bar
  `中文 / EN` switch swaps every section, screenshot tag/caption, runtime and
  replay state, CTA and error/empty state. The choice is stored under
  `uc_product_language` in `localStorage`, survives reloads, and updates
  `document.title` plus `document.documentElement.lang`. Copy lives in
  `src/lib/productPageCopy.ts` (page sections + tour controls),
  `src/lib/productShowcase.ts` / the copy bundle (all five captures in both
  languages), and the language-aware helpers in `src/lib/homeRuntime.ts`.
  Chinese uses a CJK UI font stack; English restores the editorial Georgia
  serif for display headings. Technical identifiers (WebRTC, gRPC-Web,
  TaskService, `computer.label`, etc.) remain in Latin script in both modes.
- **Readability polish**: the shell widens to 1240px and the desktop tour rail
  to 372px so copy can breathe. The type floor was lifted across the page:
  captions and metadata are at least 11–12px, supporting copy 13.5–15px,
  action buttons 14px (46px tall), and the tour title/copy/rail controls use
  larger sizes and spacing. Card minimum heights, the system map, workflow
  strip, replay timeline and CTA were re-proportioned to match; below 1040px
  the hero stacks, and the same readability rules are restated down to
  phone widths.
- All five product-tour screenshots (click decision, guarded fallback,
  operator sign-in, sign-in error and command-center overview) plus their
  thumbnails and documentation PNGs were recaptured from the rebranded
  running interfaces, replacing the pre-rebrand captures.
- At `≤1120px` the rail becomes a horizontally scrollable thumbnail strip; at
  `≤700px` hero, cards, workflow, system map, scenarios, and CTA stack into a
  single column. Motion respects `prefers-reduced-motion`.
- **Finishing polish**: the brand mark now reads `UA` (matching UltimateAgents)
  in the product header and sign-in screen; the `中文 / EN` switch is pinned
  outside the scrollable nav links so it stays visible on tablet and phone;
  section headings use balanced wrapping, leading copy uses pretty wrapping,
  the last 11px labels were nudged up, and the footer gained a localised
  **Back to top** anchor. Sign-in gallery captures were regenerated with the
  new `UA` mark.
- **Dark / light theme, dark by default**: the product header now carries one
  merged icon-only circular toggle beside the language switch. It shows the
  current theme icon (`☾` dark / `☀` light), morphs to the other icon on
  toggle, and has no visible text; localized action labels/tooltips
  (`切换到亮色主题 / 切换到暗色主题`, English `Switch to light theme / Switch to dark theme`)
  preserve clarity for screen readers and hover. It uses the shared `useTheme` hook and
  `uc_dashboard_theme` key, so the choice persists across reloads and carries
  between the product home, sign-in screen and operations dashboard. First
  visits always start dark regardless of OS preference. The light theme is an
  original warm-paper + teal editorial palette in `src/styles/homeTheme.css`:
  pale grid/glow background, light glass topbar, deep-teal primary actions,
  white runtime card, light capability/scenario cards with contrast-safe tone
  hues, a light system map/workflow/replay/CTA and matching footer. The
  screenshot tour deliberately remains a dark device showcase so the real
  captures stay the focal point. On `≤700px` the header becomes two rows —
  brand + language switch + theme toggle on row one, scrollable navigation links on
  row two — with tighter sizing at `≤370px` and a mark-only brand at `≤340px`.
  The brand lockup stays on one line; the compact icon-only theme toggle
  leave enough room for English desktop navigation to keep its normal gap so
  all eight links, the language switch and the merged theme toggle fit at
  1600px without clipping.
- **Color & motion layer (`homeEffects.css`)**: the light palette now spans
  teal, cyan, cobalt, violet, amber and rose instead of a single green accent.
  Display headings and section kickers use an animated teal→blue→violet
  gradient; the hero orb breathes, six section-level blurred color washes
  drift slowly, metrics use four different hues, capability cards get
  tone-tinted surfaces and colored hover lifts, scenario cards carry four
  distinct accent hues, and the realtime pipeline stages lift on hover. The
  primary button has an animated gradient + sheen sweep, the runtime card's
  top light flows, workflow markers breathe in sequence, the active replay run
  glows, and the closing CTA drifts through a multi-hue gradient. System map,
  workflow and replay panels gain scroll-linked entrances where supported.
  Every new animation and hover transform is disabled under
  `prefers-reduced-motion: reduce`; dark mode receives the same richer accents
  at lower luminance.
- **Color depth pass (`homeColor.css`)**: removes the remaining large white /
  pale blocks with a layered teal, periwinkle, apricot, rose and sky aurora on
  the canvas and orb; a tinted glass topbar (mint → ivory → lavender → warm
  peach) and richer `UA` mark; multi-hue runtime card (teal / lavender /
  apricot) in both themes; a four-cell tinted metrics strip; stronger
  tone-aware capability and realtime cards with always-visible colored lift;
  scenario cards with accent top bars, stronger corner washes and colored
  shadows; a tinted system map with per-layer surfaces and tone-tinted tags;
  workflow nodes progressing through teal → blue → violet → amber → rose;
  gradient active replay runs with a colored rail; and a deeper teal /
  violet / apricot closing CTA. Extra warm and lemon blurred washes sit
  beside the existing cool section blobs, and the additional blob motion is
  disabled under reduced motion. Light text accents use darker contrast-safe
  scenario hues.
- **Aurora light & interactive polish (`homeAurora.css`)**: the runtime card
  and closing CTA now carry a 1px animated conic light ring that slowly orbits
  through teal, cyan/blue, violet, amber and back, using a masked 360° ring
  with `@property --home-border-angle` (static gradient fallback without
  registration). Moving a fine pointer over the hero renders a throttled,
  hero-relative teal/violet/apricot aurora spotlight that fades out on
  pointer leave; touch input never activates it. The `UA` mark and the active
  theme button gain slowly breathing colored halos. Under
  `prefers-reduced-motion: reduce` every added animation stops and the
  pointer glow is hidden.
- **Theme-aware screenshot tour**: all five gallery entries now carry paired
  dark and light captures of the same live product surfaces, stored as
  optimized WebP files plus 560px rail thumbnails under `public/showcase/`.
  Switching the product theme swaps the large stage, every rail thumbnail and
  the full-screen lightbox capture together (with the dark browser-chrome
  frame staying as the device showcase). Captures were refreshed from the
  current build: real-time click grounding and guarded fallback both from the
  live local gateway + Valen decision service, operator login and error
  feedback from the current light/dark UI, and the production command center
  with its live connection status and multi-hue ambient theme.
- Supporting CSS lives in `src/styles/productTour.css` and
  `src/styles/homeRedesign.css` (loaded with the product route), plus
  `homeTheme.css` (theme palettes), `homeEffects.css` (multi-hue motion) and
  `homeColor.css` (color depth) and `homeAurora.css` (animated light rings,
  pointer aurora and halos), keeping the shared operations-shell styles
  isolated.

### Enterprise solutions

The overview now carries a ninth top-level destination, **企业方案 / Enterprise**
(`#home-enterprise`), between core capabilities and the execution loop. The
section is a two-pillar governance console built to make enterprise controls
concrete without claiming a live policy lookup:

- **权限管控 · Access control** — three independent walkthroughs: an operator
  with `worker_scale` still waits for one-time human approval on
  `scale_workers`; an `agent:uc-worker` request is denied by the structural
  principal ceiling (`FORBIDDEN_PRINCIPAL_KIND`); and a project-scoped
  `merge_grant` for `project:atlas` cannot authorise `git_push` against
  `project:payments` (`MISSING_PERMISSION`). Built-in controls call out
  principal ceilings, narrowed delegation, one-time approval and deny-by-default
  handling of unknown tools.
- **知识库管理 · Knowledge base** — evidence promotion shows the MergeArbiter's
  merge and push receipts allowing a claim to reach `REPOSITORY`; gate refusal
  shows a missing PASS record leaving the claim at `ATTEMPT` visibility without
  mutating it; version and retract shows revision-bound pages that can be
  superseded, retracted or locked (locked pages refuse automatic rewrites and
  unlock explicitly). Built-in controls name the evidence gate, versioned
  pages, lock/retract and budgeted retrieval.
- **Honest framing** — the console header reads “场景演练 · 基于当前规则的能力示意，
  非实时策略结果” (“Scenario walkthrough · illustrative rules, not a live policy
  result”). It performs no policy RPC. The footnote separates authorization
  from truth (“高相关不等于有权限，有权限也不等于内容为真”), names the opt-in
  `UC_KNOWLEDGE_STAGE` rollout, and states that an empty policy snapshot denies
  by default. A three-step adoption path closes the section: set the baseline,
  pilot in isolation, then scale with evidence.

The walkthroughs are data-driven from `src/lib/productEnterpriseCopy.ts` and
rendered by `src/components/home/EnterpriseSolutions.tsx`; the outer section
anchor stays in `HomePage.tsx`. Each pillar owns its selected scenario and
switches instantly on click, Space or Enter. The switcher is a labelled button
group (`role="group"`, `aria-pressed`, `aria-controls`) whose verdict panel is
a named `role="region"` with `aria-live="polite"` and `aria-atomic="true"`;
`useId()` supplies collision-free panel/title ids and a visible
`focus-visible` ring is defined for both the buttons and the dashboard link.
Because scenario ids are stable and each pillar keeps its state while the
language changes, a selected scenario stays selected when switching 中文 / EN.
All six scenarios render into equal-height desktop pillars, so cycling through
their longer English verdicts does not shift the layout.

`src/styles/homeEnterprise.css` loads after `homeAurora.css` and defines its
own dark and light token sets under `.home-enterprise-section`. The dark console
uses blue→cyan access accents and violet→rose knowledge accents over deep glass
surfaces; the light theme inverts them into an icy white console with deep teal
and plum accents while keeping all verdict tones (`allow`, `hold`, `deny`,
`info`) and guard tones (`pass`, `hold`, `block`, `muted`) above WCAG AA
contrast. Only transitions are added, so the existing reduced-motion shutdown
of ambient blobs and the explicit transition reset cover the section. The
section turns single-column below `1180px` (the phone/tablet pillars use the
full console width instead of crushing titles and guard values), guard grids
drop from four columns to two and chips wrap below `700px`, and the adoption
path stacks its three steps. The eyebrow/badge group wraps rather than
ellipsizing at narrow widths, and phone pillar titles use a 21px measure so
the English names stay intact at 390px.

The nine-link header keeps its compact icon-only switches. Desktop spacing
steps down at `1366px`, `1279px` and `1199px` so every Chinese and English
destination remains visible at 1280–1600px without reducing type below 12px;
the narrow `1121–1161px` English band uses the existing horizontal nav scroll
while keeping **Enterprise** visible. `tests/productEnterprise.test.mjs`
guards the new route wiring, complete bilingual copy, runtime-rule anchors in
`policy.rs` / `gate.py` / `pages.py` / `rollout.py`, accessible switcher
markup, theme tokens, responsive rules and reduced-motion behaviour.

#### Enterprise governance control plane (implemented)

The homepage console's **打开企业治理控制台 / Open governance console** link now
opens the real authenticated management surface at `#/dashboard/enterprise`
(`G` shortcut), rendered full width as a 12th operations view. The marketing
walkthroughs stay explicitly illustrative; this view performs actual durable
changes against `/dashboard/api/enterprise/*`.

![Enterprise access control with real directory users, built-in roles and audit trail](../docs/screenshots/enterprise-console-access-dark.png)

![Enterprise knowledge management in the light theme](../docs/screenshots/enterprise-console-knowledge-light.png)

![Registered per-device directory sessions with current-browser badge and single-device revoke](../docs/screenshots/enterprise-console-sessions-dark.png)

![Version history with bounded line-level revision diff between published v2 and superseded v1](../docs/screenshots/enterprise-console-revision-diff.png)

![Forced onboarding after a generated temporary password: no tabs, focused password form and explicit server-side API gate](../docs/screenshots/enterprise-console-forced-password.png)

- **Access control** (`EnterpriseAccessPanel.tsx`): active/disabled user stats,
  search/status filters, create/edit directory users with per-role project
  scopes, one-time temporary password panel, reset password, revoke sessions,
  built-in/custom role cards, custom-role editor with permission checkboxes
  disabled when the actor lacks that permission, second-click role deletion,
  and newest-first audit table with outcome filtering/pagination. An **Active
  sessions** table lists the durable per-device registry (display name, user id,
  truncated sanitized User-Agent, client IP, issue/expiry, current-browser
  badge); administrators and users can revoke a single other device without
  resetting credentials or logging out siblings (`GET /access/sessions`,
  `DELETE /access/sessions/{id}`). Opening a user/role editor scrolls it into
  view and focuses the first enabled input; Escape closes; reset/created
  one-time-password notices are focused and scrolled into view. The server
  enforces anti-escalation and self-lockout rules; the UI mirrors them.
- **Generated temporary-password onboarding**: creating a user without a
  password or resetting one with a generated value marks
  `must_change_password` on the account with a 72-hour default deadline
  (`UC_TEMPORARY_PASSWORD_TTL_SECONDS`, 5-minute–90-day clamp). The login
  response includes both `must_change_password` and
  `temporary_password_expires_at`; expired credentials and already-issued
  forced sessions are rejected, while admin reset reissues a fresh deadline.
  Logging in from the ordinary `#/dashboard` root sets
  `FORCED_PASSWORD_ROUTE_HASH` (`#/dashboard/enterprise`) from `useAuth` before
  the dashboard mounts. `parseLoginResponse` also exposes the absolute
  `temporaryPasswordExpiresAt`; `storeSession` persists it under
  `uc_temporary_password_expires_at` only for `uce1.…` tokens, and `useAuth`
  sets its expiry timer to the earlier of token and temporary deadline.
  `sessionExpiry` does the same for reloads, so an expired generated credential
  clears the local session even if the signed bearer would still be valid;
  rotation removes the deadline key. The next screen renders a single forced `PASSWORD CHANGE REQUIRED`
  form (auto-focused temporary-password field, no cancel/close, no tabs or data
  requests), shows the temporary deadline and explains that all other governance/task APIs
  return `403 password_change_required`. Successful rotation stores the new
  bearer, calls `notifyAuthSessionUpdated`, clears the flag in state and reveals
  the user's authorized tabs. `App` includes `sessionKey` in its dashboard
  readiness dependencies so this same-session bearer replacement reruns
  `fetchInitial` after the auth reset effect instead of sticking on the loader.
- **Knowledge management** (`EnterpriseKnowledgePanel.tsx`): status counters,
  a published-only retrieval lab, project/status/text filters, entry list,
  Markdown/plain-text editor, submit/approve/reject/withdraw/publish actions,
  archive with reason, restore, delete unpublished draft, historical revision
  picker, read-only preview and a bounded **line-level revision diff** against
  the current working revision (LCS with prefix/suffix trimming, at most 400k
  DP cells / 5k lines, added/removed counts, old/new line numbers, two-line
  context and collapsed unchanged runs, clear fallback for oversized bodies).
  Selecting an entry or historical version brings the detail pane into view;
  entering edit mode focuses the first editable field. The same panel is rendered read-only for a
  viewer: drafts return 404 and unpublished controls are absent. Content is
  always rendered as text in `<pre>`, never as HTML.
- **Directory sessions** carry `uce1.…` tokens and are explicitly REST-only.
  `authStorage` recognises them for expiry, `getGatewayToken()` returns null,
  `useAuth` disables Gateway refresh/capability for them, and `App` leaves both
  gRPC hooks and fetchInitial gRPC calls disabled so the browser makes zero
  Gateway requests. The owner account continues to use signed `ugw1.…`
  capabilities. Managed logout removes only the presented registered session
  through `enterprise_sessions`, leaving sibling devices signed in;
  password/disable/all-session actions still rotate the generation and clear
  every registered session. `/auth/gateway-token` returns
  `gateway_capability_owner_only`.
- **Backend integration** lives in `python/ultimate_agents/enterprise/`
  (`access.py`, `knowledge.py`, `base.py`, `route_policy.py`) and
  `python/ultimate_agents/dashboard/enterprise_api.py`; only a small lazy
  service hook, login/logout branch and HTTP guard middleware were added to
  `app.py`. Login uses PBKDF2-HMAC-SHA256 hashes and generation-bound HMAC
  sessions; authorization uses the 16-permission catalog, project-scoped
  `knowledge.*` grants, service-level anti-escalation and a default-deny route
  map for directory users. All records stay in the existing `RuntimeState`.
  Durable sessions are keyed `<username>:<jti>`; `RuntimeState.delete` adds
  exact namespace/key physical removal with optional expected-version guard,
  used for roles, unpublished drafts (revalidated before a version-guarded
  delete) and per-device sessions instead of tombstones.
- **Knowledge lifecycle** supports independent four-eyes review (authors cannot
  review their own revision; rejections require a note), optimistic revision
  conflicts, published vN staying live while vN+1 is drafted/reviewed, archive
  withdrawing published content from retrieval, restore rewinding the working
  pointer and a new edit allocating `max_version + 1`. Curated published
  revisions for the exact `subtask.project_id` are packed by the worker's
  `_knowledge_context_items` hook within the existing retrieval token budget;
  `UC_ENTERPRISE_KB_CONTEXT=0` opts out.
- **Design, threat boundaries, data model, API table and verification map**:
  [docs/architecture/enterprise-governance.md](../docs/architecture/enterprise-governance.md).
  The Rust `PolicyEngine` and existing `UC_KNOWLEDGE_STAGE` evidence gate are
  untouched authorities; no second database or schema migration is required.

## Operations dashboard polish

`src/styles/dashboardPolish.css` (loaded with `TerminalDashboard`) lifts the
operations shell out of its original 7–10px micro type while preserving the
terminal/command-center aesthetic:

- **Header**: 60px tall, the redesigned UA ascent-ligature icon beside `ULTIMATE AGENTS`, 12.5px
  view tabs with a clear active pill, and tab overflow that scrolls cleanly
  instead of crushing labels on narrower laptops; redundant per-tab metadata
  and the tagline are removed to make room.
- **Command-center overview**: the board grows to a 1320px maximum with a
  wider 300px advisor column, larger cards (17–18px titles, 12px metadata),
  readable dispatch bars and swarm/empty states, a clearer session log, and
  the whole overview fits within the 1600×1000 viewport (706px board in a
  731px viewport).
- **Shared chrome**: panel headings 15px, command rail 11–12.5px labels,
  status pills and notice 11.5–12px, command bar 13.5px, keybar 11px, and a
  consistent redesigned UA icon. The layer uses the existing terminal colour variables,
  so both dark and light themes keep their own surfaces and contrast.
- **Tasks & Workers**: the task composer becomes a clean two-track grid
  (`138px` kind/project column + flexible description/action column) with
  40px controls, a 19px panel title and a matching history card; at desktop
  widths below `1340px` the composer and history stack in one main column.
  The Workers card uses the same radius/surface, a 19px title and a larger
  17px empty-state heading with readable supporting copy. Stale pills no
  longer overlap panel titles.
- **Realtime studio**: `src/styles/realtime.css` micro labels were lifted
  from 7–10px to 11–12px throughout the telemetry, decision workbench and
  gated-path cards; the hero tagline, badges, action buttons and command rows
  stay legible in dark/light themes and stack cleanly on a 390px phone.
- **Search & Logs**: rounded 12px panels with a 19px title and coloured
  status/count; a 40px search query field, 38px log search and 34px mode /
  limit chips (previously 9–10px labels in 20–28px controls); resizable
  result rows/snippets at 11.5–13px and a centred dashed empty state for
  event streams. Search filters wrap naturally and the 1280px layout keeps
  every control usable.
- **Memory & Inference**: the memory composer becomes a 12px-labelled form
  with 42px inputs, a 92px textarea and 38px actions; its default four-column
  grid switches to two columns below `1340px`. Inference uses 28px stat pills,
  30px action chips, 36px recovery inputs, 11–13px table text and dashed
  resource/experiment empty panels instead of bare 8–9px lines.
- **Governance & Effect receipts**: Attention, Approvals and Effect receipts
  share the same 12px-radius surface, 22–24px padding and 19px card title as
  the other views; Tailwind 10–11px micro labels are raised to 12–12.5px,
  and `text-xs` supporting copy to 13px. Restricted/offline states remain
  explicit (Offline badge, "unavailable" wording) instead of looking empty.
- **Dark / light switch, dark by default**: the topbar carries one merged
  icon-only circular toggle showing the current theme icon (`☾` / `☀`) with
  localized action `aria-label` / `title` and a rotation/scale icon morph on
  switch, visible on desktop, tablet and phone (compact at `≤360px`), with no
  visible text labels. A first visit always
  starts in dark mode regardless of the operating system's
  `prefers-color-scheme`; only an explicit choice switches the theme and is
  persisted under `uc_dashboard_theme`. The preference is applied before
  React renders (no flash), survives reloads, and storage failures fall back
  to dark. Light-mode offline branding stays amber instead of painting the
  online gradient behind non-transparent text.
- **Tablet + phone readability**: a dedicated `≤1100px` layer brings the same
  rounded cards and readable type to compact layouts without changing their
  grid rows or bottom navigation: overview cards get 17px titles and
  `12px` advisor text, panel headers 15px, Tasks a two-track 40px-control form
  (stale pills stay clear of titles), Workers a larger empty state, Logs a
  centred dashed empty stream, Search 38px query / 30px chips, Memory 40px
  inputs with wrapped actions, Inference 26px stat pills and dashed empty
  panels, and governance/effect cards 12–12.5px text. The shell gains larger
  mobile action buttons (`11px`, 28px high), 32px command input, readable live
  pills and a wrapping notice. Tablet-only rules also raise connection labels
  to 10.5px and the persistent command rail to 10.5–12px. `≤360px` keeps the
  compact theme switch and brand sizes.
- **Primary mobile navigation + More sheet**: instead of squeezing eleven
  views into one tiny row, tablet and phone bottom bars now expose the four
  primary destinations (`概览`, `任务`, `工作节点`, `实时决策`) plus a contextual
  `更多` tab with `11px` labels and `18px` icons. The More tab shows the active
  secondary view's icon and label (for example `日志`) and opens a blurred,
  bottom-anchored sheet with the seven remaining views as a two-column grid
  (`13px` labels, `9.5px` English metadata, active highlight and "当前"
  marker). The sheet manages focus (opens on Close, traps Tab, restores focus
  to More), closes via backdrop/Escape/selection, updates the URL hash, and
  respects reduced motion; tablet centers it as a floating dialog. Inputs
  across the dashboard also get a soft blue focus ring for keyboard feedback.
- **Operator sign-in readability**: the login stage grows to a 1080×610px
  shell with 14px rounded corners and deeper ambient shadow. Brand hierarchy
  rises from micro type to 14px wordmark / 10px subline, 11px kicker, a 35px
  headline, 13px supporting copy and 13px / 11.5px / 10px feature rows.
  The form panel uses a 30px heading, 13px subtitle, 12.5px labels, 14px
  inputs, 49px inputs and submit button, 12px error copy and 11.5px security
  note. Responsive refinements at 1160px, 880px and 480px keep the form within
  a 390×844 phone viewport and preserve the compact mobile brand header.
  The brandline now also carries the same merged icon-only circular toggle
  (`☾` / `☀`, localized action `aria-label` / tooltip, icon morph, no visible
  text): a first visit shows
  the dark sign-in surface even when the OS prefers light; an explicit choice
  persists under `uc_dashboard_theme` and carries straight into the dashboard
  after login. The light sign-in palette is complete — pale gridded brand
  panel, white fields, deep-green primary button, accessible ink and teal /
  violet gradient headline — rather than a simple inversion.
- **Command palette & keyboard help**: `Ctrl/⌘ K` opens a 640px rounded dialog
  over an 8px-blurred backdrop with a 56px / 15.5px search field, 13.5px
  command rows with 11.5px hints and a 11.5px footer. The `?` help sheet
  widens to 720px with an 18px title, 13px shortcut rows, clearer keycaps
  and 11.5px section labels; both scale down at `≤620px` without changing
  keyboard navigation, Escape dismissal or focus return. The palette keeps
  Tab focus trapped inside the dialog, restores the opener on close, ignores
  IME composition Enter/arrow keys, and exposes combobox/listbox/option
  semantics with `aria-activedescendant` for assistive technology.
- **Color & motion layer for the operations shell**: extends the product
  page's multi-hue direction into the terminal and sign-in surfaces. The main
  panel gains slowly breathing blue/violet/teal ambient washes; the brand
  wordmark shimmers through teal → cyan → ice → blue → teal; active tabs,
  theme switches, mobile nav, command palette and More sheet use gradient
  highlights. Overview cards get per-role radial tints (amber lead/review,
  green dispatch, blue swarm) with colored hover elevation and active-stage
  glow; the advisor card picks up a violet wash. The login aurora glows drift
  slowly, its headline pans through a wider teal/cyan/violet/amber gradient,
  the UA icon breathes, and the submit button gains a gradient + sheen sweep.
  All animations and hover transforms are disabled under
  `prefers-reduced-motion: reduce`.
- The desktop visuals remain scoped to `≥1101px`; tablet and phone keep their
  existing compact grid rows, touch navigation and bottom-bar layout.

![Optimized command center in the dark theme](../docs/screenshots/dashboard-overview.png)

![Optimized command center in the light theme](../docs/screenshots/dashboard-overview-light.png)

![Polished Tasks view with readable composer and history card](../docs/screenshots/dashboard-tasks.png)

![Polished Workers view with a larger empty state](../docs/screenshots/dashboard-workers.png)

![Realtime decision studio after its typography pass](../docs/screenshots/dashboard-realtime.png)

![Polished Search view with larger query controls and filter chips](../docs/screenshots/dashboard-search.png)

![Polished Memory view with a readable layered-memory composer](../docs/screenshots/dashboard-memory.png)

![Logs view with a centred empty state and readable stream header](../docs/screenshots/dashboard-logs.png)

![Inference experiments view with stat pills and dashed empty panels](../docs/screenshots/dashboard-inference.png)

![Optimized phone-sized command center in the dark theme](../docs/screenshots/dashboard-mobile.png)

![Optimized phone-sized command center in the light theme](../docs/screenshots/dashboard-mobile-light.png)

![Phone More views sheet with seven secondary destinations](../docs/screenshots/dashboard-mobile-more.png)

![Polished operator sign-in screen with larger typography and form controls](../docs/screenshots/dashboard-login.png)

![Polished operator sign-in screen in the light theme](../docs/screenshots/dashboard-login-light.png)

![Polished Ctrl/Command-K command palette](../docs/screenshots/dashboard-command-palette.png)

![Polished keyboard shortcut help sheet](../docs/screenshots/dashboard-keyboard-help.png)

## Realtime decision studio

![Realtime decision studio showing a tested click decision](../docs/screenshots/realtime-decision-studio.png)

![Guarded label fallback for a low-confidence target](../docs/screenshots/realtime-decision-studio-guard.png)

Open `#/dashboard/realtime`, press `R` in the dashboard, or use the
**Realtime decision studio** card on the product overview. The studio is an
operator surface for the full-duplex media gateway and the local
Valen-CUA-Preview decision service:

- **Telemetry** reports Gateway media reachability/session capacity, model
  load state, 4-bit footprint, and the active safety thresholds from live
  `/dashboard/api/realtime/overview` probes (polled every 8 seconds).
- **Decision workbench** bundles a synthetic Settings demo frame and accepts
  PNG/JPEG/WebP uploads up to 8 MiB. Choose a Chinese or English preset, edit
  the typed instruction, and run one real model decision. The bounding box,
  click point, intent / grounding confidence, latency and allowlisted command
  chain are drawn from the service response; `Ctrl+Enter` submits.
- **Guard states** are explicit: low-confidence grounding or non-actionable
  intent renders an amber `computer.label` result, never a click. Offline
  services show their endpoint and startup command instead of sample data.
- **Sessions and history** list active Gateway sessions from
  `GET /realtime/sessions` and keep the last six decisions in page memory.

The browser talks only to same-origin Dashboard API routes implemented in
`python/ultimate_agents/dashboard/realtime_api.py`:

| Route | Purpose |
|-------|---------|
| `GET /dashboard/api/realtime/overview` | Concurrent Gateway `/realtime/health` + Valen `/health` projections |
| `GET /dashboard/api/realtime/sessions` | Active Gateway session snapshots (forwards bearer auth) |
| `POST /dashboard/api/realtime/decide` | Validates instruction/image and proxies one `/v1/decide` call |

They use the dashboard's normal auth check. Service locations can be overridden
with `UC_MEDIA_GATEWAY_URL` (default `http://127.0.0.1:50052`) and
`UC_MEDIA_DECISION_SERVICE_URL` or `UC_MEDIA_DECISION_URL` (default
`http://127.0.0.1:8088`). The studio never fabricates a live decision: if the
model is offline the run button is disabled and the probe error is shown.

## Local commands

```bash
pnpm install
pnpm run dev
pnpm run build
pnpm run lint
pnpm run test
```

Vite serves `http://127.0.0.1:5173/` and proxies gRPC-Web requests to
`127.0.0.1:50051` and Dashboard REST/SSE requests to `127.0.0.1:8080`.
Production preview: `https://agents.jameryw.dev/` (the legacy `uc.jameryw.dev`
host returns a 308 redirect to the canonical domain).

## Operator login

![UltimateAgents operator login: username and password](../docs/screenshots/dashboard-login.png)

![Login rejected with a generic username-or-password error](../docs/screenshots/dashboard-login-error.png)

The dashboard opens on a username/password sign-in screen when authentication
is configured. The form posts `{username, password}` to
`POST /dashboard/api/auth/login`; credentials are verified by the Dashboard API
(constant-time, with the same generic error for a bad username or password).

Environment:

| Variable | Meaning |
| --- | --- |
| `DASHBOARD_USERNAME` | Operator username (default `admin`; `UC_DASHBOARD_USERNAME` is also accepted). |
| `DASHBOARD_PASSWORD` | Operator password. When empty it falls back to `UC_DASHBOARD_TOKEN`. Also remains a legacy static Dashboard bearer secret. |
| `UC_DASHBOARD_TOKEN` | Static service credential accepted by the Gateway and Dashboard automation. Never returned to browser login. |
| `DASHBOARD_SESSION_TTL_SECONDS` | Signed-session lifetime, default 43200 (12 h), clamped 300–604800. |
| `DASHBOARD_SESSION_SECRET` | Optional dedicated HMAC signing key; defaults to the login password. |
| `DASHBOARD_GATEWAY_TOKEN_TTL_SECONDS` | Short-lived signed Gateway capability lifetime, default 900 (15 min), clamped 60–3600. Gateway and API must share this value/config. |
| `UC_AUTH_REVOCATION_DIR` | Shared directory for the self-compacting `revoked-tokens.log` jti deny-list. Compose mounts the same `uc_auth_revocations` volume at `/var/lib/ultimateagents/auth-revocations` for API and Gateway; unset disables cross-process logout revocation (TTL still bounds capabilities). |

**Default login:** the username defaults to `admin`. There is no hard-coded
password in the repository: the password is `DASHBOARD_PASSWORD` when set and
otherwise falls back to the deployment's `UC_DASHBOARD_TOKEN`; when neither is
configured the login gate stays closed. The local preview instance uses its
own `DASHBOARD_PASSWORD` (not a production default); the production deployment
continues to use its existing `UC_DASHBOARD_TOKEN` as the password.

Successful login returns:

- `access_token`: a short-lived `ucs1.<payload>.<signature>` HMAC-SHA256
  session for Dashboard REST/SSE routes (no password in the payload).
- `gateway_access_token`: a short-lived, gateway-scoped `ugw1.<payload>.<signature>`
  HMAC capability (default 15 min), with `gateway_expires_in` /
  `gateway_expires_at`. It is attached only to gRPC-Web calls and never exposes
  the static `UC_DASHBOARD_TOKEN`.

The browser stores them separately as `uc_dashboard_token` and
`uc_gateway_token`, plus `uc_session_expires_at` and
`uc_gateway_expires_at`. Before the Gateway deadline (one minute lead) the hook
exchanges the live Dashboard session at `POST /dashboard/api/auth/gateway-token`
for a fresh capability; failures retry every 15 seconds. Legacy single-token
sessions still fall back to the old behavior, and an empty stored Gateway token
with a live Dashboard session is upgraded on the next page load. `GET
/dashboard/api/auth/status` returns `{auth_required, authenticated}` for initial
loading, and logout clears all stored values. Rotating the username, password,
or signing secret invalidates existing sessions and signed Gateway capabilities.
Explicit logout also POSTs the Dashboard session and current signed Gateway
capability to `/dashboard/api/auth/logout` (best-effort, `keepalive`). The API
verifies both signatures and records only their random `jti` + expiry in
`$UC_AUTH_REVOCATION_DIR/revoked-tokens.log` (no tokens/passwords) under a
cross-process lock; each write atomically rewrites the log while pruning expired
and malformed entries, returning
`{"revoked": n}`. Dashboard REST checks the same list and the Rust Gateway
reloads it when length/mtime changes, rejecting the revoked browser session on
the next request without restart. Static automation credentials are never added
to this list. If the directory is not configured/shared, logout still clears
the browser and reports `revoked: 0`; the short TTL remains the fallback.

The browser treats both `GET /dashboard/api/auth/status` and
`POST /dashboard/api/auth/login` as bounded requests: each has a 10-second hard
deadline with `AbortController`, and a stalled response body also times out.
A status-probe failure (HTTP error, network failure, invalid JSON or timeout)
stays fail-closed on the login screen and surfaces `statusError` plus
`retryStatus` for a retry control; a login timeout restores the form with the
reason shown, so the operator can retry immediately. The legacy
`connectionError` flag is retained only for compatibility and is never set by
a status failure, so it cannot bypass the login gate.

Session expiry is tracked in epoch milliseconds from the login response's
`expires_at` / `expires_in` (falling back to the `exp` in a legacy `ucs1`
payload) and stored as `uc_session_expires_at`. When the deadline passes, the
hook clears `uc_dashboard_token`, `uc_gateway_token`, both deadlines and returns
to the login screen with an expired-session notice. `getGatewayToken()` refuses
an expired capability independently and never falls back to the Dashboard
session token in that case. Logout performs the same cleanup. The static
service credential remains accepted by the Gateway for automation until
rotated; browser sessions never receive it.
