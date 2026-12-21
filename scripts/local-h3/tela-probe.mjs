export const DEFAULT_TELA_ENDPOINT = 'http://127.0.0.1:8765';

export async function probeTelaService(fetchJson, findBinaryOnPath) {
  const [telaHealth, telaModels] = await Promise.all([
    fetchJson(`${DEFAULT_TELA_ENDPOINT}/health`),
    fetchJson(`${DEFAULT_TELA_ENDPOINT}/v1/models`),
  ]);

  const telaHealthOk =
    telaHealth.ok &&
    telaHealth.data &&
    typeof telaHealth.data === 'object' &&
    String(telaHealth.data.status || '').toLowerCase() === 'ok';
  const telaModelsAuthRequired = telaModels.status === 401 || telaModels.status === 403;
  const running = Boolean(telaHealthOk || telaModels.ok || telaModelsAuthRequired);
  const binaryPath = findBinaryOnPath(['tela', 'tela.exe']);

  let detail;
  if (running) {
    const version = telaHealth.data?.version || telaHealth.data?.tela_version;
    const gpu = telaHealth.data?.gpu || telaHealth.data?.device;
    const modelCount = Array.isArray(telaModels.data?.data) ? telaModels.data.data.length : undefined;
    detail =
      [
        version ? (String(version).startsWith('v') ? String(version) : `v${version}`) : null,
        gpu ? String(gpu) : null,
        modelCount !== undefined
          ? `${modelCount} checkpoint(s)`
          : telaModelsAuthRequired
            ? 'API key required'
            : null,
      ]
        .filter(Boolean)
        .join(' · ') || 'BYO Tela server responding on :8765';
  } else {
    detail = binaryPath
      ? `BYO CLI found at ${binaryPath} (run "tela serve" to connect)`
      : 'Not detected on port 8765 (optional BYO server)';
  }

  return {
    engine: 'tela',
    running,
    installed: running || Boolean(binaryPath),
    ...(running ? { endpoint: DEFAULT_TELA_ENDPOINT } : {}),
    ...(binaryPath ? { binaryPath } : {}),
    detail,
  };
}
