import { useEffect } from 'react';
import { QueryClientProvider } from '@tanstack/react-query';
import { RouterProvider } from 'react-router';
import { Toaster } from '@/components/ui/sonner';
import { setSessionExpiredHandler } from '@/lib/api';
import { queryClient } from '@/lib/queryClient';
import { router } from './router';

export function App() {
  useEffect(() => {
    setSessionExpiredHandler(() => {
      queryClient.clear();
      const { pathname, search } = window.location;
      if (pathname === '/login' || pathname === '/register') return;
      const next = encodeURIComponent(pathname + search);
      void router.navigate(`/login?next=${next}`, { replace: true });
    });
  }, []);

  return (
    <QueryClientProvider client={queryClient}>
      <RouterProvider router={router} />
      <Toaster theme="dark" richColors closeButton />
    </QueryClientProvider>
  );
}
