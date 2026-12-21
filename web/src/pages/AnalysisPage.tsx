import { useMemo } from 'react';

/**
 * Project analysis report. The single-file report lives beside the repo
 * (`OpenTV-项目分析.html`); the local server exposes it at `/project-analysis/`
 * so edits show up on refresh without rebuilding the web bundle.
 */
export function AnalysisPage() {
  const frameStyle = useMemo(
    () => ({
      width: '100%',
      height: 'calc(100vh - 150px)',
      minHeight: 640,
      border: '1px solid #232a35',
      borderRadius: 14,
      background: '#0a0c10',
      display: 'block',
    }),
    [],
  );

  return (
    <div className="otv-analysis-page" data-testid="analysis-page">
      <iframe
        className="otv-analysis-frame"
        data-testid="analysis-frame"
        title="OpenTV project analysis"
        src="/project-analysis/"
        style={frameStyle}
      />
    </div>
  );
}

export default AnalysisPage;