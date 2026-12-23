import { useEffect } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { resetImport, useImportState } from './session';

/**
 * Lives as long as somebody is signed in. It must stay above the ErrorBoundary of App: that one is keyed by the path, so
 * everything below it, the shell included, is mounted again on every navigation.
 */
export function ImportKeeper() {
  const { t } = useImportState();
  const unfinished = t === 'analysing' || t === 'preview' || t === 'running';

  // on sign-out the next person must not find the previous one's import
  useEffect(() => resetImport, []);

  // closing or reloading the tab loses the import, so the browser asks first
  useEffect(() => {
    if (!unfinished) return;
    const h = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ''; };
    window.addEventListener('beforeunload', h);
    return () => window.removeEventListener('beforeunload', h);
  }, [unfinished]);

  return null;
}

/** Shown by the shell on every other screen while an import is prepared, waits for approval or is being written. */
export function ImportStatus() {
  const s = useImportState();
  const { pathname } = useLocation();
  if (pathname === '/import' || s.t === 'choose' || s.t === 'done') return null;
  const pct = s.t === 'running' && s.progress && s.progress.total > 0 ? ` (${Math.floor((s.progress.done / s.progress.total) * 100)}%)` : '';
  const text = {
    analysing: 'CRM wczytuje pliki z rejestru. Nic jeszcze nie zapisano. Nie zamykaj tej karty.',
    preview: 'Import czeka na Twoje zatwierdzenie. Nic jeszcze nie zapisano w bazie.',
    running: `Import się zapisuje${pct}. Możesz korzystać z CRM, ale nie zamykaj tej karty. Lista w Walidacji uzupełni się na końcu.`,
    failed: 'Import nie został dokończony.',
  }[s.t];
  return (
    <div className={`alert ${s.t === 'failed' ? 'alert-error' : 'alert-warn'}`} role="status">
      <span>{text}</span> <Link className="btn btn-sm" to="/import">Wróć do importu</Link>
    </div>
  );
}
