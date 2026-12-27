import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import 'open-design-ui/fonts.css';
import 'open-design-ui/styles.css';
import './styles/tokens.css';
import './styles/global.css';
import './styles/toast.css';
import './components/chrome/login-notice.css';
import './components/billing/billing.css';
import { App } from './App';
import { ConnectionStatus, useServiceOffline } from './components/chrome/ConnectionStatus';
import { initializeStore, useAppStore } from './store/useAppStore';
import { localPreferences } from './store/preferences';
import { installVitePreloadErrorHandler } from './utils/lazyWithRetry';
import { installGlobalClientDiagnostics } from './diagnostics/clientDiagnostics';
import { registerShellCache } from './pwa/shellCache';

installVitePreloadErrorHandler();
installGlobalClientDiagnostics();
registerShellCache();
initializeStore(localPreferences());
window.addEventListener('opentv:service-offline', () => {
  useServiceOffline.setState(true);
});
window.addEventListener('opentv:service-recovered', () => {
  useServiceOffline.setState(false);
  void useAppStore.getState().refreshMcpConfig('recovered');
  const { locale, pushToast } = useAppStore.getState();
  pushToast(locale === 'zh-CN' ? '本地服务已恢复' : 'Local service restored');
});

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <App />
    <ConnectionStatus />
  </StrictMode>,
);
