import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { probeAnalysisReport } from '../api/transport';
import { analysisReportLabels, analysisReportLocalPath } from '../i18n/analysis-report';
import { useAppStore } from '../store/useAppStore';

/**
 * Project analysis report. The single-file report lives beside the repo
 * (`OpenTV-项目分析.html`); the local server serves it at `/project-analysis`.
 *
 * The report is embedded in an iframe, but the local server is restarted often
 * (sidecar restart, boot, 显存互斥). A raw iframe leaves a browser-owned
 * "connection refused" page behind that no script can clear. So probe the route
 * first, retry on our own, and explain it in-app when the service is away.
 */
const RECOVERED_HASH = '#recovered';

/**
 * One reload after this document was served from the shell cache, so the tab picks up the
 * build the server is actually running now. The marker rides in the URL hash (no storage),
 * and navigating back here from the sidebar drops it again.
 */
function claimRecoveredReload(): boolean {
  try {
    if (window.location.hash === RECOVERED_HASH) return false;
    window.location.hash = RECOVERED_HASH;
    return true;
  } catch {
    return false; // fail-open: without hash control just swap the frame in place
  }
}

export function AnalysisPage() {
  const t = useAppStore(state => analysisReportLabels[state.locale]);
  const [state, setState] = useState<'probing' | 'ready' | 'down'>('probing');
  const [reloadKey, setReloadKey] = useState(0);
  const alive = useRef(true);

  const probe = useCallback(async () => {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), 4000);
    try {
      const response = await probeAnalysisReport(controller.signal);
      const ok = response.ok && (response.headers.get('content-type') || '').includes('text/html');
      // The frame fetches the report again, so release this probe body right away.
      await response.body?.cancel().catch(() => { /* fail-open: nothing to release */ });
      if (alive.current) setState(ok ? 'ready' : 'down');
      return ok;
    } catch {
      if (alive.current) setState('down');
      return false;
    } finally {
      window.clearTimeout(timer);
    }
  }, []);

  useEffect(() => {
    alive.current = true;
    void probe();
    return () => {
      alive.current = false;
    };
  }, [probe, reloadKey]);

  // While the service is away keep asking: a restart usually finishes in seconds.
  useEffect(() => {
    if (state !== 'down') return;
    const timer = window.setInterval(() => {
      void probe().then(ok => {
        if (!ok) return;
        // This document may come from the shell cache (a reload while the server was down),
        // so take one real reload to pick up the current build, then stay put.
        if (claimRecoveredReload()) {
          window.location.reload();
          return;
        }
        setReloadKey(key => key + 1);
      });
    }, 3000);
    return () => window.clearInterval(timer);
  }, [state, probe]);

  const panelStyle = useMemo(
    () => ({
      display: 'flex',
      flexDirection: 'column' as const,
      alignItems: 'center',
      justifyContent: 'center',
      gap: 10,
      height: 'calc(100vh - 150px)',
      minHeight: 640,
      border: '1px solid #232a35',
      borderRadius: 14,
      background: '#0a0c10',
      color: '#c9d1d9',
      textAlign: 'center' as const,
      padding: 28,
    }),
    [],
  );

  const buttonStyle = useMemo(
    () => ({
      background: '#21262d',
      color: '#e6edf3',
      border: '1px solid #30363d',
      borderRadius: 8,
      padding: '7px 16px',
      fontSize: 13,
      cursor: 'pointer',
    }),
    [],
  );

  if (state === 'ready') {
    return (
      <div className="otv-analysis-page" data-testid="analysis-page">
        <iframe
          key={reloadKey}
          className="otv-analysis-frame"
          data-testid="analysis-frame"
          title="OpenTV project analysis"
          src="/project-analysis"
          style={{
            width: '100%',
            height: 'calc(100vh - 150px)',
            minHeight: 640,
            border: '1px solid #232a35',
            borderRadius: 14,
            background: '#0a0c10',
            display: 'block',
          }}
        />
      </div>
    );
  }

  return (
    <div className="otv-analysis-page" data-testid="analysis-page">
      <div data-testid="analysis-status" style={panelStyle}>
        <div style={{ fontSize: 14 }}>{state === 'probing' ? t.probing : t.down}</div>
        {state === 'down' ? (
          <>
            <div style={{ fontSize: 12.5, color: '#8b949e', maxWidth: 520, lineHeight: 1.6 }}>{t.downHint}</div>
            <div style={{ display: 'flex', gap: 8, marginTop: 4 }}>
              <button
                type="button"
                data-testid="analysis-retry"
                style={buttonStyle}
                onClick={() => setReloadKey(key => key + 1)}
              >
                {t.retry}
              </button>
              <a href={analysisReportLocalPath} style={{ ...buttonStyle, textDecoration: 'none' }}>
                {t.openLocal}
              </a>
            </div>
            <div style={{ fontSize: 11.5, color: '#6e7681' }}>{t.retrying}</div>
          </>
        ) : null}
      </div>
    </div>
  );
}

export default AnalysisPage;
