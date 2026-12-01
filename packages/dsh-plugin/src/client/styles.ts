export const CSS = `
.dcr{display:flex;flex-direction:column;box-sizing:border-box;height:100%;min-height:0;background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);font-size:13px}
.dcr-workbench{padding-top:var(--dsh-frame-top-clearance,0px)}
.dcr-grow{flex:1;min-width:0}
.dcr-body{flex:1;min-height:0;overflow:auto;padding:18px;scrollbar-gutter:stable}
.dcr-central-nav{display:flex;align-items:center;gap:6px;flex-wrap:wrap;padding:10px 18px;border-bottom:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1)}
.dcr-central-nav button[aria-selected="true"]{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.dcr-central-frame{display:block;flex:1;width:100%;min-height:0;border:0;background:var(--dsw-alias-bg-base)}
.dcr-central-path{overflow-wrap:anywhere;white-space:normal}
.dcr-wrap{max-width:1180px;margin:0 auto;display:flex;flex-direction:column;gap:12px}
.dcr-connection{max-width:820px;gap:18px;container-type:inline-size}
.dcr-connection-head{display:flex;align-items:baseline;justify-content:space-between;gap:8px 16px;flex-wrap:wrap}
.dcr-connection-head h1{margin:0;font-size:22px;line-height:1.35;font-weight:650}
.dcr-connection .dcr-connection-card{padding:20px;display:grid;gap:16px;min-width:0}
.dcr-connection-card h2,.dcr-connection-card p{margin:0}
.dcr-connection-card h2{font-size:16px;line-height:1.4}
.dcr-connection-section{display:grid;gap:12px;min-width:0}
.dcr-connection-modes{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.dcr-connection-mode{display:grid;align-content:start;gap:5px;padding:12px 14px;border:1px solid var(--dsw-alias-border-l2);border-radius:8px;min-width:0;background:var(--dsw-alias-bg-base);color:inherit;text-align:left;font:inherit;cursor:pointer}
.dcr-connection-mode:not(:disabled):hover,.dcr-connection-mode[aria-pressed="true"]{border-color:var(--dsw-alias-brand-primary)}
.dcr-connection-mode[aria-pressed="true"]{background:color-mix(in srgb,var(--dsw-alias-brand-primary) 6%,var(--dsw-alias-bg-base))}
.dcr-connection-mode:disabled{opacity:.6;cursor:not-allowed}
.dcr-connection-fields{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:12px}
.dcr-connection-fields .dcr-field{margin:0;min-width:0}
.dcr-connection-fields .dcr-field:first-child{grid-column:1/-1}
.dcr-connection-fields .dcr-input{padding:8px 10px}
.dcr-connection-fields [aria-invalid="true"]{border-color:var(--dsw-alias-state-error-primary)}
.dcr-connection-meta{display:grid;grid-template-columns:max-content minmax(0,1fr);gap:8px 16px;margin:0}
.dcr-connection-meta dt{color:var(--dsw-alias-label-secondary)}
.dcr-connection-meta dd{margin:0;overflow-wrap:anywhere}
.dcr-connection-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dcr-connection-actions .dcr-btn{min-height:34px;white-space:normal}
.dcr-connection-card progress{width:100%;accent-color:var(--dsw-alias-brand-primary)}
.dcr-saved-connection{display:flex;align-items:center;justify-content:space-between;gap:12px;flex-wrap:wrap}
.dcr-saved-connection small{display:block;overflow-wrap:anywhere}
.dcr-connection-checks{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;list-style:none;padding:0;margin:0}
.dcr-connection-checks li{display:flex;gap:7px;align-items:first baseline;padding:8px 10px;line-height:1.45;background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:6px}
.dcr-connection-checks .passed span{color:var(--dsw-alias-state-success-primary)}
.dcr-connection-checks .failed span{color:var(--dsw-alias-state-error-primary)}
.dcr-connection-feedback{display:grid;gap:8px}
.dcr-connection-feedback .dcr-banner{padding:12px 14px;color:var(--dsw-alias-label-primary);font-size:13px}
.dcr-connection-feedback p{margin:4px 0 0}
.dcr-connection-diagnostics{border-top:1px solid var(--dsw-alias-border-l1);padding:12px 0;min-width:0}
.dcr-connection-diagnostics summary{width:fit-content;cursor:pointer;color:var(--dsw-alias-label-secondary)}
.dcr-connection-diagnostics pre{overflow-wrap:anywhere}
.dcr-connection :is(button,input,select,summary):focus-visible{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:2px}
.dcr-settings-editor{display:grid;gap:12px;margin-top:12px;padding-top:12px;border-top:1px solid var(--dsw-alias-border-l1)}
.dcr-form-grid{display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
.dcr-check-row{display:flex;flex-direction:column;gap:8px}
@container (max-width:550px){
    .dcr-connection .dcr-connection-card{padding:14px}
    .dcr-connection-modes,.dcr-connection-fields,.dcr-connection-checks,.dcr-form-grid{grid-template-columns:minmax(0,1fr)}
    .dcr-connection-meta{gap:8px 12px}
}
.dcr-btn{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-layer-2);color:var(--dsw-alias-label-primary);border-radius:6px;padding:5px 11px;font:inherit;cursor:pointer;line-height:18px;white-space:nowrap;text-decoration:none}
.dcr-btn:hover{border-color:var(--dsw-alias-brand-primary)}
.dcr-btn[aria-pressed="true"]{color:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary)}
.dcr-btn:disabled{opacity:.45;cursor:not-allowed}
.dcr-btn.p{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.dcr-btn.d{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.dcr-btn.g{border-color:transparent;background:transparent}
.dcr-card{border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);padding:14px 16px}
.dcr-card h3{margin:0 0 4px;font-size:13px;font-weight:650;color:var(--dsw-alias-label-secondary)}
.dcr-mono{font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:12px}
.dcr-row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.dcr-chip{border:1px solid var(--dsw-alias-border-l2);border-radius:999px;padding:1px 8px;font-size:11px;color:var(--dsw-alias-label-secondary);white-space:nowrap}
.dcr-chip.pending,.dcr-chip.warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}
.dcr-chip.approved{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}
.dcr-chip.rejected{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.dcr-input{border:1px solid var(--dsw-alias-border-l2);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border-radius:6px;padding:6px 9px;font:inherit;min-width:0}
.dcr-field{display:flex;flex-direction:column;gap:5px;margin-bottom:8px;min-width:0}
.dcr-field label,.dcr-field > span{font-size:12px;color:var(--dsw-alias-label-secondary)}
.dcr-check{display:flex;gap:6px;align-items:flex-start;font-size:12px}
.dcr-banner{border:1px solid;border-radius:8px;padding:9px 11px;font-size:12px;line-height:1.5}
.dcr-banner.info{border-color:color-mix(in srgb,var(--dsw-alias-brand-primary) 35%,transparent);background:color-mix(in srgb,var(--dsw-alias-brand-primary) 7%,transparent)}
.dcr-banner.warn{border-color:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-warn-primary) 9%,transparent);color:var(--dsw-alias-state-warn-primary)}
.dcr-banner.err{border-color:color-mix(in srgb,var(--dsw-alias-state-error-primary) 45%,transparent);background:color-mix(in srgb,var(--dsw-alias-state-error-primary) 9%,transparent);color:var(--dsw-alias-state-error-primary)}
.dcr-empty{color:var(--dsw-alias-label-secondary);text-align:center;padding:40px 20px}
.dcr-log{background:var(--dsw-alias-bg-base);border:1px solid var(--dsw-alias-border-l1);border-radius:8px;padding:10px;max-height:330px;overflow:auto;font-family:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;font-size:11.5px;line-height:1.5;white-space:pre-wrap}
.dcr-small{font-size:11.5px}.dcr-muted{color:var(--dsw-alias-label-secondary)}
@media(max-width:760px){.dcr-form-grid{grid-template-columns:1fr}}
`;
