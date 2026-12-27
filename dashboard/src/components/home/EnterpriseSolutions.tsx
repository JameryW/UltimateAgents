import { useId, useState } from "react";
import {
  ENTERPRISE_SOLUTIONS_COPY,
  type EnterprisePillarCopy,
} from "@/lib/productEnterpriseCopy";
import type { ProductLanguage } from "@/lib/productPageCopy";
import { padOrdinal } from "@/lib/homeRuntime";

type PillarKind = "access" | "knowledge";

function ShieldGlyph() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3.2 19 6v5.4c0 4.2-2.7 7.4-7 9.4-4.3-2-7-5.2-7-9.4V6l7-2.8Z" />
      <path d="m8.8 11.8 2.2 2.2 4.3-4.6" />
    </svg>
  );
}

function KnowledgeGlyph() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M5 5.2c2.4-.9 4.7-.5 7 1.4v12c-2.3-1.9-4.6-2.3-7-1.4v-12Z" />
      <path d="M19 5.2c-2.4-.9-4.7-.5-7 1.4v12c2.3-1.9 4.6-2.3 7-1.4v-12Z" />
      <path d="M8 9h1.6M14.4 9H16M8 12h1.6" />
    </svg>
  );
}

function GovernanceGlyph() {
  return (
    <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
      <path d="M12 3.5 18.5 6v5.1c0 3.9-2.5 6.8-6.5 8.7-4-1.9-6.5-4.8-6.5-8.7V6L12 3.5Z" />
      <path d="M9.2 11.6 11.4 14l3.7-4" />
    </svg>
  );
}

function GovernanceFootnote({ text }: { text: string }) {
  const token = "UC_KNOWLEDGE_STAGE";
  const index = text.indexOf(token);
  if (index < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, index)}
      <code>{token}</code>
      {text.slice(index + token.length)}
    </>
  );
}

function PillarConsole({
  pillar,
  kind,
  order,
}: {
  pillar: EnterprisePillarCopy;
  kind: PillarKind;
  order: number;
}) {
  const [activeId, setActiveId] = useState(pillar.scenarios[0]!.id);
  const scenario = pillar.scenarios.find((item) => item.id === activeId) ?? pillar.scenarios[0]!;
  const instanceId = useId();
  const panelId = `${instanceId}-panel`;
  const titleId = `${instanceId}-title`;

  return (
    <article
      className={`home-enterprise-pillar home-enterprise-pillar-${kind}`}
      aria-labelledby={titleId}
    >
      <header className="home-enterprise-pillar-head">
        <span className="home-enterprise-pillar-icon" aria-hidden="true">
          {kind === "access" ? <ShieldGlyph /> : <KnowledgeGlyph />}
        </span>
        <div className="home-enterprise-pillar-titles">
          <div className="home-enterprise-pillar-meta">
            <span className="home-enterprise-pillar-eyebrow">
              {padOrdinal(order)} <i aria-hidden="true">/</i> {pillar.eyebrow}
            </span>
            <span className="home-enterprise-pillar-badge">{pillar.badge}</span>
          </div>
          <h3 id={titleId}>{pillar.title}</h3>
        </div>
      </header>

      <p className="home-enterprise-pillar-lead">{pillar.lead}</p>
      <p className="home-enterprise-pillar-summary">{pillar.summary}</p>

      <div className="home-enterprise-scenario-group" role="group" aria-label={pillar.scenarioAria}>
        {pillar.scenarios.map((item) => (
          <button
            key={item.id}
            type="button"
            className="home-enterprise-scenario-button"
            aria-pressed={activeId === item.id}
            aria-controls={panelId}
            onClick={() => setActiveId(item.id)}
          >
            {item.tab}
          </button>
        ))}
      </div>

      <div
        className="home-enterprise-demo"
        id={panelId}
        role="region"
        aria-label={scenario.tab}
        aria-live="polite"
        aria-atomic="true"
      >
        <div className="home-enterprise-demo-top">
          <div className="home-enterprise-actor">
            <span className="home-enterprise-field-label">{pillar.actorLabel}</span>
            <code>{scenario.actor}</code>
          </div>
          <span className={`home-enterprise-verdict is-${scenario.verdictTone}`}>
            <i aria-hidden="true" />
            {scenario.verdict}
          </span>
        </div>

        <div className="home-enterprise-request">
          <span className="home-enterprise-field-label">{pillar.requestLabel}</span>
          <code>{scenario.request}</code>
        </div>

        <div className="home-enterprise-guards">
          {scenario.guards.map((guard, index) => (
            <div
              className={`home-enterprise-guard is-${guard.tone}`}
              key={`${guard.label}-${index}`}
            >
              <small>{guard.label}</small>
              <strong>{guard.value}</strong>
            </div>
          ))}
        </div>

        <p className="home-enterprise-reason">{scenario.reason}</p>
        <code className="home-enterprise-code">{scenario.code}</code>
      </div>

      <div className="home-enterprise-controls">
        <b>{pillar.controlsLabel}</b>
        {pillar.controls.map((control) => (
          <span key={control}>{control}</span>
        ))}
      </div>
    </article>
  );
}

export function EnterpriseSolutions({ language }: { language: ProductLanguage }) {
  const copy = ENTERPRISE_SOLUTIONS_COPY[language];
  const pillars: Array<{ kind: PillarKind; copy: EnterprisePillarCopy }> = [
    { kind: "access", copy: copy.access },
    { kind: "knowledge", copy: copy.knowledge },
  ];

  return (
    <>
      <div className="home-section-heading home-section-heading-tight home-enterprise-heading">
        <div>
          <div className="home-section-kicker">{copy.kicker}</div>
          <h2 id="enterprise-title">
            {copy.line1}
            <br />
            <em>{copy.line2}</em>
          </h2>
        </div>
        <div className="home-enterprise-intro">
          <p>{copy.paragraph}</p>
          <div className="home-enterprise-principles">
            {copy.principles.map((principle) => (
              <span key={principle}>{principle}</span>
            ))}
          </div>
          <a className="home-enterprise-link" href="#/dashboard/enterprise">
            {copy.dashboardLink} <span aria-hidden="true">↗</span>
          </a>
        </div>
      </div>

      <div className="home-enterprise-console">
        <div className="home-enterprise-console-head">
          <div className="home-enterprise-console-label">
            <span className="home-enterprise-console-icon" aria-hidden="true">
              <GovernanceGlyph />
            </span>
            {copy.consoleLabel}
          </div>
          <span className="home-enterprise-console-meta">{copy.consoleMeta}</span>
        </div>

        <div className="home-enterprise-pillar-grid">
          {pillars.map((pillar, index) => (
            <PillarConsole
              key={pillar.kind}
              pillar={pillar.copy}
              kind={pillar.kind}
              order={index + 1}
            />
          ))}
        </div>

        <p className="home-enterprise-footnote">
          <GovernanceFootnote text={copy.footnote} />
        </p>
      </div>

      <div className="home-enterprise-rollout">
        <div className="home-enterprise-rollout-head">
          <span className="home-enterprise-rollout-kicker">{copy.rollout.kicker}</span>
          <h3>{copy.rollout.title}</h3>
        </div>
        <ol className="home-enterprise-rollout-steps">
          {copy.rollout.steps.map((step, index) => (
            <li key={step.title}>
              <span className="home-enterprise-rollout-ordinal">{padOrdinal(index + 1)}</span>
              <h4>{step.title}</h4>
              <p>{step.detail}</p>
            </li>
          ))}
        </ol>
      </div>
    </>
  );
}
