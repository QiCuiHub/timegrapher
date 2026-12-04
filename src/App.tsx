import { useCallback, useEffect, useState } from 'react';
import { TimegrapherPage } from './pages/TimegrapherPage';
import { DebugWorkbench } from './pages/DebugWorkbench';

const BASE_PATH = import.meta.env.BASE_URL.replace(/\/+$/, '');

function stripBase(pathname: string): string {
  if (BASE_PATH && (pathname === BASE_PATH || pathname.startsWith(`${BASE_PATH}/`))) {
    return pathname.slice(BASE_PATH.length) || '/';
  }
  return pathname;
}

function withBase(route: string): string {
  const normalized = route.startsWith('/') ? route : `/${route}`;
  return `${BASE_PATH}${normalized}`;
}

function isDebugRoute(pathname: string): boolean {
  const route = stripBase(pathname);
  return route === '/debug' || route.startsWith('/debug/');
}

export default function App() {
  const [pathname, setPathname] = useState<string>(() => window.location.pathname);

  useEffect(() => {
    const handlePopState = () => {
      setPathname(window.location.pathname);
    };
    window.addEventListener('popstate', handlePopState);
    return () => window.removeEventListener('popstate', handlePopState);
  }, []);

  const handleNavigate = useCallback((nextPath: string) => {
    const fullPath = withBase(nextPath);
    if (window.location.pathname !== fullPath) {
      window.history.pushState({}, '', fullPath);
      setPathname(fullPath);
    }
  }, []);

  if (isDebugRoute(pathname)) {
    return <DebugWorkbench onNavigate={handleNavigate} />;
  }

  return <TimegrapherPage />;
}
