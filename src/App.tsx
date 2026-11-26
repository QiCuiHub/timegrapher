import { useCallback, useEffect, useState } from 'react';
import { TimegrapherPage } from './pages/TimegrapherPage';
import { DebugWorkbench } from './pages/DebugWorkbench';

function isDebugRoute(pathname: string): boolean {
  return pathname === '/debug' || pathname.startsWith('/debug/');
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
    if (window.location.pathname !== nextPath) {
      window.history.pushState({}, '', nextPath);
      setPathname(nextPath);
    }
  }, []);

  if (isDebugRoute(pathname)) {
    return <DebugWorkbench onNavigate={handleNavigate} />;
  }

  return <TimegrapherPage />;
}
