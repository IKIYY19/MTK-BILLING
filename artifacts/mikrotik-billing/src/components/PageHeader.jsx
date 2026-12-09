import React from "react";

/**
 * Shared page heading used by every section.
 * icon: Lucide component, actions: right-side buttons/controls.
 */
export function PageHeader({ icon: Icon, title, subtitle, actions, badge }) {
  return (
    <header className="ui-header">
      <div className="flex items-start gap-3 min-w-0">
        {Icon && (
          <span
            className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl"
            style={{
              background: "color-mix(in srgb, var(--gradient-primary) 12%, transparent)",
              color: "var(--gradient-primary)",
            }}
          >
            <Icon className="h-5 w-5" />
          </span>
        )}
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="ui-title">{title}</h1>
            {badge}
          </div>
          {subtitle && <p className="ui-subtitle">{subtitle}</p>}
        </div>
      </div>
      {actions && <div className="ui-actions">{actions}</div>}
    </header>
  );
}
