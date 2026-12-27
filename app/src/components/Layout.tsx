import { Suspense, useState } from 'react';
import { NavLink, Outlet } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { useAuth, useMe } from '../features/auth/AuthProvider';
import { ImportStatus } from '../features/import/ImportStatus';
import { getImportState } from '../features/import/session';
import { rpc } from '../lib/api';
import { useRefData } from '../lib/queries';
import { readPref, writePref } from '../lib/prefs';
import { useBotPanel } from '../features/bot/bot';
import { daysSince, fmtDate, fmtNum } from '../lib/format';
import { ErrorBoundary } from './ErrorBoundary';
import { Spinner } from './common';
import { useUi } from './ui';

const NAV: Array<{ to: string; label: string; owner?: boolean; badge?: 'today' | 'bot' }> = [
  { to: '/dzis', label: 'Dziś', badge: 'today' },
  { to: '/leady', label: 'Leady' },
  { to: '/lejek', label: 'Lejek' },
  { to: '/zadania', label: 'Zadania' },
  { to: '/walidacja', label: 'Walidacja' },
  { to: '/clawbot', label: 'Clawbot', badge: 'bot' },
  { to: '/listy', label: 'Listy' },
  { to: '/szablony', label: 'Szablony' },
  { to: '/import', label: 'Import', owner: true },
  { to: '/eksport', label: 'Eksport i kopia', owner: true },
  { to: '/uzytkownicy', label: 'Użytkownicy', owner: true },
  { to: '/ustawienia', label: 'Ustawienia', owner: true },
];

export function Layout() {
  const me = useMe();
  const { signOut } = useAuth();
  const ui = useUi();
  const leave = async () => {
    const importing = getImportState().t === 'running';
    if (importing && !(await ui.confirm('Trwa zapisywanie importu. Wylogowanie go przerwie, a pliki trzeba będzie wybrać jeszcze raz.', { title: 'Wyloguj', confirmLabel: 'Wyloguj mimo to', danger: true }))) return;
    await signOut();
  };
  const ref = useRefData().data;
  const isOwner = me.role === 'owner';
  const today = useQuery({ queryKey: ['today'], queryFn: () => rpc('today', {}), staleTime: 60_000 });
  const work = useQuery({ queryKey: ['work'], queryFn: () => rpc('work_today', {}), staleTime: 60_000 }).data?.counts;
  const usage = useQuery({ queryKey: ['db_usage'], queryFn: () => rpc('db_usage', {}), enabled: isOwner, staleTime: 10 * 60_000 });

  const last = ref?.lastImport ?? null;
  const staleDays = ref?.settings.staleDays ?? 35;
  const age = daysSince(last?.reportDate);
  // closing the notice hides it until data of another day is imported
  const [closed, setClosed] = useState(() => readPref<string | null>('staleClosed', null));
  const stale = last !== null && age !== null && age > staleDays && closed !== last.reportDate;
  const c = today.data?.counts;
  const bot = useBotPanel().data;
  const badges = { today: (c ? c.tasksOverdue + c.tasksToday + c.nextSteps : 0) + (work ? work.answers + work.plan : 0), bot: bot ? bot.open.filter((m) => m.status !== 'sending').length : 0 };
  const usageMb = usage.data ? usage.data.bytes / 1_048_576 : 0;

  return (
    <div className="shell">
      <a className="skip" href="#main">Przejdź do treści</a>
      <header className="topbar">
        <strong className="brand">RPWZL CRM</strong>
        <span className="data-age" id="data-date">
          {last ? `Dane z rejestru: stan na ${fmtDate(last.reportDate)}` : 'Brak danych z rejestru'}
        </span>
        <span className="spacer" />
        <span className="who">{me.displayName}{isOwner ? ' (właściciel)' : ''}</span>
        <button type="button" className="btn btn-sm" onClick={() => void leave()}>Wyloguj</button>
      </header>
      <nav className="sidebar" aria-label="Menu główne">
        <ul>
          {NAV.filter((n) => !n.owner || isOwner).map((n) => (
            <li key={n.to}>
              <NavLink to={n.to} className={({ isActive }) => (isActive ? 'active' : undefined)}>
                {n.label}
                {n.badge && badges[n.badge] > 0 ? <span className="badge badge-red" aria-label={`${badges[n.badge]} do zrobienia`}>{fmtNum(badges[n.badge])}</span> : null}
              </NavLink>
            </li>
          ))}
        </ul>
      </nav>
      <main id="main" className="content" tabIndex={-1}>
        {isOwner ? <ImportStatus /> : null}
        {stale ? (
          <div className="alert alert-warn" role="status">
            <span>Dane z rejestru są starsze niż {staleDays} dni — {isOwner ? 'wczytaj świeże pliki z rejestru (menu Import).' : 'poproś właściciela o wczytanie świeżych plików z rejestru.'}</span>
            <button type="button" className="btn-icon" aria-label="Zamknij komunikat" onClick={() => { writePref('staleClosed', last.reportDate); setClosed(last.reportDate); }}>✕</button>
          </div>
        ) : null}
        {isOwner && usageMb > 400 ? <div className="alert alert-warn" role="status">Baza zbliża się do limitu 500 MB (zajęte {fmtNum(Math.round(usageMb))} MB). Zajrzyj do Ustawień.</div> : null}
        {/* inside the shell, so a screen that fails to load (offline) keeps the menu visible (E2b) */}
        <ErrorBoundary>
          <Suspense fallback={<div className="center-pad"><Spinner /></div>}>
            <Outlet />
          </Suspense>
        </ErrorBoundary>
      </main>
    </div>
  );
}

