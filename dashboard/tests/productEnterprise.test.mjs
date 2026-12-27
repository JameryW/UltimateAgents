import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { PRODUCT_PAGE_COPY } from "../src/lib/productPageCopy.ts";
import { ENTERPRISE_SOLUTIONS_COPY } from "../src/lib/productEnterpriseCopy.ts";

const read = (path) => readFileSync(new URL(path, import.meta.url), "utf8");
const component = read("../src/components/home/EnterpriseSolutions.tsx");
const css = read("../src/styles/homeEnterprise.css");
const home = read("../src/pages/HomePage.tsx");
const policy = read("../../crates/uc-types/src/governance/policy.rs");
const gate = read("../../python/ultimate_agents/knowledge/gate.py");
const pages = read("../../python/ultimate_agents/knowledge/pages.py");
const rollout = read("../../python/ultimate_agents/knowledge/rollout.py");
const cjk = /[\u3400-\u9fff]/;

function shape(value) {
  if (Array.isArray(value)) return value.map(shape);
  if (value && typeof value === "object") {
    return Object.fromEntries(Object.keys(value).sort().map((key) => [key, shape(value[key])]));
  }
  return typeof value;
}

function walkStrings(value, visit, path = "") {
  if (typeof value === "string") visit(value, path);
  else if (Array.isArray(value)) value.forEach((item, index) => walkStrings(item, visit, `${path}[${index}]`));
  else if (value && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) walkStrings(item, visit, path ? `${path}.${key}` : key);
  }
}

const { zh, en } = ENTERPRISE_SOLUTIONS_COPY;
const pillarCopies = [zh.access, zh.knowledge];
const localizedPillars = [en.access, en.knowledge];

test("the product overview mounts a bilingual enterprise solution between capabilities and workflow", () => {
  assert.match(home, /import \{ EnterpriseSolutions \} from "@\/components\/home\/EnterpriseSolutions";/);
  assert.match(home, /<EnterpriseSolutions language=\{language\} \/>/);
  assert.match(home, /"home-capabilities",\s+"home-enterprise",\s+"home-workflow"/);
  assert.match(home, /<section className="home-section home-enterprise-section" id="home-enterprise" aria-labelledby="enterprise-title">\s+<EnterpriseSolutions language=\{language\} \/>\s+<\/section>/);
  assert.match(home, /import "\.\.\/styles\/homeAurora\.css";\s+import "\.\.\/styles\/homeEnterprise\.css";/);
  assert.equal(PRODUCT_PAGE_COPY.zh.navLabels[4], "企业方案");
  assert.equal(PRODUCT_PAGE_COPY.en.navLabels[4], "Enterprise");
  assert.match(home, /section\.id === "home-enterprise" \? "home-nav-link-enterprise"/);
  assert.match(component, /id="enterprise-title"/);
  assert.match(component, /<a className="home-enterprise-link" href="#\/dashboard\/enterprise">/);
  assert.equal(zh.dashboardLink, "打开企业治理控制台");
  assert.equal(en.dashboardLink, "Open governance console");
});

test("both enterprise pillars carry complete, structurally identical translations", () => {
  assert.deepEqual(shape(en), shape(zh), "the two language bundles must stay in lockstep");
  assert.ok(zh.principles.length >= 4);
  assert.equal(en.principles.length, zh.principles.length);
  assert.equal(zh.rollout.steps.length, 3);
  assert.equal(en.rollout.steps.length, zh.rollout.steps.length);
  assert.match(zh.footnote, /UC_KNOWLEDGE_STAGE/);
  assert.match(en.footnote, /UC_KNOWLEDGE_STAGE/);
  assert.doesNotThrow(() => JSON.stringify(ENTERPRISE_SOLUTIONS_COPY));

  walkStrings(en, (value, path) => {
    assert.doesNotMatch(value, cjk, `English enterprise copy leaks Chinese at ${path}: ${value}`);
    assert.ok(value.trim().length > 0, `empty English enterprise copy at ${path}`);
  });
  walkStrings(zh, (value, path) => {
    assert.ok(value.trim().length > 0, `empty Chinese enterprise copy at ${path}`);
  });

  for (const [index, pillar] of pillarCopies.entries()) {
    const english = localizedPillars[index];
    for (const field of ["title", "badge", "lead", "summary"]) {
      assert.notEqual(english[field], pillar[field], `${field} was not localized for pillar ${index + 1}`);
      if (field !== "title" || index === 0) assert.match(pillar[field], cjk, `Chinese ${field} needs localized copy`);
    }
    assert.equal(pillar.scenarios.length, 3, "each pillar exposes three runtime-grounded walkthroughs");
    assert.equal(english.scenarios.length, 3);
    assert.equal(new Set(pillar.scenarios.map((scenario) => scenario.id)).size, 3);
    assert.deepEqual(pillar.scenarios.map((scenario) => scenario.id), english.scenarios.map((scenario) => scenario.id));
    assert.equal(new Set(pillar.controls).size, pillar.controls.length);
    for (const control of [...pillar.controls, ...pillar.scenarios.flatMap((scenario) => scenario.guards.map((guard) => guard.label))]) {
      assert.match(control, cjk, `Chinese control/guard label needs localized copy: ${control}`);
    }
  }
});

test("each walkthrough is anchored to a real runtime rule rather than a generic marketing claim", () => {
  const allowVerdict = new Set(["allow", "hold", "deny", "info"]);
  const allowGuard = new Set(["pass", "hold", "block", "muted"]);
  const expected = {
    access: [
      ["approval", "hold", "TOOL_REQUIRES_HUMAN_APPROVAL"],
      ["ceiling", "deny", "FORBIDDEN_PRINCIPAL_KIND"],
      ["scope", "deny", "MISSING_PERMISSION"],
    ],
    knowledge: [
      ["verified", "allow", "GATE_PASS → REPOSITORY"],
      ["blocked", "deny", "VALIDATION_MISSING"],
      ["versioned", "info", "DERIVED PROJECTION · REVISION-BOUND"],
    ],
  };

  for (const [language, bundle] of Object.entries(ENTERPRISE_SOLUTIONS_COPY)) {
    for (const [pillarKey, scenarios] of Object.entries(expected)) {
      const pillar = bundle[pillarKey];
      assert.equal(pillar.scenarios.length, scenarios.length);
      pillar.scenarios.forEach((scenario, index) => {
        const [id, tone, code] = scenarios[index];
        assert.equal(scenario.id, id);
        assert.equal(scenario.verdictTone, tone);
        assert.equal(scenario.code, code);
        assert.ok(allowVerdict.has(scenario.verdictTone), `unknown verdict tone ${scenario.verdictTone}`);
        assert.ok(scenario.reason.length >= (language === "zh" ? 35 : 110), `${language}/${id} needs a substantive explanation`);
        assert.ok(scenario.actor.length >= 10 && scenario.request.length >= 10, `${language}/${id} needs actor and request context`);
        assert.equal(scenario.guards.length, 4, `${language}/${id} must show the four checks in its decision chain`);
        assert.equal(new Set(scenario.guards.map((guard) => guard.label)).size, 4);
        for (const guard of scenario.guards) {
          assert.ok(allowGuard.has(guard.tone), `${language}/${id} has unknown guard tone ${guard.tone}`);
          assert.ok(guard.label.length >= 2 && guard.value.length >= 4);
        }
        if (language === "zh") {
          assert.match(scenario.tab, cjk);
          assert.match(scenario.verdict, cjk);
          assert.match(scenario.reason, cjk);
        } else {
          assert.doesNotMatch([scenario.tab, scenario.verdict, scenario.reason, ...scenario.guards.map((guard) => guard.value)].join(" "), cjk);
        }
      });
      assert.ok(pillar.scenarios.some((scenario) => scenario.verdictTone === "deny"), `${pillarKey} must show a denied path`);
      assert.ok(pillar.scenarios.some((scenario) => scenario.verdictTone !== "deny"), `${pillarKey} must show a non-denied path`);
      pillar.controls.forEach((control) => assert.ok(control.length >= 4));
    }
  }

  // The copy is grounded in the current runtime. These anchors make a removed
  // or renamed control show up as a docs/copy failure instead of leaving the
  // product page advertising a rule the system no longer enforces.
  assert.match(policy, /PrincipalKind::Agent => !matches!\([\s\S]*?Permission::WorkerScale/);
  assert.match(policy, /ToolPolicy::allow\("scale_workers", ActionClass::Scale\)\.with_human_approval\(\)/);
  assert.match(policy, /\(Some\(scope\), Some\(requested\)\) => scope == requested/);
  assert.match(policy, /ForbiddenPrincipalKind/);
  assert.match(gate, /REASON_VALIDATION_MISSING = "validation_missing"/);
  assert.match(gate, /if target_visibility is Visibility\.REPOSITORY:/);
  assert.match(gate, /REASON_INTEGRATION_MISSING/);
  assert.match(gate, /REASON_PUSH_UNKNOWN/);
  assert.match(gate, /A denied decision keeps\s+``claim_visibility``; the gate never mutates/);
  for (const method of ["rebuild", "supersede", "retract", "lock", "unlock"]) {
    assert.match(pages, new RegExp(`def ${method}\\(`), `knowledge pages must still implement ${method}`);
  }
  assert.match(rollout, /STAGE_ENV = "UC_KNOWLEDGE_STAGE"/);
  assert.match(rollout, /DEFAULT_RETRIEVAL_BUDGET_TOKENS = 500/);
});

test("the governance console is a real, accessible scenario switcher with no injected HTML", () => {
  assert.match(component, /export function EnterpriseSolutions/);
  assert.match(component, /useState\(pillar\.scenarios\[0\]!\.id\)/);
  assert.match(component, /pillar\.scenarios\.find\(\(item\) => item\.id === activeId\)/);
  assert.match(component, /role="group" aria-label=\{pillar\.scenarioAria\}/);
  assert.match(component, /aria-pressed=\{activeId === item\.id\}/);
  assert.match(component, /aria-controls=\{panelId\}/);
  assert.match(component, /onClick=\{\(\) => setActiveId\(item\.id\)\}/);
  assert.match(component, /id=\{panelId\}/);
  assert.match(component, /role="region"/);
  assert.match(component, /aria-label=\{scenario\.tab\}/);
  assert.match(component, /aria-live="polite"/);
  assert.match(component, /aria-atomic="true"/);
  assert.match(component, /aria-labelledby=\{titleId\}/);
  assert.match(component, /const instanceId = useId\(\);/);
  assert.match(component, /pillars\.map\(\(pillar, index\) =>/);
  assert.match(component, /copy\.rollout\.steps\.map\(\(step, index\) =>/);
  assert.match(component, /padOrdinal\(order\)/);
  assert.match(component, /padOrdinal\(index \+ 1\)/);
  assert.doesNotMatch(component, /dangerouslySetInnerHTML|innerHTML|eval\(/);
  assert.match(component, /<GovernanceFootnote text=\{copy\.footnote\} \/>/);
  assert.match(component, /const token = "UC_KNOWLEDGE_STAGE";/);
  assert.match(component, /<code>\{token\}<\/code>/);
  assert.equal((component.match(/aria-live="polite"/g) ?? []).length, 1, "only the changed verdict panel should announce updates");
});

test("both themes define complete console tokens and readable verdict states", () => {
  const dark = css.slice(css.indexOf(".home-page .home-enterprise-section {"), css.indexOf(".home-page[data-theme=\"light\"] .home-enterprise-section {"));
  const lightStart = css.indexOf(".home-page[data-theme=\"light\"] .home-enterprise-section {");
  const light = css.slice(lightStart, css.indexOf("/* Ambient washes", lightStart));
  for (const block of [dark, light]) {
    for (const token of [
      "--ent-ink", "--ent-muted", "--ent-faint", "--ent-code-ink", "--ent-code-bg", "--ent-line",
      "--ent-console-from", "--ent-console-to", "--ent-card", "--ent-demo-bg", "--ent-tabs-bg",
      "--ent-access", "--ent-knowledge", "--ent-access-grad", "--ent-knowledge-grad",
      "--ent-allow", "--ent-hold", "--ent-deny", "--ent-info", "--ent-rollout-1", "--ent-rollout-3",
    ]) {
      assert.ok(block.includes(`${token}:`), `enterprise tokens must include ${token}`);
    }
  }
  assert.match(dark, /--ent-ink: #edf6f3;/);
  assert.match(light, /--ent-ink: #10262a;/);
  for (const tone of ["allow", "hold", "deny", "info"]) {
    assert.match(css, new RegExp(`\\.home-enterprise-verdict\\.is-${tone} \\{[\\s\\S]*?color: var\\(--ent-${tone}\\);`));
  }
  for (const tone of ["pass", "hold", "block", "muted"]) {
    assert.match(css, new RegExp(`\\.home-enterprise-guard\\.is-${tone} \\{ --ent-guard: var\\(--ent-[a-z]+\\); \\}`));
  }
  assert.match(css, /color: var\(--ent-hold\)/);
  assert.match(css, /min-height: 88px;/, "desktop guard rows keep a stable height across scenario changes");
  assert.match(css, /\.home-page \.home-enterprise-controls b \{\s+flex-basis: 100%;/);
});

test("responsive and reduced-motion contracts keep the enterprise console readable", () => {
  assert.match(css, /\.home-page \.home-enterprise-pillar-grid \{\s+display: grid;\s+grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(css, /@media \(max-width: 1180px\) \{[\s\S]*?\.home-page \.home-enterprise-pillar-grid \{\s+grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(css, /@media \(max-width: 940px\) \{[\s\S]*?\.home-page \.home-enterprise-rollout \{\s+grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(css, /@media \(max-width: 700px\) \{[\s\S]*?\.home-page \.home-enterprise-guards \{\s+grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(css, /@media \(max-width: 700px\) \{[\s\S]*?\.home-page \.home-enterprise-rollout-steps \{\s+grid-template-columns: minmax\(0, 1fr\);/);
  assert.match(css, /@media \(max-width: 700px\) \{[\s\S]*?\.home-page \.home-enterprise-pillar-titles h3 \{\s+font-size: 21px;/);
  assert.match(css, /\.home-page \.home-enterprise-pillar \{\s+--ent-guard: var\(--ent-faint\);[\s\S]*?transition: border-color \.2s ease;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.home-page \.home-enterprise-pillar,[\s\S]*?\.home-page \.home-enterprise-link,[\s\S]*?\.home-page \.home-enterprise-scenario-button \{\s+transition: none;/);
  assert.match(css, /@media \(prefers-reduced-motion: reduce\) \{[\s\S]*?\.home-page \.home-enterprise-scenario-button:active \{\s+transform: none;/);
  assert.match(css, /\.home-page \.home-enterprise-scenario-button:focus-visible \{\s+outline: 2px solid var\(--ent-accent\);/);
  assert.match(css, /\.home-page \.home-enterprise-link:focus-visible \{[\s\S]*?outline: 2px solid var\(--ent-access\);/);
  assert.match(css, /\.home-page \.home-enterprise-pillar:focus-within \{\s+border-color: color-mix\(in srgb, var\(--ent-accent\) 34%, var\(--ent-line\)\);/);
  // English pillar labels must never be truncated with an ellipsis on phones.
  const eyebrowRule = css.match(/\.home-page \.home-enterprise-pillar-eyebrow \{[^}]*\}/)?.[0] ?? "";
  assert.ok(eyebrowRule.length > 0);
  assert.doesNotMatch(eyebrowRule, /text-overflow|overflow:\s*hidden/);
  // Header rules keep all nine destinations visible at the main desktop widths.
  assert.match(css, /\.home-page \.home-nav-link-enterprise,\s+\.home-page\[data-theme\] \.home-nav-link-enterprise:hover,\s+\.home-page\[data-theme\] \.home-nav-link-enterprise\.home-nav-link-active \{\s+color: var\(--home-accent-teal\);/);
  for (const width of [1366, 1279, 1199]) {
    assert.match(css, new RegExp(`@media \\(min-width: 1121px\\) and \\(max-width: ${width}px\\) \\{[\\s\\S]*?\\.home-page \\.home-nav-link`));
  }
});
